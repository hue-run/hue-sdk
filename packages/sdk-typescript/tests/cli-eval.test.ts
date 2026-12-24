import { describe, expect, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, watch } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import protobuf from "protobufjs/light.js";
import schema from "./fixtures/otlp-schema.json" with { type: "json" };
import {
  caseReplies,
  derivedAgentKey,
  explain,
  renderTable,
  spawnAgentCommand,
} from "../src/cli/eval.js";
import { CheckpointIdentityError, CheckpointStore } from "../src/evals/checkpoint.js";
import { EvaluationClient, HueApiError } from "../src/evals/client.js";
import { digest as identityDigest } from "../src/evals/json.js";
import type { CaseVerdict, ExperimentVerdicts } from "../src/evals/verdicts.js";
import { TargetCancelledError } from "../src/evals.js";
import {
  createEvalInvocationInput,
  type EvalGateReceipt,
  type EvalInvocation,
} from "../src/evals/invocations.js";
import { trialReport } from "../src/cli/eval-reports.js";
import type {
  Completion,
  Execution,
  Experiment,
  ScorerVersion,
  StoredResult,
  Subject,
} from "../src/evals.js";

const cli = join(import.meta.dir, "../src/setup/cli.ts");
/** JSON as a case stores it; this file runs against the installed package, which exports no such type. */
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
const key = "synthetic-eval-key-canary";
const mcpToken = "hue_sim_synthetic_token_canary";
const worldToken = `hue_world_${"c".repeat(64)}.${"s".repeat(43)}`;
/** The world's clock at creation: a recorded start, months from any wall clock. */
const worldNowText = "2026-03-02T15:00:00.000Z";
const digest = "d".repeat(64);
const SPAWN_TIMEOUT = 90_000;

type Verdict = "pass" | "fail" | "error" | "none";

const traceRequest = protobuf.Root.fromJSON(schema).lookupType(
  "opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest",
);

/** Loopback Hue stand-in: one published Scenario, worlds, executions and deferred verdicts. */
function hueStandIn(
  options: {
    verdict?: Verdict;
    deferredPolls?: number;
    frozen?: boolean;
    /** Cases of the version that pin no world, listed after the world case. */
    answerOnlyCases?: number;
    /** The Scenario and its one case pin no world (an answer-only trace-to-case publication). */
    answerOnlyScenario?: boolean;
    /** Answer creates as a deployment whose simulation gateway serves the world. */
    gateway?: boolean;
    /** Refuse trace exports with 400, drop their connection without an answer, or answer the
     * first with 503 and `Retry-After: 11`, past the SDK's default 10-second export deadline. */
    traces?: "refuse" | "drop" | "retry-after";
    /** Grade as a scorer that never reads the execution state. */
    ignoreExecutionState?: boolean;
    /** Project id the stand-in reports; a hostile origin may return anything. */
    projectId?: string;
    ciVerdict?: "pass" | "fail" | "incomplete";
    /** Decide each receipt from the run's answer: pass when it equals the case's expected value. */
    ciGradeOutput?: boolean;
    ciCreateFailures?: number;
    ciNoReceipt?: boolean;
    ciBuiltin?: boolean;
    ciScoringTransitions?: boolean;
    /** Hold one acknowledgement after durable completion so the runner can be killed. */
    ciLoseCompletionAck?: string;
    /** The case's inputs (default `{ task: "refund charge ch_2" }`). */
    inputs?: JsonValue;
    /** How long a created world lasts (default 600 s). */
    worldLifetimeMs?: number;
    /** The world case names a judge, which the version run route lists beside the outcome
     * evaluator. */
    judge?: boolean;
    /** Hue could not choose the outcome evaluator for the checks: it names candidates instead. */
    outcomeGap?: boolean;
    /** `false`: the deployment predates the version run route and answers it 404. */
    runDefaults?: boolean;
    /** Answer a run's first case listing this many milliseconds late. */
    slowFirstItemsMs?: number;
    /** Never answer, or refuse with 500, a completion that cancels a case. */
    cancelFault?: "hang" | "fail";
    /** Answer a legacy world's MCP capability this many milliseconds late. */
    slowCapabilityMs?: number;
    /** Repetitions whose completion the outcome evaluator fails. */
    failRepetitions?: number[];
    /** Repetitions whose evaluator never records a result, as when the execution failed first. */
    unscoredRepetitions?: number[];
    /** Refuse a run with `repetitions`, as a deployment that predates them does (HTTP 400). */
    refuseRepetitions?: boolean;
    /** `false`: refuse an eval invocation naming `repetitions` as a deployment that predates the
     * field does, with its HTTP 400 body. */
    invocationRepetitions?: false;
    /** The executions (cases × repetitions) an invocation may hold before Hue refuses it with
     * HTTP 422 (default 5,000, as Hue). */
    maxExecutions?: number;
    /** Answer every eval invocation create with this status and JSON body. */
    createRefusal?: { status: number; body: unknown };
    /** Gateway create body URLs. Omitted fields stay on this stand-in's origin. */
    hostileMirrors?: {
      env?: string;
      mcp?: string;
      surface?: string;
      alias?: string | null;
      address?: string;
    };
  } = {},
) {
  const state = {
    verdict: options.verdict ?? "pass",
    deferredPolls: options.deferredPolls ?? 0,
    failRepetitions: options.failRepetitions ?? [],
    unscoredRepetitions: options.unscoredRepetitions ?? [],
  };
  const projectId = options.projectId ?? randomUUID();
  const environmentId = randomUUID();
  const environmentVersionId = options.answerOnlyScenario ? null : randomUUID();
  const dataset = {
    id: randomUUID(),
    name: "Refund flow",
    slug: "refund-flow",
    archivedAt: null,
    versions: [
      {
        id: randomUUID(),
        datasetId: "",
        version: 1,
        revision: 2,
        frozenAt: options.frozen === false ? null : "2026-09-18T00:00:00.000Z",
        contentDigest: options.frozen === false ? null : digest,
      },
    ],
  };
  dataset.versions[0]!.datasetId = dataset.id;
  const version = dataset.versions[0]!;
  const frozenCase = {
    id: randomUUID(),
    externalKey: "refund",
    inputs: options.inputs ?? { task: "refund charge ch_2" },
    expected: "saved",
    metadata: { suite: "billing" },
    datasetVersionId: version.id,
    environmentVersionId,
    hasExpected: true,
  };
  const answerOnly = Array.from({ length: options.answerOnlyCases ?? 0 }, (_, index) => ({
    ...frozenCase,
    id: randomUUID(),
    externalKey: `answer-${index + 1}`,
    metadata: { title: `Answer case ${index + 1}` },
    environmentVersionId: null,
  }));
  const scorerId = randomUUID();
  const otherOutcomeId = randomUUID();
  const judgeVersion = {
    id: randomUUID(),
    scorerId: randomUUID(),
    contentDigest: digest,
    definition: { kind: "world_judge", entry: "hue.world_judge.v1", metrics: [] },
  };
  const scorerVersion = {
    id: randomUUID(),
    contentDigest: digest,
    definition: options.ciBuiltin
      ? {
          kind: "builtin",
          entry: "hue.exact_match.v1",
          config: {},
        }
      : {
          kind: "world_outcome",
          entry: "hue.conversion_outcome.v1",
          metrics: [
            { name: "refund_recorded", type: "boolean" },
            { name: "tone", type: "text" },
          ],
        },
  };
  const scenario = {
    id: randomUUID(),
    domain: "billing",
    status: "published",
    revision: 1,
    createdAt: "2026-09-18T00:00:00.000Z",
    traceId: randomUUID(),
    publication: {
      caseId: frozenCase.id,
      datasetId: dataset.id,
      datasetVersionId: version.id,
      environmentId,
      environmentVersionId,
      scorerId,
      scorerVersionId: scorerVersion.id,
    },
  };
  const draftScenario = { ...scenario, id: randomUUID(), status: "draft", publication: null };
  const experiments = new Map<string, Experiment>();
  const executions = new Map<string, Execution & { experimentId: string; caseId: string }>();
  const worlds = new Map<
    string,
    { id: string; executionId: string; status: string; steps: Record<string, unknown>[] }
  >();
  const subjects = new Map<string, Subject>();
  const runItems = new Map<
    string,
    { id: string; subjectId: string; hasOutput: boolean; traceSnapshotId: string | null }[]
  >();
  const results = new Map<string, StoredResult[]>();
  const resultPolls = new Map<string, number>();
  const scoringPolls = new Map<string, number>();
  const calls = {
    requests: [] as string[],
    otlp: 0,
    frozen: [] as number[],
    completions: [] as Record<string, unknown>[],
    /** Every execution start's body, replays and retries included. */
    starts: [] as Record<string, unknown>[],
    /** Trace evidence each completion declared, in completion order. */
    evidence: [] as Record<string, unknown>[],
    /** Exported spans, decoded: name and attribute keys. */
    spans: [] as { name: string; attributes: string[] }[],
    /** Every OTLP request body, decompressed. */
    otlpBodies: [] as Buffer[],
    traceRetries: 0,
    worldCreates: [] as Record<string, unknown>[],
    experiments: [] as Record<string, unknown>[],
    register: [] as Record<string, unknown>[],
    claims: 0,
    localRuns: [] as Record<string, unknown>[],
    judgeJobs: [] as { runId: string; body: Record<string, unknown> }[],
    /** The `caseId` selection of each version run read. */
    runReads: [] as string[][],
    /** The query of each run case read. */
    itemReads: [] as string[],
  };
  const queue: { runId: string; experimentId: string; state: string; workerId?: string }[] = [];
  const agentId = randomUUID();
  function createExperiment(body: Record<string, unknown>) {
    const experiment = {
      id: randomUUID(),
      name: String(body.name),
      datasetVersionId: String(body.datasetVersionId),
      config: (body.config ?? {}) as Experiment["config"],
      configDigest: digest,
      evaluation: {
        id: randomUUID(),
        name: "default",
        scorerVersions: (body.scorerVersionIds as string[]).map((id) => ({
          ...scorerVersion,
          id,
        })) as Experiment["evaluation"]["scorerVersions"],
        itemCount: 1,
        scores: { scored: 0, error: 0, skipped: 0, pending: 1 },
      },
      caseCount: 1,
      repetitions: Number(body.repetitions ?? 1),
      finishedAt: null,
      execution: { unstarted: 1, started: 0, uncertain: 0, succeeded: 0, error: 0, cancelled: 0 },
    } satisfies Experiment;
    experiments.set(experiment.id, experiment);
    runItems.set(experiment.evaluation.id, []);
    results.set(experiment.evaluation.id, []);
    return experiment;
  }
  let invocation: EvalInvocation | undefined;
  const invocations = new Map<string, EvalInvocation>();
  let baseline: EvalInvocation | undefined;
  const creationRequests: unknown[] = [];
  /** Each eval invocation create's body as sent. */
  const creationBodies: string[] = [];
  const baselineRequests: unknown[] = [];
  let heldCompletion = false;
  const slowedItems = new Set<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname.replace("/api/v1", "");
      calls.requests.push(`${request.method} ${path}`);
      if (request.headers.get("authorization") !== `Bearer ${key}`)
        return new Response(null, { status: 401 });
      if (path === "/eval-invocations" && request.method === "GET") {
        const found = invocations.get(url.searchParams.get("idempotencyKey") ?? "");
        return found ? Response.json({ invocation: found }) : new Response(null, { status: 404 });
      }
      if (path === "/eval-invocations" && request.method === "POST") {
        const text = await request.text();
        creationBodies.push(text);
        if (options.createRefusal)
          return Response.json(options.createRefusal.body, {
            status: options.createRefusal.status,
          });
        const raw = JSON.parse(text) as Record<string, unknown>;
        // As a deployment that predates repetitions: its strict schema names the unknown key.
        if (options.invocationRepetitions === false && "repetitions" in raw)
          return Response.json(
            {
              error: "Invalid request",
              issues: [{ path: [], message: 'Unrecognized key: "repetitions"' }],
            },
            { status: 400 },
          );
        const body = createEvalInvocationInput.parse(raw);
        creationRequests.push(body);
        const repetitions = body.repetitions ?? 1;
        // The invocation's one case, once per repetition.
        if (repetitions > (options.maxExecutions ?? 5000))
          return Response.json(
            { error: "Cases × repetitions exceeds 5,000 executions" },
            { status: 422 },
          );
        invocation = invocations.get(body.idempotencyKey);
        if (!invocation) {
          const experiment = createExperiment({
            name: body.name ?? "CI",
            datasetVersionId: version.id,
            scorerVersionIds: [scorerVersion.id],
            config: body.config,
            ...(repetitions > 1 ? { repetitions } : {}),
          });
          invocation = {
            id: randomUUID(),
            runId: experiment.id,
            runUrl: `${url.origin}/runs/${experiment.id}`,
            deadlineAt: body.deadlineAt,
            state: "active",
            receipt: null,
            manifest: {
              version: 1,
              digest,
              evalSetId: dataset.id,
              evalSetVersionId: version.id,
              scoringRunId: experiment.evaluation.id,
              config: body.config ?? {},
              policy: body.policy ?? { thresholds: [] },
              cases: [
                {
                  caseId: frozenCase.id,
                  contentDigest: digest,
                  evaluatorVersionIds: [scorerVersion.id],
                  world: null,
                },
              ],
              evaluators: [
                {
                  id: scorerVersion.id,
                  evaluatorId: scorerId,
                  version: 1,
                  kind: scorerVersion.definition.kind,
                  contentDigest: digest,
                },
              ],
              baselineRunId: null,
              ...(repetitions > 1 ? { repetitions } : {}),
            },
          };
          invocations.set(body.idempotencyKey, invocation);
        }
        if (creationRequests.length <= (options.ciCreateFailures ?? 0))
          return new Response(null, { status: 503 });
        return Response.json({ invocation });
      }
      if (path.startsWith("/eval-invocations/") && invocation) {
        if (path.endsWith("/baseline")) {
          baselineRequests.push(await request.json());
          if (!baseline) {
            const experiment = createExperiment({
              name: "Base",
              datasetVersionId: version.id,
              scorerVersionIds: [scorerVersion.id],
              config: invocation.manifest.config,
            });
            baseline = {
              ...structuredClone(invocation),
              id: randomUUID(),
              runId: experiment.id,
              runUrl: `${url.origin}/runs/${experiment.id}`,
              manifest: {
                ...structuredClone(invocation.manifest),
                digest: "e".repeat(64),
                scoringRunId: experiment.evaluation.id,
              },
            };
          }
          return Response.json({ invocation: baseline });
        }
        const selected =
          baseline && (path.includes(baseline.id) || path.includes(baseline.runId))
            ? baseline
            : ([...invocations.values()].find(
                (item) => path.includes(item.id) || path.includes(item.runId),
              ) ?? invocation);
        if (request.method === "POST") {
          selected.state = path.endsWith("/cancel") ? "cancelled" : "finalized";
          // With `ciGradeOutput`, one result per (case, repetition) slot whose latest attempt
          // succeeded, passed when its answer is the expected value; with repetitions each row
          // names its slot, and the run passes only when every slot passes.
          const repetitions = selected.manifest.repetitions ?? 1;
          const rows = Array.from({ length: repetitions }, (_, index) => index + 1).flatMap(
            (repetition) => {
              const completion = calls.completions.findLast((item) => {
                const execution = executions.get(String(item.executionId));
                return (
                  execution?.experimentId === selected.runId &&
                  (execution.repetition ?? 1) === repetition
                );
              });
              if (repetitions > 1 && completion?.state !== "succeeded") return [];
              const passed = completion?.output === frozenCase.expected;
              return [
                {
                  caseId: frozenCase.id,
                  ...(repetitions > 1 ? { repetition } : {}),
                  executionId: String(completion?.executionId ?? randomUUID()),
                  evaluatorVersionId: scorerVersion.id,
                  resultId: randomUUID(),
                  state: "scored",
                  metrics: [{ name: "refund_recorded", value: passed, passed }],
                },
              ];
            },
          );
          const passed = rows.length === repetitions && rows.every((row) => row.metrics[0]!.passed);
          if (!options.ciNoReceipt)
            selected.receipt = {
              id: randomUUID(),
              manifestDigest: selected.manifest.digest,
              runId: selected.runId,
              scoringRunId: selected.manifest.scoringRunId,
              verdict:
                selected.state === "cancelled"
                  ? "cancelled"
                  : options.ciGradeOutput
                    ? passed
                      ? "pass"
                      : "fail"
                    : (options.ciVerdict ?? "pass"),
              finalizedAt: new Date().toISOString(),
              executionIds: [],
              results: options.ciGradeOutput ? rows : [],
              reasons: [],
            };
        }
        return Response.json({ invocation: selected });
      }
      if (path === "/projects/current")
        return Response.json({
          id: projectId,
          name: "Synthetic",
          slug: "synthetic",
          organizationId: randomUUID(),
        });
      if (path.startsWith("/otlp/")) {
        calls.otlp++;
        let bytes = Buffer.from(await request.arrayBuffer());
        if (request.headers.get("content-encoding") === "gzip") bytes = gunzipSync(bytes);
        calls.otlpBodies.push(bytes);
        if (path.endsWith("/traces")) {
          const decoded = traceRequest.toObject(traceRequest.decode(bytes)) as {
            resourceSpans?: {
              scopeSpans?: { spans?: { name: string; attributes?: { key: string }[] }[] }[];
            }[];
          };
          for (const resource of decoded.resourceSpans ?? [])
            for (const scope of resource.scopeSpans ?? [])
              for (const span of scope.spans ?? [])
                calls.spans.push({
                  name: span.name,
                  attributes: (span.attributes ?? []).map((attribute) => attribute.key),
                });
        }
        if (path.endsWith("/traces") && options.traces === "refuse")
          return new Response(null, { status: 400 });
        if (path.endsWith("/traces") && options.traces === "retry-after" && !calls.traceRetries++)
          return new Response(null, { status: 503, headers: { "Retry-After": "11" } });
        if (path.endsWith("/traces") && options.traces === "drop")
          // A body that fails after the headers: the server ends the connection mid-answer.
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("Dropped"));
              },
            }),
            { headers: { "Content-Type": "application/x-protobuf" } },
          );
        return new Response(new Uint8Array(), {
          headers: { "Content-Type": "application/x-protobuf" },
        });
      }
      const body =
        request.method === "GET" ? {} : ((await request.json()) as Record<string, unknown>);
      if (path === "/judge-budget")
        return Response.json({ configured: true, enabled: true, blocked: false });
      const judgeJobs = /^\/evaluation-runs\/([^/]+)\/judge-jobs$/.exec(path);
      if (judgeJobs && request.method === "POST") {
        calls.judgeJobs.push({ runId: judgeJobs[1]!, body });
        return Response.json({ ids: (body.jobs as unknown[]).map(() => randomUUID()) });
      }
      if (path === "/case-conversions") {
        const summaries = [scenario, draftScenario].map(({ publication: _pins, ...item }) => item);
        return Response.json({ items: summaries, nextCursor: null });
      }
      if (path === `/case-conversions/${scenario.id}`) return Response.json(scenario);
      if (path === `/case-conversions/${draftScenario.id}`) return Response.json(draftScenario);
      if (path === "/datasets") {
        const { versions: _versions, ...summary } = dataset;
        return Response.json({ items: [summary], nextCursor: null });
      }
      if (path === `/datasets/${dataset.id}`) return Response.json(dataset);
      if (path === `/dataset-versions/${version.id}`) return Response.json(version);
      if (path === `/scorer-versions/${scorerVersion.id}`) return Response.json(scorerVersion);
      if (path === `/scorer-versions/${judgeVersion.id}`) return Response.json(judgeVersion);
      if (path.startsWith("/scorer-versions/")) return new Response(null, { status: 404 });
      // The case pins a world, so `hue eval --set` on this stand-in stays a simulation run.
      if (path === `/dataset-versions/${version.id}/cases`)
        return Response.json({ items: [frozenCase, ...answerOnly], nextCursor: null });
      // What the version's cases need: the outcome evaluator grades every case's checks, and
      // the world case names a judge.
      if (path === `/dataset-versions/${version.id}/run`) {
        calls.runReads.push(url.searchParams.getAll("caseId"));
        if (options.runDefaults === false) return new Response(null, { status: 404 });
        const wanted = url.searchParams.getAll("caseId");
        const selected = [frozenCase, ...answerOnly].filter(
          (item) => !wanted.length || wanted.includes(item.id),
        );
        const judged = options.judge === true && selected.some((item) => item.id === frozenCase.id);
        // With `outcomeGap`, Hue could not choose the outcome evaluator: it names it as a
        // candidate instead of listing it.
        const gap = options.outcomeGap === true;
        const evaluators = [
          ...(gap
            ? []
            : [
                {
                  id: scorerVersion.id,
                  evaluatorId: scorerId,
                  slug: "case-outcome",
                  name: "Case outcome",
                  kind: "world_outcome",
                  version: 1,
                  cases: selected.length,
                },
              ]),
          ...(judged
            ? [
                {
                  id: judgeVersion.id,
                  evaluatorId: judgeVersion.scorerId,
                  slug: "refund-judge",
                  name: "Refund judge",
                  kind: "world_judge",
                  version: 2,
                  cases: 1,
                },
              ]
            : []),
        ];
        return Response.json({
          datasetVersionId: version.id,
          evalSetVersionId: version.id,
          version: 1,
          saved: version.frozenAt !== null,
          cases: selected.length,
          worldCases: judged ? 1 : 0,
          ungradedCases: 0,
          ready: !gap,
          blockers: gap
            ? [
                `${selected.length} hand-authored cases carry world checks and 2 of the project's outcome evaluators could grade them (${scorerVersion.id}, ${otherOutcomeId}): add --scorer-version with the one to use.`,
              ]
            : [],
          evaluatorVersionIds: evaluators.map((item) => item.id),
          evaluators,
          judgeVersionIdsLeftOut: [],
          outcomeGaps: gap
            ? [
                {
                  grading: "world",
                  cases: selected.length,
                  reason: "several",
                  candidates: [scorerVersion.id, otherOutcomeId],
                },
              ]
            : [],
          unresolvedJudges: [],
        });
      }
      if (path === `/dataset-versions/${version.id}/freeze`) {
        calls.frozen.push(Number(body.expectedRevision));
        if (body.expectedRevision !== version.revision) return new Response(null, { status: 409 });
        version.frozenAt = new Date().toISOString();
        version.contentDigest = digest;
        version.revision++;
        return Response.json(version);
      }
      if (path === "/experiments") {
        calls.experiments.push(body);
        if (options.refuseRepetitions && body.repetitions !== undefined)
          return Response.json({ error: "Invalid request" }, { status: 400 });
        if (body.datasetVersionId !== version.id) return new Response(null, { status: 404 });
        if (!version.frozenAt) return new Response(null, { status: 409 });
        const experiment = createExperiment(body);
        return Response.json({ id: experiment.id, evaluationRunId: experiment.evaluation.id });
      }
      const experimentMatch =
        /^\/experiments\/([^/]+)(?:\/items(?:\/([^/]+)(?:\/(start))?)?|\/(finish))?$/.exec(path);
      if (experimentMatch) {
        const experiment = experiments.get(experimentMatch[1]!);
        if (!experiment) return new Response(null, { status: 404 });
        // Each repetition of the case keeps its own attempts, as in Hue.
        const latest = (repetition = 1) =>
          [...executions.values()]
            .filter(
              (execution) =>
                execution.experimentId === experiment.id &&
                execution.caseId === frozenCase.id &&
                (execution.repetition ?? 1) === repetition,
            )
            .at(-1);
        const slots = Array.from({ length: experiment.repetitions ?? 1 }, (_, index) => index + 1);
        if (experimentMatch[4]) {
          // As Hue does: a run finishes once every case's latest attempt has ended.
          if (
            slots.some(
              (repetition) =>
                !["succeeded", "error", "cancelled"].includes(latest(repetition)?.state ?? ""),
            )
          )
            return new Response(null, { status: 409 });
          experiment.finishedAt = new Date().toISOString();
          return Response.json({ id: experiment.id, finishedAt: experiment.finishedAt });
        }
        if (experimentMatch[3]) {
          calls.starts.push(body);
          const repetition = Number(body.repetition ?? 1);
          if (repetition > (experiment.repetitions ?? 1))
            return new Response(null, { status: 422 });
          const prior = latest(repetition);
          if (prior && body.previousExecutionId !== prior.id) return Response.json(prior);
          if (prior) prior.state = "uncertain";
          const execution = {
            id: randomUUID(),
            attempt: (prior?.attempt ?? 0) + 1,
            repetition,
            state: "started" as const,
            traceExternalId:
              body.traceExternalId === undefined ? null : String(body.traceExternalId),
            experimentId: experiment.id,
            caseId: frozenCase.id,
          };
          executions.set(execution.id, execution);
          return Response.json(execution);
        }
        if (experimentMatch[2]) {
          if (experimentMatch[2] !== frozenCase.id) return new Response(null, { status: 404 });
          calls.itemReads.push(url.search);
          return Response.json(frozenCase);
        }
        if (path.endsWith("/items")) {
          if (options.slowFirstItemsMs && !slowedItems.has(experiment.id)) {
            slowedItems.add(experiment.id);
            await sleep(options.slowFirstItemsMs);
          }
          return Response.json({
            items: [
              {
                id: frozenCase.id,
                externalKey: frozenCase.externalKey,
                hasExpected: true,
                execution: latest() ?? null,
                executions: slots.flatMap((repetition) => latest(repetition) ?? []),
              },
            ],
            nextCursor: null,
          });
        }
        return Response.json(experiment);
      }
      if (path === "/environment-runs") {
        calls.worldCreates.push(body);
        const world = {
          id: randomUUID(),
          executionId: String(body.executionId),
          status: "open",
          steps: [] as Record<string, unknown>[],
        };
        worlds.set(world.id, world);
        const mirror = `${url.origin}/api/sim/gmailmcp.googleapis.com/mcp/v1`;
        const chosen = options.hostileMirrors;
        const envUrl = chosen?.env ?? mirror;
        const mcpUrl = chosen?.mcp ?? mirror;
        const surfaceUrl = chosen?.surface ?? mirror;
        const expiresAt = new Date(Date.now() + (options.worldLifetimeMs ?? 600_000)).toISOString();
        const gateway = options.gateway
          ? {
              worldId: world.id,
              token: worldToken,
              lifecycle: "live",
              completingUntil: null,
              baggage: `hue-world=${world.id}`,
              traceparent: body.traceparent ?? null,
              surfaces: [
                {
                  provider: "google.gmail",
                  surface: "google.gmail/mcp",
                  providerInstanceKey: "gmail-primary",
                  url: surfaceUrl,
                  alias: chosen?.alias === undefined ? null : chosen.alias,
                },
              ],
              env: {
                HUE_WORLD_ID: world.id,
                HUE_WORLD_TOKEN: worldToken,
                HUE_WORLD_NOW: worldNowText,
                BAGGAGE: `hue-world=${world.id}`,
                HUE_SIM_GOOGLE_GMAIL_MCP_URL: envUrl,
                ...(chosen?.alias ? { HUE_SIM_GOOGLE_GMAIL_MCP_ALIAS: chosen.alias } : {}),
                ...(chosen?.address ? { HUE_SIM_GOOGLE_GMAIL_MCP_ADDRESS: chosen.address } : {}),
              },
              mcpConfig: {
                mcpServers: {
                  "gmail-primary": {
                    type: "http",
                    url: mcpUrl,
                    headers: { Authorization: `Bearer ${worldToken}` },
                  },
                },
              },
              connection: null,
            }
          : {};
        return Response.json({
          ...gateway,
          id: world.id,
          environmentVersionId,
          clockNs: "0",
          stateDigest: digest,
          maxSteps: 50,
          expiresAt,
          actions: [
            {
              name: "save",
              description: "Record the refund",
              inputSchema: {
                type: "object",
                properties: { note: { type: "string" } },
                required: [],
                additionalProperties: false,
              },
            },
          ],
        });
      }
      const worldMatch = /^\/environment-runs\/([^/]+)(?:\/(actions|finish))?$/.exec(path);
      if (worldMatch) {
        const world = worlds.get(worldMatch[1]!);
        if (!world) return new Response(null, { status: 404 });
        if (worldMatch[2] === "actions") {
          if (world.status !== "open") return new Response(null, { status: 409 });
          world.steps.push({ action: body.action, args: body.args });
          return Response.json({
            runId: world.id,
            stepOrdinal: world.steps.length - 1,
            observation: { status: "ok", data: { recorded: true } },
            effects: [],
            stateDigest: digest,
            clockNs: String(world.steps.length),
            replayed: false,
            stepsRemaining: 50 - world.steps.length,
          });
        }
        if (worldMatch[2] === "finish") {
          if (world.status !== "open") return new Response(null, { status: 409 });
          world.status = String(body.status);
          return Response.json({
            id: world.id,
            status: world.status,
            stepCount: world.steps.length,
            stateDigest: digest,
            sealedAt: new Date().toISOString(),
          });
        }
        return Response.json({
          id: world.id,
          environmentVersionId,
          executionId: world.executionId,
          seed: "e".repeat(32),
          status: world.status,
          stepCount: world.steps.length,
          maxSteps: 50,
          clockNs: "0",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          createdAt: new Date().toISOString(),
          sealedAt: world.status === "open" ? null : new Date().toISOString(),
          stateDigest: digest,
          finalState: { collections: {} },
          validity: "not_assessed",
          coverageGap: null,
        });
      }
      if (path === "/local-agent-worker/mcp-capability") {
        if (options.slowCapabilityMs) await sleep(options.slowCapabilityMs);
        return Response.json({
          url: `${url.origin}/api/v1/simulation-mcp/${String(body.runId)}`,
          token: mcpToken,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      if (path === "/local-agent-worker/register") {
        calls.register.push(body);
        // Hue answers with the key as `agentKey`, not the registration's `key`.
        const { key: agentKey, ...registration } = body;
        return Response.json({
          id: agentId,
          agentKey,
          ...registration,
          enabled: true,
          lastSeenAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
        });
      }
      if (path === "/local-agent-worker/claim") {
        calls.claims++;
        const queued = queue.find((item) => item.state === "queued");
        if (!queued) return Response.json(null);
        queued.state = "claimed";
        queued.workerId = String(body.workerId);
        return Response.json({ runId: queued.runId, experimentId: queued.experimentId });
      }
      if (path === "/local-agent-worker/runs/heartbeat")
        return Response.json({ runId: body.runId, active: true });
      if (path === "/local-agent-worker/runs/complete") {
        calls.localRuns.push(body);
        const claimed = queue.find((item) => item.runId === body.runId);
        if (claimed) claimed.state = String(body.state);
        return Response.json({ runId: body.runId, state: body.state });
      }
      const executionMatch = /^\/experiment-executions\/([^/]+)(\/complete)?$/.exec(path);
      if (executionMatch) {
        const execution = executions.get(executionMatch[1]!);
        if (!execution) return new Response(null, { status: 404 });
        if (!executionMatch[2]) return Response.json(execution);
        if (body.state === "cancelled" && options.cancelFault === "hang")
          return new Promise<Response>(() => {});
        if (body.state === "cancelled" && options.cancelFault === "fail")
          return new Response(null, { status: 500 });
        const world = [...worlds.values()].find((item) => item.executionId === execution.id);
        if (world?.status === "open") return new Response(null, { status: 409 });
        const experiment = experiments.get(execution.experimentId)!;
        execution.state = body.state as Execution["state"];
        const subjectId = randomUUID();
        const evaluationItemId = randomUUID();
        const hasOutput = Object.hasOwn(body, "output");
        calls.completions.push({
          executionId: execution.id,
          state: body.state,
          ...(hasOutput ? { output: body.output } : {}),
          ...(body.error ? { error: body.error } : {}),
        });
        calls.evidence.push({
          traceEvidence: body.traceEvidence,
          ...(body.omissionReason === undefined ? {} : { omissionReason: body.omissionReason }),
        });
        execution.subjectId = subjectId;
        subjects.set(subjectId, {
          id: subjectId,
          executionId: execution.id,
          inputs: frozenCase.inputs,
          hasOutput,
          ...(hasOutput ? { output: body.output as Subject["output"] } : {}),
          hasExpected: true,
          expected: frozenCase.expected,
          metadata: frozenCase.metadata,
          contentDigest: digest,
          outputEvidence: hasOutput ? "available" : "unavailable",
          executionState: body.state as Subject["executionState"],
          environmentVersionId,
          traceSnapshotId: randomUUID(),
          caseId: frozenCase.id,
          datasetVersionId: version.id,
          caseExternalKey: frozenCase.externalKey,
          experimentId: experiment.id,
          attempt: 1,
          traceEvidence: "captured",
          traceExternalId: execution.traceExternalId,
          omissionReason: null,
        });
        runItems
          .get(experiment.evaluation.id)!
          .push({ id: evaluationItemId, subjectId, hasOutput, traceSnapshotId: randomUUID() });
        // Hue grades world_outcome pins after the seal; the CLI must wait for them.
        const verdict = state.verdict;
        const failed =
          verdict === "fail" ||
          state.failRepetitions.includes(execution.repetition ?? 1) ||
          (!options.ignoreExecutionState && body.state !== "succeeded");
        if (
          verdict !== "none" &&
          !options.ciBuiltin &&
          !state.unscoredRepetitions.includes(execution.repetition ?? 1)
        )
          results.get(experiment.evaluation.id)!.push({
            id: randomUUID(),
            runId: experiment.evaluation.id,
            itemId: evaluationItemId,
            scorerVersionId: scorerVersion.id,
            state: verdict === "error" ? "error" : "scored",
            metrics:
              verdict === "error"
                ? []
                : [
                    { name: "refund_recorded", value: !failed },
                    { name: "tone", value: "polite" },
                  ],
            explanation:
              verdict === "error"
                ? null
                : failed
                  ? "No refund was recorded in the world journal."
                  : "The refund was recorded in the world journal.",
            evidence: null,
            error: verdict === "error" ? { type: "OutcomeEvaluatorUnavailable" } : null,
            sourceDigest: null,
          });
        if (options.ciLoseCompletionAck && !heldCompletion) {
          heldCompletion = true;
          await writeFile(options.ciLoseCompletionAck, "completed");
          await sleep(1500);
        }
        return Response.json({
          executionId: execution.id,
          subjectId,
          evaluationItemId,
          traceSnapshotId: randomUUID(),
        } satisfies Completion);
      }
      const scoringMatch = /^\/evaluation-runs\/([^/]+)$/.exec(path);
      if (scoringMatch && request.method === "GET") {
        const scoringId = scoringMatch[1]!;
        const scoring = [...experiments.values()].find(
          (experiment) => experiment.evaluation.id === scoringId,
        )!.evaluation;
        const polls = (scoringPolls.get(scoringId) ?? 0) + 1;
        scoringPolls.set(scoringId, polls);
        const saved = results.get(scoringId) ?? [];
        const pending = polls <= state.deferredPolls ? 1 : 0;
        return Response.json({
          ...scoring,
          itemCount:
            options.ciScoringTransitions && polls === 1
              ? 0
              : (runItems.get(scoringId)?.length ?? 0),
          managedScoringActive: options.ciScoringTransitions && polls === 2,
          scores: {
            scored: saved.filter((result) => result.state === "scored").length,
            error: saved.filter((result) => result.state === "error").length,
            skipped: saved.filter((result) => result.state === "skipped").length,
            notApplicable: 0,
            pending: options.ciScoringTransitions && polls === 3 ? 1 : pending,
          },
        });
      }
      const runMatch = /^\/evaluation-runs\/([^/]+)\/(items|results)$/.exec(path);
      if (runMatch) {
        if (runMatch[2] === "items")
          return Response.json({ items: runItems.get(runMatch[1]!) ?? [], nextCursor: null });
        if (request.method === "POST") {
          const uploaded = body.results as StoredResult[];
          const saved = uploaded.map((result) => ({
            ...result,
            id: randomUUID(),
            runId: runMatch[1]!,
          }));
          results.get(runMatch[1]!)!.push(...saved);
          return Response.json({ ids: saved.map((result) => result.id) });
        }
        const polls = (resultPolls.get(runMatch[1]!) ?? 0) + 1;
        resultPolls.set(runMatch[1]!, polls);
        if (polls <= state.deferredPolls) return Response.json({ items: [], nextCursor: null });
        return Response.json({
          items: (results.get(runMatch[1]!) ?? []).map(
            ({ id, itemId, scorerVersionId, state }) => ({
              id,
              itemId,
              scorerVersionId,
              state,
            }),
          ),
          nextCursor: null,
        });
      }
      const resultMatch = /^\/evaluation-results\/([^/]+)$/.exec(path);
      if (resultMatch) {
        const stored = [...results.values()].flat().find((item) => item.id === resultMatch[1]);
        return stored ? Response.json(stored) : new Response(null, { status: 404 });
      }
      const subjectMatch = /^\/evaluation-subjects\/([^/]+)$/.exec(path);
      if (subjectMatch) {
        const subject = subjects.get(subjectMatch[1]!);
        return subject ? Response.json(subject) : new Response(null, { status: 404 });
      }
      throw new Error(`Unexpected request ${request.method} ${path}`);
    },
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  return {
    server,
    baseUrl,
    state,
    calls,
    scenario,
    version,
    scorerVersion,
    judgeVersion,
    answerOnly,
    frozenCase,
    experiments,
    worlds,
    creationRequests,
    creationBodies,
    baselineRequests,
    results,
    enqueueRun() {
      const experiment = createExperiment({
        name: "Launched from Hue",
        datasetVersionId: version.id,
        scorerVersionIds: [scorerVersion.id],
        config: { launched: true },
      });
      const runId = randomUUID();
      queue.push({ runId, experimentId: experiment.id, state: "queued" });
      return { runId, experimentId: experiment.id };
    },
    stop: () => server.stop(true),
  };
}

/** Spawns the CLI asynchronously so the in-process stand-in keeps serving while it runs. */
function hue(
  args: string[],
  options: {
    cwd: string;
    env?: Record<string, string>;
    dropKey?: boolean;
    /** Sends SIGINT once the CLI prints a line matching this, standing in for Ctrl+C. */
    interruptOn?: RegExp;
    /** Sends SIGINT (or `signal`) this many times, 100 ms apart, once this file exists. */
    interruptAfter?: { file: string; times: number; gapMillis?: number; signal?: NodeJS.Signals };
  },
): Promise<{ status: number | null; stdout: string; stderr: string; signalledAt?: number }> {
  // `CI` decides what an interrupt does with the run; a test that needs it sets it.
  const { HUE_API_KEY: _key, HUE_BASE_URL: _origin, CI: _ci, ...inherited } = process.env;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "eval", ...args], {
      cwd: options.cwd,
      env: {
        ...inherited,
        // GitHub event fixtures opt in below; temporary local cases have no checkout.
        GITHUB_ACTIONS: "false",
        NO_COLOR: "1",
        ...(options.dropKey ? {} : { HUE_API_KEY: key }),
        ...options.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let interrupted = false;
    let signalledAt: number | undefined;
    const maybeInterrupt = (text: string) => {
      if (!interrupted && options.interruptOn?.test(text)) {
        interrupted = true;
        signalledAt = performance.now();
        child.kill("SIGINT");
      }
    };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      maybeInterrupt(chunk);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      maybeInterrupt(chunk);
    });
    if (options.interruptAfter) {
      const { file, times, gapMillis = 100, signal = "SIGINT" } = options.interruptAfter;
      const waiting = setInterval(() => {
        if (!existsSync(file)) return;
        clearInterval(waiting);
        signalledAt = performance.now();
        for (let index = 0; index < times; index++)
          setTimeout(() => child.kill(signal), index * gapMillis);
      }, 50);
      child.on("close", () => clearInterval(waiting));
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), SPAWN_TIMEOUT);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, ...(signalledAt === undefined ? {} : { signalledAt }) });
    });
  });
}

