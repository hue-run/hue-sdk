import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { createHue, type HueClient } from "../client.js";
import { createEnvironmentClient } from "../world/client.js";
import type { EnvironmentTool } from "../world/tools.js";
import {
  agentEnvironment,
  isHueControlPlaneCredential,
  stripHueControlPlaneCredentials,
  withoutWorldVariables,
  writeMcpConfig,
} from "../world/world.js";
import { EvaluationClient, HueApiError } from "../evals/client.js";
import type {
  DatasetCase,
  EvalSetRunEvaluator,
  EvalSetVersionRun,
  ExperimentCase,
  LocalAgentClaim,
  LocalAgentRegistration,
  LocalFile,
  OutputFile,
  RegisteredLocalAgent,
  Scorer,
  ScorerVersion,
} from "../evals/types.js";
import { pinsWorld, TargetResult } from "../evals/types.js";
import { CheckpointIdentityError, CheckpointStore, checkpointPath } from "../evals/checkpoint.js";
import { onForcedExit, runForcedExitCleanups } from "../evals/exit-cleanup.js";
import { safeFilename } from "../evals/files.js";
import { digest } from "../evals/json.js";
import { runLocalAgent, type LocalAgentDirectContext } from "../evals/local-worker.js";
import {
  describeTelemetryIssues,
  runExperiment,
  TargetCancelledError,
  TargetErrorWithOutput,
  TELEMETRY_NOT_ACCEPTED,
  telemetryIssueCounts,
  type RunnerReport,
  type TelemetryNotAccepted,
} from "../evals/runner.js";
import { HueExportError } from "../transport.js";
import {
  matchByName,
  parseScenarioSelector,
  resolveEvalSetPins,
  resolveScenarioPins,
  type ScenarioPins,
} from "../evals/scenarios.js";
import { collectDirectOutputs, stageDirectCase, type DirectCaseLayout } from "./eval-direct.js";
import { caseTraceparent, runEnvironmentTarget } from "../evals/environment-target.js";
import {
  runSimulation,
  simulationTargetContext,
  type SimulationProgress,
  type SimulationReport,
  type SimulationTargetContext,
} from "../evals/simulation.js";
import {
  collectExperimentVerdicts,
  compareVerdicts,
  metricPassed,
  type CaseVerdict,
  type ExperimentVerdicts,
  type VerdictComparison,
} from "../evals/verdicts.js";
import type { JsonValue } from "../types.js";
import { DEFAULT_ENV_FILE, envFileArgument, envFileOptions } from "./env-file.js";
import { runCiEvalCommand, type ExecuteCiRun } from "./eval-ci.js";
import { closedMessage, RunCloser, type ClosedRun } from "./eval-interrupt.js";
import { caseRates, rate, type TrialCaseState } from "./eval-reports.js";
import {
  driveTurns,
  scriptedConversation,
  TURN_VARIABLES,
  TURNS_MODES,
  type TurnsMode,
} from "./eval-turns.js";

/** Adapter contract: the module's `default` or `runMyAgent` export. */
export type EvalAdapter = (
  inputs: JsonValue,
  context: SimulationTargetContext,
) => JsonValue | TargetResult | undefined | Promise<JsonValue | TargetResult | undefined>;

/**
 * Context of a direct (file) case: pinned input files in, generated documents out. The same
 * adapter module serves both modes; `mode` tells it which context it received.
 */
export interface DirectTargetContext {
  mode: "direct";
  config: JsonValue;
  item: Pick<ExperimentCase, "id" | "externalKey">;
  executionId: string;
  /** Identity of the execution's root span, exported to a command as `TRACEPARENT`. */
  trace?: { traceId: string; spanId: string };
  /** Verified copies of the agent-visible pinned files (`source`, templates, originals). */
  files: LocalFile[];
  /** Private scratch directory for this case; generated files may be written here. */
  outputDirectory: string;
  signal?: AbortSignal;
}
export type DirectEvalAdapter = (
  inputs: JsonValue,
  context: DirectTargetContext,
) => JsonValue | TargetResult | undefined | Promise<JsonValue | TargetResult | undefined>;
/** What an adapter file exports: one function that receives whichever context the case kind needs. */
type LoadedAdapter = (
  inputs: JsonValue,
  context: SimulationTargetContext | DirectTargetContext,
) => JsonValue | TargetResult | undefined | Promise<JsonValue | TargetResult | undefined>;

const USAGE = `Usage: hue eval [adapter-file] [options]

Run a local agent against a published case or eval set, then print Hue's verdicts.

Selection (exactly one, not used with --worker):
  --case <name|id|url>            Published case to run; with --set, one case of the set
  --scenario <name|id|url>        Legacy alias for --case
  --set <name|id|url>             Saved eval set, run with every evaluator its cases need
                                  unless --scorer or --scorer-version chooses them
  --set-version <n>               Saved version number of the eval set (default: latest saved)
  --dataset-version <id>          Frozen dataset version, run like --set
  --only <key|title|id>           With --set or --dataset-version: run this case alone
                                  (repeatable); its evaluators default to the ones it needs
  --scorer <slug|name|id>         Evaluator to pin at its latest published version (repeatable)
  --scorer-version <id>           Scorer version to pin (repeatable)
  --allow-missing-evaluators      Run a set with chosen evaluators that leave out ones its
                                  cases need (refused by default); those go ungraded
  --mode <auto|direct|simulation> Case kind; auto picks direct for sets whose cases pin no
                                  world and runs a set mixing both kinds as one run, each
                                  case through its own kind's path

Agent (exactly one):
  <adapter-file>                  Module exporting default or runMyAgent(inputs, context)
  --command "<shell command>"     Simulation: spawned per case with the world's environment
                                  (HUE_WORLD_ID, HUE_WORLD_TOKEN, HUE_WORLD_EXPIRES_AT,
                                  HUE_WORLD_NOW, one HUE_SIM_<SURFACE>_URL per
                                  provider mirror, HUE_MCP_CONFIG, plus HUE_MCP_URL, HUE_MCP_TOKEN
                                  and HUE_MCP_EXPIRES_AT for the first MCP mirror), HUE_EXECUTION_ID,
                                  HUE_ENVIRONMENT_RUN_ID, HUE_CASE_ID and HUE_CASE_KEY set;
                                  {"inputs","config"} on stdin. HUE_API_KEY and other Hue
                                  control-plane credentials are removed from the child.
                                  HUE_CASE_DIR, HUE_CASE_INPUTS and HUE_CASE_OUTPUT_DIR name the
                                  case directory as for direct cases: the case's agent-visible
                                  files and output/, uploaded after the case. HUE_WORLD_NOW is
                                  the World's current time (RFC 3339): an agent that reads the
                                  date should use it, so a wrapper script must pass it on
  --allow-hue-credentials         Keep HUE_API_KEY and other Hue control-plane credentials in
                                  the --command child (off by default)
  --turns <hue|runner>            Conversation cases: hue (default) runs the command once per
                                  user message after the last assistant reply, in order, with
                                  {"inputs":{...,"task","conversation":{"turns":[{"input",
                                  "reply"}]}}} on stdin, HUE_SESSION_ID, HUE_TURN_INDEX and
                                  HUE_TURN_COUNT set, and {"replies":[...]} as the answer;
                                  runner runs it once with the case's inputs unchanged. A case
                                  with fewer than two such messages always runs once
                                  Direct: spawned in a private case directory with HUE_CASE_DIR,
                                  HUE_CASE_INPUTS, HUE_CASE_OUTPUT_DIR, HUE_CASE_ID, HUE_CASE_KEY
                                  and HUE_EXECUTION_ID set; files/<role>/ hold the pinned inputs
                                  and every file written to output/ is uploaded to Hue
                                  Stdout is the case's answer and is stored: print no secrets or
                                  debug logs there (credentials hue eval knows are redacted)

Modes:
  --worker                        Register the agent and poll for runs launched from Hue
                                  Commands support cases with or without a world; adapter files
                                  opt into direct cases with --capability direct:v1
  --max-runs <n>                  Stop the worker after n completed runs
  --agent-key <key>               Agent key (default: slug of the adapter filename or of the
                                  command's script)
  --agent-name <name>             Agent display name (default: the key)
  --revision <id>                 Agent revision (default: AGENT_REVISION, git HEAD or "dev")
  --capability <value>            Extra capability to register (repeatable), for example
                                  environment-files:v1 and input:pdf for world cases with files

Connection:
  --env-file <path>               Load a dotenv file (HUE_API_KEY, HUE_BASE_URL) first;
                                  ./.env.hue loads by default when HUE_API_KEY is not
                                  set. Variables already set in the environment win
  --env-path <path>               Same as --env-file
  --origin <url>                  Hue origin (default: HUE_BASE_URL or https://app.hue.run)

Output and limits:
  --name <run name>               Run name (default: <agent key> @ <revision>, hashes shortened)
  --baseline <run id|url>         Compare verdicts with a previous run
  --json                          Print one JSON document on stdout, each case with its stored
                                  answer as "reply"; progress goes to stderr
  --content                       Capture telemetry content (the default)
  --no-content                    Omit telemetry inputs, outputs and messages
  --no-output                     One-shot: do not store case outputs, error messages and
                                  explanations (stored by default; --worker always stores); with
                                  --content the case span still carries the output
  --save-version                  Freeze an unsaved eval-set version before running
  --check                         One-shot: check the key, selection and agent, print what the
                                  run would do and exit without creating a run or a world
  --checkpoint-dir <path>         Private checkpoint directory (default: .hue/eval/<agent-key>)
  --on-interrupt <cancel|resume>  One-shot: on Ctrl+C or SIGTERM, cancel the run's unfinished
                                  cases and finish it (the default), or leave it open for the
                                  same command to resume in this directory
  --concurrency <n>               Cases in flight, positive integer (default: 20); each
                                  repetition of a case counts as one
  --repeat <n>                    One-shot: run each case n times in one run, 1 to 10
                                  (default: 1), each time with a fresh world for world cases
  --min-pass-rate <r>             With --repeat: share of a case's repetitions that must pass,
                                  0 to 1 (default: 1, every repetition)
  --trace-not-accepted <policy>   A case whose telemetry Hue did not accept in time, or whose
                                  trace is past Hue's snapshot limits: fail_case (default)
                                  completes it as failed with the evidence omitted; pending
                                  completes it in its true state with the trace still to arrive,
                                  which Hue attaches once its export is complete (or omits, for
                                  a trace past the limits)
  --timeout <seconds>             Per-call --command timeout, each conversation turn's
                                  included (default: 600)
  --wait <seconds>                Verdict wait after the run finishes (default: 300)
  --no-judges                     Skip pinned hosted model judges (requested by default
                                  after outputs upload; uses the project's judge budget)
  --judges                        Request pinned judges (compatibility flag)
  -h, --help                      Show this help

HUE_API_KEY must be a "Read and write" project key; it is never printed.
Code evaluators pinned to a direct run are graded by Hue's executor after the upload; the wait
covers them. Exit codes: 0 every case passed, 1 a case failed, errored, is inconclusive or is
incomplete, 2 usage error, 130 interrupted. With --repeat, a case passes when every repetition
has a verdict and at least --min-pass-rate of them passed.
`;

/** Thrown for invalid arguments or configuration; exits with status 2. */
/** The `--trace-not-accepted` policy: the failed-case default, or pending evidence. */
function traceNotAcceptedPolicy(value: string | undefined): "fail_case" | "pending" {
  if (value === undefined || value === "fail_case") return "fail_case";
  if (value === "pending") return "pending";
  throw new UsageError("--trace-not-accepted must be fail_case or pending");
}
/** `--on-interrupt`: an interrupted one-shot run has its unfinished cases cancelled and is
 * finished, so it ends with the outcomes it has, by default; `resume` is the explicit opt-in that
 * keeps it open for the same command to resume in the same directory. */
function interruptPolicy(value: string | undefined): "resume" | "cancel" {
  if (value === "resume" || value === "cancel") return value;
  if (value !== undefined) throw new UsageError("--on-interrupt must be resume or cancel");
  return "cancel";
}
/** What an interrupt that leaves a one-shot run open prints: under `resume`, or when a close was
 * refused or not answered in time. The command itself is never echoed: it can hold secrets. */
const OPEN_RUN_MESSAGE =
  "Interrupted. The run stays open; run the same command again in this directory to resume it.\n";
/** The `--turns` mode: who drives a conversation case's scripted messages. */
function turnsMode(value: string | undefined): TurnsMode {
  if (value === undefined) return "hue";
  if ((TURNS_MODES as readonly string[]).includes(value)) return value as TurnsMode;
  throw new UsageError("--turns must be hue or runner");
}
class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export interface Output {
  /** Human progress lines: stdout normally, stderr with --json. */
  log(line: string): void;
  /** Diagnostics; always stderr. */
  error(line: string): void;
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        case: { type: "string" },
        scenario: { type: "string" },
        set: { type: "string" },
        "set-version": { type: "string" },
        "dataset-version": { type: "string" },
        scorer: { type: "string", multiple: true },
        "scorer-version": { type: "string", multiple: true },
        only: { type: "string", multiple: true },
        "allow-missing-evaluators": { type: "boolean", default: false },
        mode: { type: "string" },
        command: { type: "string" },
        "allow-hue-credentials": { type: "boolean", default: false },
        turns: { type: "string" },
        worker: { type: "boolean", default: false },
        "max-runs": { type: "string" },
        "agent-key": { type: "string" },
        "agent-name": { type: "string" },
        capability: { type: "string", multiple: true },
        revision: { type: "string" },
        ...envFileOptions,
        origin: { type: "string" },
        name: { type: "string" },
        baseline: { type: "string" },
        json: { type: "boolean", default: false },
        content: { type: "boolean" },
        "no-content": { type: "boolean", default: false },
        "no-output": { type: "boolean", default: false },
        judges: { type: "boolean" },
        "no-judges": { type: "boolean", default: false },
        "trace-not-accepted": { type: "string" },
        "save-version": { type: "boolean", default: false },
        check: { type: "boolean", default: false },
        "checkpoint-dir": { type: "string" },
        "on-interrupt": { type: "string" },
        concurrency: { type: "string" },
        repeat: { type: "string" },
        "min-pass-rate": { type: "string" },
        timeout: { type: "string" },
        wait: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : "Invalid arguments");
  }
}

function integer(
  name: string,
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw new UsageError(`--${name} must be an integer between ${min} and ${max}`);
  return parsed;
}

/** `--repeat` and `--min-pass-rate`: how many times each case runs, and the share of its
 * repetitions a case must pass. */
