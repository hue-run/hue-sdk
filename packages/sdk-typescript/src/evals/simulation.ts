import type { WorldPreparationProgress } from "../world/readiness.js";
import { randomUUID } from "node:crypto";
import type { HueClient } from "../client.js";
import { HueEnvironmentError, type EnvironmentClient } from "../world/client.js";
import type { EnvironmentTool } from "../world/tools.js";
import type {
  EnvironmentIdentity,
  PublishableEnvironmentDefinition,
  WorldHandoff,
} from "../world/types.js";
import { HueApiError, type EvaluationClient } from "./client.js";
import { CheckpointStore, checkpointPath, checkpointSegment } from "./checkpoint.js";
import { MAX_ENVIRONMENT_STEPS } from "./environment-evidence.js";
import { aggregateBounds, caseValueBounds, digest, json } from "./json.js";
import { normalizeScorerDefinitionForPublication } from "./scorer-publication.js";
import type {
  ActualAgentManifestInputV2,
  AttemptConnectionBundleV2,
  RequestedAttemptProviderV2,
} from "./attempt.js";
import {
  pinRequestedAttemptV2,
  requestedAttemptV2,
  runEnvironmentTarget,
  type EnvironmentTargetContext,
} from "./environment-target.js";
import { runExperiment, type RunnerReport, type TelemetryNotAccepted } from "./runner.js";
import type {
  CaseWrite,
  DatasetCase,
  ExperimentCase,
  Identity,
  JsonValue,
  LocalFile,
  LocalScorer,
  ScorerDefinition,
  SimulationMcpCapability,
  TargetResult,
} from "./types.js";

/** Repository-authored scorer identity and its public definition or local binding. */
export interface RepositorySimulationScorer extends Identity {
  /** Scorer definition to publish, or a local callback bound to its source digest. */
  scorer: ScorerDefinition | LocalScorer;
}
/** One repository-authored scenario case. */
export interface RepositorySimulationCase {
  /** Stable key unique within this scenario dataset. */
  externalKey: string;
  /** JSON inputs passed to the local target callback. */
  inputs: JsonValue;
  /** Optional reference output for scorers. */
  expected?: JsonValue;
  /** Optional caller-owned case metadata. */
  metadata?: Record<string, JsonValue>;
}
/** Immutable app-authored experiment reference, published pins or repository-authored definition. */
export type SimulationDefinition =
  | {
      /** Select an existing app-authored immutable experiment template. */
      kind: "experiment";
      /** Experiment to clone into a fresh attempt. */
      experimentId: string;
    }
  | {
      /** Run already published immutable pins, such as a Scenario's frozen case and outcome checks. */
      kind: "pins";
      /** Frozen dataset version whose cases pin their simulated-world versions. */
      datasetVersionId: string;
      /** Immutable scorer versions to pin; Hue-executed pins need no local callback. */
      scorerVersionIds: string[];
      /** JSON configuration passed to every target callback; defaults to `{}`. */
      config?: JsonValue;
      /** Experiment display name; defaults to the dataset name, then `Simulation`. */
      name?: string;
      /** Some of the version's cases to run alone; every case when omitted. */
      caseIds?: string[];
      /** Run each case this many times, 1 to 10, each in a fresh world; 1 when omitted. */
      repetitions?: number;
    }
  | {
      /** Publish and resolve the repository-authored definition. */
      kind: "repository";
      /** Experiment display name. */
      name: string;
      /** Stable dataset slug used for immutable version resolution. */
      slug: string;
      /** Optional experiment/dataset description. */
      description?: string;
      /** Environment identity and authored world definition. */
      environment: EnvironmentIdentity & {
        /** Definition normalized and published as an immutable version. */
        definition: PublishableEnvironmentDefinition;
      };
      /** Cases published into one frozen dataset version. */
      cases: RepositorySimulationCase[];
      /** Scorers published and pinned by immutable version. */
      scorers: RepositorySimulationScorer[];
      /** JSON configuration passed to every target callback. */
      config?: JsonValue;
    };

