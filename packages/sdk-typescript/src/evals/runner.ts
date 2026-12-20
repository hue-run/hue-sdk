import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ROOT_CONTEXT } from "@opentelemetry/api";
import type { HueClient } from "../client.js";
import { HueExportError } from "../transport.js";
import type { HueSpan } from "../types.js";
import { EvaluationClient, HueApiError } from "./client.js";
import { loadEnvironmentEvidence } from "./environment-evidence.js";
import { serviceFailureCause, serviceFailureType } from "./failure.js";
import { CheckpointStore } from "./checkpoint.js";
import { onForcedExit } from "./exit-cleanup.js";
import {
  assertSafeFileNames,
  downloadCaseFiles,
  downloadCaseInputs,
  localOutputFiles,
  verifyCaseFiles,
  OutputFileError,
  stageOutputFiles,
  targetFileRoles,
  uploadOutputFiles,
  type StagedOutputFile,
} from "./files.js";
import { caseValueBounds, json, uuid } from "./json.js";
import { executableHere, persistedScore, scoreLocally, validateScorerBindings } from "./scorers.js";
import {
  TargetResult,
  type CaseFile,
  type CompleteExecution,
  type Completion,
  type ExperimentCase,
  type Execution,
  type JsonValue,
  type LocalFile,
  type LocalScorer,
  type Result,
  type ScoreContext,
  type ScorerVersion,
  type TerminalState,
  type TypedError,
} from "./types.js";
import { pinsWorld } from "./types.js";

/**
 * Thrown when a case has a started attempt without a saved outcome. The runner never reruns the
 * target; inspect the execution and authorize a new attempt explicitly through `startExecution`.
 */
export class UncertainExecutionError extends Error {
  constructor(
    /** The affected case (experiment item) ID. */
    readonly caseId: string,
    /** The execution without a saved outcome, when known. */
    readonly executionId?: string,
  ) {
    super(
      "Execution has no saved outcome. The target will not run again. Inspect it and explicitly authorize a new attempt through startExecution if required.",
    );
    this.name = "UncertainExecutionError";
  }
}
/** Thrown when a completed target's output is not serializable JSON; the target is not invoked again. */
export class OutcomeSerializationError extends Error {
  constructor(
    /** The execution whose output could not be serialized. */
    readonly executionId: string,
  ) {
    super(
      "Target completed, but its output could not be serialized. Resolve completion explicitly; the runner will not invoke the target again.",
    );
    this.name = "OutcomeSerializationError";
  }
}
/** The bound `json` names when a valid output is over what Hue stores for one case. */
const outputLimits = new Map([
  ["JSON exceeds byte limit", "bytes"],
  ["JSON exceeds depth/node limits", "structure"],
]);
/** `1048576` as `1,048,576`, without depending on the runtime's locale data. */
const grouped = (value: number) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
/** A target's output beyond what Hue stores for one case. Recorded as that case's error (type
 * `OutputTooLarge`), never thrown: the other cases keep running. */
class OutputTooLargeError extends Error {
  constructor(limit: string) {
    super(
      limit === "bytes"
        ? `The output is larger than ${grouped(caseValueBounds.bytes)} bytes of JSON, the most Hue stores for one case; return a large result as a generated file`
        : `The output has more than ${grouped(caseValueBounds.nodes)} JSON values or nests deeper than ${caseValueBounds.depth} levels, the most Hue stores for one case`,
    );
    this.name = "OutputTooLargeError";
  }
}
/** Thrown when cooperative caller cancellation stops target execution. */
export class TargetCancelledError extends Error {
  constructor() {
    super("Target execution was cancelled");
    this.name = "TargetCancelledError";
  }
}
/** A target failure that still produced an output, such as a conversation's replies before the
 * turn that failed: the case completes as an error of `cause`, with `output` stored as its
 * answer. Internal to the CLI's command adapters. */
export class TargetErrorWithOutput extends Error {
  constructor(
    readonly output: JsonValue,
    override readonly cause: Error,
  ) {
    super(cause.message, { cause });
    this.name = "TargetErrorWithOutput";
  }
}
/** Thrown by the environment target when the target did not return before its world's deadline.
 * The world is sealed abandoned and the attempt saved as an `error` of type `TargetTimeout`, so a
 * hung agent ends its case instead of holding the run open. */
export class TargetTimeoutError extends Error {
  constructor(
    /** The world whose deadline passed. */
    readonly environmentRunId: string,
    /** The world's `expiresAt`. */
    readonly expiresAt: string,
  ) {
    super(`Target did not finish before its world ${environmentRunId} expired at ${expiresAt}`);
    this.name = "TargetTimeoutError";
  }
}
/** The target's outcome is saved but the telemetry it requires was never acknowledged on an
 * earlier attempt. Restore or export the trace, or complete with omitted evidence through the
 * client; the target is never rerun. It is this case's own state, not the run's. */
export class TraceExportUnacknowledgedError extends Error {
  constructor(
    /** The execution whose saved outcome waits for its trace. */
    readonly executionId: string,
  ) {
    super(
      "Target outcome is saved but trace export acknowledgement is unavailable. Restore/export the trace or explicitly complete with omitted evidence through the client; never rerun the target.",
    );
    this.name = "TraceExportUnacknowledgedError";
  }
}
/** Thrown when the target or world may have committed but acknowledgement is unavailable. */
export class TargetOutcomeUncertainError extends Error {
  constructor(
    /** Execution whose target outcome must never be replayed automatically. */
    readonly executionId: string,
    options?: ErrorOptions,
  ) {
    super(
      `Target outcome or environment finalization is uncertain for execution ${executionId}; resume will not invoke the target again`,
      options,
    );
    this.name = "TargetOutcomeUncertainError";
  }
}
interface RunnerOptions {
  /** Evaluation API client for the same project and origin as `hue`. */
  client: EvaluationClient;
  /** Dedicated directory (mode 0700) for resumable checkpoints; one per experiment or rescore run. */
  checkpointDirectory: string;
  /** Whether outputs, error messages, evidence and explanations are stored in Hue and in checkpoints. Required. */
  persistResultContent: boolean;
  /** Local callbacks bound to `local_code` scorer pins by digest. */
  scorers?: LocalScorer[];
  /** Leave pinned `local_code` versions this process has no binding for to another executor
   * (for example a Hue-operated grading worker that owns the evaluator source) instead of
   * refusing the run. Their IDs are reported in `deferredScorerVersionIds`. */
  deferUnboundLocalScorers?: boolean;
  /** Positive safe integer of cases in flight at once. Default 20. */
  concurrency?: number;
  /** Deadline for JSON Schema scoring in its worker, 100–60000 ms. Default 2000. */
  schemaTimeoutMillis?: number;
  /** Resolve sealed evidence by execution identity. when_pinned skips known direct cases. */
  environmentEvidence?: "required" | "when_pinned";
  /** Verified input copies and generated files live here; defaults to `<checkpointDirectory>/files`.
   * Generated files are always saved and uploaded: they are the execution's evidence. */
  filesDirectory?: string;
}
/** What {@link RunExperimentOptions.target} receives for one frozen case. */
/**
 * Pinned inputs this process must download. The target receives the agent-visible roles;
 * scorer-only roles (organization templates, evaluator references such as a legal corpus) are
 * fetched only when a bound code evaluator will grade here. A customer running `hue eval` with
 * grading deferred to Hue never receives them.
 */
function neededInputFiles(
  files: CaseFile[] | undefined,
  versions: ScorerVersion[],
  options: RunnerOptions,
): CaseFile[] {
  if (!files?.length) return [];
  const codeEvaluatorRunsHere = versions.some(
    (version) =>
      version.definition.kind === "local_code" && executableHere(version.definition, options),
  );
  return codeEvaluatorRunsHere
    ? files
    : files.filter((file) => (targetFileRoles as readonly string[]).includes(file.role));
}

/** Remove a case's files; a failure is reported as a warning and never fails the case. */
async function removeCaseFiles(directory: string): Promise<void> {
  try {
    await rm(directory, { recursive: true, force: true });
  } catch {
    process.emitWarning(`Could not remove the case files in ${directory}`, {
      code: "HUE_CASE_FILES_NOT_REMOVED",
    });
  }
}
/** What a world case keeps when it ends early: the staged outputs its `uploading` checkpoint
 * resumes from, until `prepared` records their artifacts. It starts set until the saved
 * checkpoint is read, and is set again before that checkpoint is written, so a resume never finds
 * them gone. */
