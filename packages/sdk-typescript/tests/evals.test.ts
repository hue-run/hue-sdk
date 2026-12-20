import { ROOT_CONTEXT } from "@opentelemetry/api";
import { describe, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { gunzipSync } from "node:zlib";
import protobuf from "protobufjs/light.js";
import schema from "./fixtures/otlp-schema.json" with { type: "json" };
import { createHue, HueExportError } from "../src/index.js";
import { digest as checkpointDigest } from "../src/evals/json.js";
import {
  CheckpointIdentityError,
  CheckpointStore,
  checkpointPath,
} from "../src/evals/checkpoint.js";
import {
  ArtifactSizeError,
  builtins,
  createEvaluationClient,
  defineLocalScorer,
  HueApiError,
  OutcomeSerializationError,
  rescore,
  runExperiment,
  scoreLocally,
  sourceDigest,
  TargetOutcomeUncertainError,
  TraceExportUnacknowledgedError,
  UncertainExecutionError,
  type Completion,
  type EvaluationRun,
  type Execution,
  type Experiment,
  type ExperimentCase,
  type JsonValue,
  type Result,
  type ResultSummary,
  type ScorerVersion,
  type Subject,
} from "../src/evals.js";

const key = "synthetic-evaluation-key";
const digest = "b".repeat(64);
const otlp = protobuf.Root.fromJSON(schema);
const version = (definition: ScorerVersion["definition"]): ScorerVersion => ({
  id: randomUUID(),
  contentDigest: digest,
  definition,
});
const context = (output: unknown, expected?: unknown) => ({
  inputs: {},
  metadata: {},
  hasOutput: output !== undefined,
  ...(output !== undefined ? { output: output as null } : {}),
  hasExpected: expected !== undefined,
  ...(expected !== undefined ? { expected: expected as null } : {}),
  executionState: "succeeded" as const,
});
const directory = () => mkdtemp(join(tmpdir(), "hue-eval-checkpoint-"));

/** Synthetic API contract service. Actual receiver/database acceptance is a separate integration check. */
function fixture() {
  const projectId = randomUUID();
  const datasetId = randomUUID();
  const datasetVersionId = randomUUID();
  const cases: ExperimentCase[] = [
    {
      id: randomUUID(),
      datasetVersionId,
      externalKey: "text",
      inputs: "secret-input",
      expected: "answer",
      hasExpected: true,
      metadata: {},
    },
    {
      id: randomUUID(),
      datasetVersionId,
      externalKey: "null",
      inputs: null,
      expected: null,
      hasExpected: true,
      metadata: {},
    },
  ];
  const versions = [version(builtins.exactMatch()), version(builtins.includes(false))];
  const experiments = new Map<string, Experiment>();
  const executions = new Map<string, Execution & { caseId: string; experimentId: string }>();
  const subjects = new Map<string, Subject>();
  const runs = new Map<string, EvaluationRun>();
  const runItems = new Map<
    string,
    { id: string; subjectId: string; hasOutput: boolean; traceSnapshotId: string | null }[]
  >();
  const results: Result[] = [];
  const resultReceipts = new Map<string, ResultSummary[]>();
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  const receipts = new Map<string, { body: string; response: unknown }>();
  const traceIds = new Set<string>();
  /** Span ids Hue holds, by trace, as the receipt reports them. */
  const spanIds = new Map<string, Set<string>>();
  /** Case ids whose configured export attempts (carrying the case's root span) are refused, as a
   * collector refuses a batch: every span in it, this case's and any other's, does not land. */
  const rejectedCases = new Map<string, { status: number; remaining: number }>();
  let refusedBatches = 0;
  /** Signals whose next batch Hue accepts partially, rejecting one record without naming it. */
  const partialRejections = new Set<"traces" | "logs">();
  /** Cases whose spans Hue counts as rejected in every batch and never holds. */
  const partiallyRejectedCases = new Set<string>();
  const wire: string[] = [];
  let completeFailures = 0;
  /** Cases whose execution Hue ends as client_abandoned before the runner completes it. */
  const abandonedCases = new Set<string>();
  /** Cases whose trace Hue holds but cannot freeze: past the snapshot limits. */
  const oversizedTraces = new Set<string>();
  let telemetryFailures = 0;
  let resultFailures = 0;
  let startFailures = 0;
  let caseReadFailures = 0;
  let truncatedItemPages = 0;
  const create = (config: unknown = { suffix: "" }) => {
    const id = randomUUID();
    const runId = randomUUID();
    const run: EvaluationRun = {
      id: runId,
      name: "default",
      scorerVersions: versions,
      itemCount: cases.length,
      scores: { scored: 0, error: 0, skipped: 0, pending: cases.length * versions.length },
    };
    const experiment: Experiment = {
      id,
      name: "contract",
      datasetVersionId,
      config: config as null,
      configDigest: digest,
      evaluation: run,
      caseCount: cases.length,
      finishedAt: null,
      execution: {
        unstarted: cases.length,
        started: 0,
        uncertain: 0,
        succeeded: 0,
        error: 0,
        cancelled: 0,
      },
    };
    experiments.set(id, experiment);
    runs.set(runId, run);
    runItems.set(runId, []);
    return experiment;
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      expect(request.headers.get("authorization")).toBe(`Bearer ${key}`);
      const url = new URL(request.url);
      const path = url.pathname.replace("/api/v1", "");
      if (path === "/projects/current")
        return Response.json({
          id: projectId,
          name: "Synthetic",
          slug: "synthetic",
          organizationId: randomUUID(),
        });
      if (path.startsWith("/otlp/")) {
        if (telemetryFailures-- > 0) {
          await request.arrayBuffer();
          return new Response(null, { status: 401 });
        }
        let bytes = Buffer.from(await request.arrayBuffer());
        if (request.headers.get("content-encoding") === "gzip") bytes = gunzipSync(bytes);
        const isTrace = path.endsWith("traces");
        const type = otlp.lookupType(
          `opentelemetry.proto.collector.${isTrace ? "trace" : "logs"}.v1.Export${isTrace ? "Trace" : "Logs"}ServiceRequest`,
        );
        const value = type.toObject(type.decode(bytes), { bytes: String, longs: String });
        if (partialRejections.delete(isTrace ? "traces" : "logs")) {
          // Accepted but for one record; OTLP names no record, only a count.
          const partial = isTrace ? { rejectedSpans: 1 } : { rejectedLogRecords: 1 };
          const responseType = otlp.lookupType(
            `opentelemetry.proto.collector.${isTrace ? "trace" : "logs"}.v1.Export${isTrace ? "Trace" : "Logs"}ServiceResponse`,
          );
          const encoded = responseType
            .encode(responseType.create({ partialSuccess: partial }))
            .finish();
          if (isTrace)
            for (const resource of value.resourceSpans)
              for (const scope of resource.scopeSpans)
                for (const span of scope.spans) {
                  const traceId = Buffer.from(span.traceId, "base64").toString("hex");
                  traceIds.add(traceId);
                  if (!spanIds.has(traceId)) spanIds.set(traceId, new Set());
                  spanIds.get(traceId)!.add(Buffer.from(span.spanId, "base64").toString("hex"));
                }
          return new Response(new Uint8Array(encoded), {
            headers: { "Content-Type": "application/x-protobuf" },
          });
        }
        if (isTrace) {
          const spans = (value.resourceSpans as { scopeSpans: { spans: unknown[] }[] }[]).flatMap(
            (resource) => resource.scopeSpans.flatMap((scope) => scope.spans),
          ) as { attributes?: { key: string; value: { stringValue?: string } }[] }[];
          const caseOf = (span: (typeof spans)[number]) =>
            span.attributes?.find((attribute) => attribute.key === "hue.dataset.case.id")?.value
              .stringValue;
          const rejected = spans
            .map(caseOf)
            .find((id) => id !== undefined && rejectedCases.has(id));
          if (rejected) {
            const refusal = rejectedCases.get(rejected)!;
            if (--refusal.remaining === 0) rejectedCases.delete(rejected);
            refusedBatches++;
            return new Response(null, { status: refusal.status, headers: { "Retry-After": "0" } });
          }
        }
        wire.push(JSON.stringify(value));
        // A batch accepted but for one case's spans: Hue counts them, names none, and holds
        // every other trace's spans, so only the receipts tell the cases apart.
        const dropped = new Set<string>();
        let rejectedSpans = 0;
        if (isTrace) {
          for (const resource of value.resourceSpans)
            for (const scope of resource.scopeSpans)
              for (const span of scope.spans) {
                const caseId = (
                  span.attributes as { key: string; value: { stringValue?: string } }[] | undefined
                )?.find((attribute) => attribute.key === "hue.dataset.case.id")?.value.stringValue;
                if (caseId !== undefined && partiallyRejectedCases.has(caseId))
                  dropped.add(Buffer.from(span.traceId, "base64").toString("hex"));
              }
          for (const resource of value.resourceSpans)
            for (const scope of resource.scopeSpans)
              for (const span of scope.spans) {
                const traceId = Buffer.from(span.traceId, "base64").toString("hex");
                if (dropped.has(traceId)) {
                  rejectedSpans += 1;
                  continue;
                }
                traceIds.add(traceId);
                if (!spanIds.has(traceId)) spanIds.set(traceId, new Set());
                spanIds.get(traceId)!.add(Buffer.from(span.spanId, "base64").toString("hex"));
              }
        }
        if (rejectedSpans > 0) {
          const responseType = otlp.lookupType(
            "opentelemetry.proto.collector.trace.v1.ExportTraceServiceResponse",
          );
          const encoded = responseType
            .encode(responseType.create({ partialSuccess: { rejectedSpans } }))
            .finish();
          return new Response(new Uint8Array(encoded), {
            headers: { "Content-Type": "application/x-protobuf" },
          });
        }
        return new Response(new Uint8Array(), {
          headers: { "Content-Type": "application/x-protobuf" },
        });
      }
      const receiptMatch = /^\/traces\/([0-9a-f]{32})\/receipt$/.exec(path);
      if (receiptMatch && request.method === "GET") {
        const held = spanIds.get(receiptMatch[1]!);
        if (!held) return Response.json({ code: "TRACE_NOT_FOUND" }, { status: 404 });
        const expected = url.searchParams.getAll("expectedSpanId");
        return Response.json({
          traceId: receiptMatch[1],
          spanCount: held.size,
          revision: 1,
          fields: { input: false, output: false, model: false, usage: false, session: false },
          matchedSpanIds: expected.filter((id) => held.has(id)),
          missingSpanIds: expected.filter((id) => !held.has(id)),
          traceUrl: `${url.origin}/traces/${receiptMatch[1]}`,
        });
      }
      const body =
        request.method === "GET" ? {} : ((await request.json()) as Record<string, unknown>);
      requests.push({ path, body });
      const receiptKey =
        typeof body.idempotencyKey === "string" ? `${path}:${body.idempotencyKey}` : undefined;
      const prior = receiptKey ? receipts.get(receiptKey) : undefined;
      if (prior)
        return JSON.stringify(body) === prior.body
          ? Response.json(prior.response)
          : new Response(null, { status: 409 });
      const send = (response: unknown) => {
        if (receiptKey) receipts.set(receiptKey, { body: JSON.stringify(body), response });
        return Response.json(response);
      };
      if (path === "/datasets" && request.method === "POST")
        return send({ id: datasetId, ...body, versions: [{ id: datasetVersionId, revision: 1 }] });
      if (path === "/scorers" && request.method === "POST")
        return send({ id: randomUUID(), ...body });
      if (/^\/scorers\/[^/]+\/versions$/.test(path))
        return send(version(body.definition as ScorerVersion["definition"]));
      if (path === `/dataset-versions/${datasetVersionId}`)
        return send({
          id: datasetVersionId,
          datasetId,
          version: 1,
          revision: 3,
          frozenAt: new Date().toISOString(),
          contentDigest: digest,
        });
      if (path === `/dataset-versions/${datasetVersionId}/cases`)
        return send({
          item: { id: randomUUID(), ...body },
          version: { id: datasetVersionId, revision: Number(body.expectedRevision) + 1 },
        });
      if (path === `/dataset-versions/${datasetVersionId}/freeze`)
        return send({
          id: datasetVersionId,
          revision: body.expectedRevision,
          frozenAt: new Date().toISOString(),
          contentDigest: digest,
        });
      if (path === "/experiments") {
        const exp = create(body.config);
        return send({ id: exp.id, evaluationRunId: exp.evaluation.id });
      }
      const experimentMatch =
        /^\/experiments\/([^/]+)(?:\/items(?:\/([^/]+)(?:\/(start))?)?|\/(finish))?$/.exec(path);
      if (experimentMatch) {
        const exp = experiments.get(experimentMatch[1])!;
        if (!exp) return new Response(null, { status: 404 });
        if (experimentMatch[4]) {
          if (exp.finishedAt)
            return Response.json({ error: "Experiment is already finished" }, { status: 409 });
          exp.finishedAt = new Date().toISOString();
          return send({ id: exp.id, finishedAt: exp.finishedAt });
        }
        if (experimentMatch[3]) {
          if (startFailures-- > 0) return new Response(null, { status: 503 });
          const execution = {
            id: randomUUID(),
            state: "started" as const,
            attempt: 1,
            traceExternalId: String(body.traceExternalId),
            caseId: experimentMatch[2],
            experimentId: exp.id,
          };
          executions.set(execution.id, execution);
          return send(execution);
        }
        if (experimentMatch[2]) {
          if (caseReadFailures-- > 0) return new Response(null, { status: 503 });
          return send(cases.find((item) => item.id === experimentMatch[2]));
        }
        if (path.endsWith("/items")) {
          const index = url.searchParams.has("after")
            ? cases.findIndex((item) => item.id === url.searchParams.get("after")) + 1
            : 0;
          const item = cases[index];
          return send({
            items: item
              ? [
                  {
                    id: item.id,
                    externalKey: item.externalKey,
                    hasExpected: item.hasExpected,
                    execution:
                      [...executions.values()].find(
                        (execution) =>
                          execution.experimentId === exp.id && execution.caseId === item.id,
                      ) ?? null,
                  },
                ]
              : [],
            nextCursor: index < cases.length - 1 ? item.id : null,
          });
        }
        return send(exp);
      }
      const executionMatch = /^\/experiment-executions\/([^/]+)(\/complete)?$/.exec(path);
      if (executionMatch) {
        const execution = executions.get(executionMatch[1])!;
        if (!executionMatch[2]) return send(execution);
        if (completeFailures-- > 0) return new Response(null, { status: 503 });
        if (abandonedCases.has(execution.caseId)) {
          // As Hue's sweep leaves an execution its runner did not complete in time.
          Object.assign(execution, {
            state: "error",
            error: { type: "client_abandoned", message: "The runner did not complete it" },
          });
          return Response.json(
            { error: "Execution was settled as client_abandoned" },
            { status: 409 },
          );
        }
        if (body.traceEvidence === "required" && oversizedTraces.has(execution.caseId))
          return Response.json(
            {
              error: "Trace evidence exceeds the snapshot's limits",
              diagnostic: "evidence_too_large",
            },
            { status: 413, headers: { "x-hue-diagnostic": "evidence_too_large" } },
          );
        if (
          body.traceEvidence !== "omit" &&
          body.traceEvidence !== "pending" &&
          !traceIds.has(execution.traceExternalId!)
        )
          return new Response(null, { status: 409 });
        const item = cases.find((item) => item.id === execution.caseId)!;
        const subjectId = randomUUID();
        const evaluationItemId = randomUUID();
        const exp = experiments.get(execution.experimentId)!;
        const hasOutput = Object.hasOwn(body, "output");
        const snapshot =
          body.traceEvidence === "omit" || body.traceEvidence === "pending" ? null : randomUUID();
        const subject = {
          ...item,
          id: subjectId,
          executionId: execution.id,
          caseId: item.id,
          caseExternalKey: item.externalKey,
          hasOutput,
          ...(hasOutput ? { output: body.output } : {}),
          outputEvidence: hasOutput ? "available" : "unavailable",
          executionState: body.state,
          contentDigest: digest,
          traceSnapshotId: snapshot,
          experimentId: exp.id,
          attempt: 1,
          traceEvidence: snapshot
            ? "captured"
            : body.traceEvidence === "pending"
              ? "pending"
              : "omitted",
          traceExternalId: execution.traceExternalId,
          omissionReason: body.omissionReason ?? null,
        } as Subject;
        subjects.set(subjectId, subject);
        execution.state = body.state as Execution["state"];
        execution.subjectId = subjectId;
        runItems
          .get(exp.evaluation.id)!
          .push({ id: evaluationItemId, subjectId, hasOutput, traceSnapshotId: snapshot });
        return send({
          executionId: execution.id,
          subjectId,
          evaluationItemId,
          traceSnapshotId: snapshot,
        } satisfies Completion);
      }
      if (path === "/evaluation-runs") {
        const id = randomUUID();
        const run: EvaluationRun = {
          id,
          name: String(body.name),
          scorerVersions: versions.filter((version) =>
            (body.scorerVersionIds as string[]).includes(version.id),
          ),
          itemCount: (body.subjectIds as string[]).length,
          scores: { scored: 0, skipped: 0, error: 0, pending: 0 },
        };
        runs.set(id, run);
        runItems.set(
          id,
          (body.subjectIds as string[]).map((subjectId) => ({
            id: randomUUID(),
            subjectId,
            hasOutput: subjects.get(subjectId)!.hasOutput,
            traceSnapshotId: subjects.get(subjectId)!.traceSnapshotId,
          })),
        );
        return send({ id });
      }
      const runMatch = /^\/evaluation-runs\/([^/]+)(?:\/(items|results))?$/.exec(path);
      if (runMatch) {
        if (!runMatch[2]) return send(runs.get(runMatch[1]));
        if (runMatch[2] === "items") {
          const items = runItems.get(runMatch[1])!;
          return send({
            items: truncatedItemPages-- > 0 ? items.slice(0, 1) : items,
            nextCursor: null,
          });
        }
        const scoringId = runMatch[1]!;
        const stored = resultReceipts.get(scoringId) ?? [];
        if (request.method === "GET") return send({ items: stored, nextCursor: null });
        if (resultFailures-- > 0) return new Response(null, { status: 503 });
        const submitted = body.results as Result[];
        results.push(...submitted);
        const newReceipts = submitted.map((result) => ({
          id: randomUUID(),
          itemId: result.evaluationItemId,
          scorerVersionId: result.scorerVersionId,
          state: result.state,
        }));
        resultReceipts.set(scoringId, [...stored, ...newReceipts]);
        return send({ ids: newReceipts.map(({ id }) => id) });
      }
      if (path.startsWith("/evaluation-subjects/")) return send(subjects.get(path.split("/")[2]));
      return new Response(null, { status: 404 });
    },
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  // Single-attempt, so the one-shot failures below reach the runner and exercise its resume
  // path; the client's own retries are covered by their own tests.
  const client = createEvaluationClient({ apiKey: key, baseUrl, maxAttempts: 1 });
  return {
    server,
    client,
    baseUrl,
    create,
    cases,
    versions,
    subjects,
    results,
    requests,
    wire,
    executions,
    failComplete: () => (completeFailures = 1),
    /** Ends this case's execution as client_abandoned when its runner completes it (409). */
    abandon: (caseId: string) => abandonedCases.add(caseId),
    /** Refuses every required completion of this case as past the snapshot limits (413). */
    oversizeTrace: (caseId: string) => oversizedTraces.add(caseId),
    failTelemetry: () => (telemetryFailures = 1),
    /** Refuses the configured number of batch attempts carrying this case's root span. */
    rejectCase: (caseId: string, status = 401, attempts = 1) =>
      rejectedCases.set(caseId, { status, remaining: attempts }),
    refusedBatches: () => refusedBatches,
    /** Forgets one held span of the trace, as if a child span's batch had never landed. */
    forgetSpan: (traceId: string, spanId: string) => spanIds.get(traceId)?.delete(spanId),
    spansHeld: (traceId: string) => spanIds.get(traceId)?.size ?? 0,
    spanIdsOf: (traceId: string) => spanIds.get(traceId),
    /** Hue accepts the next batch of the signal but for one record it does not name. */
    rejectOnePartially: (signal: "traces" | "logs") => partialRejections.add(signal),
    /** Hue accepts every batch but for this case's spans, which it counts and never holds. */
    rejectCasePartially: (caseId: string) => partiallyRejectedCases.add(caseId),
    failResult: () => (resultFailures = 1),
    failStart: () => (startFailures = 1),
    /** Refuses the next frozen-case read once, as a transient failure during recovery. */
    failCaseRead: () => (caseReadFailures = 1),
    truncateItemPage: () => (truncatedItemPages = 1),
  };
}

describe("local evaluation scorers", () => {
  test("typed JSON exact match, missing versus null, includes and schema 2020-12", async () => {
    const exact = version(builtins.exactMatch());
    expect(
      await scoreLocally(exact, context({ a: 1, b: [false] }, { b: [false], a: 1 })),
    ).toMatchObject({ state: "scored", metrics: [{ value: true }] });
    expect(await scoreLocally(exact, context(false, 0))).toMatchObject({
      state: "scored",
      metrics: [{ value: false, passed: false }],
    });
    expect(await scoreLocally(exact, context(null, null))).toMatchObject({
      state: "scored",
      metrics: [{ value: true }],
    });
    expect(await scoreLocally(exact, context(undefined, null))).toMatchObject({
      state: "skipped",
      explanation: "Output evidence is unavailable",
    });
    expect(await scoreLocally(exact, context("answer"))).toMatchObject({
      state: "skipped",
      explanation: "Reference evidence is unavailable",
    });
    expect(
      await scoreLocally(version(builtins.includes(false)), context("HELLO WORLD", "world")),
    ).toMatchObject({ state: "scored", metrics: [{ value: true }] });
    const schema = version(
      builtins.jsonSchema({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "array",
        prefixItems: [{ type: "string" }],
        items: false,
        minItems: 1,
        maxItems: 1,
      }),
    );
    expect(await scoreLocally(schema, context(["ok"]))).toMatchObject({
      state: "scored",
      metrics: [{ value: true }],
    });
    expect(await scoreLocally(schema, context([1]))).toMatchObject({
      state: "scored",
      metrics: [{ value: false }],
    });
    expect(
      await scoreLocally(
        version(builtins.jsonSchema({ minimum: 0, customAnnotation: "valid annotation" })),
        context(1),
      ),
    ).toMatchObject({ state: "scored", metrics: [{ value: true }] });
    expect(
      await scoreLocally(
        version(builtins.jsonSchema({ $ref: "https://example.invalid/schema" })),
        context(null),
      ),
    ).toMatchObject({ state: "error" });
  });
  test("schema worker is actually terminated for catastrophic regex", async () => {
    const started = Date.now();
    const result = await scoreLocally(
      version(builtins.jsonSchema({ type: "string", pattern: "^(a+)+$" })),
      context(`${"a".repeat(10000)}!`),
      { schemaTimeoutMillis: 200 },
    );
    expect(result).toEqual({ state: "error", error: { type: "SchemaTimeout" } });
    expect(Date.now() - started).toBeLessThan(3000);
  });
  test("local source-bound metrics reject invalid values and preserve quality failure", async () => {
    const scorer = defineLocalScorer({
      source: "score-v1",
      entrypoint: "score",
      metrics: [{ name: "quality", type: "number", min: 0, max: 1 }],
      score: () => ({
        state: "scored",
        metrics: [{ name: "quality", value: 0.2, passed: false }],
        explanation: "Measured quality",
      }),
    });
    expect(scorer.definition.sourceDigest).toBe(sourceDigest("score-v1"));
    expect(
      await scoreLocally(version(scorer.definition), context("output"), { scorers: [scorer] }),
    ).toMatchObject({ state: "scored", metrics: [{ value: 0.2, passed: false }] });
    expect(
      await scoreLocally(version(scorer.definition), context("output"), {
        scorers: [
          {
            ...scorer,
            score: () => ({
              state: "scored",
              metrics: [{ name: "quality", value: 4 }],
              explanation: "invalid",
            }),
          },
        ],
      }),
    ).toEqual({ state: "error", error: { type: "LocalScorerError" } });
  });
  test("a local scorer sees case values of 1 MiB each and returns evidence of up to 1 MiB", async () => {
    // `{"k":""}` is 8 bytes around the string: exactly 1 MiB, and one byte past it.
    const evidence = (bytes: number) => ({ k: "x".repeat(bytes - 8) });
    const scorer = defineLocalScorer({
      source: "evidence-v1",
      entrypoint: "score",
      metrics: [{ name: "quality", type: "number", min: 0, max: 1 }],
      score: (seen) => ({
        state: "scored",
        metrics: [{ name: "quality", value: 1 }],
        evidence: evidence(seen.metadata.size as number),
      }),
    });
    const full = "x".repeat(1_048_574);
    const scored = (size: number) =>
      scoreLocally(
        version(scorer.definition),
        { ...context(full, full), inputs: full, metadata: { size } },
        { scorers: [scorer] },
      );
    expect(await scored(1_048_576)).toMatchObject({ state: "scored" });
    expect(await scored(1_048_577)).toEqual({
      state: "error",
      error: { type: "LocalScorerError" },
    });
  });
});

describe("checkpoint paths", () => {
  test("accepts children of a filesystem root", () => {
    expect(checkpointPath("/", ["project", "project id"], ["direct", "kind"])).toBe(
      join("/", "project", "direct"),
    );
  });

  test("server-provided identifiers must be single path components", () => {
    const root = join(tmpdir(), "hue-root");
    expect(checkpointPath(root, ["proj_1", "project id"], ["direct", "kind"])).toBe(
      join(root, "proj_1", "direct"),
    );
    expect(checkpointPath(root, ["experiment-abc.DEF-9", "experiment id"])).toBe(
      join(root, "experiment-abc.DEF-9"),
    );
    for (const bad of ["../escape", "..", ".", "a/b", "a\\b", "", ".hidden", "/abs", "a\0b"])
      expect(() => checkpointPath(root, [bad, "project id"])).toThrow(/Refusing to use project id/);
  });
});

describe("checkpoint identity", () => {
  test("a resume with another content policy names the policy the run started with", async () => {
    const dir = await directory();
    const identity = { experimentId: "e1", persistResultContent: false, captureContent: true };
    await (await CheckpointStore.acquire(dir, identity)).release();
    const policy = await CheckpointStore.acquire(dir, { ...identity, persistResultContent: true })
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(policy).toBeInstanceOf(CheckpointIdentityError);
    expect((policy as CheckpointIdentityError).startedWith).toEqual({
      persistResultContent: false,
      captureContent: true,
    });
    // Anything else that differs keeps the general refusal without a policy to suggest.
    const other = await CheckpointStore.acquire(dir, { ...identity, experimentId: "e2" })
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(other).toBeInstanceOf(CheckpointIdentityError);
    expect((other as CheckpointIdentityError).startedWith).toBeUndefined();
    expect((other as Error).message).toBe(
      "Checkpoint identity differs from this project, run, pins or content policy",
    );
    // The same identity still resumes.
    await (await CheckpointStore.acquire(dir, identity)).release();
  });
});

describe("installed evaluation API and runner contract", () => {
  test("client serialization and inspection never expose the project key", () => {
    const client = createEvaluationClient({ apiKey: key });
    expect(Object.keys(client)).not.toContain("apiKey");
    expect(Object.getOwnPropertyNames(client)).not.toContain("apiKey");
    for (const serialized of [
      JSON.stringify(client),
      JSON.stringify({ ...client }),
      inspect(client),
      inspect(client, { showHidden: true }),
      JSON.stringify(Object.getOwnPropertyDescriptors(client)),
    ]) {
      expect(serialized).not.toContain(key);
    }
  });

  test("the private project key still authenticates API requests and artifact downloads", async () => {
    const artifactId = randomUUID();
    const requests: { path: string; authorization: string | null }[] = [];
    const bytes = new Uint8Array([1, 2, 3]);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        requests.push({ path, authorization: request.headers.get("authorization") });
        return path === "/api/v1/projects/current"
          ? Response.json({ id: randomUUID(), name: "p", slug: "p", organizationId: "o" })
          : new Response(bytes);
      },
    });
    try {
      const client = createEvaluationClient({ apiKey: key, baseUrl: server.url.origin });
      await client.checkConnection();
      expect(await client.downloadArtifact(artifactId)).toEqual(bytes);
      expect(requests).toEqual([
        { path: "/api/v1/projects/current", authorization: `Bearer ${key}` },
        { path: `/api/v1/artifacts/${artifactId}/download`, authorization: `Bearer ${key}` },
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("runs up to 100 cases at once and refuses more", async () => {
    const options = (concurrency: number) =>
      ({ persistResultContent: false, concurrency }) as never;
    for (const concurrency of [0, Number.MAX_SAFE_INTEGER + 1, 1.5])
      await expect(runExperiment(options(concurrency))).rejects.toThrow(
        "concurrency must be a positive safe integer",
      );
    // 100 clears the bound and stops at the next required option.
    await expect(runExperiment(options(100))).rejects.toThrow(
      "Choose a trace evidence policy explicitly",
    );
  });

  test("refuses a repetition count past Hue's 1 to 10 before building any case", async () => {
    // Hue stores 1 to 10 repetitions; a larger count from the origin would otherwise build one
    // work unit per case per repetition before any case starts.
    const run = (repetitions: number) => {
      let built = false;
      const client = {
        baseUrl: "http://hue.invalid",
        checkConnection: async () => ({ id: "p" }),
        getExperiment: async () => ({
          id: "e",
          datasetVersionId: "v",
          caseCount: 1,
          repetitions,
          evaluation: { scorerVersions: [] },
        }),
        getDatasetVersion: async () => ({ frozenAt: "2026-12-01T00:00:00Z", contentDigest: "d" }),
        listExperimentItems: async () => {
          built = true;
          return { items: [{ id: "c" }], nextCursor: null };
        },
      };
      const hue = {
        transport: { options: { baseUrl: client.baseUrl } },
        checkConnection: async () => ({ id: "p" }),
      };
      return runExperiment({
        client,
        hue,
        experimentId: "e",
        checkpointDirectory: join(tmpdir(), `hue-repetitions-${randomUUID()}`),
        persistResultContent: false,
        traceEvidence: { mode: "omit", reason: "Repetition bound" },
        target: async () => {
          throw new Error("no case should start");
        },
      } as never).then(
        () => ({ built, error: undefined }),
        (error: unknown) => ({ built, error: (error as Error).message }),
      );
    };
    expect(await run(11)).toEqual({
      built: true,
      error: "Experiment repetitions must be an integer from 1 to 10",
    });
    expect((await run(10)).error).not.toContain("repetitions");
  });

  test("a failure consumed by another flush cannot acknowledge incomplete case evidence", async () => {
    const f = fixture();
    const exp = f.create();
    let calls = 0;
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "failed-evidence",
      captureContent: false,
    });
    const options = {
      concurrency: 1,
      client: f.client,
      hue,
      experimentId: exp.id,
      checkpointDirectory: await directory(),
      persistResultContent: true,
      traceEvidence: { mode: "required" as const },
      target: async () => {
        calls++;
        await hue.withSpan("lost-child", () => {});
        f.failTelemetry();
        await expect(hue.flush()).rejects.toBeInstanceOf(HueExportError);
        return "known completed output";
      },
    };
    try {
      await expect(runExperiment(options)).rejects.toBeInstanceOf(HueExportError);
      expect(f.requests.filter((request) => request.path.endsWith("/complete"))).toEqual([]);
      // The first case's saved outcome still waits for its trace, that case's own state on
      // resume: the second case beside it still runs (and fails the same way here), and both are
      // reported, the saved one as its typed error.
      const resumed = await runExperiment(options).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(resumed).toBeInstanceOf(AggregateError);
      expect((resumed as AggregateError).errors[0]).toBeInstanceOf(TraceExportUnacknowledgedError);
      expect(calls).toBe(2);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  test("fail_case completes a case whose telemetry was not accepted as failed, once", async () => {
    const f = fixture();
    const exp = f.create();
    let calls = 0;
    let notified = 0;
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "failed-evidence",
      captureContent: false,
    });
    const options = {
      concurrency: 1,
      client: f.client,
      hue,
      experimentId: exp.id,
      checkpointDirectory: await directory(),
      persistResultContent: true,
      traceEvidence: { mode: "required" as const },
      traceNotAccepted: "fail_case" as const,
      onTelemetryNotAccepted: () => void notified++,
      target: async () => {
        // Only the first case's telemetry is refused; the other case is unaffected.
        if (++calls === 1) f.failTelemetry();
        return "known completed output";
      },
    };
    const completions = () =>
      f.requests
        .filter((request) => request.path.endsWith("/complete"))
        .map((request) => request.body);
    try {
      const report = await runExperiment(options);
      expect(completions()).toEqual([
        expect.objectContaining({
          state: "error",
          error: {
            type: "TelemetryNotAccepted",
            message: expect.stringMatching(/^telemetry_not_accepted: traces failed 1 \(HTTP 401\)/),
          },
          traceEvidence: "omit",
          omissionReason: expect.stringMatching(/^telemetry_not_accepted: traces failed 1/),
        }),
        expect.objectContaining({ state: "succeeded", traceEvidence: "required" }),
      ]);
      // The failed case keeps no output a scorer could pass; the other case keeps its own.
      expect(completions()[0]).not.toHaveProperty("output");
      expect(completions()[1]).toMatchObject({ output: "known completed output" });
      expect(completions()[1]).not.toHaveProperty("omissionReason");
      expect(report.telemetryNotAccepted).toEqual([
        {
          caseId: expect.any(String),
          caseKey: expect.any(String),
          executionId: expect.any(String),
          issues: [{ signal: "traces", kind: "failed", status: 401, count: 1 }],
        },
      ]);
      expect(notified).toBe(1);
      // Resuming finds both cases completed: no target runs, nothing is completed again and the
      // callback is not repeated, while the resumed call's report still lists the failed case.
      const resumed = await runExperiment(options);
      expect(calls).toBe(2);
      expect(completions()).toHaveLength(2);
      expect(notified).toBe(1);
      expect(resumed.telemetryNotAccepted).toEqual(report.telemetryNotAccepted);
    } finally {
      await hue.shutdownSafe();
      f.server.stop(true);
    }
  });
  test("fail_case names a failed case as it completes, before a later case stops the run", async () => {
    const f = fixture();
    const exp = f.create();
    let calls = 0;
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "failed-evidence",
      captureContent: false,
    });
    const named: string[] = [];
    try {
      await expect(
        runExperiment({
          client: f.client,
          hue,
          experimentId: exp.id,
          checkpointDirectory: await directory(),
          persistResultContent: true,
          traceEvidence: { mode: "required" },
          traceNotAccepted: "fail_case",
          onTelemetryNotAccepted: (entry) => void named.push(entry.caseKey),
          target: async (_inputs, context) => {
            if (++calls === 1) {
              f.failTelemetry();
              return "known completed output";
            }
            throw new TargetOutcomeUncertainError(context.executionId);
          },
        }),
      ).rejects.toBeInstanceOf(TargetOutcomeUncertainError);
      expect(named).toHaveLength(1);
    } finally {
      await hue.shutdownSafe();
      f.server.stop(true);
    }
  });

  test("a trace past the snapshot limits completes its case under the policy, and the run continues", async () => {
    const completionsOf = (f: ReturnType<typeof fixture>) =>
      f.requests
        .filter((request) => request.path.endsWith("/complete"))
        .map((request) => request.body);
    const run = async (traceNotAccepted?: "fail_case" | "pending") => {
      const f = fixture();
      const exp = f.create();
      // The first case's trace is too large to freeze; the second case's is not.
      f.oversizeTrace(f.cases[0]!.id);
      const hue = createHue({
        apiKey: key,
        baseUrl: f.baseUrl,
        serviceName: "oversized-trace",
        captureContent: false,
      });
      let calls = 0;
      try {
        const outcome = await runExperiment({
          concurrency: 1,
          client: f.client,
          hue,
          experimentId: exp.id,
          checkpointDirectory: await directory(),
          persistResultContent: true,
          traceEvidence: { mode: "required" },
          ...(traceNotAccepted ? { traceNotAccepted } : {}),
          target: async () => {
            calls++;
            return "known completed output";
          },
        }).then(
          (report) => ({ report }),
          (error: unknown) => ({ error }),
        );
        return { outcome, calls, completions: completionsOf(f) };
      } finally {
        await hue.shutdownSafe();
        f.server.stop(true);
      }
    };

    // fail_case: the refused completion is sent again as a failed case with the trace omitted.
    const failed = await run("fail_case");
    expect(failed.outcome).toHaveProperty("report");
    expect(failed.completions).toEqual([
      expect.objectContaining({ state: "succeeded", traceEvidence: "required" }),
      expect.objectContaining({
        state: "error",
        error: {
          type: "TraceEvidenceTooLarge",
          message: "trace_too_large: the trace is past Hue's snapshot limits",
        },
        traceEvidence: "omit",
        omissionReason: "trace_too_large: the trace is past Hue's snapshot limits",
      }),
      expect.objectContaining({ state: "succeeded", traceEvidence: "required" }),
    ]);
    expect(failed.completions[0]!.idempotencyKey).toBe(failed.completions[1]!.idempotencyKey);
    expect(failed.completions[1]).not.toHaveProperty("output");

    // pending: the case keeps its true state and output; Hue settles the trace's omission.
    const pending = await run("pending");
    expect(pending.outcome).toHaveProperty("report");
    expect(pending.completions[1]).toMatchObject({
      state: "succeeded",
      traceEvidence: "pending",
      output: "known completed output",
    });
    expect(pending.completions[1]).not.toHaveProperty("omissionReason");
    expect(
      (pending.outcome as { report: Awaited<ReturnType<typeof runExperiment>> }).report
        .tracePending,
    ).toHaveLength(1);

    // No policy: the refusal is the case's own failure. It is raised, and the next case still
    // runs and completes instead of the run stopping at the first refused completion.
    const stopped = await run();
    expect(stopped.outcome).toHaveProperty("error");
    expect((stopped.outcome as { error: HueApiError }).error).toMatchObject({
      status: 413,
      diagnostic: "evidence_too_large",
    });
    expect(stopped.calls).toBe(2);
    expect(stopped.completions).toEqual([
      expect.objectContaining({ traceEvidence: "required" }),
      expect.objectContaining({ state: "succeeded", traceEvidence: "required" }),
    ]);
  });
  test("an execution Hue ended as client_abandoned ends its case, and the run still finishes", async () => {
    const f = fixture();
    const exp = f.create();
    f.abandon(f.cases[0]!.id);
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "abandoned-execution",
      captureContent: false,
    });
    let calls = 0;
    const options = {
      concurrency: 1,
      client: f.client,
      hue,
      experimentId: exp.id,
      checkpointDirectory: await directory(),
      persistResultContent: true,
      traceEvidence: { mode: "required" as const },
      target: async () => {
        calls++;
        return "known completed output";
      },
    };
    try {
      const report = await runExperiment(options);
      expect(calls).toBe(2);
      expect(report.abandoned).toEqual([
        {
          caseId: f.cases[0]!.id,
          caseKey: f.cases[0]!.externalKey,
          executionId: expect.any(String),
        },
      ]);
      expect(report.executions?.map((execution) => execution.caseId)).toEqual([f.cases[1]!.id]);
      expect(f.requests.some((request) => request.path === `/experiments/${exp.id}/finish`)).toBe(
        true,
      );
      // Resuming runs nothing again and reports the same case.
      const resumed = await runExperiment(options);
      expect(calls).toBe(2);
      expect(resumed.abandoned).toEqual(report.abandoned);
    } finally {
      await hue.shutdownSafe();
      f.server.stop(true);
    }
  });
  test("fail_case raises a checkpoint that cannot be saved instead of failing the case", async () => {
    const f = fixture();
    const exp = f.create();
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "failed-checkpoint",
      captureContent: false,
    });
    // Telemetry is accepted; only saving the acknowledgement fails, as on a full disk.
    const write = CheckpointStore.prototype.write;
    const spy = spyOn(CheckpointStore.prototype, "write").mockImplementation(async function (
      this: CheckpointStore,
      name: string,
      value: unknown,
    ) {
      if ((value as { exportState?: string }).exportState === "accepted")
        throw new Error("No space left on device");
      return write.call(this, name, value);
    });
    try {
      await expect(
        runExperiment({
          client: f.client,
          hue,
          experimentId: exp.id,
          checkpointDirectory: await directory(),
          persistResultContent: true,
          traceEvidence: { mode: "required" },
          traceNotAccepted: "fail_case",
          target: async () => "known completed output",
        }),
      ).rejects.toThrow("No space left on device");
      expect(f.requests.filter((request) => request.path.endsWith("/complete"))).toEqual([]);
    } finally {
      spy.mockRestore();
      await hue.shutdownSafe();
      f.server.stop(true);
    }
  });
  test("a service the agent called that refused, dropped the connection or timed out is recorded by what failed", async () => {
    // Each pair of throws runs as one experiment of the fixture's two cases.
    const runs: [unknown, unknown, { type: string; cause?: string }[]][] = [
      [
        // A model provider's rate limit, as the OpenAI and Anthropic SDKs throw it.
        Object.assign(new Error("429 Too Many Requests"), {
          status: 429,
          headers: { "retry-after": "1" },
        }),
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
            code: "ECONNREFUSED",
          }),
        }),
        [{ type: "ServiceRefused" }, { type: "ConnectionFailed" }],
      ],
      [
        new Error("The model call failed", {
          cause: new DOMException("The operation timed out", "TimeoutError"),
        }),
        // A refusal the agent caused is its own failure.
        Object.assign(new Error("400 Bad Request"), { status: 400, headers: {} }),
        [{ type: "TimedOut" }, { type: "TargetError" }],
      ],
      [
        // Hue's simulation gateway could not authorize the world token on the agent's first
        // call, through the agent's own MCP client (the MCP SDK's transport error: the status
        // as `code`, the body quoted in the message) and through a fetch whose response the
        // agent's error carries: the service's refusal, with Hue's diagnostic as its cause.
        Object.assign(
          new Error(
            'Streamable HTTP error: Error POSTing to endpoint: {"error":"World authorization is unavailable; retry","diagnostic":"authorization_unavailable"}',
          ),
          { name: "StreamableHTTPError", code: 503 },
        ),
        Object.assign(new Error("Simulated Slack answered 503"), {
          response: new Response('{"error":"gateway failed","diagnostic":"gateway_failure"}', {
            status: 503,
            headers: { "x-hue-diagnostic": "gateway_failure" },
          }),
        }),
        [
          { type: "ServiceRefused", cause: "authorization_unavailable" },
          { type: "ServiceRefused", cause: "gateway_failure" },
        ],
      ],
    ];
    for (const [first, second, expected] of runs) {
      const f = fixture();
      const exp = f.create();
      const hue = createHue({
        apiKey: key,
        baseUrl: f.baseUrl,
        serviceName: "service-failures",
        captureContent: false,
      });
      let calls = 0;
      try {
        await runExperiment({
          client: f.client,
          hue,
          experimentId: exp.id,
          checkpointDirectory: await directory(),
          persistResultContent: false,
          traceEvidence: { mode: "omit" as const, reason: "Synthetic service failures" },
          concurrency: 1,
          target: async () => {
            calls++;
            throw calls === 1 ? first : second;
          },
        });
        const errors = f.requests
          .filter((request) => request.path.endsWith("/complete"))
          .map((request) => {
            const { type, cause } = request.body.error as { type: string; cause?: string };
            return { type, ...(cause === undefined ? {} : { cause }) };
          });
        expect(errors).toEqual(expected);
      } finally {
        await hue.shutdown();
        f.server.stop(true);
      }
    }
  });
  test("under traceNotAccepted pending a case whose own root-span batch was refused completes with its trace pending, beside the case that landed", async () => {
    const f = fixture();
    const exp = f.create();
    const [first] = f.cases;
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "pending-attributed",
      captureContent: false,
    });
    const checkpointDirectory = await directory();
    const calls: string[] = [];
    f.rejectCase(first!.id);
    try {
      const report = await runExperiment({
        client: f.client,
        hue,
        experimentId: exp.id,
        checkpointDirectory,
        persistResultContent: true,
        concurrency: 2,
        traceEvidence: { mode: "required" as const },
        traceNotAccepted: "pending",
        target: async (_inputs: JsonValue, context: { item: { id: string } }) => {
          calls.push(context.item.id);
          if (context.item.id !== first!.id)
            await new Promise((resolve) => setTimeout(resolve, 400));
          return "reply";
        },
      });
      expect(report.subjectIds).toHaveLength(f.cases.length);
      expect(calls).toHaveLength(f.cases.length);
      expect(report.tracePending).toEqual([
        {
          caseId: first!.id,
          caseKey: first!.externalKey,
          executionId: expect.any(String),
          spanCount: 1,
        },
      ]);
      const completions = f.requests
        .filter((request) => request.path.endsWith("/complete"))
        .map((request) => request.body as { traceEvidence: string; traceSpanCount?: number });
      expect(completions.map((body) => body.traceEvidence).sort()).toEqual(
        ["pending", ...Array.from({ length: f.cases.length - 1 }, () => "required")].sort(),
      );
      expect(completions.find((body) => body.traceEvidence === "pending")!.traceSpanCount).toBe(1);
      const states = [...f.subjects.values()].map((subject) => subject.traceEvidence);
      expect(states.filter((state) => state === "pending")).toHaveLength(1);
      expect(states.filter((state) => state === "captured")).toHaveLength(f.cases.length - 1);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  test("a failed HTTP 500 batch does not poison eight later concurrent executions on the same client", async () => {
    const f = fixture();
    f.cases.splice(
      0,
      2,
      ...Array.from({ length: 8 }, (_, index) => ({
        ...f.cases[0]!,
        id: randomUUID(),
        externalKey: `batch-${index}`,
      })),
    );
    const exp = f.create();
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "concurrent-500",
      captureContent: false,
      liveSpans: false,
      timeoutMillis: 1500,
    });
    // End all eight roots before any runner drain starts, so they share one refused batch.
    const flush = hue.flush.bind(hue);
    let flushCalls = 0;
    let releaseFlush!: () => void;
    const flushBarrier = new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });
    hue.flush = async () => {
      const call = ++flushCalls;
      if (call === 8) releaseFlush();
      if (call <= 8) await flushBarrier;
      return flush();
    };
    let entered = 0;
    let releaseTargets!: () => void;
    const targetBarrier = new Promise<void>((resolve) => {
      releaseTargets = resolve;
    });
    f.rejectCase(f.cases[0]!.id, 500, 6);
    try {
      const error = await runExperiment({
        client: f.client,
        hue,
        experimentId: exp.id,
        checkpointDirectory: await directory(),
        concurrency: 8,
        persistResultContent: true,
        traceEvidence: { mode: "required" },
        target: async () => {
          if (++entered === 8) releaseTargets();
          await targetBarrier;
          return "synthetic output";
        },
      }).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toHaveLength(8);
      expect((error as AggregateError).errors.every((item) => item instanceof HueExportError)).toBe(
        true,
      );
      expect(f.refusedBatches()).toBe(6);
      expect(hue.transport.getReport()).toMatchObject({ failedSpans: 8, acceptedSpans: 0 });
      const failedIssues = hue.transport.getIssues().filter((issue) => issue.count > 0);
      expect(failedIssues).toEqual([
        expect.objectContaining({ signal: "traces", kind: "failed", count: 8 }),
      ]);
      const failedTraceIds = failedIssues[0]!.traceIds!;
      expect(new Set(failedTraceIds).size).toBe(8);
      expect(failedTraceIds.every((id) => f.spansHeld(id) === 0)).toBe(true);
      expect(f.requests.filter((request) => request.path.endsWith("/complete"))).toHaveLength(0);

      const healthy = f.create();
      await runExperiment({
        client: f.client,
        hue,
        experimentId: healthy.id,
        checkpointDirectory: await directory(),
        concurrency: 8,
        persistResultContent: true,
        traceEvidence: { mode: "required" },
        target: async () => "healthy output",
      });
      const completions = f.requests.filter((request) => request.path.endsWith("/complete"));
      expect(completions).toHaveLength(8);
      expect(
        completions.every(
          (request) =>
            request.body.state === "succeeded" && request.body.traceEvidence === "required",
        ),
      ).toBe(true);
      const executions = [...f.executions.values()].filter(
        (execution) => execution.experimentId === healthy.id,
      );
      expect(executions).toHaveLength(8);
      for (const execution of executions) {
        expect(f.spansHeld(execution.traceExternalId!)).toBe(1);
        expect(failedTraceIds).not.toContain(execution.traceExternalId!);
      }
      // History remains available, but the fresh execution windows and receipts decide success.
      expect(hue.transport.getReport()).toMatchObject({ failedSpans: 8, acceptedSpans: 8 });
      expect(hue.transport.getIssues().filter((issue) => issue.count > 0)).toEqual(failedIssues);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  }, 15000);

  test("an export failure is attributed to the traces it concerned: the case beside it completes, and the failed case alone is refused on resume", async () => {
    const f = fixture();
    const exp = f.create();
    const [first, second] = f.cases;
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "attributed-export",
      captureContent: false,
    });
    const checkpointDirectory = await directory();
    const calls: string[] = [];
    const options = {
      client: f.client,
      hue,
      experimentId: exp.id,
      checkpointDirectory,
      persistResultContent: true,
      concurrency: 2,
      traceEvidence: { mode: "required" as const },
      target: async (_inputs: JsonValue, context: { item: { id: string } }) => {
        calls.push(context.item.id);
        // The first case ends at once, so its root span is flushed in a batch of its own; the
        // second is still running then and flushes later.
        if (context.item.id !== first!.id) await new Promise((resolve) => setTimeout(resolve, 400));
        return "reply";
      },
    };
    // Hue refuses the batch that carries the first case's root span.
    f.rejectCase(first!.id);
    try {
      const error = await runExperiment(options).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(HueExportError);
      expect(calls.sort()).toEqual([first!.id, second!.id].sort());
      // Only the second case completed; the first's saved outcome is marked failed, and the
      // refused batch's issue names its trace.
      const completions = f.requests.filter((request) => request.path.endsWith("/complete"));
      expect(completions).toHaveLength(1);
      const saved = JSON.parse(
        await readFile(join(checkpointDirectory, `case-${first!.id}.json`), "utf8"),
      ) as { value: { exportState: string; trace?: { traceId: string; spanId: string } } };
      expect(saved.value.exportState).toBe("failed");
      expect(saved.value.trace?.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(
        (error as HueExportError).issues.some(
          (issue) =>
            issue.kind === "failed" && issue.traceIds?.includes(saved.value.trace!.traceId),
        ),
      ).toBe(true);
      // Resume refuses the failed case as itself, runs no target again and completes nothing more.
      await expect(runExperiment(options)).rejects.toBeInstanceOf(TraceExportUnacknowledgedError);
      expect(calls).toHaveLength(2);
      expect(f.requests.filter((request) => request.path.endsWith("/complete"))).toHaveLength(1);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  test("an instrumentation failure in one case flags that case alone, and a case no flush decided is accepted through its trace receipt", async () => {
    const f = fixture();
    const exp = f.create();
    const [first, second] = f.cases;
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "attributed-instrumentation",
      // Content capture on, so the case span encodes the output the target sets.
      captureContent: true,
    });
    const checkpointDirectory = await directory();
    const calls: string[] = [];
    const options = {
      client: f.client,
      hue,
      experimentId: exp.id,
      checkpointDirectory,
      persistResultContent: true,
      concurrency: 2,
      traceEvidence: { mode: "required" as const },
      target: async (
        _inputs: JsonValue,
        context: { item: { id: string }; span: { setOutput(value: unknown): void } },
      ) => {
        calls.push(context.item.id);
        if (context.item.id === first!.id)
          // A Proxy is refused before its traps run: a contained capture failure in this case.
          context.span.setOutput(new Proxy({}, {}));
        else await new Promise((resolve) => setTimeout(resolve, 200));
        return "reply";
      },
    };
    try {
      const error = await runExperiment(options).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(hue.transport.getReport().instrumentationFailures).toBe(1);
      expect(error).toBeInstanceOf(HueExportError);
      expect(calls.sort()).toEqual([first!.id, second!.id].sort());
      expect(f.requests.filter((request) => request.path.endsWith("/complete"))).toHaveLength(1);
      const file = join(checkpointDirectory, `case-${first!.id}.json`);
      const saved = JSON.parse(await readFile(file, "utf8")) as {
        value: { exportState: string; trace: { traceId: string } };
      };
      expect(saved.value.exportState).toBe("failed");
      // A checkpoint no flush decided on (a process that stopped before its flush ended) is
      // asked about through its trace receipt on resume: its root span landed, so it completes.
      const manifest = JSON.parse(
        await readFile(join(checkpointDirectory, "manifest.json"), "utf8"),
      );
      const store = await CheckpointStore.acquire(checkpointDirectory, manifest.value.identity);
      try {
        await store.write(`case-${first!.id}`, { ...saved.value, exportState: "pending" });
      } finally {
        await store.release();
      }
      const report = await runExperiment(options);
      expect(report.subjectIds).toHaveLength(2);
      expect(calls).toHaveLength(2);
      expect(f.requests.filter((request) => request.path.endsWith("/complete"))).toHaveLength(2);
      // The receipt is held to the spans the case ended: the checkpoint records them.
      const accepted = JSON.parse(await readFile(file, "utf8")) as {
        value: { exportState: string; trace: { traceId: string; spans?: number } };
      };
      expect(accepted.value.exportState).toBe("accepted");
      expect(accepted.value.trace.spans).toBe(f.spansHeld(accepted.value.trace.traceId));
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  test("a pending checkpoint whose trace lost a child span is refused although its root landed", async () => {
    const f = fixture();
    const exp = f.create();
    const [first] = f.cases;
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "attributed-children",
      captureContent: false,
    });
    const checkpointDirectory = await directory();
    const options = {
      client: f.client,
      hue,
      experimentId: exp.id,
      checkpointDirectory,
      persistResultContent: true,
      traceEvidence: { mode: "required" as const },
      target: async (_inputs: JsonValue, context: { item: { id: string } }) => {
        // A child span inside the first case; its loss must not hide behind the root.
        if (context.item.id === first!.id) await hue.withSpan("child", () => "worked");
        return "reply";
      },
    };
    try {
      await runExperiment(options);
      const file = join(checkpointDirectory, `case-${first!.id}.json`);
      const saved = JSON.parse(await readFile(file, "utf8")) as {
        value: { exportState: string; trace: { traceId: string; spanId: string; spans: number } };
      };
      expect(saved.value.exportState).toBe("accepted");
      expect(saved.value.trace.spans).toBe(2);
      // Reset the first case to pending and forget its child span at Hue: the root is still
      // there, but the receipt holds fewer spans than the case ended, so resume refuses it.
      const manifest = JSON.parse(
        await readFile(join(checkpointDirectory, "manifest.json"), "utf8"),
      );
      const store = await CheckpointStore.acquire(checkpointDirectory, manifest.value.identity);
      try {
        const { completion: _completion, ...pending } = saved.value as { completion?: unknown };
        await store.write(`case-${first!.id}`, { ...pending, exportState: "pending" });
      } finally {
        await store.release();
      }
      const child = [...(f.spanIdsOf(saved.value.trace.traceId) ?? [])].find(
        (id) => id !== saved.value.trace.spanId,
      );
      expect(child).toBeDefined();
      f.forgetSpan(saved.value.trace.traceId, child!);
      expect(f.spansHeld(saved.value.trace.traceId)).toBe(1);
      const resumed = await runExperiment(options).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(resumed).toBeInstanceOf(TraceExportUnacknowledgedError);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  test("a pending checkpoint without a span count is refused, a partially rejected span batch of two cases leaves the whole one accepted, and a partially rejected log batch fails its cases", async () => {
    const f = fixture();
    const exp = f.create();
    const [first, second] = f.cases;
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "attributed-partials",
      captureContent: true,
    });
    const checkpointDirectory = await directory();
    const options = {
      client: f.client,
      hue,
      experimentId: exp.id,
      checkpointDirectory,
      persistResultContent: true,
      concurrency: 2,
      traceEvidence: { mode: "required" as const },
      target: async (_inputs: JsonValue, context: { item: { id: string } }) => {
        if (context.item.id === second!.id)
          await new Promise((resolve) => setTimeout(resolve, 150));
        return "reply";
      },
    };
    try {
      // A completed run; then the first case's checkpoint is reset to pending without its span
      // count: the receipt holds its root, but with nothing to hold the count to it refuses.
      await runExperiment(options);
      const file = join(checkpointDirectory, `case-${first!.id}.json`);
      const saved = JSON.parse(await readFile(file, "utf8")) as {
        value: { trace: { traceId: string; spanId: string; spans?: number }; completion?: unknown };
      };
      const manifest = JSON.parse(
        await readFile(join(checkpointDirectory, "manifest.json"), "utf8"),
      );
      const store = await CheckpointStore.acquire(checkpointDirectory, manifest.value.identity);
      try {
        const { completion: _completion, ...pending } = saved.value;
        await store.write(`case-${first!.id}`, {
          ...pending,
          exportState: "pending",
          trace: { traceId: saved.value.trace.traceId, spanId: saved.value.trace.spanId },
        });
      } finally {
        await store.release();
      }
      await expect(runExperiment(options)).rejects.toBeInstanceOf(TraceExportUnacknowledgedError);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
    // A span batch of two traces accepted but for one unnamed span names no trace: the innocent
    // trace's spans may have been accepted, and each case's receipt decides. One trace alone is
    // named.
    const g = fixture();
    const hue2 = createHue({
      apiKey: key,
      baseUrl: g.baseUrl,
      serviceName: "attributed-partial-spans",
      captureContent: false,
    });
    try {
      g.rejectOnePartially("traces");
      await hue2.withSpan("one", () => "a");
      await hue2.withSpan("two", () => "b");
      await hue2.flush().catch(() => undefined);
      const shared = hue2.transport.getIssues().find((issue) => issue.kind === "rejected");
      expect(shared).toBeDefined();
      expect(shared!.traceIds).toBeUndefined();
      g.rejectOnePartially("traces");
      let alone = "";
      await hue2.withSpan("three", (span) => {
        alone = span.traceId;
      });
      await hue2.flush().catch(() => undefined);
      const single = hue2.transport
        .getIssues()
        .filter((issue) => issue.kind === "rejected")
        .at(-1);
      expect(single!.traceIds).toEqual([alone]);
    } finally {
      await hue2.shutdown();
      g.server.stop(true);
    }
    // A log batch of two cases accepted but for one unnamed record names both traces: the
    // receipt counts spans, not logs, so it could not tell whose record was lost, and both cases
    // fail rather than pass blind. The first case's target waits for the second's record, and the
    // second's for the first's root to end, so one flush carries both records.
    const h = fixture();
    const exp3 = h.create();
    const [firstH, secondH] = h.cases;
    const hue3 = createHue({
      apiKey: key,
      baseUrl: h.baseUrl,
      serviceName: "attributed-partial-logs",
      captureContent: true,
    });
    const checkpoints3 = await directory();
    let firstRoot: string | undefined;
    let releaseSecond!: () => void;
    const secondRecorded = new Promise<void>((resolve) => (releaseSecond = resolve));
    try {
      h.rejectOnePartially("logs");
      const outcome = await runExperiment({
        client: h.client,
        hue: hue3,
        experimentId: exp3.id,
        checkpointDirectory: checkpoints3,
        persistResultContent: true,
        concurrency: 2,
        traceEvidence: { mode: "required" as const },
        target: async (
          _inputs: JsonValue,
          context: { item: { id: string }; span: { traceId: string } },
        ) => {
          if (context.item.id === firstH!.id) {
            firstRoot = context.span.traceId;
            await secondRecorded;
            hue3.recordMessages({ input: [{ role: "user", content: "hello" }] });
            return "reply";
          }
          hue3.recordMessages({ input: [{ role: "user", content: "hello again" }] });
          releaseSecond();
          while (firstRoot === undefined || !hue3.transport.spansEnded(firstRoot))
            await new Promise((resolve) => setTimeout(resolve, 5));
          return "reply";
        },
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      // Both cases fail as themselves, so the run reports the two failures together.
      expect(outcome).toBeInstanceOf(AggregateError);
      expect((outcome as AggregateError).errors).toHaveLength(2);
      for (const error of (outcome as AggregateError).errors)
        expect(error).toBeInstanceOf(HueExportError);
      const read = async (id: string) =>
        JSON.parse(await readFile(join(checkpoints3, `case-${id}.json`), "utf8")) as {
          value: { exportState: string; trace: { traceId: string }; completion?: unknown };
        };
      const first3 = await read(firstH!.id);
      const second3 = await read(secondH!.id);
      const rejectedLogs = hue3.transport
        .getIssues()
        .filter((issue) => issue.kind === "rejected" && issue.signal === "logs");
      expect(rejectedLogs).toHaveLength(1);
      expect([...rejectedLogs[0]!.traceIds!].sort()).toEqual(
        [first3.value.trace.traceId, second3.value.trace.traceId].sort(),
      );
      for (const saved of [first3, second3]) {
        expect(saved.value.exportState).toBe("failed");
        expect(saved.value.completion).toBeUndefined();
      }
      expect(h.requests.filter((request) => request.path.endsWith("/complete"))).toHaveLength(0);
    } finally {
      await hue3.shutdown();
      h.server.stop(true);
    }
  });
  test(
    "a partial rejection naming no trace fails the case whose root the receipt does not hold, and accepts the case beside it through its receipt",
    async () => {
      // Hue accepts a batch but for one case's root span, which its receipt then does not hold.
      // The batch carries three traces (the case's target ended two spans in traces of their
      // own beside its root), so the rejection of an unnamed span names none of them and the
      // receipt decides: the case fails, and the case beside it is accepted through its own.
      const k = fixture();
      const exp4 = k.create();
      const [firstK, secondK] = k.cases;
      const hue4 = createHue({
        apiKey: key,
        baseUrl: k.baseUrl,
        serviceName: "attributed-partial-case",
        captureContent: false,
      });
      const checkpoints4 = await directory();
      let rootTraceId: string | undefined;
      try {
        k.rejectCasePartially(firstK!.id);
        const outcome = await runExperiment({
          client: k.client,
          hue: hue4,
          experimentId: exp4.id,
          checkpointDirectory: checkpoints4,
          persistResultContent: true,
          concurrency: 2,
          traceEvidence: { mode: "required" as const },
          target: async (
            _inputs: JsonValue,
            context: { item: { id: string }; span: { traceId: string } },
          ) => {
            if (context.item.id === firstK!.id) {
              rootTraceId = context.span.traceId;
              for (let index = 0; index < 2; index += 1)
                await hue4.withSpan("aside", () => undefined, { parentContext: ROOT_CONTEXT });
              return "reply";
            }
            // The other case ends after this root has, so no flush of its own exports the
            // asides in a batch without it.
            while (rootTraceId === undefined || !hue4.transport.spansEnded(rootTraceId))
              await new Promise((resolve) => setTimeout(resolve, 5));
            return "reply";
          },
        }).then(
          () => undefined,
          (reason: unknown) => reason,
        );
        expect(outcome).toBeInstanceOf(HueExportError);
        expect(
          (outcome as HueExportError).issues.some(
            (issue) => issue.kind === "rejected" && issue.traceIds === undefined,
          ),
        ).toBe(true);
        const read = async (id: string) =>
          JSON.parse(await readFile(join(checkpoints4, `case-${id}.json`), "utf8")) as {
            value: {
              exportState: string;
              trace: { traceId: string; spans?: number };
              completion?: unknown;
            };
          };
        const refused = await read(firstK!.id);
        const landed = await read(secondK!.id);
        expect(refused.value.exportState).toBe("pending");
        expect(refused.value.completion).toBeUndefined();
        expect(k.spansHeld(refused.value.trace.traceId)).toBe(0);
        expect(landed.value.exportState).toBe("accepted");
        expect(landed.value.completion).toBeDefined();
        expect(landed.value.trace.spans).toBe(1);
        expect(k.spansHeld(landed.value.trace.traceId)).toBe(1);
        expect(k.requests.filter((request) => request.path.endsWith("/complete"))).toHaveLength(1);
      } finally {
        await hue4.shutdown();
        k.server.stop(true);
      }
    },
    { timeout: 20_000 },
  );
  test("every non-local and unknown scorer pin is deferred without uploading placeholders", async () => {
    const f = fixture();
    const hosted = version({
      kind: "llm_judge",
      config: {
        model: "openai/gpt-5",
        provider: "openai",
        rubric: "Assess quality",
        bindings: [{ name: "output", path: "/output", required: true }],
        maxOutputTokens: 1024,
        timeoutMs: 60000,
      },
      metrics: [{ name: "quality", type: "boolean" }],
    });
    const manual = version({ kind: "manual", metrics: [{ name: "quality", type: "boolean" }] });
    const world = version({
      kind: "world_outcome",
      entry: "hue.conversion_outcome.v1",
      metrics: [],
    });
    const unknown = version(JSON.parse('{"kind":"future_kind"}'));
    const unknownBuiltin = version(
      JSON.parse('{"kind":"builtin","entry":"hue.future.v1","config":{}}'),
    );
    const deferred = [hosted, manual, world, unknown, unknownBuiltin];
    const deferredIds = deferred.map((pin) => pin.id);
    f.versions.push(...deferred);
    const exp = f.create();
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "deferred",
      captureContent: false,
    });
    try {
      const report = await runExperiment({
        client: f.client,
        hue,
        experimentId: exp.id,
        checkpointDirectory: await directory(),
        persistResultContent: false,
        traceEvidence: { mode: "required" },
        target: () => "answer",
      });
      expect(report.deferredScorerVersionIds).toEqual(deferredIds);
      expect(f.results).toHaveLength(4);
      expect(f.results.every((result) => !deferredIds.includes(result.scorerVersionId))).toBe(true);
      const run = await f.client.createEvaluationRun({
        idempotencyKey: randomUUID(),
        name: "Deferred",
        subjectIds: report.subjectIds,
        scorerVersionIds: deferredIds,
      });
      const rescored = await rescore({
        client: f.client,
        runId: run.id,
        checkpointDirectory: await directory(),
        persistResultContent: false,
      });
      expect(rescored.resultIds).toEqual([]);
      expect(rescored.deferredScorerVersionIds).toEqual(deferredIds);
      for (const pin of deferred) {
        await expect(scoreLocally(pin, context("answer"))).rejects.toThrow("deferred");
        await expect(scoreLocally(pin, { ...context("answer"), hasOutput: false })).rejects.toThrow(
          "deferred",
        );
      }
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  test("hosted job controls use the public HTTP contract without claiming local provenance", async () => {
    const requests: { path: string; body?: unknown }[] = [];
    const runId = randomUUID();
    const jobId = randomUUID();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        expect(request.headers.get("authorization")).toBe(`Bearer ${key}`);
        expect(request.headers.get("x-hue-world-reference")).toBe("1");
        const path = new URL(request.url).pathname;
        const body = request.method === "POST" ? await request.json() : undefined;
        requests.push({ path, body });
        if (path.endsWith("/judge-budget")) return Response.json({ enabled: false });
        if (path.endsWith("/cancel")) return Response.json({ id: jobId, state: "cancelled" });
        if (path.endsWith("/judge-jobs"))
          return Response.json(
            request.method === "POST"
              ? { ids: [jobId] }
              : { items: [{ id: jobId }], nextCursor: null },
          );
        return Response.json({ id: jobId, state: "queued" });
      },
    });
    const client = createEvaluationClient({
      apiKey: key,
      baseUrl: `http://127.0.0.1:${server.port}`,
    });
    try {
      const body = {
        idempotencyKey: randomUUID(),
        jobs: [{ evaluationItemId: randomUUID(), scorerVersionId: randomUUID() }],
      };
      expect(await client.createJudgeJobs(runId, body)).toEqual({ ids: [jobId] });
      expect((await client.listJudgeJobs(runId)).items.map((item) => item.id)).toEqual([jobId]);
      expect((await client.getJudgeJob(jobId)).state).toBe("queued");
      expect((await client.cancelJudgeJob(jobId, "Operator cancellation")).state).toBe("cancelled");
      expect((await client.getJudgeBudget()).enabled).toBe(false);
      expect(requests[0]).toEqual({ path: `/api/v1/evaluation-runs/${runId}/judge-jobs`, body });
      expect(requests[3].body).toEqual({ reason: "Operator cancellation" });
    } finally {
      server.stop(true);
    }
  });
  test("hosted reads distinguish resolved credentials and reconciled charges from execution success", async () => {
    const jobId = randomUUID();
    const runId = randomUUID();
    let settled = false;
    let exposeAuthentication = true;
    const job = () => ({
      id: jobId,
      state: "uncertain",
      chargeState: settled ? "settled" : "uncertain",
      originalChargeState: "uncertain",
      actualMicroUsd: settled ? 2500 : null,
      receipt: { actualMicroUsd: null },
      reconciliation: settled
        ? {
            jobId,
            actualMicroUsd: 2500,
            evidenceReference: "synthetic-provider-statement-42",
            reason: "Verified final charge after interrupted execution",
            createdAt: "2026-09-15T10:00:00.000Z",
          }
        : null,
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        expect(request.headers.get("authorization")).toBe(`Bearer ${key}`);
        expect(request.method).toBe("GET");
        const path = new URL(request.url).pathname;
        if (path.endsWith("/judge-budget"))
          return Response.json({
            configured: true,
            enabled: false,
            ...(exposeAuthentication
              ? {
                  authentication: {
                    status: "available",
                    method: "oidc",
                    verification: "credential_resolution",
                  },
                }
              : {}),
          });
        if (path === `/api/v1/evaluation-runs/${runId}/judge-jobs`)
          return Response.json({ items: [job()], nextCursor: null });
        if (path === `/api/v1/judge-jobs/${jobId}`) return Response.json(job());
        return new Response(null, { status: 404 });
      },
    });
    const client = createEvaluationClient({ apiKey: key, baseUrl: server.url.origin });
    try {
      const budget = await client.getJudgeBudget();
      expect(budget.authentication?.status).toBe("available");
      expect(budget.authentication?.method).toBe("oidc");
      expect(budget.authentication?.verification).toBe("credential_resolution");
      expect(budget.enabled).toBe(false);
      const original = await client.getJudgeJob(jobId);
      expect(original.reconciliation).toBeNull();
      expect(original.actualMicroUsd).toBeNull();

      settled = true;
      const updated = (await client.listJudgeJobs(runId)).items[0];
      expect(updated.chargeState).toBe("settled");
      expect(updated.originalChargeState).toBe(original.chargeState);
      expect(updated.state).toBe(original.state);
      expect(updated.receipt).toEqual(original.receipt);
      if (!updated.reconciliation) throw new Error("Settled fixture is missing its reconciliation");
      expect(updated.actualMicroUsd).toBe(updated.reconciliation.actualMicroUsd);
      expect(updated.reconciliation.evidenceReference).toBe("synthetic-provider-statement-42");
      expect(updated.reconciliation.reason).toBe(
        "Verified final charge after interrupted execution",
      );
      expect(updated.reconciliation.createdAt).toBe("2026-09-15T10:00:00.000Z");
      expect(updated.reconciliation.jobId).toBe(jobId);

      exposeAuthentication = false;
      expect((await client.getJudgeBudget()).authentication).toBeUndefined();
    } finally {
      server.stop(true);
    }
  });
  test("the judge budget reads the organization's monthly AI budget and tolerates older servers", async () => {
    const organizationBudget = {
      monthlyAllowanceUsd: "500",
      actualSpendUsd: "12.5",
      reservedUsd: "0.75",
      unresolvedUsd: "0.25",
      unresolvedCalls: 1,
      remainingUsd: "486.5",
      periodStart: "2026-10-01",
      resetsAt: "2026-11-01T00:00:00.000Z",
      paused: false,
    };
    const legacy = {
      projectId: randomUUID(),
      configured: true,
      enabled: true,
      allowanceMicroUsd: 500_000_000,
      reservedMicroUsd: 750_000,
      spentMicroUsd: 12_500_000,
      maxInFlight: 4,
      blocked: false,
    };
    const responses: object[] = [
      { ...legacy, organizationAvailableMicroUsd: 486_500_000, organizationBudget },
      { ...legacy, organizationAvailableMicroUsd: 0, organizationBudget: null },
      legacy,
    ];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        expect(new URL(request.url).pathname).toBe("/api/v1/judge-budget");
        return Response.json(responses.shift());
      },
    });
    const client = createEvaluationClient({ apiKey: key, baseUrl: server.url.origin });
    try {
      const current = await client.getJudgeBudget();
      expect(current.organizationBudget).toEqual(organizationBudget);
      expect(current.organizationBudget?.remainingUsd).toBe("486.5");
      expect(current.organizationBudget?.paused).toBe(false);
      expect(current.organizationAvailableMicroUsd).toBe(486_500_000);
      expect(current.maxInFlight).toBe(4);

      const unbudgeted = await client.getJudgeBudget();
      expect(unbudgeted.organizationBudget).toBeNull();
      expect(unbudgeted.organizationAvailableMicroUsd).toBe(0);

      const older = await client.getJudgeBudget();
      expect(older).toEqual(legacy);
      expect(older.organizationBudget).toBeUndefined();
      expect(older.organizationAvailableMicroUsd).toBeUndefined();
    } finally {
      server.stop(true);
    }
  });
  test("evaluation requests refuse credential-bearing redirects and sanitize failures", async () => {
    let redirectedHits = 0;
    const target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        redirectedHits++;
        return Response.json({});
      },
    });
    const redirect = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(key, {
          status: 307,
          headers: { Location: `http://127.0.0.1:${target.port}` },
        });
      },
    });
    const client = createEvaluationClient({
      apiKey: key,
      baseUrl: `http://127.0.0.1:${redirect.port}`,
    });
    try {
      await expect(client.checkConnection()).rejects.toThrow(
        "Hue API connection or response failed",
      );
      expect(redirectedHits).toBe(0);
    } finally {
      redirect.stop(true);
      target.stop(true);
    }
  });
  test("requests Hue refused with a short Retry-After are sent again; other failures are not", async () => {
    const seen: string[] = [];
    let replies: (() => Response)[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        seen.push(`${request.method} ${new URL(request.url).pathname} ${await request.text()}`);
        return (replies.shift() ?? (() => Response.json({ id: "synthetic" })))();
      },
    });
    const refusal = (status: number, retryAfter?: string) => () =>
      Response.json(
        { error: "refused" },
        { status, headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter } },
      );
    const client = createEvaluationClient({
      apiKey: key,
      baseUrl: `http://127.0.0.1:${server.port}`,
    });
    const exchange = async (planned: (() => Response)[], call: () => Promise<unknown>) => {
      replies = planned;
      seen.length = 0;
      const outcome = await call().then(
        (value) => ({ value, error: undefined }),
        (error: unknown) => ({ value: undefined, error }),
      );
      return { ...outcome, seen: [...seen], unused: replies.length };
    };
    try {
      const read = await exchange([refusal(503, "0"), refusal(429, "0")], () =>
        client.checkConnection(),
      );
      expect(read.value).toEqual({ id: "synthetic" });
      expect(read.seen).toEqual(Array(3).fill("GET /api/v1/projects/current "));

      // A mutation Hue refused before acting on it is sent again with the same body.
      const write = await exchange([refusal(503, "0")], () =>
        client.createDataset({ name: "Greetings", slug: "greetings" }),
      );
      expect(write.value).toEqual({ id: "synthetic" });
      expect(write.seen).toEqual(
        Array(2).fill('POST /api/v1/datasets {"name":"Greetings","slug":"greetings"}'),
      );

      // Four more attempts at most, then the refusal is the caller's error.
      const busy = await exchange(Array(6).fill(refusal(503, "0")), () => client.checkConnection());
      expect(busy.error).toBeInstanceOf(HueApiError);
      expect(busy.error).toMatchObject({ status: 503 });
      expect(busy.seen).toHaveLength(5);
      expect(busy.unused).toBe(1);

      // A zero-padded header of up to six digits is still a short wait.
      const padded = await exchange([refusal(503, "000000")], () => client.checkConnection());
      expect(padded.value).toEqual({ id: "synthetic" });
      expect(padded.seen).toHaveLength(2);

      // A longer wait is not retried here; the error carries it for the caller.
      const long = await exchange([refusal(429, "60")], () => client.checkConnection());
      expect(long.error).toMatchObject({ status: 429, retryAfterSeconds: 60 });
      expect(long.seen).toHaveLength(1);

      for (const [status, retryAfter] of [
        [503, "60"],
        [503, undefined],
        [503, "1.5"],
        [503, "\u00b2"],
        [429, "Wed, 21 Oct 2026 07:28:00 GMT"],
        [500, "0"],
        [502, "0"],
      ] as const) {
        const failed = await exchange([refusal(status, retryAfter)], () =>
          client.createDataset({ name: "Greetings", slug: "greetings" }),
        );
        expect(failed.error).toMatchObject({ status });
        expect(failed.seen).toHaveLength(1);
      }

      const started = performance.now();
      const waited = await exchange([refusal(429, "1")], () => client.checkConnection());
      expect(waited.value).toEqual({ id: "synthetic" });
      expect(performance.now() - started).toBeGreaterThanOrEqual(990);
    } finally {
      server.stop(true);
    }
  });
  test("an artifact download Hue refused with a short Retry-After is fetched again and still stops at maxBytes", async () => {
    let hits = 0;
    let sent = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        hits++;
        if (hits % 2 === 1)
          return Response.json({ error: "busy" }, { status: 503, headers: { "Retry-After": "0" } });
        // Second request of each pair: the first pair gets five bytes, the second an endless body.
        if (hits === 2) return new Response("bytes");
        const stream = new ReadableStream({
          pull(controller) {
            sent += 64 * 1024;
            controller.enqueue(new Uint8Array(64 * 1024));
          },
        });
        return new Response(stream);
      },
    });
    const client = createEvaluationClient({
      apiKey: key,
      baseUrl: `http://127.0.0.1:${server.port}`,
    });
    try {
      expect(new TextDecoder().decode(await client.downloadArtifact(randomUUID()))).toBe("bytes");
      expect(hits).toBe(2);
      await expect(client.downloadArtifact(randomUUID(), { maxBytes: 10 })).rejects.toBeInstanceOf(
        ArtifactSizeError,
      );
      expect(hits).toBe(4);
      expect(sent).toBeLessThan(25 * 1024 * 1024);
    } finally {
      server.stop(true);
    }
  });
  test("a write whose connection drops or times out is sent once and fails with HueApiError", async () => {
    // Hue may have acted on a request that got no answer, so neither failure may send it again.
    const seen: string[] = [];
    let answer: "reply" | "drop" | "hang" = "reply";
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      seen.push(`${request.method} ${request.url} ${body}`);
      if (answer === "drop") request.socket.destroy();
      else if (answer === "reply") response.end("{}");
    });
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    const client = createEvaluationClient({
      apiKey: key,
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      timeoutMillis: 200,
    });
    const write = 'POST /api/v1/datasets {"name":"Greetings","slug":"greetings"}';
    const failure = async () => {
      const error = await client.createDataset({ name: "Greetings", slug: "greetings" }).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(HueApiError);
      expect((error as HueApiError).status).toBeUndefined();
    };
    try {
      answer = "drop";
      await failure();
      expect(seen).toEqual([write]);

      // A connection kept alive from an earlier answer is where HTTP clients tend to resend.
      seen.length = 0;
      answer = "reply";
      await client.checkConnection();
      answer = "drop";
      await failure();
      expect(seen).toEqual(["GET /api/v1/projects/current ", write]);

      seen.length = 0;
      answer = "hang";
      await failure();
      expect(seen).toEqual([write]);
    } finally {
      server.closeAllConnections();
      await new Promise((closed) => server.close(closed));
    }
  });
  test("public dataset/scorer registry methods preserve null and revision", async () => {
    const f = fixture();
    try {
      const dataset = await f.client.createDataset({ name: "test", slug: "test" });
      const added = await f.client.addCase(dataset.versions[0].id, {
        expectedRevision: 1,
        externalKey: "null",
        inputs: null,
        expected: null,
      });
      expect(added.version.revision).toBe(2);
      expect(f.requests.at(-1)!.body).toHaveProperty("expected", null);
      expect(
        (await f.client.freezeDatasetVersion(dataset.versions[0].id, 2)).frozenAt,
      ).toBeTruthy();
      const scorer = await f.client.createScorer({ name: "Exact", slug: "exact" });
      expect(
        (await f.client.publishScorerVersion(scorer.id, builtins.exactMatch())).definition,
      ).toEqual(builtins.exactMatch());
      // An older compatible v1 response does not promise its owning evaluator ID.
      expect(
        (await f.client.publishEvaluatorVersion(scorer.id, builtins.exactMatch())).evaluatorId,
      ).toBeUndefined();
      expect(() => f.client.getExperiment("../../secret")).toThrow("UUID");
      await expect(
        f.client.addCase(dataset.versions[0].id, {
          expectedRevision: 1,
          externalKey: "nan",
          inputs: NaN,
        }),
      ).rejects.toThrow("JSON");
      let expanded: JsonValue = { value: true };
      // About 196,000 JSON values once each shared reference is expanded, past Hue's 100,000.
      for (let depth = 0; depth < 16; depth++) expanded = [expanded, expanded];
      const requestCount = f.requests.length;
      await expect(
        f.client.addCase(dataset.versions[0].id, {
          expectedRevision: 1,
          externalKey: "expanded-shared-graph",
          inputs: expanded,
        }),
      ).rejects.toThrow("depth/node limits");
      expect(f.requests).toHaveLength(requestCount);
    } finally {
      f.server.stop(true);
    }
  });
  test("tags travel by name on creates, list filters, updates and the tag list", async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const id = randomUUID();
    const tag = { id: randomUUID(), name: "Billing", color: "blue" as const };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        expect(request.headers.get("authorization")).toBe(`Bearer ${key}`);
        const url = new URL(request.url);
        const body = request.method === "GET" ? undefined : await request.json();
        requests.push({
          method: request.method,
          path: `${url.pathname.replace("/api/v1", "")}${url.search}`,
          body,
        });
        if (url.pathname === "/api/v1/tags") return Response.json({ items: [tag] });
        if (request.method === "GET") return Response.json({ items: [], nextCursor: null });
        return Response.json({
          id,
          evaluationRunId: randomUUID(),
          name: "Nightly",
          tags: [tag],
          evalSetTags: [],
          versions: [],
        });
      },
    });
    const client = createEvaluationClient({
      apiKey: key,
      baseUrl: `http://127.0.0.1:${server.port}`,
    });
    try {
      await client.createDataset({ name: "Refunds", slug: "refunds", tags: ["Billing"] });
      await client.createEvaluator({ name: "Exact", slug: "exact", tags: ["Billing"] });
      await client.listEvalSets({ tags: ["Billing", "Voice"] });
      await client.listScorers({ limit: 5, tags: ["Billing"] });
      await client.updateEvalSet(id, { tags: [] });
      await client.updateScorer(id, { name: "Exact match", tags: ["Billing"] });
      await client.createRun({
        idempotencyKey: "key",
        name: "Nightly",
        evalSetVersionId: id,
        evaluatorVersionIds: [id],
        config: {},
        tags: ["Nightly"],
      });
      expect((await client.updateRun(id, { tags: ["Billing"] })).tags).toEqual([tag]);
      expect((await client.listTags()).items).toEqual([tag]);
      expect(() => client.updateDataset(id, { tags: "Billing" as unknown as string[] })).toThrow(
        "tags must be a list of tag names",
      );
      expect(requests).toEqual([
        {
          method: "POST",
          path: "/datasets",
          body: { name: "Refunds", slug: "refunds", tags: ["Billing"] },
        },
        {
          method: "POST",
          path: "/scorers",
          body: { name: "Exact", slug: "exact", tags: ["Billing"] },
        },
        { method: "GET", path: "/datasets?tag=Billing&tag=Voice", body: undefined },
        { method: "GET", path: "/scorers?limit=5&tag=Billing", body: undefined },
        { method: "PATCH", path: `/datasets/${id}`, body: { tags: [] } },
        {
          method: "PATCH",
          path: `/scorers/${id}`,
          body: { name: "Exact match", tags: ["Billing"] },
        },
        {
          method: "POST",
          path: "/experiments",
          body: {
            idempotencyKey: "key",
            name: "Nightly",
            evalSetVersionId: id,
            evaluatorVersionIds: [id],
            config: {},
            tags: ["Nightly"],
          },
        },
        { method: "PATCH", path: `/experiments/${id}`, body: { tags: ["Billing"] } },
        { method: "GET", path: "/tags", body: undefined },
      ]);
    } finally {
      server.stop(true);
    }
  });
  test("product registry methods keep v1 paths and leave customer fields untouched", async () => {
    const setId = randomUUID();
    const setVersionId = randomUUID();
    const caseId = randomUUID();
    const evaluatorId = randomUUID();
    const evaluatorVersionId = randomUUID();
    const paths: string[] = [];
    const setVersion = {
      id: setVersionId,
      datasetId: setId,
      version: 1,
      revision: 1,
      frozenAt: null,
      contentDigest: null,
    };
    const set = { id: setId, name: "Set", slug: "set", versions: [setVersion] };
    const evalCase = {
      id: caseId,
      datasetVersionId: setVersionId,
      externalKey: "one",
      inputs: { datasetId: "customer-input" },
      metadata: { scorerId: "customer-metadata" },
    };
    const evaluatorVersion = {
      id: evaluatorVersionId,
      scorerId: evaluatorId,
      contentDigest: digest,
      definition: { ...builtins.exactMatch(), scorerId: "customer-definition" },
    };
    const evaluator = {
      id: evaluatorId,
      name: "Exact",
      slug: "exact",
      versions: [evaluatorVersion],
    };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        expect(request.headers.get("authorization")).toBe(`Bearer ${key}`);
        const path = new URL(request.url).pathname.replace("/api/v1", "");
        paths.push(`${request.method} ${path}`);
        if (path === "/datasets")
          return Response.json(request.method === "GET" ? { items: [set], nextCursor: null } : set);
        if (path === `/datasets/${setId}`) return Response.json(set);
        if (path === `/datasets/${setId}/versions`) return Response.json(setVersion);
        if (path === `/dataset-versions/${setVersionId}`) return Response.json(setVersion);
        if (path === `/dataset-versions/${setVersionId}/cases`)
          return Response.json(
            request.method === "GET"
              ? { items: [evalCase], nextCursor: null }
              : { item: evalCase, version: setVersion },
          );
        if (path === `/dataset-versions/${setVersionId}/freeze`)
          return Response.json({ ...setVersion, frozenAt: new Date().toISOString() });
        if (path === "/scorers")
          return Response.json(
            request.method === "GET" ? { items: [evaluator], nextCursor: null } : evaluator,
          );
        if (path === `/scorers/${evaluatorId}`) return Response.json(evaluator);
        if (path === `/scorers/${evaluatorId}/versions`) return Response.json(evaluatorVersion);
        if (path === `/scorer-versions/${evaluatorVersionId}`)
          return Response.json(evaluatorVersion);
        return new Response(null, { status: 404 });
      },
    });
    const client = createEvaluationClient({
      apiKey: key,
      baseUrl: `http://127.0.0.1:${server.port}`,
    });
    try {
      expect((await client.createEvalSet({ name: "Set", slug: "set" })).versions[0].evalSetId).toBe(
        setId,
      );
      expect((await client.getEvalSet(setId)).versions[0].evalSetId).toBe(setId);
      expect((await client.listEvalSets()).items[0].id).toBe(setId);
      expect((await client.createEvalSetVersion(setId)).evalSetId).toBe(setId);
      expect((await client.getEvalSetVersion(setVersionId)).evalSetId).toBe(setId);
      const listedCase = (await client.listEvalSetCases(setVersionId)).items[0];
      expect(listedCase.evalSetVersionId).toBe(setVersionId);
      expect(listedCase.inputs).toEqual({ datasetId: "customer-input" });
      const added = await client.addEvalSetCase(setVersionId, {
        expectedRevision: 1,
        externalKey: "one",
        inputs: { datasetId: "customer-input" },
      });
      expect(added.item.evalSetVersionId).toBe(setVersionId);
      expect(added.version.evalSetId).toBe(setId);
      expect((await client.freezeEvalSetVersion(setVersionId, 1)).frozenAt).toBeTruthy();
      expect((await client.createEvaluator({ name: "Exact", slug: "exact" })).id).toBe(evaluatorId);
      expect((await client.getEvaluator(evaluatorId)).versions?.[0].evaluatorId).toBe(evaluatorId);
      expect((await client.listEvaluators()).items[0].id).toBe(evaluatorId);
      const published = await client.publishEvaluatorVersion(evaluatorId, builtins.exactMatch());
      expect(published.evaluatorId).toBe(evaluatorId);
      expect(published.definition).toHaveProperty("scorerId", "customer-definition");
      expect((await client.getEvaluatorVersion(evaluatorVersionId)).evaluatorId).toBe(evaluatorId);
      expect(
        paths.every((path) => !path.includes("eval-sets") && !path.includes("evaluators")),
      ).toBe(true);
    } finally {
      server.stop(true);
    }
  });
  test("product run and scoring methods keep v1 paths and distinct IDs", async () => {
    const runId = randomUUID();
    const scoringId = randomUUID();
    const evalSetVersionId = randomUUID();
    const evaluatorId = randomUUID();
    const evaluatorVersionId = randomUUID();
    const caseId = randomUUID();
    const itemId = randomUUID();
    const subjectId = randomUUID();
    const resultId = randomUUID();
    const executionId = randomUUID();
    const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
    const scoring = {
      id: scoringId,
      name: "Scoring",
      scorerVersions: [
        {
          id: evaluatorVersionId,
          scorerId: evaluatorId,
          contentDigest: digest,
          definition: { scorerId: "customer-definition" },
        },
      ],
      itemCount: 1,
      scores: { scored: 0, error: 0, skipped: 0, pending: 1 },
    };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        expect(request.headers.get("authorization")).toBe(`Bearer ${key}`);
        const path = new URL(request.url).pathname.replace("/api/v1", "");
        const body =
          request.method === "GET" ? {} : ((await request.json()) as Record<string, unknown>);
        calls.push({ method: request.method, path, body });
        if (path === "/experiments")
          return Response.json({ id: runId, evaluationRunId: scoringId });
        if (path === `/experiments/${runId}`)
          return Response.json({
            id: runId,
            name: "Run",
            datasetVersionId: evalSetVersionId,
            config: { experimentId: "customer-config" },
            evaluation: scoring,
          });
        if (path === `/experiments/${runId}/items`)
          return Response.json({
            items: [{ id: itemId, externalKey: "one", execution: null }],
            nextCursor: null,
          });
        if (path === `/experiments/${runId}/items/${caseId}`)
          return Response.json({
            id: caseId,
            datasetVersionId: evalSetVersionId,
            inputs: { datasetVersionId: "customer-input" },
            metadata: {},
          });
        if (
          path === `/experiments/${runId}/items/${caseId}/start` ||
          path === `/experiment-executions/${executionId}`
        )
          return Response.json({
            id: executionId,
            state: "started",
            attempt: 1,
            traceExternalId: null,
          });
        if (path === `/experiment-executions/${executionId}/complete`)
          return Response.json({
            executionId,
            subjectId,
            traceSnapshotId: null,
            evaluationItemId: itemId,
          });
        if (path === `/experiments/${runId}/finish`)
          return Response.json({ id: runId, finishedAt: new Date().toISOString() });
        if (path === "/evaluation-runs")
          return Response.json(
            request.method === "GET"
              ? {
                  items: [{ id: scoringId, experimentId: runId, name: "Scoring" }],
                  nextCursor: null,
                }
              : { id: scoringId },
          );
        if (path === `/evaluation-runs/${scoringId}`) return Response.json(scoring);
        if (path === `/evaluation-runs/${scoringId}/items`)
          return Response.json({ items: [{ id: itemId, subjectId }], nextCursor: null });
        if (path === `/evaluation-runs/${scoringId}/results`)
          return Response.json(
            request.method === "GET"
              ? {
                  items: [{ id: resultId, itemId, scorerVersionId: evaluatorVersionId }],
                  nextCursor: null,
                }
              : { ids: [resultId] },
          );
        if (path === `/evaluation-results/${resultId}`)
          return Response.json({
            id: resultId,
            itemId,
            runId: scoringId,
            scorerVersionId: evaluatorVersionId,
            state: "scored",
            metrics: [],
            explanation: null,
            evidence: { runId: "customer-evidence" },
            error: null,
            sourceDigest: null,
          });
        if (path === `/evaluation-subjects/${subjectId}`)
          return Response.json({
            id: subjectId,
            experimentId: runId,
            datasetVersionId: evalSetVersionId,
            inputs: { experimentId: "customer-subject" },
          });
        return new Response(null, { status: 404 });
      },
    });
    const client = createEvaluationClient({
      apiKey: key,
      baseUrl: `http://127.0.0.1:${server.port}`,
    });
    try {
      expect(
        (
          await client.createRun({
            idempotencyKey: randomUUID(),
            name: "Run",
            evalSetVersionId,
            evaluatorVersionIds: [evaluatorVersionId],
            config: { experimentId: "customer-config" },
          })
        ).scoringId,
      ).toBe(scoringId);
      expect(calls.at(-1)?.body).toMatchObject({
        evalSetVersionId,
        evaluatorVersionIds: [evaluatorVersionId],
        config: { experimentId: "customer-config" },
      });
      const run = await client.getRun(runId);
      expect(run.evalSetVersionId).toBe(evalSetVersionId);
      expect(run.scoring.evaluatorVersions[0].evaluatorId).toBe(evaluatorId);
      expect(run.config).toEqual({ experimentId: "customer-config" });
      expect((await client.listRunItems(runId)).items[0].id).toBe(itemId);
      expect((await client.getRunCase(runId, caseId)).inputs).toEqual({
        datasetVersionId: "customer-input",
      });
      expect(
        (await client.startRunExecution(runId, caseId, { idempotencyKey: randomUUID() })).id,
      ).toBe(executionId);
      expect((await client.getRunExecution(executionId)).id).toBe(executionId);
      expect(
        (
          await client.completeRunExecution(executionId, {
            idempotencyKey: randomUUID(),
            state: "succeeded",
          })
        ).subjectId,
      ).toBe(subjectId);
      expect((await client.finishRun(runId, randomUUID())).id).toBe(runId);
      expect(
        (
          await client.createScoring({
            idempotencyKey: randomUUID(),
            name: "Scoring",
            subjectIds: [subjectId],
            evaluatorVersionIds: [evaluatorVersionId],
          })
        ).id,
      ).toBe(scoringId);
      expect(calls.at(-1)?.body).toHaveProperty("evaluatorVersionIds", [evaluatorVersionId]);
      expect((await client.getScoring(scoringId)).evaluatorVersions[0].evaluatorId).toBe(
        evaluatorId,
      );
      expect((await client.listScorings()).items[0].runId).toBe(runId);
      expect((await client.listScoringItems(scoringId)).items[0].subjectId).toBe(subjectId);
      expect((await client.getScoringSubject(subjectId)).runId).toBe(runId);
      expect(
        (
          await client.submitScoringResults(scoringId, {
            idempotencyKey: randomUUID(),
            results: [
              {
                evaluationItemId: itemId,
                evaluatorVersionId,
                state: "scored",
                metrics: [],
                evidence: { scorerVersionId: "customer-evidence" },
              },
            ],
          })
        ).ids,
      ).toEqual([resultId]);
      expect(calls.at(-1)?.body).toHaveProperty("results.0.evaluatorVersionId", evaluatorVersionId);
      expect((await client.listScoringResults(scoringId)).items[0].evaluatorVersionId).toBe(
        evaluatorVersionId,
      );
      const stored = await client.getScoringResult(resultId);
      expect(stored.scoringId).toBe(scoringId);
      expect(stored.evidence).toEqual({ runId: "customer-evidence" });
      expect(
        calls.every(({ path }) => !path.includes("/runs") && !path.includes("/scorings")),
      ).toBe(true);
    } finally {
      server.stop(true);
    }
  });
  test("two configurations complete and rescore frozen subjects without invoking targets", async () => {
    const f = fixture();
    let calls = 0;
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "eval-test",
      captureContent: true,
    });
    try {
      const reports = [];
      for (const suffix of ["", "!"]) {
        const exp = f.create({ suffix });
        reports.push(
          await runExperiment({
            client: f.client,
            hue,
            experimentId: exp.id,
            checkpointDirectory: await directory(),
            persistResultContent: true,
            traceEvidence: { mode: "required" },
            concurrency: 2,
            target: (input, { config }) => {
              calls++;
              return input === null ? null : `answer${(config as { suffix: string }).suffix}`;
            },
          }),
        );
      }
      expect(calls).toBe(4);
      expect(f.results.length).toBe(8);
      expect(
        f.results.some((result) => result.state === "scored" && result.metrics[0].passed === false),
      ).toBe(true);
      const run = await f.client.createEvaluationRun({
        idempotencyKey: randomUUID(),
        name: "Rescore",
        subjectIds: reports[0].subjectIds,
        scorerVersionIds: [f.versions[0].id],
      });
      await rescore({
        client: f.client,
        runId: run.id,
        checkpointDirectory: await directory(),
        persistResultContent: true,
      });
      expect(calls).toBe(4);
      expect(f.results.length).toBe(10);
      expect(
        [...f.subjects.values()].filter((subject) => subject.output === null && subject.hasOutput),
      ).toHaveLength(2);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  test("resume defers old checkpoint placeholders for both experiments and rescores without rerunning targets", async () => {
    const f = fixture();
    const deferred = version({
      kind: "world_outcome",
      entry: "hue.conversion_outcome.v1",
      metrics: [],
    });
    f.versions.push(deferred);
    const exp = f.create();
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "upgrade-resume",
      captureContent: false,
    });
    let calls = 0;
    const options = {
      concurrency: 1,
      client: f.client,
      hue,
      experimentId: exp.id,
      checkpointDirectory: await directory(),
      persistResultContent: true,
      traceEvidence: { mode: "required" as const },
      target: () => {
        calls++;
        return "answer";
      },
    };
    async function seedOldPlaceholder(dir: string, prefix: string) {
      const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
      const store = await CheckpointStore.acquire(dir, manifest.value.identity);
      try {
        const name = (await readdir(dir))
          .find((name) => name.startsWith(prefix) && name.endsWith(".json"))!
          .slice(0, -5);
        const saved = (await store.read<{
          scores: {
            key: string;
            payload: {
              scorerVersionId: string;
              evaluationItemId?: string;
              state: string;
              explanation: string;
            };
          }[];
        }>(name))!;
        saved.scores.push({
          key: randomUUID(),
          payload: {
            scorerVersionId: deferred.id,
            evaluationItemId: saved.scores[0]!.payload.evaluationItemId,
            state: "skipped",
            explanation: "Old SDK placeholder",
          },
        });
        await store.write(name, saved);
      } finally {
        await store.release();
      }
    }
    try {
      f.failResult();
      await expect(runExperiment(options)).rejects.toBeInstanceOf(HueApiError);
      expect(calls).toBe(1);
      await seedOldPlaceholder(options.checkpointDirectory, "case-");
      const report = await runExperiment(options);
      expect(calls).toBe(2);
      expect(report.deferredScorerVersionIds).toEqual([deferred.id]);
      expect(report.resultIds).toHaveLength(4);
      await runExperiment(options);
      expect(calls).toBe(2);
      const run = await f.client.createEvaluationRun({
        idempotencyKey: randomUUID(),
        name: "Resume",
        subjectIds: report.subjectIds,
        scorerVersionIds: f.versions.map((pin) => pin.id),
      });
      const rescoring = {
        client: f.client,
        runId: run.id,
        checkpointDirectory: await directory(),
        persistResultContent: true,
      };
      f.failResult();
      await expect(rescore(rescoring)).rejects.toBeInstanceOf(HueApiError);
      await seedOldPlaceholder(rescoring.checkpointDirectory, "item-");
      const rescored = await rescore(rescoring);
      expect(rescored.deferredScorerVersionIds).toEqual([deferred.id]);
      expect(rescored.resultIds).toHaveLength(4);
      expect(calls).toBe(2);
      const uploaded = f.requests
        .filter((request) => request.path.endsWith("/results") && request.body.results)
        .flatMap((request) => (request.body as { results: Result[] }).results);
      expect(uploaded.every((score) => score.scorerVersionId !== deferred.id)).toBe(true);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  test("completion and score upload retries reuse saved outcomes, receipts and keys", async () => {
    const f = fixture();
    const exp = f.create();
    let calls = 0;
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "resume",
      captureContent: false,
    });
    const options = {
      concurrency: 1,
      client: f.client,
      hue,
      experimentId: exp.id,
      checkpointDirectory: await directory(),
      persistResultContent: true,
      traceEvidence: { mode: "required" as const },
      target: () => {
        calls++;
        return "answer";
      },
    };
    try {
      f.failComplete();
      await expect(runExperiment(options)).rejects.toBeInstanceOf(HueApiError);
      expect(calls).toBe(1);
      f.failResult();
      await expect(runExperiment(options)).rejects.toBeInstanceOf(HueApiError);
      expect(calls).toBe(1);
      const report = await runExperiment(options);
      expect(calls).toBe(2);
      expect(report.resultIds).toHaveLength(4);
      await runExperiment(options);
      expect(calls).toBe(2);
      expect(f.results).toHaveLength(4);
      const completions = f.requests.filter((request) => request.path.endsWith("/complete"));
      expect(completions[0].body).toEqual(completions[1].body);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  test("a fresh checkpoint recovers an already-finished experiment", async () => {
    const f = fixture();
    const exp = f.create();
    let calls = 0;
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "recover-finished",
      captureContent: false,
    });
    const options = {
      concurrency: 1,
      client: f.client,
      hue,
      experimentId: exp.id,
      checkpointDirectory: await directory(),
      persistResultContent: true,
      traceEvidence: { mode: "required" as const },
      target: () => {
        calls++;
        return "answer";
      },
    };
    try {
      const original = await runExperiment(options);
      const recovered = await runExperiment({ ...options, checkpointDirectory: await directory() });
      expect(recovered).toEqual(original);
      expect(calls).toBe(f.cases.length);
      expect(f.requests.filter(({ path }) => path.endsWith("/finish"))).toHaveLength(1);
      expect(f.results).toHaveLength(original.resultIds.length);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  test("shared object graphs survive completion retries without replaying targets", async () => {
    const f = fixture();
    const shared = { values: [1, null, false] };
    const output = { first: shared, second: [shared, shared.values] };
    for (const item of f.cases) item.expected = output;
    const exp = f.create();
    let calls = 0;
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "shared-output",
      captureContent: false,
    });
    const options = {
      concurrency: 1,
      client: f.client,
      hue,
      experimentId: exp.id,
      checkpointDirectory: await directory(),
      persistResultContent: true,
      traceEvidence: { mode: "required" as const },
      target: () => {
        calls++;
        return output;
      },
    };
    try {
      f.failComplete();
      await expect(runExperiment(options)).rejects.toBeInstanceOf(HueApiError);
      expect(calls).toBe(1);
      const report = await runExperiment(options);
      expect(report.subjectIds).toHaveLength(2);
      expect(calls).toBe(2);
      for (const subject of f.subjects.values()) expect(subject.output).toEqual(output);
      expect(f.results.filter((result) => result.scorerVersionId === f.versions[0].id)).toEqual([
        expect.objectContaining({
          state: "scored",
          metrics: [{ name: "match", value: true, passed: true }],
        }),
        expect.objectContaining({
          state: "scored",
          metrics: [{ name: "match", value: true, passed: true }],
        }),
      ]);
      await runExperiment(options);
      expect(calls).toBe(2);
      expect(f.results).toHaveLength(4);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  test("rescore rejects truncated frozen items before scoring or uploads and can retry", async () => {
    const f = fixture();
    let scorerCalls = 0;
    const custom = defineLocalScorer({
      source: "count-rescore-invocations",
      entrypoint: "score",
      metrics: [{ name: "ok", type: "boolean" }],
      score: () => {
        scorerCalls++;
        return { state: "scored", metrics: [{ name: "ok", value: true }] };
      },
    });
    const local = version(custom.definition);
    f.versions.push(local);
    const exp = f.create();
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "rescore-items",
      captureContent: false,
    });
    try {
      const report = await runExperiment({
        client: f.client,
        hue,
        experimentId: exp.id,
        checkpointDirectory: await directory(),
        persistResultContent: true,
        traceEvidence: { mode: "required" },
        scorers: [custom],
        target: () => "answer",
      });
      const run = await f.client.createEvaluationRun({
        idempotencyKey: randomUUID(),
        name: "Truncated items",
        subjectIds: report.subjectIds,
        scorerVersionIds: [local.id],
      });
      const dir = await directory();
      const options = {
        client: f.client,
        runId: run.id,
        checkpointDirectory: dir,
        persistResultContent: true,
        scorers: [custom],
      };
      scorerCalls = 0;
      const priorResults = f.results.length;
      f.truncateItemPage();
      await expect(rescore(options)).rejects.toThrow("Frozen evaluation run item count differs");
      expect(scorerCalls).toBe(0);
      expect(f.results).toHaveLength(priorResults);
      expect(await readdir(dir)).toEqual([]);
      const rescored = await rescore(options);
      expect(rescored.subjectIds).toHaveLength(2);
      expect(rescored.resultIds).toHaveLength(2);
      expect(scorerCalls).toBe(2);
      await rescore(options);
      expect(scorerCalls).toBe(2);
      expect(f.results).toHaveLength(priorResults + 2);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  test("metadata-only policy omits output on disk/API and skips historical unavailable evidence", async () => {
    const f = fixture();
    const exp = f.create();
    const dir = await directory();
    const custom = defineLocalScorer({
      source: "privacy-scorer",
      entrypoint: "score",
      metrics: [{ name: "ok", type: "boolean" }],
      score: () => ({
        state: "scored",
        metrics: [{ name: "ok", value: true }],
        explanation: "secret-output",
        evidence: "secret-output",
      }),
    });
    f.versions.push(version(custom.definition));
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "private",
      captureContent: false,
    });
    try {
      const report = await runExperiment({
        client: f.client,
        hue,
        experimentId: exp.id,
        checkpointDirectory: dir,
        persistResultContent: false,
        traceEvidence: { mode: "required" },
        scorers: [custom],
        target: () => "secret-output",
      });
      expect(
        [...f.subjects.values()].every((subject) => !subject.hasOutput && !("output" in subject)),
      ).toBe(true);
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        expect((await stat(join(dir, entry.name))).mode & 0o077).toBe(0);
        if (entry.isFile())
          expect(await readFile(join(dir, entry.name), "utf8")).not.toContain("secret-output");
      }
      expect(f.wire.join()).not.toContain("secret-input");
      expect(f.wire.join()).not.toContain("secret-output");
      expect(
        JSON.stringify(
          f.requests.filter(
            (request) => request.path.endsWith("/complete") || request.path.endsWith("/results"),
          ),
        ),
      ).not.toContain("secret-output");
      const run = await f.client.createEvaluationRun({
        idempotencyKey: randomUUID(),
        name: "Unavailable",
        subjectIds: report.subjectIds,
        scorerVersionIds: [f.versions[0].id],
      });
      await rescore({
        client: f.client,
        runId: run.id,
        checkpointDirectory: await directory(),
        persistResultContent: false,
      });
      expect(
        f.results
          .slice(-2)
          .every((score) => score.state === "skipped" && score.explanation.includes("unavailable")),
      ).toBe(true);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  test("an output over the case bounds fails that case only, with a clear error", async () => {
    for (const persistResultContent of [true, false]) {
      const f = fixture();
      const exp = f.create();
      const hue = createHue({
        apiKey: key,
        baseUrl: f.baseUrl,
        serviceName: "oversized-output",
        captureContent: false,
      });
      const calls: string[] = [];
      try {
        const report = await runExperiment({
          client: f.client,
          hue,
          experimentId: exp.id,
          checkpointDirectory: await directory(),
          persistResultContent,
          traceEvidence: { mode: "required" },
          target: (_inputs, context) => {
            calls.push(context.item.externalKey);
            // One byte past 1 MiB of JSON for the first case; exactly 1 MiB for the second.
            return "x".repeat(context.item.externalKey === "text" ? 1_048_575 : 1_048_574);
          },
        });
        // The run finished: both cases were run and completed, the oversized one as an error.
        expect(calls.sort()).toEqual(["null", "text"]);
        expect(report.subjectIds).toHaveLength(2);
        const completions = f.requests.filter((request) => request.path.endsWith("/complete"));
        const byCase = (externalKey: string) => {
          const caseId = f.cases.find((item) => item.externalKey === externalKey)!.id;
          const execution = [...f.executions.values()].find(
            (item) => item.caseId === caseId && item.experimentId === exp.id,
          )!;
          return completions.find((request) => request.path.includes(execution.id))!.body;
        };
        const oversized = byCase("text");
        expect(oversized.state).toBe("error");
        expect(oversized).not.toHaveProperty("output");
        expect(oversized.error).toEqual({
          type: "OutputTooLarge",
          ...(persistResultContent
            ? {
                message:
                  "The output is larger than 1,048,576 bytes of JSON, the most Hue stores for one case; return a large result as a generated file",
              }
            : {}),
        });
        expect(byCase("null").state).toBe("succeeded");
        expect(
          f.requests.some((request) => request.path.endsWith(`/experiments/${exp.id}/finish`)),
        ).toBe(true);
      } finally {
        await hue.shutdown();
        f.server.stop(true);
      }
    }
  });

  test("too many or too deeply nested output values fail that case with the structure limit", async () => {
    const f = fixture();
    const exp = f.create();
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "deep-output",
      captureContent: false,
    });
    try {
      let deep: JsonValue = "leaf";
      for (let level = 0; level < 40; level++) deep = [deep];
      await runExperiment({
        client: f.client,
        hue,
        experimentId: exp.id,
        checkpointDirectory: await directory(),
        persistResultContent: true,
        traceEvidence: { mode: "required" },
        target: (_inputs, context) =>
          context.item.externalKey === "text" ? deep : Array.from({ length: 5 }, (_, i) => i),
      });
      const errors = f.requests
        .filter((request) => request.path.endsWith("/complete"))
        .map((request) => request.body.error)
        .filter(Boolean);
      expect(errors).toEqual([
        {
          type: "OutputTooLarge",
          message:
            "The output has more than 100,000 JSON values or nests deeper than 32 levels, the most Hue stores for one case",
        },
      ]);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });

  test("uncertain starts and serialization failures never invoke a target on resume", async () => {
    const f = fixture();
    const exp = f.create();
    let calls = 0;
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "uncertain",
      captureContent: false,
    });
    const options = {
      concurrency: 1,
      client: f.client,
      hue,
      experimentId: exp.id,
      checkpointDirectory: await directory(),
      persistResultContent: true,
      traceEvidence: { mode: "required" as const },
      target: () => {
        calls++;
        return NaN;
      },
    };
    // A case's unserializable output is its own failure: the case beside it still runs, and
    // both are reported; on resume neither invokes its target again.
    const everyCaseUnserializable = async (run: Promise<unknown>) => {
      const error = await run.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toHaveLength(2);
      for (const nested of (error as AggregateError).errors)
        expect(nested).toBeInstanceOf(OutcomeSerializationError);
    };
    try {
      await everyCaseUnserializable(runExperiment(options));
      await everyCaseUnserializable(runExperiment(options));
      expect(calls).toBe(2);
      const cyclic: Record<string, JsonValue> = {};
      cyclic.self = cyclic;
      const cycleOptions = {
        ...options,
        experimentId: f.create().id,
        checkpointDirectory: await directory(),
        target: () => {
          calls++;
          return cyclic;
        },
      };
      await everyCaseUnserializable(runExperiment(cycleOptions));
      await everyCaseUnserializable(runExperiment(cycleOptions));
      expect(calls).toBe(4);
      const other = {
        ...options,
        experimentId: f.create().id,
        checkpointDirectory: await directory(),
      };
      // A start Hue refused is systemic: no further case starts. On resume the first case's
      // start is uncertain and refused; the second, never started, runs and fails its own way.
      f.failStart();
      await expect(runExperiment(other)).rejects.toBeInstanceOf(HueApiError);
      expect(calls).toBe(4);
      const resumed = await runExperiment(other).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(resumed).toBeInstanceOf(AggregateError);
      expect((resumed as AggregateError).errors[0]).toBeInstanceOf(UncertainExecutionError);
      expect((resumed as AggregateError).errors[1]).toBeInstanceOf(OutcomeSerializationError);
      expect(calls).toBe(5);
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  });
  /** A run in another process that dies with both of `f`'s cases running: each case marks its
   * start, then waits forever, so the checkpoint directory is left locked by a dead owner. The
   * first case answers alone, the second pins a World. */
  async function crashedRun(f: ReturnType<typeof fixture>) {
    const [direct, world] = f.cases as [ExperimentCase, ExperimentCase];
    world.environmentVersionId = randomUUID();
    const exp = f.create();
    const checkpointDirectory = await directory();
    const markers = await directory();
    const script = join(markers, "crashing-run.ts");
    // The modules as this file resolves them: the source here, the installed package under the
    // package verifier, which rewrites these specifiers.
    const sdk = import.meta.resolve("../src/index.js");
    const evals = import.meta.resolve("../src/evals.js");
    await writeFile(
      script,
      `import { writeFileSync } from "node:fs";
import { createHue } from ${JSON.stringify(sdk)};
import { createEvaluationClient, runExperiment } from ${JSON.stringify(evals)};
const [baseUrl, experimentId, checkpointDirectory, markers] = process.argv.slice(2);
await runExperiment({
  client: createEvaluationClient({ apiKey: ${JSON.stringify(key)}, baseUrl, maxAttempts: 1 }),
  hue: createHue({ apiKey: ${JSON.stringify(key)}, baseUrl, serviceName: "crash", captureContent: false }),
  experimentId,
  checkpointDirectory,
  persistResultContent: true,
  traceEvidence: { mode: "required" },
  concurrency: 2,
  target: (_inputs, context) => {
    writeFileSync(markers + "/" + context.item.id, "");
    return new Promise(() => {});
  },
});
`,
    );
    const child = spawn(
      process.execPath,
      [script, f.baseUrl, exp.id, checkpointDirectory, markers],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let childErrors = "";
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (childErrors += chunk));
    try {
      const deadline = Date.now() + 30_000;
      while (!f.cases.every((item) => existsSync(join(markers, item.id)))) {
        if (Date.now() > deadline || child.exitCode !== null)
          throw new Error(`The crashing run never started its cases: ${childErrors.trim()}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      child.kill("SIGKILL");
    }
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const startsOf = (caseId: string) =>
      f.requests.filter((r) => r.path === `/experiments/${exp.id}/items/${caseId}/start`);
    expect(startsOf(world.id)).toHaveLength(1);
    expect(startsOf(direct.id)).toHaveLength(1);
    return { exp, checkpointDirectory, direct, world, startsOf };
  }
  /** Resumes a crashed run with the World-only predicate, collecting the cases whose target ran. */
  function recovery(f: ReturnType<typeof fixture>, run: Awaited<ReturnType<typeof crashedRun>>) {
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "recover",
      captureContent: false,
    });
    const targets: string[] = [];
    const recover = () =>
      runExperiment({
        client: f.client,
        hue,
        experimentId: run.exp.id,
        checkpointDirectory: run.checkpointDirectory,
        persistResultContent: true,
        traceEvidence: { mode: "required" },
        concurrency: 1,
        // Explicit opt-in remains available to callers that accept a new World attempt.
        rerunCrashedCases: (item) => Boolean(item.environmentVersionId),
        target: (_inputs, context) => {
          targets.push(context.item.id);
          return "recovered";
        },
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
    return { hue, targets, recover };
  }
  /** The World case ran again as a new attempt after its dead one; the direct case did not run
   * and is reported uncertain, as a resume without the option reports both. */
  function expectWorldRerun(
    f: ReturnType<typeof fixture>,
    run: Awaited<ReturnType<typeof crashedRun>>,
    targets: string[],
    resumed: unknown,
  ) {
    expect(targets).toEqual([run.world.id]);
    const retried = run.startsOf(run.world.id);
    expect(retried).toHaveLength(2);
    expect(retried[1]!.body.previousExecutionId).toBe(
      [...f.executions.values()].find((execution) => execution.caseId === run.world.id)!.id,
    );
    expect(run.startsOf(run.direct.id)).toHaveLength(1);
    const failures = resumed instanceof AggregateError ? resumed.errors : [resumed];
    expect(failures).toHaveLength(1);
    expect(failures[0]).toBeInstanceOf(UncertainExecutionError);
    expect((failures[0] as UncertainExecutionError).caseId).toBe(run.direct.id);
  }
  test("a reclaimed checkpoint reruns a crashed World case as a fresh attempt and keeps a crashed direct case uncertain", async () => {
    const f = fixture();
    const run = await crashedRun(f);
    const { hue, targets, recover } = recovery(f, run);
    try {
      // The first resume reclaims the lock, but its read of the first case fails and, as Hue's
      // refusal is systemic, the run stops before the World case: both crashes were recorded on
      // reclaiming, so the next resume, holding no reclaimed lock, still decides from them.
      f.failCaseRead();
      expect(await recover()).toBeInstanceOf(HueApiError);
      expect(targets).toEqual([]);
      expect(run.startsOf(run.world.id)).toHaveLength(1);
      expectWorldRerun(f, run, targets, await recover());
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  }, 60_000);
  test("a crash sweep the reclaiming run could not finish is finished by the next run", async () => {
    const f = fixture();
    const run = await crashedRun(f);
    const { hue, targets, recover } = recovery(f, run);
    try {
      // As a run that reclaimed the lock and recorded the sweep, then failed before marking any
      // case and released the lock, leaves things: no dead lock to reclaim, the record pending.
      await rm(join(run.checkpointDirectory, ".lock"), { recursive: true, force: true });
      const pending = { pending: true };
      await writeFile(
        join(run.checkpointDirectory, "crash-sweep.json"),
        JSON.stringify({ value: pending, digest: checkpointDigest(pending) }),
        { mode: 0o600 },
      );
      expectWorldRerun(f, run, targets, await recover());
    } finally {
      await hue.shutdown();
      f.server.stop(true);
    }
  }, 60_000);
  test("exclusive checkpoint ownership prevents concurrent duplicate target execution", async () => {
    const f = fixture();
    const exp = f.create();
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hue = createHue({
      apiKey: key,
      baseUrl: f.baseUrl,
      serviceName: "lock",
      captureContent: false,
    });
    const options = {
      client: f.client,
      hue,
      experimentId: exp.id,
      checkpointDirectory: await directory(),
      persistResultContent: false,
      traceEvidence: {
        mode: "omit" as const,
        reason: "Explicit synthetic metadata-only acceptance",
      },
      target: async () => {
        entered();
        await hold;
        return null;
      },
    };
    const first = runExperiment(options);
    try {
      await ready;
      await expect(runExperiment(options)).rejects.toThrow("locked");
    } finally {
      release();
      await first;
      await hue.shutdown();
      f.server.stop(true);
    }
    expect(
      [...f.subjects.values()].every(
        (subject) => subject.traceEvidence === "omitted" && subject.traceSnapshotId === null,
      ),
    ).toBe(true);
  });
});
