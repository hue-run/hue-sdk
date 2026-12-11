import type { JsonValue } from "../types.js";
import type { EnvironmentCoverage } from "../world/types.js";

export type { JsonValue } from "../types.js";
/** One page of a paginated list. */
export interface Page<T> {
  /** Items on this page. */
  items: T[];
  /** Cursor for the next page, or `null` on the last page. */
  nextCursor: string | null;
}
/** Cursor pagination for list methods. */
export interface PageOptions {
  /** Cursor returned as `nextCursor` by the previous page. */
  after?: string;
  /** Page size, 1–100. */
  limit?: number;
}
/** Cursor pagination for registry methods that can include archived identities. */
export interface RegistryPageOptions extends PageOptions {
  /** Include archived identities so callers can diagnose slug conflicts explicitly. */
  includeArchived?: boolean;
  /** Only identities carrying any of these tag names, matched without case. */
  tags?: string[];
}
/** Human-readable identity of a dataset or scorer. */
export interface Identity {
  /** Display name. */
  name: string;
  /** URL-safe slug, unique within the project. */
  slug: string;
  /** Optional description. */
  description?: string;
}
/** A dataset or scorer to create, with the names of the tags it starts with. */
export interface TaggedIdentity extends Identity {
  /** Tag names; a name the project has no tag for creates one. */
  tags?: string[];
}
/** Identity fields and tags to change on a dataset or scorer; omitted fields stay. */
export interface IdentityUpdate {
  /** New display name. */
  name?: string;
  /** New description. */
  description?: string;
  /** Every tag name the item should carry; replaces its tags. */
  tags?: string[];
}
/** An experiment's (run's) name and tags after an update. */
export interface UpdatedRun {
  /** Experiment (run) ID. */
  id: string;
  /** Display name. */
  name: string;
  /** The experiment's own tags. */
  tags: Tag[];
  /** Its dataset's (eval set's) tags. */
  evalSetTags: Tag[];
}
/** The colors a tag can take. */
export type TagColor =
  | "default"
  | "gray"
  | "brown"
  | "orange"
  | "yellow"
  | "green"
  | "blue"
  | "purple"
  | "pink"
  | "red";
/** A project's tag: a named, colored label that groups datasets, scorers and experiments. */
export interface Tag {
  /** Tag ID. */
  id: string;
  /** Name, unique in the project without case. */
  name: string;
  /** Display color. */
  color: TagColor;
}
/** A dataset and its versions. */
export interface Dataset extends Identity {
  /** Dataset ID. */
  id: string;
  /** Archive timestamp on current servers; absent on older compatible responses. */
  archivedAt?: string | null;
  /** The dataset's tags on servers that support tags; absent on older responses. */
  tags?: Tag[];
  /** Versions of this dataset. */
  versions: DatasetVersion[];
}
/** One version of a dataset; frozen versions are immutable and can back experiments. */
export interface DatasetVersion {
  /** Version ID. */
  id: string;
  /** Owning dataset ID. */
  datasetId: string;
  /** Sequential version number within the dataset. */
  version: number;
  /** Optimistic-concurrency revision; pass it as `expectedRevision` when writing. */
  revision: number;
  /** When the version was frozen, or `null` while it is still a draft. */
  frozenAt: string | null;
  /** Digest of the frozen content, or `null` for a draft. */
  contentDigest: string | null;
}
/** One evaluator version a run of an eval set version pins by default. */
export interface EvalSetRunEvaluator {
  /** Evaluator version ID. */
  id: string;
  /** Owning evaluator ID. */
  evaluatorId: string;
  /** Evaluator slug. */
  slug: string;
  /** Evaluator display name. */
  name: string;
  /** Definition kind, such as `world_outcome` (a case's checks) or `world_judge`. */
  kind: string;
  /** Version number within the evaluator. */
  version: number;
  /** How many of the selected cases need it. */
  cases: number;
}
/**
 * The evaluators a run of an eval set version, or of some of its cases, needs: the outcome
 * evaluator for cases with checks and each judge a case's criteria name, at its latest version,
 * whether or not the cases were published from traces. `hue eval --set` pins these when no
 * evaluator is chosen.
 */
export interface EvalSetVersionRun {
  /** The eval set version. */
  datasetVersionId: string;
  /** Same as `datasetVersionId`. */
  evalSetVersionId: string;
  /** Version number. */
  version: number;
  /** Whether the version is saved (frozen). */
  saved: boolean;
  /** Selected cases. */
  cases: number;
  /** Selected cases that pin a World. */
  worldCases: number;
  /** Selected cases no evaluator grades. */
  ungradedCases: number;
  /** Whether a run with `evaluatorVersionIds` grades every selected case as it needs. */
  ready: boolean;
  /** What stops such a run, in the order to resolve them. */
  blockers: string[];
  /** Evaluator versions to pin, outcome evaluators first, then judges. */
  evaluatorVersionIds: string[];
  /** The same versions, named. */
  evaluators: EvalSetRunEvaluator[];
  /** Judges some cases pin that a run would apply to every case; left out, add them on purpose. */
  judgeVersionIdsLeftOut: string[];
  /** Cases whose checks no single outcome evaluator was chosen for, with the candidates. */
  outcomeGaps: {
    /** `world` checks need a case-outcome evaluator; `answer` checks the shared answer one. */
    grading: "world" | "answer";
    /** Cases whose checks it leaves ungraded. */
    cases: number;
    /** `none`: no evaluator could grade them; `several`: more than one could; `stale`: only
     * ones on an older entry could. */
    reason: "none" | "several" | "stale";
    /** Evaluator versions to choose from with `--scorer-version`, newest first. */
    candidates: string[];
  }[];
  /** Judge slugs cases name that the project has no evaluator for. */
  unresolvedJudges: {
    /** The judge slug a case's criteria name. */
    slug: string;
    /** Cases that name it. */
    cases: number;
  }[];
}
/** A case's frozen World model selection: Hue prepares its runtime World at execution. */
export interface WorldModelReference {
  /** The World model the case was built against. */
  modelId: string;
  /** When the model's state was captured, as an RFC 3339 timestamp. */
  representedAt: string;
  /** The model generation the case freezes. */
  generation: string;
}

