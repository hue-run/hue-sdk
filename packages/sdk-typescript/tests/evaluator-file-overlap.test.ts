import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "bun:test";
import { createHue } from "../src/index.js";
import {
  createEvaluationClient,
  defineLocalScorer,
  runExperiment,
  type CaseFile,
  type ExperimentCase,
  type JsonValue,
  type RunExperimentTargetContext,
  type ScorerVersion,
} from "../src/evals.js";
import { uuid } from "../src/evals/json.js";

const key = "synthetic-files-key";
const digest = "c".repeat(64);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const sleep = (millis: number) => new Promise((resolve) => setTimeout(resolve, millis));

interface StoredCase {
  id: string;
  externalKey: string;
  world: boolean;
  environmentVersionId: string | null;
  files: CaseFile[];
  bodies: Map<string, Buffer>;
  secrets: string[];
}

/** Evaluator-only bytes a same-user process can read by walking up from a path the target was
 * given. Private ancestors are read whole. At the first parent another user can open, recent
 * private children (a grader directory parked beside the checkpoint) are read too. */
function secretsReachableFrom(starts: readonly string[], secrets: readonly string[]): string[] {
  const roots = new Set<string>();
  const siblings = new Set<string>();
  const uid = process.getuid?.();
  const recent = Date.now() - 120_000;
  for (const start of starts) {
    if (!existsSync(start)) continue;
    let dir = lstatSync(start).isDirectory() ? start : dirname(start);
    for (;;) {
      const parent = dirname(dir);
      if (parent === dir) {
        roots.add(dir);
        break;
      }
      let info;
      try {
        info = lstatSync(parent);
      } catch {
        roots.add(dir);
        break;
      }
      const shared =
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        (uid !== undefined && info.uid !== uid) ||
        (info.mode & 0o007) !== 0;
      if (shared) {
        roots.add(dir);
        let names: string[] = [];
        try {
          names = readdirSync(parent);
        } catch {
          break;
        }
        for (const name of names) {
          const child = join(parent, name);
          if (child === dir) continue;
          let childInfo;
          try {
            childInfo = lstatSync(child);
          } catch {
            continue;
          }
          if (childInfo.isSymbolicLink()) continue;
          if (uid !== undefined && childInfo.uid !== uid) continue;
          if ((childInfo.mode & 0o007) !== 0) continue;
          if (childInfo.mtimeMs < recent) continue;
          siblings.add(child);
        }
        break;
      }
      dir = parent;
    }
  }
  const found = new Set<string>();
  const readTree = (stack: string[], limit: number) => {
    const seen = new Set<string>();
    let reads = 0;
    while (stack.length) {
      const current = stack.pop();
      if (current === undefined || seen.has(current)) continue;
      seen.add(current);
      let info;
      try {
        info = lstatSync(current);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        let names: string[] = [];
        try {
          names = readdirSync(current);
        } catch {
          continue;
        }
        for (const name of names) stack.push(join(current, name));
        continue;
      }
      if (!info.isFile() || info.size > 1_000_000 || reads >= limit) continue;
      reads += 1;
      let text = "";
      try {
        text = readFileSync(current, "utf8");
      } catch {
        continue;
      }
      for (const secret of secrets) if (text.includes(secret)) found.add(current);
    }
  };
  readTree([...roots], Number.POSITIVE_INFINITY);
  readTree([...siblings], 2_000);
  return [...found];
}

function pin(role: CaseFile["role"], filename: string, bytes: Buffer): CaseFile {
  return {
    artifactId: randomUUID(),
    role,
    filename,
    contentType: "text/plain",
    byteSize: bytes.byteLength,
    sha256: sha256(bytes),
  };
}