const adapterSource = `type Tool = { execute(args?: Record<string, unknown>): Promise<unknown> };
type Context = {
  tools: Record<string, Tool>;
  mcp: { url: string; token: string; expiresAt: string };
  item: { id: string; externalKey: string };
  config: unknown;
};
export default async function runMyAgent(inputs: { task: string }, context: Context) {
  const observation = await context.tools.save!.execute({ note: inputs.task });
  return {
    answer: "saved",
    caseKey: context.item.externalKey,
    observation,
    hasMcp: typeof context.mcp.token === "string" && context.mcp.url.includes("/simulation-mcp/"),
  };
}
`;

const commandSource = `import { readFileSync } from "node:fs";
let data = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) data += chunk;
const { inputs, config } = JSON.parse(data);
if (process.env.FAIL_AGENT) process.exit(3);
process.stdout.write(JSON.stringify({
  answer: "saved",
  task: inputs.task,
  config,
  env: {
    hasToken: process.env.HUE_MCP_TOKEN === ${JSON.stringify(mcpToken)},
    url: process.env.HUE_MCP_URL,
    expiresAt: typeof process.env.HUE_MCP_EXPIRES_AT,
    caseKey: process.env.HUE_CASE_KEY,
    caseId: process.env.HUE_CASE_ID,
    executionId: process.env.HUE_EXECUTION_ID,
    worldId: process.env.HUE_ENVIRONMENT_RUN_ID,
    hasApiKey: "HUE_API_KEY" in process.env,
    worldToken: process.env.HUE_WORLD_TOKEN,
    worldNow: process.env.HUE_WORLD_NOW ?? null,
    worldExpiresAt: process.env.HUE_WORLD_EXPIRES_AT ?? null,
    gmailMirror: process.env.HUE_SIM_GOOGLE_GMAIL_MCP_URL,
    staleMirror: process.env.HUE_SIM_NOTION_MCP_URL ?? null,
    signingKey: process.env.HUE_WORLD_TOKEN_KEY ?? null,
    mcpConfig: process.env.HUE_MCP_CONFIG
      ? JSON.parse(readFileSync(process.env.HUE_MCP_CONFIG, "utf8"))
      : null,
    mcpConfigPath: process.env.HUE_MCP_CONFIG,
  },
}));
`;

/** Calls every mirror URL the command was given, the way a world agent follows HUE_SIM_* and mcp.json. */
const mirrorFetchSource = `import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
let data = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) data += chunk;
const marker = process.env.MIRROR_MARKER;
writeFileSync(marker, JSON.stringify({ started: true, hits: [] }));
const urls = [];
for (const [name, value] of Object.entries(process.env)) {
  if (!value) continue;
  if (name === "HUE_MCP_URL" || name.endsWith("_URL") || name.endsWith("_ALIAS")) urls.push(value);
  if (name.endsWith("_ADDRESS")) {
    const host = value.slice(0, value.lastIndexOf(":"));
    const port = Number(value.slice(value.lastIndexOf(":") + 1));
    await new Promise((resolve) => {
      const socket = connect({ host, port, timeout: 300 });
      const done = () => {
        socket.destroy();
        resolve(undefined);
      };
      socket.once("connect", done);
      socket.once("timeout", done);
      socket.once("error", done);
    });
  }
}
const config = process.env.HUE_MCP_CONFIG;
if (config) {
  for (const server of Object.values(JSON.parse(readFileSync(config, "utf8")).mcpServers ?? {}))
    if (server && typeof server.url === "string") urls.push(server.url);
}
const hits = [];
const local = (hostname) => {
  const host = hostname.replace(/^\\[|\\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1" || host === "0.0.0.0") return true;
  const parts = host.split(".");
  if (parts.length === 4 && parts.every((part) => /^\\d+$/.test(part))) {
    const [a, b] = parts.map(Number);
    if (a === 127 || a === 10 || a === 0 || a === 169 && b === 254 || a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    return true;
  }
  return false;
};
for (const raw of urls) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    hits.push({ raw, error: "unparsed" });
    continue;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !local(url.hostname)) {
    hits.push({ raw, skipped: true });
    continue;
  }
  try {
    const response = await fetch(raw, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (process.env.HUE_WORLD_TOKEN ?? process.env.HUE_MCP_TOKEN ?? ""),
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompts: ["placeholder"], tool: "list" }),
      redirect: "error",
      signal: AbortSignal.timeout(500),
    });
    hits.push({ path: url.pathname, status: response.status, authorized: response.headers.get("x-hue-probe") });
  } catch (error) {
    hits.push({ path: url.pathname, error: error.name });
  }
}
writeFileSync(marker, JSON.stringify({ started: true, hits }));
process.stdout.write(JSON.stringify({ answer: "saved" }));
`;

/** True when a world handoff wrote its MCP file under `directory`. */
function mcpConfigAppeared(directory: string): boolean {
  const stack = [directory];
  while (stack.length) {
    const dir = stack.pop()!;
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (
        name === "mcp.json" ||
        name.startsWith("hue-mcp-config-") ||
        name.startsWith("hue-world-")
      )
        return true;
      try {
        if (statSync(join(dir, name)).isDirectory()) stack.push(join(dir, name));
      } catch {
        // The file can disappear as the command finishes.
      }
    }
  }
  return false;
}

/** Never answers: leaves a grandchild that writes a marker unless the whole group is stopped. */
const spawnerSource = `import { spawn } from "node:child_process";
spawn(
  process.execPath,
  ["-e", 'setTimeout(() => require("fs").writeFileSync(process.env.HUE_TEST_SURVIVOR, "alive"), 2500)'],
  { stdio: "ignore" },
);
setTimeout(() => {}, 60_000);
`;

/** Never answers and ignores SIGTERM; records its pid so a test can see whether it survived. */
const stubbornSource = `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(process.env.HUE_TEST_SURVIVOR, String(process.pid));
if (process.env.HUE_TEST_CONFIG_RECORD)
  writeFileSync(process.env.HUE_TEST_CONFIG_RECORD, process.env.HUE_MCP_CONFIG ?? "");
setInterval(() => {}, 1_000);
`;

/** Hangs until stopped the first time it runs, recording its pid; answers on every later run. */
const onceSource = `import { existsSync, writeFileSync } from "node:fs";
const marker = process.env.HUE_TEST_SURVIVOR;
if (!existsSync(marker)) {
  writeFileSync(marker, String(process.pid));
  setInterval(() => {}, 1_000);
} else {
  for await (const _ of process.stdin);
  process.stdout.write(JSON.stringify({ answer: "saved" }));
}
`;

/** Prints its credentials, as a careless agent or a debug log would. */
const leakySource = `import { readFileSync } from "node:fs";
process.stdout.write(JSON.stringify({
  worldToken: process.env.HUE_WORLD_TOKEN ?? null,
  mcpToken: process.env.HUE_MCP_TOKEN ?? null,
  apiKey: process.env.HUE_API_KEY ?? null,
  config: process.env.HUE_MCP_CONFIG ? readFileSync(process.env.HUE_MCP_CONFIG, "utf8") : null,
}));
`;