function repeatOptions(values: { repeat?: string; "min-pass-rate"?: string }) {
  const repeat = integer("repeat", values.repeat, 1, 1, 10);
  const text = values["min-pass-rate"];
  if (text === undefined) return { repeat, minPassRate: 1 };
  if (repeat === 1) throw new UsageError("--min-pass-rate applies to --repeat 2 or more");
  const minPassRate = text.trim() ? Number(text) : Number.NaN;
  if (!(minPassRate >= 0 && minPassRate <= 1))
    throw new UsageError("--min-pass-rate must be a number from 0 to 1");
  return { repeat, minPassRate };
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

const INTERPRETERS = new Set([
  "node",
  "nodejs",
  "bun",
  "bunx",
  "deno",
  "npx",
  "pnpx",
  "yarn",
  "pnpm",
  "npm",
  "tsx",
  "ts-node",
  "python",
  "python3",
  "uv",
  "uvx",
  "sh",
  "bash",
  "zsh",
  "env",
]);

/** Where the shell construct opening at `i` ends (one past its close), or the command's end when
 * it is left open: '…', $'…' and "…" quotes, backtick, $(…) and ${…} expansions, nested as the
 * shell nests them, and backslash escapes. */
function constructEnd(command: string, i: number, depth = 0): number {
  const n = command.length;
  // Nesting this deep is not a command anyone types: treat the rest as one open construct.
  if (depth > 64) return n;
  const until = (from: number, close: string, nested: boolean): number => {
    let open = 1;
    for (let j = from; j < n; j++) {
      const c = command[j]!;
      if (c === "\\") j++;
      else if (c === close && --open === 0) return j + 1;
      else if (nested && c === command[i + 1] && close !== c) open++;
      else if (nested && (c === "'" || c === '"' || c === "`" || c === "$"))
        j = constructEnd(command, j, depth + 1) - 1;
    }
    return n;
  };
  const c = command[i];
  if (c === "\\") return Math.min(i + 2, n);
  if (c === "'") {
    const close = command.indexOf("'", i + 1);
    return close < 0 ? n : close + 1;
  }
  if (c === "`") return until(i + 1, "`", false);
  if (c === '"') {
    for (let j = i + 1; j < n; j++) {
      const d = command[j]!;
      if (d === "\\") j++;
      else if (d === '"') return j + 1;
      else if (d === "`" || (d === "$" && "({".includes(command[j + 1] ?? "")))
        j = constructEnd(command, j, depth + 1) - 1;
    }
    return n;
  }
  if (c === "$" && command[i + 1] === "'") return until(i + 2, "'", false);
  if (c === "$" && command[i + 1] === "(") return until(i + 2, ")", true);
  if (c === "$" && command[i + 1] === "{") return until(i + 2, "}", true);
  return i + 1;
}

/** The command with each environment assignment blanked out: a shell word, read with its quotes
 * and expansions, its line continuations joined and split at whitespace or an operator
 * (`; & | ( ) < >`), whose unquoted text holds `NAME=` or `NAME+=` where a command could start, or
 * any argument with `=` that `env` takes. That covers a prefix assignment and one in a `sh -c`
 * string. Its value is often a secret, and no
 * part of it may reach the agent key, the run name or the checkpoint path. A command without one is
 * returned as it is, so its key never changes. */
function withoutAssignments(command: string): string {
  // The shell deletes a line continuation, joining its lines: a value may run across one.
  const text = command.replace(/\\\r?\n/g, "");
  const separator = /[\s;&|()<>]/;
  const kept: string[] = [];
  let from = 0;
  let envArguments = false;
  for (let i = 0; i < text.length; ) {
    if (separator.test(text[i]!)) {
      i++;
      continue;
    }
    const start = i;
    while (i < text.length && !separator.test(text[i]!)) i = constructEnd(text, i);
    const unquoted = text.slice(start, i).replace(/["'\\]/g, "");
    if (
      // Anywhere a command can start inside a quoted `sh -c` string, too: `sh -c 'true;K=v …'`.
      /(?:^|[\s(){};&|!])\$?[A-Za-z_][A-Za-z0-9_]*\+?=/.test(unquoted) ||
      // `env` takes every argument with `=` in it, up to the command, as an assignment.
      (envArguments && !unquoted.startsWith("-") && unquoted.includes("="))
    ) {
      kept.push(text.slice(from, start), " ".repeat(i - start));
      from = i;
    } else
      envArguments =
        /^env(?:\.exe)?$/i.test(unquoted.split(/[\\/]/).pop() ?? "") ||
        (envArguments && unquoted.startsWith("-"));
  }
  return from ? kept.join("") + text.slice(from) : command;
}

/** Agent key from the adapter filename, or the first script-like word of a command. An
 * interpreter is skipped with a Windows executable suffix too (`node.exe`, and `bun.exe`, as npm
 * installs Bun on every platform), and so is an environment assignment (`NAME=value`). */
export function derivedAgentKey(
  adapterFile: string | undefined,
  command: string | undefined,
): string {
  if (adapterFile) return slug(basename(adapterFile, extname(adapterFile)));
  const tokens = withoutAssignments(command ?? "")
    .trim()
    .split(/\s+/);
  const names = tokens.map((token) => token.split(/[\\/]/).pop() ?? "");
  const interpreter = (name: string) =>
    INTERPRETERS.has(name.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, ""));
  const script =
    names.find((name) => name && !name.startsWith("-") && !interpreter(name)) ?? names[0] ?? "";
  return slug(basename(script, extname(script)));
}

function defaultRunName(agent: { key: string; revision: string }): string {
  const revision = /^[0-9a-f]{12,64}$/i.test(agent.revision)
    ? agent.revision.slice(0, 7)
    : agent.revision;
  return `${agent.key} @ ${revision}`;
}

function gitRevision(): string | undefined {
  try {
    const value = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
    return /^[0-9a-f]{7,40}$/.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

async function loadAdapter(file: string): Promise<LoadedAdapter> {
  const path = resolve(file);
  try {
    await access(path);
  } catch {
    throw new UsageError(`Adapter file not found: ${file}`);
  }
  let loaded: Record<string, unknown>;
  try {
    loaded = (await import(pathToFileURL(path).href)) as Record<string, unknown>;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const hint =
      code === "ERR_UNKNOWN_FILE_EXTENSION" ||
      code === "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING"
        ? " (this Node.js version needs --experimental-strip-types or --import tsx for TypeScript adapters; non-erasable syntax such as enums or parameter properties always needs a loader)"
        : "";
    throw new Error(
      `Unable to load the adapter ${file}: ${error instanceof Error ? error.message : String(error)}${hint}`,
    );
  }
  const candidate = loaded.default ?? loaded.runMyAgent;
  if (typeof candidate !== "function")
    throw new UsageError(`${file} must export a default function or runMyAgent(inputs, context)`);
  return candidate as LoadedAdapter;
}

/** Grace between the stop signal and SIGKILL for an agent command that ignores SIGTERM. */
const COMMAND_KILL_GRACE_MS = 5_000;
/** How long after SIGKILL a stopped command waits for its group to be gone before settling. A
 * killed process that nobody reaps stays in the group as a zombie, which can no longer run. */
const COMMAND_REAP_MS = 2_000;

/** An agent command that has not settled: a repeated interrupt kills it at once, and the CLI
 * keeps its signal handlers until every one has settled. */
interface RunningCommand {
  stop(): void;
  kill(): void;
  settled: Promise<void>;
}
const runningCommands = new Set<RunningCommand>();

/** Stops every agent command still running and resolves once each has settled. */
async function settleCommands(): Promise<void> {
  for (const command of runningCommands) command.stop();
  while (runningCommands.size) await Promise.all([...runningCommands].map((c) => c.settled));
}

function warn(message: string) {
  process.stderr.write(`Warning: ${message}\n`);
}

/**
 * Spawns the agent command once in its own process group and returns its trimmed stdout. A
 * timeout or Ctrl+C stops the agent the shell started, not only the shell: a survivor would still
 * hold a world token and could write after Hue recorded the case as failed. The group is signalled
 * even once the shell has exited, since a compound command's agent can outlive it, and a stopped
 * command settles only when nothing in the group is left. A command that exits normally but
 * leaves processes behind has them stopped the same way before it settles, so none can touch its
 * outputs while they are collected. Once the group is found empty it is never signalled again,
 * since its ID could be reused. Windows has no process group to signal, so the child alone is
 * stopped there.
 */
export function spawnAgentCommand(
  command: string,
  options: {
    cwd?: string;
    env: Record<string, string | undefined>;
    stdin?: string;
    timeoutSeconds: number;
    signal?: AbortSignal;
  },
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const group = process.platform !== "win32";
    const child = spawn(command, {
      shell: true,
      detached: group,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: options.env,
      stdio: ["pipe", "pipe", "inherit"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    let oversized = false;
    let stopping = false;
    let stopped = false;
    let settled = false;
    let groupGone = false;
    let poll: NodeJS.Timeout | undefined;
    let watch: NodeJS.Timeout | undefined;
    let closed: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let warned = false;
    /** Records a vanished group; any other failure to signal it is reported, once. */
    const gone = (error: unknown, signal: NodeJS.Signals | 0) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") groupGone = true;
      else if (!warned) {
        warned = true;
        warn(`could not signal the agent command's process group (${signal}, ${code})`);
      }
    };
    /** Whether anything the command started is left: its whole group, or the child alone. */
    const running = () => {
      if (!group || child.pid === undefined)
        return child.exitCode === null && child.signalCode === null;
      if (groupGone) return false;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (error) {
        gone(error, 0);
        return !groupGone;
      }
    };
    const signalTree = (signal: NodeJS.Signals) => {
      if (group && child.pid !== undefined) {
        if (groupGone) return;
        try {
          process.kill(-child.pid, signal);
        } catch (error) {
          gone(error, signal);
        }
      } else if (running()) child.kill(signal);
    };
    /** SIGTERM, then SIGKILL for whatever is still running when the grace ends; the command
     * settles once the group is gone. */
    const stop = () => {
      if (stopping || settled) return;
      stopping = true;
      clearTimeout(timer);
      signalTree("SIGTERM");
      const killAt = Date.now() + COMMAND_KILL_GRACE_MS;
      let reapBy: number | undefined;
      poll = setInterval(() => {
        const left = running();
        if (left && reapBy === undefined && Date.now() >= killAt) {
          signalTree("SIGKILL");
          reapBy = Date.now() + COMMAND_REAP_MS;
        }
        if (left && (reapBy === undefined || Date.now() < reapBy)) return;
        clearInterval(poll);
        if (left) warn("the agent command's process group still has members after SIGKILL");
        stopped = true;
        settle();
      }, 50);
    };
    let markSettled = () => {};
    const handle: RunningCommand = {
      stop,
      kill: () => signalTree("SIGKILL"),
      settled: new Promise<void>((done) => (markSettled = done)),
    };
    runningCommands.add(handle);
    const release = () => {
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      clearInterval(watch);
      options.signal?.removeEventListener("abort", cancel);
      runningCommands.delete(handle);
      markSettled();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutSeconds * 1000);
    const cancel = () => stop();
    options.signal?.addEventListener("abort", cancel, { once: true });
    // An abort that landed before the listener existed still stops the command.
    if (options.signal?.aborted) stop();
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > 4 * 1024 * 1024) {
        oversized = true;
        stop();
        return;
      }
      chunks.push(chunk);
    });
    child.stdin.on("error", () => undefined);
    if (options.stdin !== undefined) child.stdin.end(options.stdin);
    else child.stdin.end();
    child.on("error", (error) => {
      if (settled) return;
      release();
      reject(new Error(`Unable to start the agent command: ${error.message}`));
    });
    // From the shell's exit, notice the moment its group empties, so a later stop never signals
    // an ID another process may have taken.
    child.on("exit", () => {
      if (!group || !running()) return;
      watch = setInterval(() => {
        if (!running()) clearInterval(watch);
      }, 50).unref();
    });
    /** Settles once the shell's output closed or, after a stop, once its group is gone. A stopped
     * command's output no longer matters, and a process that left the group may hold the pipe. */
    const settle = () => {
      if (settled || (stopping ? !stopped : !closed)) return;
      release();
      if (stopping) {
        child.stdout.destroy();
        child.stdin.destroy();
      }
      if (options.signal?.aborted) return reject(new TargetCancelledError());
      if (timedOut)
        return reject(
          new Error(`The agent command timed out after ${options.timeoutSeconds} seconds`),
        );
      if (oversized) return reject(new Error("The agent command printed more than 4 MiB"));
      const { code, signal } = closed!;
      if (code !== 0)
        return reject(
          new Error(
            signal
              ? `The agent command was stopped by ${signal}`
              : `The agent command exited with code ${code}`,
          ),
        );
      resolvePromise(Buffer.concat(chunks).toString("utf8").trim());
    };
    child.on("close", (code, signal) => {
      closed = { code, signal };
      // Whatever the command left running is stopped before its answer and files are read, so
      // nothing it started can still write, swap or link files while they are collected.
      if (group && !stopping && running()) return stop();
      settle();
    });
  });
}

function parseAnswer(text: string): JsonValue | undefined {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return text;
  }
}

/**
 * Runs the shell command once per case. The world token and mirror URLs travel only through the
 * child's environment and an owner-only MCP configuration file that is removed after the run;
 * Hue control-plane credentials (`HUE_API_KEY`, `HUE_MCP_KEY`, any `hue_sk_` value) stay with
 * the CLI unless `--allow-hue-credentials` is passed. A world created while the gateway is off
 * still gets the `hue_sim_` capability under the same `HUE_MCP_*` names.
 */
/**
 * Credential values a case's answer must never carry into Hue or a checkpoint: the world token,
 * each surface token, every `…TOKEN` variable of the world's environment, every MCP header and
 * the credential after its scheme, the legacy MCP token and attempt bearers, and every Hue
 * control-plane credential in the CLI's environment, which an in-process adapter can read and
 * `--allow-hue-credentials` hands to a command. Longest first, so a header is replaced whole.
 */
interface CaseCredentials {
  world?: {
    token?: unknown;
    env?: unknown;
    surfaces?: unknown;
    mcpConfig?: { mcpServers?: Record<string, { headers?: unknown }> };
  };
  mcp?: { token?: unknown };
  connectionBundle?: unknown;
}
const MIN_SECRET_LENGTH = 16;
/** Each export of the CLI's own telemetry, retries included, may take this long. A case's trace
 * is required evidence, and Hue can acknowledge it slowly or ask for a retry after a few seconds,
 * which the 10-second default leaves no room for. A refusal still fails at once. */
const CASE_TRACE_EXPORT_MILLIS = 30_000;
function caseSecrets(context: CaseCredentials): string[] {
  const values = new Set<string>();
  // Hue issues long credentials; a short value would redact ordinary text around it.
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim().length >= MIN_SECRET_LENGTH)
      values.add(value).add(value.trim());
  };
  for (const [name, value] of Object.entries(process.env))
    if (isHueControlPlaneCredential(name, value)) add(value);
  add(context.world?.token);
  if (context.world?.env && typeof context.world.env === "object")
    for (const [name, value] of Object.entries(context.world.env))
      if (/TOKEN$/i.test(name)) add(value);
  if (Array.isArray(context.world?.surfaces))
    for (const surface of context.world.surfaces as { token?: unknown }[]) add(surface?.token);
  for (const server of Object.values(context.world?.mcpConfig?.mcpServers ?? {}))
    if (server.headers && typeof server.headers === "object")
      for (const header of Object.values(server.headers)) {
        add(header);
        // `Bearer <token>`: an agent that reads the config prints the credential without it.
        if (typeof header === "string") add(/^\s*[A-Za-z][\w.-]*\s+(\S+)\s*$/.exec(header)?.[1]);
      }
  add(context.mcp?.token);
  const bearers = (value: unknown, depth: number): void => {
    if (depth > 16 || !value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value))
      if (key === "bearer" || key === "token") add(item);
      else bearers(item, depth + 1);
  };
  bearers(context.connectionBundle, 0);
  return [...values].sort((a, b) => b.length - a.length);
}

/** Each secret's exact value, as written and as JSON escapes it, replaced with `[redacted]`. */
function redactSecrets(text: string, secrets: string[]): string {
  for (const secret of secrets) {
    text = text.replaceAll(secret, "[redacted]");
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret) text = text.replaceAll(escaped, "[redacted]");
  }
  return text;
}

const TEXT_CONTENT_TYPES = new Set(["text/plain", "text/csv", "application/json"]);

/** A generated file with its name, and a text document held in memory with its text, cleared of
 * the case's credentials. Other documents, a file declared by path and text that is not UTF-8
 * are uploaded as written. */
function redactFile(file: OutputFile, secrets: string[]): OutputFile {
  // A name that is not a string is left for staging to refuse.
  const filename =
    typeof file.filename === "string" ? redactSecrets(file.filename, secrets) : file.filename;
  if (filename !== file.filename) file = { ...file, filename };
  if (!file.bytes || !TEXT_CONTENT_TYPES.has(file.contentType)) return file;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes);
  } catch {
    return file;
  }
  const redacted = redactSecrets(text, secrets);
  return redacted === text ? file : { ...file, bytes: new TextEncoder().encode(redacted) };
}

/** Generated files cleared of the case's credentials. A name redaction made equal to another
 * file's, as staging compares them, gains `-2`, `-3`, … before its extension, so every file is
 * still taken. */
function redactFiles(files: OutputFile[], secrets: string[]): OutputFile[] {
  const redacted = files.map((file) => redactFile(file, secrets));
  const renamed = redacted.map((file, index) => file.filename !== files[index]!.filename);
  const taken = new Set(
    redacted.flatMap((file, index) =>
      !renamed[index] && typeof file.filename === "string" ? [safeFilename(file.filename)] : [],
    ),
  );
  return redacted.map((file, index) => {
    if (!renamed[index]) return file;
    const dot = file.filename.lastIndexOf(".");
    const stem = dot > 0 ? file.filename.slice(0, dot) : file.filename;
    const extension = dot > 0 ? file.filename.slice(dot) : "";
    let filename = file.filename;
    for (let copy = 2; taken.has(safeFilename(filename)); copy++)
      filename = `${stem}-${copy}${extension}`;
    taken.add(safeFilename(filename));
    return filename === file.filename ? file : { ...file, filename };
  });
}

/** An answer with its strings redacted, keys included. Deeper than any output the runner
 * accepts, a value is left for the runner to refuse. */
function redactAnswer(value: unknown, secrets: string[], depth = 0): unknown {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (depth > 64 || !value || typeof value !== "object") return value;
  if (value instanceof TargetResult)
    return new TargetResult(
      redactAnswer(value.output, secrets, depth + 1) as JsonValue | undefined,
      redactFiles(value.files, secrets),
    );
  if (Array.isArray(value)) return value.map((item) => redactAnswer(item, secrets, depth + 1));
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      redactSecrets(key, secrets),
      redactAnswer(item, secrets, depth + 1),
    ]),
  );
}