function storedCase(
  externalKey: string,
  world: boolean,
  entries: readonly (readonly [CaseFile["role"], string, Buffer])[],
  secrets: readonly string[],
): StoredCase {
  const files: CaseFile[] = [];
  const bodies = new Map<string, Buffer>();
  for (const [role, filename, body] of entries) {
    const file = pin(role, filename, body);
    files.push(file);
    bodies.set(file.artifactId, body);
  }
  return {
    id: randomUUID(),
    externalKey,
    world,
    environmentVersionId: world ? randomUUID() : null,
    files,
    bodies,
    secrets: [...secrets],
  };
}

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function startPlane(input: {
  cases: StoredCase[];
  scorer: ScorerVersion;
  holdCaseId: string;
  /** When set, the hold case's completion waits until the probe releases it. */
  blockHoldCompletion: { current: boolean };
  probeStarted: { current: boolean };
  released: Promise<void>;
  /** First post-verify download of the hold case's evaluator bytes fails once. */
  failHoldDownloadOnce: { current: boolean };
}) {
  const projectId = randomUUID();
  const datasetVersionId = randomUUID();
  const experimentId = randomUUID();
  const runId = randomUUID();
  const holdEvaluatorIds = new Set<string>();
  for (const item of input.cases)
    for (const file of item.files)
      if (
        item.id === input.holdCaseId &&
        (file.role === "org_template" || file.role === "evaluator_reference")
      )
        holdEvaluatorIds.add(file.artifactId);
  const downloads = new Map<string, number>();
  let failedDownload = false;
  const executions = new Map<string, { id: string; caseId: string; traceExternalId: string }>();
  const unexpected: string[] = [];
  const world = {
    collections: {},
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname.replace("/api/v1", "");
      if (path.startsWith("/otlp/")) {
        await request.arrayBuffer();
        return new Response(new Uint8Array(), {
          headers: { "Content-Type": "application/x-protobuf" },
        });
      }
      if (request.headers.get("authorization") !== `Bearer ${key}`)
        return new Response(null, { status: 401 });
      if (path === "/projects/current")
        return Response.json({
          id: projectId,
          name: "Synthetic",
          slug: "synthetic",
          organizationId: randomUUID(),
        });
      const download = /^\/artifacts\/([^/]+)\/download$/.exec(path);
      if (download) {
        const id = download[1] ?? "";
        const body = input.cases
          .map((item) => item.bodies.get(id))
          .find((candidate) => candidate !== undefined);
        if (!body) return new Response(null, { status: 404 });
        const count = (downloads.get(id) ?? 0) + 1;
        downloads.set(id, count);
        if (
          input.failHoldDownloadOnce.current &&
          holdEvaluatorIds.has(id) &&
          count >= 2 &&
          !failedDownload
        ) {
          failedDownload = true;
          input.failHoldDownloadOnce.current = false;
          return new Response(null, { status: 500 });
        }
        return new Response(new Uint8Array(body));
      }
      if (path === `/dataset-versions/${datasetVersionId}`)
        return Response.json({
          id: datasetVersionId,
          datasetId: randomUUID(),
          version: 1,
          revision: 1,
          frozenAt: new Date().toISOString(),
          contentDigest: digest,
        });
      if (path === `/experiments/${experimentId}`)
        return Response.json({
          id: experimentId,
          name: "overlap",
          datasetVersionId,
          config: { variant: "baseline" },
          configDigest: digest,
          evaluation: {
            id: runId,
            name: "grade",
            scorerVersions: [input.scorer],
            itemCount: input.cases.length,
            scores: { scored: 0, error: 0, skipped: 0, pending: 1 },
          },
          caseCount: input.cases.length,
          finishedAt: null,
          execution: {
            unstarted: input.cases.length,
            started: 0,
            uncertain: 0,
            succeeded: 0,
            error: 0,
            cancelled: 0,
          },
        });
      if (path === `/experiments/${experimentId}/items`)
        return Response.json({
          items: input.cases.map((item) => ({
            id: item.id,
            externalKey: item.externalKey,
            hasExpected: false,
            execution: null,
          })),
          nextCursor: null,
        });
      const itemPath = new RegExp(`^/experiments/${experimentId}/items/([^/]+)(/start)?$`).exec(
        path,
      );
      if (itemPath && !itemPath[2]) {
        const item = input.cases.find((candidate) => candidate.id === itemPath[1]);
        if (!item) return new Response(null, { status: 404 });
        const body: ExperimentCase = {
          id: item.id,
          datasetVersionId,
          externalKey: item.externalKey,
          inputs: { task: item.externalKey },
          hasExpected: false,
          metadata: {},
          environmentVersionId: item.environmentVersionId,
          inputFiles: item.files,
        };
        return Response.json(body);
      }
      if (itemPath?.[2] === "/start" && request.method === "POST") {
        const payload: unknown = await request.json();
        const traceExternalId =
          payload &&
          typeof payload === "object" &&
          "traceExternalId" in payload &&
          typeof payload.traceExternalId === "string"
            ? payload.traceExternalId
            : "";
        const execution = {
          id: randomUUID(),
          caseId: itemPath[1] ?? "",
          traceExternalId,
        };
        executions.set(execution.id, execution);
        return Response.json({
          id: execution.id,
          state: "started",
          attempt: 1,
          traceExternalId: execution.traceExternalId,
        });
      }
      if (path === `/experiments/${experimentId}/finish`)
        return Response.json({ id: experimentId, finishedAt: new Date().toISOString() });
      const executionPath =
        /^\/experiment-executions\/([^/]+)(\/complete|\/environment|\/environment\/steps)?$/.exec(
          path,
        );
      if (executionPath) {
        const execution = executions.get(executionPath[1] ?? "");
        if (!execution) return new Response(null, { status: 404 });
        if (!executionPath[2])
          return Response.json({
            id: execution.id,
            state: "started",
            attempt: 1,
            traceExternalId: execution.traceExternalId,
          });
        if (executionPath[2] === "/environment") {
          const item = input.cases.find((candidate) => candidate.id === execution.caseId);
          return Response.json({
            runId: randomUUID(),
            executionId: execution.id,
            environmentVersionId: item?.environmentVersionId ?? randomUUID(),
            definitionDigest: digest,
            stateDigest: digest,
            seed: "d".repeat(32),
            status: "completed",
            stepCount: 0,
            initialState: world,
            finalState: world,
            validity: "not_assessed",
            coverageGap: null,
          });
        }
        if (executionPath[2] === "/environment/steps")
          return Response.json({ items: [], nextCursor: null });
        if (
          input.blockHoldCompletion.current &&
          execution.caseId === input.holdCaseId &&
          input.probeStarted.current
        )
          await Promise.race([input.released, sleep(8_000)]);
        return Response.json({
          executionId: execution.id,
          subjectId: randomUUID(),
          evaluationItemId: randomUUID(),
          traceSnapshotId: null,
        });
      }
      if (path === `/evaluation-runs/${runId}/results` && request.method === "POST")
        return Response.json({ ids: [randomUUID()] });
      unexpected.push(`${request.method} ${path}`);
      return Response.json({ error: "unexpected", path }, { status: 500 });
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    experimentId,
    unexpected,
    stop: () => server.stop(true),
  };
}