/** Progress emitted without target output, credentials or other sensitive content. */
export type SimulationProgress =
  | {
      /** Emitted as soon as the inspectable experiment exists. */
      type: "run_created";
      /** Fresh experiment identity. */
      experimentId: string;
      /** Browser URL for inspecting progress and evidence. */
      runUrl: string;
    }
  | {
      /** World/target lifecycle event. */
      type: "world_created" | "target_started" | "world_sealed";
      /** Fresh experiment identity. */
      experimentId: string;
      /** Target execution identity. */
      executionId: string;
      /** Frozen experiment-case identity. */
      caseId: string;
      /** Which run of the case, when the experiment runs each case more than once. */
      repetition?: number;
      /** Isolated simulated-world identity. */
      environmentRunId: string;
    }
  | {
      /** Hue is still preparing the case's World; the run waits and asks again. */
      type: "world_preparing";
      /** Fresh experiment identity. */
      experimentId: string;
      /** Target execution identity. */
      executionId: string;
      /** Frozen experiment-case identity. */
      caseId: string;
      /** Which run of the case, when the experiment runs each case more than once. */
      repetition?: number;
      /** How long Hue asked the run to wait before asking again, in milliseconds. */
      retryAfterMs?: number;
      /** Hue's bounded preparation progress, when its refusal carried one. */
      preparation?: WorldPreparationProgress;
    }
  | {
      /** Strict provider-profile preflight decision. */
      type: "attempt_prepared";
      /** Fresh experiment identity. */
      experimentId: string;
      /** Target execution identity. */
      executionId: string;
      /** Frozen experiment-case identity. */
      caseId: string;
      /** Which run of the case, when the experiment runs each case more than once. */
      repetition?: number;
      /** Isolated simulated-world identity. */
      environmentRunId: string;
      /** Stable attempt binding identity. */
      bindingId: string;
      /** Whether strict parity was established. */
      status: "ready" | "environment_incomplete";
      /** Stable nonsecret finding codes. */
      findingCodes: string[];
      /** Credential-free execution manifest digest for ready attempts. */
      executionManifestDigest?: AttemptConnectionBundleV2["parity"]["executionManifestDigest"];
    };

/** Context supplied to the existing local agent callback for one case attempt. */
export interface SimulationTargetContext {
  /** Frozen experiment configuration. */
  config: JsonValue;
  /** Candidate-visible identity. References, metadata and source pins stay with grading. */
  item: Pick<ExperimentCase, "id" | "externalKey">;
  /** Target execution identity. */
  executionId: string;
  /** Stable world identity for adapter control operations such as coverage reporting. */
  environmentRunId: string;
  /** Framework-neutral local callables backed by this attempt's isolated world; empty for a
   * gateway world, whose calls go to the provider mirrors in `world`. */
  tools: Record<string, EnvironmentTool>;
  /** The mirror URLs, world token, environment carriers and MCP configuration of a gateway
   * world; absent for a world created while the gateway was off. */
  world?: WorldHandoff;
  /** One MCP endpoint and bearer: the gateway world's first MCP mirror with the world token, or
   * the deprecated execution-scoped `hue_sim_` capability of a legacy world. */
  mcp?: SimulationMcpCapability;
  /** Credential-bearing provider connections for this callback only. Hue never
   * checkpoints, logs or adds this response to parity digests. */
  connectionBundle?: AttemptConnectionBundleV2;
  /** Verified copies of the case's agent-visible input files (`source`, templates,
   * references, originals); evaluator-only files are withheld. Empty when the case has none. */
  files: LocalFile[];
  /** Private directory for this case, removed after it; return generated files with
   * `withFiles`. */
  outputDirectory: string;
  /** Cancellation is cooperative: pass this signal into the real agent/provider call. */
  signal?: AbortSignal;
}