/** Whether a case runs in a World: it pins an immutable world version or a World model
 * reference. A case with neither runs direct. */
export function pinsWorld(item: {
  environmentVersionId?: string | null;
  worldModelReference?: WorldModelReference | null;
}): boolean {
  return Boolean(item.environmentVersionId || item.worldModelReference);
}

/** A stored case: inputs, an optional reference output and metadata. */
export interface DatasetCase {
  /** Case ID. */
  id: string;
  /** Caller-chosen key, unique within the version. */
  externalKey: string;
  /** Inputs handed to the target. */
  inputs: JsonValue;
  /** Reference output for scorers, when known. */
  expected?: JsonValue;
  /** Caller-owned metadata. */
  metadata: Record<string, JsonValue>;
  /** Dataset version the case belongs to. */
  datasetVersionId: string;
  /** Exact immutable simulated world selected for this case, when present. */
  environmentVersionId?: string | null;
  /** A frozen World model selection whose runtime World Hue prepares at execution. */
  worldModelReference?: WorldModelReference | null;
  /** Immutable trace provenance retained when the case was promoted from a trace. */
  sourceTraceId?: string | null;
  /** Immutable source trace revision paired with `sourceTraceId`. */
  sourceTraceRevision?: number | null;
  /** Immutable input-file manifest identity, when files are attached. */
  artifactManifestId?: string | null;
}
/** An eval set and its versions. Both field names remain available during v1 compatibility. */
export type EvalSet = Omit<Dataset, "versions"> & {
  /** Versions of this eval set. */
  versions: EvalSetVersion[];
};
/** A version of an eval set, with its product field name. */
export type EvalSetVersion = DatasetVersion & {
  /** Owning eval set ID. */
  evalSetId: string;
};
/** A stored case in an eval set version. */
export type EvalSetCase = DatasetCase & {
  /** Eval set version containing this case. */
  evalSetVersionId: string;
};
/** One pinned input file of a case or subject, as recorded in Hue's immutable manifest. */
export interface CaseFile {
  /** Hue artifact identity of the pinned bytes. */
  artifactId: string;
  /** How the file relates to the case; `org_template` is evaluator-only. */
  role:
    | "source"
    | "attached_template"
    | "attached_reference"
    | "original"
    | "org_template"
    | "evaluator_reference";
  /** Declared file name. */
  filename: string;
  /** Declared content type. */
  contentType: string;
  /** Verified size in bytes. */
  byteSize: number;
  /** Verified SHA-256, hex encoded. */
  sha256: string;
}
/** A frozen manifest entry of a subject: the case inputs plus the outputs the target produced. */
export type SubjectFile = Omit<CaseFile, "role"> & {
  /** Input role, or `output` for a file the target generated. */
  role: CaseFile["role"] | "output";
};
/** A frozen case as an experiment sees it. */
export interface ExperimentCase extends DatasetCase {
  /** Whether a reference output is stored; JSON `null` counts as present. */
  hasExpected: boolean;
  /** Pinned input files, present on current servers when the case has a manifest. */
  inputFiles?: CaseFile[];
}
/** Input for {@link EvaluationClient.addCase}. */
export interface CaseWrite {
  /** Current `revision` of the draft version; the write fails when it has moved. */
  expectedRevision: number;
  /** Caller-chosen key, unique within the version. */
  externalKey: string;
  /** Inputs handed to the target. */
  inputs: JsonValue;
  /** Reference output for scorers. */
  expected?: JsonValue;
  /** Caller-owned metadata. */
  metadata?: Record<string, JsonValue>;
  /** Immutable simulated-world version selected for this case. */
  environmentVersionId?: string | null;
  /** Input files pinned to the case, at most 32: artifacts this project already holds, or bytes
   * the client uploads first. Roles other than `org_template` and `evaluator_reference` reach the
   * target; those two reach only scorers. */
  files?: CaseFileWrite[];
}
/** A pinned input file as the case API takes it. */
export interface CaseFileReference {
  /** A ready artifact of this project. */
  artifactId: string;
  /** Who receives the file. */
  role: CaseFile["role"];
}
/**
 * A pinned input file for {@link CaseWrite.files}: a {@link CaseFileReference}, or a file the
 * client uploads as a verified artifact, from `bytes` or read from `path`: hashed a slice at a
 * time when the case is checked, then read again as it is uploaded, one file at a time. An
 * uploaded file must have one of `outputContentTypes`, a well-formed name of 1–255 UTF-16 code
 * units without path separators or control characters, and 1 byte to 100 MiB.
 */
export type CaseFileWrite =
  | (CaseFileReference & {
      /** Not set on an artifact reference: the artifact keeps its own name. */
      filename?: undefined;
      /** Not set on an artifact reference: the artifact keeps its own type. */
      contentType?: undefined;
      /** Not set in this form. */
      bytes?: undefined;
      /** Not set in this form. */
      path?: undefined;
    })
  | ({
      /** Who receives the file. */
      role: CaseFile["role"];
      /** File name Hue stores. */
      filename: string;
      /** One of `outputContentTypes`, the media types Hue stores as artifacts. */
      contentType: string;
      /** Not set when the file is given as bytes or a path. */
      artifactId?: undefined;
    } & (
      | {
          /** The file's bytes. */
          bytes: Uint8Array;
          /** Not set in this form. */
          path?: undefined;
        }
      | {
          /** Path of the file on this machine. */
          path: string;
          /** Not set in this form. */
          bytes?: undefined;
        }
    ));