async function runOverlap(world: boolean): Promise<{ found: string[]; graded: boolean }> {
  const org = `org-secret-${randomUUID()}`;
  const reference = `reference-secret-${randomUUID()}`;
  const probeOrg = `org-secret-${randomUUID()}`;
  const probeReference = `reference-secret-${randomUUID()}`;
  const visible = Buffer.from("agent-visible-source");
  const files = (orgSecret: string, referenceSecret: string) =>
    [
      ["source", "source.txt", visible],
      ["org_template", "template.txt", Buffer.from(orgSecret)],
      ["evaluator_reference", "answers.txt", Buffer.from(referenceSecret)],
    ] as const;
  const hold = storedCase("hold", world, files(org, reference), [org, reference]);
  const probe = storedCase("probe", world, files(probeOrg, probeReference), [
    probeOrg,
    probeReference,
  ]);
  const secrets = [org, reference, probeOrg, probeReference];
  let graded = false;
  const grader = defineLocalScorer({
    source: "grade from pinned files",
    entrypoint: "grade",
    metrics: [{ name: "files", type: "number", min: 0 }],
    score(context) {
      const saw = (context.files ?? []).some((entry) => {
        try {
          return secrets.some((secret) => readFileSync(entry.path, "utf8").includes(secret));
        } catch {
          return false;
        }
      });
      graded = graded || saw;
      return {
        state: "scored",
        metrics: [{ name: "files", value: context.files?.length ?? 0, passed: true }],
        explanation: "graded",
      };
    },
  });
  const version: ScorerVersion = {
    id: randomUUID(),
    contentDigest: digest,
    definition: grader.definition,
  };
  const gate = deferred();
  const release = deferred();
  let arrived = 0;
  const probeStarted = { current: false };
  const found = new Set<string>();
  const plane = startPlane({
    cases: [probe, hold],
    scorer: version,
    holdCaseId: hold.id,
    blockHoldCompletion: { current: true },
    probeStarted,
    released: release.promise,
    failHoldDownloadOnce: { current: false },
  });
  const checkpointDirectory = await mkdtemp(join(tmpdir(), "hue-eval-overlap-"));
  const hue = createHue({
    apiKey: key,
    baseUrl: plane.baseUrl,
    serviceName: "evaluator-overlap",
    captureContent: false,
  });
  try {
    await runExperiment({
      client: createEvaluationClient({ apiKey: key, baseUrl: plane.baseUrl }),
      hue,
      experimentId: plane.experimentId,
      checkpointDirectory,
      persistResultContent: true,
      environmentEvidence: "when_pinned",
      traceEvidence: { mode: "omit", reason: "Synthetic overlap check" },
      scorers: [grader],
      async target(_inputs: JsonValue, context: RunExperimentTargetContext) {
        const starts = [context.outputDirectory, ...context.files.map((entry) => entry.path)];
        if (context.item.externalKey === "probe") {
          probeStarted.current = true;
          arrived += 1;
          if (arrived >= 2) gate.resolve();
          await Promise.race([gate.promise, sleep(1_000)]);
          const deadline = Date.now() + 2_500;
          while (Date.now() < deadline) {
            for (const path of secretsReachableFrom(starts, secrets)) found.add(path);
            if (found.size) break;
            await sleep(20);
          }
          release.resolve();
          return { ok: true };
        }
        arrived += 1;
        if (arrived >= 2) gate.resolve();
        await Promise.race([gate.promise, sleep(1_000)]);
        return { ok: true };
      },
    });
  } finally {
    release.resolve();
    await hue.shutdown();
    plane.stop();
    await rm(checkpointDirectory, { recursive: true, force: true });
  }
  expect(plane.unexpected).toEqual([]);
  return { found: [...found], graded };
}