/** Options for {@link runSimulation}. */
export interface RunSimulationOptions {
  /** Evaluation client for the target Hue project. */
  client: EvaluationClient;
  /** Environment client for the same Hue origin and project. */
  environmentClient: EnvironmentClient;
  /** Hue telemetry client used for target and tool spans. */
  hue: HueClient;
  /** Dedicated private directory for resumable checkpoints. */
  checkpointDirectory: string;
  /** App-authored reference or repository-authored definition. */
  definition?: SimulationDefinition;
  /**
   * @deprecated Use `definition`.
   */
  scenario?: SimulationDefinition;
  /** Required privacy decision for saved target/scorer content. */
  persistResultContent: boolean;
  /** Required trace receipt policy for every target attempt. */
  traceEvidence:
    | {
        /** Wait for acknowledged trace/log export. */
        mode: "required";
      }
    | {
        /** Explicitly omit stored trace evidence. */
        mode: "omit";
        /** Bounded explanation for the omission. */
        reason: string;
      };
  /** What a case does when required telemetry is not accepted; see
   * `traceNotAccepted` of {@link runExperiment}. Defaults to `"stop"`. */
  traceNotAccepted?: "stop" | "fail_case" | "pending";
  /** Called as each case is failed for its telemetry; see `onTelemetryNotAccepted` of
   * {@link runExperiment}. */
  onTelemetryNotAccepted?(entry: TelemetryNotAccepted): void | Promise<void>;
  /** Local scorer callbacks bound by their declared source digests. */
  localScorers?: LocalScorer[];
  /** Cases in flight, a positive safe integer; defaults to 20. */
  concurrency?: number;
  /** JSON Schema worker deadline in milliseconds. */
  schemaTimeoutMillis?: number;
  /** Per-world action ceiling, 1–500. */
  maxSteps?: number;
  /** Per-world lease in seconds, 1–86400. */
  ttlSeconds?: number;
  /** The agent revision under test, sent on world create for the world's fingerprint. */
  agentRevision?: string;
  /** Emit a one-time `DeprecationWarning` when the deployment serves a legacy world; on by default. */
  deprecationWarnings?: boolean;
  /** Cooperative caller cancellation signal. */
  signal?: AbortSignal;
  /** Optional display name for the fresh experiment. */
  runName?: string;
  /** Opt into immutable provider-profile preflight. Provider selection and the MCP
   * projection are required together. Omitted actual evidence normalizes to explicit
   * V2 missing evidence; it is never assumed equal to the baseline. */
  actualAgentManifest?:
    | ActualAgentManifestInputV2
    | ((context: {
        /** Frozen experiment configuration. */
        config: JsonValue;
        /** Frozen case selected for this attempt. */
        item: ExperimentCase;
        /** Cooperative caller cancellation signal. */
        signal?: AbortSignal;
      }) => ActualAgentManifestInputV2 | Promise<ActualAgentManifestInputV2>);
  /** Exact provider instances and ordered surfaces asserted for strict preflight. */
  requestedProviders?: RequestedAttemptProviderV2[];
  /** Requested MCP surface projected to the backwards-compatible `context.mcp`. */
  mcpSurface?: {
    /** Provider instance selected from `requestedProviders`. */
    providerInstanceKey: string;
    /** Selected MCP surface. */
    surfaceKey: "google.gmail/mcp" | "slack/mcp";
  };
  /** Invokes the existing local agent exactly once for this attempt; return the output, or
   * `withFiles(output, files)` when it generated files. */
  target(
    inputs: JsonValue,
    context: SimulationTargetContext,
  ): JsonValue | TargetResult | undefined | Promise<JsonValue | TargetResult | undefined>;
  /** Called after outputs upload and before the attempt is marked completed. A failure leaves
   * the uploaded attempt resumable. The callback may be repeated after an interruption. */
  onUploaded?(report: SimulationReport): void | Promise<void>;
  /** Receives bounded nonsecret lifecycle progress. */
  onProgress?(event: SimulationProgress): void | Promise<void>;
}

/** Completed simulation report with its inspectable experiment identity. */
export interface SimulationReport extends RunnerReport {
  /** Fresh experiment created for this invocation. */
  experimentId: string;
  /** Browser URL joining task, trace, world evidence and scoring. */
  runUrl: string;
}

type Attempt = {
  scenarioDigest: string;
  idempotencyKey: string;
  stage: "preparing" | "running" | "completed";
  experimentId?: string;
  report?: SimulationReport;
};

const scorerDefinition = (entry: RepositorySimulationScorer) =>
  "definition" in entry.scorer ? entry.scorer.definition : entry.scorer;

function normalizedEnvironmentDefinition(definition: PublishableEnvironmentDefinition): JsonValue {
  return json(
    {
      ...definition,
      ...(definition.schemaVersion === 2
        ? {
            providerInstances: definition.providerInstances.map((instance) => ({
              ...instance,
              syntheticPrincipalId: instance.syntheticPrincipalId.toLowerCase(),
            })),
          }
        : {}),
      determinism: {
        clock: {
          startNs: definition.determinism?.clock?.startNs ?? "0",
          stepAdvanceNs: definition.determinism?.clock?.stepAdvanceNs ?? "1000000",
        },
      },
      actions: definition.actions.map((action) => ({
        ...action,
        params: (action.params ?? []).map((parameter) => ({
          ...parameter,
          required: parameter.required ?? true,
        })),
        semantics: {
          ...action.semantics,
          config: {
            ...action.semantics.config,
            guards: action.semantics.config.guards ?? [],
            notFoundError: action.semantics.config.notFoundError ?? "not_found",
          },
        },
        observation: action.observation ?? { projection: "identity" },
      })),
      provenance: definition.provenance ?? { kind: "handwritten" },
      metadata: definition.metadata ?? {},
    },
    aggregateBounds(240_000),
  );
}