/** A typed metric a scorer declares and must report exactly once per scored result. */
export type MetricDefinition =
  | {
      /** Metric name. */
      name: string;
      /** Boolean or free-text metric. */
      type: "boolean" | "text";
      /** What the metric checks, shown with its check in Hue's run view (1–500 characters). */
      description?: string;
    }
  | {
      /** Metric name. */
      name: string;
      /** Numeric metric. */
      type: "number";
      /** What the metric checks, shown with its check in Hue's run view (1–500 characters). */
      description?: string;
      /** Inclusive lower bound. */
      min?: number;
      /** Inclusive upper bound. */
      max?: number;
    }
  | {
      /** Metric name. */
      name: string;
      /** Categorical metric. */
      type: "category";
      /** What the metric checks, shown with its check in Hue's run view (1–500 characters). */
      description?: string;
      /** Allowed values. */
      categories: string[];
    };
/** A pinned scorer definition executed locally, by a person, or by Hue. */
export type ScorerDefinition =
  | {
      /** Hue built-in scorer. */
      kind: "builtin";
      /** Exact typed JSON equality with the reference output. */
      entry: "hue.exact_match.v1";
      /** No configuration. */
      config: Record<string, never>;
    }
  | {
      /** Hue built-in scorer. */
      kind: "builtin";
      /** String inclusion of the reference output in the output. */
      entry: "hue.includes.v1";
      /** Pinned comparison options. */
      config: {
        /** Compare case-sensitively. */
        caseSensitive: boolean;
      };
    }
  | {
      /** Hue built-in scorer. */
      kind: "builtin";
      /** JSON Schema draft 2020-12 validation of the output. */
      entry: "hue.json_schema.v1";
      /** Pinned schema. */
      config: {
        /** JSON Schema the output must satisfy. */
        schema: JsonValue;
      };
    }
  | {
      /** Trusted local callback bound by digest; Hue never downloads or runs the source. */
      kind: "local_code";
      /** Implementation language. */
      language: "typescript" | "python";
      /** Exported function name in the source. */
      entrypoint: string;
      /** SHA-256 of the declared source. */
      sourceDigest: string;
      /** Metrics the callback reports. */
      metrics: MetricDefinition[];
    }
  | {
      /** Scored inside Hue using immutable world evidence; the local runner defers it. */
      kind: "world_outcome";
      /** Pinned Hue-executed outcome evaluator. */
      entry: "hue.conversion_outcome.v1";
      /** The seven fixed boolean metrics defined by the entry. */
      metrics: MetricDefinition[];
    }
  | {
      /** Scored inside Hue using immutable world evidence; the local runner defers it. */
      kind: "world_outcome";
      /** v1's rubric with the destination reported as `recipient`, `thread` and `subject`. */
      entry: "hue.conversion_outcome.v2";
      /** The ten fixed boolean metrics defined by the entry. */
      metrics: MetricDefinition[];
    }
  | {
      /** A case's reviewed outcome assertions, scored inside Hue; the local runner defers it. */
      kind: "world_outcome";
      /** Pinned Hue-executed assertions evaluator. */
      entry: "hue.outcome_assertions.v2";
      /** `task_success` and the fixed assertion counts defined by the entry. */
      metrics: MetricDefinition[];
    }
  | {
      /** The v2 assertions plus the case's calibrated judges, scored inside Hue; the local runner
       * defers it. */
      kind: "world_outcome";
      /** Pinned Hue-executed assertions-and-judges evaluator. */
      entry: "hue.outcome_assertions.v3";
      /** `task_success`, the assertion counts and the judge counts defined by the entry. */
      metrics: MetricDefinition[];
      /** The judge pin: model, template and sampling policy belong to the version. */
      config: {
        /** The judge every case scored by this version uses. */
        judge: OutcomeJudgeConfig;
      };
    }
  | {
      /** A case's reviewed assertions, scored inside Hue from gateway evidence. */
      kind: "world_outcome";
      /** Versioned gateway-ledger assertion semantics. */
      entry:
        | "hue.outcome_assertions.v4"
        | "hue.outcome_assertions.v5"
        | "hue.outcome_assertions.v6";
      /** `task_success` and the fixed assertion counts defined by the entry. */
      metrics: MetricDefinition[];
    }
  | {
      /** An answer-only case, scored inside Hue without world evidence. */
      kind: "world_outcome";
      /** Versioned answer semantics; the pinned judge is required to decide the case. */
      entry: "hue.answer_outcome.v1" | "hue.answer_outcome.v2";
      /** The assertion and judge counts defined by the entry. */
      metrics: MetricDefinition[];
      /** The judge pin used to score the answer. */
      config: {
        /** The required judge every case scored by this version uses. */
        judge: OutcomeJudgeConfig;
      };
    }
  | {
      /** Scored by a person in Hue; the local runner defers it. */
      kind: "manual";
      /** Metrics the reviewer records. */
      metrics: MetricDefinition[];
    }
  | {
      /** Hosted model judge dispatched through `createJudgeJobs`; the local runner defers it. */
      kind: "llm_judge";
      /** Judge model and rubric. */
      config: JudgeConfig;
      /** Metrics the judge reports. */
      metrics: MetricDefinition[];
    };