interface CaseFiles {
  keepOutputs: boolean;
  /** The world case's directory for the current attempt. */
  directory: string;
}
/** Everything of a world case's directory except the staged outputs. */
const WORK_PARTS = ["inputs", "evaluator-inputs", "work"];
async function releaseWorldFiles(directory: string, keepOutputs: boolean): Promise<void> {
  if (!keepOutputs) return removeCaseFiles(directory);
  for (const part of WORK_PARTS) await removeCaseFiles(join(directory, part));
}
function releaseWorldFilesSync(directory: string, keepOutputs: boolean): void {
  for (const path of keepOutputs ? WORK_PARTS.map((part) => join(directory, part)) : [directory])
    rmSync(path, { recursive: true, force: true });
}

/** Immutable case context passed to a direct experiment target. */
export interface RunExperimentTargetContext {
  /** Frozen experiment configuration, validated as JSON. */
  config: JsonValue;
  /** The frozen case, cloned before invocation. */
  item: ExperimentCase;
  /** The `hue.experiment.case` span this attempt runs inside. */
  span: HueSpan;
  /** `executionId` identifies this attempt. Deriving an environment run's idempotency
   * key from it keeps a resumed upload bound to the same world. */
  executionId: string;
  /** Verified copies of the case's pinned input files meant for the agent. Evaluator-only
   * organization templates are withheld, as in the managed protocol. */
  files: LocalFile[];
  /** A private scratch directory for this case; return generated files with `withFiles`. */
  outputDirectory: string;
  /** Which run of the case this is, 1 to `repetitions`. */
  repetition: number;
  /** How many times the experiment runs each case. */
  repetitions: number;
}
/** Options for {@link runExperiment}. */
export interface RunExperimentOptions extends RunnerOptions {
  /** Hue tracing client; each case runs inside a `hue.experiment.case` span. */
  hue: HueClient;
  /** Caller cancellation. Once it aborts, no further case starts, a case whose target stops with
   * `TargetCancelledError` is saved as interrupted rather than completed, and the experiment is
   * left unfinished: the call rejects with `TargetCancelledError`, and calling it again with the
   * same checkpoint directory keeps the finished cases and runs the interrupted ones anew. */
  signal?: AbortSignal;
  /** Rerun, as a new attempt, a case that a process which died on this machine left running.
   * Only for targets that give every attempt a fresh world: elsewhere the dead run's agent may
   * still be acting, so such a case stays uncertain. A predicate decides per frozen case, for a
   * target that gives a fresh world only to the cases that pin one: those rerun, the others stay
   * uncertain. The crash is recorded in the case's checkpoint before the case is read, so a read
   * that fails leaves the decision to the next invocation. */
  rerunCrashedCases?: boolean | ((item: ExperimentCase) => boolean);
  /** Experiment to run; its dataset version must be frozen. */
  experimentId: string;
  /** Whether each case waits for acknowledged trace export or explicitly omits evidence. Required. */
  traceEvidence:
    | {
        /** Wait for trace and log acknowledgement after the case span ends. */
        mode: "required";
      }
    | {
        /** Store the declared trace ID without evidence. */
        mode: "omit";
        /** Why evidence is omitted, up to 4000 characters. */
        reason: string;
      };
  /**
   * What a case does when evidence is required and its trace or logs are not fully accepted.
   * `"stop"` (the default) keeps the saved outcome, leaves the execution started for recovery and
   * rejects. `"fail_case"` completes the execution as failed instead, with the evidence omitted
   * under the reason `telemetry_not_accepted` and without its output or generated files, so no
   * scorer can pass it; reports it in {@link RunnerReport.telemetryNotAccepted} and goes on with
   * the other cases. `"pending"` completes the execution in its true state with
   * `traceEvidence: "pending"` and the count of spans the case ended: Hue scores the sealed world
   * at once and attaches the trace once it holds every span, or records the evidence omitted a
   * day later; reports it in {@link RunnerReport.tracePending} and goes on. A saved outcome whose
   * export the receipt does not accept on resume completes the same way.
   */
  traceNotAccepted?: "stop" | "fail_case" | "pending";
  /** Called when this call completes a case as failed under `traceNotAccepted: "fail_case"`,
   * before the run goes on, so the failure is known even if a later case stops the run. A call
   * that resumes an already completed case lists it in the report without calling again. */
  onTelemetryNotAccepted?(entry: TelemetryNotAccepted): void | Promise<void>;
  /** Runs the application for one frozen case; return the output, `withFiles(output, files)`
   * when it generated files, or `undefined` when unavailable. */
  target(
    inputs: JsonValue,
    context: RunExperimentTargetContext,
  ): JsonValue | TargetResult | undefined | Promise<JsonValue | TargetResult | undefined>;
}
/** Options for {@link rescore}. */
export interface RescoreOptions extends RunnerOptions {
  /** Evaluation run created with `createEvaluationRun` over existing subjects. */
  runId: string;
}
/** Outcome of a runner call. */
export interface RunnerReport {
  /** Evaluation run the results belong to. */
  runId: string;
  /** Subjects created or scored, in completion order. */
  subjectIds: string[];
  /** Result IDs uploaded by this call. */
  resultIds: string[];
  /** Pins without a local implementation, left pending for their authorized executor. */
  deferredScorerVersionIds: string[];
  /** Each execution completed or recovered by a {@link runExperiment} call, one per case and
   * repetition, in completion order. */
  executions?: {
    /** Experiment case (item) ID. */
    caseId: string;
    /** Which run of the case, 1 to the experiment's `repetitions`. */
    repetition: number;
    /** The repetition's completed execution. */
    executionId: string;
    /** Its subject. */
    subjectId: string;
  }[];
  /** Cases completed as failed because their telemetry was not accepted, under
   * `traceNotAccepted: "fail_case"`; absent when there were none. */
  telemetryNotAccepted?: TelemetryNotAccepted[];
  /** Cases completed with their trace evidence pending, under `traceNotAccepted: "pending"`;
   * absent when there were none. */
  tracePending?: TracePending[];
  /** Cases whose execution Hue ended as `client_abandoned` before this runner completed it, so
   * they have no subject or scores; absent when there were none. */
  abandoned?: AbandonedExecution[];
}

/** A case whose execution Hue ended as `client_abandoned` before the runner completed it. */
export interface AbandonedExecution {
  /** Frozen case ID. */
  caseId: string;
  /** The case's external key. */
  caseKey: string;
  /** The execution Hue ended; start a new run to execute the case again. */
  executionId: string;
}
/** A case completed with its trace still to arrive. */
export interface TracePending {
  /** Frozen case ID. */
  caseId: string;
  /** The case's external key. */
  caseKey: string;
  /** Execution completed pending. */
  executionId: string;
  /** How many spans the case ended, which Hue holds the arriving trace to; absent when the
   * checkpoint recorded no count. */
  spanCount?: number;
}

/** Export issue counts, never content: which signal, what happened, the HTTP status when Hue
 * answered, and how many records. */
export interface TelemetryIssueCount {
  /** Signal the records belong to. */
  signal: "traces" | "logs";
  /** `rejected` by Hue, `failed` to deliver, `dropped` from the queue, or an `invalid` record. */
  kind: "rejected" | "failed" | "dropped" | "invalid";
  /** HTTP status when the issue came from Hue's answer. */
  status?: number;
  /** Records affected. */
  count: number;
}

/** A case whose trace or logs were not fully accepted, completed as failed. */
export interface TelemetryNotAccepted {
  /** Experiment case (item) ID. */
  caseId: string;
  /** The case's caller-chosen key. */
  caseKey: string;
  /** Execution completed as failed. */
  executionId: string;
  /** Sanitized issues the transport reported while the case's telemetry was exported. */
  issues: TelemetryIssueCount[];
}

/** Stable reason, and first word of the omission reason, of a case failed for its telemetry. */
export const TELEMETRY_NOT_ACCEPTED = "telemetry_not_accepted";