/**
 * @deprecated Use {@link SimulationDefinition}.
 */
export type SimulationScenario = SimulationDefinition;

function definitionIdentity(definition: SimulationDefinition): JsonValue {
  if (definition.kind === "experiment") return definition;
  // The display name is cosmetic; the pins and configuration define the immutable selection.
  if (definition.kind === "pins")
    return json({
      kind: definition.kind,
      datasetVersionId: definition.datasetVersionId,
      scorerVersionIds: [...definition.scorerVersionIds].sort(),
      config: definition.config ?? {},
      ...(definition.caseIds ? { caseIds: [...definition.caseIds].sort() } : {}),
      ...(definition.repetitions && definition.repetitions > 1
        ? { repetitions: definition.repetitions }
        : {}),
    });
  return json(
    {
      kind: definition.kind,
      name: definition.name,
      slug: definition.slug,
      description: definition.description ?? "",
      environment: {
        ...definition.environment,
        definition: normalizedEnvironmentDefinition(definition.environment.definition),
      },
      cases: definition.cases,
      scorers: definition.scorers.map(({ scorer, ...identity }) => ({
        ...identity,
        definition: normalizeScorerDefinitionForPublication(
          "definition" in scorer ? scorer.definition : scorer,
        ),
      })),
      config: definition.config ?? {},
    },
    aggregateBounds(8 * 1024 * 1024),
  );
}

async function findBySlug<T extends { id: string; slug: string }>(
  page: (after?: string) => Promise<{ items: T[]; nextCursor: string | null }>,
  slug: string,
): Promise<T | undefined> {
  let after: string | undefined;
  for (;;) {
    const result = await page(after);
    const found = result.items.find((item) => item.slug === slug);
    if (found) return found;
    if (!result.nextCursor) return undefined;
    after = result.nextCursor;
  }
}

type HueWriteError = HueApiError | HueEnvironmentError;

function canReconcileWrite(error: unknown): error is HueWriteError {
  if (!(error instanceof HueApiError || error instanceof HueEnvironmentError)) return false;
  return error.status === undefined || error.status === 409 || error.status >= 500;
}

/** Re-read only writes whose acknowledgement can be ambiguous or whose 409 can be a
 * concurrent matching publication. Local encoding and deterministic 4xx failures are
 * caller errors and retain their original type/status.
 */
async function reconcileWrite<T>(
  error: unknown,
  read: () => Promise<T | undefined>,
  unavailableMessage: string,
): Promise<T> {
  if (!canReconcileWrite(error)) throw error;
  let recovered: T | undefined;
  try {
    recovered = await read();
  } catch (readError) {
    throw new Error(unavailableMessage, {
      cause: new AggregateError([error, readError], "Write and reconciliation both failed"),
    });
  }
  if (recovered !== undefined) return recovered;
  // A received conflict is deterministic when no matching concurrent write exists.
  if (error.status === 409) throw error;
  throw new Error(unavailableMessage, { cause: error });
}

async function resolveEnvironment(
  client: EnvironmentClient,
  source: Extract<SimulationDefinition, { kind: "repository" }>["environment"],
): Promise<string> {
  let identity = await findBySlug(
    (after) => client.listEnvironments({ after, limit: 100 }),
    source.slug,
  );
  if (!identity) {
    try {
      identity = await client.createEnvironment({
        name: source.name,
        slug: source.slug,
        ...(source.description === undefined ? {} : { description: source.description }),
      });
    } catch (error) {
      identity = await reconcileWrite(
        error,
        () => findBySlug((after) => client.listEnvironments({ after, limit: 100 }), source.slug),
        "Environment creation acknowledgement is unavailable",
      );
    }
  }
  if (identity.archivedAt) throw new Error("Repository scenario environment is archived");
  const definitionDigest = digest(normalizedEnvironmentDefinition(source.definition));
  const current = await client.getEnvironment(identity.id);
  const existing = current.versions.find((version) => version.contentDigest === definitionDigest);
  if (existing) return existing.id;
  try {
    return (await client.publishVersion(identity.id, source.definition)).id;
  } catch (error) {
    return (
      await reconcileWrite(
        error,
        async () =>
          (await client.getEnvironment(identity.id)).versions.find(
            (version) => version.contentDigest === definitionDigest,
          ),
        "Environment publication acknowledgement is unavailable",
      )
    ).id;
  }
}