/** The judge a `hue.outcome_assertions.v3` version pins. */
export interface OutcomeJudgeConfig {
  /** A provider-prefixed model id, such as `anthropic/claude-fable-5.1`. */
  model: string;
  /** The model's provider. */
  provider: string;
  /** SHA-256 hex digest of the judge template: its fixed instructions and evidence rendering. */
  template: string;
  /** Answers sampled per rubric item, 1–9; a majority decides. */
  samples: number;
  /** Sampling temperature, 0–2. */
  temperature: number;
  /** Output token limit per answer. */
  maxOutputTokens: number;
  /** Per-answer timeout in milliseconds. */
  timeoutMs: number;
}
/** Configuration of a hosted judge scorer. */
export interface JudgeConfig {
  /** Judge model identifier. */
  model: string;
  /** Judge model provider. */
  provider: string;
  /** Rubric prompt the judge follows. */
  rubric: string;
  /** Subject fields bound into the rubric. */
  bindings: {
    /** Placeholder name in the rubric. */
    name: string;
    /** JSON path into the subject. */
    path: string;
    /** Whether the bound value must be present. */
    required: boolean;
  }[];
  /** Output token cap for the judge call. */
  maxOutputTokens: number;
  /** Judge call timeout in milliseconds. */
  timeoutMs: number;
  /** Sampling temperature, when set. */
  temperature?: number;
}
/** A result as listed by {@link EvaluationClient.listResults}. */
export interface ResultSummary {
  /** Result ID. */
  id: string;
  /** Evaluation item the result scores. */
  itemId: string;
  /** Scorer version that produced it. */
  scorerVersionId: string;
  /** Outcome state. */
  state: "scored" | "error" | "skipped";
}
/** A full stored result from {@link EvaluationClient.getResult}. */
export interface StoredResult extends ResultSummary {
  /** Evaluation run the result belongs to. */
  runId: string;
  /** Reported metric values. */
  metrics: Metric[];
  /** Scorer explanation, or `null` when absent or not persisted. */
  explanation: string | null;
  /** Scorer evidence. */
  evidence: JsonValue;
  /** Failure for `state: "error"`, otherwise `null`. */
  error: TypedError | null;
  /** Source digest of the local scorer that produced it, when applicable. */
  sourceDigest: string | null;
  /** True only for a `skipped` result Hue's own outcome scoring recorded because the evaluator
   * does not apply to the case (it has no outcome criteria or conversion rubric to grade); a
   * submitted result never reads true. Absent from servers that predate it. */
  notApplicable?: boolean;
}
/** A hosted judge job and its charge accounting. */
export interface JudgeJob {
  /** Job ID. */
  id: string;
  /** Evaluation run. */
  runId: string;
  /** Evaluation item being judged. */
  itemId: string;
  /** Judge scorer version. */
  scorerVersionId: string;
  /** Execution state. */
  state: "queued" | "running" | "completed" | "cancelled" | "uncertain";
  /** Charge state after any separately verified reconciliation. */
  chargeState: "unreserved" | "reserved" | "settled" | "uncertain";
  /** Preserved charge state before any separately verified reconciliation. */
  originalChargeState: JudgeJob["chargeState"];
  /** Budget reserved for the job, in micro-USD. */
  reservationMicroUsd: number;
  /** Verified actual charge in micro-USD, or `null` until settled. */
  actualMicroUsd: number | null;
  /** Separately verified settlement, or `null` when there is none. */
  reconciliation: {
    /** Reconciled job ID. */
    jobId: string;
    /** Verified charge in micro-USD. */
    actualMicroUsd: number;
    /** Reference to the settlement evidence. */
    evidenceReference: string;
    /** Why the charge was reconciled. */
    reason: string;
    /** When the reconciliation was recorded. */
    createdAt: string;
  } | null;
  /** Provider price quote behind the reservation. */
  priceQuote: JsonValue;
  /** Original provider receipt. */
  receipt: JsonValue;
  /** Platform workflow ID once dispatched, otherwise `null`. */
  workflowId: string | null;
  /** When cancellation was requested, or `null`. */
  cancelRequestedAt: string | null;
  /** Caller-supplied cancellation reason, or `null`. */
  cancellationReason: string | null;
  /** Creation time. */
  createdAt: string;
  /** Start time, or `null` while queued. */
  startedAt: string | null;
  /** Finish time, or `null` until the job is terminal. */
  finishedAt: string | null;
}
/** The project's hosted judge budget and admission controls. */
export interface JudgeBudget {
  /** Project ID. */
  projectId: string;
  /** A judge provider credential is configured. */
  configured: boolean;
  /** Credential resolution does not establish provider acceptance or available funds. */
  authentication?: {
    /** Whether a credential resolved. */
    status: "available" | "unavailable";
    /** How the credential resolved, or `null`. */
    method: "api-key" | "oidc" | null;
    /** What was verified: credential resolution only. */
    verification: "credential_resolution";
  };
  /** Hosted judging is enabled for the project. */
  enabled: boolean;
  /** Total allowance in micro-USD. */
  allowanceMicroUsd: number;
  /** Currently reserved micro-USD. */
  reservedMicroUsd: number;
  /** Settled spend in micro-USD. */
  spentMicroUsd: number;
  /** Maximum concurrently running jobs. */
  maxInFlight: number;
  /** Dispatch is currently blocked. */
  blocked: boolean;
  /** Micro-USD the organization's monthly AI budget can still admit; absent on older servers. */
  organizationAvailableMicroUsd?: number;
  /** The organization's monthly AI budget (one UTC calendar month), which hosted judging draws on.
   * Amounts are decimal USD strings. Absent on older servers; `null` when there is no organization
   * budget to report. */
  organizationBudget?: {
    /** The month's allowance. */
    monthlyAllowanceUsd: string;
    /** Settled spend this month. */
    actualSpendUsd: string;
    /** Reserved by calls in flight. */
    reservedUsd: string;
    /** Held by calls whose cost is not known yet. */
    unresolvedUsd: string;
    /** Calls whose cost is not known yet. */
    unresolvedCalls: number;
    /** What the month can still admit. */
    remainingUsd: string;
    /** First day of the month, `YYYY-MM-DD`. */
    periodStart: string;
    /** When the next month starts, as an ISO 8601 timestamp. */
    resetsAt: string;
    /** No more AI work is admitted this month. */
    paused: boolean;
  } | null;
}
/** A scorer and its published versions. */
export interface Scorer extends Identity {
  /** Scorer ID. */
  id: string;
  /** Archive timestamp on current servers; absent on older compatible responses. */
  archivedAt?: string | null;
  /** The scorer's tags on servers that support tags; absent on older responses. */
  tags?: Tag[];
  /** Published versions, when included in the response. */
  versions?: ScorerVersion[];
}
/** An immutable published scorer definition. */
export interface ScorerVersion {
  /** Version ID; pin it in experiments and runs. */
  id: string;
  /** Digest of the definition. */
  contentDigest: string;
  /** The pinned definition. */
  definition: ScorerDefinition;
}
/** An evaluator and its published versions. */
export type Evaluator = Omit<Scorer, "versions"> & {
  /** Published versions, when included in the response. */
  versions?: EvaluatorVersion[];
};
/** An immutable published evaluator definition. */
export type EvaluatorVersion = ScorerVersion & {
  /** Owning evaluator ID when the server supplies it; older v1 responses may omit it. */
  evaluatorId?: string;
};
/** Final state of a target execution. */
export type TerminalState = "succeeded" | "error" | "cancelled";
/** One attempt to run the target for a case. */
export interface Execution {
  /** Execution ID. */
  id: string;
  /** Attempt number for the case, starting at 1. */
  attempt: number;
  /** Which run of the case this attempt belongs to, 1 to the experiment's `repetitions`; absent
   * on servers without repetitions, where every attempt is repetition 1. */
  repetition?: number;
  /** Current state; `uncertain` means no outcome was saved. */
  state: TerminalState | "started" | "uncertain";
  /** OpenTelemetry trace ID declared for the attempt, or `null`. */
  traceExternalId: string | null;
  /** Subject created on completion, when known. */
  subjectId?: string | null;
  /** Why the attempt ended in error, when it did: `client_abandoned` when Hue ended it because
   * the runner did not complete it in time. */
  error?: {
    /** The error's type, such as `client_abandoned` or `TargetError`. */
    type: string;
    /** Its message, when the runner or Hue stored one. */
    message?: string;
  } | null;
}
/** A case within an experiment and its latest execution. */
export interface ExperimentItem {
  /** Item ID, used with the experiment to address the case. */
  id: string;
  /** The case's caller-chosen key. */
  externalKey: string;
  /** Whether a reference output is stored. */
  hasExpected: boolean;
  /** Latest execution, or `null` before the first start; repetition 1's when the experiment
   * runs each case more than once. */
  execution: Execution | null;
  /** The latest execution of each repetition started so far, in repetition order; absent on
   * servers without repetitions. */
  executions?: (Execution & {
    /** Which run of the case this execution is, from 1. */
    repetition: number;
  })[];
}
/** Scoring progress for an experiment or a historical rescore. */
export interface EvaluationRun {
  /** Run ID. */
  id: string;
  /** Display name. */
  name: string;
  /** Scorer versions pinned to the run. */
  scorerVersions: ScorerVersion[];
  /** Subjects in the run. */
  itemCount: number;
  /** Whether managed scoring jobs are queued or running; absent on older servers. */
  managedScoringActive?: boolean;
  /** Result counts by state. */
  scores: {
    /** Results with metrics. */
    scored: number;
    /** Scorer errors. */
    error: number;
    /** Skipped results. */
    skipped: number;
    /** Managed results that do not apply to a subject; absent on older servers. */
    notApplicable?: number;
    /** Results not yet recorded. */
    pending: number;
  };
}
/** One row of the project's evaluation-run listing; `getEvaluationRun` reads the pins and score counts. */
export interface EvaluationRunSummary {
  /** Run ID. */
  id: string;
  /** Display name. */
  name: string;
  /** Experiment whose default run this is, or `null` for a standalone scoring run. */
  experimentId: string | null;
  /** Creation time. */
  createdAt: string;
}
/** An experiment: a frozen dataset version, a configuration and pinned scorers. */
export interface Experiment {
  /** Experiment ID. */
  id: string;
  /** Display name. */
  name: string;
  /** Frozen dataset version under test. */
  datasetVersionId: string;
  /** The experiment's own tags on servers that support tags; absent on older responses. */
  tags?: Tag[];
  /** Its dataset's tags, which tag filters match as well; absent on older responses. */
  evalSetTags?: Tag[];
  /** Configuration handed to the target. */
  config: JsonValue;
  /** Digest of `config`. */
  configDigest: string;
  /** The experiment's evaluation run. */
  evaluation: EvaluationRun;
  /** Cases in the frozen version. */
  caseCount: number;
  /** How many times each case runs, 1 to 10; absent on servers without repetitions (1). */
  repetitions?: number;
  /** When the experiment was finished, or `null`. */
  finishedAt: string | null;
  /** Case counts by execution state. */
  execution: {
    /** Cases never started. */
    unstarted: number;
    /** Cases with a started attempt. */
    started: number;
    /** Cases whose attempt has no saved outcome. */
    uncertain: number;
    /** Cases that succeeded. */
    succeeded: number;
    /** Cases that failed. */
    error: number;
    /** Cases that were cancelled. */
    cancelled: number;
  };
}
/** A run over a frozen eval set version and configuration. */
export type Run = Experiment & {
  /** Frozen eval set version under test. */
  evalSetVersionId: string;
  /** Scoring pass created for this run. */
  scoring: Scoring;
};
/** One frozen case in a run. */
export type RunCase = ExperimentCase & {
  /** Source eval set version ID. */
  evalSetVersionId: string;
};
/** A scoring pass over saved subjects with pinned evaluators. */
export type Scoring = EvaluationRun & {
  /** Evaluator versions pinned to this scoring pass. */
  evaluatorVersions: EvaluatorVersion[];
  /** Linked run ID, or null for standalone scoring. */
  runId?: string | null;
};
/** One row in the project's scoring list. */
export type ScoringSummary = EvaluationRunSummary & {
  /** Linked run ID, or null for standalone scoring. */
  runId: string | null;
};
/** A sanitized error type with an optional bounded message. */
export interface TypedError {
  /** Stable error type. */
  type: string;
  /** Optional message; stored only when result content is persisted. */
  message?: string;
  /** For a runner of your own that writes a `type` of its own: the class Hue files it under
   * (`agent`, `infrastructure`, `configuration`, `telemetry` or `unsupported`), which Hue reads
   * only for a name it does not know. The SDK's own types need none. */
  class?: "agent" | "infrastructure" | "configuration" | "telemetry" | "unsupported";
  /** For a service failure (`ServiceRefused`, `ConnectionFailed`, `TimedOut`,
   * `ConfigurationRejected`): the service's own word for what failed, when its answer names one,
   * such as Hue's gateway diagnostic (`authorization_unavailable`) from the answer's
   * `x-hue-diagnostic` header or its JSON body's `diagnostic`. A short lower-case token; absent
   * when the answer names none. */
  cause?: string;
}
/** Input for {@link EvaluationClient.startExecution}. */
export interface StartExecution {
  /** Stable key; replaying it returns the same execution. */
  idempotencyKey: string;
  /** OpenTelemetry trace ID the attempt will emit under. */
  traceExternalId?: string;
  /** Execution being replaced; required for a new attempt. */
  previousExecutionId?: string;
  /** Explicitly allow replacing a still-started (uncertain) attempt. */
  allowUncertainRetry?: boolean;
  /** Which run of the case to start, 1 to the experiment's `repetitions`; omit for 1. Each
   * repetition keeps its own attempts. */
  repetition?: number;
}
/** Input for {@link EvaluationClient.completeExecution}. */
export interface CompleteExecution {
  /** Stable key; replaying it returns the same completion. */
  idempotencyKey: string;
  /** Final state of the attempt. */
  state: TerminalState;
  /** Target output; omit when unavailable. */
  output?: JsonValue;
  /** Verified artifacts the target generated; the manifest freezes them with the case inputs. */
  artifactIds?: string[];
  /** The declared primary generated artifact, one of `artifactIds`. */
  primaryArtifactId?: string;
  /** Sanitized failure for `state: "error"`. */
  error?: TypedError;
  /** Trace revision the stored snapshot must have reached. */
  expectedTraceRevision?: number;
  /** Whether stored trace evidence is required, explicitly omitted, or pending: declared and
   * still to arrive, which Hue attaches once the export is complete. */
  traceEvidence?: "required" | "omit" | "pending";
  /** Why trace evidence was omitted. */
  omissionReason?: string;
  /** With `pending`: how many spans the case ended, which Hue holds the arriving trace to. */
  traceSpanCount?: number;
}
/** Result of {@link EvaluationClient.completeExecution}. */
export interface Completion {
  /** Completed execution ID. */
  executionId: string;
  /** Immutable subject created from the outcome. */
  subjectId: string;
  /** Stored trace snapshot, or `null` when omitted. */
  traceSnapshotId: string | null;
  /** Evaluation item to score. */
  evaluationItemId: string;
}
/** A subject within an evaluation run. */
export interface EvaluationItem {
  /** Item ID. */
  id: string;
  /** Subject being scored. */
  subjectId: string;
  /** Whether the subject has an output. */
  hasOutput: boolean;
  /** Stored trace snapshot, or `null`. */
  traceSnapshotId: string | null;
}
/** An immutable saved outcome: inputs, output, reference and evidence for one case attempt. */
export interface Subject {
  /** Subject ID. */
  id: string;
  /** Execution that produced this subject. */
  executionId: string;
  /** Case inputs. */
  inputs: JsonValue;
  /** Whether an output is stored; JSON `null` counts as present. */
  hasOutput: boolean;
  /** Target output, when available. */
  output?: JsonValue;
  /** Whether a reference output is stored. */
  hasExpected: boolean;
  /** Reference output, when stored. */
  expected?: JsonValue;
  /** Case metadata. */
  metadata: Record<string, JsonValue>;
  /** Digest of the subject content. */
  contentDigest: string;
  /** Whether output evidence can be read. */
  outputEvidence: "available" | "unavailable";
  /** Final state of the execution. */
  executionState: TerminalState;
  /** Stored trace snapshot, or `null`. */
  traceSnapshotId: string | null;
  /** Source case ID. */
  caseId: string;
  /** Source dataset version ID. */
  datasetVersionId: string;
  /** Source case key. */
  caseExternalKey: string;
  /** Source experiment ID. */
  experimentId: string;
  /** Attempt number of the execution. */
  attempt: number;
  /** Whether trace evidence was captured, omitted with a reason, not requested, or is pending
   * (declared and still to arrive; Hue attaches it once the export is complete). */
  traceEvidence: "captured" | "omitted" | "not_requested" | "pending";
  /** Declared OpenTelemetry trace ID, or `null`. */
  traceExternalId: string | null;
  /** Reason trace evidence was omitted, or `null`. */
  omissionReason: string | null;
  /** Present on current servers: the case's pinned world, or null for an ordinary case. */
  environmentVersionId?: string | null;
  /** Present on current servers: the case's frozen World model selection, or null. */
  worldModelReference?: WorldModelReference | null;
  /** Present on current servers: the frozen input and output files of this subject. */
  files?: SubjectFile[];
  /** The target's declared primary generated artifact, or `null`. */
  primaryArtifactId?: string | null;
}
/** An immutable saved subject with product-named source fields. */
export type ScoringSubject = Subject & {
  /** Source eval set version ID. */
  evalSetVersionId: string;
  /** Source run ID. */
  runId: string;
};
/** A reported metric value. */
export interface Metric {
  /** Declared metric name. */
  name: string;
  /** Value matching the declared type. */
  value: boolean | number | string;
  /** Quality verdict; a failed metric stays `state: "scored"`. */
  passed?: boolean;
}
/** Outcome of one scorer for one subject. */
export type Score =
  | {
      /** Metrics were produced. */
      state: "scored";
      /** Every declared metric exactly once. */
      metrics: Metric[];
      /** Human-readable reasoning; required unless `evidence` is given. */
      explanation?: string;
      /** Supporting data; required unless `explanation` is given. */
      evidence?: JsonValue;
    }
  | {
      /** The scorer failed. */
      state: "error";
      /** Sanitized failure. */
      error: TypedError;
    }
  | {
      /** The scorer did not apply. */
      state: "skipped";
      /** Why it was skipped. */
      explanation: string;
    };