/** The issues of a failed export, summed by signal, kind and status. */
export function telemetryIssueCounts(error: unknown): TelemetryIssueCount[] {
  if (!(error instanceof HueExportError)) return [];
  const counts = new Map<string, TelemetryIssueCount>();
  for (const issue of error.issues) {
    if (issue.kind === "warning") continue;
    const key = `${issue.signal}:${issue.kind}:${issue.status ?? ""}`;
    const entry = counts.get(key) ?? {
      signal: issue.signal,
      kind: issue.kind,
      ...(issue.status === undefined ? {} : { status: issue.status }),
      count: 0,
    };
    entry.count += issue.count;
    counts.set(key, entry);
  }
  // A zero-count entry, such as the processor's own flush failure, only repeats a signal that
  // already has counted records.
  const counted = new Set([...counts.values()].filter((entry) => entry.count).map((e) => e.signal));
  return [...counts.values()].filter((entry) => entry.count || !counted.has(entry.signal));
}

/** `telemetry_not_accepted`, then the issue counts, for example `traces failed 1 (HTTP 400)`. */
export function describeTelemetryIssues(issues: TelemetryIssueCount[]): string {
  const parts = issues.map(
    (issue) =>
      `${issue.signal} ${issue.kind} ${issue.count}${issue.status === undefined ? "" : ` (HTTP ${issue.status})`}`,
  );
  return parts.length ? `${TELEMETRY_NOT_ACCEPTED}: ${parts.join(", ")}` : TELEMETRY_NOT_ACCEPTED;
}
type SavedResult = {
  payload: Omit<Result, "evaluationItemId"> & { evaluationItemId?: string };
  key: string;
  receipt?: string[];
};
interface Prepared {
  stage: "prepared";
  executionId: string;
  attempt?: string;
  complete: CompleteExecution;
  completion?: Completion;
  scores: SavedResult[];
  /** `accepted`: every export the flush covered was acknowledged, or the failures it reported
   * named other traces. `failed`: an export failure named this case's trace, so its evidence is
   * incomplete and resume refuses it. `pending`: no flush decided it (a crash before the flush
   * ended, an issue naming no trace); resume asks the trace receipt for the root span.
   * `not_accepted`: the case is completed as failed with its evidence omitted. */
  exportState: "pending" | "accepted" | "failed" | "not_accepted";
  /** The issues behind a `not_accepted` export. */
  telemetryIssues?: TelemetryIssueCount[];
  /** The case's root span, and how many spans of its trace the transport had handed to the
   * exporter by the flush, which the trace receipt is asked for: its root span present and at
   * least that many spans held say the case's telemetry landed. Absent on a checkpoint an older
   * runner saved. */
  trace?: { traceId: string; spanId: string; spans?: number };
}
/** The target finished and its generated files are staged; publication and scoring can resume. */
interface Uploading {
  stage: "uploading";
  executionId: string;
  trace?: { traceId: string; spanId: string; spans?: number };
  state: TerminalState;
  hasOutput: boolean;
  output?: JsonValue;
  error?: TypedError;
  files: StagedOutputFile[];
  attempt?: string;
}
// `attempt` names the execution a retry replaced; its world files are kept apart from that one's.
type CaseCheckpoint =
  | Prepared
  | Uploading
  | { stage: "starting"; startKey: string; traceExternalId: string; previousExecutionId?: string }
  // `crashed`: a process that died on this machine left the case running; recorded for every such
  // case by the run that reclaimed its lock (or the next one, from the sweep record it leaves),
  // before anything is read, so the recovery decision survives a failed read, write or run.
  | {
      stage: "running" | "serialization_failed";
      executionId: string;
      attempt?: string;
      crashed?: boolean;
    }
  // The caller's signal stopped the target: the next run retries the case with a new attempt.
  | { stage: "interrupted"; executionId: string; attempt?: string };

function settings(options: RunnerOptions): number {
  if (
    options.environmentEvidence !== undefined &&
    options.environmentEvidence !== "required" &&
    options.environmentEvidence !== "when_pinned"
  )
    throw new TypeError("environmentEvidence must be required or when_pinned when supplied");
  if (typeof options.persistResultContent !== "boolean")
    throw new TypeError("Choose persistResultContent explicitly: true or false");
  const concurrency = options.concurrency ?? 20;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new RangeError("concurrency must be a positive safe integer");
  const timeout = options.schemaTimeoutMillis ?? 2000;
  if (!Number.isInteger(timeout) || timeout < 100 || timeout > 60_000)
    throw new RangeError("schemaTimeoutMillis must be 100–60000");
  return concurrency;
}
async function allPages<T>(
  page: (after?: string) => Promise<{ items: T[]; nextCursor: string | null }>,
  maximum = 5000,
): Promise<T[]> {
  const items: T[] = [];
  const cursors = new Set<string>();
  let after: string | undefined;
  do {
    const response = await page(after);
    items.push(...response.items);
    if (items.length > maximum) throw new RangeError(`Runner supports at most ${maximum} items`);
    if (response.nextCursor === null) break;
    after = uuid(response.nextCursor);
    if (cursors.has(after)) throw new Error("API pagination repeated a cursor");
    cursors.add(after);
  } while (after !== undefined);
  return items;
}
/** A failure the next case would meet too: Hue not answering or refusing (a transient failure
 * past the client's retries, a lost connection, a refusal such as a finished experiment or a
 * world that cannot be sealed), telemetry not accepted by the one transport the cases share, or
 * a target outcome left uncertain because its world could not be sealed or read back. Starting
 * more cases into it only piles up the same failure; the run is resumed later instead. */
/** A new attempt replacing an interrupted one, which Hue still holds as started. */
function retry(previousExecutionId: string | undefined) {
  return previousExecutionId ? { previousExecutionId, allowUncertainRetry: true } : {};
}

function systemic(error: unknown): boolean {
  // A saved outcome still waiting for its trace (`TraceExportUnacknowledgedError`) is not
  // systemic: the flush failed on an earlier attempt, telemetry may have recovered since, and
  // the cases beside it can complete now; only a live export failure stops new cases. Nor is a
  // request Hue refused for the case's own content (a 4xx other than credentials, a timeout or
  // rate limiting): the next case's request is a different one.
  return (
    (error instanceof HueApiError && !caseRefusal(error)) ||
    error instanceof HueExportError ||
    error instanceof TargetOutcomeUncertainError
  );
}
function abandonedByHue(execution: Execution): boolean {
  return (
    execution.state !== "started" &&
    !execution.subjectId &&
    execution.error?.type === "client_abandoned"
  );
}
function caseRefusal(error: HueApiError): boolean {
  const status = error.status ?? 0;
  return status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);
}
/** A required completion Hue refused because the case's trace is past the snapshot limits: no
 * retry freezes the same trace, so the case completes under the `traceNotAccepted` policy. */
function traceTooLarge(error: unknown): boolean {
  return (
    error instanceof HueApiError &&
    error.status === 413 &&
    error.diagnostic === "evidence_too_large"
  );
}
/** Runs every case, `concurrency` at a time. One case's own failure (an attempt without a saved
 * outcome, an output that cannot be saved, inputs the SDK refuses) does not stop the cases
 * beside or after it: each is attempted, and the failures are thrown together at the end, so a
 * resume has only the failed cases left to publish. A systemic failure stops new cases from
 * starting, while the cases in flight finish; the run resumes when Hue answers again. */
async function pool<T>(
  items: T[],
  concurrency: number,
  execute: (item: T) => Promise<void>,
): Promise<void> {
  let position = 0;
  const failures: unknown[] = [];
  let stop = false;
  let cancelled: TargetCancelledError | undefined;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (position < items.length && !stop) {
        const item = items[position++];
        try {
          await execute(item);
        } catch (error) {
          // The caller's stop: start nothing more, and report the stop once the cases in flight settle.
          if (error instanceof TargetCancelledError) {
            cancelled = error;
            stop = true;
            continue;
          }
          failures.push(error);
          if (systemic(error)) stop = true;
        }
      }
    }),
  );
  if (cancelled) throw cancelled;
  if (failures.length === 1) throw failures[0];
  if (failures.length) {
    const first = failures[0];
    throw new AggregateError(
      failures,
      `${failures.length} case operations failed; resume uses saved outcomes. First: ${first instanceof Error ? first.message : String(first)}`,
    );
  }
}
/** Whether Hue holds the case's telemetry, read from the trace receipt: its root span and at
 * least as many spans as the case ended; false when they are not there by the wait's end or the
 * receipt cannot be read, and for a checkpoint an older runner saved without the span. */