/** Runs an adapter with its answer and any error it throws cleared of the case's credentials,
 * before either reaches Hue, the case's error message or a checkpoint. */
function redacting<Context, Answer>(
  adapter: (inputs: JsonValue, context: Context) => Answer | Promise<Answer>,
): (inputs: JsonValue, context: Context) => Promise<Answer> {
  return async (inputs, context) => {
    // A direct case's context carries no world; its answer is still cleared of the CLI's own.
    const secrets = caseSecrets(context as CaseCredentials);
    try {
      return redactAnswer(await adapter(inputs, context), secrets) as Answer;
    } catch (error) {
      // A conversation's earlier replies are an answer too.
      if (error instanceof TargetErrorWithOutput)
        throw new TargetErrorWithOutput(
          redactAnswer(error.output, secrets) as JsonValue,
          redactError(error.cause, secrets) as Error,
        );
      throw redactError(error, secrets);
    }
  };
}

/** The error with its message and name cleared of the secrets: itself when it is unchanged or
 * could be changed in place, otherwise a plain replacement. */
function redactError(error: unknown, secrets: string[]): unknown {
  if (!(error instanceof Error)) return error;
  // The name is exported too, as the span's error type, so it is cleared like the message.
  const message = redactSecrets(error.message, secrets);
  const name = redactSecrets(String(error.name), secrets);
  if (message === error.message && name === String(error.name)) return error;
  try {
    if (message !== error.message) error.message = message;
    if (name !== String(error.name)) error.name = name;
  } catch {
    // A frozen error, or one whose message or name is a getter, keeps its text; replace it.
  }
  if (error.message === message && String(error.name) === name) return error;
  const replacement = new Error(message);
  replacement.name = name;
  return replacement;
}

/** The parent environment an agent child starts from: without Hue control-plane credentials
 * unless `--allow-hue-credentials` was passed, and without any world variable. */
function parentEnvironment(allowHueCredentials: boolean): Record<string, string> {
  // A world variable left in this process's environment belongs to another world: only the
  // current case's world sets them, whether or not the case has one.
  const parent = withoutWorldVariables(
    allowHueCredentials
      ? Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        )
      : stripHueControlPlaneCredentials(process.env),
  );
  delete parent.HUE_ENVIRONMENT_RUN_ID;
  // Only a conversation turn's call names a session and turn.
  for (const name of TURN_VARIABLES) delete parent[name];
  return parent;
}

/**
 * The command's answer for a case: one call with the case's inputs or, for a conversation case
 * whose turns `hue eval` drives, one call per scripted message. A conversation's answer is
 * `{ replies }`, each reply the call's stdout, whatever helper files in `output/` say; its
 * generated documents still upload. Each turn's inputs are also written to `HUE_CASE_INPUTS`,
 * so the file always matches stdin.
 */
async function answerCase(
  inputs: JsonValue,
  turns: TurnsMode,
  layout: DirectCaseLayout,
  /** Spawns the command once; `turn` holds a conversation turn's variables. */
  call: (inputs: JsonValue, turn?: Record<string, string>) => Promise<string>,
): Promise<TargetResult> {
  const conversation = turns === "hue" ? scriptedConversation(inputs) : undefined;
  if (!conversation)
    return collectDirectOutputs(layout.outputDirectory, parseAnswer(await call(inputs)));
  const replies = await driveTurns(conversation, async (turn) => {
    await replaceFile(layout.inputsPath, JSON.stringify(turn.inputs, null, 2));
    return parseAnswer(await call(turn.inputs, turn.env));
  });
  const collected = await collectDirectOutputs(layout.outputDirectory, { replies });
  return new TargetResult({ replies }, collected.files);
}

/** Writes `path` through a fresh private name moved over it, so whatever the agent left at
 * `path` between turns (a link, a pipe) is replaced rather than written through. */
async function replaceFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}

/** Seconds of a world's life a conversation turn needs beyond its timeout: the stop grace and
 * reap that `turnTimeout` holds back, and one more for the call itself. */
const TURN_RESERVE_SECONDS = Math.ceil((COMMAND_KILL_GRACE_MS + COMMAND_REAP_MS) / 1000) + 1;

/** Seconds a conversation turn may run: the per-call timeout, cut to what is left of the world
 * after the stop grace, so a turn the world's deadline would stop ends as its own timeout and
 * the case keeps the earlier replies. */
function turnTimeout(timeoutSeconds: number, expiresAt: string | undefined): number {
  const expiry = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  if (Number.isNaN(expiry)) return timeoutSeconds;
  const left = Math.floor((expiry - Date.now() - COMMAND_KILL_GRACE_MS - COMMAND_REAP_MS) / 1000);
  if (left < 1) throw new Error("Too little of the world's time is left to send this turn");
  return Math.min(timeoutSeconds, left);
}

function commandAdapter(
  command: string,
  timeoutSeconds: number,
  options: { allowHueCredentials: boolean; projectDirectory?: string; turns: TurnsMode },
): EvalAdapter {
  return async (inputs, context) => {
    const parent = parentEnvironment(options.allowHueCredentials);
    // The case directory direct cases get: inputs, the verified agent-visible files and
    // output/. It holds no world credential and the runner removes it after the case.
    const layout = await stageDirectCase(context.outputDirectory, {
      inputs,
      config: context.config,
      item: context.item,
      executionId: context.executionId,
      files: context.files,
    });
    // Only direct contexts carry the execution's trace identity; a world joins through its run.
    const trace = (context as Partial<DirectTargetContext>).trace;
    const identity = {
      HUE_EXECUTION_ID: context.executionId,
      HUE_ENVIRONMENT_RUN_ID: context.environmentRunId,
      HUE_CASE_ID: context.item.id,
      HUE_CASE_KEY: context.item.externalKey,
      HUE_CASE_DIR: layout.caseDirectory,
      HUE_CASE_INPUTS: layout.inputsPath,
      HUE_CASE_OUTPUT_DIR: layout.outputDirectory,
      ...(trace ? { TRACEPARENT: caseTraceparent(trace), TRACESTATE: undefined } : {}),
    };
    // The token-bearing file is written inside a private directory registered before any of it
    // exists, so a forced exit at any point removes it.
    const configDirectory = context.world
      ? mkdtempSync(join(tmpdir(), "hue-mcp-config-"))
      : undefined;
    const untrack = configDirectory
      ? onForcedExit(() => rmSync(configDirectory, { recursive: true, force: true }))
      : undefined;
    try {
      const configFile = context.world
        ? await writeMcpConfig(context.world, { directory: configDirectory })
        : undefined;
      const env = context.world
        ? {
            ...agentEnvironment(context.world, { parent, includeHueCredentials: true }),
            ...identity,
            HUE_MCP_CONFIG: configFile!.path,
          }
        : {
            ...parent,
            ...(context.mcp
              ? {
                  HUE_MCP_URL: context.mcp.url,
                  HUE_MCP_TOKEN: context.mcp.token,
                  HUE_MCP_EXPIRES_AT: context.mcp.expiresAt,
                }
              : {}),
            ...identity,
          };
      const isolated = await isolatedCaseEnvironment(
        layout.caseDirectory,
        options.projectDirectory,
      );
      return await answerCase(inputs, options.turns, layout, (input, turn) =>
        spawnAgentCommand(command, {
          ...(options.projectDirectory ? { cwd: layout.caseDirectory } : {}),
          env: { ...env, ...isolated, ...turn },
          stdin: JSON.stringify({ inputs: input, config: context.config }),
          // A conversation's turns share the world, so each is cut to what is left of it.
          timeoutSeconds: turn
            ? turnTimeout(timeoutSeconds, context.world?.expiresAt)
            : timeoutSeconds,
          ...(context.signal ? { signal: context.signal } : {}),
        }),
      );
    } finally {
      if (configDirectory) await rm(configDirectory, { recursive: true, force: true });
      untrack?.();
    }
  };
}

/**
 * Direct cases: the command works in a private case directory and writes its documents to
 * `output/`. Its stdout is only used as the JSON output when it wrote no result or summary file.
 */
function directCommandAdapter(
  command: string,
  timeoutSeconds: number,
  options: {
    allowHueCredentials: boolean;
    workingDirectory?: string;
    projectDirectory?: string;
    turns: TurnsMode;
  },
): DirectEvalAdapter {
  return async (inputs, context) => {
    const layout = await stageDirectCase(context.outputDirectory, {
      inputs,
      config: context.config,
      item: context.item,
      executionId: context.executionId,
      files: context.files,
    });
    const env = {
      ...parentEnvironment(options.allowHueCredentials),
      ...(await isolatedCaseEnvironment(layout.caseDirectory, options.projectDirectory)),
      HUE_CASE_DIR: layout.caseDirectory,
      HUE_CASE_INPUTS: layout.inputsPath,
      HUE_CASE_OUTPUT_DIR: layout.outputDirectory,
      HUE_CASE_ID: context.item.id,
      HUE_CASE_KEY: context.item.externalKey,
      HUE_EXECUTION_ID: context.executionId,
      ...(context.trace
        ? { TRACEPARENT: caseTraceparent(context.trace), TRACESTATE: undefined }
        : {}),
    };
    return answerCase(inputs, options.turns, layout, (input, turn) =>
      spawnAgentCommand(command, {
        cwd: options.workingDirectory ?? layout.caseDirectory,
        env: { ...env, ...turn },
        stdin: JSON.stringify({ inputs: input, config: context.config }),
        timeoutSeconds,
        ...(context.signal ? { signal: context.signal } : {}),
      }),
    );
  };
}

async function isolatedCaseEnvironment(
  directory: string,
  projectDirectory?: string,
): Promise<Record<string, string>> {
  if (!projectDirectory) return {};
  const home = join(directory, "home");
  const scratch = join(directory, "tmp");
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  return {
    HOME: home,
    TMPDIR: scratch,
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    HUE_PROJECT_DIR: projectDirectory,
  };
}

const executeCiRun: ExecuteCiRun = async ({
  client,
  connection,
  invocation,
  config,
  projectDirectory,
  checkpointDirectory,
  signal,
}) => {
  const hue = createHue({
    ...connection,
    serviceName: "hue-eval",
    captureContent: config.captureContent,
    timeoutMillis: CASE_TRACE_EXPORT_MILLIS,
  });
  const worldClient = createEnvironmentClient(connection);
  const simulation = redacting(
    commandAdapter(config.command, config.timeoutSeconds, {
      allowHueCredentials: false,
      projectDirectory,
      turns: config.turns,
    }),
  );
  const direct = redacting(
    directCommandAdapter(config.command, config.timeoutSeconds, {
      allowHueCredentials: false,
      projectDirectory,
      turns: config.turns,
    }),
  );
  try {
    const scorers = [];
    for (const path of config.localScorers) {
      const module: unknown = await import(pathToFileURL(resolve(projectDirectory, path)).href);
      if (!module || typeof module !== "object" || !("default" in module))
        throw new TypeError(
          "A localScorers module must export its existing LocalScorer binding as default",
        );
      const candidate = module.default;
      if (
        !candidate ||
        typeof candidate !== "object" ||
        !("score" in candidate) ||
        typeof candidate.score !== "function" ||
        !("definition" in candidate)
      )
        throw new TypeError("Invalid LocalScorer binding");
      // validateScorerBindings compares the complete definition to the server's frozen pin.
      scorers.push(candidate as import("../evals/types.js").LocalScorer);
    }
    const report = await runExperiment({
      client,
      hue,
      experimentId: invocation.runId,
      checkpointDirectory,
      persistResultContent: config.persistResultContent,
      traceEvidence: { mode: "required" },
      traceNotAccepted: "pending",
      concurrency: config.concurrency,
      signal,
      scorers,
      environmentEvidence: "when_pinned",
      async target(inputs, context) {
        signal.throwIfAborted();
        // The world outlives every turn of a conversation the command answers one by one,
        // each with room to stop before the next.
        const calls =
          (config.turns === "hue" ? scriptedConversation(inputs)?.messages.length : undefined) ?? 1;
        const lifetime =
          calls > 1
            ? calls * (config.timeoutSeconds + TURN_RESERVE_SECONDS)
            : config.timeoutSeconds;
        if (pinsWorld(context.item))
          return runEnvironmentTarget({
            client,
            environmentClient: worldClient,
            hue,
            inputs,
            context,
            signal,
            deprecationWarnings: false,
            agentRevision: config.name,
            ttlSeconds: Math.min(
              lifetime,
              86_400,
              Math.max(1, Math.ceil((Date.parse(invocation.deadlineAt) - Date.now()) / 1000)),
            ),
            target: (value, worldContext) =>
              simulation(value, simulationTargetContext(worldContext)),
          });
        return direct(inputs, {
          mode: "direct",
          config: context.config,
          item: context.item,
          executionId: context.executionId,
          trace: { traceId: context.span.traceId, spanId: context.span.spanId },
          files: context.files,
          outputDirectory: context.outputDirectory,
          signal,
        });
      },
    });
    await dispatchPinnedJudges(client, invocation.runId, report.subjectIds, signal);
  } finally {
    await hue.shutdownSafe({ timeoutMillis: 5000 });
  }
};

function metricText(metric: CaseVerdict["metrics"][number]): string {
  if (typeof metric.value === "boolean") return metricPassed(metric) ? "PASS" : "FAIL";
  if (typeof metric.value === "number")
    return Number.isInteger(metric.value) ? String(metric.value) : metric.value.toFixed(3);
  const text = metric.value.replace(/\s+/g, " ");
  return text.length > 40 ? `${text.slice(0, 37)}...` : text;
}

const STATE_LABEL: Record<CaseVerdict["state"], string> = {
  passed: "PASSED",
  failed: "FAILED",
  error: "ERROR",
  skipped: "SKIPPED",
  pending: "PENDING",
};

/** A skipped case whose deciding evaluator could not decide it, as an answer-graded case whose
 * required judge could not run or answer: Hue's explanation begins "Inconclusive:". It is named
 * apart from a case its evaluators did not grade, since it needs a judge, not another pin. */
const inconclusive = (item: CaseVerdict): boolean =>
  item.state === "skipped" && item.explanations.some((text) => /^inconclusive:/i.test(text));
const stateLabel = (item: CaseVerdict): string =>
  inconclusive(item) ? "INCONCLUSIVE" : STATE_LABEL[item.state];

/** A table with a dashed rule under its header, each column as wide as its widest cell. */
function printColumns(header: string[], rows: string[][], output: Output): void {
  const widths = header.map((cell, index) =>
    Math.max(cell.length, ...rows.map((row) => row[index]!.length)),
  );
  const line = (cells: string[]) =>
    cells
      .map((cell, index) => cell.padEnd(widths[index]!))
      .join("  ")
      .trimEnd();
  output.log(line(header));
  output.log(widths.map((width) => "-".repeat(width)).join("  "));
  for (const row of rows) output.log(line(row));
}

/** Why a row did not pass: its scorer errors and explanations, or its state. */
function logDetails(item: CaseVerdict, label: string, output: Output): void {
  if (item.state === "passed") return;
  const details = [...item.errors.map((type) => `scorer error ${type}`), ...item.explanations];
  for (const detail of details.length ? details : [stateLabel(item).toLowerCase()])
    output.log(`  ${label}: ${detail}`);
}

/** One case of a run that repeats its cases: its rows in repetition order and its rates. */
interface RepeatedCase extends ReturnType<typeof caseRates> {
  caseId: string;
  externalKey: string;
  rows: CaseVerdict[];
  states: TrialCaseState[];
}

/** Groups verdict rows by case; a run without repetitions gives each case one row (1/1 or 0/1). */
function repeatedCases(rows: CaseVerdict[], minPassRate: number): RepeatedCase[] {
  const byCase = new Map<string, CaseVerdict[]>();
  for (const row of rows) byCase.set(row.caseId, [...(byCase.get(row.caseId) ?? []), row]);
  return [...byCase.values()].map((caseRows) => {
    caseRows.sort((a, b) => (a.repetition ?? 1) - (b.repetition ?? 1));
    const states = caseRows.map(
      (row): TrialCaseState =>
        row.state === "passed" || row.state === "failed" ? row.state : "undecided",
    );
    return {
      caseId: caseRows[0]!.caseId,
      externalKey: caseRows[0]!.externalKey,
      rows: caseRows,
      states,
      ...caseRates(states, minPassRate),
    };
  });
}

const percent = (value: number | null) => (value === null ? "-" : `${Math.round(value * 100)}%`);