/** A score addressed to an evaluation item, as uploaded by {@link EvaluationClient.submitResults}. */
export type Result = Score & {
  /** Evaluation item the score belongs to. */
  evaluationItemId: string;
  /** Scorer version that produced the score. */
  scorerVersionId: string;
  /** Source digest of the local scorer, for `local_code` pins. */
  sourceDigest?: string;
};
/** A score uploaded through the product-named scoring method. */
export type ScoringResultInput = Score & {
  /** Scoring item this result belongs to. */
  evaluationItemId: string;
  /** Evaluator version that produced the score. */
  evaluatorVersionId: string;
  /** Source digest for a local code evaluator. */
  sourceDigest?: string;
};
/** A result as listed by {@link EvaluationClient.listScoringResults}. */
export type ScoringResultSummary = ResultSummary & {
  /** Evaluator version that produced this result. */
  evaluatorVersionId: string;
};
/** A full stored result from {@link EvaluationClient.getScoringResult}. */
export type StoredScoringResult = StoredResult & {
  /** Scoring pass containing this result. */
  scoringId: string;
  /** Evaluator version that produced this result. */
  evaluatorVersionId: string;
};
/** What a local scorer callback receives. */
export interface ScoreContext {
  /** Case inputs. */
  inputs: JsonValue;
  /** Target output; `undefined` means unavailable. */
  output?: JsonValue;
  /** Reference output, when stored. */
  expected?: JsonValue;
  /** Whether `output` is present; JSON `null` counts. */
  hasOutput: boolean;
  /** Whether `expected` is present. */
  hasExpected: boolean;
  /** Case metadata. */
  metadata: Record<string, JsonValue>;
  /** Final state of the target execution. */
  executionState: TerminalState;
  /** Authoritative sealed world and complete journal, when required by the runner. */
  environment?: EnvironmentEvidence;
  /** Pinned input files and the target's generated files, verified and saved on this machine.
   * Present only when the runner handled files for this execution. */
  files?: LocalFile[];
}
/** A verified copy of a case input or generated output on the runner's disk. */
export interface LocalFile {
  /** Hue artifact identity; generated files receive theirs after upload. */
  artifactId: string;
  /** Input role, or `output` for a file the target generated. */
  role: CaseFile["role"] | "output";
  /** File name. */
  filename: string;
  /** Content type. */
  contentType: string;
  /** Verified size in bytes. */
  byteSize: number;
  /** Verified SHA-256, hex encoded. */
  sha256: string;
  /** Absolute path of the verified bytes on this machine. */
  path: string;
  /** Whether this is the execution's primary generated document. */
  primary?: boolean;
}
/** A file the target generated for one case. Bytes are read from `path` or taken from `bytes`. */
export type OutputFile = {
  /** File name Hue stores; sanitized to one path segment. */
  filename: string;
  /** One of the accepted generated content types. */
  contentType: string;
  /** The declared primary document; at most one per execution. */
  primary?: boolean;
} & (
  | {
      /** Path of the generated file on this machine. */
      path: string;
      /** Not used when `path` is given. */
      /** Not set in this form. */
      bytes?: undefined;
    }
  | {
      /** Generated bytes held in memory. */
      bytes: Uint8Array;
      /** Not used when `bytes` is given. */
      /** Not set in this form. */
      path?: undefined;
    }
);
/** A target's saved outcome when it produced files. Create it with `withFiles`. */
export class TargetResult {
  constructor(
    /** JSON output of the target, or `undefined` when it produced only files. */
    readonly output: JsonValue | undefined,
    /** Generated files to save with the execution. */
    readonly files: OutputFile[],
  ) {}
}
/** Return this from a target to save generated files with the execution. */
export function withFiles(output: JsonValue | undefined, files: OutputFile[]): TargetResult {
  return new TargetResult(output, files);
}
/** Sealed environment evidence resolved through one target execution. */
export interface EnvironmentEvidenceSnapshot extends EnvironmentCoverage {
  /** Environment-run identity. */
  runId: string;
  /** Linked target execution identity. */
  executionId: string;
  /** Immutable environment version used by the world. */
  environmentVersionId: string;
  /** Digest of the stored environment definition. */
  definitionDigest: string;
  /** Deterministic world seed. */
  seed: string;
  /** Terminal world status. */
  status: "completed" | "abandoned" | "expired";
  /** Number of recorded journal steps. */
  stepCount: number;
  /** Digest of final state. */
  stateDigest: string;
  /** State before the first action. */
  initialState: JsonValue;
  /** State at sealing. */
  finalState: JsonValue;
}
/** The evidence without its two states, read first when the World is read in parts. */
export interface EnvironmentEvidencePartHeader
  extends Omit<EnvironmentEvidenceSnapshot, "initialState" | "finalState"> {
  /** How many records each state holds. */
  records: {
    /** Records in the state at the World's start. */
    initialState: number;
    /** Records in the state at sealing. */
    finalState: number;
  };
}
/** One page of a state's records, in collection and identity order. */
export interface EnvironmentEvidenceStatePage {
  /** The execution the evidence belongs to. */
  executionId: string;
  /** The evidence's state digest; every part names the same one. */
  stateDigest: string;
  /** Which state the page belongs to. */
  part: "initialState" | "finalState";
  /** Every collection of the state, empty ones included. */
  collections: string[];
  /** The page's records. */
  items: {
    /** The collection the record belongs to. */
    collection: string;
    /** The record's identity within its collection. */
    id: string;
    /** The record itself. */
    value: Record<string, unknown>;
  }[];
  /** The cursor of the next page, or `null` after the last. */
  nextCursor: number | null;
}
/** Sealed environment evidence with its full ordered journal. */
export interface EnvironmentEvidence extends EnvironmentEvidenceSnapshot {
  /** Complete steps ordered by ordinal. */
  steps: import("../world/types.js").Step[];
}
/** A local scorer: its pinned definition and the callback bound to it. */
export interface LocalScorer {
  /** Definition to publish and pin; the runner matches it by digest. */
  definition: Extract<ScorerDefinition, { kind: "local_code" }>;
  /** Trusted local code. There is no callback timeout or side-effect cancellation. */
  score(context: ScoreContext): Score | Promise<Score>;
}