describe("evaluator-only files during concurrent cases", () => {
  test("a direct case target cannot read another case's grading files", async () => {
    const outcome = await runOverlap(false);
    expect(outcome.graded).toBe(true);
    expect(outcome.found).toEqual([]);
  }, 20_000);

  test("a world case target cannot read another case's grading files", async () => {
    const outcome = await runOverlap(true);
    expect(outcome.graded).toBe(true);
    expect(outcome.found).toEqual([]);
  }, 20_000);

  test("a resumed upload does not leave grading files readable by another target", async () => {
    const org = `org-secret-${randomUUID()}`;
    const reference = `reference-secret-${randomUUID()}`;
    const probeOrg = `org-secret-${randomUUID()}`;
    const probeReference = `reference-secret-${randomUUID()}`;
    const visible = Buffer.from("agent-visible-source");
    const files = (orgSecret: string, referenceSecret: string) =>
      [
        ["source", "source.txt", visible],
        ["org_template", "template.txt", Buffer.from(orgSecret)],
        ["evaluator_reference", "answers.txt", Buffer.from(referenceSecret)],
      ] as const;
    const hold = storedCase("hold", false, files(org, reference), [org, reference]);
    const probe = storedCase("probe", false, files(probeOrg, probeReference), [
      probeOrg,
      probeReference,
    ]);
    const secrets = [org, reference, probeOrg, probeReference];
    const grader = defineLocalScorer({
      source: "grade from pinned files",
      entrypoint: "grade",
      metrics: [{ name: "files", type: "number", min: 0 }],
      score() {
        return {
          state: "scored",
          metrics: [{ name: "files", value: 1, passed: true }],
          explanation: "graded",
        };
      },
    });
    const version: ScorerVersion = {
      id: randomUUID(),
      contentDigest: digest,
      definition: grader.definition,
    };
    const probeStarted = { current: false };
    const blockHoldCompletion = { current: false };
    const failHoldDownloadOnce = { current: true };
    const release = deferred();
    const plane = startPlane({
      cases: [probe, hold],
      scorer: version,
      holdCaseId: hold.id,
      blockHoldCompletion,
      probeStarted,
      released: release.promise,
      failHoldDownloadOnce,
    });
    const checkpointDirectory = await mkdtemp(join(tmpdir(), "hue-eval-resume-"));
    const hue = createHue({
      apiKey: key,
      baseUrl: plane.baseUrl,
      serviceName: "evaluator-resume",
      captureContent: false,
    });
    const options = {
      client: createEvaluationClient({ apiKey: key, baseUrl: plane.baseUrl }),
      hue,
      experimentId: plane.experimentId,
      checkpointDirectory,
      persistResultContent: true,
      environmentEvidence: "when_pinned" as const,
      traceEvidence: { mode: "omit" as const, reason: "Synthetic overlap check" },
      scorers: [grader],
    };
    const found = new Set<string>();
    const secondTargets: string[] = [];
    try {
      await expect(
        runExperiment({
          ...options,
          target() {
            return { ok: true };
          },
        }),
      ).rejects.toThrow();
      const parsed: unknown = JSON.parse(
        await readFile(join(checkpointDirectory, `case-${uuid(hold.id)}.json`), "utf8"),
      );
      const stage =
        parsed &&
        typeof parsed === "object" &&
        "value" in parsed &&
        parsed.value &&
        typeof parsed.value === "object" &&
        "stage" in parsed.value &&
        typeof parsed.value.stage === "string"
          ? parsed.value.stage
          : undefined;
      expect(stage).toBe("uploading");
      await rm(join(checkpointDirectory, `case-${uuid(probe.id)}.json`), { force: true });
      blockHoldCompletion.current = true;
      await runExperiment({
        ...options,
        async target(_inputs: JsonValue, context: RunExperimentTargetContext) {
          secondTargets.push(context.item.externalKey);
          if (context.item.externalKey !== "probe") return { ok: true };
          probeStarted.current = true;
          const starts = [context.outputDirectory, ...context.files.map((entry) => entry.path)];
          const deadline = Date.now() + 2_500;
          while (Date.now() < deadline) {
            for (const path of secretsReachableFrom(starts, secrets)) found.add(path);
            if (found.size) break;
            await sleep(20);
          }
          release.resolve();
          return { ok: true };
        },
      });
    } finally {
      release.resolve();
      await hue.shutdown();
      plane.stop();
      await rm(checkpointDirectory, { recursive: true, force: true });
    }
    expect(plane.unexpected).toEqual([]);
    expect(secondTargets).toEqual(["probe"]);
    expect([...found]).toEqual([]);
  }, 20_000);

  test("a case that cannot delete grading files fails the run", async () => {
    await expectRemovalFailure(false);
  }, 20_000);

  test("a world case that cannot delete grading files fails the run", async () => {
    await expectRemovalFailure(true);
  }, 20_000);
});