/** Passes over executions with a verdict across every case, and how many cases passed. */
function repeatTotals(cases: RepeatedCase[]) {
  const sum = (count: (item: RepeatedCase) => number) =>
    cases.reduce((total, item) => total + count(item), 0);
  const passes = sum((item) => item.passes);
  const scored = sum((item) => item.scored);
  return {
    cases: cases.length,
    passed: cases.filter((item) => item.passed).length,
    passedEveryRepetition: cases.filter((item) => item.passes === item.total).length,
    executions: sum((item) => item.total),
    passes,
    scored,
    passRate: rate(passes, scored),
  };
}

/** The verdicts of a run that repeats its cases: one row per case with its passes and rate. */
function renderRepeatTable(
  verdicts: ExperimentVerdicts,
  cases: RepeatedCase[],
  minPassRate: number,
  output: Output,
): void {
  printColumns(
    ["Case", "Passed", "Rate", "Result"],
    cases.map((item) => [
      item.externalKey,
      `${item.passes}/${item.total}`,
      percent(item.passRate),
      item.passed ? "PASSED" : item.scored < item.total ? "INCOMPLETE" : "FAILED",
    ]),
    output,
  );
  for (const item of cases)
    for (const row of item.rows)
      logDetails(row, `${item.externalKey} #${row.repetition ?? 1}`, output);
  const totals = repeatTotals(cases);
  const plural = totals.cases === 1 ? "case" : "cases";
  output.log(
    [
      `Pass rate ${percent(totals.passRate)} (${totals.passes}/${totals.scored})`,
      `${totals.passedEveryRepetition} of ${totals.cases} ${plural} passed every repetition`,
      ...(minPassRate < 1
        ? [`${totals.passed} of ${totals.cases} reached the minimum pass rate ${minPassRate}`]
        : []),
      ...(totals.scored < totals.executions
        ? [`${totals.executions - totals.scored} without a verdict`]
        : []),
    ].join(" · "),
  );
  if (!verdicts.results.complete)
    output.log("Hue checks are still running; rerun with a longer --wait or open the run URL.");
}

/** Per-case change between a baseline and the current run by passes over repetitions, when
 * either repeats its cases. */
interface RateComparison {
  improvements: number;
  regressions: number;
  unchanged: number;
  cases: {
    externalKey: string;
    /** Passes over repetitions, such as `3/5`, or `missing`. */
    before: string;
    after: string;
    change: "improved" | "regressed" | "unchanged";
  }[];
}

function compareRates(current: RepeatedCase[], baseline: RepeatedCase[]): RateComparison {
  const before = new Map(baseline.map((item) => [item.externalKey, item]));
  const after = new Map(current.map((item) => [item.externalKey, item]));
  const comparison: RateComparison = { improvements: 0, regressions: 0, unchanged: 0, cases: [] };
  const text = (item: RepeatedCase | undefined) =>
    item ? `${item.passes}/${item.total}` : "missing";
  for (const externalKey of new Set([...after.keys(), ...before.keys()])) {
    const previous = before.get(externalKey);
    const next = after.get(externalKey);
    // The sign of the change in the rate over decided repetitions, cross-multiplied, as Hue
    // compares them: an execution error without a verdict is not a failure, and a side with
    // nothing decided changes nothing.
    const delta =
      previous && next && previous.scored && next.scored
        ? next.passes * previous.scored - previous.passes * next.scored
        : 0;
    const change = delta > 0 ? "improved" : delta < 0 ? "regressed" : "unchanged";
    comparison[
      change === "improved" ? "improvements" : change === "regressed" ? "regressions" : "unchanged"
    ]++;
    comparison.cases.push({ externalKey, before: text(previous), after: text(next), change });
  }
  return comparison;
}

export function renderTable(verdicts: ExperimentVerdicts, output: Output): void {
  const cases = verdicts.summary.cases;
  // A column per metric name; a name several evaluators report, such as two judges' `verdict`,
  // gets a column per evaluator so each one's value shows.
  const reporters = new Map<string, string[]>();
  for (const item of cases)
    for (const metric of item.metrics) {
      const versions = reporters.get(metric.name) ?? [];
      if (!versions.includes(metric.scorerVersionId)) versions.push(metric.scorerVersionId);
      reporters.set(metric.name, versions);
    }
  const columns = [...reporters].flatMap(([name, versions]) =>
    versions.map((version) => ({
      name,
      version,
      label: versions.length === 1 ? name : `${name} ${version.slice(0, 8)}`,
    })),
  );
  // An advisory evaluator's values are shown, marked, and never decide a case.
  const advisory = new Set(cases.flatMap((item) => item.advisory ?? []));
  const header = [
    "Case",
    ...columns.map((column) =>
      advisory.has(column.version) ? `${column.label} (advisory)` : column.label,
    ),
    "Result",
  ];
  const rows = cases.map((item) => [
    item.externalKey,
    ...columns.map((column) => {
      const metric = item.metrics.find(
        (candidate) =>
          candidate.name === column.name && candidate.scorerVersionId === column.version,
      );
      if (metric) return metricText(metric);
      // A case the column's evaluator does not apply to shows n/a; one it applies to without
      // reporting the metric shows "-".
      return item.notApplicable?.includes(column.version) ? "n/a" : "-";
    }),
    stateLabel(item),
  ]);
  printColumns(header, rows, output);
  for (const item of verdicts.summary.cases) logDetails(item, item.externalKey, output);
  const totals = verdicts.summary.totals;
  const inconclusiveCount = cases.filter(inconclusive).length;
  const skipped = totals.skipped - inconclusiveCount;
  const advisoryFailures = cases.reduce(
    (count, item) =>
      count +
      item.metrics.filter(
        (metric) => item.advisory?.includes(metric.scorerVersionId) && !metricPassed(metric),
      ).length,
    0,
  );
  const extra = [
    totals.error ? `${totals.error} error` : "",
    inconclusiveCount ? `${inconclusiveCount} inconclusive` : "",
    skipped > 0 ? `${skipped} skipped` : "",
    totals.pending ? `${totals.pending} pending` : "",
    totals.notApplicable
      ? `${totals.notApplicable} evaluator result${totals.notApplicable === 1 ? "" : "s"} not applicable`
      : "",
    advisoryFailures
      ? `${advisoryFailures} advisory failure${advisoryFailures === 1 ? "" : "s"} not counted`
      : "",
  ].filter(Boolean);
  output.log(
    `${totals.passed} of ${totals.cases} case${totals.cases === 1 ? "" : "s"} passed${extra.length ? ` (${extra.join(", ")})` : ""}`,
  );
  if (!verdicts.results.complete)
    output.log("Hue checks are still running; rerun with a longer --wait or open the run URL.");
}

function renderComparison(
  baselineId: string,
  comparison: VerdictComparison | RateComparison,
  output: Output,
): void {
  output.log(
    `Baseline ${baselineId}: ${comparison.improvements} improved, ${comparison.regressions} regressed, ${comparison.unchanged} unchanged`,
  );
  for (const item of comparison.cases)
    if (item.change !== "unchanged")
      output.log(`  ${item.externalKey}: ${item.before} -> ${item.after} (${item.change})`);
}

function redact(message: string, secrets: string[]): string {
  let text = message;
  for (const secret of secrets) if (secret) text = text.replaceAll(secret, "[redacted]");
  return text;
}

export function explain(error: unknown): string {
  if (error instanceof HueApiError && (error.status === 401 || error.status === 403))
    return `${error.message}. Check that HUE_API_KEY is a "Read and write" project key for this origin.`;
  // An unfinished run keeps the content policy it started with; name the flags that resume it.
  if (error instanceof CheckpointIdentityError && error.startedWith) {
    const flags = [
      error.startedWith.persistResultContent === false ? "--no-output" : "",
      error.startedWith.captureContent === false ? "--no-content" : "",
    ].filter(Boolean);
    return `This unfinished run was started ${flags.length ? `with ${flags.join(" and ")}` : "without --no-output or --no-content"}; rerun with the same flags to resume it, or remove its checkpoint directory to start over`;
  }
  // The error's own message points at an in-memory report the user cannot reach.
  if (error instanceof HueExportError)
    return `Hue could not accept all telemetry (${describeTelemetryIssues(telemetryIssueCounts(error))})`;
  if (error instanceof Error) {
    const causes: string[] = [];
    let cause: unknown = error.cause;
    while (cause instanceof Error && causes.length < 3) {
      causes.push(cause.message);
      cause = cause.cause;
    }
    return causes.length ? `${error.message} (${causes.join("; ")})` : error.message;
  }
  return String(error);
}

/** `.hue/eval/<agent-key>/<project>/<leaf>` unless overridden; the SDK binds each store to one
 * project and origin, so switching keys or deployments must not collide. */
async function prepareCheckpointDirectory(
  explicit: string | undefined,
  agentKey: string,
  projectId: string,
  ...leaf: string[]
): Promise<string> {
  const segments: [string, string][] = [
    [projectId, "project id"],
    ...leaf.map((part): [string, string] => [part, "checkpoint kind"]),
  ];
  if (explicit) return checkpointPath(explicit, ...segments);
  const root = resolve(".hue", "eval");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const ignore = join(root, ".gitignore");
  try {
    await access(ignore);
  } catch {
    await writeFile(ignore, "*\n", { flag: "wx", mode: 0o600 }).catch(() => undefined);
  }
  return checkpointPath(join(root, agentKey), ...segments);
}

/** After a close cancelled and finished the run of the saved attempt, marks the attempt completed
 * so the same command starts a new run instead of resuming one Hue has finished. Best effort. */
async function closeAttempt(directory: string, identity: unknown, experimentId: string) {
  let store: CheckpointStore | undefined;
  try {
    store = await CheckpointStore.acquire(directory, identity);
    const attempt = await store.read<{ stage: string; experimentId?: string }>("active-attempt");
    if (attempt?.experimentId === experimentId && attempt.stage !== "completed")
      await store.write("active-attempt", { ...attempt, stage: "completed" });
  } catch {
    // Left as it was, the attempt resumes the finished run.
  } finally {
    await store?.release();
  }
}

/** Worker-side client that reports registration and claims without changing the worker. */
class ObservedClient extends EvaluationClient {
  registered = false;
  onRegistered?: (agent: RegisteredLocalAgent) => void;
  onClaimed?: (claim: LocalAgentClaim) => void;
  override async registerLocalAgent(input: LocalAgentRegistration) {
    const agent = await super.registerLocalAgent(input);
    if (!this.registered) {
      this.registered = true;
      this.onRegistered?.(agent);
    }
    return agent;
  }
  override async claimLocalAgentRun(input: { agentId: string; workerId: string }) {
    const claim = await super.claimLocalAgentRun(input);
    if (claim) this.onClaimed?.(claim);
    return claim;
  }
}

interface Connection {
  apiKey: string;
  baseUrl: string;
}

const MAX_LISTED_SCORERS = 1000;

/** Newest published version of an evaluator named by ID, slug or display name, with the evaluator. */
async function resolveScorerVersion(
  client: EvaluationClient,
  selector: string,
): Promise<ChosenEvaluator> {
  const parsed = parseScenarioSelector(selector, ["scorers", "evaluators"]);
  let scorer: Scorer;
  if (parsed.kind === "id") scorer = await client.getScorer(parsed.id);
  else {
    const candidates: Scorer[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await client.listScorers({ after, limit: 100 });
      candidates.push(...page.items.filter((item) => !item.archivedAt));
      if (!page.nextCursor || candidates.length >= MAX_LISTED_SCORERS) break;
      after = page.nextCursor;
    }
    const wanted = parsed.name.trim().toLowerCase();
    const bySlug = candidates.filter((item) => item.slug.toLowerCase() === wanted);
    const { matches } = bySlug.length ? { matches: bySlug } : matchByName(candidates, parsed.name);
    if (matches.length > 1)
      throw new UsageError(
        `Several evaluators match "${parsed.name}"; pass a slug or ID: ${matches.map((item) => item.slug).join(", ")}`,
      );
    if (!matches.length)
      throw new UsageError(
        candidates.length
          ? `No evaluator matches "${parsed.name}". Evaluators: ${candidates.map((item) => item.slug).join(", ")}`
          : `No evaluator matches "${parsed.name}"`,
      );
    scorer = await client.getScorer(matches[0]!.id);
  }
  const versions = scorer.versions ?? [];
  if (!versions.length)
    throw new UsageError(`Evaluator "${scorer.slug}" has no published version to pin`);
  // Servers list versions newest first; prefer the version number when the response carries it.
  const latest = versions.reduce<ScorerVersion & { version?: number }>(
    (best, item) => {
      const candidate = item as ScorerVersion & { version?: number };
      return best.version !== undefined && candidate.version !== undefined
        ? candidate.version > best.version
          ? candidate
          : best
        : best;
    },
    versions[0] as ScorerVersion & { version?: number },
  );
  return { versionId: latest.id, evaluatorId: scorer.id };
}

/** What a one-shot run selects: the pins, and for an eval set the cases `--only` names and the
 * evaluators its cases need. */
type Selection = ScenarioPins & {
  /** The cases `--only` (or `--case` inside a set) names; every case when absent. */
  caseIds?: string[];
  /** Their keys, in the same order. */
  caseKeys?: string[];
  /** The evaluators the selected cases need, when Hue lists them. */
  needed?: EvalSetRunEvaluator[];
};

/** A chosen evaluator version and, when known, its evaluator. */
interface ChosenEvaluator {
  versionId: string;
  evaluatorId?: string;
}