/** An artifact reservation as Hue reports it through the reserve, upload and complete steps. */
export interface ArtifactReservation {
  /** Artifact ID. */
  id: string;
  /** Declared file name. */
  filename: string;
  /** Declared content type. */
  declaredContentType: string;
  /** Declared size in bytes. */
  declaredBytes: number;
  /** Declared SHA-256, hex encoded. */
  declaredSha256: string;
  /** Lifecycle state; only `ready` artifacts are verified and downloadable. */
  state: "reserved" | "verifying" | "ready" | "rejected" | "cancelled" | "abandoned";
  /** Progress of the byte copy into Hue storage. */
  copyState: "none" | "started" | "acknowledged";
  /** Verified size once ready, otherwise `null`. */
  verifiedBytes: number | null;
  /** Verified SHA-256 once ready, otherwise `null`. */
  verifiedSha256: string | null;
  /** Why verification failed, or `null`. */
  failureCode: string | null;
}
/** A short-lived storage capability for staging one artifact's bytes. */
export interface ArtifactUpload {
  /** Storage URL that accepts the bytes; the Hue key is never sent there. */
  uploadUrl: string;
  /** HTTP method the capability accepts. */
  method: "PUT";
  /** Headers to send with the bytes; omitted or null means the file content-type only. */
  headers?: Record<string, string> | null;
  /** Capability expiry as an ISO timestamp. */
  expiresAt: string;
}
/** Short-lived execution-scoped MCP connection for one simulated world. */
export interface SimulationMcpCapability {
  /** HTTPS MCP endpoint. */
  url: string;
  /** Attempt-scoped bearer; never persist or expose it. */
  token: string;
  /** Credential expiry timestamp. */
  expiresAt: string;
}