/** Turn a prepared completion into a pending one: the trace is declared but still to arrive,
 * and the span count the checkpoint recorded at the flush goes with it, so Hue freezes the trace
 * only once it holds every span the case ended, never a root span alone. */
/** Completes a case without its trace evidence as failed, whatever it answered: the output and
 * generated files are not attached, so no scorer can pass it, and local scores taken of them go. */
function failWithoutEvidence(
  prepared: Prepared,
  type: string,
  reason: string,
  persistResultContent: boolean,
) {
  const {
    traceEvidence: _required,
    output: _output,
    artifactIds: _artifacts,
    primaryArtifactId: _primary,
    ...complete
  } = prepared.complete;
  prepared.scores = [];
  if (complete.state === "succeeded") {
    complete.state = "error";
    complete.error = { type, ...(persistResultContent ? { message: reason } : {}) };
  }
  prepared.complete = { ...complete, traceEvidence: "omit", omissionReason: reason.slice(0, 4000) };
}
function pendingCompletion(prepared: Prepared) {
  prepared.complete.traceEvidence = "pending";
  delete prepared.complete.omissionReason;
  if (prepared.trace?.spans !== undefined) prepared.complete.traceSpanCount = prepared.trace.spans;
}
/** The reverse, once the receipt accepted the trace after all: required evidence, no count. */
function acceptedCompletion(prepared: Prepared) {
  prepared.complete.traceEvidence = "required";
  delete prepared.complete.traceSpanCount;
}
async function traceLanded(
  hue: HueClient,
  trace: { traceId: string; spanId: string; spans?: number } | undefined,
): Promise<boolean> {
  // Without the count of spans the case ended, the receipt cannot tell a lost child span from a
  // landed trace, and does not accept.
  if (!trace || trace.spans === undefined) return false;
  const deadline = Date.now() + RECEIPT_WAIT_MS;
  try {
    for (;;) {
      // The root span present and every span the case ended held: a lost child span is not
      // hidden behind a root that landed. The receipt answers as soon as the root is there, so
      // spans still arriving behind it are polled for until the wait ends.
      const verification = await hue.verifyTrace(trace.traceId, {
        expectedSpanIds: [trace.spanId],
        timeoutMillis: Math.max(250, deadline - Date.now()),
      });
      if (verification.verified && (verification.receipt?.spanCount ?? 0) >= trace.spans)
        return true;
      if (!verification.verified || Date.now() + RECEIPT_POLL_MS >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, RECEIPT_POLL_MS));
    }
  } catch {
    return false;
  }
}
/** How long a receipt is polled for the root span after a flush reported a failure: ingestion
 * of an accepted batch is not instant, and a span that is not there by then was not delivered. */
const RECEIPT_WAIT_MS = 5_000;
/** How often the receipt is read again while the root is there but spans are still arriving. */
const RECEIPT_POLL_MS = 500;
async function scoresFor(
  versions: ScorerVersion[],
  context: ScoreContext,
  options: RunnerOptions,
  executionId: string,
  hasEnvironment = true,
): Promise<SavedResult[]> {
  const scores: SavedResult[] = [];
  let environmentUnavailable = false;
  if (
    (options.environmentEvidence === "required" ||
      (options.environmentEvidence === "when_pinned" && hasEnvironment)) &&
    versions.some((version) => executableHere(version.definition, options))
  ) {
    try {
      context = {
        ...context,
        environment: await loadEnvironmentEvidence(options.client, executionId),
      };
    } catch (error) {
      // Generic targets may attach a world independently of the case pin. Preserve
      // required evidence lookups, including the optional 404 for an unpinned case.
      if (!(error instanceof HueApiError && error.status === 404 && !hasEnvironment))
        environmentUnavailable = true;
    }
  }
  for (const version of versions) {
    // Every pin without a local implementation belongs to another executor.
    if (!executableHere(version.definition, options)) continue;
    const score = persistedScore(
      environmentUnavailable && version.definition.kind === "local_code"
        ? { state: "error", error: { type: "EnvironmentEvidenceUnavailable" } }
        : await scoreLocally(version, context, options),
      options.persistResultContent,
    );
    scores.push({
      key: randomUUID(),
      payload: {
        ...score,
        scorerVersionId: version.id,
        ...(version.definition.kind === "local_code"
          ? { sourceDigest: version.definition.sourceDigest }
          : {}),
      },
    });
  }
  return scores;
}
async function uploadScores(
  options: RunnerOptions,
  runId: string,
  scores: SavedResult[],
  save: () => Promise<void>,
  versions: ScorerVersion[],
  resolveConflict?: (score: SavedResult) => Promise<string[] | undefined>,
): Promise<string[]> {
  // A previous SDK may have checkpointed a placeholder for an unknown kind.
  // Keep its evidence intact, but never upload or report it as a local result.
  const local = scores.filter((score) => {
    const pin = versions.find((version) => version.id === score.payload.scorerVersionId);
    if (!pin) throw new Error("Saved result references an unpinned scorer version");
    return executableHere(pin.definition, options);
  });
  for (const score of local) {
    if (score.receipt) continue;
    if (!score.payload.evaluationItemId)
      throw new Error("Scoring requires the acknowledged evaluation item identity");
    try {
      const result = await options.client.submitResults(runId, {
        idempotencyKey: score.key,
        results: [score.payload as Result],
      });
      score.receipt = result.ids;
    } catch (error) {
      const receipt =
        error instanceof HueApiError && error.status === 409
          ? await resolveConflict?.(score)
          : undefined;
      if (!receipt) throw error;
      score.receipt = receipt;
    }
    await save();
  }
  return local.flatMap((score) => score.receipt ?? []);
}

/**
 * Runs every case of a frozen experiment through `target` on this machine, completes each
 * execution, scores it with local scorers and uploads the results, checkpointing so an interrupted
 * run resumes without invoking the target twice.
 *
 * @throws UncertainExecutionError when a case has a started attempt without a saved outcome.
 * @throws OutcomeSerializationError when a completed target's output is not serializable.
 * @throws HueApiError for evaluation API failures; the checkpoint keeps prepared payloads for a retry.
 */