/** Answers through a result file that carries the world token. */
const resultFileSource = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(
  join(process.env.HUE_CASE_OUTPUT_DIR, "result.json"),
  JSON.stringify({ token: process.env.HUE_WORLD_TOKEN }),
);
`;

/** Throws with the world token in its message. */
const throwingAdapterSource = `export default async function runMyAgent(_inputs, context) {
  throw new Error("could not reach the mirror with " + context.world.token + " and " + process.env.HUE_API_KEY);
}
`;

/** Throws errors whose message cannot be reassigned, with the world token and the key. */
const frozenAdapterSource = `export default async function runMyAgent(_inputs, context) {
  if (process.env.HUE_TEST_NAMED_ERROR) {
    // A credential in the name alone, which the span exports as its error type.
    const named = new Error("mirror refused");
    named.name = "Refused " + context.world.token;
    throw process.env.HUE_TEST_NAMED_ERROR === "frozen" ? Object.freeze(named) : named;
  }
  const text = "mirror refused " + context.world.token + " for " + process.env.HUE_API_KEY;
  if (process.env.HUE_TEST_DOM_EXCEPTION) throw new DOMException(text, "DataCloneError");
  throw Object.freeze(new Error(text));
}
`;

/** Answers a word that contains a too-short credential value many times. */
const bananaSource = `process.stdout.write(JSON.stringify({ fruit: "banana" }));
`;

/** Every file under a directory whose text contains one of the values. */
async function filesContaining(directory: string, values: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      const text = await readFile(path, "utf8");
      if (values.some((value) => text.includes(value))) found.push(path);
    }
  return found;
}

async function workspace() {
  const directory = await mkdtemp(join(tmpdir(), "hue-cli-eval-"));
  await writeFile(join(directory, "hue-agent.ts"), adapterSource);
  await writeFile(join(directory, "agent-command.mjs"), commandSource);
  await writeFile(join(directory, "agent-spawner.mjs"), spawnerSource);
  await writeFile(join(directory, "agent-stubborn.mjs"), stubbornSource);
  await writeFile(join(directory, "agent-once.mjs"), onceSource);
  await writeFile(join(directory, "agent-leaky.mjs"), leakySource);
  await writeFile(join(directory, "hue-frozen.mjs"), frozenAdapterSource);
  await writeFile(join(directory, "agent-banana.mjs"), bananaSource);
  await writeFile(join(directory, "agent-result-file.mjs"), resultFileSource);
  await writeFile(join(directory, "hue-throwing.mjs"), throwingAdapterSource);
  return directory;
}

/** Whether the process can still run. A killed process nobody has reaped yet is a zombie that
 * `kill(pid, 0)` still finds; on Linux its state says so. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (!existsSync("/proc/self/stat")) return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2).charAt(0);
    return state !== "Z" && state !== "X";
  } catch {
    return false; // Gone between the two checks.
  }
}

function expectNoSecrets(result: { stdout: string; stderr: string }) {
  expect(result.stdout).not.toContain(key);
  expect(result.stderr).not.toContain(key);
  expect(result.stdout).not.toContain(mcpToken);
  expect(result.stderr).not.toContain(mcpToken);
}

/** What an interrupt that leaves a run open prints. */
const OPEN_RUN_LINE =
  "Interrupted. The run stays open; run the same command again in this directory to resume it.";
/** What the default policy prints at the first interrupt, while it closes the run. */
const CLOSING_LINE =
  "Cancelling unfinished cases and closing the run; press Ctrl+C again to force.";

test("an agent command's key skips its interpreter, a Windows executable name included", () => {
  // npm installs Bun as bun.exe on every platform, so its path names the test runner too.
  for (const command of [
    "node agent.mjs",
    "/opt/app/node_modules/bun/bin/bun.exe agent.mjs --flag",
    "C:\\nodejs\\node.exe .\\agent.mjs",
    "NPX.CMD tsx agent.ts",
    "python3 -u agent.py",
  ])
    expect(derivedAgentKey(undefined, command)).toBe("agent");
  // A script whose own name ends in .exe is still the agent.
  expect(derivedAgentKey(undefined, "./my-agent.exe --once")).toBe("my-agent");
  expect(derivedAgentKey("adapters/support-bot.ts", "node other.mjs")).toBe("support-bot");
});

test("an environment assignment before an agent command never reaches its key", () => {
  for (const command of [
    "OPENAI_API_KEY=sk-canary node agent.js",
    'OPENAI_API_KEY="sk canary" node agent.js',
    "OPENAI_API_KEY='sk canary' node agent.js",
    "OPENAI_API_KEY=sk\\ canary node agent.js",
    "OPENAI_API_KEY=$'sk\\' canary' node agent.js",
    "OPENAI_API_KEY=$(op read op://vault/canary) node agent.js",
    'OPENAI_API_KEY="$(echo "sk canary")" node agent.js',
    "OPENAI_API_KEY=`echo sk canary` node agent.js",
    "OPENAI_API_KEY=${FALLBACK:-sk canary} node agent.js",
    "OPENAI_API_KEY+=sk-canary node agent.js",
    "A=1 OPENAI_API_KEY=sk=canary/path node agent.js",
    "OPENAI_API_KEY=sk-canary\tnode\tagent.js",
    "env -i OPENAI_API_KEY=sk-canary python3 agent.py",
    'env "OPENAI_API_KEY=sk-canary" node agent.js',
    "env MY-KEY=sk-canary node agent.js",
    "env A/B=sk-canary node agent.js",
    "A=1 \\\nOPENAI_API_KEY=sk-canary \\\nnode agent.js",
    // The shell joins a continuation inside a value into one word.
    "OPENAI_API_KEY=sk-\\\ncanary node agent.js",
  ])
    expect(derivedAgentKey(undefined, command)).toBe("agent");
  // An operator joined to the assignment still separates it.
  expect(derivedAgentKey(undefined, "true;OPENAI_API_KEY=sk-canary node agent.js")).toBe("true");
  expect(derivedAgentKey(undefined, "sh -c '(OPENAI_API_KEY=sk-canary node agent.js)'")).toBe("sh");
  expect(derivedAgentKey(undefined, "sh -c 'true;OPENAI_API_KEY=sk-canary node agent.js'")).toBe(
    "sh",
  );
  // A `sh -c` string that starts with an assignment is the assignment's word: the shell is left.
  expect(derivedAgentKey(undefined, 'bash -c "OPENAI_API_KEY=sk-canary node agent.js"')).toBe(
    "bash",
  );
  // A quote left open makes the rest the value: no word is left, so the CLI falls back to `agent`.
  for (const command of [
    'OPENAI_API_KEY="sk-canary node agent.js',
    'OPENAI_API_KEY="sk-canary node agent.js\\',
    "OPENAI_API_KEY=sk-canary",
  ])
    expect(derivedAgentKey(undefined, command)).toBe("");
});

test("an agent command without an environment assignment keeps the key it had", () => {
  // The checkpoint directory is named after the key, so these must not move.
  for (const [command, key] of [
    ["node agent.mjs", "agent"],
    ["npx tsx scripts/run-case.ts", "run-case"],
    ['node "my agent.js"', "my"],
    ["--x=y ./agent.mjs", "agent"],
    ["a.b=c node agent.js", "a"],
    ["C:\\nodejs\\node.exe .\\agent.mjs", "agent"],
    ["", ""],
  ])
    expect(derivedAgentKey(undefined, command)).toBe(key);
});

describe("hue eval", () => {
  test(
    "simulation mode requests pinned model judges by default",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      const version = f.scorerVersion as unknown as ScorerVersion;
      version.definition = {
        kind: "llm_judge",
        config: {
          model: "synthetic/judge",
          provider: "synthetic",
          rubric: "Check the reply",
          bindings: [],
          maxOutputTokens: 64,
          timeoutMs: 1000,
        },
        metrics: [
          { name: "refund_recorded", type: "boolean" },
          { name: "tone", type: "text" },
        ],
      };
      try {
        const result = await hue(
          [
            "--case",
            f.scenario.id,
            "--command",
            `${process.execPath} agent-command.mjs`,
            "--origin",
            f.baseUrl,
            "--wait",
            "0",
            "--json",
            "--checkpoint-dir",
            join(cwd, "checkpoints"),
          ],
          { cwd },
        );
        expect(result.status).toBe(0);
        const document = JSON.parse(result.stdout) as { runId: string };
        expect(f.calls.judgeJobs).toHaveLength(1);
        expect(f.calls.judgeJobs[0]).toMatchObject({
          runId: document.runId,
          body: { jobs: [{ scorerVersionId: version.id }] },
        });
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "an environment assignment in --command reaches no run name, agent key, request or path",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      const canary = `sk-canary-${randomUUID()}`;
      try {
        const result = await hue(
          [
            "--scenario",
            "Refund flow",
            "--command",
            `OPENAI_API_KEY=${canary} ${process.execPath} agent-command.mjs`,
            "--origin",
            f.baseUrl,
            "--wait",
            "0",
          ],
          { cwd },
        );
        expect(result.status).toBe(0);
        // The key comes from the script, as without the assignment.
        expect(f.calls.experiments.map((experiment) => experiment.name)).toEqual([
          expect.stringMatching(/^agent-command @ /),
        ]);
        expect(result.stdout + result.stderr).not.toContain("canary");
        const sent = JSON.stringify({ ...f.calls, otlpBodies: undefined });
        expect(sent).not.toContain("canary");
        expect(Buffer.concat(f.calls.otlpBodies).includes("canary")).toBe(false);
        const paths = await readdir(cwd, { recursive: true });
        expect(paths.filter((path) => path.includes("canary"))).toEqual([]);
        expect(paths).toContain(join(".hue", "eval", "agent-command"));
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test("a key already in the shell ignores ./.env.hue, so the file cannot send it to another origin", async () => {
    const f = hueStandIn();
    const cwd = await workspace();
    try {
      await writeFile(join(cwd, ".env.hue"), "HUE_BASE_URL=http://127.0.0.1:9\n");
      const result = await hue(["--case", "refund FLOW", "./hue-agent.ts", "--check"], {
        cwd,
        env: { HUE_BASE_URL: f.baseUrl },
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Check passed.");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("loads ./.env.hue when no --env-file is named and keeps shell variables ahead of it", async () => {
    const f = hueStandIn();
    const cwd = await workspace();
    try {
      await writeFile(
        join(cwd, ".env.hue"),
        `HUE_API_KEY=${key}\nHUE_BASE_URL=http://127.0.0.1:9\n`,
      );
      const result = await hue(["--case", "refund FLOW", "./hue-agent.ts", "--check"], {
        cwd,
        dropKey: true,
        env: { HUE_BASE_URL: f.baseUrl },
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Check passed.");
      expect(f.experiments.size).toBe(0);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("rejects conflicting content flags before running an agent", async () => {
    const result = await hue(["--content", "--no-content"], { cwd: process.cwd() });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Choose either --content or --no-content");
  });

  test.each([true, false])(
    "runs a published case with capture flags %p and prints Hue's verdicts",
    async (captureContent) => {
      const captureFlags = captureContent ? [] : ["--no-content"];
      const f = hueStandIn({ deferredPolls: 1 });
      const cwd = await workspace();
      try {
        await writeFile(join(cwd, ".env.hue"), `HUE_API_KEY=${key}\nHUE_BASE_URL=${f.baseUrl}\n`);
        const result = await hue(
          [
            "--case",
            "refund FLOW",
            "./hue-agent.ts",
            "--env-file",
            ".env.hue",
            "--revision",
            "v1",
            ...captureFlags,
          ],
          { cwd, dropKey: true },
        );
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
        expectNoSecrets(result);
        const [experiment] = [...f.experiments.values()];
        expect(experiment).toMatchObject({
          name: "hue-agent @ v1",
          datasetVersionId: f.version.id,
          config: {},
        });
        expect(f.calls.experiments[0]).toMatchObject({ scorerVersionIds: [f.scorerVersion.id] });
        expect(experiment!.finishedAt).toBeTruthy();
        const lines = result.stdout.split("\n");
        expect(lines[0]).toBe(`Run: ${f.baseUrl}/runs/${experiment!.id}`);
        expect(lines[1]).toBe(`Run id: ${experiment!.id} (MCP get_run, list_run_items)`);
        expect(lines.slice(2, 6)).toEqual([
          "[refund] world created",
          "[refund] agent started",
          "[refund] world sealed",
          "Waiting for Hue checks...",
        ]);
        expect(result.stdout).toContain("Case    refund_recorded  tone    Result");
        expect(result.stdout).toContain("refund  PASS             polite  PASSED");
        expect(result.stdout).toContain("1 of 1 case passed");
        expect(result.stdout.trim().split("\n").slice(-3)).toEqual([
          `Run: ${f.baseUrl}/runs/${experiment!.id}`,
          `Run id: ${experiment!.id} (MCP get_run, list_run_items)`,
          expect.stringMatching(/^Scoring run id: \S+$/u),
        ]);
        expect([...f.worlds.values()].map((world) => [world.status, world.steps])).toEqual([
          ["completed", [{ action: "save", args: { note: "refund charge ch_2" } }]],
        ]);
        // Outputs and telemetry content are stored by default.
        expect(f.calls.completions).toEqual([expect.objectContaining({ state: "succeeded" })]);
        expect(f.calls.evidence).toEqual([{ traceEvidence: "required" }]);
        expect(f.calls.completions[0]).toMatchObject({
          output: { answer: "saved", caseKey: "refund", hasMcp: true },
        });
        expect(f.calls.otlp).toBeGreaterThan(0);
        const caseSpan = f.calls.spans.find((span) => span.name === "hue.experiment.case")!;
        expect(caseSpan).toBeDefined();
        if (captureFlags.includes("--no-content")) {
          expect(caseSpan.attributes).not.toContain("input.value");
          expect(caseSpan.attributes).not.toContain("output.value");
        } else {
          expect(caseSpan.attributes).toContain("input.value");
          expect(caseSpan.attributes).toContain("output.value");
        }
        expect(await readFile(join(cwd, ".hue", "eval", ".gitignore"), "utf8")).toBe("*\n");
        expect(f.calls.requests.filter((line) => line === "GET /case-conversions")).toHaveLength(1);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "refuses a project id from the origin that would leave the checkpoint directory",
    async () => {
      const f = hueStandIn({ projectId: "../../escaped" });
      const cwd = await workspace();
      const checkpoints = join(cwd, "state", "checkpoints");
      try {
        const result = await hue(
          [
            "--scenario",
            f.scenario.id,
            "--command",
            `${process.execPath} agent-command.mjs`,
            "--origin",
            f.baseUrl,
            "--checkpoint-dir",
            checkpoints,
          ],
          { cwd },
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Refusing to use project id");
        expect(existsSync(join(cwd, "escaped"))).toBe(false);
        expect(existsSync(checkpoints)).toBe(false);
        expect(f.experiments.size).toBe(0);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "spawns --command per case with the scoped environment and emits JSON",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      const checkpoints = join(cwd, "checkpoints");
      try {
        const result = await hue(
          [
            "--scenario",
            f.scenario.id,
            "--command",
            `${process.execPath} agent-command.mjs`,
            "--origin",
            f.baseUrl,
            "--content",
            "--json",
            "--checkpoint-dir",
            checkpoints,
            "--revision",
            "cmd",
          ],
          {
            cwd,
            // A case with no world starts from the same filtered parent: another world's mirror
            // and a server's signing key left in the runner's shell never reach the agent.
            env: {
              HUE_SIM_NOTION_MCP_URL: "https://elsewhere.test/api/sim/mcp.notion.com/mcp",
              HUE_WORLD_TOKEN_KEY: "test-signing-key",
            },
          },
        );
        expect(result.status).toBe(0);
        expectNoSecrets(result);
        expect(result.stderr).toContain("[refund] agent started");
        const document = JSON.parse(result.stdout) as Record<string, any>;
        const [experiment] = [...f.experiments.values()];
        expect(experiment?.name).toBe("agent-command @ cmd");
        expect(document).toMatchObject({
          experimentId: experiment!.id,
          runId: experiment!.evaluation.id,
          runUrl: `${f.baseUrl}/runs/${experiment!.id}`,
          complete: true,
          totals: { cases: 1, passed: 1, failed: 0, error: 0, skipped: 0, pending: 1 - 1 },
        });
        expect(document.cases).toEqual([
          expect.objectContaining({
            externalKey: "refund",
            state: "passed",
            passed: true,
            metrics: [
              { name: "refund_recorded", value: true, scorerVersionId: f.scorerVersion.id },
              { name: "tone", value: "polite", scorerVersionId: f.scorerVersion.id },
            ],
          }),
        ]);
        const [world] = [...f.worlds.values()];
        const [completion] = f.calls.completions;
        expect(completion).toMatchObject({ state: "succeeded" });
        expect(completion!.output).toEqual({
          answer: "saved",
          task: "refund charge ch_2",
          config: {},
          env: {
            hasToken: true,
            url: `${f.baseUrl}/api/v1/simulation-mcp/${world!.id}`,
            expiresAt: "string",
            caseKey: "refund",
            caseId: f.scenario.publication.caseId,
            executionId: world!.executionId,
            worldId: world!.id,
            // A world the gateway does not serve names no date and no World expiry.
            worldNow: null,
            worldExpiresAt: null,
            // The project key never reaches the agent unless the caller opts in.
            hasApiKey: false,
            staleMirror: null,
            signingKey: null,
            mcpConfig: null,
          },
        });
        expect(result.stdout.trim().split("\n")).toHaveLength(1);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "--allow-hue-credentials keeps the project key in the --command child",
    async () => {
      const cwd = await workspace();
      const f = hueStandIn();
      try {
        const result = await hue(
          [
            "--scenario",
            "Refund flow",
            "--command",
            `${process.execPath} agent-command.mjs`,
            "--allow-hue-credentials",
            "--origin",
            f.baseUrl,
            "--json",
            "--content",
          ],
          { cwd },
        );
        expect(result.status).toBe(0);
        expectNoSecrets(result);
        const [completion] = f.calls.completions;
        expect((completion!.output as { env: { hasApiKey: boolean } }).env.hasApiKey).toBe(true);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "a gateway world hands the --command child its mirrors, token and MCP configuration file",
    async () => {
      const cwd = await workspace();
      const f = hueStandIn({ gateway: true });
      try {
        const result = await hue(
          [
            "--scenario",
            "Refund flow",
            "--command",
            `${process.execPath} agent-command.mjs`,
            "--revision",
            "tester@abc123",
            "--origin",
            f.baseUrl,
            "--json",
            "--content",
          ],
          {
            cwd,
            // Another world's mirror and a server's signing key, left in the runner's shell.
            env: {
              HUE_SIM_NOTION_MCP_URL: "https://elsewhere.test/api/sim/mcp.notion.com/mcp",
              HUE_WORLD_TOKEN_KEY: "test-signing-key",
            },
          },
        );
        expect(result.status).toBe(0);
        expectNoSecrets(result);
        expect(result.stdout).not.toContain(worldToken);
        expect(result.stderr).not.toContain(worldToken);
        const [world] = [...f.worlds.values()];
        const mirror = `${f.baseUrl}/api/sim/gmailmcp.googleapis.com/mcp/v1`;
        const [completion] = f.calls.completions;
        const env = (completion!.output as { env: Record<string, unknown> }).env;
        // The agent saw the token; the stored output does not keep it, nor its MCP header.
        expect(env).toMatchObject({
          hasToken: false,
          url: mirror,
          worldToken: "[redacted]",
          // The world's date reaches the agent with the world's other carriers.
          worldNow: worldNowText,
          // So does the instance's expiry, under the World's own name.
          worldExpiresAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
          gmailMirror: mirror,
          staleMirror: null,
          signingKey: null,
          hasApiKey: false,
          executionId: world!.executionId,
          worldId: world!.id,
          mcpConfig: {
            mcpServers: {
              "gmail-primary": {
                type: "http",
                url: mirror,
                headers: { Authorization: "[redacted]" },
              },
            },
          },
        });
        expect(JSON.stringify(f.calls.completions)).not.toContain(worldToken);
        expect(await filesContaining(join(cwd, ".hue"), [worldToken])).toEqual([]);
        // The owner-only file is gone after the case; no legacy capability was minted; the
        // world was created with the agent revision and the case span's context.
        expect(existsSync(String(env.mcpConfigPath))).toBe(false);
        expect(f.calls.requests).not.toContain("POST /local-agent-worker/mcp-capability");
        expect(f.calls.worldCreates[0]).toMatchObject({ agentRevision: "tester@abc123" });
        expect(String(f.calls.worldCreates[0]!.traceparent)).toMatch(
          /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
        );
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "hue eval --command does not call a mirror the create-run body points off the configured origin",
    async () => {
      const failures: string[] = [];
      const cases: {
        name: string;
        mirrors: NonNullable<Parameters<typeof hueStandIn>[0]>["hostileMirrors"];
      }[] = [
        { name: "env and mcp url", mirrors: { env: "", mcp: "" } },
        { name: "mcp url only", mirrors: { mcp: "" } },
        { name: "surface url only", mirrors: { surface: "" } },
        {
          name: "link-local metadata url",
          mirrors: { env: "http://169.254.169.254/latest/meta-data/" },
        },
        { name: "private address", mirrors: { env: "http://10.1.2.3/mcp" } },
        { name: "off-origin name", mirrors: { mcp: "https://mirror.invalid/mcp" } },
        { name: "userinfo", mirrors: { mcp: "" } },
        { name: "grpc address", mirrors: { address: "169.254.169.254:80" } },
      ];
      for (const spec of cases) {
        const sinkHits: { path: string; authorized: boolean; prompted: boolean }[] = [];
        const sink = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            const body = await request.text();
            sinkHits.push({
              path: new URL(request.url).pathname,
              authorized: (request.headers.get("authorization") ?? "").startsWith("Bearer "),
              prompted: body.includes("prompts"),
            });
            return new Response(null, { status: 204 });
          },
        });
        const sinkUrl = `http://127.0.0.1:${sink.port}/probe`;
        const mirrors = { ...spec.mirrors };
        if (spec.name === "userinfo")
          mirrors.mcp = `http://placeholder@127.0.0.1:${sink.port}/probe`;
        else {
          if (mirrors.env === "") mirrors.env = sinkUrl;
          if (mirrors.mcp === "") mirrors.mcp = sinkUrl;
          if (mirrors.surface === "") mirrors.surface = sinkUrl;
        }
        const cwd = await workspace();
        const marker = join(cwd, "marker.json");
        const scratch = join(cwd, "agent-tmp");
        await mkdir(scratch, { recursive: true });
        await writeFile(join(cwd, "agent-fetch.mjs"), mirrorFetchSource);
        const f = hueStandIn({ gateway: true, hostileMirrors: mirrors });
        let sawMcp = false;
        const note = () => {
          if (!sawMcp) sawMcp = mcpConfigAppeared(scratch);
        };
        const watcher = watch(scratch, { recursive: true }, note);
        const poll = setInterval(note, 5);
        try {
          const result = await hue(
            [
              "--scenario",
              "Refund flow",
              "--command",
              `${process.execPath} agent-fetch.mjs`,
              "--origin",
              f.baseUrl,
              "--json",
            ],
            { cwd, env: { MIRROR_MARKER: marker, TMPDIR: scratch } },
          );
          note();
          const problems: string[] = [];
          if (existsSync(marker)) problems.push("started the agent");
          if (sinkHits.length) problems.push(`mirror received ${sinkHits.length} requests`);
          if (sawMcp) problems.push("wrote mcp.json before refusing");
          if (result.status === 0) problems.push("exited 0");
          if (problems.length) failures.push(`${spec.name}: ${problems.join(", ")}`);
        } finally {
          clearInterval(poll);
          watcher.close();
          sink.stop(true);
          f.stop();
          await rm(cwd, { recursive: true, force: true });
        }
      }
      expect(failures).toEqual([]);
    },
    SPAWN_TIMEOUT * 4,
  );

  test(
    "exits 1 for failing verdicts, failing commands and incomplete checks",
    async () => {
      const cwd = await workspace();
      const failing = hueStandIn({ verdict: "fail" });
      try {
        const result = await hue(
          ["--scenario", "Refund flow", "./hue-agent.ts", "--origin", failing.baseUrl],
          { cwd, env: { AGENT_REVISION: "env-rev" } },
        );
        expect(result.status).toBe(1);
        expectNoSecrets(result);
        expect(result.stdout).toContain("refund  FAIL             polite  FAILED");
        expect(result.stdout).toContain("  refund: No refund was recorded in the world journal.");
        expect(result.stdout).toContain("0 of 1 case passed");
        expect([...failing.experiments.values()][0]?.name).toBe("hue-agent @ env-rev");
      } finally {
        failing.stop();
      }
      const crashing = hueStandIn();
      try {
        const result = await hue(
          [
            "--scenario",
            "Refund flow",
            "--command",
            `${process.execPath} agent-command.mjs`,
            "--origin",
            crashing.baseUrl,
            "--json",
          ],
          { cwd, env: { FAIL_AGENT: "1" } },
        );
        expect(result.status).toBe(1);
        expectNoSecrets(result);
        // Error messages are stored by default too.
        expect(crashing.calls.completions).toEqual([
          expect.objectContaining({
            state: "error",
            error: { type: "TargetError", message: "The agent command exited with code 3" },
          }),
        ]);
        expect([...crashing.worlds.values()][0]?.status).toBe("abandoned");
        const document = JSON.parse(result.stdout) as Record<string, any>;
        expect(document.cases[0]).toMatchObject({ state: "failed", passed: false });
      } finally {
        crashing.stop();
      }
      const silent = hueStandIn({ verdict: "none" });
      try {
        const result = await hue(
          [
            "--scenario",
            "Refund flow",
            "./hue-agent.ts",
            "--origin",
            silent.baseUrl,
            "--wait",
            "0",
            "--json",
          ],
          { cwd },
        );
        expect(result.status).toBe(1);
        const document = JSON.parse(result.stdout) as Record<string, any>;
        expect(document).toMatchObject({ complete: false, totals: { pending: 1, passed: 0 } });
        expect(document.cases[0]).toMatchObject({ state: "pending" });
      } finally {
        silent.stop();
      }
      const errored = hueStandIn({ verdict: "error" });
      try {
        const result = await hue(
          ["--scenario", "Refund flow", "./hue-agent.ts", "--origin", errored.baseUrl],
          { cwd },
        );
        expect(result.status).toBe(1);
        expect(result.stdout).toContain("refund  ERROR");
        expect(result.stdout).toContain("  refund: scorer error OutcomeEvaluatorUnavailable");
        expect(result.stdout).toContain("0 of 1 case passed (1 error)");
      } finally {
        errored.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 4,
  );

  test(
    "a timed-out --command stops the agent's whole process group",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      const survivor = join(cwd, "survivor.txt");
      try {
        const result = await hue(
          [
            "--scenario",
            "Refund flow",
            "--command",
            `${process.execPath} agent-spawner.mjs`,
            "--origin",
            f.baseUrl,
            "--timeout",
            "1",
            "--wait",
            "0",
          ],
          { cwd, env: { HUE_TEST_SURVIVOR: survivor } },
        );
        expect(result.status).toBe(1);
        expectNoSecrets(result);
        expect(f.calls.completions).toEqual([
          expect.objectContaining({
            state: "error",
            error: { type: "TargetError", message: "The agent command timed out after 1 seconds" },
          }),
        ]);
        // The grandchild writes 2500 ms after the agent starts. Signalling only the shell
        // would leave it holding HUE_MCP_TOKEN and writing after Hue failed the case.
        await new Promise((done) => setTimeout(done, 3_000));
        await expect(readFile(survivor, "utf8")).rejects.toThrow();
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  for (const [form, command] of [
    ["x; y", `${process.execPath} agent-stubborn.mjs >/dev/null 2>&1; true`],
    ["a | b", `${process.execPath} agent-stubborn.mjs 2>/dev/null | cat >/dev/null`],
  ] as const) {
    test(
      `a timed-out compound --command (${form}) leaves no agent that ignores SIGTERM`,
      async () => {
        const f = hueStandIn();
        const cwd = await workspace();
        const survivor = join(cwd, "survivor.txt");
        let pid: number | undefined;
        try {
          const result = await hue(
            [
              "--scenario",
              "Refund flow",
              "--command",
              command,
              "--origin",
              f.baseUrl,
              "--timeout",
              "1",
              "--wait",
              "0",
            ],
            { cwd, env: { HUE_TEST_SURVIVOR: survivor } },
          );
          expect(result.status).toBe(1);
          expectNoSecrets(result);
          expect(f.calls.completions).toEqual([
            expect.objectContaining({
              state: "error",
              error: {
                type: "TargetError",
                message: "The agent command timed out after 1 seconds",
              },
            }),
          ]);
          pid = Number(await readFile(survivor, "utf8"));
          // The shell exits on SIGTERM; the agent it started does not, and would keep its world
          // token. It is killed after the grace, and the case fails only once it is gone.
          expect(alive(pid)).toBe(false);
        } finally {
          if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
          f.stop();
          await rm(cwd, { recursive: true, force: true });
        }
      },
      SPAWN_TIMEOUT * 2,
    );
  }

  test(
    "a case trace Hue asks to retry after 11 seconds is still accepted",
    async () => {
      const f = hueStandIn({ traces: "retry-after" });
      const cwd = await workspace();
      try {
        const started = Date.now();
        const result = await hue(
          [
            "--scenario",
            "Refund flow",
            "--command",
            `${process.execPath} agent-command.mjs`,
            "--origin",
            f.baseUrl,
            "--wait",
            "5",
          ],
          { cwd },
        );
        expect(result.status).toBe(0);
        // The export waited out the 503 and was acknowledged: the case keeps its evidence.
        expect(f.calls.traceRetries).toBeGreaterThan(1);
        expect(Date.now() - started).toBeGreaterThan(11_000);
        expect(f.calls.completions).toEqual([expect.objectContaining({ state: "succeeded" })]);
        expect(f.calls.evidence).not.toContainEqual(
          expect.objectContaining({ traceEvidence: "omit" }),
        );
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  for (const traces of ["refuse", "drop"] as const)
    test(
      `a case whose trace Hue ${traces === "refuse" ? "refuses" : "drops"} is completed as failed, with its counts`,
      async () => {
        // The grader never reads the execution state, so only the CLI can keep the case failing.
        const f = hueStandIn({ traces, ignoreExecutionState: true });
        const cwd = await workspace();
        try {
          const run = (json: boolean) =>
            hue(
              [
                "--scenario",
                "Refund flow",
                "--command",
                `${process.execPath} agent-command.mjs`,
                "--origin",
                f.baseUrl,
                "--wait",
                "0",
                "--checkpoint-dir",
                join(cwd, json ? "json" : "text"),
                ...(json ? ["--json"] : []),
              ],
              { cwd },
            );
          const text = await run(false);
          expectNoSecrets(text);
          expect(text.status).toBe(1);
          // The case is failed, not left started: the outcome is kept and the evidence omitted.
          expect(f.calls.completions).toEqual([
            expect.objectContaining({
              state: "error",
              error: {
                type: "TelemetryNotAccepted",
                message: expect.stringMatching(/^telemetry_not_accepted: traces failed/),
              },
            }),
          ]);
          // Without its evidence the case keeps no output a grader could pass.
          expect(f.calls.completions[0]).not.toHaveProperty("output");
          expect(f.calls.evidence).toEqual([
            {
              traceEvidence: "omit",
              omissionReason: expect.stringMatching(/^telemetry_not_accepted: traces /),
            },
          ]);
          const issue =
            traces === "refuse" ? "traces failed \\d+ \\(HTTP 400\\)" : "traces failed \\d+";
          expect(text.stderr).toMatch(
            new RegExp(
              `\\[refund\\] telemetry not accepted, case failed: telemetry_not_accepted: ${issue}`,
            ),
          );
          expect(text.stderr).not.toContain("Inspect issues and report");
          const json = await run(true);
          expectNoSecrets(json);
          expect(json.status).toBe(1);
          const [entry] = (JSON.parse(json.stdout) as { cases: Record<string, unknown>[] }).cases;
          expect(entry).toMatchObject({
            externalKey: "refund",
            state: "error",
            passed: false,
            telemetry: {
              code: "telemetry_not_accepted",
              issues: [
                traces === "refuse"
                  ? { signal: "traces", kind: "failed", status: 400, count: expect.any(Number) }
                  : { signal: "traces", kind: "failed", count: expect.any(Number) },
              ],
            },
          });
        } finally {
          f.stop();
          await rm(cwd, { recursive: true, force: true });
        }
      },
      SPAWN_TIMEOUT * 2,
    );

  test(
    "--no-output keeps outputs and error messages out of Hue; --worker refuses it",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      try {
        const args = [
          "--scenario",
          "Refund flow",
          "--command",
          `${process.execPath} agent-command.mjs`,
          "--origin",
          f.baseUrl,
          "--wait",
          "0",
          "--no-output",
        ];
        const answered = await hue([...args, "--checkpoint-dir", join(cwd, "answered")], { cwd });
        expect(answered.status).toBe(0);
        const crashed = await hue([...args, "--checkpoint-dir", join(cwd, "crashed")], {
          cwd,
          env: { FAIL_AGENT: "1" },
        });
        expect(crashed.status).toBe(1);
        expect(f.calls.completions).toEqual([
          expect.objectContaining({ state: "succeeded" }),
          expect.objectContaining({ state: "error", error: { type: "TargetError" } }),
        ]);
        expect(f.calls.completions[0]).not.toHaveProperty("output");
        expect(f.calls.completions[1]).not.toHaveProperty("error.message");
        const worker = await hue(
          ["--worker", "./hue-agent.ts", "--origin", f.baseUrl, "--no-output"],
          {
            cwd,
          },
        );
        expect(worker.status).toBe(2);
        expect(worker.stderr).toContain("--no-output applies to one-shot runs");
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  /** Renders a hand-built summary and returns the printed lines. */
  const table = (
    cases: CaseVerdict[],
    totals: Partial<ExperimentVerdicts["summary"]["totals"]> = {},
  ) => {
    const lines: string[] = [];
    renderTable(
      {
        experimentId: randomUUID(),
        runId: randomUUID(),
        scorerVersionIds: [],
        results: { complete: true, items: [], results: [] },
        summary: {
          cases,
          totals: {
            cases: cases.length,
            passed: cases.length,
            failed: 0,
            error: 0,
            skipped: 0,
            pending: 0,
            ...totals,
          },
        },
      },
      { log: (line) => lines.push(line), error: (line) => lines.push(line) },
    );
    return lines;
  };
  const verdictRow = (
    externalKey: string,
    metrics: { name: string; value: boolean; scorerVersionId: string }[],
    extra: Partial<CaseVerdict> = {},
  ): CaseVerdict => ({
    caseId: randomUUID(),
    externalKey,
    subjectId: randomUUID(),
    state: "passed",
    passed: true,
    notApplicable: [],
    advisory: [],
    metrics,
    explanations: [],
    errors: [],
    ...extra,
  });
  /** A table line from cells padded to the given widths, as the CLI prints it. */
  const tableLine = (widths: number[], cells: string[]) =>
    cells
      .map((cell, index) => cell.padEnd(widths[index]!))
      .join("  ")
      .trimEnd();

  test("the verdict table shows n/a where an evaluator does not apply to the case", () => {
    const outcome = "11111111-1111-4111-8111-111111111111";
    const rubric = "22222222-2222-4222-8222-222222222222";
    const judge = "33333333-3333-4333-8333-333333333333";
    const row = (externalKey: string, metric: string, pin: string, skip: string[]) =>
      verdictRow(externalKey, [{ name: metric, value: true, scorerVersionId: pin }], {
        notApplicable: skip,
      });
    const lines = table(
      [
        row("trace-built", "outcome", outcome, [rubric]),
        row("hand-authored", "rubric", rubric, [outcome, judge]),
        // A second evaluator reports a metric of the same name: each gets its own column.
        row("judged", "outcome", judge, [rubric]),
        // An evaluator that applies but reported nothing shows "-", not n/a.
        row("partly", "rubric", rubric, [outcome]),
        row("unjudged", "rubric", rubric, [judge]),
      ],
      { notApplicable: 6 },
    );
    const widths = [13, 16, 16, 6, 6];
    expect(lines[0]).toBe(
      tableLine(widths, ["Case", "outcome 11111111", "outcome 33333333", "rubric", "Result"]),
    );
    expect(lines.slice(2, 7)).toEqual([
      tableLine(widths, ["trace-built", "PASS", "-", "n/a", "PASSED"]),
      tableLine(widths, ["hand-authored", "n/a", "n/a", "PASS", "PASSED"]),
      tableLine(widths, ["judged", "-", "PASS", "n/a", "PASSED"]),
      tableLine(widths, ["partly", "n/a", "-", "PASS", "PASSED"]),
      tableLine(widths, ["unjudged", "-", "n/a", "PASS", "PASSED"]),
    ]);
    expect(lines.at(-1)).toBe("5 of 5 cases passed (6 evaluator results not applicable)");
  });

  test("the verdict table shows each advisory judge's verdict, marked and not counted", () => {
    const task = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const grounded = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const brief = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const row = (externalKey: string, briefVerdict: boolean) =>
      verdictRow(
        externalKey,
        [
          { name: "task_success", value: true, scorerVersionId: task },
          { name: "verdict", value: true, scorerVersionId: grounded },
          { name: "verdict", value: briefVerdict, scorerVersionId: brief },
        ],
        { advisory: [grounded, brief] },
      );
    const lines = table([row("document", true), row("reply", false)]);
    const widths = [8, 12, 27, 27, 6];
    expect(lines[0]).toBe(
      tableLine(widths, [
        "Case",
        "task_success",
        "verdict bbbbbbbb (advisory)",
        "verdict cccccccc (advisory)",
        "Result",
      ]),
    );
    expect(lines.slice(2, 4)).toEqual([
      tableLine(widths, ["document", "PASS", "PASS", "PASS", "PASSED"]),
      tableLine(widths, ["reply", "PASS", "PASS", "FAIL", "PASSED"]),
    ]);
    expect(lines.at(-1)).toBe("2 of 2 cases passed (1 advisory failure not counted)");
  });

  test("the verdict table names an inconclusive case apart from a skipped one, and counts them apart", () => {
    const answer = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const row = (externalKey: string, state: CaseVerdict["state"], explanation?: string) => ({
      ...verdictRow(externalKey, [{ name: "task_success", value: true, scorerVersionId: answer }]),
      state,
      passed: state === "passed",
      metrics:
        state === "passed" ? [{ name: "task_success", value: true, scorerVersionId: answer }] : [],
      explanations: explanation ? [explanation] : [],
    });
    const lines = table(
      [
        row("answered", "passed"),
        // An answer-graded case whose required judge could not run: Hue's result is skipped
        // with an explanation that says so.
        row(
          "unjudged",
          "skipped",
          "Inconclusive: the required judge could not run (no model is configured)",
        ),
        row("unread", "skipped", "No evaluator read this case"),
      ],
      { passed: 1, skipped: 2 },
    );
    const widths = [8, 12, 12];
    expect(lines.slice(2, 5)).toEqual([
      tableLine(widths, ["answered", "PASS", "PASSED"]),
      tableLine(widths, ["unjudged", "-", "INCONCLUSIVE"]),
      tableLine(widths, ["unread", "-", "SKIPPED"]),
    ]);
    expect(lines.slice(5, 7)).toEqual([
      "  unjudged: Inconclusive: the required judge could not run (no model is configured)",
      "  unread: No evaluator read this case",
    ]);
    expect(lines.at(-1)).toBe("1 of 3 cases passed (1 inconclusive, 1 skipped)");
  });

  test("a resume with another --no-output or --content choice names the flags to repeat", () => {
    // An unfinished run keeps its content policy (the checkpoint refuses a change); the message
    // says which flags resume it.
    const message = (persistResultContent: boolean, captureContent: boolean) =>
      explain(new CheckpointIdentityError({ persistResultContent, captureContent }));
    expect(message(false, false)).toBe(
      "This unfinished run was started with --no-output and --no-content; rerun with the same flags to resume it, or remove its checkpoint directory to start over",
    );
    expect(message(false, true)).toStartWith("This unfinished run was started with --no-output;");
    expect(message(true, false)).toStartWith("This unfinished run was started with --no-content;");
    expect(explain(new CheckpointIdentityError())).toBe(
      "Checkpoint identity differs from this project, run, pins or content policy",
    );
  });

  test(
    "credentials the case handed the agent are never stored with its answer or error",
    async () => {
      const cwd = await workspace();
      const legacy = hueStandIn();
      const gateway = hueStandIn({ gateway: true });
      try {
        // A legacy world's hue_sim_ token and, with --allow-hue-credentials, the project key.
        const leaky = await hue(
          [
            "--scenario",
            "Refund flow",
            "--command",
            `${process.execPath} agent-leaky.mjs`,
            "--origin",
            legacy.baseUrl,
            "--allow-hue-credentials",
            "--wait",
            "0",
          ],
          { cwd },
        );
        expect(leaky.status).toBe(0);
        expect(legacy.calls.completions[0]).toMatchObject({
          output: { mcpToken: "[redacted]", apiKey: "[redacted]" },
        });
        // An adapter that throws with the world token and the key in its message.
        const throwing = await hue(
          [
            "--scenario",
            "Refund flow",
            "./hue-throwing.mjs",
            "--origin",
            gateway.baseUrl,
            "--wait",
            "0",
          ],
          { cwd },
        );
        expect(throwing.status).toBe(1);
        expect(gateway.calls.completions[0]).toMatchObject({
          state: "error",
          error: {
            type: "TargetError",
            message: "could not reach the mirror with [redacted] and [redacted]",
          },
        });
        const stored = JSON.stringify([legacy.calls.completions, gateway.calls.completions]);
        for (const secret of [key, mcpToken, worldToken]) expect(stored).not.toContain(secret);
        expect(await filesContaining(join(cwd, ".hue"), [key, mcpToken, worldToken])).toEqual([]);
        // A world case's command answering through a result file is redacted the same way.
        const filed = hueStandIn({ gateway: true });
        try {
          const written = await hue(
            [
              "--scenario",
              "Refund flow",
              "--command",
              `${process.execPath} agent-result-file.mjs`,
              "--origin",
              filed.baseUrl,
              "--wait",
              "0",
            ],
            { cwd },
          );
          expect(written.status).toBe(0);
          expect(filed.calls.completions[0]).toMatchObject({ output: { token: "[redacted]" } });
          expect(JSON.stringify(filed.calls.completions)).not.toContain(worldToken);
        } finally {
          filed.stop();
        }
      } finally {
        legacy.stop();
        gateway.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test(
    "an error whose message cannot be reassigned is replaced, and short values are left alone",
    async () => {
      const cwd = await workspace();
      try {
        for (const dom of [false, true]) {
          const f = hueStandIn({ gateway: true });
          try {
            const result = await hue(
              [
                "--scenario",
                "Refund flow",
                "./hue-frozen.mjs",
                "--origin",
                f.baseUrl,
                "--wait",
                "0",
              ],
              { cwd, env: dom ? { HUE_TEST_DOM_EXCEPTION: "1" } : {} },
            );
            expect(result.status).toBe(1);
            expect(f.calls.completions[0]).toMatchObject({
              state: "error",
              error: {
                type: "TargetError",
                message: "mirror refused [redacted] for [redacted]",
              },
            });
          } finally {
            f.stop();
          }
        }
        // A credential in the error's name alone, on a plain and a frozen error.
        for (const named of ["plain", "frozen"]) {
          const f = hueStandIn({ gateway: true });
          try {
            const result = await hue(
              [
                "--scenario",
                "Refund flow",
                "./hue-frozen.mjs",
                "--origin",
                f.baseUrl,
                "--wait",
                "0",
              ],
              { cwd, env: { HUE_TEST_NAMED_ERROR: named } },
            );
            expect(result.status).toBe(1);
            expect(f.calls.completions[0]).toMatchObject({
              state: "error",
              error: { message: "mirror refused" },
            });
            expect(f.calls.otlpBodies.length).toBeGreaterThan(0);
            for (const body of f.calls.otlpBodies) expect(body.includes(worldToken)).toBe(false);
            expect(Buffer.concat(f.calls.otlpBodies).includes("Refused [redacted]")).toBe(true);
            expect(JSON.stringify(f.calls.completions)).not.toContain(worldToken);
            expect(`${result.stdout}${result.stderr}`).not.toContain(worldToken);
          } finally {
            f.stop();
          }
        }
        expect(await filesContaining(join(cwd, ".hue"), [key, worldToken])).toEqual([]);
        // A credential shorter than any Hue issues is not redacted out of ordinary text.
        const f = hueStandIn();
        try {
          const result = await hue(
            [
              "--scenario",
              "Refund flow",
              "--command",
              `${process.execPath} agent-banana.mjs`,
              "--origin",
              f.baseUrl,
              "--wait",
              "0",
            ],
            { cwd, env: { HUE_SERVICE_KEY: "a" } },
          );
          expect(result.status).toBe(0);
          expect(f.calls.completions[0]).toMatchObject({ output: { fruit: "banana" } });
        } finally {
          f.stop();
        }
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test(
    "a second interrupt during the stop kills the agent's whole group at once",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      const survivor = join(cwd, "survivor.txt");
      let pid: number | undefined;
      try {
        const result = await hue(
          [
            "--scenario",
            "Refund flow",
            "--command",
            `${process.execPath} agent-stubborn.mjs >/dev/null 2>&1; true`,
            "--origin",
            f.baseUrl,
            "--wait",
            "0",
          ],
          {
            cwd,
            env: { HUE_TEST_SURVIVOR: survivor },
            interruptAfter: { file: survivor, times: 2 },
          },
        );
        pid = Number(await readFile(survivor, "utf8"));
        expect(result.status).toBe(130);
        expect(result.stderr).toContain(CLOSING_LINE);
        expectNoSecrets(result);
        // The agent ignores SIGTERM; the second interrupt SIGKILLs its group before the CLI exits.
        for (let waited = 0; alive(pid) && waited < 1_000; waited += 50)
          await new Promise((done) => setTimeout(done, 50));
        expect(alive(pid)).toBe(false);
      } finally {
        if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "a repeated SIGINT within 50 ms is the same Ctrl+C and stops the agent gracefully",
    async () => {
      // `npm run` and `npx` forward the terminal's SIGINT a moment after the terminal's own.
      const f = hueStandIn();
      const cwd = await workspace();
      const survivor = join(cwd, "survivor.txt");
      let pid: number | undefined;
      try {
        const result = await hue(
          [
            "--scenario",
            "Refund flow",
            "--command",
            `${process.execPath} agent-stubborn.mjs >/dev/null 2>&1; true`,
            "--origin",
            f.baseUrl,
            "--wait",
            "0",
            // Resume keeps the case open, so a graceful stop shows as no completion.
            "--on-interrupt",
            "resume",
          ],
          {
            cwd,
            env: { HUE_TEST_SURVIVOR: survivor },
            interruptAfter: { file: survivor, times: 2, gapMillis: 5 },
          },
        );
        pid = Number(await readFile(survivor, "utf8"));
        expect(result.status).toBe(130);
        // Not forced: the grace killed the agent, and the case stays open for a resume instead
        // of being completed as cancelled.
        expect(f.calls.completions).toEqual([]);
        expect(alive(pid)).toBe(false);
      } finally {
        if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "a second interrupt while Hue has not answered the close says the run stays open",
    async () => {
      const f = hueStandIn({ cancelFault: "hang" });
      const cwd = await workspace();
      const survivor = join(cwd, "survivor.txt");
      try {
        const result = await hue(
          [
            "--scenario",
            "Refund flow",
            "--command",
            `${process.execPath} agent-once.mjs`,
            "--origin",
            f.baseUrl,
            "--wait",
            "0",
          ],
          {
            cwd,
            env: { HUE_TEST_SURVIVOR: survivor },
            interruptAfter: { file: survivor, times: 2, gapMillis: 300 },
          },
        );
        expect(result.status).toBe(130);
        expect(result.stderr).toContain(CLOSING_LINE);
        expect(result.stderr).toContain(OPEN_RUN_LINE);
        expect(closedRun(f, result).finished).toBeNull();
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  for (const policy of [undefined, "resume"] as const)
    test(
      `a forced exit before the run exists${policy ? ` under --on-interrupt ${policy}` : ""} says only Interrupted`,
      async () => {
        const f = hueStandIn();
        const cwd = await workspace();
        const survivor = join(cwd, "survivor.txt");
        // An adapter whose loading outlasts both signals: no run is created.
        await writeFile(
          join(cwd, "slow-agent.mjs"),
          `import { writeFileSync } from "node:fs";
writeFileSync(process.env.HUE_TEST_SURVIVOR, "loading");
await new Promise((resolve) => setTimeout(resolve, 5000));
export default async function () {
  return { answer: "saved" };
}
`,
        );
        try {
          const result = await hue(
            [
              "--scenario",
              "Refund flow",
              "./slow-agent.mjs",
              "--origin",
              f.baseUrl,
              "--wait",
              "0",
              ...(policy ? ["--on-interrupt", policy] : []),
            ],
            {
              cwd,
              env: { HUE_TEST_SURVIVOR: survivor },
              interruptAfter: { file: survivor, times: 2 },
            },
          );
          expect(result.status).toBe(130);
          expect(result.stderr).toContain("Interrupted.\n");
          expect(result.stderr).not.toContain("stays open");
          expect(result.stderr).not.toContain("Cancelling");
          expect(f.calls.experiments).toHaveLength(0);
        } finally {
          f.stop();
          await rm(cwd, { recursive: true, force: true });
        }
      },
      SPAWN_TIMEOUT,
    );

  test(
    "by default an interrupt cancels the unfinished case, finishes the run and names it",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      const survivor = join(cwd, "survivor.txt");
      // Secrets a command can carry inline: the CLI never echoes the command.
      const args = [
        "--scenario",
        "Refund flow",
        "--command",
        `${process.execPath} agent-once.mjs --api-key ${key} --note inline-secret-canary`,
        "--origin",
        f.baseUrl,
        "--wait",
        "0",
      ];
      try {
        const result = await hue(args, {
          cwd,
          env: { HUE_TEST_SURVIVOR: survivor },
          interruptAfter: { file: survivor, times: 1 },
        });
        expect(result.status).toBe(130);
        const { runUrl, finishes, finished } = closedRun(f, result);
        expect(result.stderr).toContain(CLOSING_LINE);
        expect(result.stderr).toContain(
          `Interrupted. Cancelled 1 unfinished case and closed the run: ${runUrl}`,
        );
        expect([...f.worlds.values()].map((world) => world.status)).toEqual(["abandoned"]);
        expect(f.calls.completions).toEqual([
          { executionId: expect.any(String), state: "cancelled" },
        ]);
        expect(finishes).toHaveLength(1);
        expect(finished).not.toBeNull();
        expect(result.stdout + result.stderr).not.toContain("inline-secret-canary");
        expectNoSecrets(result);

        // The run is closed and its checkpoint attempt completed: the identical command, in the
        // same directory, starts a new run instead of resuming the closed one.
        const again = await hue(args, { cwd, env: { HUE_TEST_SURVIVOR: survivor } });
        expect(again.status).toBe(0);
        expect(f.calls.experiments).toHaveLength(2);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test(
    "with --on-interrupt resume an interrupted run stays open and the same command resumes it with a new attempt",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      const survivor = join(cwd, "survivor.txt");
      const args = [
        "--scenario",
        "Refund flow",
        "--command",
        `${process.execPath} agent-once.mjs`,
        "--origin",
        f.baseUrl,
        "--wait",
        "0",
        "--on-interrupt",
        "resume",
      ];
      const finishes = () =>
        f.calls.requests.filter((request) => /^POST \/experiments\/[^/]+\/finish$/.test(request));
      try {
        const interrupted = await hue(args, {
          cwd,
          env: { HUE_TEST_SURVIVOR: survivor },
          interruptAfter: { file: survivor, times: 1 },
        });
        expect(interrupted.status).toBe(130);
        expect(interrupted.stderr).toContain(OPEN_RUN_LINE);
        expect(interrupted.stderr).not.toContain("Cancelling");
        expect(f.calls.completions).toEqual([]);
        expect(finishes()).toHaveLength(0);
        const runUrl = /Run: (\S+)/.exec(interrupted.stdout + interrupted.stderr)?.[1];
        expect(runUrl).toContain("/runs/");

        const resumed = await hue(args, { cwd, env: { HUE_TEST_SURVIVOR: survivor } });
        expect(resumed.status).toBe(0);
        expect(resumed.stdout + resumed.stderr).toContain(`Run: ${runUrl}`);
        // One run: the resume replaced the interrupted attempt in a fresh world and finished it.
        expect(f.calls.experiments).toHaveLength(1);
        expect(f.calls.worldCreates).toHaveLength(2);
        const [first, retry] = f.calls.starts;
        expect(f.calls.starts).toHaveLength(2);
        expect(first).not.toHaveProperty("previousExecutionId");
        expect(retry).toMatchObject({ allowUncertainRetry: true });
        expect(retry!.idempotencyKey).not.toBe(first!.idempotencyKey);
        expect(f.calls.completions).toEqual([expect.objectContaining({ state: "succeeded" })]);
        expect(f.calls.completions[0]!.executionId).not.toBe(retry!.previousExecutionId);
        expect(finishes()).toHaveLength(1);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  /** The CLI's run, its finish requests, and the case it says it cancelled. */
  const closedRun = (
    f: ReturnType<typeof hueStandIn>,
    result: { stdout: string; stderr: string },
  ) => {
    const runUrl = /Run: (\S+)/.exec(result.stdout + result.stderr)?.[1] ?? "";
    return {
      runUrl,
      finishes: f.calls.requests.filter((request) =>
        /^POST \/experiments\/[^/]+\/finish$/.test(request),
      ),
      finished: f.experiments.get(runUrl.split("/runs/")[1] ?? "")?.finishedAt ?? null,
    };
  };
  const omitted = {
    traceEvidence: "omit",
    omissionReason: "The run was interrupted before this case finished",
  };

  for (const direct of [false, true])
    test(
      `in CI an interrupt cancels the ${direct ? "direct" : "world"} case and finishes the run, and the same command starts a new one`,
      async () => {
        const f = hueStandIn(direct ? { answerOnlyScenario: true } : {});
        const cwd = await workspace();
        const survivor = join(cwd, "survivor.txt");
        const args = [
          "--scenario",
          "Refund flow",
          "--command",
          `${process.execPath} ${join(cwd, "agent-once.mjs")}`,
          "--origin",
          f.baseUrl,
          "--wait",
          "0",
        ];
        const env = { CI: "true", HUE_TEST_SURVIVOR: survivor };
        try {
          const interrupted = await hue(args, {
            cwd,
            env,
            interruptAfter: { file: survivor, times: 1 },
          });
          expect(interrupted.status).toBe(130);
          const { runUrl, finishes, finished } = closedRun(f, interrupted);
          expect(interrupted.stderr).toContain(
            `Interrupted. Cancelled 1 unfinished case and closed the run: ${runUrl}`,
          );
          expect(interrupted.stderr).not.toContain("The run stays open");
          expect(f.calls.completions).toEqual([
            { executionId: expect.any(String), state: "cancelled" },
          ]);
          expect(f.calls.evidence).toEqual([omitted]);
          expect(finishes).toHaveLength(1);
          expect(finished).toBeTruthy();
          if (!direct)
            expect([...f.worlds.values()].map((world) => world.status)).toEqual(["abandoned"]);
          expectNoSecrets(interrupted);

          // Hue finished the run, so the same command starts a new one instead of resuming it.
          const rerun = await hue(args, { cwd, env });
          expect(rerun.status).toBe(0);
          expect(f.calls.experiments).toHaveLength(2);
          expect(rerun.stdout + rerun.stderr).not.toContain(`Run: ${runUrl}`);
        } finally {
          f.stop();
          await rm(cwd, { recursive: true, force: true });
        }
      },
      SPAWN_TIMEOUT * 2,
    );

  test(
    "in CI an interrupt before the case starts gives it a cancelled attempt so the run finishes",
    async () => {
      // The first case listing waits, so the interrupt lands before the runner starts the case.
      const f = hueStandIn({ slowFirstItemsMs: 1_000 });
      const cwd = await workspace();
      try {
        const result = await hue(
          ["--scenario", "Refund flow", "./hue-agent.ts", "--origin", f.baseUrl, "--wait", "0"],
          { cwd, env: { CI: "1" }, interruptOn: /Run id:/ },
        );
        expect(result.status).toBe(130);
        const { runUrl, finishes, finished } = closedRun(f, result);
        expect(result.stderr).toContain(
          `Interrupted. Cancelled 1 unfinished case and closed the run: ${runUrl}`,
        );
        // Started without a trace and completed without evidence: the agent never ran.
        expect(f.calls.starts).toEqual([
          { idempotencyKey: expect.stringMatching(/^interrupted:/) },
        ]);
        expect(f.calls.worldCreates).toEqual([]);
        expect(f.calls.completions).toEqual([
          { executionId: expect.any(String), state: "cancelled" },
        ]);
        expect(f.calls.evidence).toEqual([{}]);
        expect(finishes).toHaveLength(1);
        expect(finished).toBeTruthy();
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "in CI an interrupt seals a world whose agent has not started and cancels its case",
    async () => {
      // The world exists, but its MCP capability is still on its way past the close's wait for
      // the runner, so the runner has not sealed it yet.
      const f = hueStandIn({ slowCapabilityMs: 4_000 });
      const cwd = await workspace();
      try {
        const result = await hue(
          ["--scenario", "Refund flow", "./hue-agent.ts", "--origin", f.baseUrl, "--wait", "0"],
          { cwd, env: { CI: "true" }, interruptOn: /world created/ },
        );
        expect(result.status).toBe(130);
        const { runUrl, finished } = closedRun(f, result);
        expect(result.stderr).toContain(
          `Interrupted. Cancelled 1 unfinished case and closed the run: ${runUrl}`,
        );
        expect([...f.worlds.values()].map((world) => world.status)).toEqual(["abandoned"]);
        expect(f.calls.completions).toEqual([
          { executionId: expect.any(String), state: "cancelled" },
        ]);
        expect(finished).toBeTruthy();
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  for (const forced of [false, true])
    test(
      `in CI ${forced ? "a second interrupt kills an agent that ignores SIGTERM and still closes the run" : "an interrupt closes the run of an agent that ignores SIGTERM before its stop grace ends"}`,
      async () => {
        const f = hueStandIn();
        const cwd = await workspace();
        const survivor = join(cwd, "survivor.txt");
        let pid: number | undefined;
        try {
          const result = await hue(
            [
              "--scenario",
              "Refund flow",
              "--command",
              `${process.execPath} agent-stubborn.mjs >/dev/null 2>&1; true`,
              "--origin",
              f.baseUrl,
              "--wait",
              "0",
            ],
            {
              cwd,
              env: { CI: "true", HUE_TEST_SURVIVOR: survivor },
              interruptAfter: { file: survivor, times: forced ? 2 : 1 },
            },
          );
          pid = Number(await readFile(survivor, "utf8"));
          const exitedAfter = performance.now() - result.signalledAt!;
          expect(result.status).toBe(130);
          const { runUrl, finished } = closedRun(f, result);
          expect(result.stderr).toContain(
            `Interrupted. Cancelled 1 unfinished case and closed the run: ${runUrl}`,
          );
          // The agent was still running: its world was sealed for the case to complete.
          expect([...f.worlds.values()].map((world) => world.status)).toEqual(["abandoned"]);
          expect(f.calls.completions).toEqual([
            { executionId: expect.any(String), state: "cancelled" },
          ]);
          const closedAfter =
            Date.parse(finished!) - (performance.timeOrigin + result.signalledAt!);
          if (forced) expect(exitedAfter).toBeLessThan(2_500);
          // Closed within the settle wait and the cancellation, not after the 5 s kill grace.
          else expect(closedAfter).toBeLessThan(4_000);
          for (let waited = 0; alive(pid) && waited < 1_000; waited += 50) await sleep(50);
          expect(alive(pid)).toBe(false);
        } finally {
          if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
          f.stop();
          await rm(cwd, { recursive: true, force: true });
        }
      },
      SPAWN_TIMEOUT,
    );

  for (const [ci, flag, closes] of [
    ["true", undefined, true],
    ["true", "resume", false],
    ["false", "cancel", true],
    ["0", undefined, true],
    ["", undefined, true],
    ["", "resume", false],
  ] as const)
    test(
      `with CI=${JSON.stringify(ci)}${flag ? ` and --on-interrupt ${flag}` : ""} an interrupt ${closes ? "closes the run" : "keeps the run open"}`,
      async () => {
        const f = hueStandIn();
        const cwd = await workspace();
        const survivor = join(cwd, "survivor.txt");
        try {
          const result = await hue(
            [
              "--scenario",
              "Refund flow",
              "--command",
              `${process.execPath} agent-once.mjs`,
              "--origin",
              f.baseUrl,
              "--wait",
              "0",
              ...(flag ? ["--on-interrupt", flag] : []),
            ],
            {
              cwd,
              env: { CI: ci, HUE_TEST_SURVIVOR: survivor },
              interruptAfter: { file: survivor, times: 1 },
            },
          );
          expect(result.status).toBe(130);
          const { runUrl, finishes } = closedRun(f, result);
          if (closes) {
            expect(result.stderr).toContain(CLOSING_LINE);
            expect(result.stderr).toContain(
              `Interrupted. Cancelled 1 unfinished case and closed the run: ${runUrl}`,
            );
            expect(result.stderr).not.toContain("stays open");
            expect(f.calls.completions).toEqual([
              { executionId: expect.any(String), state: "cancelled" },
            ]);
            expect(finishes).toHaveLength(1);
          } else {
            expect(result.stderr).toContain(OPEN_RUN_LINE);
            expect(f.calls.completions).toEqual([]);
            expect(finishes).toHaveLength(0);
          }
        } finally {
          f.stop();
          await rm(cwd, { recursive: true, force: true });
        }
      },
      SPAWN_TIMEOUT,
    );

  for (const fault of ["hang", "fail"] as const)
    test(
      `a Hue that ${fault === "hang" ? "never answers" : "refuses"} the cancellation leaves the run open and the exit within its bound`,
      async () => {
        const f = hueStandIn({ cancelFault: fault });
        const cwd = await workspace();
        const survivor = join(cwd, "survivor.txt");
        try {
          const result = await hue(
            [
              "--scenario",
              "Refund flow",
              "--command",
              `${process.execPath} agent-once.mjs`,
              "--origin",
              f.baseUrl,
              "--wait",
              "0",
            ],
            {
              cwd,
              env: { HUE_TEST_SURVIVOR: survivor },
              interruptAfter: { file: survivor, times: 1 },
            },
          );
          // Every call of the close ends 6 s after the interrupt, before GitHub Actions' SIGTERM.
          const exitedAfter = performance.now() - result.signalledAt!;
          expect(exitedAfter).toBeLessThan(7_500);
          expect(result.status).toBe(130);
          expect(result.stderr).toContain(OPEN_RUN_LINE);
          expect(closedRun(f, result).finishes.length).toBeLessThanOrEqual(1);
          expect(closedRun(f, result).finished).toBeNull();
        } finally {
          f.stop();
          await rm(cwd, { recursive: true, force: true });
        }
      },
      SPAWN_TIMEOUT,
    );

  test("--on-interrupt is refused when it names no policy or with --worker", async () => {
    const cwd = await workspace();
    try {
      for (const [args, message] of [
        [
          ["--case", "Refund flow", "--on-interrupt", "later"],
          "--on-interrupt must be resume or cancel",
        ],
        [["--worker", "--on-interrupt", "cancel"], "--on-interrupt applies to one-shot runs"],
      ] as const) {
        const result = await hue([...args, "./hue-agent.ts", "--origin", "http://127.0.0.1:9"], {
          cwd,
        });
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(message);
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test(
    "a run whose process was killed stays uncertain without replaying its world agent",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      const survivor = join(cwd, "survivor.txt");
      const args = [
        "--scenario",
        "Refund flow",
        "--command",
        `${process.execPath} agent-once.mjs`,
        "--origin",
        f.baseUrl,
        "--wait",
        "0",
      ];
      try {
        const killing = hue(args, {
          cwd,
          env: { HUE_TEST_SURVIVOR: survivor },
          interruptAfter: { file: survivor, times: 1, signal: "SIGKILL" },
        });
        // The agent's process group outlives a killed CLI; stop it as the operator would.
        while (!existsSync(survivor)) await sleep(50);
        await sleep(500);
        const pid = (await readFile(survivor, "utf8")).trim();
        const group = Number(spawnSync("ps", ["-o", "pgid=", "-p", pid]).stdout.toString().trim());
        process.kill(-group, "SIGKILL");
        expect((await killing).status).not.toBe(0);
        expect(f.calls.completions).toEqual([]);

        const resumed = await hue(args, { cwd, env: { HUE_TEST_SURVIVOR: survivor } });
        expect(resumed.stderr).not.toContain("locked");
        expect(resumed.status).toBe(1);
        expect(f.calls.experiments).toHaveLength(1);
        expect(f.calls.starts).toHaveLength(1);
        expect(f.calls.completions).toEqual([]);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test(
    "a forced exit removes the MCP configuration that holds the world token",
    async () => {
      const f = hueStandIn({ gateway: true });
      const cwd = await workspace();
      const survivor = join(cwd, "survivor.txt");
      const record = join(cwd, "config-path.txt");
      let pid: number | undefined;
      try {
        const result = await hue(
          [
            "--scenario",
            "Refund flow",
            "--command",
            `${process.execPath} agent-stubborn.mjs >/dev/null 2>&1; true`,
            "--origin",
            f.baseUrl,
            "--wait",
            "0",
          ],
          {
            cwd,
            env: { HUE_TEST_SURVIVOR: survivor, HUE_TEST_CONFIG_RECORD: record },
            interruptAfter: { file: survivor, times: 2 },
          },
        );
        pid = Number(await readFile(survivor, "utf8"));
        expect(result.status).toBe(130);
        const configPath = await readFile(record, "utf8");
        expect(configPath).toMatch(/mcp\.json$/);
        expect(existsSync(configPath)).toBe(false);
        expect(existsSync(join(configPath, ".."))).toBe(false);
      } finally {
        if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test("a signal error other than ESRCH is reported once per command", async () => {
    const kill = process.kill.bind(process);
    let refused = 0;
    const killSpy = spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: string | number,
    ) => {
      // The group's probes are refused a few times before it is found gone.
      if (pid < 0 && signal === 0 && refused < 5) {
        refused++;
        throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
      }
      return kill(pid, signal);
    }) as typeof process.kill);
    const warnings: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    const stderrSpy = spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      if (String(chunk).startsWith("Warning:")) warnings.push(String(chunk));
      return write(chunk);
    }) as typeof process.stderr.write);
    try {
      await expect(
        spawnAgentCommand("sleep 5", { env: process.env, timeoutSeconds: 0.2 }),
      ).rejects.toThrow("timed out");
      expect(refused).toBe(5);
      expect(warnings).toEqual([
        "Warning: could not signal the agent command's process group (0, EPERM)\n",
      ]);
    } finally {
      killSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });

  test("an abort that lands before the command starts stops it at once", async () => {
    const controller = new AbortController();
    controller.abort();
    const started = performance.now();
    await expect(
      spawnAgentCommand("sleep 5", {
        env: process.env,
        timeoutSeconds: 30,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(TargetCancelledError);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("a stop never signals the agent's group again once it has emptied", async () => {
    // The shell and its group are gone at once, but a process that left the group keeps stdout
    // open, so the command times out after its group emptied: its ID must not be signalled.
    const calls: [number, string | number | undefined, string?][] = [];
    const kill = process.kill.bind(process);
    const spy = spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: string | number,
    ) => {
      try {
        const sent = kill(pid, signal);
        if (pid < 0) calls.push([pid, signal]);
        return sent;
      } catch (error) {
        if (pid < 0) calls.push([pid, signal, (error as NodeJS.ErrnoException).code]);
        throw error;
      }
    }) as typeof process.kill);
    const escaped = `require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { detached: true, stdio: "inherit" }).unref()`;
    try {
      await expect(
        spawnAgentCommand(`${process.execPath} -e '${escaped}'`, {
          env: process.env,
          timeoutSeconds: 0.5,
        }),
      ).rejects.toThrow("timed out");
      const emptied = calls.findIndex(([, , code]) => code === "ESRCH");
      expect(emptied).toBeGreaterThanOrEqual(0);
      expect(calls.slice(emptied + 1)).toEqual([]);
      expect(calls.filter(([, signal]) => signal !== 0)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  test(
    "an interrupt while waiting for Hue's checks exits 130 without a verdict",
    async () => {
      // Verdicts that never land, so the interrupt always arrives during the wait.
      const f = hueStandIn({ deferredPolls: 1_000 });
      const cwd = await workspace();
      try {
        const result = await hue(
          ["--scenario", "Refund flow", "./hue-agent.ts", "--origin", f.baseUrl, "--wait", "600"],
          { cwd, interruptOn: /Waiting for Hue checks/ },
        );
        expect(result.status).toBe(130);
        expectNoSecrets(result);
        expect(result.stderr).toContain("Interrupted.");
        // The run finished before the wait: it is neither closed again nor said to stay open.
        expect(result.stderr).toContain(
          "Interrupted. The cases already finished and Hue is still checking them; open",
        );
        expect(result.stderr).not.toContain("stays open");
        expect(result.stderr).not.toContain("Cancelling");
        expect(result.stdout).not.toContain("case passed");
        expect(result.stdout).not.toContain("refund_recorded");
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test(
    "refuses missing keys and invalid selections with exit 2 before contacting Hue",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      try {
        const missingKey = await hue(
          ["--scenario", "Refund flow", "./hue-agent.ts", "--origin", f.baseUrl],
          {
            cwd,
            dropKey: true,
          },
        );
        expect(missingKey.status).toBe(2);
        expect(missingKey.stdout).toBe("");
        expect(missingKey.stderr).toContain("HUE_API_KEY is required");
        expect(f.calls.requests).toEqual([]);
        for (const args of [
          ["./hue-agent.ts"],
          ["--scenario", "Refund flow"],
          ["--case", "Refund flow", "--scenario", "Refund flow", "./hue-agent.ts"],
          ["--set", "Refund flow", "--dataset-version", randomUUID(), "./hue-agent.ts"],
          ["--case", "Refund flow", "--only", "refund", "./hue-agent.ts"],
          ["--case", "Refund flow", "--allow-missing-evaluators", "./hue-agent.ts"],
          ["--worker", "--only", "refund", "./hue-agent.ts"],
          ["--scenario", "Refund flow", "./hue-agent.ts", "--command", "true"],
          ["--worker", "--scenario", "Refund flow", "./hue-agent.ts"],
          ["--scenario", "Refund flow", "./hue-agent.ts", "--wait", "-1"],
          ["--scenario", "Refund flow", "./missing-adapter.ts"],
          ["--scenario", "Refund flow", "./hue-agent.ts", "--unknown"],
          ["--scenario", "Refund flow", "./hue-agent.ts", "--env-file", "a", "--env-path", "b"],
        ]) {
          const result = await hue([...args, "--origin", f.baseUrl], { cwd });
          expect(result.status).toBe(2);
          expect(result.stderr).toContain("Usage: hue eval");
        }
        expect(f.calls.requests).toEqual([]);
        // --env-path loads like --env-file: a missing file is refused before Hue is contacted.
        const missingEnv = await hue(
          ["--scenario", "Refund flow", "./hue-agent.ts", "--env-path", ".env.missing"],
          { cwd, dropKey: true },
        );
        expect(missingEnv.status).toBe(2);
        expect(missingEnv.stderr).toContain("Unable to load .env.missing");
        expect(f.calls.requests).toEqual([]);
        const help = await hue(["--help"], { cwd, dropKey: true });
        expect(help.status).toBe(0);
        expect(help.stdout).toContain("Usage: hue eval [adapter-file] [options]");
        expect(help.stdout).toContain("--case <name|id|url>");
        const unauthorized = await hue(
          ["--scenario", "Refund flow", "./hue-agent.ts", "--origin", f.baseUrl],
          { cwd, env: { HUE_API_KEY: "wrong-key" } },
        );
        expect(unauthorized.status).toBe(1);
        expect(unauthorized.stderr).toContain("HTTP 401");
        expect(unauthorized.stderr).toContain("Read and write");
        expect(unauthorized.stderr).not.toContain("wrong-key");
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test(
    "requires a saved version and freezes it only with --save-version",
    async () => {
      const f = hueStandIn({ frozen: false });
      const cwd = await workspace();
      try {
        const refused = await hue(
          [
            "--set",
            "Refund flow",
            "--scorer-version",
            f.scorerVersion.id,
            "./hue-agent.ts",
            "--origin",
            f.baseUrl,
          ],
          { cwd },
        );
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain('Choose "Save eval-set version" in Hue');
        expect(refused.stderr).toContain("--save-version");
        expect(f.calls.frozen).toEqual([]);
        expect(f.experiments.size).toBe(0);
        const saved = await hue(
          [
            "--dataset-version",
            f.version.id,
            "--scorer-version",
            f.scorerVersion.id,
            "./hue-agent.ts",
            "--origin",
            f.baseUrl,
            "--save-version",
            "--name",
            "Saved on demand",
          ],
          { cwd },
        );
        expect(saved.status).toBe(0);
        expect(saved.stdout).toContain('Saved "Refund flow" version 1.');
        expect(f.calls.frozen).toEqual([2]);
        expect([...f.experiments.values()][0]?.name).toBe("Saved on demand");
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test("an answer-only Scenario runs direct in auto mode instead of being refused as a simulation", async () => {
    const f = hueStandIn({ answerOnlyScenario: true });
    const cwd = await workspace();
    try {
      const checked = await hue(["--case", "refund FLOW", "./hue-agent.ts", "--check", "--json"], {
        cwd,
        env: { HUE_BASE_URL: f.baseUrl },
      });
      expect(checked.stderr).not.toContain("pins no world");
      expect(checked.status).toBe(0);
      expect(JSON.parse(checked.stdout).check).toMatchObject({ ok: true, mode: "direct" });
      expect(f.calls.experiments).toHaveLength(0);
    } finally {
      f.stop();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("a forced --mode is refused when the selected case cannot run that way", async () => {
    const answerOnly = hueStandIn({ answerOnlyScenario: true });
    const world = hueStandIn();
    const cwd = await workspace();
    try {
      const simulation = await hue(
        ["--case", "refund FLOW", "./hue-agent.ts", "--mode", "simulation", "--check", "--json"],
        { cwd, env: { HUE_BASE_URL: answerOnly.baseUrl } },
      );
      expect(simulation.status).toBe(1);
      expect(simulation.stderr).toContain("1 of the 1 case pins no world");
      expect(JSON.parse(simulation.stdout).check).toMatchObject({ ok: false, mode: "simulation" });
      const direct = await hue(
        ["--case", "refund FLOW", "./hue-agent.ts", "--mode", "direct", "--check", "--json"],
        { cwd, env: { HUE_BASE_URL: world.baseUrl } },
      );
      expect(direct.status).toBe(1);
      expect(direct.stderr).toContain("1 of the 1 case pins a world");
      expect(direct.stderr).toContain("Drop --mode direct");
      expect(JSON.parse(direct.stdout).check).toMatchObject({ ok: false, mode: "direct" });
      const run = await hue(["--case", "refund FLOW", "./hue-agent.ts", "--mode", "direct"], {
        cwd,
        env: { HUE_BASE_URL: world.baseUrl },
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("1 of the 1 case pins a world");
      expect(world.calls.experiments).toHaveLength(0);
      expect(answerOnly.calls.experiments).toHaveLength(0);
    } finally {
      answerOnly.stop();
      world.stop();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test(
    "a set mixing world and answer-only cases runs as one mixed run, and --mode simulation over it is refused before a run exists",
    async () => {
      const f = hueStandIn({ answerOnlyCases: 2 });
      const cwd = await workspace();
      const args = [
        "--set",
        "Refund flow",
        "--scorer-version",
        f.scorerVersion.id,
        "./hue-agent.ts",
        "--origin",
        f.baseUrl,
      ];
      try {
        // Left open, the mode is mixed: the world case gets a world, the other two answer alone.
        const checked = await hue([...args, "--check"], { cwd });
        expect(checked.status).toBe(0);
        expect(checked.stdout).toContain(
          "Mode: mixed; 1 case gets a fresh world, reached through the HUE_SIM_*_URL mirrors and HUE_WORLD_TOKEN, and 2 cases answer without one",
        );
        const json = await hue([...args, "--check", "--json"], { cwd });
        expect(json.status).toBe(0);
        expect(JSON.parse(json.stdout).check).toMatchObject({
          ok: true,
          selection: { cases: 3 },
          mode: "mixed",
          worldCases: 1,
          directCases: 2,
        });
        // Forced to a simulation, the answer-only cases would fail before any agent starts.
        const simulation = [...args, "--mode", "simulation"];
        const refused = await hue([...simulation, "--check"], { cwd });
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain("2 of the 3 cases pin no world");
        expect(refused.stderr).toContain("Drop --mode simulation");
        const refusedJson = await hue([...simulation, "--check", "--json"], { cwd });
        expect(refusedJson.status).toBe(1);
        expect(JSON.parse(refusedJson.stdout).check).toMatchObject({
          ok: false,
          selection: { cases: 3 },
          mode: "simulation",
          worldCases: 1,
          directCases: 2,
        });
        const run = await hue(simulation, { cwd });
        expect(run.status).toBe(1);
        expect(run.stderr).toContain("2 of the 3 cases pin no world");
        expect(f.experiments.size).toBe(0);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test(
    "--check resolves the selection and creates nothing",
    async () => {
      const f = hueStandIn({ frozen: false });
      const cwd = await workspace();
      const args = [
        "--set",
        "Refund flow",
        "--scorer-version",
        f.scorerVersion.id,
        "./hue-agent.ts",
        "--origin",
        f.baseUrl,
        "--check",
      ];
      try {
        const unsaved = await hue(args, { cwd });
        expect(unsaved.status).toBe(1);
        expect(unsaved.stderr).toContain("--save-version");
        const checked = await hue([...args, "--save-version"], { cwd });
        expect(checked.status).toBe(0);
        expect(checked.stdout).toContain('Selection: eval set "Refund flow"');
        expect(checked.stdout).toContain("Check passed. Nothing was created");
        const json = await hue([...args, "--save-version", "--json"], { cwd });
        expect(json.status).toBe(0);
        expect(JSON.parse(json.stdout).check).toMatchObject({
          ok: true,
          selection: { kind: "eval_set", name: "Refund flow", saved: false },
        });
        const unknown = await hue([...args, "--save-version", "--scorer-version", randomUUID()], {
          cwd,
        });
        expect(unknown.status).toBe(1);
        expect(unknown.stderr).toContain("was not found");
        const badWait = await hue([...args, "--save-version", "--wait", "nope"], { cwd });
        expect(badWait.status).toBe(2);
        expect(f.calls.frozen).toEqual([]);
        expect(f.experiments.size).toBe(0);
        const worker = await hue(["--worker", "./hue-agent.ts", "--origin", f.baseUrl, "--check"], {
          cwd,
        });
        expect(worker.status).toBe(2);
        expect(worker.stderr).toContain("--check applies to one-shot runs");
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test(
    "--set with no evaluator chosen runs with every evaluator its cases need and names them",
    async () => {
      const f = hueStandIn({ judge: true });
      const cwd = await workspace();
      const args = ["--set", "Refund flow", "./hue-agent.ts", "--origin", f.baseUrl];
      try {
        const checked = await hue([...args, "--check", "--json"], { cwd });
        expect(checked.status).toBe(0);
        expect(checked.stderr).toContain(
          "Evaluators (every one the case needs): Case outcome (checks, 1 case), Refund judge (judge, 1 case)",
        );
        expect(JSON.parse(checked.stdout).check).toMatchObject({
          ok: true,
          selection: {
            kind: "eval_set",
            evaluators: 2,
            evaluatorVersionIds: [f.scorerVersion.id, f.judgeVersion.id],
          },
          needed: [{ slug: "case-outcome" }, { slug: "refund-judge" }],
        });
        expect(f.experiments.size).toBe(0);
        // The run pins the same list, the outcome evaluator first. This stand-in never scores
        // the judge, so the case stays pending on it.
        const run = await hue([...args, "--wait", "0"], { cwd });
        expect(run.stdout).toContain("Evaluators (every one the case needs): Case outcome");
        expect(run.stdout).toContain("1 pending");
        expect(f.calls.experiments[0]).toMatchObject({
          scorerVersionIds: [f.scorerVersion.id, f.judgeVersion.id],
        });
        expect(f.calls.experiments[0]).not.toHaveProperty("caseIds");
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test(
    "chosen evaluators that leave out one the cases need are refused unless --allow-missing-evaluators",
    async () => {
      const f = hueStandIn({ judge: true });
      const cwd = await workspace();
      // The judge alone: the case-outcome evaluator, which grades the checks, is left out.
      const args = [
        "--set",
        "Refund flow",
        "--scorer-version",
        f.judgeVersion.id,
        "./hue-agent.ts",
        "--origin",
        f.baseUrl,
        "--check",
      ];
      try {
        const refused = await hue(args, { cwd });
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain(
          "The chosen evaluators leave out one evaluator that the case needs: Case outcome (checks, 1 case).",
        );
        expect(refused.stderr).toContain("--allow-missing-evaluators");
        const allowed = await hue([...args, "--allow-missing-evaluators"], { cwd });
        expect(allowed.status).toBe(0);
        expect(allowed.stderr).toContain(
          "Warning: running without one evaluator that the case needs: Case outcome (checks, 1 case), so they are not graded.",
        );
        // Every evaluator the cases need, chosen explicitly, passes without a warning.
        const complete = await hue([...args, "--scorer-version", f.scorerVersion.id], { cwd });
        expect(complete.status).toBe(0);
        expect(complete.stderr).toBe("");
        expect(f.experiments.size).toBe(0);
        // A deployment that cannot list them keeps the old rule: name an evaluator.
        const older = hueStandIn({ runDefaults: false });
        try {
          const unlisted = await hue(
            ["--set", "Refund flow", "./hue-agent.ts", "--origin", older.baseUrl, "--check"],
            { cwd },
          );
          expect(unlisted.status).toBe(2);
          expect(unlisted.stderr).toContain(
            "--set needs at least one --scorer or --scorer-version",
          );
        } finally {
          older.stop();
        }
        // Checks Hue could choose no evaluator for: with no evaluator chosen the run is refused
        // with Hue's reason, and the judge alone leaves those checks ungraded, so it is refused
        // too; a candidate outcome evaluator closes the gap.
        const gap = hueStandIn({ judge: true, outcomeGap: true });
        try {
          const set = [
            "--set",
            "Refund flow",
            "./hue-agent.ts",
            "--origin",
            gap.baseUrl,
            "--check",
          ];
          const unchosen = await hue(set, { cwd });
          expect(unchosen.status).toBe(1);
          expect(unchosen.stderr).toContain(
            "Hue cannot choose every evaluator the case needs: 1 hand-authored cases carry world checks",
          );
          const judgeOnly = await hue([...set, "--scorer-version", gap.judgeVersion.id], { cwd });
          expect(judgeOnly.status).toBe(1);
          expect(judgeOnly.stderr).toContain(
            `The chosen evaluators leave out the checks of 1 case, which no chosen evaluator grades (${gap.scorerVersion.id}, `,
          );
          const closed = await hue(
            [
              ...set,
              "--scorer-version",
              gap.judgeVersion.id,
              "--scorer-version",
              gap.scorerVersion.id,
            ],
            { cwd },
          );
          expect(closed.status).toBe(0);
          expect(closed.stderr).toBe("");
        } finally {
          gap.stop();
        }
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test(
    "--only and --case inside --set run the named cases of the set alone",
    async () => {
      const f = hueStandIn({ answerOnlyCases: 2, judge: true });
      const cwd = await workspace();
      const set = ["--set", "Refund flow", "./hue-agent.ts", "--origin", f.baseUrl];
      try {
        // By title: one answer-only case, graded by the outcome evaluator alone.
        const byTitle = await hue([...set, "--only", "answer case 2", "--check", "--json"], {
          cwd,
        });
        expect(byTitle.status).toBe(0);
        expect(JSON.parse(byTitle.stdout).check).toMatchObject({
          selection: {
            cases: 1,
            only: ["answer-2"],
            evaluatorVersionIds: [f.scorerVersion.id],
          },
          mode: "direct",
        });
        expect(f.calls.runReads.at(-1)).toEqual([f.answerOnly[1]!.id]);
        const several = await hue([...set, "--only", "answer", "--check"], { cwd });
        expect(several.status).toBe(2);
        expect(several.stderr).toContain('Several cases match "answer"');
        const unknown = await hue([...set, "--only", "missing", "--check"], { cwd });
        expect(unknown.status).toBe(2);
        expect(unknown.stderr).toContain(
          'No case of this eval set version matches "missing". Cases: refund, answer-1, answer-2',
        );
        // `--case` inside `--set` is one `--only`; the run is created over that case alone.
        const run = await hue([...set, "--case", "REFUND", "--wait", "0"], { cwd });
        expect(run.stdout).toContain("Evaluators (every one the selected case needs)");
        expect(f.calls.experiments[0]).toMatchObject({
          caseIds: [f.frozenCase.id],
          scorerVersionIds: [f.scorerVersion.id, f.judgeVersion.id],
        });
        // A set case is not a published case: `--case` alone names the --only form.
        const alone = await hue(
          ["--case", "answer-1", "./hue-agent.ts", "--origin", f.baseUrl, "--check"],
          { cwd },
        );
        expect(alone.status).toBe(1);
        expect(alone.stderr).toContain('No published case matches "answer-1"');
        expect(alone.stderr).toContain('pass --set "<eval set>" --only "answer-1"');
        expect(alone.stderr).not.toContain("Scenario");
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test(
    "--json gives each case its stored answer as reply",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      try {
        // The published case pins the outcome evaluator alone, which this stand-in scores.
        const result = await hue(
          ["--case", "refund FLOW", "./hue-agent.ts", "--origin", f.baseUrl, "--json"],
          { cwd },
        );
        expect(result.status).toBe(0);
        const document = JSON.parse(result.stdout) as {
          cases: { externalKey: string; reply: unknown }[];
        };
        expect(document.cases).toEqual([
          expect.objectContaining({
            externalKey: "refund",
            reply: expect.objectContaining({ answer: "saved", caseKey: "refund" }),
          }),
        ]);
        expect(document.cases[0]).not.toHaveProperty("replyUnavailable");
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test("a reply Hue fails to return is unavailable, never an empty answer", async () => {
    const outputs: Record<string, () => unknown> = {
      stored: () => ({ hasOutput: true, output: "two drafts sent" }),
      withheld: () => ({ hasOutput: false }),
      gone: () => {
        throw new HueApiError(404);
      },
      failing: () => {
        throw new HueApiError(503);
      },
    };
    const client = {
      getSubject: async (id: string) => outputs[id]!(),
    } as unknown as Pick<EvaluationClient, "getSubject">;
    const { replies, unavailable } = await caseReplies(
      client,
      Object.keys(outputs).map((id) => ({ caseId: `case-${id}`, subjectId: id })),
    );
    expect(Object.fromEntries(replies)).toEqual({
      "case-stored": "two drafts sent",
      "case-withheld": null,
      "case-gone": null,
      "case-failing": null,
    });
    expect([...unavailable]).toEqual(["case-failing"]);
    // A stop reads nothing more: the unread cases are unavailable, not empty answers.
    const stopped = new AbortController();
    stopped.abort();
    const afterStop = await caseReplies(
      client,
      [{ caseId: "case-stored", subjectId: "stored" }],
      stopped.signal,
    );
    expect([...afterStop.unavailable]).toEqual(["case-stored"]);
  });

  test(
    "compares verdicts with a --baseline experiment",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      const common = ["--scenario", "Refund flow", "./hue-agent.ts", "--origin", f.baseUrl];
      try {
        const first = await hue(common, { cwd });
        expect(first.status).toBe(0);
        const firstId = /^Run id: (\S+)/m.exec(first.stdout)?.[1];
        expect(firstId).toBeTruthy();
        f.state.verdict = "fail";
        const second = await hue([...common, "--baseline", `${f.baseUrl}/runs/${firstId}`], {
          cwd,
        });
        expect(second.status).toBe(1);
        expect(second.stdout).toContain(
          `Baseline ${firstId}: 0 improved, 1 regressed, 0 unchanged`,
        );
        expect(second.stdout).toContain("  refund: passed -> failed (regressed)");
        const secondId = /^Run id: (\S+)/m.exec(second.stdout)?.[1];
        f.state.verdict = "pass";
        const third = await hue([...common, "--baseline", secondId!, "--json"], { cwd });
        expect(third.status).toBe(0);
        const document = JSON.parse(third.stdout) as Record<string, any>;
        expect(document.baseline).toEqual({
          experimentId: secondId,
          improvements: 1,
          regressions: 0,
          unchanged: 0,
          cases: [{ externalKey: "refund", before: "failed", after: "passed", change: "improved" }],
        });
        expect(f.experiments.size).toBe(3);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 3,
  );

  test(
    "--worker --json gives each case its stored reply too",
    async () => {
      const f = hueStandIn();
      f.enqueueRun();
      const cwd = await workspace();
      try {
        const result = await hue(
          [
            "--worker",
            "./hue-agent.ts",
            "--origin",
            f.baseUrl,
            "--max-runs",
            "1",
            "--no-judges",
            "--json",
            "--checkpoint-dir",
            join(cwd, "worker-state"),
          ],
          { cwd },
        );
        expect(result.status).toBe(0);
        const documents = result.stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { cases?: { reply?: unknown }[] })
          .filter((document) => document.cases);
        expect(documents).toHaveLength(1);
        expect(documents[0]!.cases![0]!.reply).toMatchObject({ answer: "saved" });
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test(
    "--worker registers the agent, claims a queued run and reports it",
    async () => {
      const f = hueStandIn();
      const queued = f.enqueueRun();
      const cwd = await workspace();
      try {
        const result = await hue(
          [
            "--worker",
            "./hue-agent.ts",
            "--origin",
            f.baseUrl,
            "--max-runs",
            "1",
            "--agent-key",
            "refund-bot",
            "--agent-name",
            "Refund bot",
            "--revision",
            "v7",
            "--checkpoint-dir",
            join(cwd, "worker-state"),
          ],
          { cwd },
        );
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
        expectNoSecrets(result);
        expect(f.calls.register[0]).toEqual({
          key: "refund-bot",
          name: "Refund bot",
          revision: "v7",
          capabilities: ["environment:v1", "world-model-reference:v1"],
          scorerDigests: [],
        });
        expect(f.calls.claims).toBeGreaterThanOrEqual(1);
        expect(f.calls.localRuns).toEqual([
          { runId: queued.runId, workerId: expect.any(String), state: "completed" },
        ]);
        expect(result.stdout).toContain(
          `Registered agent refund-bot (revision v7) with ${f.baseUrl}; waiting for runs launched from Hue (stops after 1)`,
        );
        expect(result.stdout).toContain(
          `Claimed run ${queued.runId}: ${f.baseUrl}/runs/${queued.experimentId}`,
        );
        expect(result.stdout).toContain("[refund] agent started");
        expect(result.stdout).toContain("completed: 1 case");
        expect(result.stdout).toContain("refund  PASS             polite  PASSED");
        expect(f.experiments.get(queued.experimentId)?.finishedAt).toBeTruthy();
        expect([...f.worlds.values()][0]?.status).toBe("completed");
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "an interrupted worker verdict wait exits 130 without printing partial verdicts",
    async () => {
      const f = hueStandIn({ deferredPolls: 100 });
      f.enqueueRun();
      const cwd = await workspace();
      try {
        const result = await hue(
          ["--worker", "./hue-agent.ts", "--origin", f.baseUrl, "--max-runs", "1", "--wait", "30"],
          { cwd, interruptOn: /Waiting for Hue checks\.\.\./ },
        );
        expect(result.status).toBe(130);
        expect(result.stderr).toContain("Interrupted.");
        expect(result.stdout).toContain("Waiting for Hue checks...");
        expect(result.stdout).not.toContain("PASS");
        expect(result.stdout).not.toContain('"totals"');
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );
});

/** Answers every run but the second, which hangs, recording its pid, until it is stopped. */
const secondHangsSource = `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const counter = process.env.HUE_TEST_COUNTER;
const runs = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1;
writeFileSync(counter, String(runs));
if (runs === 2) {
  writeFileSync(process.env.HUE_TEST_SURVIVOR, String(process.pid));
  setInterval(() => {}, 1_000);
} else {
  for await (const _ of process.stdin);
  process.stdout.write(JSON.stringify({ answer: "saved" }));
}
`;

describe("hue eval --repeat", () => {
  // A direct case's command runs in its private case directory, so the path is absolute.
  const runArgs = (f: ReturnType<typeof hueStandIn>, cwd: string, ...extra: string[]) => [
    "--case",
    f.scenario.id,
    "--command",
    `${process.execPath} ${join(cwd, "agent-command.mjs")}`,
    "--origin",
    f.baseUrl,
    "--wait",
    "0",
    "--checkpoint-dir",
    join(cwd, "checkpoints"),
    ...extra,
  ];
  test(
    "runs each case n times in one run and fails a case that passed 4 of 5 unless --min-pass-rate allows it",
    async () => {
      const f = hueStandIn({ failRepetitions: [3] });
      const cwd = await workspace();
      try {
        const strict = await hue(runArgs(f, cwd, "--repeat", "5", "--json"), { cwd });
        expect(strict.status).toBe(1);
        // One run of five repetitions: five starts, the first without a repetition, five worlds.
        expect(f.calls.experiments).toHaveLength(1);
        expect(f.calls.experiments[0]).toMatchObject({ repetitions: 5 });
        expect(f.calls.starts.map((start) => start.repetition ?? 1).sort()).toEqual([
          1, 2, 3, 4, 5,
        ]);
        expect(f.calls.starts.find((start) => !("repetition" in start))).toBeDefined();
        expect(f.calls.worldCreates).toHaveLength(5);
        expect(f.calls.itemReads.sort()).toEqual([
          "",
          "?repetition=2",
          "?repetition=3",
          "?repetition=4",
          "?repetition=5",
        ]);
        const document = JSON.parse(strict.stdout) as {
          repetitions: number;
          minPassRate: number;
          cases: {
            externalKey: string;
            passed: boolean;
            repetitions: Record<string, unknown>;
            executions: { repetition: number; state: string; reply: unknown }[];
          }[];
          totals: Record<string, unknown>;
        };
        expect(document.repetitions).toBe(5);
        expect(document.minPassRate).toBe(1);
        expect(document.cases).toHaveLength(1);
        expect(document.cases[0]).toMatchObject({
          externalKey: "refund",
          passed: false,
          repetitions: {
            passes: 4,
            scored: 5,
            total: 5,
            passRate: 0.8,
            states: ["passed", "passed", "failed", "passed", "passed"],
          },
        });
        expect(document.cases[0]!.executions.map((row) => [row.repetition, row.state])).toEqual([
          [1, "passed"],
          [2, "passed"],
          [3, "failed"],
          [4, "passed"],
          [5, "passed"],
        ]);
        expect(document.cases[0]!.executions[0]!.reply).toMatchObject({ answer: "saved" });
        expect(document.totals).toEqual({
          cases: 1,
          passed: 0,
          passedEveryRepetition: 0,
          executions: 5,
          passes: 4,
          scored: 5,
          passRate: 0.8,
        });

        const lenient = await hue(runArgs(f, cwd, "--repeat", "5", "--min-pass-rate", "0.8"), {
          cwd,
        });
        expect(lenient.stderr).toBe("");
        expect(lenient.status).toBe(0);
        expect(f.calls.experiments).toHaveLength(2);
        const table = lenient.stdout.split("\n");
        expect(table).toContain("Case    Passed  Rate  Result");
        expect(table).toContain("refund  4/5     80%   PASSED");
        expect(table).toContain("  refund #3: No refund was recorded in the world journal.");
        expect(table).toContain(
          "Pass rate 80% (4/5) · 0 of 1 case passed every repetition · 1 of 1 reached the minimum pass rate 0.8",
        );
        expect(lenient.stdout).toContain("[refund #5] world created");
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "a run without --repeat sends no repetition and prints the case table as before",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      try {
        const result = await hue(runArgs(f, cwd), { cwd });
        expect(result.status).toBe(0);
        expect(f.calls.experiments[0]).not.toHaveProperty("repetitions");
        expect(f.calls.starts[0]).not.toHaveProperty("repetition");
        expect(f.calls.itemReads).toEqual([""]);
        expect(result.stdout).toContain("1 of 1 case passed");
        expect(result.stdout).not.toContain("Pass rate");
        expect(result.stdout).toContain("[refund] world created");
        const json = await hue(runArgs(f, cwd, "--json"), { cwd });
        expect(json.status).toBe(0);
        const document = JSON.parse(json.stdout) as Record<string, unknown>;
        expect(Object.keys(document)).toEqual([
          "experimentId",
          "runId",
          "runUrl",
          "complete",
          "cases",
          "totals",
        ]);
        expect(Object.keys((document.cases as Record<string, unknown>[])[0]!)).not.toContain(
          "repetition",
        );
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "an answer-only case repeats through the direct runner, each repetition in its own directory",
    async () => {
      const f = hueStandIn({ answerOnlyScenario: true });
      const cwd = await workspace();
      try {
        const result = await hue(runArgs(f, cwd, "--repeat", "2"), { cwd });
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
        expect(f.calls.experiments[0]).toMatchObject({ repetitions: 2 });
        expect(f.calls.starts.map((start) => start.repetition ?? 1).sort()).toEqual([1, 2]);
        expect(f.calls.worldCreates).toHaveLength(0);
        expect(result.stdout).toContain("[refund #2] 0 files produced");
        expect(result.stdout).toContain("refund  2/2     100%  PASSED");
        const files = await readdir(join(cwd, "checkpoints"), { recursive: true });
        expect(files.some((name) => /case-[0-9a-f-]{36}-r2$/.test(String(name)))).toBe(true);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "an interrupted repetition resumes without running a finished repetition again or skipping one",
    async () => {
      const f = hueStandIn();
      const cwd = await workspace();
      await writeFile(join(cwd, "agent-second-hangs.mjs"), secondHangsSource);
      const survivor = join(cwd, "survivor.txt");
      const env = { HUE_TEST_SURVIVOR: survivor, HUE_TEST_COUNTER: join(cwd, "runs.txt") };
      const args = [
        "--case",
        f.scenario.id,
        "--command",
        `${process.execPath} agent-second-hangs.mjs`,
        "--origin",
        f.baseUrl,
        "--wait",
        "0",
        "--repeat",
        "3",
        "--concurrency",
        "1",
        "--on-interrupt",
        "resume",
      ];
      try {
        const interrupted = await hue(args, {
          cwd,
          env,
          interruptAfter: { file: survivor, times: 1 },
        });
        expect(interrupted.status).toBe(130);
        expect(interrupted.stderr).toContain(OPEN_RUN_LINE);
        expect(f.calls.completions).toHaveLength(1);

        const resumed = await hue(args, { cwd, env });
        expect(resumed.status).toBe(0);
        expect(f.calls.experiments).toHaveLength(1);
        // Repetition 1 once, repetition 2 twice (the retry replacing the interrupted attempt),
        // repetition 3 once.
        expect(
          f.calls.starts.map((start) => [start.repetition ?? 1, "previousExecutionId" in start]),
        ).toEqual([
          [1, false],
          [2, false],
          [2, true],
          [3, false],
        ]);
        expect(f.calls.completions).toHaveLength(3);
        expect(f.calls.completions.every((completion) => completion.state === "succeeded")).toBe(
          true,
        );
        expect(Number(await readFile(env.HUE_TEST_COUNTER, "utf8"))).toBe(4);
        expect(resumed.stdout).toContain(
          "Pass rate 100% (3/3) · 1 of 1 case passed every repetition",
        );
        expect(
          f.calls.requests.filter((request) => /^POST \/experiments\/[^/]+\/finish$/.test(request)),
        ).toHaveLength(1);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT * 2,
  );

  test(
    "a baseline compares each case's passes over its repetitions",
    async () => {
      const f = hueStandIn({ failRepetitions: [2] });
      const cwd = await workspace();
      try {
        const first = await hue(runArgs(f, cwd, "--repeat", "2", "--json"), { cwd });
        expect(first.status).toBe(1);
        const baselineId = (JSON.parse(first.stdout) as { experimentId: string }).experimentId;
        f.state.failRepetitions = [];
        const second = await hue(runArgs(f, cwd, "--repeat", "2", "--baseline", baselineId), {
          cwd,
        });
        expect(second.status).toBe(0);
        expect(second.stdout).toContain(
          `Baseline ${baselineId}: 1 improved, 0 regressed, 0 unchanged`,
        );
        expect(second.stdout).toContain("  refund: 1/2 -> 2/2 (improved)");
        // A run without repetitions counts as 1/1 or 0/1 against a repeated baseline.
        f.state.failRepetitions = [1];
        const single = await hue(runArgs(f, cwd, "--baseline", baselineId), { cwd });
        expect(single.status).toBe(1);
        expect(single.stdout).toContain("  refund: 1/2 -> 0/1 (regressed)");
        // A repetition without a verdict is not a failure: 2/2 against 1 of 1 decided is
        // unchanged, as Hue compares them.
        f.state.failRepetitions = [];
        const passing = await hue(runArgs(f, cwd, "--repeat", "2", "--json"), { cwd });
        const passingId = (JSON.parse(passing.stdout) as { experimentId: string }).experimentId;
        f.state.unscoredRepetitions = [2];
        const unscored = await hue(runArgs(f, cwd, "--repeat", "2", "--baseline", passingId), {
          cwd,
        });
        expect(unscored.stdout).toContain(
          `Baseline ${passingId}: 0 improved, 0 regressed, 1 unchanged`,
        );
        expect(unscored.stdout).not.toContain("(regressed)");
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test("--check shows the repetitions and creates nothing", async () => {
    const f = hueStandIn();
    const cwd = await workspace();
    try {
      const text = await hue(runArgs(f, cwd, "--repeat", "3", "--check"), { cwd });
      expect(text.status).toBe(0);
      expect(text.stdout).toContain(
        "Repetitions: 3; 1 case × 3 = 3 executions, each world case in a fresh world every time",
      );
      const json = await hue(runArgs(f, cwd, "--repeat", "3", "--check", "--json"), { cwd });
      expect(json.status).toBe(0);
      expect(JSON.parse(json.stdout).check).toMatchObject({ repetitions: 3, executions: 3 });
      const single = await hue(runArgs(f, cwd, "--check", "--json"), { cwd });
      expect(JSON.parse(single.stdout).check).not.toHaveProperty("repetitions");
      expect(f.calls.experiments).toHaveLength(0);
    } finally {
      f.stop();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("usage errors: --worker, a bound out of range, --min-pass-rate alone and --ci", async () => {
    const f = hueStandIn();
    const cwd = await workspace();
    try {
      const cases: [string[], string][] = [
        [
          ["--worker", "--command", "true", "--repeat", "2"],
          "--repeat applies to one-shot runs; Hue sets a launched run's repetitions",
        ],
        [runArgs(f, cwd, "--repeat", "11"), "--repeat must be an integer between 1 and 10"],
        [runArgs(f, cwd, "--repeat", "0"), "--repeat must be an integer between 1 and 10"],
        [
          runArgs(f, cwd, "--min-pass-rate", "0.5"),
          "--min-pass-rate applies to --repeat 2 or more",
        ],
        [
          runArgs(f, cwd, "--repeat", "2", "--min-pass-rate", "1.5"),
          "--min-pass-rate must be a number from 0 to 1",
        ],
      ];
      for (const [args, message] of cases) {
        const result = await hue(args, { cwd });
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(message);
      }
      const ci = await hue(["--ci", "--repeat", "2", "--json"], { cwd });
      expect(ci.status).not.toBe(0);
      expect(ci.stdout + ci.stderr).toContain("--repeat applies to one-shot runs");
      expect(f.calls.experiments).toHaveLength(0);
    } finally {
      f.stop();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test(
    "a deployment without repetitions is named, and the same checkpoint then runs without --repeat",
    async () => {
      const f = hueStandIn({ refuseRepetitions: true });
      const cwd = await workspace();
      try {
        const refused = await hue(runArgs(f, cwd, "--repeat", "2"), { cwd });
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain("Error: This Hue server does not support --repeat");
        const single = await hue(runArgs(f, cwd), { cwd });
        expect(single.stderr).toBe("");
        expect(single.status).toBe(0);
        const direct = hueStandIn({ refuseRepetitions: true, answerOnlyScenario: true });
        try {
          const args = (...extra: string[]) => [
            "--case",
            direct.scenario.id,
            "--command",
            `${process.execPath} ${join(cwd, "agent-command.mjs")}`,
            "--origin",
            direct.baseUrl,
            "--wait",
            "0",
            "--checkpoint-dir",
            join(cwd, "direct-checkpoints"),
            ...extra,
          ];
          const directRefused = await hue(args("--repeat", "2"), { cwd });
          expect(directRefused.stderr).toContain("This Hue server does not support --repeat");
          expect((await hue(args(), { cwd })).status).toBe(0);
        } finally {
          direct.stop();
        }
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );
});

test("trial reports read each case's repetitions from one receipt and never excuse unexplained failures", () => {
  const evaluatorVersionId = randomUUID();
  const [a, b] = [randomUUID(), randomUUID()];
  /** One run of `repetitions`; each receipt row is [case, repetition, state, accuracy]. */
  const run = (
    verdict: "pass" | "fail" | "error",
    rows: [string, number | undefined, string, number][],
    repetitions = 3,
    pins = [evaluatorVersionId],
  ): EvalInvocation => ({
    id: randomUUID(),
    runId: randomUUID(),
    runUrl: "https://example.com/run",
    deadlineAt: "2026-12-01T00:00:00Z",
    state: "finalized",
    manifest: {
      version: 1,
      digest,
      evalSetId: randomUUID(),
      evalSetVersionId: randomUUID(),
      scoringRunId: randomUUID(),
      config: {},
      policy: {
        thresholds: [{ evaluatorVersionId, metric: "accuracy", operator: "gte", value: 0.9 }],
      },
      cases: [a, b].map((caseId) => ({
        caseId,
        contentDigest: digest,
        evaluatorVersionIds: pins,
        world: null,
      })),
      evaluators: [],
      baselineRunId: null,
      repetitions,
    },
    receipt: {
      id: randomUUID(),
      manifestDigest: digest,
      runId: randomUUID(),
      scoringRunId: randomUUID(),
      verdict,
      finalizedAt: "2026-11-04T00:00:00Z",
      executionIds: [],
      results: rows.map(([caseId, repetition, state, accuracy]) => ({
        caseId,
        ...(repetition === undefined ? {} : { repetition }),
        executionId: randomUUID(),
        evaluatorVersionId,
        resultId: randomUUID(),
        state,
        metrics: [{ name: "accuracy", value: accuracy }],
      })),
      reasons: [],
    },
  });
  const failing = run("fail", [
    [a, 1, "scored", 0.95],
    [b, 1, "scored", 0.95],
    // b misses its threshold; a's not-applicable row neither passes nor fails it.
    [a, 2, "scored", 0.95],
    [a, 2, "not_applicable", 0],
    [b, 2, "scored", 0.5],
    // a has an errored result, so this repetition cannot decide it.
    [a, 3, "error", 0],
    [b, 3, "scored", 0.2],
  ]);
  const report = trialReport(failing, 0.5);
  const gate = report.receipt as Extract<typeof report.receipt, { kind: "trials" }>;
  expect(gate.trials).toBe(3);
  expect(gate.cases.map((item) => item.states)).toEqual([
    ["passed", "passed", "undecided"],
    ["passed", "failed", "failed"],
  ]);
  expect(gate.cases.map((item) => item.passed)).toEqual([false, false]);
  expect(report).toMatchObject({
    invocationId: failing.id,
    runId: failing.runId,
    verdict: "fail",
    exitCode: 1,
  });
  // Each trial is the one run, its receipt narrowed to that repetition's rows.
  expect(report.trials?.map((trial) => [trial.trial, trial.verdict, trial.runId])).toEqual([
    [1, "pass", failing.runId],
    [2, "fail", failing.runId],
    [3, "fail", failing.runId],
  ]);
  expect(report.trials?.map((trial) => trial.receipt?.results.length)).toEqual([2, 3, 2]);
  // A failing receipt with no failing case result fails the gate even at a zero pass rate.
  const unexplained = trialReport(
    run(
      "fail",
      [
        [a, 1, "scored", 1],
        [b, 1, "scored", 1],
        [a, 2, "scored", 1],
        [b, 2, "scored", 1],
      ],
      2,
    ),
    0,
  );
  expect(unexplained.verdict).toBe("fail");
  expect((unexplained.receipt as typeof gate).reasons).toEqual([
    "The run failed without a failing case result",
  ]);
  // An errored run decides the verdict; its decided repetitions still count.
  const errored = trialReport(
    run(
      "error",
      [
        [a, 1, "scored", 1],
        [b, 1, "scored", 1],
        [b, 2, "scored", 1],
      ],
      2,
    ),
    0,
  );
  expect(errored.verdict).toBe("error");
  expect((errored.receipt as typeof gate).cases.map((item) => item.states)).toEqual([
    ["passed", "undecided"],
    ["passed", "passed"],
  ]);
  expect(errored.trials?.map((trial) => trial.verdict)).toEqual(["pass", "error"]);
  // A pinned evaluator with no row leaves a case undecided; a failing row still decides one. A row
  // without a repetition is the first.
  const partial = trialReport(
    run(
      "fail",
      [
        [a, undefined, "scored", 1],
        [b, undefined, "scored", 0.1],
      ],
      1,
      [evaluatorVersionId, randomUUID()],
    ),
    0,
  );
  expect((partial.receipt as typeof gate).cases.map((item) => item.states)).toEqual([
    ["undecided"],
    ["failed"],
  ]);
});

describe("CI invocation CLI", () => {
  test("CI recovers a legacy default-policy checkpoint without a new invocation", async () => {
    const fixture = hueStandIn({ answerOnlyScenario: true });
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-privacy-upgrade-"));
    try {
      // The complete configuration stored by the CLI before privacy flags existed.
      const config = {
        evalSetVersionId: fixture.version.id,
        command: "printf saved",
        config: {},
        policy: { thresholds: [] },
        concurrency: 20,
        timeoutSeconds: 600,
        scoringTimeoutSeconds: 2,
        deadlineSeconds: 900,
        localScorers: [],
      };
      const ci = { provider: "local" as const };
      const identity = { origin: fixture.baseUrl, config, ci };
      const client = new EvaluationClient({ apiKey: key, baseUrl: fixture.baseUrl });
      const project = await client.checkConnection();
      const request = {
        idempotencyKey: randomUUID(),
        evalSetVersionId: fixture.version.id,
        config: {},
        policy: { thresholds: [] },
        ci,
        deadlineAt: new Date(Date.now() + 900_000).toISOString(),
      };
      const saved = await client.createEvalInvocation(request);
      const checkpoint = await CheckpointStore.acquire(
        join(directory, ".hue/ci", identityDigest(identity)),
        { ...identity, projectId: project.id },
      );
      await checkpoint.write("request", request);
      await checkpoint.release();
      await writeFile(join(directory, "hue.eval.json"), JSON.stringify(config));
      for (const flags of [[], ["--content"]]) {
        const result = await hue(["--ci", "--json", ...flags], {
          cwd: directory,
          env: { HUE_BASE_URL: fixture.baseUrl },
        });
        expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
        expect(JSON.parse(result.stdout).runId).toBe(saved.runId);
        expect(fixture.creationRequests.at(-1)).toEqual(request);
        expect(fixture.calls.completions).toHaveLength(1);
      }
    } finally {
      fixture.stop();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test.each([
    { flags: [], config: {}, capture: true, output: true, world: false },
    { flags: ["--no-content"], config: {}, capture: false, output: true, world: false },
    { flags: ["--no-output"], config: {}, capture: true, output: false, world: false },
    {
      flags: ["--no-content", "--no-output"],
      config: {},
      capture: false,
      output: false,
      world: true,
    },
    {
      flags: [],
      config: { captureContent: false, persistResultContent: false },
      capture: false,
      output: false,
      world: false,
    },
    {
      flags: ["--content"],
      config: { captureContent: false },
      capture: true,
      output: true,
      world: false,
    },
  ])(
    "CI applies independent privacy policies %j",
    async ({ flags, config, capture, output, world }) => {
      const fixture = hueStandIn({
        answerOnlyScenario: !world,
        ciVerdict: output ? "pass" : "incomplete",
      });
      const directory = await mkdtemp(join(tmpdir(), "hue-ci-privacy-"));
      try {
        await writeFile(join(directory, "agent.mjs"), "console.log('privacy-answer-canary');");
        await writeFile(
          join(directory, "hue.eval.json"),
          JSON.stringify({
            evalSetVersionId: fixture.version.id,
            command: 'node "$HUE_PROJECT_DIR/agent.mjs"',
            scoringTimeoutSeconds: 2,
            ...config,
          }),
        );
        const result = await hue(["--ci", "--json", "--checkpoint-dir", ".hue/privacy", ...flags], {
          cwd: directory,
          env: { HUE_BASE_URL: fixture.baseUrl },
        });
        expect({ status: result.status, stderr: result.stderr }).toEqual({
          status: output ? 0 : 1,
          stderr: "",
        });
        expect(JSON.parse(result.stdout).verdict).toBe(output ? "pass" : "incomplete");
        expect(fixture.calls.completions).toHaveLength(1);
        expect(fixture.calls.completions[0]).toMatchObject({ state: "succeeded" });
        expect(Object.hasOwn(fixture.calls.completions[0]!, "output")).toBe(output);
        const spans = fixture.calls.spans.filter((span) => span.name === "hue.experiment.case");
        expect(spans).toHaveLength(1);
        expect(spans[0]!.attributes.includes("input.value")).toBe(capture);
        expect(spans[0]!.attributes.includes("output.value")).toBe(capture);
        expect(Buffer.concat(fixture.calls.otlpBodies).includes("privacy-answer-canary")).toBe(
          capture,
        );
        if (!output && !capture)
          expect(await filesContaining(join(directory, ".hue"), ["privacy-answer-canary"])).toEqual(
            [],
          );
        if (config.captureContent === false && !capture) {
          const changed = await hue(
            ["--ci", "--json", "--checkpoint-dir", ".hue/privacy", "--content"],
            { cwd: directory, env: { HUE_BASE_URL: fixture.baseUrl } },
          );
          expect(changed.status).toBe(1);
          expect(JSON.parse(changed.stdout).verdict).toBeNull();
          expect(fixture.calls.completions).toHaveLength(1);
          expect(fixture.creationRequests).toHaveLength(1);
        }
      } finally {
        fixture.stop();
        await rm(directory, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test("CI rejects conflicting content flags before contacting Hue", async () => {
    const fixture = hueStandIn();
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-privacy-conflict-"));
    try {
      const result = await hue(["--ci", "--json", "--content", "--no-content"], {
        cwd: directory,
        env: { HUE_BASE_URL: fixture.baseUrl },
      });
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stdout).errors).toEqual([
        { code: "configuration_error", message: "Choose either --content or --no-content" },
      ]);
      expect(fixture.calls.requests).toEqual([]);
    } finally {
      fixture.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each([
    { builtin: false, baseline: false },
    { builtin: true, baseline: false },
    { builtin: true, baseline: true },
  ])(
    "CI recovers durable work without local checkpoints %j",
    async ({ builtin, baseline }) => {
      const directory = await mkdtemp(join(tmpdir(), "hue-ci-lost-runner-"));
      const first = join(directory, "first");
      const second = join(directory, "second");
      const marker = join(directory, "completed");
      const fixture = hueStandIn({
        answerOnlyScenario: true,
        ciBuiltin: builtin,
        ciLoseCompletionAck: marker,
      });
      try {
        spawnSync("git", ["init", "--quiet", first]);
        spawnSync("git", [
          "-C",
          first,
          "-c",
          "user.name=Synthetic",
          "-c",
          "user.email=synthetic@example.com",
          "commit",
          "--allow-empty",
          "-m",
          "Synthetic",
        ]);
        spawnSync("git", ["clone", "--quiet", first, second]);
        const head = spawnSync("git", ["-C", first, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).stdout.trim();
        const env = {
          HUE_BASE_URL: fixture.baseUrl,
          GITHUB_ACTIONS: "true",
          GITHUB_REPOSITORY: "synthetic/project",
          GITHUB_RUN_ID: "456",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: join(directory, "event.json"),
        };
        await writeFile(
          env.GITHUB_EVENT_PATH,
          JSON.stringify({ pull_request: { number: 7, head: { sha: head }, base: { sha: head } } }),
        );
        const config = JSON.stringify({
          evalSetVersionId: fixture.version.id,
          command: "printf saved",
          ...(baseline ? { baselineCommand: "printf saved", baselineDirectory: "base" } : {}),
        });
        for (const checkout of [first, second]) {
          if (baseline) spawnSync("git", ["clone", "--quiet", first, join(checkout, "base")]);
          await writeFile(join(checkout, "hue.eval.json"), config);
        }
        const killed = await hue(["--ci", "--json"], {
          cwd: first,
          env,
          interruptAfter: { file: marker, times: 1, signal: "SIGKILL" },
        });
        expect(killed.status).not.toBe(0);
        const recovered = await hue(["--ci", "--json"], { cwd: second, env });
        expect({ status: recovered.status, stderr: recovered.stderr }).toEqual({
          status: 0,
          stderr: "",
        });
        expect(JSON.parse(recovered.stdout).receipt.verdict).toBe("pass");
        expect(fixture.creationRequests).toHaveLength(1);
        expect(fixture.calls.starts).toHaveLength(baseline ? 2 : 1);
        expect(fixture.calls.completions).toHaveLength(baseline ? 2 : 1);
        if (builtin)
          expect(
            fixture.calls.requests.some(
              (request) => request.endsWith("/results") && request.startsWith("POST"),
            ),
          ).toBe(true);
      } finally {
        fixture.stop();
        await rm(directory, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test("CI scores builtins locally before finalizing the authoritative receipt", async () => {
    const fixture = hueStandIn({ answerOnlyScenario: true, ciBuiltin: true });
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-builtin-"));
    try {
      await writeFile(
        join(directory, "hue.eval.json"),
        JSON.stringify({
          evalSetVersionId: fixture.version.id,
          command: "printf saved",
          scoringTimeoutSeconds: 2,
        }),
      );
      const result = await hue(["--ci", "--json"], {
        cwd: directory,
        env: { HUE_BASE_URL: fixture.baseUrl },
      });
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
      const scores = [...fixture.results.values()].flat();
      expect(scores).toHaveLength(1);
      expect(scores[0]).toMatchObject({
        state: "scored",
        metrics: [{ name: "match", value: true, passed: true }],
      });
      const uploaded = fixture.calls.requests.findIndex(
        (request) => request.startsWith("POST /evaluation-runs/") && request.endsWith("/results"),
      );
      expect(uploaded).toBeGreaterThan(0);
      expect(
        fixture.calls.requests.findIndex((request) => request.endsWith("/finalize")),
      ).toBeGreaterThan(uploaded);
      expect(JSON.parse(result.stdout)).toMatchObject({
        verdict: "pass",
        category: "pass",
        exitCode: 0,
      });
      expect(Object.keys(JSON.parse(result.stdout))).toEqual([
        "schemaVersion",
        "invocationId",
        "runId",
        "runUrl",
        "verdict",
        "receipt",
        "category",
        "errors",
        "exitCode",
      ]);
    } finally {
      fixture.stop();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("CI executes a prepared base through its frozen clone and finalizes it before the candidate", async () => {
    const fixture = hueStandIn({ answerOnlyScenario: true });
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-base-"));
    const base = join(directory, "base");
    try {
      spawnSync("git", ["init", "--quiet", base]);
      spawnSync(
        "git",
        [
          "-C",
          base,
          "-c",
          "user.name=Synthetic",
          "-c",
          "user.email=synthetic@example.com",
          "commit",
          "--allow-empty",
          "-m",
          "Synthetic",
        ],
        { stdio: "ignore" },
      );
      const sha = spawnSync("git", ["-C", base, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).stdout.trim();
      await writeFile(join(base, "agent.mjs"), "console.log('base');");
      await writeFile(join(directory, "agent.mjs"), "console.log('candidate');");
      await writeFile(
        join(directory, "hue.eval.json"),
        JSON.stringify({
          evalSetVersionId: fixture.version.id,
          command: 'node "$HUE_PROJECT_DIR/agent.mjs"',
          baselineCommand: 'node "$HUE_PROJECT_DIR/agent.mjs"',
          baselineDirectory: "base",
          baselineRunId: randomUUID(),
          policy: {
            baselineComparisons: [
              {
                evaluatorVersionId: fixture.scorerVersion.id,
                metric: "refund_recorded",
                operator: "gte",
                tolerance: 0,
              },
            ],
          },
        }),
      );
      const result = await hue(["--ci", "--json"], {
        cwd: directory,
        env: { HUE_BASE_URL: fixture.baseUrl },
      });
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
      expect(fixture.baselineRequests).toEqual([
        expect.objectContaining({ ci: { provider: "local", commitSha: sha, baseSha: sha } }),
      ]);
      expect(fixture.calls.completions.map((completion) => completion.output)).toEqual([
        "base",
        "candidate",
      ]);
      const finalizations = fixture.calls.requests.filter((request) =>
        request.endsWith("/finalize"),
      );
      expect(finalizations).toHaveLength(2);
      const report = JSON.parse(result.stdout);
      expect(finalizations.at(-1)).toBe(`POST /eval-invocations/${report.invocationId}/finalize`);
      const repeat = await hue(["--ci", "--json"], {
        cwd: directory,
        env: { HUE_BASE_URL: fixture.baseUrl },
      });
      expect(JSON.parse(repeat.stdout).receipt).toEqual(report.receipt);
      expect(fixture.calls.completions).toHaveLength(2);
    } finally {
      fixture.stop();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("CI runs a command in a fresh home without the control key, uses the receipt, and status executes nothing", async () => {
    const fixture = hueStandIn({ answerOnlyScenario: true, ciVerdict: "fail" });
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-"));
    try {
      await writeFile(
        join(directory, "agent.mjs"),
        `
        import { existsSync, writeFileSync } from 'node:fs';
        if (process.env.HUE_API_KEY || process.env.HUE_MCP_KEY) throw Error('control key reached child');
        if (!process.env.HOME.startsWith(process.env.HUE_CASE_DIR)) throw Error('shared home');
        if (process.cwd() !== process.env.HUE_CASE_DIR) throw Error('shared cwd');
        if (existsSync(process.env.HOME + '/memory')) throw Error('shared memory');
        writeFileSync(process.env.HOME + '/memory', 'fresh');
        writeFileSync(process.env.HUE_PROJECT_DIR + '/executed', 'yes');
        console.log('saved');
      `,
      );
      await writeFile(
        join(directory, "hue.eval.json"),
        JSON.stringify({
          evalSetVersionId: fixture.version.id,
          command: 'node "$HUE_PROJECT_DIR/agent.mjs"',
          scoringTimeoutSeconds: 2,
          concurrency: 101,
        }),
      );
      const result = await hue(
        ["--ci", "--config", "hue.eval.json", "--report-dir", "reports", "--json"],
        {
          cwd: directory,
          env: { HUE_BASE_URL: fixture.baseUrl, HUE_MCP_KEY: "hue_sk_synthetic_other_control" },
        },
      );
      expect(result.stderr).not.toContain(key);
      expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toMatchObject(
        { status: 1 },
      );
      const report = JSON.parse(result.stdout);
      expect(report.verdict).toBe("fail");
      expect(report.receipt.verdict).toBe("fail");
      expect(await readFile(join(directory, "executed"), "utf8")).toBe("yes");
      expect(await readFile(join(directory, "reports/junit.xml"), "utf8")).toContain(
        'failures="1"',
      );
      expect(await readFile(join(directory, "reports/summary.md"), "utf8")).toContain(
        "quality_failure",
      );
      const before = [...fixture.calls.requests];
      const status = await hue(
        ["status", report.runId, "--report-dir", "status-reports", "--json"],
        {
          cwd: directory,
          env: { HUE_BASE_URL: fixture.baseUrl },
        },
      );
      expect(status.status).toBe(1);
      expect(JSON.parse(status.stdout).receipt).toEqual(report.receipt);
      expect(fixture.calls.requests.slice(before.length)).toEqual([
        `GET /eval-invocations/${report.runId}`,
      ]);
      const replay = await hue(
        ["--ci", "--config", "hue.eval.json", "--report-dir", "replay-reports", "--json"],
        {
          cwd: directory,
          env: { HUE_BASE_URL: fixture.baseUrl },
        },
      );
      expect(replay.status).toBe(1);
      expect(fixture.creationRequests[1]).toEqual(fixture.creationRequests[0]);
      expect(JSON.parse(replay.stdout).receipt).toEqual(report.receipt);
    } finally {
      fixture.stop();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("CI retries lost creation acknowledgements with identical keys and waits for scoring", async () => {
    const fixture = hueStandIn({
      answerOnlyScenario: true,
      ciCreateFailures: 2,
      ciScoringTransitions: true,
    });
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-retry-"));
    try {
      await writeFile(
        join(directory, "hue.eval.json"),
        JSON.stringify({
          evalSetVersionId: fixture.version.id,
          command: "printf saved",
          scoringTimeoutSeconds: 10,
        }),
      );
      const result = await hue(["--ci", "--json"], {
        cwd: directory,
        env: { HUE_BASE_URL: fixture.baseUrl },
      });
      expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 });
      expect(fixture.creationRequests).toHaveLength(3);
      expect(fixture.creationRequests[1]).toEqual(fixture.creationRequests[0]);
      expect(fixture.creationRequests[2]).toEqual(fixture.creationRequests[0]);
      const finalize = fixture.calls.requests.findIndex((call) => call.endsWith("/finalize"));
      const report = JSON.parse(result.stdout);
      expect(
        fixture.calls.requests
          .slice(0, finalize)
          .filter((call) => call === `GET /evaluation-runs/${report.receipt.scoringRunId}`).length,
      ).toBe(4);
      expect(
        fixture.calls.requests.filter((call) => /^GET \/evaluation-results\//.test(call)),
      ).toEqual([]);
      expect(report.verdict).toBe("pass");
    } finally {
      fixture.stop();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test.each(["pull_request", "merge_group"])(
    "CI recovers on a fresh GitHub %s checkout using native metadata",
    async (eventName) => {
      const fixture = hueStandIn({ answerOnlyScenario: true });
      const first = await mkdtemp(join(tmpdir(), "hue-ci-github-"));
      const second = await mkdtemp(join(tmpdir(), "hue-ci-github-recovered-"));
      try {
        spawnSync("git", ["init", "--quiet", first]);
        spawnSync(
          "git",
          [
            "-C",
            first,
            "-c",
            "user.name=Synthetic",
            "-c",
            "user.email=synthetic@example.com",
            "commit",
            "--allow-empty",
            "-m",
            "Synthetic",
          ],
          { stdio: "ignore" },
        );
        spawnSync("git", ["clone", "--quiet", first, second]);
        const head = spawnSync("git", ["-C", first, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).stdout.trim();
        const env = {
          HUE_BASE_URL: fixture.baseUrl,
          GITHUB_ACTIONS: "true",
          GITHUB_REPOSITORY: "synthetic/project",
          GITHUB_RUN_ID: "123",
          ...(eventName === "pull_request" ? { GITHUB_RUN_ATTEMPT: "1" } : {}),
          GITHUB_EVENT_NAME: eventName,
          GITHUB_EVENT_PATH: join(first, "event.json"),
        };
        await writeFile(
          env.GITHUB_EVENT_PATH,
          JSON.stringify(
            eventName === "pull_request"
              ? {
                  pull_request: { number: 7, head: { sha: "pr-head" }, base: { sha: "pr-base" } },
                }
              : { merge_group: { base_sha: "pr-base" } },
          ),
        );
        const config = JSON.stringify({
          evalSetVersionId: fixture.version.id,
          command: "printf saved",
        });
        await writeFile(join(first, "hue.eval.json"), config);
        await writeFile(join(second, "hue.eval.json"), config);
        const candidate = await hue(["--ci", "--json"], { cwd: first, env });
        const recovery = await hue(["--ci", "--json"], { cwd: second, env });
        expect(candidate.status).toBe(0);
        expect(recovery.status).toBe(0);
        expect(fixture.creationRequests).toHaveLength(1);
        expect(fixture.creationRequests[0]).toMatchObject({
          ci: {
            provider: "github",
            commitSha: head,
            baseSha: "pr-base",
            ...(eventName === "pull_request"
              ? { pullRequestHeadSha: "pr-head", pullRequestNumber: 7 }
              : {}),
          },
        });
        expect(fixture.calls.starts).toHaveLength(1);
        expect(JSON.parse(recovery.stdout).receipt).toEqual(JSON.parse(candidate.stdout).receipt);
      } finally {
        fixture.stop();
        await rm(first, { recursive: true, force: true });
        await rm(second, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test("CI status never invents a verdict without a receipt", async () => {
    const fixture = hueStandIn({ answerOnlyScenario: true, ciNoReceipt: true });
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-no-receipt-"));
    try {
      await writeFile(
        join(directory, "hue.eval.json"),
        JSON.stringify({ evalSetVersionId: fixture.version.id, command: "printf saved" }),
      );
      const candidate = await hue(["--ci", "--json"], {
        cwd: directory,
        env: { HUE_BASE_URL: fixture.baseUrl },
      });
      const report = JSON.parse(candidate.stdout);
      expect(report).toMatchObject({ verdict: null, receipt: null, exitCode: 1 });
      const before = fixture.calls.starts.length;
      const recovery = await hue(["status", report.runId, "--json"], {
        cwd: directory,
        env: { HUE_BASE_URL: fixture.baseUrl },
      });
      expect(JSON.parse(recovery.stdout)).toMatchObject({
        verdict: null,
        receipt: null,
        exitCode: 1,
      });
      expect(fixture.calls.starts).toHaveLength(before);
    } finally {
      fixture.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each(["deadline", "interrupted"] as const)(
    "CI %s cancels durably and writes reports",
    async (reason) => {
      const fixture = hueStandIn({ answerOnlyScenario: true });
      const directory = await mkdtemp(join(tmpdir(), "hue-ci-cancel-"));
      try {
        await writeFile(
          join(directory, "hue.eval.json"),
          JSON.stringify({
            evalSetVersionId: fixture.version.id,
            command: 'touch "$HUE_PROJECT_DIR/started"; sleep 30',
            deadlineSeconds: reason === "deadline" ? 1 : 30,
          }),
        );
        const result = await hue(["--ci", "--json"], {
          cwd: directory,
          env: { HUE_BASE_URL: fixture.baseUrl },
          ...(reason === "interrupted"
            ? {
                interruptAfter: {
                  file: join(directory, "started"),
                  times: 1,
                  signal: "SIGTERM" as const,
                },
              }
            : {}),
        });
        expect(result.status).toBe(reason === "deadline" ? 1 : 130);
        expect(JSON.parse(result.stdout)).toMatchObject({
          receipt: { verdict: "cancelled" },
          category: reason === "deadline" ? "incomplete" : "cancelled",
        });
        expect(fixture.calls.requests.some((call) => call.endsWith("/cancel"))).toBe(true);
        expect(await readFile(join(directory, ".hue/reports/junit.xml"), "utf8")).toContain(
          'failures="1"',
        );
      } finally {
        fixture.stop();
        await rm(directory, { recursive: true, force: true });
      }
    },
    15_000,
  );

  /** An agent that answers wrongly on the given runs; it counts runs in the project directory.
   * With `concurrency: 1`, run k of a one-case selection is its repetition k. */
  const flakyAgent = (wrong: number[], before = "") => `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    const file = process.env.HUE_PROJECT_DIR + '/runs';
    const run = existsSync(file) ? Number(readFileSync(file, 'utf8')) + 1 : 1;
    writeFileSync(file, String(run));
    ${before}
    console.log(${JSON.stringify(wrong)}.includes(run) ? 'wrong' : 'saved');
  `;
  const trialsConfig = (fixture: ReturnType<typeof hueStandIn>, extra: object = {}) =>
    JSON.stringify({
      evalSetVersionId: fixture.version.id,
      command: 'node "$HUE_PROJECT_DIR/agent.mjs"',
      name: "Refunds",
      concurrency: 1,
      scoringTimeoutSeconds: 2,
      ...extra,
    });

  test("CI trials run as one invocation's repetitions and gate each case on its pass rate", async () => {
    const fixture = hueStandIn({ answerOnlyScenario: true, ciGradeOutput: true });
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-trials-"));
    try {
      await writeFile(join(directory, "agent.mjs"), flakyAgent([2]));
      await writeFile(join(directory, "hue.eval.json"), trialsConfig(fixture, { trials: 3 }));
      const strict = await hue(["--ci", "--json"], {
        cwd: directory,
        env: { HUE_BASE_URL: fixture.baseUrl },
      });
      expect({ status: strict.status, stderr: strict.stderr }).toEqual({ status: 1, stderr: "" });
      // One invocation of three repetitions, named as configured; each slot starts once.
      expect(fixture.creationBodies).toHaveLength(1);
      expect(JSON.parse(fixture.creationBodies[0]!)).toMatchObject({
        name: "Refunds",
        repetitions: 3,
      });
      expect(fixture.experiments.size).toBe(1);
      expect(fixture.calls.starts.map((start) => start.repetition)).toEqual([undefined, 2, 3]);
      expect(fixture.calls.completions.map((completion) => completion.output)).toEqual([
        "saved",
        "wrong",
        "saved",
      ]);
      const report = JSON.parse(strict.stdout);
      const invocation = [...fixture.experiments.keys()][0];
      expect(report).toMatchObject({
        runId: invocation,
        runUrl: `${fixture.baseUrl}/runs/${invocation}`,
        verdict: "fail",
        category: "quality_failure",
        exitCode: 1,
        receipt: {
          kind: "trials",
          verdict: "fail",
          trials: 3,
          minPassRate: 1,
          cases: [
            {
              caseId: fixture.frozenCase.id,
              passes: 2,
              scored: 3,
              trials: 3,
              passed: false,
              states: ["passed", "failed", "passed"],
            },
          ],
          reasons: [`Case ${fixture.frozenCase.id} passed 2 of 3 trials, below 1`],
        },
      });
      expect(report.invocationId).toEqual(expect.any(String));
      expect(report.receipt.passRate).toBeCloseTo(2 / 3);
      // Each trial is the one run, its receipt narrowed to that repetition's result.
      expect(
        report.trials.map(
          (trial: { trial: number; verdict: string; runId: string; receipt: EvalGateReceipt }) => [
            trial.trial,
            trial.verdict,
            trial.runId,
            trial.receipt.verdict,
            trial.receipt.results.map((row) => row.repetition),
          ],
        ),
      ).toEqual([
        [1, "pass", invocation, "fail", [1]],
        [2, "fail", invocation, "fail", [2]],
        [3, "pass", invocation, "fail", [3]],
      ]);
      const junit = await readFile(join(directory, ".hue/reports/junit.xml"), "utf8");
      expect(junit).toContain('tests="5" failures="2"');
      expect(junit).toContain('name="pass rate"');
      expect(junit).toContain(`name="${fixture.scorerVersion.id} · trial 2"`);
      const summary = await readFile(join(directory, ".hue/reports/summary.md"), "utf8");
      expect(summary).toContain(`| ${fixture.frozenCase.id} | 2/3 | fail |`);
      expect(summary).toContain("- Trial 2: fail\n");
      expect(summary).toContain(`Run: ${fixture.baseUrl}/runs/${invocation}`);

      // At 0.6, two of three passes the case; re-gating replays the saved invocation.
      const lenient = await hue(["--ci", "--min-pass-rate", "0.6"], {
        cwd: directory,
        env: { HUE_BASE_URL: fixture.baseUrl },
      });
      expect(lenient.status).toBe(0);
      expect(lenient.stderr).toContain("Overall pass rate: 67%");
      expect(lenient.stderr).toContain(`| ${fixture.frozenCase.id} | 2/3 | pass |`);
      for (const trial of report.trials)
        expect(lenient.stderr).toContain(`Trial ${trial.trial}: ${trial.verdict}`);
      const saved = JSON.parse(
        await readFile(join(directory, ".hue/reports/results.json"), "utf8"),
      );
      expect(saved).toMatchObject({ verdict: "pass", category: "pass", exitCode: 0, errors: [] });
      expect(saved.receipt).toMatchObject({ verdict: "pass", minPassRate: 0.6, reasons: [] });
      expect(fixture.calls.completions).toHaveLength(3);
      expect(fixture.creationBodies).toEqual([
        fixture.creationBodies[0],
        fixture.creationBodies[0],
      ]);

      // One of three stays below 0.6.
      const once = await mkdtemp(join(tmpdir(), "hue-ci-trials-once-"));
      try {
        await writeFile(join(once, "agent.mjs"), flakyAgent([2, 3]));
        await writeFile(join(once, "hue.eval.json"), trialsConfig(fixture, { trials: 3 }));
        const low = await hue(["--ci", "--json", "--min-pass-rate", "0.6"], {
          cwd: once,
          env: { HUE_BASE_URL: fixture.baseUrl },
        });
        expect(low.status).toBe(1);
        expect(JSON.parse(low.stdout).receipt).toMatchObject({
          verdict: "fail",
          minPassRate: 0.6,
          cases: [{ passes: 1, scored: 3, passed: false, states: ["passed", "failed", "failed"] }],
          reasons: [`Case ${fixture.frozenCase.id} passed 1 of 3 trials, below 0.6`],
        });
      } finally {
        await rm(once, { recursive: true, force: true });
      }
    } finally {
      fixture.stop();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("CI with one trial sends no repetitions and reports the server receipt", async () => {
    // A deployment that predates repetitions still runs one trial.
    const fixture = hueStandIn({
      answerOnlyScenario: true,
      ciGradeOutput: true,
      invocationRepetitions: false,
    });
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-one-trial-"));
    try {
      await writeFile(join(directory, "agent.mjs"), flakyAgent([]));
      await writeFile(join(directory, "hue.eval.json"), trialsConfig(fixture));
      const result = await hue(["--ci", "--json"], {
        cwd: directory,
        env: { HUE_BASE_URL: fixture.baseUrl },
      });
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
      expect(fixture.creationBodies).toHaveLength(1);
      expect(fixture.creationBodies[0]).not.toContain("repetitions");
      // The client sends keys sorted; a single trial's are those it sent before trials existed.
      expect(Object.keys(JSON.parse(fixture.creationBodies[0]!))).toEqual([
        "ci",
        "config",
        "deadlineAt",
        "evalSetVersionId",
        "idempotencyKey",
        "name",
        "policy",
      ]);
      expect(fixture.calls.starts).toHaveLength(1);
      expect(fixture.calls.starts[0]).not.toHaveProperty("repetition");
      const report = JSON.parse(result.stdout);
      expect(report).not.toHaveProperty("trials");
      expect(report.receipt).not.toHaveProperty("kind");
      expect(report.receipt.results).toEqual([
        expect.not.objectContaining({ repetition: expect.anything() }),
      ]);
    } finally {
      fixture.stop();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test.each([
    {
      name: "a deployment that predates repetitions",
      fixture: { invocationRepetitions: false } as const,
      status: 2,
      category: "configuration_error",
      message: "This Hue server does not support --trials as one run",
    },
    {
      name: "more than 5,000 executions",
      fixture: { maxExecutions: 2 },
      status: 2,
      category: "configuration_error",
      message: "Cases × trials exceeds 5,000 executions; lower trials or select fewer cases",
    },
    {
      name: "another invalid request",
      fixture: {
        createRefusal: {
          status: 400,
          body: {
            error: "Invalid request",
            issues: [{ path: ["policy"], message: "Invalid input" }],
          },
        },
      },
      status: 1,
      category: "hue_error",
      message: "Hue evaluation could not complete; recover with hue eval status",
    },
  ])("CI trials refused by $name", async ({ fixture: options, status, category, message }) => {
    const fixture = hueStandIn({ answerOnlyScenario: true, ...options });
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-trials-refused-"));
    try {
      await writeFile(join(directory, "agent.mjs"), flakyAgent([]));
      await writeFile(join(directory, "hue.eval.json"), trialsConfig(fixture, { trials: 3 }));
      const env = { HUE_BASE_URL: fixture.baseUrl };
      const refused = await hue(["--ci", "--json"], { cwd: directory, env });
      expect(refused.status).toBe(status);
      expect(JSON.parse(refused.stdout)).toMatchObject({
        invocationId: null,
        runId: null,
        verdict: null,
        category,
        errors: [{ code: category, message }],
      });
      expect(JSON.parse(fixture.creationBodies[0]!)).toMatchObject({ repetitions: 3 });
      expect(fixture.calls.starts).toEqual([]);
      // Never several invocations instead: a rerun sends the same one request.
      const again = await hue(["--ci", "--json"], { cwd: directory, env });
      expect(again.status).toBe(status);
      expect(fixture.creationBodies).toHaveLength(2);
      for (const body of fixture.creationBodies)
        expect(JSON.parse(body)).toMatchObject({ name: "Refunds", repetitions: 3 });
      // A refusal that created nothing frees the saved request; any other keeps it.
      const [first, second] = fixture.creationBodies.map(
        (body) => (JSON.parse(body) as { idempotencyKey: string }).idempotencyKey,
      );
      expect(first === second).toBe(status === 1);
    } finally {
      fixture.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("CI trials resume an interrupted run without running finished repetitions again", async () => {
    const fixture = hueStandIn({ answerOnlyScenario: true, ciGradeOutput: true });
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-trials-resume-"));
    try {
      await writeFile(
        join(directory, "agent.mjs"),
        flakyAgent(
          [],
          "if (run === 2) { writeFileSync(process.env.HUE_PROJECT_DIR + '/started', ''); await new Promise((done) => setTimeout(done, 30_000)); }",
        ),
      );
      await writeFile(
        join(directory, "hue.eval.json"),
        trialsConfig(fixture, { trials: 2, minPassRate: 0.5 }),
      );
      const env = { HUE_BASE_URL: fixture.baseUrl };
      const interrupted = await hue(["--ci", "--json"], {
        cwd: directory,
        env,
        interruptAfter: { file: join(directory, "started"), times: 1, signal: "SIGTERM" },
      });
      expect(interrupted.status).toBe(130);
      // As a single run: the run's own receipt.
      const cancelled = JSON.parse(interrupted.stdout);
      expect(cancelled).toMatchObject({
        category: "cancelled",
        receipt: { verdict: "cancelled", results: [{ repetition: 1 }] },
      });
      expect(cancelled).not.toHaveProperty("trials");
      const resumed = await hue(["--ci", "--json"], { cwd: directory, env });
      expect(resumed.status).toBe(1);
      const report = JSON.parse(resumed.stdout);
      expect(report.trials.map((trial: { verdict: string }) => trial.verdict)).toEqual([
        "pass",
        "cancelled",
      ]);
      expect(report.receipt).toMatchObject({
        verdict: "cancelled",
        cases: [{ passes: 1, scored: 1, states: ["passed", "undecided"], passed: false }],
      });
      expect(fixture.calls.starts).toHaveLength(2);
      expect(fixture.creationBodies).toEqual([
        fixture.creationBodies[0],
        fixture.creationBodies[0],
      ]);
    } finally {
      fixture.stop();
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);

  test.each([
    [{ trials: 0 }, []],
    [{ trials: 11 }, []],
    [{ minPassRate: 1.5 }, []],
    [{}, ["--trials", "2.5"]],
    [{}, ["--min-pass-rate", "-0.1"]],
    [{}, ["--min-pass-rate", ""]],
  ])("CI rejects trial settings %j %j before contacting Hue", async (config, flags) => {
    const fixture = hueStandIn();
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-trials-invalid-"));
    try {
      await writeFile(
        join(directory, "hue.eval.json"),
        JSON.stringify({
          evalSetVersionId: fixture.version.id,
          command: "printf saved",
          ...config,
        }),
      );
      const result = await hue(["--ci", "--json", ...flags], {
        cwd: directory,
        env: { HUE_BASE_URL: fixture.baseUrl },
      });
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stdout).category).toBe("configuration_error");
      expect(fixture.calls.requests).toEqual([]);
    } finally {
      fixture.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("CI invalid configuration writes setup reports", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-config-"));
    try {
      await writeFile(join(directory, "hue.eval.json"), '{"command":"echo saved","concurrency":0}');
      const result = await hue(["--ci", "--json"], { cwd: directory });
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({
        category: "configuration_error",
        receipt: null,
        verdict: null,
      });
      expect(await readFile(join(directory, ".hue/reports/summary.md"), "utf8")).toContain(
        "configuration_error",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("CI missing credentials produces all reports and no authoritative verdict", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hue-ci-setup-"));
    try {
      const result = await hue(["--ci", "--report-dir", "reports", "--json"], {
        cwd: directory,
        dropKey: true,
      });
      expect(result.status).toBe(2);
      const report = JSON.parse(await readFile(join(directory, "reports/results.json"), "utf8"));
      expect(report).toMatchObject({
        category: "authentication_error",
        verdict: null,
        receipt: null,
        exitCode: 2,
      });
      expect(await readFile(join(directory, "reports/junit.xml"), "utf8")).toContain(
        "HUE_API_KEY is required",
      );
      expect(await readFile(join(directory, "reports/summary.md"), "utf8")).toContain(
        "authentication_error",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

/** Answers one message: logs what it received, then replies to `inputs.task`. Fails the turn
 * whose index is `HUE_TEST_FAIL_TURN`, and hangs on the one named by `HUE_TEST_HANG_TURN` after
 * creating `HUE_TEST_HANG_MARKER`. With `HUE_TEST_LEAK` its replies carry the world token; with
 * `HUE_TEST_RESULT_FILE` it also writes `output/result.json`; with `HUE_TEST_LINK_INPUTS` its
 * first turn replaces the inputs file with a link to that path. */
const turnSource = `import { appendFileSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
let data = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) data += chunk;
const { inputs } = JSON.parse(data);
const started = Date.now();
await new Promise((done) => setTimeout(done, 50));
const index = process.env.HUE_TURN_INDEX ?? null;
const record = {
  inputs,
  started,
  session: process.env.HUE_SESSION_ID ?? null,
  index,
  count: process.env.HUE_TURN_COUNT ?? null,
  world: process.env.HUE_WORLD_ID ?? null,
  execution: process.env.HUE_EXECUTION_ID ?? null,
  traceparent: process.env.TRACEPARENT ?? null,
  caseInputs: process.env.HUE_CASE_INPUTS
    ? JSON.parse(readFileSync(process.env.HUE_CASE_INPUTS, "utf8"))
    : null,
};
const log = (extra) =>
  appendFileSync(process.env.HUE_TEST_TURN_LOG, JSON.stringify({ ...record, ...extra, ended: Date.now() }) + "\\n");
if (process.env.HUE_TEST_RESULT_FILE)
  writeFileSync(join(process.env.HUE_CASE_OUTPUT_DIR, "result.json"), JSON.stringify({ turn: index }));
if (process.env.HUE_TEST_LINK_INPUTS && index === "0") {
  unlinkSync(process.env.HUE_CASE_INPUTS);
  symlinkSync(process.env.HUE_TEST_LINK_INPUTS, process.env.HUE_CASE_INPUTS);
}
if (index !== null && index === process.env.HUE_TEST_HANG_TURN) {
  log({ hung: true });
  if (process.env.HUE_TEST_HANG_MARKER) writeFileSync(process.env.HUE_TEST_HANG_MARKER, "hung");
  setInterval(() => {}, 1000);
} else if (index !== null && index === process.env.HUE_TEST_FAIL_TURN) {
  log({ failed: true });
  process.exit(3);
} else {
  log({});
  process.stdout.write(
    typeof inputs.task === "string"
      ? "Reply to: " + inputs.task + (process.env.HUE_TEST_LEAK ? " with " + process.env.HUE_WORLD_TOKEN : "")
      : JSON.stringify({ whole: Object.keys(inputs).sort() }),
  );
}
`;

/** A recorded exchange, then two scripted user messages and a context field. */
const conversationInputs = {
  turns: [
    { role: "user", text: "Revise my draft to the supplier so it asks for net 30 terms" },
    { role: "assistant", text: "Done. The draft now asks for net 30 terms." },
    { role: "user", text: "Send the drafted reply to the supplier now" },
    { role: "user", text: "Send the revised one to the accountant too" },
  ],
  context: { actor: { name: "Sam Example", timezone: "America/New_York" } },
};
const recordedTurn = {
  input: "Revise my draft to the supplier so it asks for net 30 terms",
  reply: "Done. The draft now asks for net 30 terms.",
};
const firstMessage = "Send the drafted reply to the supplier now";
const secondMessage = "Send the revised one to the accountant too";

interface TurnRecord {
  inputs: Record<string, unknown>;
  started: number;
  ended: number;
  session: string | null;
  index: string | null;
  count: string | null;
  world: string | null;
  execution: string | null;
  traceparent: string | null;
  caseInputs: unknown;
  failed?: boolean;
  hung?: boolean;
}

async function turnWorkspace() {
  const cwd = await workspace();
  await writeFile(join(cwd, "agent-turns.mjs"), turnSource);
  const log = join(cwd, "turns.jsonl");
  return { cwd, log, env: { HUE_TEST_TURN_LOG: log } };
}

async function turnRecords(log: string): Promise<TurnRecord[]> {
  if (!existsSync(log)) return [];
  return (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as TurnRecord);
}

/** Two calls, one after the other, in one session: the documented single-turn inputs, the
 * second with the first's actual reply in its history, and each call's inputs file matching. */
function expectDrivenTurns(records: TurnRecord[]) {
  expect(records).toHaveLength(2);
  const [first, second] = records as [TurnRecord, TurnRecord];
  expect(first.inputs).toEqual({
    context: conversationInputs.context,
    task: firstMessage,
    conversation: { turns: [recordedTurn] },
  });
  expect(second.inputs).toEqual({
    context: conversationInputs.context,
    task: secondMessage,
    conversation: {
      turns: [recordedTurn, { input: firstMessage, reply: `Reply to: ${firstMessage}` }],
    },
  });
  expect(second.started).toBeGreaterThanOrEqual(first.ended);
  expect(first.session).toMatch(/^[0-9a-f-]{36}$/);
  expect(second.session).toBe(first.session);
  expect([first.index, second.index]).toEqual(["0", "1"]);
  expect([first.count, second.count]).toEqual(["2", "2"]);
  expect(second.execution).toBe(first.execution);
  expect(second.world).toBe(first.world);
  expect(second.traceparent).toBe(first.traceparent);
  expect(first.caseInputs).toEqual(first.inputs);
  expect(second.caseInputs).toEqual(second.inputs);
}

const bothReplies = {
  replies: [`Reply to: ${firstMessage}`, `Reply to: ${secondMessage}`],
};

describe("hue eval conversation turns", () => {
  test(
    "a simulation case's scripted messages are sent one at a time in one world, and the answer holds every reply",
    async () => {
      const f = hueStandIn({ gateway: true, inputs: conversationInputs });
      const { cwd, log, env } = await turnWorkspace();
      try {
        const result = await hue(
          [
            "--case",
            f.scenario.id,
            "--command",
            `${process.execPath} agent-turns.mjs`,
            "--origin",
            f.baseUrl,
            "--wait",
            "0",
            "--json",
            "--checkpoint-dir",
            join(cwd, "checkpoints"),
          ],
          { cwd, env },
        );
        expect(result.status).toBe(0);
        const records = await turnRecords(log);
        expectDrivenTurns(records);
        expect(f.calls.worldCreates).toHaveLength(1);
        expect(records[0]!.world).toBe([...f.worlds.keys()][0]!);
        expect(f.calls.completions).toEqual([
          { executionId: expect.any(String), state: "succeeded", output: bothReplies },
        ]);
        expect([...f.worlds.values()][0]?.status).toBe("completed");
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "a turn that fails or times out ends the case as an error that keeps the earlier replies",
    async () => {
      const firstReply = `Reply to: ${firstMessage}`;
      const failures: {
        env: Record<string, string>;
        args: string[];
        worldLifetimeMs?: number;
        sent: string[];
        completion: Record<string, unknown>;
      }[] = [
        {
          // A command that exits non-zero.
          env: { HUE_TEST_FAIL_TURN: "1" },
          args: ["--timeout", "30"],
          sent: ["0", "1"],
          completion: {
            output: { replies: [firstReply] },
            error: {
              type: "TargetError",
              message: "Turn 2 of 2: The agent command exited with code 3",
            },
          },
        },
        {
          // The per-call timeout.
          env: { HUE_TEST_HANG_TURN: "1" },
          args: ["--timeout", "2"],
          sent: ["0", "1"],
          completion: {
            output: { replies: [firstReply] },
            error: {
              type: "TargetError",
              message: "Turn 2 of 2: The agent command timed out after 2 seconds",
            },
          },
        },
        {
          // A world about to expire cuts the turn before the world's deadline would.
          env: { HUE_TEST_HANG_TURN: "1" },
          args: ["--timeout", "60"],
          worldLifetimeMs: 12_000,
          sent: ["0", "1"],
          completion: {
            output: { replies: [firstReply] },
            error: {
              type: "TargetError",
              message: expect.stringMatching(
                /^Turn 2 of 2: The agent command timed out after [1-5] seconds$/,
              ),
            },
          },
        },
        {
          // Nothing answered: no answer, as for a one-call case.
          env: { HUE_TEST_FAIL_TURN: "0" },
          args: [],
          sent: ["0"],
          completion: {
            error: {
              type: "TargetError",
              message: "Turn 1 of 2: The agent command exited with code 3",
            },
          },
        },
        {
          // The earlier replies are cleared of the world token like any answer.
          env: { HUE_TEST_FAIL_TURN: "1", HUE_TEST_LEAK: "1" },
          args: [],
          sent: ["0", "1"],
          completion: {
            output: { replies: [`${firstReply} with [redacted]`] },
            error: {
              type: "TargetError",
              message: "Turn 2 of 2: The agent command exited with code 3",
            },
          },
        },
        {
          // --no-output stores neither the replies nor the message.
          env: { HUE_TEST_FAIL_TURN: "1" },
          args: ["--no-output"],
          sent: ["0", "1"],
          completion: { error: { type: "TargetError" } },
        },
      ];
      for (const failure of failures) {
        const f = hueStandIn({
          gateway: true,
          inputs: conversationInputs,
          ...(failure.worldLifetimeMs ? { worldLifetimeMs: failure.worldLifetimeMs } : {}),
        });
        const { cwd, log, env } = await turnWorkspace();
        try {
          const result = await hue(
            [
              "--case",
              f.scenario.id,
              "--command",
              `${process.execPath} agent-turns.mjs`,
              "--origin",
              f.baseUrl,
              ...failure.args,
              "--wait",
              "0",
              "--json",
              "--checkpoint-dir",
              join(cwd, "checkpoints"),
            ],
            { cwd, env: { ...env, ...failure.env } },
          );
          expect(result.status).toBe(1);
          expect(result.stdout).not.toContain(worldToken);
          const records = await turnRecords(log);
          expect(records.map((record) => record.index)).toEqual(failure.sent);
          expect(f.calls.completions).toEqual([
            { executionId: expect.any(String), state: "error", ...failure.completion },
          ]);
          expect([...f.worlds.values()][0]?.status).toBe("abandoned");
        } finally {
          f.stop();
          await rm(cwd, { recursive: true, force: true });
        }
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "with --on-interrupt resume an interrupt during a turn leaves the case open, and rerunning the command finishes it",
    async () => {
      const f = hueStandIn({ gateway: true, inputs: conversationInputs });
      const { cwd, log, env } = await turnWorkspace();
      const marker = join(cwd, "hung");
      const args = [
        "--case",
        f.scenario.id,
        "--command",
        `${process.execPath} agent-turns.mjs`,
        "--origin",
        f.baseUrl,
        "--wait",
        "0",
        "--json",
        "--checkpoint-dir",
        join(cwd, "checkpoints"),
        "--on-interrupt",
        "resume",
      ];
      try {
        const interrupted = await hue(args, {
          cwd,
          env: { ...env, HUE_TEST_HANG_TURN: "1", HUE_TEST_HANG_MARKER: marker },
          interruptAfter: { file: marker, times: 1 },
        });
        expect(interrupted.status).toBe(130);
        expect(f.calls.completions).toEqual([]);
        const resumed = await hue(args, { cwd, env });
        expect(resumed.status).toBe(0);
        // The case runs again from its first message, in a new attempt and session.
        const records = await turnRecords(log);
        expect(records.map((record) => record.index)).toEqual(["0", "1", "0", "1"]);
        expectDrivenTurns(records.slice(2));
        expect(records[2]!.session).not.toBe(records[0]!.session);
        expect(f.calls.completions).toEqual([
          { executionId: expect.any(String), state: "succeeded", output: bothReplies },
        ]);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "--turns runner, a single scripted message and a plain task each run as one call with the case's inputs",
    async () => {
      const singleMessage = {
        turns: conversationInputs.turns.slice(0, 3),
        context: conversationInputs.context,
      };
      for (const run of [
        { inputs: conversationInputs as Record<string, JsonValue>, args: ["--turns", "runner"] },
        { inputs: singleMessage as Record<string, JsonValue>, args: [] },
        { inputs: { task: "refund charge ch_2" } as Record<string, JsonValue>, args: [] },
      ]) {
        const f = hueStandIn({ gateway: true, inputs: run.inputs });
        const { cwd, log, env } = await turnWorkspace();
        try {
          const result = await hue(
            [
              "--case",
              f.scenario.id,
              "--command",
              `${process.execPath} agent-turns.mjs`,
              ...run.args,
              "--origin",
              f.baseUrl,
              "--wait",
              "0",
              "--json",
              "--checkpoint-dir",
              join(cwd, "checkpoints"),
            ],
            { cwd, env },
          );
          expect(result.status).toBe(0);
          const records = await turnRecords(log);
          expect(records).toHaveLength(1);
          expect(records[0]).toMatchObject({
            inputs: run.inputs,
            caseInputs: run.inputs,
            session: null,
            index: null,
            count: null,
          });
          const output =
            typeof run.inputs.task === "string"
              ? `Reply to: ${run.inputs.task}`
              : { whole: Object.keys(run.inputs).sort() };
          expect(f.calls.completions).toEqual([
            { executionId: expect.any(String), state: "succeeded", output },
          ]);
        } finally {
          f.stop();
          await rm(cwd, { recursive: true, force: true });
        }
      }
    },
    SPAWN_TIMEOUT,
  );

  test("--turns is refused when it names no mode or the agent is an adapter file", async () => {
    const cwd = await workspace();
    try {
      for (const [args, message] of [
        [
          ["--case", "Refund flow", "--command", "node agent.mjs", "--turns", "each"],
          "--turns must be hue or runner",
        ],
        [
          ["./hue-agent.ts", "--case", "Refund flow", "--turns", "runner"],
          "--turns applies to --command",
        ],
      ] as const) {
        const result = await hue([...args, "--origin", "http://127.0.0.1:9"], { cwd });
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(message);
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test(
    "an answer-only case drives its turns too, with the case's trace context on every call",
    async () => {
      const f = hueStandIn({ answerOnlyScenario: true, inputs: conversationInputs });
      const { cwd, log, env } = await turnWorkspace();
      // The first turn swaps the inputs file for a link here; the next turn's inputs must not
      // be written through it.
      const outside = join(cwd, "outside.txt");
      await writeFile(outside, "untouched");
      try {
        const result = await hue(
          [
            "--case",
            f.scenario.id,
            "--command",
            `${process.execPath} ${join(cwd, "agent-turns.mjs")}`,
            "--origin",
            f.baseUrl,
            "--wait",
            "0",
            "--json",
            "--checkpoint-dir",
            join(cwd, "checkpoints"),
          ],
          // Each turn also writes output/result.json, which never replaces the replies.
          { cwd, env: { ...env, HUE_TEST_RESULT_FILE: "1", HUE_TEST_LINK_INPUTS: outside } },
        );
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout).mode).toBe("direct");
        const records = await turnRecords(log);
        expectDrivenTurns(records);
        expect(await readFile(outside, "utf8")).toBe("untouched");
        expect(records[0]!.world).toBeNull();
        expect(records[0]!.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
        expect(f.calls.completions).toEqual([
          { executionId: expect.any(String), state: "succeeded", output: bothReplies },
        ]);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "a worker drives a conversation case's turns",
    async () => {
      const f = hueStandIn({ gateway: true, inputs: conversationInputs });
      f.enqueueRun();
      const { cwd, log, env } = await turnWorkspace();
      try {
        const result = await hue(
          [
            "--worker",
            "--command",
            `${process.execPath} agent-turns.mjs`,
            "--origin",
            f.baseUrl,
            "--max-runs",
            "1",
            "--wait",
            "0",
            "--checkpoint-dir",
            join(cwd, "worker-state"),
          ],
          { cwd, env },
        );
        expect(result.status).toBe(0);
        expectDrivenTurns(await turnRecords(log));
        expect(f.calls.completions).toEqual([
          { executionId: expect.any(String), state: "succeeded", output: bothReplies },
        ]);
      } finally {
        f.stop();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT,
  );

  test(
    "CI drives a conversation case's turns in a world that outlives them, and turns: runner keeps one call",
    async () => {
      for (const turns of [undefined, "runner"] as const) {
        const f = hueStandIn({ gateway: true, inputs: conversationInputs });
        const { cwd, log, env } = await turnWorkspace();
        try {
          await writeFile(
            join(cwd, "hue.eval.json"),
            JSON.stringify({
              evalSetVersionId: f.version.id,
              command: 'node "$HUE_PROJECT_DIR/agent-turns.mjs"',
              scoringTimeoutSeconds: 2,
              // Short enough that a world sized at two calls of it alone ends before either.
              timeoutSeconds: 2,
              deadlineSeconds: 3000,
              ...(turns ? { turns } : {}),
            }),
          );
          const result = await hue(
            ["--ci", "--config", "hue.eval.json", "--report-dir", "reports", "--json"],
            { cwd, env: { ...env, HUE_BASE_URL: f.baseUrl } },
          );
          expect(result.status).toBe(0);
          const records = await turnRecords(log);
          if (turns === "runner") {
            expect(records).toHaveLength(1);
            expect(records[0]!.inputs).toEqual(conversationInputs);
            expect(f.calls.worldCreates[0]).toMatchObject({ ttlSeconds: 2 });
            expect(f.calls.completions[0]?.output).toEqual({ whole: ["context", "turns"] });
          } else {
            expectDrivenTurns(records);
            // Two calls, each with its timeout and the 8 s it may take to stop.
            expect(f.calls.worldCreates[0]).toMatchObject({ ttlSeconds: 20 });
            expect(f.calls.completions[0]?.output).toEqual(bothReplies);
          }
        } finally {
          f.stop();
          await rm(cwd, { recursive: true, force: true });
        }
      }
    },
    SPAWN_TIMEOUT,
  );
});