async function resolveScorers(
  client: EvaluationClient,
  sources: RepositorySimulationScorer[],
): Promise<{ versionIds: string[]; bindings: LocalScorer[] }> {
  if (!sources.length) throw new TypeError("Repository scenarios require at least one scorer");
  const versionIds: string[] = [];
  const bindings: LocalScorer[] = [];
  for (const source of sources) {
    const supplied = scorerDefinition(source);
    const definition = normalizeScorerDefinitionForPublication(supplied);
    let identity = await findBySlug(
      (after) => client.listScorers({ after, limit: 100, includeArchived: true }),
      source.slug,
    );
    if (!identity) {
      try {
        identity = await client.createScorer({
          name: source.name,
          slug: source.slug,
          ...(source.description === undefined ? {} : { description: source.description }),
        });
      } catch (error) {
        identity = await reconcileWrite(
          error,
          () =>
            findBySlug(
              (after) => client.listScorers({ after, limit: 100, includeArchived: true }),
              source.slug,
            ),
          "Scorer creation acknowledgement is unavailable",
        );
      }
    }
    if (identity.archivedAt) throw new Error("Repository scenario scorer is archived");
    const full = await client.getScorer(identity.id);
    const definitionDigest = digest(definition);
    let version = full.versions?.find((item) => item.contentDigest === definitionDigest);
    if (!version) {
      try {
        version = await client.publishScorerVersion(identity.id, definition);
      } catch (error) {
        version = await reconcileWrite(
          error,
          async () =>
            (await client.getScorer(identity.id)).versions?.find(
              (item) => item.contentDigest === definitionDigest,
            ),
          "Scorer publication acknowledgement is unavailable",
        );
      }
    }
    versionIds.push(version.id);
    if ("definition" in source.scorer) bindings.push(source.scorer);
  }
  return { versionIds, bindings };
}

const normalizedCase = (
  value: RepositorySimulationCase,
  environmentVersionId: string,
): Omit<CaseWrite, "expectedRevision"> => ({
  externalKey: value.externalKey,
  inputs: json(value.inputs, caseValueBounds),
  ...(Object.hasOwn(value, "expected") ? { expected: json(value.expected, caseValueBounds) } : {}),
  metadata: json(value.metadata ?? {}, caseValueBounds) as Record<string, JsonValue>,
  environmentVersionId,
});

type CaseDigestInput = Omit<CaseWrite, "expectedRevision"> &
  Partial<Pick<DatasetCase, "sourceTraceId" | "sourceTraceRevision" | "artifactManifestId">>;

const caseDigestValue = (value: CaseDigestInput) => ({
  externalKey: value.externalKey,
  inputs: value.inputs,
  expected: Object.hasOwn(value, "expected") ? value.expected! : null,
  hasExpected: Object.hasOwn(value, "expected"),
  metadata: value.metadata ?? {},
  sourceTraceId: value.sourceTraceId ?? null,
  sourceTraceRevision: value.sourceTraceRevision ?? null,
  ...(value.artifactManifestId ? { artifactManifestId: value.artifactManifestId } : {}),
  ...(value.environmentVersionId ? { environmentVersionId: value.environmentVersionId } : {}),
});