/** Identity and capabilities of one fixed local agent entry point. */
export interface LocalAgentRegistration {
  /** Stable application-selected agent key. */
  key: string;
  /** Display name. */
  name: string;
  /** Application-selected revision of the agent configuration. */
  revision: string;
  /** Supported execution contracts; defaults to environment:v1 in the worker. */
  capabilities?: string[];
  /** Local scorer source digests available in this process. */
  scorerDigests?: string[];
}
/** Server registration and heartbeat timestamps for a local agent. */
export interface RegisteredLocalAgent extends Required<LocalAgentRegistration> {
  /** Registered agent identity. */
  id: string;
  /** Whether Hue permits this registration to receive runs. */
  enabled: boolean;
  /** Latest registration heartbeat, as an ISO timestamp. */
  lastSeenAt: string;
  /** Registration creation timestamp. */
  createdAt: string;
}
/** Queue claim connecting a local run to a pinned experiment. */
export interface LocalAgentClaim {
  /** Claimed queue-run identity. */
  runId: string;
  /** Pinned experiment to execute. */
  experimentId: string;
}
/** A Scenario as listed by {@link EvaluationClient.listCaseConversions}. Extra server fields are ignored. */
export interface CaseConversionSummary {
  /** Scenario ID. */
  id: string;
  /** Scenario domain label. */
  domain: string;
  /** Whether the Scenario has immutable published pins. */
  status: "draft" | "published";
  /** Optimistic-concurrency revision of the Scenario. */
  revision: number;
  /** Creation timestamp. */
  createdAt: string;
  /** Source trace the Scenario was converted from. */
  traceId: string;
}
/** Immutable pins created when a Scenario is published. */
export interface CaseConversionPublication {
  /** Published dataset case. */
  caseId: string;
  /** Dataset holding the published case. */
  datasetId: string;
  /** Frozen dataset version holding the published case. */
  datasetVersionId: string;
  /** Environment identity of the simulated world; null for an answer-graded case, which has none. */
  environmentId: string | null;
  /** Immutable environment version the case pins; null for an answer-graded case, which runs direct. */
  environmentVersionId: string | null;
  /** `answer`: the case grades the answer alone; absent for a case that publishes a world. */
  grading?: "answer";
  /** Scorer identity of the published outcome checks. */
  scorerId: string;
  /** Immutable scorer version pinned by the Scenario for its outcome checks. */
  scorerVersionId: string;
  /**
   * Every immutable scorer version the Scenario pins, `scorerVersionId` first. Absent on
   * Scenarios published before publications listed their pins.
   */
  scorerVersionIds?: string[];
}
/** A Scenario read by {@link EvaluationClient.getCaseConversion}. Extra server fields are ignored. */
export interface CaseConversion extends Partial<Omit<CaseConversionSummary, "id" | "status">> {
  /** Scenario ID. */
  id: string;
  /** Whether the Scenario has immutable published pins. */
  status: "draft" | "published";
  /** Published pins, or `null` while the Scenario is a draft. */
  publication: CaseConversionPublication | null;
}