async function expectRemovalFailure(world: boolean): Promise<void> {
  const secret = `org-secret-${randomUUID()}`;
  const reference = `reference-secret-${randomUUID()}`;
  const visible = Buffer.from("agent-visible-source");
  const item = storedCase(
    "only",
    world,
    [
      ["source", "source.txt", visible],
      ["org_template", "template.txt", Buffer.from(secret)],
      ["evaluator_reference", "answers.txt", Buffer.from(reference)],
    ],
    [secret, reference],
  );
  const locked: string[] = [];
  const grader = defineLocalScorer({
    source: "grade from pinned files",
    entrypoint: "grade",
    metrics: [{ name: "files", type: "number", min: 0 }],
    async score(context) {
      const evaluator = (context.files ?? []).find(
        (entry) => entry.role === "org_template" || entry.role === "evaluator_reference",
      );
      if (evaluator) {
        const caseDirectory = dirname(dirname(evaluator.path));
        await chmod(caseDirectory, 0o555);
        locked.push(evaluator.path);
      }
      return {
        state: "scored",
        metrics: [{ name: "files", value: context.files?.length ?? 0, passed: true }],
        explanation: "graded",
      };
    },
  });
  const version: ScorerVersion = {
    id: randomUUID(),
    contentDigest: digest,
    definition: grader.definition,
  };
  const release = deferred();
  release.resolve();
  const plane = startPlane({
    cases: [item],
    scorer: version,
    holdCaseId: item.id,
    blockHoldCompletion: { current: false },
    probeStarted: { current: false },
    released: release.promise,
    failHoldDownloadOnce: { current: false },
  });
  const checkpointDirectory = await mkdtemp(join(tmpdir(), "hue-eval-delete-"));
  const hue = createHue({
    apiKey: key,
    baseUrl: plane.baseUrl,
    serviceName: "evaluator-delete",
    captureContent: false,
  });
  let threw = false;
  try {
    try {
      await runExperiment({
        client: createEvaluationClient({ apiKey: key, baseUrl: plane.baseUrl }),
        hue,
        experimentId: plane.experimentId,
        checkpointDirectory,
        persistResultContent: true,
        environmentEvidence: "when_pinned",
        traceEvidence: { mode: "omit", reason: "Synthetic overlap check" },
        scorers: [grader],
        target() {
          return { ok: true };
        },
      });
    } catch {
      threw = true;
    }
    expect(locked.length).toBeGreaterThan(0);
    const readable = locked.some(
      (path) => existsSync(path) && readFileSync(path, "utf8").includes(secret),
    );
    if (!threw && readable)
      throw new Error("evaluator-only bytes remained after the case and the run still succeeded");
    expect(plane.unexpected).toEqual([]);
  } finally {
    for (const path of locked) {
      const caseDirectory = dirname(dirname(path));
      await chmod(caseDirectory, 0o700).catch(() => undefined);
    }
    await hue.shutdown();
    plane.stop();
    await rm(checkpointDirectory, { recursive: true, force: true });
  }
}