async function resolveDataset(
  client: EvaluationClient,
  scenario: Extract<SimulationDefinition, { kind: "repository" }>,
  environmentVersionId: string,
): Promise<string> {
  if (!scenario.cases.length) throw new TypeError("Repository scenarios require at least one case");
  const cases = scenario.cases.map((item) => normalizedCase(item, environmentVersionId));
  const keys = new Set(cases.map((item) => item.externalKey));
  if (keys.size !== cases.length)
    throw new TypeError("Repository scenario case keys must be unique");
  const ordered = [...cases].sort((a, b) =>
    Buffer.compare(Buffer.from(a.externalKey), Buffer.from(b.externalKey)),
  );
  const wantedDigest = digest(ordered.map(caseDigestValue));
  let identity = await findBySlug(
    (after) => client.listDatasets({ after, limit: 100, includeArchived: true }),
    scenario.slug,
  );
  if (!identity) {
    try {
      identity = await client.createDataset({
        name: scenario.name,
        slug: scenario.slug,
        ...(scenario.description === undefined ? {} : { description: scenario.description }),
      });
    } catch (error) {
      identity = await reconcileWrite(
        error,
        () =>
          findBySlug(
            (after) => client.listDatasets({ after, limit: 100, includeArchived: true }),
            scenario.slug,
          ),
        "Dataset creation acknowledgement is unavailable",
      );
    }
  }
  if (identity.archivedAt) throw new Error("Repository scenario dataset is archived");
  let dataset = await client.getDataset(identity.id);
  const frozen = dataset.versions.find((version) => version.contentDigest === wantedDigest);
  if (frozen) return frozen.id;
  let draft = dataset.versions.find((version) => !version.frozenAt);
  if (!draft) {
    try {
      draft = await client.createDatasetVersion(identity.id);
    } catch (error) {
      draft = await reconcileWrite(
        error,
        async () => {
          dataset = await client.getDataset(identity.id);
          return dataset.versions.find((version) => !version.frozenAt);
        },
        "Dataset draft creation acknowledgement is unavailable",
      );
    }
  }
  const current = await allCases(client, draft.id);
  const desired = new Map(cases.map((item) => [item.externalKey, item]));
  for (const item of current) {
    const expected = desired.get(item.externalKey);
    if (!expected || digest(caseDigestValue(item)) !== digest(caseDigestValue(expected)))
      throw new Error("Repository scenario conflicts with an existing mutable dataset draft");
    desired.delete(item.externalKey);
  }
  for (const item of cases) {
    if (!desired.has(item.externalKey)) continue;
    const draftId = draft.id;
    const expectedRevision = draft.revision;
    try {
      const added = await client.addCase(draftId, {
        ...item,
        expectedRevision,
      });
      draft = added.version;
    } catch (error) {
      await reconcileWrite(
        error,
        async () => {
          const recovered = (await allCases(client, draftId)).find(
            (value) => value.externalKey === item.externalKey,
          );
          return recovered && digest(caseDigestValue(recovered)) === digest(caseDigestValue(item))
            ? recovered
            : undefined;
        },
        "Dataset case write acknowledgement is unavailable",
      );
      draft = await client.getDatasetVersion(draftId);
    }
  }
  try {
    return (await client.freezeDatasetVersion(draft.id, draft.revision)).id;
  } catch (error) {
    return (
      await reconcileWrite(
        error,
        async () => {
          const recovered = await client.getDatasetVersion(draft.id);
          return recovered.contentDigest === wantedDigest ? recovered : undefined;
        },
        "Dataset freeze acknowledgement is unavailable",
      )
    ).id;
  }
}

/** Display name of the dataset owning a version, or undefined when it cannot be read. */
async function datasetName(client: EvaluationClient, versionId: string) {
  try {
    const version = await client.getDatasetVersion(versionId);
    return (await client.getDataset(version.datasetId)).name;
  } catch {
    return undefined;
  }
}

async function allCases(client: EvaluationClient, versionId: string) {
  const items = [];
  let after: string | undefined;
  for (;;) {
    const page = await client.listCases(versionId, { after, limit: 100 });
    items.push(...page.items);
    if (!page.nextCursor) return items;
    after = page.nextCursor;
  }
}

/** The run's config with the agent revision under test, which Hue shows as the run's agent
 * version. A config that names its own revision, or is not an object, is sent unchanged. */
function runConfig(config: JsonValue | undefined, agentRevision: string | undefined): JsonValue {
  const value = config ?? {};
  if (
    agentRevision === undefined ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    "agentRevision" in value
  )
    return value;
  return { ...value, agentRevision };
}