/** Labels a case answers to: its id, its key, and the title, name and case key in its metadata. */
function caseLabels(item: Pick<DatasetCase, "id" | "externalKey" | "metadata">): string[] {
  const metadata = item.metadata ?? {};
  return [item.id, item.externalKey, metadata.title, metadata.name, metadata.case_key].filter(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
}

/**
 * The cases `--only` names among a version's cases, in the order named. Each selector matches a
 * case's id, key, or metadata title, name or case key case-insensitively: exact matches first,
 * then a unique prefix, then a unique substring.
 */
export function selectCases(
  cases: Pick<DatasetCase, "id" | "externalKey" | "metadata">[],
  selectors: string[],
): { id: string; key: string }[] {
  const chosen = new Map<string, string>();
  for (const selector of selectors) {
    const wanted = selector.trim().toLowerCase();
    if (!wanted) throw new UsageError("--only needs a case key, title or id");
    const labelled = cases.map((item) => ({
      item,
      labels: caseLabels(item).map((label) => label.trim().toLowerCase()),
    }));
    const tiers = [
      (label: string) => label === wanted,
      (label: string) => label.startsWith(wanted),
      (label: string) => label.includes(wanted),
    ];
    let matches: typeof cases = [];
    for (const tier of tiers) {
      matches = labelled.filter(({ labels }) => labels.some(tier)).map(({ item }) => item);
      if (matches.length) break;
    }
    if (matches.length > 1)
      throw new UsageError(
        `Several cases match "${selector}"; pass a key or id: ${matches.map((item) => item.externalKey).join(", ")}`,
      );
    const match = matches[0];
    if (!match)
      throw new UsageError(
        `No case of this eval set version matches "${selector}". Cases: ${cases
          .slice(0, 50)
          .map((item) => item.externalKey)
          .join(", ")}${cases.length > 50 ? ", …" : ""}`,
      );
    chosen.set(match.id, match.externalKey);
  }
  return [...chosen].map(([id, key]) => ({ id, key }));
}

/** The evaluators the selected cases need that the chosen versions leave out: one is covered by
 * its own version or by any version of the same evaluator. */
export function missingEvaluators(
  needed: EvalSetRunEvaluator[],
  chosen: ChosenEvaluator[],
): EvalSetRunEvaluator[] {
  const versions = new Set(chosen.map((item) => item.versionId));
  const evaluators = new Set(
    chosen.flatMap((item) => (item.evaluatorId ? [item.evaluatorId] : [])),
  );
  return needed.filter((item) => !versions.has(item.id) && !evaluators.has(item.evaluatorId));
}

const describeEvaluators = (items: EvalSetRunEvaluator[]) =>
  items
    .map(
      (item) =>
        `${item.name} (${item.kind === "world_outcome" ? "checks" : item.kind === "world_judge" ? "judge" : item.kind}, ${item.cases} ${item.cases === 1 ? "case" : "cases"})`,
    )
    .join(", ");

/** The evaluators Hue says a version's cases need, or undefined from a deployment that does not
 * list them yet. */
async function runDefaults(
  client: EvaluationClient,
  versionId: string,
  caseIds: string[] | undefined,
): Promise<EvalSetVersionRun | undefined> {
  try {
    return await client.getEvalSetVersionRun(versionId, caseIds ? { caseIds } : {});
  } catch (error) {
    if (error instanceof HueApiError && error.status === 404) return undefined;
    throw error;
  }
}

/** The pins of `--set` or `--dataset-version`, before evaluators are chosen. */
async function resolveSetPins(
  client: EvaluationClient,
  values: ReturnType<typeof parse>["values"],
): Promise<ScenarioPins> {
  if (values.set) {
    const pins = await resolveEvalSetPins(client, values.set);
    if (values["set-version"] === undefined) return pins;
    const wanted = integer("set-version", values["set-version"], 1, 1, 1_000_000);
    const dataset = await client.getDataset(pins.datasetId);
    const version = dataset.versions.find((item) => item.version === wanted);
    if (!version)
      throw new UsageError(
        `Eval set "${dataset.name}" has no version ${wanted}; versions: ${dataset.versions.map((item) => item.version).join(", ")}`,
      );
    return {
      ...pins,
      datasetVersionId: version.id,
      saved: version.frozenAt !== null,
      revision: version.revision,
    };
  }
  if (values["set-version"]) throw new UsageError("--set-version applies to --set only");
  const version = await client.getDatasetVersion(values["dataset-version"]!);
  const dataset = await client.getDataset(version.datasetId);
  return {
    scenarioId: null,
    name: dataset.name,
    datasetId: dataset.id,
    datasetVersionId: version.id,
    scorerVersionIds: [],
    environmentVersionId: null,
    saved: version.frozenAt !== null,
    revision: version.revision,
  };
}

/**
 * Resolves the selection and its evaluators. A published case keeps its publication's pins.
 * An eval set (or dataset version) with no `--scorer` or `--scorer-version` runs with every
 * evaluator its selected cases need, as Hue lists them: the outcome evaluator for cases with
 * checks and each case's judges, so no required grading is skipped. Chosen evaluators that leave
 * one of those out are refused unless `--allow-missing-evaluators` is passed, which warns.
 */
async function resolveSelection(
  client: EvaluationClient,
  values: ReturnType<typeof parse>["values"],
  output: Output,
): Promise<Selection> {
  const chosen: ChosenEvaluator[] = (values["scorer-version"] ?? []).map((versionId) => ({
    versionId,
  }));
  for (const selector of values.scorer ?? [])
    chosen.push(await resolveScorerVersion(client, selector));
  const extra = chosen.map((item) => item.versionId);
  const caseSelector = values.case ?? values.scenario;
  if (caseSelector && !values.set && !values["dataset-version"]) {
    if (values["set-version"]) throw new UsageError("--set-version applies to --set only");
    const pins = await resolveScenarioPins(client, caseSelector).catch((error: unknown) => {
      // A case added straight to an eval set has no publication of its own: name the set.
      if (error instanceof Error && error.message.startsWith("No published case matches"))
        throw new Error(
          `${error.message}. To run a case of an eval set, pass --set "<eval set>" --only ${JSON.stringify(caseSelector)}`,
        );
      throw error;
    });
    pins.scorerVersionIds = [...new Set([...pins.scorerVersionIds, ...extra])];
    return pins;
  }
  const pins: Selection = await resolveSetPins(client, values);
  const only = [...(caseSelector ? [caseSelector] : []), ...(values.only ?? [])];
  if (only.length) {
    const cases: DatasetCase[] = [];
    let after: string | undefined;
    do {
      const page = await client.listCases(pins.datasetVersionId, { after });
      cases.push(...page.items);
      after = page.nextCursor ?? undefined;
    } while (after);
    const selected = selectCases(cases, only);
    // shortcut: the selection travels as `caseId` query parameters; past 100 a URL can grow
    // beyond what proxies accept, so a larger subset is better run as its own eval set version.
    if (selected.length > 100)
      throw new UsageError("--only selects at most 100 cases; run the whole set instead");
    pins.caseIds = selected.map((item) => item.id);
    pins.caseKeys = selected.map((item) => item.key);
  }
  const defaults = await runDefaults(client, pins.datasetVersionId, pins.caseIds);
  const flag = values.set ? "--set" : "--dataset-version";
  // "the case needs", "the 6 cases need", "the 2 selected cases need".
  const count = pins.caseIds?.length ?? defaults?.cases;
  const selected = pins.caseIds ? "selected " : "";
  const selection =
    count === 1
      ? `the ${selected}case needs`
      : `the ${count === undefined ? "" : `${count} `}${selected}cases need`;
  if (defaults?.unresolvedJudges.length)
    output.error(
      `Warning: cases name judges this project has no evaluator for, so they are not judged: ${defaults.unresolvedJudges.map((item) => `${item.slug} (${item.cases} ${item.cases === 1 ? "case" : "cases"})`).join(", ")}`,
    );
  if (!extra.length) {
    if (!defaults)
      throw new UsageError(
        `${flag} needs at least one --scorer or --scorer-version here: this Hue deployment does not list the evaluators an eval set needs`,
      );
    if (defaults.outcomeGaps.length || !defaults.evaluatorVersionIds.length)
      throw new Error(
        `Hue cannot choose every evaluator ${selection}: ${defaults.blockers.filter((item) => !item.includes("is a draft")).join(" ")}`,
      );
    pins.scorerVersionIds = [...defaults.evaluatorVersionIds];
    pins.needed = defaults.evaluators;
    output.log(`Evaluators (every one ${selection}): ${describeEvaluators(defaults.evaluators)}`);
    return pins;
  }
  pins.scorerVersionIds = [...new Set(extra)];
  if (!defaults) return pins;
  pins.needed = defaults.evaluators;
  // Outcome entries of the chosen versions Hue did not list: one may grade checks no listed
  // evaluator could (an outcome gap).
  const chosenEntries: string[] = [];
  for (const item of chosen)
    if (!defaults.evaluatorVersionIds.includes(item.versionId)) {
      const version = await client.getScorerVersion(item.versionId).catch((error: unknown) => {
        if (error instanceof HueApiError && error.status === 404) return undefined;
        throw error;
      });
      const owner = version as { scorerId?: string; evaluatorId?: string } | undefined;
      item.evaluatorId ??= owner?.evaluatorId ?? owner?.scorerId;
      const definition = version?.definition as { kind?: string; entry?: string } | undefined;
      if (definition?.kind === "world_outcome" && definition.entry)
        chosenEntries.push(definition.entry);
    }
  const missing = missingEvaluators(defaults.evaluators, chosen);
  const gaps = uncoveredOutcomeGaps(defaults.outcomeGaps, chosen, chosenEntries);
  if (!missing.length && !gaps.length) return pins;
  const gapCases = gaps.reduce((total, gap) => total + gap.cases, 0);
  const left = [
    ...(missing.length
      ? [
          `${missing.length === 1 ? "one evaluator" : `${missing.length} evaluators`} that ${selection}: ${describeEvaluators(missing)}`,
        ]
      : []),
    ...(gaps.length
      ? [
          `the checks of ${gapCases} ${gapCases === 1 ? "case" : "cases"}, which no chosen evaluator grades (${gaps.flatMap((gap) => gap.candidates).join(", ") || "publish an outcome evaluator for them"})`,
        ]
      : []),
  ].join("; and ");
  if (!values["allow-missing-evaluators"])
    throw new Error(
      `The chosen evaluators leave out ${left}. Drop --scorer and --scorer-version to run with every evaluator the cases need, add the missing ones, or pass --allow-missing-evaluators to run without them.`,
    );
  output.error(`Warning: running without ${left}, so they are not graded.`);
  return pins;
}

/** Outcome gaps (checks Hue chose no evaluator for) the chosen evaluators leave open: a gap is
 * closed by one of its candidates or by a chosen outcome evaluator of its grading. */
export function uncoveredOutcomeGaps(
  gaps: EvalSetVersionRun["outcomeGaps"],
  chosen: ChosenEvaluator[],
  chosenEntries: string[],
): EvalSetVersionRun["outcomeGaps"] {
  const versions = new Set(chosen.map((item) => item.versionId));
  const answer = (entry: string) => entry.startsWith("hue.answer_outcome.");
  return gaps.filter(
    (gap) =>
      !gap.candidates.some((id) => versions.has(id)) &&
      !chosenEntries.some((entry) => answer(entry) === (gap.grading === "answer")),
  );
}

type RunMode = "auto" | "direct" | "simulation";

function parseMode(value: string | undefined): RunMode {
  if (value === undefined) return "auto";
  if (value === "auto" || value === "direct" || value === "simulation") return value;
  throw new UsageError("--mode must be auto, direct or simulation");
}

/** How a one-shot run executes its cases: every case without a world (`direct`), every case in
 * a fresh world (`simulation`), or each case through its own kind's path (`mixed`). */
type RunKind = "direct" | "simulation" | "mixed";

/** How the selection's cases run, read from the one fact Hue publishes about each case: whether
 * it pins a simulated world (`environmentVersionId`, or a `worldModelReference` whose World Hue
 * prepares at execution). A trace-to-case publication with no world
 * (an answer-graded case, `grading: "answer"`) lists its case with a null pin, so selecting it
 * through its Scenario decides nothing. Left open, every world case runs in a fresh world, every
 * answer-only case runs direct, and a version holding both runs mixed; a forced `--mode` is
 * refused when a case cannot run that way. */
/** Whether to log a case's World-preparation wait now: on its first refusal, then every 30 s. */
const preparingLogAt = new Map<string, number>();
function preparingLogged(caseId: string): boolean {
  const now = Date.now();
  const last = preparingLogAt.get(caseId);
  if (last !== undefined && now - last < 30_000) return false;
  preparingLogAt.set(caseId, now);
  return true;
}

export function runKindOf(selection: { mode: RunMode; cases: number; worldCases: number }): {
  kind: RunKind;
  refusal?: string;
} {
  const { mode, cases, worldCases } = selection;
  const answerOnly = cases - worldCases;
  const kind: RunKind =
    mode !== "auto"
      ? mode
      : worldCases > 0 && answerOnly > 0
        ? "mixed"
        : worldCases > 0
          ? "simulation"
          : "direct";
  const count = (n: number, what: string) =>
    `${n} of the ${cases} ${cases === 1 ? "case pins" : "cases pin"} ${what}`;
  if (kind === "simulation" && answerOnly > 0)
    return {
      kind,
      refusal: `${count(answerOnly, "no world")}, so a simulation run would fail ${answerOnly === 1 ? "it" : "them"} before the agent starts. ${mode === "simulation" ? "Drop --mode simulation: --mode auto runs the world cases and the answer-only cases together as one run" : "Put the answer-only cases in their own eval set"}.`,
    };
  if (kind === "direct" && worldCases > 0)
    return {
      kind,
      refusal: `${count(worldCases, "a world")}, which a direct run would answer without ${worldCases === 1 ? "it" : "them"}. Drop --mode direct: --mode auto gives each case the kind it pins.`,
    };
  return { kind };
}

async function inspectSelection(
  client: EvaluationClient,
  pins: Selection,
  mode: RunMode,
): Promise<{ kind: RunKind; cases: number; worldCases: number; refusal?: string }> {
  let cases = 0;
  let worldCases = 0;
  let after: string | undefined;
  const only = pins.caseIds ? new Set(pins.caseIds) : undefined;
  do {
    const page = await client.listCases(pins.datasetVersionId, { after });
    const items = only ? page.items.filter((item) => only.has(item.id)) : page.items;
    cases += items.length;
    worldCases += items.filter(pinsWorld).length;
    after = page.nextCursor ?? undefined;
  } while (after);
  return { cases, worldCases, ...runKindOf({ mode, cases, worldCases }) };
}

/** Each case's answer as Hue stored it, read from its subject: `null` when the case has no
 * subject yet or no stored output (`--no-output`). */
export async function caseReplies(
  client: Pick<EvaluationClient, "getSubject">,
  cases: Pick<CaseVerdict, "caseId" | "subjectId">[],
  signal?: AbortSignal,
): Promise<CaseReplies> {
  const replies = new Map<string, JsonValue | null>();
  const unavailable = new Set<string>();
  const queue = cases.filter((item) => item.subjectId);
  await Promise.all(
    Array.from({ length: Math.min(8, queue.length) }, async () => {
      // A stop takes no further case; one not read is marked unavailable below.
      for (let item = queue.shift(); item && !signal?.aborted; item = queue.shift()) {
        try {
          const subject = await client.getSubject(item.subjectId!);
          replies.set(item.caseId, subject.hasOutput ? (subject.output ?? null) : null);
        } catch (error) {
          // A reply Hue could not return is reported as unavailable, never as an empty answer.
          if (!(error instanceof HueApiError)) throw error;
          if (error.status !== 404) unavailable.add(item.caseId);
          replies.set(item.caseId, null);
        }
      }
    }),
  );
  for (const item of cases)
    if (item.subjectId && !replies.has(item.caseId)) {
      replies.set(item.caseId, null);
      unavailable.add(item.caseId);
    }
  return { replies, unavailable };
}

/** Each case's stored answer, and the cases whose answer could not be read. */
interface CaseReplies {
  replies: Map<string, JsonValue | null>;
  unavailable: Set<string>;
}

function toJson(
  verdicts: ExperimentVerdicts,
  runUrl: string,
  baseline?: { experimentId: string; comparison: VerdictComparison | RateComparison },
  extra: Record<string, JsonValue> = {},
  telemetry: TelemetryNotAccepted[] = [],
  replies?: CaseReplies,
) {
  const notAccepted = new Map(telemetry.map((entry) => [entry.caseId, entry.issues]));
  return {
    experimentId: verdicts.experimentId,
    runId: verdicts.runId,
    runUrl,
    complete: verdicts.results.complete,
    cases: verdicts.summary.cases.map((item) => ({
      ...item,
      ...(replies
        ? {
            reply: replies.replies.get(item.caseId) ?? null,
            ...(replies.unavailable.has(item.caseId) ? { replyUnavailable: true } : {}),
          }
        : {}),
      ...(notAccepted.has(item.caseId)
        ? { telemetry: { code: TELEMETRY_NOT_ACCEPTED, issues: notAccepted.get(item.caseId)! } }
        : {}),
    })),
    totals: verdicts.summary.totals,
    ...extra,
    ...(baseline
      ? { baseline: { experimentId: baseline.experimentId, ...baseline.comparison } }
      : {}),
  };
}

/** `--json` for a run that repeats its cases: each case with its rates and one entry per
 * repetition (the verdict row, its stored reply and any telemetry failure). */
function toRepeatJson(
  verdicts: ExperimentVerdicts,
  cases: RepeatedCase[],
  minPassRate: number,
  runUrl: string,
  baseline: { experimentId: string; comparison: VerdictComparison | RateComparison } | undefined,
  extra: Record<string, JsonValue> = {},
  telemetry: TelemetryNotAccepted[] = [],
  replies: CaseReplies,
) {
  const notAccepted = new Map(telemetry.map((entry) => [entry.executionId, entry.issues]));
  return {
    experimentId: verdicts.experimentId,
    runId: verdicts.runId,
    runUrl,
    complete: verdicts.results.complete,
    repetitions: verdicts.repetitions,
    minPassRate,
    cases: cases.map((item) => ({
      caseId: item.caseId,
      externalKey: item.externalKey,
      passed: item.passed,
      repetitions: {
        passes: item.passes,
        scored: item.scored,
        total: item.total,
        passRate: item.passRate,
        states: item.states,
      },
      executions: item.rows.map((row) => ({
        ...row,
        reply: replies.replies.get(replyKey(row)) ?? null,
        ...(replies.unavailable.has(replyKey(row)) ? { replyUnavailable: true } : {}),
        ...(row.executionId && notAccepted.has(row.executionId)
          ? {
              telemetry: {
                code: TELEMETRY_NOT_ACCEPTED,
                issues: notAccepted.get(row.executionId)!,
              },
            }
          : {}),
      })),
    })),
    totals: repeatTotals(cases),
    ...extra,
    ...(baseline
      ? { baseline: { experimentId: baseline.experimentId, ...baseline.comparison } }
      : {}),
  };
}

/** A repetition's key among the replies: its case and repetition. */
const replyKey = (row: CaseVerdict) => `${row.caseId}:${row.repetition ?? 1}`;

/** Says, once per execution, that a case failed because Hue did not accept its telemetry, with
 * sanitized counts: as the case completes, or from the report for a case an earlier, interrupted
 * run completed. */
function telemetryReporter(output: Output) {
  const reported = new Set<string>();
  const report = (entry: TelemetryNotAccepted) => {
    if (reported.has(entry.executionId)) return;
    reported.add(entry.executionId);
    output.error(
      `[${entry.caseKey}] telemetry not accepted, case failed: ${describeTelemetryIssues(entry.issues)}`,
    );
  };
  return {
    report,
    rest: (entries: TelemetryNotAccepted[] | undefined) => entries?.forEach(report),
  };
}

/** A case without trace evidence fails whatever its scores say: a scorer that grades only the
 * world or ignores the execution state could still pass it. */
function withTelemetryFailures(
  verdicts: ExperimentVerdicts,
  telemetry: TelemetryNotAccepted[] = [],
): ExperimentVerdicts {
  if (!telemetry.length) return verdicts;
  const failed = new Set(telemetry.map((entry) => entry.caseId));
  // A repeated case's row is one repetition: only the execution whose telemetry failed fails.
  const failedExecutions = new Set(telemetry.map((entry) => entry.executionId));
  const cases = verdicts.summary.cases.map((item) =>
    (item.repetition ? failedExecutions.has(item.executionId ?? "") : failed.has(item.caseId))
      ? { ...item, state: "error" as const, passed: false }
      : item,
  );
  const totals = {
    cases: cases.length,
    passed: 0,
    failed: 0,
    error: 0,
    skipped: 0,
    pending: 0,
    notApplicable: verdicts.summary.totals.notApplicable,
  };
  for (const item of cases) totals[item.state]++;
  return { ...verdicts, summary: { cases, totals } };
}

/** Requests only the run's pinned model judges. Stable batches let an interrupted CLI resume
 * dispatch without creating a second paid job for the same scoring item and evaluator. */
export async function dispatchPinnedJudges(
  client: Pick<EvaluationClient, "getExperiment" | "listEvaluationItems" | "createJudgeJobs">,
  experimentId: string,
  subjectIds: string[],
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  const experiment = await client.getExperiment(experimentId);
  const run = experiment.evaluation;
  const scorerVersionIds = [
    ...new Set(
      run.scorerVersions
        .filter((version) => version.definition.kind === "llm_judge")
        .map((version) => version.id),
    ),
  ].sort();
  if (!scorerVersionIds.length) return 0;
  const subjects = new Set(subjectIds);
  const items = new Set<string>();
  let after: string | undefined;
  do {
    signal?.throwIfAborted();
    const page = await client.listEvaluationItems(run.id, { after });
    for (const item of page.items)
      if (item.hasOutput && subjects.has(item.subjectId)) items.add(item.id);
    after = page.nextCursor ?? undefined;
  } while (after);
  if (!items.size) return 0;
  let count = 0;
  let jobs: { evaluationItemId: string; scorerVersionId: string }[] = [];
  const dispatch = async () => {
    signal?.throwIfAborted();
    try {
      // Admission belongs to the server: an accepted keyed request must remain replayable
      // even if the project's budget is disabled before its acknowledgement reaches us.
      await client.createJudgeJobs(run.id, {
        idempotencyKey: `cli-judges-${digest({ runId: run.id, jobs })}`,
        jobs,
      });
    } catch (error) {
      if (error instanceof HueApiError && error.status === 402)
        throw new Error(
          "Hosted judges are unavailable for this project; check its judge budget in Hue",
          { cause: error },
        );
      throw error;
    }
    count += jobs.length;
    jobs = [];
  };
  for (const evaluationItemId of [...items].sort()) {
    for (const scorerVersionId of scorerVersionIds) {
      jobs.push({ evaluationItemId, scorerVersionId });
      if (jobs.length === 100) await dispatch();
    }
  }
  if (jobs.length) await dispatch();
  return count;
}

interface UploadedRun {
  experimentId: string;
  subjectIds: string[];
  runUrl: string;
  extra?: Record<string, JsonValue>;
  telemetryNotAccepted?: TelemetryNotAccepted[];
}
interface PendingJudgeDispatch {
  selectionDigest: string;
  run: UploadedRun;
  completion: { kind: "attempt" } | { kind: "worker"; runId: string; workerId: string };
}
interface JudgeCheckpoint {
  store: CheckpointStore;
  selectionDigest: string;
  source: {
    directory: string;
    identity: {
      kind: RunKind | "local-agent-worker";
      projectId: string;
      baseUrl: string;
      agent?: { key: string; revision: string };
    };
  };
}

/** Keep the judge lock through execution so an opt-out cannot race a pending dispatch. */
async function acquireJudgeCheckpoint(
  directory: string,
  projectId: string,
  baseUrl: string,
  enabled: boolean,
): Promise<CheckpointStore> {
  const store = await CheckpointStore.acquire(
    checkpointPath(directory, ["judge-dispatch", "judge checkpoint"]),
    { kind: "cli-judge-dispatch", projectId, baseUrl },
  );
  try {
    if (!enabled && (await store.read<PendingJudgeDispatch>("pending")))
      throw new Error(
        "Recover the pending hosted checks with the original flags before using --no-judges or --no-output",
      );
    return store;
  } catch (error) {
    await store.release();
    throw error;
  }
}

/** Durable handoff before the original attempt marker or queue acknowledgement. */
async function checkpointJudges(
  judging: JudgeCheckpoint,
  run: UploadedRun,
  completion: PendingJudgeDispatch["completion"],
): Promise<void> {
  await judging.store.write("pending", {
    selectionDigest: judging.selectionDigest,
    run: {
      experimentId: run.experimentId,
      subjectIds: run.subjectIds,
      runUrl: run.runUrl,
      ...(run.extra ? { extra: run.extra } : {}),
      ...(run.telemetryNotAccepted ? { telemetryNotAccepted: run.telemetryNotAccepted } : {}),
    },
    completion,
  });
}

/** Finish the original handoff if the process stopped between the two durable writes. */
async function completeJudgeHandoff(
  client: EvaluationClient,
  judging: JudgeCheckpoint,
  pending: PendingJudgeDispatch,
): Promise<boolean> {
  const store = await CheckpointStore.acquire(judging.source.directory, judging.source.identity);
  try {
    if (pending.completion.kind === "worker") {
      try {
        await client.completeLocalAgentRun({
          runId: pending.completion.runId,
          workerId: pending.completion.workerId,
          state: "completed",
        });
      } catch (error) {
        // Released or cancelled work cannot be completed by this worker. Temporary failures
        // still throw, leaving the durable handoff available for the unchanged command.
        if (error instanceof HueApiError && error.status === 409) return false;
        throw error;
      }
    } else {
      const attempt = await store.read<{ experimentId?: string; stage: string }>("active-attempt");
      if (!attempt || attempt.experimentId !== pending.run.experimentId)
        throw new Error("Hosted judge checkpoint does not match the uploaded attempt");
      if (attempt.stage !== "completed")
        await store.write("active-attempt", { ...attempt, stage: "completed" });
    }
    return true;
  } finally {
    await store.release();
  }
}

/** Discards only the matching terminal worker claim; a retry retains its handoff. */
async function discardWorkerJudgeHandoff(judging: JudgeCheckpoint, runId: string): Promise<void> {
  const pending = await judging.store.read<PendingJudgeDispatch>("pending");
  if (pending?.completion.kind === "worker" && pending.completion.runId === runId)
    await judging.store.write("pending", null);
}

async function requestRunJudges(
  client: EvaluationClient,
  run: UploadedRun,
  output: Output,
  signal: AbortSignal,
  judging: JudgeCheckpoint,
): Promise<void> {
  const count = await dispatchPinnedJudges(client, run.experimentId, run.subjectIds, signal);
  await judging.store.write("pending", null);
  if (count) output.log(`Requested ${count} hosted judge check${count === 1 ? "" : "s"}.`);
}

/** Dispatch failures retain the handoff; reading verdicts does not dispatch again. */
async function reportVerdicts(
  client: EvaluationClient,
  values: ReturnType<typeof parse>["values"],
  run: UploadedRun,
  baselineId: string | undefined,
  output: Output,
  signal: AbortSignal,
  judging?: JudgeCheckpoint,
): Promise<number> {
  if (values.judges) {
    if (!judging) throw new Error("Hosted judge recovery checkpoint is unavailable");
    await requestRunJudges(client, run, output, signal, judging);
  }
  return readAndReportVerdicts(client, values, run, baselineId, output, signal);
}

/** Waits for Hue's verdicts, prints them and returns the exit code. */
async function readAndReportVerdicts(
  client: EvaluationClient,
  values: ReturnType<typeof parse>["values"],
  run: UploadedRun,
  baselineId: string | undefined,
  output: Output,
  signal: AbortSignal,
): Promise<number> {
  const wait = integer("wait", values.wait, 300, 0, 86_400);
  const { minPassRate } = repeatOptions(values);
  output.log("Waiting for Hue checks...");
  const verdicts = withTelemetryFailures(
    await collectExperimentVerdicts(client, {
      experimentId: run.experimentId,
      subjectIds: run.subjectIds,
      timeoutMillis: wait * 1000,
      signal,
    }),
    run.telemetryNotAccepted,
  );
  // The wait returns its partial state on abort rather than throwing, so Ctrl+C here must not
  // fall through to a baseline read and a verdict table that nobody asked to finish.
  if (signal.aborted) {
    process.stderr.write(
      `Interrupted. The cases already finished and Hue is still checking them; open ${run.runUrl} instead of rerunning.\n`,
    );
    return 130;
  }
  // A run that repeats its cases is read per case: its passes over repetitions.
  const repeated = verdicts.repetitions
    ? repeatedCases(verdicts.summary.cases, minPassRate)
    : undefined;
  let baseline:
    | { experimentId: string; comparison: VerdictComparison | RateComparison }
    | undefined;
  if (baselineId) {
    const previous = await collectExperimentVerdicts(client, {
      experimentId: baselineId,
      timeoutMillis: 0,
    });
    baseline = {
      experimentId: baselineId,
      comparison:
        verdicts.repetitions || previous.repetitions
          ? compareRates(
              repeatedCases(verdicts.summary.cases, minPassRate),
              repeatedCases(previous.summary.cases, minPassRate),
            )
          : compareVerdicts(verdicts.summary, previous.summary),
    };
  }
  if (values.json && repeated) {
    const replies = await caseReplies(
      client,
      verdicts.summary.cases.map((row) => ({ caseId: replyKey(row), subjectId: row.subjectId })),
      signal,
    );
    if (replies.unavailable.size)
      output.error(
        `Warning: Hue did not return the stored reply of ${replies.unavailable.size} ${replies.unavailable.size === 1 ? "execution" : "executions"}; they carry "replyUnavailable": true.`,
      );
    process.stdout.write(
      `${JSON.stringify(toRepeatJson(verdicts, repeated, minPassRate, run.runUrl, baseline, run.extra, run.telemetryNotAccepted, replies))}\n`,
    );
  } else if (values.json) {
    const replies = await caseReplies(client, verdicts.summary.cases, signal);
    if (replies.unavailable.size)
      output.error(
        `Warning: Hue did not return the stored reply of ${replies.unavailable.size} ${replies.unavailable.size === 1 ? "case" : "cases"}; they carry "replyUnavailable": true.`,
      );
    process.stdout.write(
      `${JSON.stringify(toJson(verdicts, run.runUrl, baseline, run.extra, run.telemetryNotAccepted, replies))}\n`,
    );
  } else {
    if (repeated) renderRepeatTable(verdicts, repeated, minPassRate, output);
    else renderTable(verdicts, output);
    if (baseline) renderComparison(baseline.experimentId, baseline.comparison, output);
    output.log(`Run: ${run.runUrl}`);
    output.log(`Run id: ${verdicts.experimentId} (MCP get_run, list_run_items)`);
    output.log(`Scoring run id: ${verdicts.runId}`);
  }
  const totals = verdicts.summary.totals;
  if (run.telemetryNotAccepted?.length) return 1;
  if (repeated)
    return verdicts.results.complete && repeated.length && repeated.every((item) => item.passed)
      ? 0
      : 1;
  return verdicts.results.complete && totals.cases > 0 && totals.passed === totals.cases ? 0 : 1;
}

/** A run Hue refused to create with HTTP 400 while asked to repeat its cases: a deployment that
 * predates repetitions refuses the field. Any other error passes through unchanged. */
function unsupportedRepeat(error: unknown, repeat: number): unknown {
  return repeat > 1 && error instanceof HueApiError && error.status === 400
    ? new Error("This Hue server does not support --repeat")
    : error;
}

function parseBaseline(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = parseScenarioSelector(value, ["runs", "experiments"]);
  if (parsed.kind !== "id")
    throw new UsageError("--baseline must be an experiment ID or its Hue URL");
  return parsed.id;
}

interface Agents {
  simulation: EvalAdapter;
  direct: DirectEvalAdapter;
}

async function runOnce(
  values: ReturnType<typeof parse>["values"],
  connection: Connection,
  agents: Agents,
  agent: { key: string; revision: string },
  hue: HueClient,
  output: Output,
  signal: AbortSignal,
  closer: RunCloser | undefined,
): Promise<number> {
  const client = new EvaluationClient(connection);
  const concurrency = integer("concurrency", values.concurrency, 20, 1, Number.MAX_SAFE_INTEGER);
  const baselineId = parseBaseline(values.baseline);
  const mode = parseMode(values.mode);
  integer("wait", values.wait, 300, 0, 86_400);
  const { repeat } = repeatOptions(values);
  const pins = await resolveSelection(client, values, output);
  const selection = await inspectSelection(client, pins, mode);
  if (values.check) return checkRun(client, values, pins, selection, agent, output);
  if (selection.refusal) {
    output.error(selection.refusal);
    return 1;
  }
  if (!pins.saved) {
    if (!values["save-version"]) {
      output.error(
        `The ${pins.scenarioId ? "case" : "eval set"} "${pins.name}" points at an unsaved version. Choose "Save eval-set version" in Hue, or pass --save-version to freeze it now, then rerun.`,
      );
      return 1;
    }
    const frozen = await client.freezeDatasetVersion(pins.datasetVersionId, pins.revision);
    output.log(`Saved "${pins.name}" version ${frozen.version}.`);
  }
  const runName = values.name ?? defaultRunName(agent);
  const project = await client.checkConnection();
  // Each kind of run has its own checkpoint directory and identity: a mixed run never resumes
  // from, or is resumed by, a direct or simulation run's checkpoint.
  const checkpointDirectory = await prepareCheckpointDirectory(
    values["checkpoint-dir"],
    agent.key,
    project.id,
    selection.kind,
  );
  const judgeStore = await acquireJudgeCheckpoint(
    checkpointDirectory,
    project.id,
    connection.baseUrl,
    values.judges === true,
  );
  const judging: JudgeCheckpoint | undefined = values.judges
    ? {
        store: judgeStore,
        selectionDigest: digest({
          datasetVersionId: pins.datasetVersionId,
          scorerVersionIds: [...pins.scorerVersionIds].sort(),
          agent,
          ...(pins.caseIds ? { caseIds: [...pins.caseIds].sort() } : {}),
          ...(repeat > 1 ? { repeat } : {}),
        }),
        source: {
          directory: checkpointDirectory,
          identity: {
            kind: selection.kind,
            projectId: project.id,
            baseUrl: connection.baseUrl,
          },
        },
      }
    : undefined;
  try {
    const pending = await judging?.store.read<PendingJudgeDispatch>("pending");
    if (pending) {
      if (pending.selectionDigest !== judging!.selectionDigest)
        throw new Error(
          "Recover the pending judge dispatch with the unchanged command or use another --checkpoint-dir",
        );
      output.log(`Resuming hosted checks: ${pending.run.runUrl}`);
      await completeJudgeHandoff(client, judging!, pending);
      return await reportVerdicts(client, values, pending.run, baselineId, output, signal, judging);
    }
    if (selection.kind !== "simulation")
      return await runExperimentAttempt(
        {
          kind: selection.kind,
          client,
          values,
          pins,
          runName,
          projectId: project.id,
          agent,
          agents,
          hue,
          output,
          signal,
          concurrency,
          repeat,
          baselineId,
          judging,
          checkpointDirectory,
          closer,
        },
        connection,
      );
    const environmentClient = createEnvironmentClient(connection);
    const caseKeys = new Map<string, string>();
    let runUrl = "";
    const telemetry = telemetryReporter(output);
    let report: SimulationReport;
    try {
      report = await runSimulation({
        client,
        environmentClient,
        hue,
        checkpointDirectory,
        definition: {
          kind: "pins",
          datasetVersionId: pins.datasetVersionId,
          scorerVersionIds: pins.scorerVersionIds,
          ...(pins.caseIds ? { caseIds: pins.caseIds } : {}),
          ...(repeat > 1 ? { repetitions: repeat } : {}),
        },
        runName,
        // Outputs, error messages and explanations are stored unless opted out; --content governs
        // only the telemetry.
        persistResultContent: !values["no-output"],
        traceEvidence: { mode: "required" },
        // A case whose telemetry Hue did not accept fails instead of staying started.
        traceNotAccepted: traceNotAcceptedPolicy(values["trace-not-accepted"]),
        onTelemetryNotAccepted: telemetry.report,
        concurrency,
        agentRevision: agent.revision,
        // The CLI adapts to whatever the deployment serves; the library warning is for code that
        // still reads the legacy capability itself.
        deprecationWarnings: false,
        signal,
        target: closer
          ? (inputs, context) =>
              closer.agent(context.executionId, () => agents.simulation(inputs, context))
          : agents.simulation,
        ...(judging
          ? {
              onUploaded: (report: SimulationReport) =>
                checkpointJudges(judging, report, { kind: "attempt" }),
            }
          : {}),
        async onProgress(event: SimulationProgress) {
          if (event.type === "run_created") {
            runUrl = event.runUrl;
            closer?.created(event.experimentId, event.runUrl, repeat);
            output.log(`Run: ${event.runUrl}`);
            output.log(`Run id: ${event.experimentId} (MCP get_run, list_run_items)`);
            try {
              let after: string | undefined;
              do {
                const page = await client.listExperimentItems(event.experimentId, { after });
                for (const item of page.items) caseKeys.set(item.id, item.externalKey);
                after = page.nextCursor ?? undefined;
              } while (after);
            } catch {
              // Progress labels fall back to case IDs; the run itself is unaffected.
            }
            return;
          }
          const key = caseKeys.get(event.caseId) ?? event.caseId;
          const label = event.repetition ? `${key} #${event.repetition}` : key;
          if (event.type === "world_preparing") {
            if (preparingLogged(event.caseId))
              output.log(`[${label}] waiting for World preparation`);
            return;
          }
          if (event.type === "world_created" || event.type === "world_sealed")
            closer?.world(
              event.executionId,
              event.type === "world_created" ? event.environmentRunId : undefined,
            );
          if (event.type === "world_created") output.log(`[${label}] world created`);
          else if (event.type === "target_started") output.log(`[${label}] agent started`);
          else if (event.type === "world_sealed") output.log(`[${label}] world sealed`);
          else if (event.type === "attempt_prepared")
            output.log(`[${label}] attempt prepared: ${event.status}`);
        },
      });
    } catch (error) {
      closer?.settled();
      // A closed run is not resumed: the same command starts a new one.
      const closed = await closer?.closing;
      if (closed)
        await closeAttempt(
          checkpointDirectory,
          { kind: "simulation", projectId: project.id, baseUrl: client.baseUrl },
          closed.id,
        );
      if (!runUrl) throw unsupportedRepeat(error, repeat);
      throw error;
    }
    closer?.settled(true);
    telemetry.rest(report.telemetryNotAccepted);
    return await reportVerdicts(
      client,
      values,
      {
        experimentId: report.experimentId,
        subjectIds: report.subjectIds,
        runUrl: runUrl || report.runUrl,
        telemetryNotAccepted: report.telemetryNotAccepted,
      },
      baselineId,
      output,
      signal,
      judging,
    );
  } finally {
    await judgeStore.release();
  }
}

/**
 * `--check`: everything a one-shot run resolves before it creates anything (the key's project,
 * the selection, the case kind and the agent), printed with the command that would start it.
 * Nothing is created, frozen or checkpointed.
 */
async function checkRun(
  client: EvaluationClient,
  values: ReturnType<typeof parse>["values"],
  pins: Selection,
  selection: Awaited<ReturnType<typeof inspectSelection>>,
  agent: { key: string; revision: string },
  output: Output,
): Promise<number> {
  const project = await client.checkConnection();
  for (const id of pins.scorerVersionIds) {
    const found = await client.getScorerVersion(id).then(
      () => true,
      (error: unknown) => {
        if (error instanceof HueApiError && (error.status === 404 || error.status === 403))
          return false;
        throw error;
      },
    );
    if (!found) {
      output.error(`Evaluator version ${id} was not found in project "${project.name}".`);
      return 1;
    }
  }
  const { kind, cases, worldCases, refusal } = selection;
  const { repeat } = repeatOptions(values);
  const unsaved = !pins.saved && !values["save-version"];
  // What each kind of run gives its cases: a direct run gives no case a world, a simulation
  // run gives every case one (and is refused over cases that pin none), a mixed run gives one
  // to each case that pins one.
  const check = {
    ok: !unsaved && !refusal,
    project: { id: project.id, name: project.name },
    selection: {
      kind: pins.scenarioId ? "case" : "eval_set",
      name: pins.name,
      datasetVersionId: pins.datasetVersionId,
      saved: pins.saved,
      cases,
      evaluators: pins.scorerVersionIds.length,
      evaluatorVersionIds: pins.scorerVersionIds,
      ...(pins.caseKeys ? { only: pins.caseKeys } : {}),
    },
    // What each evaluator the selected cases need is, when Hue lists them.
    ...(pins.needed ? { needed: pins.needed } : {}),
    mode: kind,
    worldCases: kind === "direct" ? 0 : worldCases,
    directCases: kind === "direct" ? cases : cases - worldCases,
    ...(repeat > 1 ? { repetitions: repeat, executions: cases * repeat } : {}),
    agent: { key: agent.key, revision: agent.revision, concurrency: values.concurrency ?? "20" },
  };
  if (values.json) process.stdout.write(`${JSON.stringify({ check })}\n`);
  else {
    output.log(`Project: ${project.name} (${project.id})`);
    output.log(
      `Selection: ${check.selection.kind === "case" ? "case" : "eval set"} "${pins.name}", ${cases} ${cases === 1 ? "case" : "cases"}, ${pins.scorerVersionIds.length} ${pins.scorerVersionIds.length === 1 ? "evaluator" : "evaluators"}`,
    );
    if (pins.caseKeys) output.log(`Only: ${pins.caseKeys.join(", ")}`);
    const worlds = `${worldCases} ${worldCases === 1 ? "case gets" : "cases get"} a fresh world, reached through the HUE_SIM_*_URL mirrors and HUE_WORLD_TOKEN`;
    output.log(
      kind === "direct"
        ? "Mode: direct; the agent answers without a simulated world or app mirrors"
        : kind === "simulation"
          ? `Mode: simulation; ${worlds}`
          : `Mode: mixed; ${worlds}, and ${check.directCases} ${check.directCases === 1 ? "case answers" : "cases answer"} without one`,
    );
    if (repeat > 1)
      output.log(
        `Repetitions: ${repeat}; ${cases} ${cases === 1 ? "case" : "cases"} × ${repeat} = ${cases * repeat} executions${worldCases && kind !== "direct" ? ", each world case in a fresh world every time" : ""}`,
      );
    output.log(`Agent: ${agent.key} @ ${agent.revision}`);
  }
  if (refusal) {
    output.error(refusal);
    return 1;
  }
  if (unsaved) {
    output.error(
      `The ${pins.scenarioId ? "case" : "eval set"} "${pins.name}" points at an unsaved version; add --save-version to freeze it when the run starts.`,
    );
    return 1;
  }
  output.log(
    "Check passed. Nothing was created; run the same command without --check to start one run.",
  );
  return 0;
}

/** Resumable one-shot attempt: the created experiment is finished before a new one starts. */
interface ExperimentAttempt {
  /** Digest of the selection: dataset version, scorer pins and experiment configuration. */
  selectionDigest: string;
  /** Stable experiment-creation key; a resumed attempt never creates a second experiment. */
  idempotencyKey: string;
  stage: "preparing" | "running" | "completed";
  experimentId?: string;
}

/**
 * One ordinary experiment through `runExperiment`, for a direct run and for a mixed one. A
 * direct run's agent receives the case's pinned files and returns generated documents. A mixed
 * run routes each case by its pin: a case pinning no world goes to the direct adapter, a case
 * pinning one gets a fresh world through the environment target and the simulation adapter, as
 * a simulation run gives it. Code evaluators pinned to the run stay deferred for Hue's executor
 * (`deferUnboundLocalScorers`), so no evaluator source runs on this machine. The attempt is
 * checkpointed as in simulation mode, under the run kind's own identity: rerunning the same
 * selection resumes the saved experiment without invoking the agent again for its finished
 * cases.
 */
async function runExperimentAttempt(
  run: {
    kind: "direct" | "mixed";
    client: EvaluationClient;
    values: ReturnType<typeof parse>["values"];
    pins: Selection;
    runName: string;
    projectId: string;
    agent: { key: string; revision: string };
    agents: Agents;
    hue: HueClient;
    output: Output;
    signal: AbortSignal;
    concurrency: number;
    repeat: number;
    baselineId: string | undefined;
    judging?: JudgeCheckpoint;
    checkpointDirectory: string;
    closer: RunCloser | undefined;
  },
  connection: Connection,
): Promise<number> {
  const { client, kind, values, pins, output, signal, closer } = run;
  const config = { agentKey: run.agent.key, agentRevision: run.agent.revision };
  const store = await CheckpointStore.acquire(run.checkpointDirectory, {
    kind,
    projectId: run.projectId,
    baseUrl: connection.baseUrl,
  });
  // Only a mixed run creates worlds; its world cases reach Hue through the environment client.
  const environmentClient = kind === "mixed" ? createEnvironmentClient(connection) : undefined;
  let experimentId = "";
  let runUrl = "";
  let report: RunnerReport;
  const telemetry = telemetryReporter(output);
  try {
    const selectionDigest = digest({
      datasetVersionId: pins.datasetVersionId,
      scorerVersionIds: [...pins.scorerVersionIds].sort(),
      config,
      ...(pins.caseIds ? { caseIds: [...pins.caseIds].sort() } : {}),
      ...(run.repeat > 1 ? { repeat: run.repeat } : {}),
    });
    let attempt = await store.read<ExperimentAttempt>("active-attempt");
    if (attempt && attempt.stage !== "completed" && attempt.selectionDigest !== selectionDigest)
      throw new Error(
        `Recover the unfinished ${kind} run before running a changed selection: run the unchanged command again to finish it, or pass another --checkpoint-dir`,
      );
    if (!attempt || attempt.stage === "completed") {
      attempt = { selectionDigest, idempotencyKey: randomUUID(), stage: "preparing" };
      await store.write("active-attempt", attempt);
    }
    if (!attempt.experimentId) {
      const experiment = await client
        .createExperiment({
          idempotencyKey: attempt.idempotencyKey,
          name: run.runName.slice(0, 100),
          datasetVersionId: pins.datasetVersionId,
          scorerVersionIds: pins.scorerVersionIds,
          config,
          ...(pins.caseIds ? { caseIds: pins.caseIds } : {}),
          ...(run.repeat > 1 ? { repetitions: run.repeat } : {}),
        })
        .catch(async (error: unknown) => {
          const unsupported = unsupportedRepeat(error, run.repeat);
          // Hue refused to create the run, so there is nothing to resume: the same command
          // without --repeat starts afresh.
          if (unsupported !== error) {
            attempt!.stage = "completed";
            await store.write("active-attempt", attempt);
          }
          throw unsupported;
        });
      attempt.experimentId = experiment.id;
      attempt.stage = "running";
      await store.write("active-attempt", attempt);
    }
    experimentId = attempt.experimentId;
    runUrl = new URL(`/runs/${experimentId}`, connection.baseUrl).toString();
    closer?.created(experimentId, runUrl, run.repeat);
    output.log(`Run: ${runUrl}`);
    output.log(`Run id: ${experimentId} (MCP get_run, list_run_items)`);
    // Each agent call is recorded, so an interrupted run's close knows which cases the runner
    // still saves an outcome for.
    const track = async <T>(executionId: string, call: () => T | Promise<T>): Promise<T> =>
      closer ? closer.agent(executionId, call) : call();
    try {
      report = await runExperiment({
        client,
        hue: run.hue,
        experimentId,
        checkpointDirectory: checkpointPath(store.directory, [experimentId, "experiment id"]),
        // Outputs, error messages and explanations are stored unless opted out; --content governs
        // only the telemetry.
        persistResultContent: !values["no-output"],
        traceEvidence: { mode: "required" },
        traceNotAccepted: traceNotAcceptedPolicy(values["trace-not-accepted"]),
        onTelemetryNotAccepted: telemetry.report,
        concurrency: run.concurrency,
        signal,
        scorers: [],
        deferUnboundLocalScorers: true,
        environmentEvidence: "when_pinned",
        async target(inputs, context) {
          if (signal.aborted) throw new TargetCancelledError();
          const label =
            context.repetitions > 1
              ? `${context.item.externalKey} #${context.repetition}`
              : context.item.externalKey;
          if (environmentClient && pinsWorld(context.item))
            return runEnvironmentTarget({
              client,
              environmentClient,
              hue: run.hue,
              inputs,
              context,
              agentRevision: run.agent.revision,
              // The CLI adapts to whatever the deployment serves; the library warning is for
              // code that still reads the legacy capability itself.
              deprecationWarnings: false,
              signal,
              onProgress(event) {
                if (event.type === "world_preparing") {
                  if (preparingLogged(context.item.id))
                    output.log(`[${label}] waiting for World preparation`);
                  return;
                }
                if (event.type === "world_created" || event.type === "world_sealed")
                  closer?.world(
                    context.executionId,
                    event.type === "world_created" ? event.environmentRunId : undefined,
                  );
                if (event.type === "world_created") output.log(`[${label}] world created`);
                else if (event.type === "target_started") output.log(`[${label}] agent started`);
                else if (event.type === "world_sealed") output.log(`[${label}] world sealed`);
                else if (event.type === "attempt_prepared")
                  output.log(`[${label}] attempt prepared: ${event.status}`);
              },
              target: (targetInputs, targetContext) =>
                track(targetContext.executionId, () =>
                  run.agents.simulation(
                    structuredClone(targetInputs),
                    simulationTargetContext(targetContext),
                  ),
                ),
            });
          output.log(`[${label}] agent started`);
          const result = await track(context.executionId, () =>
            run.agents.direct(inputs, {
              mode: "direct",
              config: structuredClone(context.config),
              item: {
                id: context.item.id,
                externalKey: context.item.externalKey,
              },
              executionId: context.executionId,
              trace: { traceId: context.span.traceId, spanId: context.span.spanId },
              files: structuredClone(context.files),
              outputDirectory: context.outputDirectory,
              signal,
            }),
          );
          const count =
            result instanceof TargetResult ? result.files.length : result === undefined ? 0 : null;
          output.log(
            `[${label}] ${count === null ? "answer returned" : `${count} file${count === 1 ? "" : "s"} produced`}`,
          );
          return result;
        },
      });
    } catch (error) {
      closer?.settled();
      // A closed run is not resumed: the same command starts a new one.
      if ((await closer?.closing)?.id === experimentId) {
        attempt.stage = "completed";
        await store.write("active-attempt", attempt);
      }
      throw error;
    }
    closer?.settled(true);
    if (run.judging)
      await checkpointJudges(
        run.judging,
        {
          experimentId,
          subjectIds: report.subjectIds,
          runUrl,
          extra: { mode: kind, deferredScorerVersionIds: report.deferredScorerVersionIds },
          telemetryNotAccepted: report.telemetryNotAccepted,
        },
        { kind: "attempt" },
      );
    attempt.stage = "completed";
    await store.write("active-attempt", attempt);
  } finally {
    await store.release();
  }
  if (report.deferredScorerVersionIds.length)
    output.log(
      `${report.deferredScorerVersionIds.length} evaluator version${report.deferredScorerVersionIds.length === 1 ? "" : "s"} left to Hue's executor`,
    );
  telemetry.rest(report.telemetryNotAccepted);
  return reportVerdicts(
    client,
    values,
    {
      experimentId,
      subjectIds: report.subjectIds,
      runUrl,
      extra: { mode: kind, deferredScorerVersionIds: report.deferredScorerVersionIds },
      telemetryNotAccepted: report.telemetryNotAccepted,
    },
    run.baselineId,
    output,
    signal,
    run.judging,
  );
}

async function runWorker(
  values: ReturnType<typeof parse>["values"],
  connection: Connection,
  agents: Agents,
  agent: { key: string; name: string; revision: string },
  hue: HueClient,
  output: Output,
  signal: AbortSignal,
): Promise<number> {
  const client = new ObservedClient(connection);
  const environmentClient = createEnvironmentClient(connection);
  const wait = integer("wait", values.wait, 300, 0, 86_400);
  const concurrency = integer("concurrency", values.concurrency, 20, 1, Number.MAX_SAFE_INTEGER);
  let maxRuns =
    values["max-runs"] === undefined
      ? undefined
      : integer("max-runs", values["max-runs"], 1, 1, 1_000_000);
  const project = await client.checkConnection();
  const checkpointDirectory = await prepareCheckpointDirectory(
    values["checkpoint-dir"],
    agent.key,
    project.id,
    "worker",
    slug(agent.revision) || "dev",
  );
  const judgeStore = await acquireJudgeCheckpoint(
    checkpointDirectory,
    project.id,
    connection.baseUrl,
    values.judges === true,
  );
  const judging: JudgeCheckpoint | undefined = values.judges
    ? {
        store: judgeStore,
        selectionDigest: digest(agent),
        source: {
          directory: checkpointDirectory,
          identity: {
            kind: "local-agent-worker",
            projectId: project.id,
            baseUrl: connection.baseUrl,
            agent: { key: agent.key, revision: agent.revision },
          },
        },
      }
    : undefined;
  const reportJudgedRun = async (run: UploadedRun) => {
    if (!judging) throw new Error("Hosted judge recovery checkpoint is unavailable");
    await requestRunJudges(client, run, output, signal, judging);
    try {
      await readAndReportVerdicts(client, values, run, undefined, output, signal);
    } catch (error) {
      output.error(`Unable to read verdicts: ${explain(error)}`);
    }
  };
  try {
    const pending = await judging?.store.read<PendingJudgeDispatch>("pending");
    if (pending) {
      if (pending.selectionDigest !== judging!.selectionDigest)
        throw new Error(
          "Recover the pending judge dispatch with the unchanged command or use another --checkpoint-dir",
        );
      output.log(`Resuming hosted checks: ${pending.run.runUrl}`);
      if (await completeJudgeHandoff(client, judging!, pending)) {
        await reportJudgedRun(pending.run);
      } else if (pending.completion.kind === "worker") {
        await discardWorkerJudgeHandoff(judging!, pending.completion.runId);
        output.error(`Run ${pending.completion.runId} was released or cancelled in Hue`);
      }
      if (signal.aborted) return 130;
      if (maxRuns !== undefined && --maxRuns === 0) return 0;
    }
    let current: LocalAgentClaim | undefined;
    client.onRegistered = (registered) => {
      output.log(
        `Registered agent ${registered.key} (revision ${registered.revision}) with ${connection.baseUrl}; waiting for runs launched from Hue${maxRuns ? ` (stops after ${maxRuns})` : " (Ctrl+C to stop)"}`,
      );
    };
    client.onClaimed = (claim) => {
      current = claim;
      output.log(
        `Claimed run ${claim.runId}: ${new URL(`/runs/${claim.experimentId}`, connection.baseUrl).toString()}`,
      );
    };
    const telemetry = telemetryReporter(output);
    // A command can use the same stdin contract for both case kinds. Existing adapter files
    // may require a world, so their direct context remains an explicit capability opt-in.
    const direct = values.command !== undefined || values.capability?.includes("direct:v1");
    await runLocalAgent({
      client,
      environmentClient,
      hue,
      checkpointDirectory,
      agent: {
        key: agent.key,
        name: agent.name,
        revision: agent.revision,
        capabilities: ["environment:v1", "world-model-reference:v1", ...(values.capability ?? [])],
      },
      scorers: [],
      concurrency,
      traceNotAccepted: traceNotAcceptedPolicy(values["trace-not-accepted"]),
      onTelemetryNotAccepted: telemetry.report,
      deprecationWarnings: false,
      signal,
      ...(maxRuns === undefined ? {} : { maxRuns }),
      onPollError(error) {
        output.error(`Hue did not answer the poll (${explain(error)}); polling again`);
      },
      async onRunFailed(failure) {
        if (judging && failure.outcome !== "retry")
          await discardWorkerJudgeHandoff(judging, failure.runId);
        const run = `Run ${failure.runId}`;
        if (failure.outcome === "retry") {
          const waitMillis = failure.waitMillis ?? 0;
          output.error(
            `${run} attempt ${failure.attempt} failed (${explain(failure.error)}); resuming in ${Math.round(waitMillis / 1000)} s`,
          );
        } else if (failure.outcome === "attention")
          output.error(
            `${run} needs attention (${explain(failure.error)}); requeue or cancel it from its run page`,
          );
        else
          output.error(`${run} was released or cancelled in Hue; its outcome here is not recorded`);
      },
      target(inputs, tools: Record<string, EnvironmentTool>, context) {
        output.log(`[${context.item.externalKey}] agent started`);
        return agents.simulation(inputs, {
          config: context.config,
          item: context.item,
          executionId: context.executionId,
          environmentRunId: context.environmentRunId,
          tools,
          ...(context.world ? { world: context.world } : {}),
          ...(context.mcp ? { mcp: context.mcp } : {}),
          ...(context.connectionBundle ? { connectionBundle: context.connectionBundle } : {}),
          files: context.files,
          outputDirectory: context.outputDirectory,
          // The case's own signal: the worker stopping, or the world's deadline passing, both
          // end a command that would otherwise keep running past its timed-out case.
          signal: context.signal ?? signal,
        });
      },
      ...(direct
        ? {
            directTarget(inputs: JsonValue, context: LocalAgentDirectContext) {
              output.log(`[${context.item.externalKey}] agent started`);
              return agents.direct(inputs, {
                mode: "direct",
                config: context.config,
                item: context.item,
                executionId: context.executionId,
                trace: context.trace,
                files: context.files,
                outputDirectory: context.outputDirectory,
                signal: context.signal ?? signal,
              });
            },
          }
        : {}),
      ...(judging
        ? {
            onUploaded: (report: RunnerReport, claim: LocalAgentClaim & { workerId: string }) =>
              checkpointJudges(
                judging,
                {
                  experimentId: claim.experimentId,
                  subjectIds: report.subjectIds,
                  runUrl: new URL(`/runs/${claim.experimentId}`, connection.baseUrl).toString(),
                  telemetryNotAccepted: report.telemetryNotAccepted,
                },
                { kind: "worker", runId: claim.runId, workerId: claim.workerId },
              ),
          }
        : {}),
      async onCompleted(report) {
        output.log(
          `Run ${report.runId} completed: ${report.subjectIds.length} case${report.subjectIds.length === 1 ? "" : "s"}`,
        );
        telemetry.rest(report.telemetryNotAccepted);
        if (!current) return;
        if (values.judges) {
          await reportJudgedRun({
            experimentId: current.experimentId,
            subjectIds: report.subjectIds,
            runUrl: new URL(`/runs/${current.experimentId}`, connection.baseUrl).toString(),
            telemetryNotAccepted: report.telemetryNotAccepted,
          });
          return;
        }
        try {
          output.log("Waiting for Hue checks...");
          const verdicts = withTelemetryFailures(
            await collectExperimentVerdicts(client, {
              experimentId: current.experimentId,
              subjectIds: report.subjectIds,
              timeoutMillis: wait * 1000,
              signal,
            }),
            report.telemetryNotAccepted,
          );
          if (signal.aborted) return;
          if (values.json) {
            const replies = await caseReplies(client, verdicts.summary.cases, signal);
            process.stdout.write(
              `${JSON.stringify(toJson(verdicts, new URL(`/runs/${current.experimentId}`, connection.baseUrl).toString(), undefined, {}, report.telemetryNotAccepted, replies))}\n`,
            );
          } else renderTable(verdicts, output);
        } catch (error) {
          output.error(`Unable to read verdicts: ${explain(error)}`);
        }
      },
    });
    if (signal.aborted) {
      process.stderr.write("Interrupted.\n");
      return 130;
    }
    return 0;
  } finally {
    await judgeStore.release();
  }
}

/**
 * `hue eval`: runs a local adapter or command against a Scenario or eval set through
 * `runSimulation`, or registers it as an outbound worker through `runLocalAgent`.
 * Returns the process exit code.
 */
export async function runEvalCommand(argv: string[]): Promise<number> {
  if (argv[0] === "status" || argv.includes("--ci") || argv.includes("--config"))
    return runCiEvalCommand(argv, executeCiRun);
  const secrets: string[] = [];
  const controller = new AbortController();
  let firstInterrupt = 0;
  /** Tracks the one-shot run for what an interrupt prints and, under `--on-interrupt cancel`, the
   * default, closes the run the first interrupt stops. */
  let closer: RunCloser | undefined;
  let forcedAt: number | undefined;
  let reported = false;
  let hue: HueClient | undefined;
  let json = false;
  let worker = false;
  /** What an interrupt prints once the runner and any close have stopped: the closed run, a run
   * left open, or no run at all (none created yet, or one the runner finished itself). */
  const interruptedMessage = (closed: ClosedRun | undefined) =>
    worker
      ? "Interrupted.\n"
      : closed
        ? closedMessage(closed)
        : closer?.open
          ? OPEN_RUN_MESSAGE
          : "Interrupted.\n";
  // The first interrupt stops the agents within their grace; a repeated one kills their process
  // groups at once and exits, so no agent is left running with its world token. `npm run` and
  // `npx` forward the terminal's SIGINT a moment after the terminal delivers it, so a repeat
  // within 50 ms is the same Ctrl+C.
  const interrupt = () => {
    if (!controller.signal.aborted) {
      firstInterrupt = performance.now();
      if (closer?.closes)
        process.stderr.write(
          "Cancelling unfinished cases and closing the run; press Ctrl+C again to force.\n",
        );
      else if (runningCommands.size)
        process.stderr.write("Stopping the agent; press Ctrl+C again to force.\n");
      controller.abort(new Error("Interrupted"));
      closer?.interrupt();
      return;
    }
    if (performance.now() - (forcedAt ?? firstInterrupt) < 50) return;
    // A further signal while a forced exit waits for the close exits at once.
    if (forcedAt !== undefined) process.exit(130);
    forcedAt = performance.now();
    for (const command of runningCommands) command.kill();
    // The exit cannot wait for the normal cleanup: remove the world cases' files, the MCP
    // configurations holding world tokens and the checkpoint locks now.
    runForcedExitCleanups();
    // A close underway gets at most two seconds more; the agents are already stopped.
    const closing = closer?.force();
    if (!closing) {
      process.stderr.write(reported ? "Interrupted.\n" : interruptedMessage(undefined));
      process.exit(130);
    }
    void closing.then((closed) => {
      process.stderr.write(reported ? "Interrupted.\n" : interruptedMessage(closed));
      process.exit(130);
    });
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const { values, positionals } = parse(argv);
    worker = values.worker;
    if (values.content && values["no-content"])
      throw new UsageError("Choose either --content or --no-content");
    if (values.judges && values["no-judges"])
      throw new UsageError("Choose either --judges or --no-judges");
    if (values.judges && values["no-output"])
      throw new UsageError("--judges requires stored case outputs; remove --no-output");
    values.judges = !values["no-judges"] && !values["no-output"];
    // A usage error before anything is prepared or created: no run is left to recover from it.
    traceNotAcceptedPolicy(values["trace-not-accepted"]);
    if (values.worker && values["on-interrupt"] !== undefined)
      throw new UsageError("--on-interrupt applies to one-shot runs");
    if (values.worker && (values.repeat !== undefined || values["min-pass-rate"] !== undefined))
      throw new UsageError(
        "--repeat applies to one-shot runs; Hue sets a launched run's repetitions",
      );
    repeatOptions(values);
    const onInterrupt = interruptPolicy(values["on-interrupt"]);
    const turns = turnsMode(values.turns);
    json = values.json;
    const output: Output = {
      log: (line) => (json ? process.stderr : process.stdout).write(`${line}\n`),
      error: (line) => process.stderr.write(`${line}\n`),
    };
    if (values.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    if (positionals.length > 1) throw new UsageError("Pass at most one adapter file");
    const adapterFile = positionals[0];
    if ((adapterFile ? 1 : 0) + (values.command ? 1 : 0) !== 1)
      throw new UsageError("Pass exactly one agent: an adapter file or --command");
    const count = (...items: (string | undefined)[]) =>
      items.filter((value) => value !== undefined).length;
    const caseSelections = count(values.case, values.scenario);
    const setSelections = count(values.set, values["dataset-version"]);
    if (values.worker && (caseSelections || setSelections || values.only?.length))
      throw new UsageError("--worker takes no selection; Hue chooses the run to execute");
    // `--case` inside `--set` runs that case of the set, as `--only` does.
    if (
      !values.worker &&
      (caseSelections > 1 || setSelections > 1 || caseSelections + setSelections === 0)
    )
      throw new UsageError(
        "Pass exactly one of --case, --set or --dataset-version; to run some cases of a set, add --only <case key or title>",
      );
    if (values.only?.length && !setSelections)
      throw new UsageError("--only applies to --set or --dataset-version");
    if (values["allow-missing-evaluators"] && !setSelections)
      throw new UsageError("--allow-missing-evaluators applies to --set or --dataset-version");
    let envFile: string | undefined;
    try {
      envFile = envFileArgument(values, process.cwd());
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
    // A key already in the environment keeps its own origin: the checkout's .env.hue is
    // consulted only when it has to supply the key, so it cannot point an inherited key elsewhere.
    if (envFile === undefined && !process.env.HUE_API_KEY && existsSync(DEFAULT_ENV_FILE))
      envFile = DEFAULT_ENV_FILE;
    if (envFile) {
      try {
        process.loadEnvFile(resolve(envFile));
      } catch (error) {
        throw new UsageError(
          `Unable to load ${envFile}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const apiKey = process.env.HUE_API_KEY?.trim();
    if (!apiKey)
      throw new UsageError(
        'HUE_API_KEY is required: a "Read and write" project key, set in the environment, ./.env.hue or an ignored --env-file',
      );
    secrets.push(apiKey);
    const baseUrl = values.origin ?? process.env.HUE_BASE_URL?.trim() ?? "https://app.hue.run";
    const connection: Connection = { apiKey, baseUrl };
    const timeout = integer("timeout", values.timeout, 600, 1, 86_400);
    const key = values["agent-key"] ?? (derivedAgentKey(adapterFile, values.command) || "agent");
    const agent = {
      key,
      name: values["agent-name"] ?? key,
      revision: values.revision ?? process.env.AGENT_REVISION?.trim() ?? gitRevision() ?? "dev",
    };
    if (values.worker && (values.mode || values["set-version"] || values.scorer?.length))
      throw new UsageError("--worker takes no selection; Hue chooses the run to execute");
    if (values.worker && values["no-output"])
      throw new UsageError(
        "--no-output applies to one-shot runs; a run launched from Hue always stores its outputs",
      );
    if (values.worker && values.check) throw new UsageError("--check applies to one-shot runs");
    if (!values.worker && values.capability?.length)
      throw new UsageError("--capability applies to --worker only");
    // An adapter file receives each case's inputs unchanged and drives a conversation itself.
    if (adapterFile && values.turns !== undefined)
      throw new UsageError("--turns applies to --command; an adapter file drives its own turns");
    const loaded = adapterFile ? await loadAdapter(adapterFile) : undefined;
    // One adapter module serves both case kinds; the direct context announces itself with `mode`.
    // Outputs are stored by default, so every answer and error message is cleared of the
    // credentials the case handed the agent before it leaves the CLI.
    const agents: Agents = {
      simulation: redacting(
        loaded ??
          commandAdapter(values.command!, timeout, {
            allowHueCredentials: values["allow-hue-credentials"],
            turns,
          }),
      ),
      direct: redacting(
        loaded ??
          directCommandAdapter(values.command!, timeout, {
            allowHueCredentials: values["allow-hue-credentials"],
            turns,
            // A worker's single command must resolve relative entry points the same way for
            // direct and world cases. One-shot direct runs keep their private-directory cwd.
            ...(values.worker ? { workingDirectory: process.cwd() } : {}),
          }),
      ),
    };
    hue = createHue({
      apiKey,
      baseUrl,
      serviceName: key,
      captureContent: values.content ?? !values["no-content"],
      timeoutMillis: CASE_TRACE_EXPORT_MILLIS,
    });
    if (values.worker)
      return await runWorker(values, connection, agents, agent, hue, output, controller.signal);
    closer = new RunCloser(connection, onInterrupt);
    if (controller.signal.aborted) closer.interrupt();
    return await runOnce(values, connection, agents, agent, hue, output, controller.signal, closer);
  } catch (error) {
    if (controller.signal.aborted || error instanceof TargetCancelledError) {
      const closed = await closer?.closing;
      reported = true;
      process.stderr.write(interruptedMessage(closed));
      return 130;
    }
    if (error instanceof UsageError) {
      process.stderr.write(`${redact(error.message, secrets)}\n${json ? "" : USAGE}`);
      return 2;
    }
    process.stderr.write(`Error: ${redact(explain(error), secrets)}\n`);
    return 1;
  } finally {
    // The handlers stay until every agent command has settled, so an interrupt during a stop's
    // grace still reaches it.
    await settleCommands();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    if (hue) await hue.shutdownSafe({ timeoutMillis: 5000 });
  }
}