export async function runExperiment(options: RunExperimentOptions): Promise<RunnerReport> {
  const concurrency = settings(options);
  if (!options.traceEvidence || !["required", "omit"].includes(options.traceEvidence.mode))
    throw new TypeError("Choose a trace evidence policy explicitly");
  if (
    options.traceEvidence.mode === "omit" &&
    (!options.traceEvidence.reason?.trim() || options.traceEvidence.reason.length > 4000)
  )
    throw new TypeError("Omitting evidence requires a bounded reason");
  if (options.hue.transport.options.baseUrl !== options.client.baseUrl)
    throw new Error("Telemetry and evaluations must use the same Hue origin");
  const [project, telemetryProject, experiment] = await Promise.all([
    options.client.checkConnection(),
    options.hue.checkConnection(),
    options.client.getExperiment(options.experimentId),
  ]);
  if (project.id !== telemetryProject.id)
    throw new Error("Telemetry and evaluations must use the same Hue project");
  const version = await options.client.getDatasetVersion(experiment.datasetVersionId);
  if (!version.frozenAt || !version.contentDigest)
    throw new Error("Experiment dataset must be frozen");
  const versions = experiment.evaluation.scorerVersions;
  if (!options.deferUnboundLocalScorers) validateScorerBindings(versions, options.scorers);
  const items = await allPages((after) =>
    options.client.listExperimentItems(experiment.id, { after }),
  );
  if (items.length !== experiment.caseCount)
    throw new Error("Frozen experiment case count differs from API items");
  const repetitions = experiment.repetitions ?? 1;
  // Hue stores 1 to 10, as createExperiment sends; a larger count would build one work unit per
  // case per repetition before any case starts.
  if (!Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 10)
    throw new Error("Experiment repetitions must be an integer from 1 to 10");
  // Every case runs once per repetition: repetition 1 of every case first, then repetition 2.
  const units = Array.from({ length: repetitions }, (_, index) =>
    items.map((item) => ({ item, repetition: index + 1 })),
  ).flat();
  // A repetition after the first keeps its checkpoint and files apart; the first keeps the names
  // a run without repetitions uses.
  const suffix = (repetition: number) => (repetition > 1 ? `-r${repetition}` : "");
  const caseFile = (itemId: string, repetition: number) =>
    `case-${uuid(itemId)}${suffix(repetition)}`;
  const store = await CheckpointStore.acquire(options.checkpointDirectory, {
    kind: "experiment",
    projectId: project.id,
    baseUrl: options.client.baseUrl,
    experimentId: experiment.id,
    datasetVersionId: version.id,
    datasetDigest: version.contentDigest,
    configDigest: experiment.configDigest,
    pins: versions
      .map(({ id, contentDigest }) => ({ id, contentDigest }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    persistResultContent: options.persistResultContent,
    captureContent: options.hue.captureContent,
    traceEvidence: options.traceEvidence,
    ...(options.environmentEvidence ? { environmentEvidence: options.environmentEvidence } : {}),
  });
  const report: RunnerReport = {
    runId: experiment.evaluation.id,
    subjectIds: [],
    resultIds: [],
    executions: [],
    deferredScorerVersionIds: versions
      .filter((version) => !executableHere(version.definition, options))
      .map((version) => version.id),
  };
  let recoveredCompletion = false;
  const completed = (
    caseId: string,
    repetition: number,
    executionId: string,
    subjectId: string,
  ) => {
    report.subjectIds.push(subjectId);
    report.executions!.push({ caseId, repetition, executionId, subjectId });
  };
  const recoverCompletion = (caseId: string, repetition: number, execution: Execution) => {
    if (!execution.subjectId || !["succeeded", "error", "cancelled"].includes(execution.state))
      return false;
    completed(caseId, repetition, execution.id, execution.subjectId);
    recoveredCompletion = true;
    return true;
  };
  try {
    // A run that reclaimed a dead process's lock first records that a crash sweep is due, then
    // marks every case that process left running as crashed, before anything else happens and
    // under the same release as the rest. The record outlives this run: a sweep that stops part
    // way (a write the disk refuses) is finished by the next run, which holds no reclaimed lock
    // but reads the record, so each case's recovery decision survives, and a failure further on
    // (a case read Hue refuses stops the run) leaves it to the next run the same way.
    const sweep = "crash-sweep";
    if (store.reclaimed) await store.write(sweep, { pending: true });
    if ((await store.read<{ pending: boolean }>(sweep))?.pending) {
      for (const { item, repetition } of units) {
        const file = caseFile(item.id, repetition);
        const checkpoint = await store.read<CaseCheckpoint>(file).catch(() => undefined);
        if (checkpoint?.stage === "running" && !checkpoint.crashed)
          await store.write(file, { ...checkpoint, crashed: true });
      }
      await store.write(sweep, { pending: false });
    }
    const filesRoot = resolve(options.filesDirectory ?? join(options.checkpointDirectory, "files"));
    const sanitize = (message: string) =>
      message.slice(0, 4000).toWellFormed().replaceAll("\u0000", "");
    // A target stopped at its world's deadline is a `TargetTimeout`, told apart from an error the
    // target raised itself: the agent did not finish, rather than finishing wrongly. A service the
    // agent called that refused, dropped the connection or timed out is named apart from the
    // agent's own error (`failure.ts`), so Hue counts it as infrastructure, not as the agent, with
    // the service's own word for what failed as the error's `cause` when its answer names one
    // (Hue's gateway diagnostic).
    const errorPayload = (error: unknown): TypedError => {
      const service =
        error instanceof OutputTooLargeError || error instanceof TargetTimeoutError
          ? null
          : serviceFailureType(error);
      const cause = service ? serviceFailureCause(error) : undefined;
      return {
        type:
          error instanceof OutputTooLargeError
            ? "OutputTooLarge"
            : error instanceof TargetTimeoutError
              ? "TargetTimeout"
              : (service ?? "TargetError"),
        ...(cause === undefined ? {} : { cause }),
        ...(options.persistResultContent && error instanceof Error
          ? { message: sanitize(error.message) }
          : {}),
      };
    };
    /** Publish staged files, score with every verified file on disk and save the completion. */
    async function prepare(
      file: string,
      saved: Uploading,
      frozenCase: ExperimentCase,
      caseDirectory: string,
      /** The target's output, in memory when result content is not persisted. */
      output: JsonValue | undefined,
    ): Promise<Prepared> {
      const needed = neededInputFiles(frozenCase.inputFiles, versions, options);
      const inputs = needed.length
        ? (await downloadCaseInputs(options.client, needed, caseDirectory)).all
        : [];
      await uploadOutputFiles(options.client, saved.executionId, saved.files, () =>
        store.write(file, saved),
      );
      const outputs = localOutputFiles(saved.files);
      const primary = outputs.find((item) => item.primary);
      const scores = await scoresFor(
        versions,
        {
          inputs: frozenCase.inputs,
          hasExpected: frozenCase.hasExpected,
          ...(frozenCase.hasExpected ? { expected: frozenCase.expected! } : {}),
          metadata: frozenCase.metadata,
          hasOutput: saved.hasOutput,
          ...(saved.hasOutput ? { output: output! } : {}),
          executionState: saved.state,
          ...(inputs.length || outputs.length ? { files: [...inputs, ...outputs] } : {}),
        },
        options,
        saved.executionId,
        pinsWorld(frozenCase),
      );
      const complete: CompleteExecution = {
        idempotencyKey: randomUUID(),
        state: saved.state,
        ...(options.persistResultContent && saved.hasOutput ? { output: output! } : {}),
        ...(saved.error ? { error: saved.error } : {}),
        ...(outputs.length
          ? {
              artifactIds: outputs.map((item) => item.artifactId),
              ...(primary ? { primaryArtifactId: primary.artifactId } : {}),
            }
          : {}),
        traceEvidence: options.traceEvidence.mode,
        ...(options.traceEvidence.mode === "omit"
          ? { omissionReason: options.traceEvidence.reason }
          : {}),
      };
      const prepared: Prepared = {
        stage: "prepared",
        executionId: saved.executionId,
        complete,
        scores,
        exportState: "pending",
        ...(saved.trace ? { trace: saved.trace } : {}),
        ...(saved.attempt ? { attempt: saved.attempt } : {}),
      };
      await store.write(file, prepared);
      return prepared;
    }
    // A case pinned to a world keeps its files apart and removes them when it ends: the agent's
    // copies of its inputs, its work, the evaluator's downloads and the staged outputs.
    // A retry gets its own, so an agent a dead run left behind cannot write into it.
    const worldDirectoryOf = (itemId: string, repetition: number, attempt?: string) =>
      join(
        filesRoot,
        `world-case-${uuid(itemId)}${suffix(repetition)}${attempt ? `-${uuid(attempt)}` : ""}`,
      );
    const directDirectoryOf = (itemId: string, repetition: number) =>
      join(filesRoot, caseFile(itemId, repetition));
    const runCase = async (item: (typeof items)[number], repetition: number, files: CaseFiles) => {
      const file = caseFile(item.id, repetition);
      const directDirectory = directDirectoryOf(item.id, repetition);
      const caseDirectoryOf = (frozen: ExperimentCase) =>
        pinsWorld(frozen) ? files.directory : directDirectory;
      let checkpoint: CaseCheckpoint | undefined;
      try {
        checkpoint = await store.read<CaseCheckpoint>(file);
      } catch (error) {
        // A checkpoint that is unsafe or fails its integrity check is never resumed from, so its
        // staged outputs are not kept; an I/O failure may pass, so they are.
        if (!(error as NodeJS.ErrnoException).code) files.keepOutputs = false;
        throw error;
      }
      files.keepOutputs = checkpoint?.stage === "uploading";
      if (checkpoint && "attempt" in checkpoint)
        files.directory = worldDirectoryOf(item.id, repetition, checkpoint.attempt);
      // The frozen case, read once per case: the crash decision below and the start need it.
      let frozen: ExperimentCase | undefined;
      const frozenCaseOf = async () =>
        (frozen ??= await options.client.getExperimentCase(experiment.id, item.id, repetition));
      // Each repetition's starts name it; the first's, like a run without repetitions, do not.
      const slot = repetition > 1 ? { repetition } : {};
      let retryOf: string | undefined;
      // A case left running by a process that died here (recorded above, before anything was
      // read) is as interrupted as one the caller stopped; a fresh world isolates it from
      // anything the dead run's agent still does.
      if (
        checkpoint?.stage === "running" &&
        checkpoint.crashed &&
        options.rerunCrashedCases &&
        (typeof options.rerunCrashedCases !== "function" ||
          options.rerunCrashedCases(structuredClone(await frozenCaseOf())))
      ) {
        checkpoint = { ...checkpoint, stage: "interrupted" };
        await store.write(file, checkpoint);
      }
      if (checkpoint?.stage === "interrupted") {
        retryOf = checkpoint.executionId;
        checkpoint = undefined;
        // A direct case's directory goes too, so the retry finds no input copy or output of the
        // stopped attempt.
        await removeCaseFiles(files.directory);
        await removeCaseFiles(directDirectory);
        files.directory = worldDirectoryOf(item.id, repetition, retryOf);
      }
      if (checkpoint && checkpoint.stage !== "prepared" && checkpoint.stage !== "uploading") {
        if (checkpoint.stage === "serialization_failed")
          throw new OutcomeSerializationError(checkpoint.executionId);
        const execution =
          checkpoint.stage === "starting"
            ? await options.client.startExecution(experiment.id, item.id, {
                idempotencyKey: checkpoint.startKey,
                traceExternalId: checkpoint.traceExternalId,
                ...retry(checkpoint.previousExecutionId),
                ...slot,
              })
            : await options.client.getExecution(checkpoint.executionId);
        if (recoverCompletion(item.id, repetition, execution)) return;
        throw new UncertainExecutionError(item.id, execution.id);
      }
      if (checkpoint?.stage === "uploading") {
        // The target finished and its files are staged: publish and score them without a
        // second invocation. Metadata-only mode discarded the output, so its outcome is lost.
        if (checkpoint.hasOutput && checkpoint.output === undefined)
          throw new UncertainExecutionError(item.id, checkpoint.executionId);
        const frozenCase = await frozenCaseOf();
        checkpoint = await prepare(
          file,
          checkpoint,
          frozenCase,
          caseDirectoryOf(frozenCase),
          checkpoint.output,
        );
        files.keepOutputs = false;
      }
      if (!checkpoint) {
        if (options.signal?.aborted) throw new TargetCancelledError();
        // With repetitions, this repetition's own latest attempt; `execution` is the first's.
        if (repetitions > 1 && !item.executions)
          throw new Error("Hue did not list each repetition's execution");
        const existing =
          repetitions > 1
            ? (item.executions!.find((entry) => entry.repetition === repetition) ?? null)
            : item.execution;
        if (existing && existing.id !== retryOf) {
          if (recoverCompletion(item.id, repetition, existing)) return;
          throw new UncertainExecutionError(item.id, existing.id);
        }
        const frozenCase = await frozenCaseOf();
        if (frozenCase.datasetVersionId !== version.id)
          throw new Error("Case is not from the pinned dataset version");
        // Validate before creating a remote execution. SDK/input failures are not
        // target failures and cannot consume a case's execution slot.
        const targetInputs = json(frozenCase.inputs, caseValueBounds);
        const targetConfig = json(experiment.config);
        // Pinned input files are verified before an execution exists for the same reason. Only
        // the agent-visible ones are saved now: evaluator-only files a local code evaluator needs
        // are checked and dropped, and saved for scoring after the target finished, so they are
        // not on disk while it runs.
        const caseDirectory = caseDirectoryOf(frozenCase);
        const isTargetFile = (entry: CaseFile) =>
          (targetFileRoles as readonly string[]).includes(entry.role);
        const needed = neededInputFiles(frozenCase.inputFiles, versions, options);
        const agentFiles = needed.filter(isTargetFile);
        // An agent working in a world receives its files by name: each must be one safe name.
        if (pinsWorld(frozenCase)) assertSafeFileNames(agentFiles);
        await verifyCaseFiles(
          options.client,
          needed.filter((entry) => !isTargetFile(entry)),
        );
        const inputFiles = agentFiles.length
          ? (await downloadCaseInputs(options.client, agentFiles, caseDirectory)).target
          : [];
        const outputDirectory = join(caseDirectory, "work");
        await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
        const failureSequenceBefore = options.hue.transport.getFailureSequence();
        let outcome: Uploading | undefined;
        try {
          checkpoint = await options.hue.withSpan(
            "hue.experiment.case",
            async (span): Promise<Prepared> => {
              const start = {
                stage: "starting" as const,
                startKey: randomUUID(),
                traceExternalId: span.traceId,
                ...(retryOf ? { previousExecutionId: retryOf } : {}),
              };
              await store.write(file, start);
              const execution = await options.client.startExecution(experiment.id, item.id, {
                idempotencyKey: start.startKey,
                traceExternalId: span.traceId,
                ...retry(retryOf),
                ...slot,
              });
              const attempt = retryOf ? { attempt: retryOf } : {};
              await store.write(file, { stage: "running", executionId: execution.id, ...attempt });
              let state: TerminalState = "succeeded";
              let output: JsonValue | undefined;
              let generated: TargetResult["files"] | undefined;
              let targetError: unknown;
              try {
                const result = await options.target(targetInputs, {
                  config: targetConfig,
                  item: structuredClone(frozenCase),
                  span,
                  executionId: execution.id,
                  files: structuredClone(inputFiles),
                  outputDirectory,
                  repetition,
                  repetitions,
                });
                if (result instanceof TargetResult) {
                  output = result.output;
                  generated = result.files;
                } else output = result;
              } catch (thrown) {
                // A failure that kept an output (a conversation's earlier replies) completes as
                // its cause with that output.
                const error = thrown instanceof TargetErrorWithOutput ? thrown.cause : thrown;
                if (error instanceof TargetOutcomeUncertainError) throw error;
                // A stop the caller asked for is no outcome: the execution stays open for the
                // resumed run to replace instead of being scored as cancelled.
                if (error instanceof TargetCancelledError && options.signal?.aborted) {
                  options.hue.recordError(span.span, error);
                  await store.write(file, {
                    stage: "interrupted",
                    executionId: execution.id,
                    ...attempt,
                  });
                  throw error;
                }
                state = error instanceof TargetCancelledError ? "cancelled" : "error";
                targetError = error;
                // Kept only when outputs are stored: a resume could not restore one held in
                // memory alone, and a failed case has no other use for it.
                if (thrown instanceof TargetErrorWithOutput && options.persistResultContent)
                  output = thrown.output;
                options.hue.recordError(span.span, error);
              }
              // Output validation is outside the target catch: a successful target never becomes an agent error because upload serialization failed.
              if (output !== undefined) {
                try {
                  output = json(output, caseValueBounds);
                } catch (error) {
                  // An output over the size, count or depth bounds is the target's own failure, as
                  // a file it cannot deliver is: the case completes as an error and the run goes
                  // on. Output that is not JSON at all still stops the run for inspection.
                  const limit =
                    error instanceof RangeError ? outputLimits.get(error.message) : undefined;
                  if (limit === undefined) {
                    await store.write(file, {
                      stage: "serialization_failed",
                      executionId: execution.id,
                    });
                    throw new OutcomeSerializationError(execution.id);
                  }
                  state = "error";
                  output = undefined;
                  targetError = new OutputTooLargeError(limit);
                  options.hue.recordError(span.span, targetError);
                }
              }
              if (output !== undefined) span.setOutput(output);
              let staged: StagedOutputFile[] = [];
              // An empty declared list (a direct case answered only through stdout, or
              // `withFiles(output, [])`) means no generated files, not a missing-files error.
              if (generated !== undefined && generated.length > 0 && state === "succeeded") {
                try {
                  staged = await stageOutputFiles(generated, join(caseDirectory, "outputs"));
                } catch (error) {
                  // Files the target declared but did not deliver are its own failure; the
                  // outcome is still saved instead of leaving the execution uncertain.
                  if (!(error instanceof OutputFileError)) throw error;
                  state = "error";
                  targetError = error;
                  options.hue.recordError(span.span, error);
                }
              }
              const uploading: Uploading = {
                stage: "uploading",
                executionId: execution.id,
                trace: { traceId: span.traceId, spanId: span.spanId },
                state,
                hasOutput: output !== undefined,
                ...(options.persistResultContent && output !== undefined ? { output } : {}),
                ...(state === "error" ? { error: errorPayload(targetError) } : {}),
                files: staged,
                ...attempt,
              };
              // Without persisted result content a restart cannot reconstruct the outcome; the
              // saved stage then reports the execution as uncertain instead of guessing.
              files.keepOutputs = true;
              await store.write(file, uploading);
              outcome = uploading;
              return prepare(file, uploading, frozenCase, caseDirectory, output);
            },
            {
              parentContext: ROOT_CONTEXT,
              input: frozenCase.inputs,
              attributes: {
                "hue.experiment.id": experiment.id,
                "hue.dataset.case.id": item.id,
                ...(repetitions > 1 ? { "hue.case.repetition": repetition } : {}),
              },
            },
          );
        } catch (error) {
          // A failure after the outcome was saved (fetching the scorers' files, uploading the
          // target's files): the root has ended, so the count of spans the case ended is saved with
          // the outcome, and a resume holds the trace's receipt to it before completing.
          const spans = outcome?.trace
            ? options.hue.transport.spansEnded?.(outcome.trace.traceId)
            : undefined;
          if (outcome?.trace && spans !== undefined) {
            outcome.trace.spans = spans;
            await store.write(file, outcome);
          }
          throw error;
        }
        files.keepOutputs = false;
        // End root before waiting for both OTLP signals. Export failure leaves the prepared checkpoint intact.
        let exportError: Error | undefined;
        try {
          // The flush itself throws for any failure since the last flush; the issues it recorded
          // are read below, where they are attributed.
          await options.hue.flush().catch((error: unknown) => {
            if (!(error instanceof HueExportError)) throw error;
          });
          // The transport is shared by every case in flight, so a failure the flush reports may
          // be another case's. Each issue names the traces of the records it concerned: one that
          // names this trace is this case's failure, final because its evidence is incomplete;
          // one that names only others is not this case's; one that names no trace (a processor
          // flush that failed) may be anyone's, and this case's trace receipt decides: its root
          // span landed, or the case stays pending for the receipt to decide again on resume.
          const decided = checkpoint as Prepared;
          const traceId = decided.trace?.traceId;
          // Every span the case ended has reached the exporter by now; the receipt is held to
          // that count, so a lost child span is not hidden behind a root span that landed. The
          // count is saved before anything is decided, so a process that stops here leaves a
          // pending checkpoint the receipt can be held to; a transport that does not count (an
          // older or borrowed one) leaves no count, and the receipt then cannot accept.
          if (decided.trace && traceId !== undefined) {
            const spans = options.hue.transport.spansEnded?.(traceId);
            if (spans !== undefined) {
              decided.trace.spans = spans;
              await store.write(file, decided);
            }
          }
          if (options.hue.transport.getFailureSequence() !== failureSequenceBefore) {
            const retained = options.hue.transport.getIssues();
            const issues = retained.filter(
              (issue) => issue.sequence > failureSequenceBefore && issue.kind !== "warning",
            );
            const named = issues.filter(
              (issue) =>
                issue.traceIds && (traceId === undefined || issue.traceIds.includes(traceId)),
            );
            // An issue naming no trace, and a failure whose issue the bounded history has already
            // rolled past (the oldest retained issue is younger than the first this case could
            // have caused), may be anyone's.
            const unattributed = issues.filter((issue) => !issue.traceIds);
            const evicted =
              issues.length === 0 || (retained[0]?.sequence ?? 0) > failureSequenceBefore + 1;
            if (named.length) {
              checkpoint.exportState = "failed";
              await store.write(file, checkpoint);
              throw new HueExportError(
                [...named, ...unattributed],
                options.hue.transport.getReport(),
              );
            }
            if (
              (unattributed.length || evicted) &&
              !(await traceLanded(options.hue, decided.trace))
            )
              throw new HueExportError(unattributed, options.hue.transport.getReport());
          }
        } catch (error) {
          exportError = error as Error;
        }
        try {
          if (exportError === undefined) {
            checkpoint.exportState = "accepted";
            await store.write(file, checkpoint);
          }
        } catch (error) {
          // The explicitly chosen omission policy can complete without acknowledged telemetry.
          if (options.traceEvidence.mode !== "omit") throw error;
        }
        if (
          exportError !== undefined &&
          options.traceEvidence.mode !== "omit" &&
          options.traceNotAccepted === "pending"
        ) {
          // The outcome stands as the target gave it; Hue attaches the trace once it holds
          // every span the case ended, which the checkpoint's count tells it.
          pendingCompletion(checkpoint as Prepared);
          await store.write(file, checkpoint);
        } else if (exportError !== undefined && options.traceEvidence.mode !== "omit") {
          if (options.traceNotAccepted !== "fail_case") throw exportError;
          // Required evidence that Hue did not accept fails the case rather than leaving its
          // execution started: the outcome is kept, the evidence is declared omitted. Only an
          // export failure takes this path; a checkpoint that cannot be saved is raised above.
          const failed = checkpoint as Prepared;
          const issues = telemetryIssueCounts(exportError);
          failWithoutEvidence(
            failed,
            "TelemetryNotAccepted",
            describeTelemetryIssues(issues),
            options.persistResultContent,
          );
          failed.exportState = "not_accepted";
          failed.telemetryIssues = issues;
          await store.write(file, failed);
        }
      }
      const prepared = checkpoint as Prepared;
      await options.client.getExecution(prepared.executionId);
      // A saved outcome no flush decided on is asked about through its trace receipt: the root
      // span there says the case's export landed before the process stopped, or that a later
      // flush of the same transport delivered it. An export failure that named this trace is
      // final: the evidence is incomplete whatever the receipt holds.
      if (
        prepared.exportState === "pending" &&
        prepared.complete.traceEvidence !== "omit" &&
        (await traceLanded(options.hue, prepared.trace))
      ) {
        prepared.exportState = "accepted";
        // A completion made pending by an earlier receipt read is required again: the trace
        // landed, so Hue freezes it at completion as for any accepted case.
        if (prepared.complete.traceEvidence === "pending") acceptedCompletion(prepared);
        await store.write(file, prepared);
      }
      // Under the pending policy a saved outcome the receipt does not accept, whether no flush
      // decided it or an export failure named its trace, completes with the trace pending rather
      // than being refused: Hue attaches the trace when it arrives in full.
      if (
        options.traceNotAccepted === "pending" &&
        prepared.exportState !== "accepted" &&
        prepared.exportState !== "not_accepted" &&
        prepared.complete.traceEvidence !== "omit" &&
        prepared.complete.traceEvidence !== "pending"
      ) {
        pendingCompletion(prepared);
        await store.write(file, prepared);
      }
      if (
        prepared.exportState !== "accepted" &&
        prepared.complete.traceEvidence !== "omit" &&
        prepared.complete.traceEvidence !== "pending"
      )
        throw new TraceExportUnacknowledgedError(prepared.executionId);
      const save = () => store.write(file, prepared);
      const notAccepted: TelemetryNotAccepted | undefined =
        prepared.exportState === "not_accepted"
          ? {
              caseId: item.id,
              caseKey: item.externalKey,
              executionId: prepared.executionId,
              issues: prepared.telemetryIssues ?? [],
            }
          : undefined;
      if (!prepared.completion) {
        const completion = await options.client
          .completeExecution(prepared.executionId, prepared.complete)
          .catch(async (error: unknown) => {
            // Hue ended the execution itself (`client_abandoned`, the runner having missed its
            // deadline): it is terminal without a subject and refuses every completion, so the
            // case ends here and the run can still finish.
            if (
              error instanceof HueApiError &&
              error.status === 409 &&
              abandonedByHue(await options.client.getExecution(prepared.executionId))
            )
              return null;
            if (
              !traceTooLarge(error) ||
              prepared.complete.traceEvidence !== "required" ||
              (options.traceNotAccepted !== "pending" && options.traceNotAccepted !== "fail_case")
            )
              throw error;
            // Refused whole, so nothing was recorded: the same key completes the case again,
            // with the trace pending (Hue omits it, naming its size) or the case failed.
            if (options.traceNotAccepted === "pending") pendingCompletion(prepared);
            else
              failWithoutEvidence(
                prepared,
                "TraceEvidenceTooLarge",
                "trace_too_large: the trace is past Hue's snapshot limits",
                options.persistResultContent,
              );
            await save();
            return options.client.completeExecution(prepared.executionId, prepared.complete);
          });
        if (!completion) {
          (report.abandoned ??= []).push({
            caseId: item.id,
            caseKey: item.externalKey,
            executionId: prepared.executionId,
          });
          return;
        }
        prepared.completion = completion;
        for (const score of prepared.scores)
          score.payload.evaluationItemId = prepared.completion.evaluationItemId;
        await save();
        // Once per failed case: a resumed call finds the completion and only reports it.
        if (notAccepted) await options.onTelemetryNotAccepted?.(notAccepted);
      }
      if (notAccepted) (report.telemetryNotAccepted ??= []).push(notAccepted);
      if (prepared.complete.traceEvidence === "pending")
        (report.tracePending ??= []).push({
          caseId: item.id,
          caseKey: item.externalKey,
          executionId: prepared.executionId,
          ...(prepared.complete.traceSpanCount !== undefined
            ? { spanCount: prepared.complete.traceSpanCount }
            : {}),
        });
      const results = await uploadScores(
        options,
        experiment.evaluation.id,
        prepared.scores,
        save,
        versions,
      );
      completed(item.id, repetition, prepared.executionId, prepared.completion.subjectId);
      report.resultIds.push(...results);
    };
    await pool(units, concurrency, async ({ item, repetition }) => {
      // A world case's directory goes however the case ends, a forced exit included. An
      // interrupted upload keeps only the staged outputs it resumes from; inputs are downloaded
      // anew for scoring. A direct case's directory stays for inspection, except the scorers'
      // copies of evaluator-only files, which go too, so no later case's target finds them.
      const files: CaseFiles = {
        keepOutputs: true,
        directory: worldDirectoryOf(item.id, repetition),
      };
      const evaluatorInputs = join(directDirectoryOf(item.id, repetition), "evaluator-inputs");
      const untrack = onForcedExit(() => {
        releaseWorldFilesSync(files.directory, files.keepOutputs);
        rmSync(evaluatorInputs, { recursive: true, force: true });
      });
      try {
        await runCase(item, repetition, files);
        await releaseWorldFiles(files.directory, false);
      } catch (error) {
        await releaseWorldFiles(files.directory, files.keepOutputs);
        throw error;
      } finally {
        await removeCaseFiles(evaluatorInputs);
        untrack();
      }
    });
    // A stop that came while the last cases saved their outcomes still leaves the run open.
    if (options.signal?.aborted) throw new TargetCancelledError();
    if (recoveredCompletion) {
      // Completion is durable before local scores are uploaded. Recover missing scores from
      // saved subjects and preserve any result receipts that already exist.
      const recovered = await rescore({
        ...options,
        runId: experiment.evaluation.id,
        checkpointDirectory: join(options.checkpointDirectory, "recovered-scores"),
      });
      report.resultIds = [...new Set([...report.resultIds, ...recovered.resultIds])];
    }
    if (experiment.finishedAt) return report;
    let finish = await store.read<{ key: string }>("finish");
    if (!finish) {
      finish = { key: randomUUID() };
      await store.write("finish", finish);
    }
    await options.client.finishExperiment(experiment.id, finish.key);
    return report;
  } finally {
    await store.release();
  }
}

/** Scores existing immutable subjects; this API has no target callback. */
export async function rescore(options: RescoreOptions): Promise<RunnerReport> {
  const concurrency = settings(options);
  const [project, run] = await Promise.all([
    options.client.checkConnection(),
    options.client.getEvaluationRun(options.runId),
  ]);
  if (!options.deferUnboundLocalScorers)
    validateScorerBindings(run.scorerVersions, options.scorers);
  const items = await allPages((after) => options.client.listEvaluationItems(run.id, { after }));
  if (items.length !== run.itemCount)
    throw new Error("Frozen evaluation run item count differs from API items");
  const store = await CheckpointStore.acquire(options.checkpointDirectory, {
    kind: "rescore",
    projectId: project.id,
    baseUrl: options.client.baseUrl,
    runId: run.id,
    pins: run.scorerVersions
      .map(({ id, contentDigest }) => ({ id, contentDigest }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    persistResultContent: options.persistResultContent,
    ...(options.environmentEvidence ? { environmentEvidence: options.environmentEvidence } : {}),
  });
  const report: RunnerReport = {
    runId: run.id,
    subjectIds: [],
    resultIds: [],
    deferredScorerVersionIds: run.scorerVersions
      .filter((version) => !executableHere(version.definition, options))
      .map((version) => version.id),
  };
  const filesRoot = resolve(options.filesDirectory ?? join(options.checkpointDirectory, "files"));
  try {
    // Grade again can also schedule Hue's built-in checks. Terminal results are immutable:
    // preserve their receipts, including when another executor wins during local scoring.
    const resultKey = (itemId: string, scorerVersionId: string) => `${itemId}:${scorerVersionId}`;
    const receipts = new Map<string, string>();
    const refreshReceipts = async () => {
      const results = await allPages(
        (after) => options.client.listResults(run.id, { after }),
        5000 * 32,
      );
      for (const result of results)
        receipts.set(resultKey(result.itemId, result.scorerVersionId), result.id);
    };
    await refreshReceipts();
    await pool(items, concurrency, async (item) => {
      const file = `item-${uuid(item.id)}`;
      const pending = run.scorerVersions.filter(
        (version) => !receipts.has(resultKey(item.id, version.id)),
      );
      let saved = await store.read<{ scores: SavedResult[] }>(file);
      if (!saved && !pending.some((version) => executableHere(version.definition, options)))
        saved = { scores: [] };
      if (!saved) {
        const subject = await options.client.getSubject(item.subjectId);
        // The frozen manifest holds the case inputs and the target's documents; a code
        // evaluator grades the saved bytes, verified against their pinned identities.
        // Built-ins grade the JSON output alone, so no file — least of all a scorer-only
        // organization template or evaluator reference — is fetched onto this machine for them.
        const codeEvaluatorRunsHere = pending.some(
          (version) =>
            version.definition.kind === "local_code" && executableHere(version.definition, options),
        );
        const files =
          codeEvaluatorRunsHere && subject.files?.length
            ? await downloadCaseFiles(
                options.client,
                subject.files,
                join(filesRoot, `subject-${uuid(item.subjectId)}`),
                subject.primaryArtifactId,
              )
            : [];
        // Older servers omit the world pin; keep their previous behaviour.
        const hasEnvironment =
          subject.environmentVersionId === undefined
            ? true
            : subject.environmentVersionId !== null || Boolean(subject.worldModelReference);
        const scores = await scoresFor(
          pending,
          {
            inputs: subject.inputs,
            hasOutput: subject.hasOutput,
            hasExpected: subject.hasExpected,
            ...(subject.hasOutput ? { output: subject.output! } : {}),
            ...(subject.hasExpected ? { expected: subject.expected! } : {}),
            metadata: subject.metadata,
            executionState: subject.executionState,
            ...(files.length ? { files } : {}),
          },
          options,
          subject.executionId,
          hasEnvironment,
        );
        for (const score of scores) score.payload.evaluationItemId = item.id;
        saved = { scores };
        await store.write(file, saved);
      }
      const current = saved;
      for (const score of current.scores) {
        const receipt = receipts.get(resultKey(item.id, score.payload.scorerVersionId));
        if (receipt) score.receipt = [receipt];
      }
      const results = await uploadScores(
        options,
        run.id,
        current.scores,
        () => store.write(file, current),
        run.scorerVersions,
        async (score) => {
          await refreshReceipts();
          const receipt = receipts.get(resultKey(item.id, score.payload.scorerVersionId));
          return receipt ? [receipt] : undefined;
        },
      );
      report.subjectIds.push(item.subjectId);
      report.resultIds.push(
        ...new Set([
          ...results,
          ...run.scorerVersions.flatMap((version) => {
            const receipt = receipts.get(resultKey(item.id, version.id));
            return receipt && executableHere(version.definition, options) ? [receipt] : [];
          }),
        ]),
      );
    });
    return report;
  } finally {
    await store.release();
  }
}