async function resolveExperiment(
  options: RunSimulationOptions,
  definition: SimulationDefinition,
  idempotencyKey: string,
): Promise<{ experimentId: string; bindings: LocalScorer[] }> {
  if (definition.kind === "experiment") {
    const source = await options.client.getExperiment(definition.experimentId);
    const created = await options.client.createExperiment({
      idempotencyKey,
      name: options.runName ?? source.name,
      datasetVersionId: source.datasetVersionId,
      scorerVersionIds: source.evaluation.scorerVersions.map((item) => item.id),
      config: source.config,
      ...(source.repetitions && source.repetitions > 1 ? { repetitions: source.repetitions } : {}),
    });
    return { experimentId: created.id, bindings: options.localScorers ?? [] };
  }
  if (definition.kind === "pins") {
    const { datasetVersionId, scorerVersionIds } = definition;
    if (!scorerVersionIds.length) throw new TypeError("Pinned scenarios require a scorer version");
    const created = await options.client.createExperiment({
      idempotencyKey,
      name:
        options.runName ??
        definition.name ??
        (await datasetName(options.client, datasetVersionId)) ??
        "Simulation",
      datasetVersionId,
      scorerVersionIds: [...scorerVersionIds],
      config: runConfig(definition.config, options.agentRevision),
      ...(definition.caseIds ? { caseIds: [...definition.caseIds] } : {}),
      ...(definition.repetitions && definition.repetitions > 1
        ? { repetitions: definition.repetitions }
        : {}),
    });
    return { experimentId: created.id, bindings: options.localScorers ?? [] };
  }
  const environmentVersionId = await resolveEnvironment(
    options.environmentClient,
    definition.environment,
  );
  const datasetVersionId = await resolveDataset(options.client, definition, environmentVersionId);
  const scorers = await resolveScorers(options.client, definition.scorers);
  const created = await options.client.createExperiment({
    idempotencyKey,
    name: options.runName ?? definition.name,
    datasetVersionId,
    scorerVersionIds: scorers.versionIds,
    config: runConfig(definition.config, options.agentRevision),
  });
  return {
    experimentId: created.id,
    bindings: [...scorers.bindings, ...(options.localScorers ?? [])],
  };
}

let scenarioDeprecationWarned = false;

/** The candidate-visible context of a world case, cloned from the environment target's: the
 * frozen case's identity alone, never its expected outcome, metadata or source pins. */
export function simulationTargetContext(
  context: EnvironmentTargetContext,
): SimulationTargetContext {
  return {
    config: structuredClone(context.config),
    item: { id: context.item.id, externalKey: context.item.externalKey },
    executionId: context.executionId,
    environmentRunId: context.environmentRunId,
    tools: context.tools,
    ...(context.world ? { world: structuredClone(context.world) } : {}),
    ...(context.mcp
      ? {
          mcp: { url: context.mcp.url, token: context.mcp.token, expiresAt: context.mcp.expiresAt },
        }
      : {}),
    ...(context.connectionBundle
      ? { connectionBundle: structuredClone(context.connectionBundle) }
      : {}),
    files: structuredClone(context.files),
    outputDirectory: context.outputDirectory,
    signal: context.signal,
  };
}

/** Run an existing agent callback against one fresh hosted world per case. The helper
 * owns immutable resolution, execution linkage, finalization, scoring and resumable uploads.
 */
export async function runSimulation(options: RunSimulationOptions): Promise<SimulationReport> {
  const definition = options.definition ?? options.scenario;
  if (!definition) throw new TypeError("runSimulation requires a definition");
  if (options.definition && options.scenario && options.definition !== options.scenario)
    throw new TypeError("Pass either definition or scenario, not both");
  if (definition.kind === "pins" && !definition.scorerVersionIds.length)
    throw new TypeError("Pinned scenarios require a scorer version");
  if (!options.definition && !scenarioDeprecationWarned) {
    scenarioDeprecationWarned = true;
    process.emitWarning(
      "runSimulation option scenario is deprecated; use definition",
      "DeprecationWarning",
    );
  }
  const requestedConfiguration = requestedAttemptV2(options);
  if (
    options.maxSteps !== undefined &&
    (!Number.isInteger(options.maxSteps) ||
      options.maxSteps < 1 ||
      options.maxSteps > MAX_ENVIRONMENT_STEPS)
  )
    throw new RangeError(`maxSteps must be 1–${MAX_ENVIRONMENT_STEPS}`);
  if (
    options.ttlSeconds !== undefined &&
    (!Number.isInteger(options.ttlSeconds) || options.ttlSeconds < 1 || options.ttlSeconds > 86_400)
  )
    throw new RangeError("ttlSeconds must be 1–86400");
  if (options.environmentClient.baseUrl !== options.client.baseUrl)
    throw new Error("Environments and evaluations must use the same Hue origin");
  const project = await options.client.checkConnection();
  const store = await CheckpointStore.acquire(options.checkpointDirectory, {
    kind: "simulation",
    projectId: project.id,
    baseUrl: options.client.baseUrl,
  });
  try {
    // The agent revision is part of the attempt: a resume after it changed would otherwise
    // finish the remaining cases under a different revision than the completed ones. A
    // checkpoint written before revisions were tracked carries the definition digest alone and
    // still matches its definition.
    const scenarioDigest = digest({
      definition: definitionIdentity(definition),
      agentRevision: options.agentRevision ?? null,
    });
    let attempt = await store.read<Attempt>("active-attempt");
    const previousDigest = digest(definitionIdentity(definition));
    if (
      attempt &&
      attempt.stage !== "completed" &&
      attempt.scenarioDigest !== scenarioDigest &&
      attempt.scenarioDigest !== previousDigest
    )
      throw new Error(
        "Recover the unfinished simulation before running a changed scenario or agent revision: run the unchanged one again to finish it, or use another checkpoint directory",
      );
    if (!attempt || attempt.stage === "completed") {
      attempt = {
        scenarioDigest,
        idempotencyKey: randomUUID(),
        stage: "preparing",
      };
      await store.write("active-attempt", attempt);
    }
    let bindings = options.localScorers ?? [];
    if (!attempt.experimentId) {
      const resolved = await resolveExperiment(options, definition, attempt.idempotencyKey).catch(
        async (error: unknown) => {
          // A deployment without repetitions refuses the field (HTTP 400) and creates nothing:
          // the attempt is dropped, so the definition without repetitions can run next.
          if (
            definition.kind === "pins" &&
            (definition.repetitions ?? 1) > 1 &&
            error instanceof HueApiError &&
            error.status === 400
          )
            await store.write("active-attempt", { ...attempt!, stage: "completed" });
          throw error;
        },
      );
      attempt.experimentId = checkpointSegment(resolved.experimentId, "experiment id");
      bindings = resolved.bindings;
      attempt.stage = "running";
      await store.write("active-attempt", attempt);
    } else if (definition.kind === "repository") {
      bindings = [
        ...definition.scorers
          .filter((item) => "definition" in item.scorer)
          .map((item) => item.scorer as LocalScorer),
        ...(options.localScorers ?? []),
      ];
    }
    const experimentId = checkpointSegment(attempt.experimentId, "experiment id");
    const runUrl = new URL(`/runs/${experimentId}`, options.client.baseUrl).toString();
    await options.onProgress?.({ type: "run_created", experimentId, runUrl });
    const requested = requestedConfiguration
      ? pinRequestedAttemptV2(
          requestedConfiguration,
          (await options.client.getExperiment(experimentId)).config,
        )
      : undefined;
    const report = await runExperiment({
      signal: options.signal,
      client: options.client,
      hue: options.hue,
      experimentId,
      checkpointDirectory: checkpointPath(store.directory, [
        `experiment-${experimentId}`,
        "experiment id",
      ]),
      persistResultContent: options.persistResultContent,
      traceEvidence: options.traceEvidence,
      ...(options.traceNotAccepted ? { traceNotAccepted: options.traceNotAccepted } : {}),
      ...(options.onTelemetryNotAccepted
        ? {
            onTelemetryNotAccepted: (entry: TelemetryNotAccepted) =>
              options.onTelemetryNotAccepted!(entry),
          }
        : {}),
      environmentEvidence: "required",
      scorers: bindings,
      concurrency: options.concurrency,
      schemaTimeoutMillis: options.schemaTimeoutMillis,
      target: (inputs, context) =>
        runEnvironmentTarget({
          client: options.client,
          environmentClient: options.environmentClient,
          hue: options.hue,
          inputs,
          context,
          requested,
          maxSteps: options.maxSteps,
          ttlSeconds: options.ttlSeconds,
          agentRevision: options.agentRevision,
          deprecationWarnings: options.deprecationWarnings,
          signal: options.signal,
          onProgress: (event) =>
            options.onProgress?.({
              ...event,
              experimentId,
              executionId: context.executionId,
              caseId: context.item.id,
              ...(context.repetitions > 1 ? { repetition: context.repetition } : {}),
            }),
          target: (targetInputs, targetContext) =>
            options.target(structuredClone(targetInputs), simulationTargetContext(targetContext)),
        }),
    });
    const complete: SimulationReport = { ...report, experimentId, runUrl };
    await options.onUploaded?.(complete);
    attempt.stage = "completed";
    attempt.report = complete;
    await store.write("active-attempt", attempt);
    return complete;
  } finally {
    await store.release();
  }
}
