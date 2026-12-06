import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { constants } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { MAX_FILE_DATA_BYTES } from "../config.js";
import { linkTarget, pinnedFetch } from "../signed-url.js";
import { sdkVersion } from "../version.js";
import { createWorldClient, HueWorldError, type WorldClient } from "../world/client.js";
import {
  agentEnvironment,
  worldHandoff,
  writeMcpConfig,
  type McpConfigFile,
} from "../world/world.js";
import { DEFAULT_ENV_FILE, envFileArgument, envFileOptions } from "./env-file.js";
import { ExportError, packJson } from "./world-export.js";
import { exportGmail } from "./world-export-gmail.js";
import { pipedreamTransport } from "./world-export-pipedream.js";
import { composioLinear, exportLinear, linearApi } from "./world-export-linear.js";
import { exportSalesforce, salesforceOrigin } from "./world-export-salesforce.js";
import { exportSlack } from "./world-export-slack.js";
import {
  isObject,
  RequestError,
  send,
  slowDown,
  type JsonObject,
  type Transport,
} from "./world-http.js";
import { parseHueOrigin } from "./login.js";

/**
 * `hue world create` and `hue world run`. Create asks Hue for a World of its simulated apps
 * (`POST /api/v1/world-creations`), uploads each file to the signed URL Hue answers, marks the
 * uploads done and waits for the World. Run starts an instance of a World version
 * (`POST /api/v1/instances`), runs a command with the instance's environment, finishes the
 * instance and prints the calls, writes and coverage gaps its evidence holds.
 */

/** Streams, environment and timing seams for {@link runWorldCommand}; tests inject these. */
export interface WorldCommandIo {
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** The fetch for Hue's World creation routes, the uploads and the app export. */
  fetch?: typeof fetch;
  /** Waits `ms`, resolving early when the command is stopped. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Registers the stop request (SIGINT, SIGTERM and SIGHUP by default) and returns its removal. */
  onInterrupt?: (listener: (signal: NodeJS.Signals) => void) => () => void;
}

const DEFAULT_ORIGIN = "https://app.hue.run";
const APP = /^[a-z][a-z0-9._-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The apps `--export-from` reads, with their names in messages. */
const EXPORTERS: Record<string, string> = {
  linear: "Linear",
  slack: "Slack",
  salesforce: "Salesforce",
  gmail: "Gmail",
};
/** The default wait for a World to be ready. */
const DEFAULT_WAIT_SECONDS = 900;
const POLL_MS = 2_000;
/** An upload of up to 25 MiB over a slow link. */
const UPLOAD_TIMEOUT_MS = 300_000;
/** A stop request this soon after the first is the same one: `npx` forwards the terminal's
 * SIGINT to a process group that already received it. */
const REPEATED_STOP_MS = 1_000;
/** How long what a command left running gets to exit after SIGTERM before SIGKILL. */
const COMMAND_KILL_GRACE_MS = 5_000;
/** How long a finished instance's evidence is waited for while Hue seals it. */
const SEAL_WAIT_MS = 30_000;
/** Lines listed per section of a run's summary. */
const LISTED = 50;
/** Ledger classifications of a call the World does not simulate. */
const GAP_CLASSIFICATIONS = new Set([
  "unknown_operation",
  "unimplemented",
  "unsupported_argument",
  "unmirrored_provider",
  "provider_not_in_world",
]);

export const WORLD_USAGE = `Usage: hue world create [options]
       hue world run <world version id> [options] -- <command> [args...]

hue world create makes a World of Hue's simulated apps, filled from your files, from a
description, or both, and prints its URL and World version once it is ready.

  --apps LIST            The World's apps, comma-separated, such as linear,slack.
                         With a description and no files or exports, Hue can choose the apps
  --name NAME            The World's name (default: the app list or World)
  --files DIR            Upload the files under DIR as the apps' data; Hue keeps them exactly.
                         With one app every file is that app's; with several, each app's files
                         go in DIR/<app>/. Hidden files and symbolic links are skipped; a file
                         over 25 MiB is refused
  --describe TEXT        Describe the data Hue generates for the apps
  --export-from LIST     Read these apps' data on this machine with your own access and upload
                         it, comma-separated:
                         linear      LINEAR_API_KEY, or Composio with COMPOSIO_API_KEY,
                                     --composio-user and --composio-account
                         slack       SLACK_TOKEN (a user token reads the most)
                         salesforce  SALESFORCE_ACCESS_TOKEN and SALESFORCE_INSTANCE_URL,
                                     the org's https://<name>.my.salesforce.com
                         gmail       GMAIL_ACCESS_TOKEN, an OAuth token with gmail.readonly
  --composio-user ID     The Composio user id your agent sends
  --composio-account ID  Its Linear connected account. Hue's World answers the Composio calls
                         that name both
  --pipedream-user ID    Read the one --export-from app through a Pipedream Connect account
  --pipedream-account ID instead of its credentials: the account's external user id and
                         account id, with PIPEDREAM_CLIENT_ID, PIPEDREAM_CLIENT_SECRET,
                         PIPEDREAM_PROJECT_ID and PIPEDREAM_PROJECT_ENVIRONMENT (default
                         production). Salesforce still needs SALESFORCE_INSTANCE_URL
  --dry-run              Show what Hue would make, with a description's outline and estimate;
                         create and upload nothing
  --wait SECONDS         How long to wait for the World to be ready (default ${DEFAULT_WAIT_SECONDS}); 0 returns
                         once Hue has started on it

hue world run starts an instance of the World version, runs the command with the instance's
environment (HUE_SIM_<SURFACE>_URL, HUE_WORLD_TOKEN, HUE_WORLD_EXPIRES_AT, HUE_WORLD_NOW,
HUE_MCP_CONFIG and the rest of the instance's variables), finishes the instance when the command
exits and prints the calls the command made, what it changed and the coverage gaps it met, with
a warning when no app call reached the World. The command does not receive HUE_API_KEY or any
other Hue project credential. Ctrl+C reaches the command; a second one at least a second later
kills it.

  --require-calls        Exit 1 when the command exits 0 but no app call reached the World

Hue:
  HUE_API_KEY            A Read and write project key (environment, --env-path or ./.env.hue)
  --origin URL           Hue origin (default HUE_BASE_URL, then ${DEFAULT_ORIGIN})
  --env-path PATH        Load a dotenv file first (--env-file also works when it exists);
                         ./.env.hue loads when HUE_API_KEY is not set. Variables already set win
  -h, --help             Show this help

Exit codes: create exits 0 when the World is ready (or started with --wait 0, or previewed with
--dry-run) and 1 when it failed or is not ready in time. run exits with the command's code, or
1 when the command succeeded but Hue could not finish or report the instance, or when it
succeeded with --require-calls and no app call reached the World. Both exit 2 for a usage error
and 130 when stopped before the command ran.`;

class UsageError extends Error {}
/** A failure that ends the command with exit code 1; its message names no credential. */
class WorldCommandError extends Error {}
/** A stop that came after the instance started and before the command did. */
class StoppedBeforeCommand extends Error {}

/** One file to upload: its app, its path in the app's export, a name for messages, its size and
 * digest, and its exact bytes. */
interface Upload {
  app: string;
  name: string;
  label: string;
  byteSize: number;
  sha256: string;
  bytes: () => Promise<Buffer>;
}

/** What every subcommand shares: the seams, the output and the values never printed. */
interface Context {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  sleep: (ms: number) => Promise<void>;
  stopping: AbortController;
  /** Hue's routes, the uploads and the apps' APIs. */
  transport: Transport;
  secrets: string[];
  out: (line: string) => void;
  note: (line: string) => void;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      done();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function defaultOnInterrupt(listener: (signal: NodeJS.Signals) => void): () => void {
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, listener);
  return () => {
    for (const signal of signals) process.removeListener(signal, listener);
  };
}

/** A dotenv file's variables under `env`'s: as Node's --env-file does, a variable already set
 * keeps its value. */
async function withEnvFile(
  env: NodeJS.ProcessEnv,
  cwd: string,
  file: string,
): Promise<NodeJS.ProcessEnv> {
  let content: string;
  try {
    content = await readFile(resolve(cwd, file), "utf8");
  } catch (error) {
    throw new UsageError(
      `Unable to load ${file}: ${(error as NodeJS.ErrnoException).code ?? "unreadable"}`,
    );
  }
  return { ...parseEnv(content), ...env };
}

/** The environment with the named env file loaded, then `./.env.hue` (where `hue login` stores
 * the key) when neither set `HUE_API_KEY`. */
async function loadEnv(
  env: NodeJS.ProcessEnv,
  cwd: string,
  file: string | undefined,
): Promise<NodeJS.ProcessEnv> {
  const named = file ? await withEnvFile(env, cwd, file) : env;
  if (named.HUE_API_KEY?.trim() || !existsSync(resolve(cwd, DEFAULT_ENV_FILE))) return named;
  return withEnvFile(named, cwd, DEFAULT_ENV_FILE);
}

/** The Hue origin and project key every subcommand needs. */
async function connect(
  ctx: Context,
  values: { origin?: string | undefined; "env-file"?: string | undefined; "env-path"?: string },
): Promise<{ origin: string; apiKey: string; env: NodeJS.ProcessEnv }> {
  let file: string | undefined;
  try {
    file = envFileArgument(values, ctx.cwd);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const env = await loadEnv(ctx.env, ctx.cwd, file);
  const origin = parseHueOrigin(values.origin ?? (env.HUE_BASE_URL?.trim() || DEFAULT_ORIGIN));
  if (!origin)
    throw new UsageError(
      "--origin must be an HTTPS origin such as https://app.hue.run (plain HTTP is accepted for loopback test servers only)",
    );
  const apiKey = env.HUE_API_KEY?.trim() ?? "";
  ctx.secrets.push(apiKey);
  if (!apiKey)
    throw new UsageError(
      'HUE_API_KEY is required: a "Read and write" project key, set in the environment, an --env-path file or ./.env.hue',
    );
  return { origin, apiKey, env };
}

/** Runs `hue world create` or `hue world run`; resolves to the exit code. */
export async function runWorldCommand(argv: string[], io: WorldCommandIo = {}): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stopping = new AbortController();
  const secrets: string[] = [];
  // Every line loses the credentials and control characters; Hue's and the apps' text is printed
  // as text.
  const clean = (text: string) => {
    let out = text;
    for (const secret of secrets) if (secret) out = out.replaceAll(secret, "[redacted]");
    return out.replace(/[^\P{Cc}\n]|\p{Cf}/gu, " ");
  };
  const sleep = (ms: number) => (io.sleep ?? defaultSleep)(ms, stopping.signal);
  const note = (line: string) => void stderr.write(`${clean(line)}\n`);
  const ctx: Context = {
    stdout,
    stderr,
    env: io.env ?? process.env,
    cwd: io.cwd ?? process.cwd(),
    sleep,
    stopping,
    transport: { fetch: io.fetch ?? fetch, sleep, signal: stopping.signal, warn: note },
    secrets,
    out: (line) => void stdout.write(`${clean(line)}\n`),
    note,
  };
  const [subcommand, ...rest] = argv[0] === "world" ? argv.slice(1) : argv;
  try {
    if (subcommand === "create") return await createWorld(rest, ctx, io);
    if (subcommand === "run") return await runInWorld(rest, ctx, io);
    if (subcommand === "-h" || subcommand === "--help") {
      stdout.write(`${WORLD_USAGE}\n`);
      return 0;
    }
    throw new UsageError(
      subcommand === undefined
        ? "Name the subcommand: hue world create or hue world run"
        : `Unknown command: hue world ${subcommand}`,
    );
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    ctx.note(error.message);
    stderr.write(`\n${WORLD_USAGE}\n`);
    return 2;
  }
}

// ---------------------------------------------------------------------------------------------
// hue world create
// ---------------------------------------------------------------------------------------------

function parseCreateArguments(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        apps: { type: "string" },
        name: { type: "string" },
        files: { type: "string" },
        describe: { type: "string" },
        "export-from": { type: "string" },
        "composio-user": { type: "string" },
        "composio-account": { type: "string" },
        "pipedream-user": { type: "string" },
        "pipedream-account": { type: "string" },
        "dry-run": { type: "boolean", default: false },
        wait: { type: "string" },
        origin: { type: "string" },
        ...envFileOptions,
        help: { type: "boolean", short: "h", default: false },
      },
    }).values;
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

async function createWorld(argv: string[], ctx: Context, io: WorldCommandIo): Promise<number> {
  const values = parseCreateArguments(argv);
  if (values.help) {
    ctx.stdout.write(`${WORLD_USAGE}\n`);
    return 0;
  }
  const apps = list(values.apps);
  if (values.apps !== undefined && !apps.length)
    throw new UsageError("--apps needs at least one app id, such as linear or slack");
  for (const app of apps)
    if (!APP.test(app))
      throw new UsageError(`--apps names ${app}, which is not an app id such as linear or slack`);
  const description = values.describe?.trim();
  if (values.describe !== undefined && !description)
    throw new UsageError("--describe needs the text that describes the data");
  const exportFrom = list(values["export-from"]);
  if (!apps.length && (!description || values.files !== undefined || exportFrom.length))
    throw new UsageError("--apps is required for empty Worlds, --files, and --export-from");
  const name = values.name ?? (apps.length ? apps.join(", ") : "World");
  if (!name.trim() || name.length > 100) throw new UsageError("--name must be 1 to 100 characters");
  for (const app of exportFrom) {
    if (!Object.hasOwn(EXPORTERS, app))
      throw new UsageError(
        `--export-from reads ${Object.keys(EXPORTERS).join(", ")}; for another app, export its data yourself and pass --files`,
      );
    if (!apps.includes(app)) throw new UsageError(`--export-from ${app} needs ${app} in --apps`);
  }
  const composioUser = values["composio-user"];
  const composioAccount = values["composio-account"];
  if ((composioUser === undefined) !== (composioAccount === undefined))
    throw new UsageError("Pass both --composio-user and --composio-account");
  if (composioUser !== undefined && !exportFrom.includes("linear"))
    throw new UsageError(
      "--composio-user and --composio-account name the Linear connection --export-from linear reads",
    );
  const pipedreamUser = values["pipedream-user"];
  const pipedreamAccount = values["pipedream-account"];
  if ((pipedreamUser === undefined) !== (pipedreamAccount === undefined))
    throw new UsageError("Pass both --pipedream-user and --pipedream-account");
  if (pipedreamUser !== undefined && exportFrom.length !== 1)
    throw new UsageError(
      "--pipedream-user and --pipedream-account name the account of one --export-from app",
    );
  if (pipedreamUser !== undefined && composioUser !== undefined)
    throw new UsageError("Read through Composio or Pipedream, not both");
  for (const value of [composioUser, composioAccount, pipedreamUser, pipedreamAccount])
    if (value !== undefined && (!value || value.length > 256 || /\s/u.test(value)))
      throw new UsageError("Composio and Pipedream ids are 1 to 256 characters without spaces");
  if (values["dry-run"] && exportFrom.length)
    throw new UsageError("--dry-run reads nothing; run the export without it");
  const wait = values.wait === undefined ? DEFAULT_WAIT_SECONDS : Number(values.wait);
  if (!/^\d{1,6}$/u.test(values.wait ?? "0"))
    throw new UsageError("--wait must be a whole number of seconds");
  const { origin, apiKey, env } = await connect(ctx, values);
  const exporters = exportersFor(ctx, env, exportFrom, {
    composio:
      composioUser === undefined
        ? undefined
        : { userId: composioUser, accountId: composioAccount! },
    pipedream:
      pipedreamUser === undefined
        ? undefined
        : { externalUserId: pipedreamUser, accountId: pipedreamAccount! },
  });

  const removeInterrupt = (io.onInterrupt ?? defaultOnInterrupt)(() => ctx.stopping.abort());
  let url: string | undefined;
  try {
    const uploads = values.files ? await filesFrom(ctx, values.files, apps) : [];
    for (const [app, read] of exporters) {
      const objects = await read(ctx.transport);
      const files = packJson(objects);
      ctx.note(
        `${EXPORTERS[app]}: exported ${objects.length} ${app === "linear" ? "records" : "calls"} in ${files.length} ${files.length === 1 ? "file" : "files"}.`,
      );
      files.forEach((bytes, index) =>
        uploads.push({
          app,
          name: `${app}-export-${index + 1}.json`,
          label: `${EXPORTERS[app]} export ${index + 1}`,
          byteSize: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: async () => bytes,
        }),
      );
    }
    const groups = new Map<string, Upload[]>();
    for (const upload of uploads)
      groups.set(upload.app, [...(groups.get(upload.app) ?? []), upload]);
    const sources = {
      ...(groups.size
        ? {
            files: [...groups].map(([app, files]) => ({
              app,
              files: files.map(({ name, byteSize, sha256 }) => ({ name, byteSize, sha256 })),
            })),
          }
        : {}),
      ...(description ? { description: { text: description } } : {}),
      ...(composioUser !== undefined
        ? {
            composio: {
              linear: { userId: composioUser, connectedAccountId: composioAccount },
            },
          }
        : {}),
    };
    const hue = { origin, apiKey };
    const answer = await hueJson(ctx, hue, "POST", "/api/v1/world-creations", {
      body: {
        idempotencyKey: randomUUID(),
        name,
        ...(apps.length ? { apps: apps.map((app) => ({ app })) } : {}),
        ...(Object.keys(sources).length ? { sources } : {}),
        ...(values["dry-run"] ? { dryRun: true } : {}),
      },
    });
    if (values["dry-run"]) {
      ctx.out("Dry run: Hue created nothing.");
      if (!apps.length) printIntake(ctx.out, answer);
      if (answer.estimate !== undefined) ctx.out(`Estimate: ${describe(answer.estimate)}`);
      if (answer.outline !== undefined)
        ctx.out(`Outline:\n${JSON.stringify(answer.outline, null, 2)}`);
      return 0;
    }
    let creation = creationOf(answer);
    url = creation.url;
    ctx.note(`World creation ${creation.id} started${url ? `: ${url}` : ""}`);
    if (groups.size) {
      await upload(ctx, origin, answer, groups);
      creation = creationOf(
        await hueJson(ctx, hue, "POST", `/api/v1/world-creations/${creation.id}/uploaded`),
      );
    }
    const deadline = performance.now() + wait * 1000;
    let reported = "";
    while (creation.status !== "ready" && creation.status !== "failed") {
      if (creation.status !== reported) ctx.note(`Status: ${creation.status}`);
      reported = creation.status;
      if (performance.now() >= deadline) {
        const where = creation.url ?? url;
        ctx.note(
          `The World is not ready yet (${creation.status})${where ? `; follow it at ${where}` : ""}.`,
        );
        return wait === 0 ? 0 : 1;
      }
      await ctx.sleep(POLL_MS);
      creation = creationOf(
        await hueJson(ctx, hue, "GET", `/api/v1/world-creations/${creation.id}`, { deadline }),
      );
    }
    const where = creation.url ?? url;
    if (creation.status === "failed") {
      ctx.note(
        `World creation failed${creation.errorCode ? `: ${creation.errorCode}` : ""}.${where ? ` See ${where}` : ""}`,
      );
      for (const fault of creation.faults) ctx.note(`  ${describe(fault, 1)}`);
      if (creation.report) printReport(ctx.note, creation.report);
      return 1;
    }
    if (where) ctx.out(`World: ${where}`);
    if (creation.worldVersionId) ctx.out(`World version: ${creation.worldVersionId}`);
    if (!apps.length) printIntake(ctx.out, creation);
    if (creation.report) printReport(ctx.out, creation.report);
    if (creation.worldVersionId)
      ctx.out(`Run your agent in it: hue world run ${creation.worldVersionId} -- <command>`);
    return 0;
  } catch (error) {
    if (ctx.stopping.signal.aborted) {
      ctx.note(`Stopped.${url ? ` Hue keeps what it received: ${url}` : ""}`);
      return 130;
    }
    if (
      error instanceof WorldCommandError ||
      error instanceof RequestError ||
      error instanceof ExportError
    ) {
      ctx.note(`Error: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    removeInterrupt();
  }
}

/** A comma-separated option's distinct values. */
function list(value: string | undefined): string[] {
  return [
    ...new Set(
      (value ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

type Exporter = (transport: Transport) => Promise<JsonObject[]>;

/** Each `--export-from` app's reader with its credentials, checked before anything is sent. A
 * Pipedream Connect account stands in for the app's credentials: the reader runs unchanged
 * through the account's proxy. */
function exportersFor(
  ctx: Context,
  env: NodeJS.ProcessEnv,
  apps: string[],
  via: {
    composio: { userId: string; accountId: string } | undefined;
    pipedream: { externalUserId: string; accountId: string } | undefined;
  },
): Map<string, Exporter> {
  const secret = (name: string) => {
    const value = env[name]?.trim() ?? "";
    ctx.secrets.push(value);
    return value;
  };
  const pipedream = " or a Pipedream Connect account with --pipedream-user and --pipedream-account";
  /** The app's credential, which the proxy supplies when the export reads through Pipedream. */
  const credential = (name: string, refusal: string) => {
    if (via.pipedream) return "";
    const value = secret(name);
    if (!value) throw new UsageError(`${refusal},${pipedream}`);
    return value;
  };
  const report = { progress: ctx.note, warn: ctx.note };
  const exporters = new Map<string, Exporter>();
  for (const app of apps) {
    if (app === "linear" && via.composio) {
      const apiKey = secret("COMPOSIO_API_KEY");
      if (!apiKey)
        throw new UsageError("--composio-account needs COMPOSIO_API_KEY, your Composio API key");
      const connection = {
        apiKey,
        userId: via.composio.userId,
        connectedAccountId: via.composio.accountId,
      };
      exporters.set(app, (transport) =>
        exportLinear(composioLinear(connection, transport), report),
      );
    } else if (app === "linear") {
      const apiKey = credential(
        "LINEAR_API_KEY",
        "--export-from linear reads LINEAR_API_KEY (a Linear API key), COMPOSIO_API_KEY with --composio-user and --composio-account",
      );
      exporters.set(app, (transport) => exportLinear(linearApi(apiKey, transport), report));
    } else if (app === "slack") {
      const token = credential(
        "SLACK_TOKEN",
        "--export-from slack reads SLACK_TOKEN, a Slack token",
      );
      exporters.set(app, (transport) => exportSlack(token, transport, ctx.note));
    } else if (app === "gmail") {
      const token = credential(
        "GMAIL_ACCESS_TOKEN",
        "--export-from gmail reads GMAIL_ACCESS_TOKEN, an OAuth access token with gmail.readonly",
      );
      exporters.set(app, (transport) => exportGmail(token, transport, ctx.note));
    } else if (app === "salesforce") {
      const origin = salesforceOrigin(env.SALESFORCE_INSTANCE_URL?.trim() ?? "");
      if (!origin)
        throw new UsageError(
          "--export-from salesforce reads SALESFORCE_INSTANCE_URL, the org's https://<name>.my.salesforce.com, with SALESFORCE_ACCESS_TOKEN or a Pipedream Connect account",
        );
      const accessToken = credential(
        "SALESFORCE_ACCESS_TOKEN",
        "--export-from salesforce reads SALESFORCE_ACCESS_TOKEN, the exporting user's access token",
      );
      exporters.set(app, (transport) =>
        exportSalesforce({ origin, accessToken }, transport, ctx.note),
      );
    }
  }
  if (!via.pipedream) return exporters;
  const account = {
    ...via.pipedream,
    clientId: secret("PIPEDREAM_CLIENT_ID"),
    clientSecret: secret("PIPEDREAM_CLIENT_SECRET"),
    projectId: env.PIPEDREAM_PROJECT_ID?.trim() ?? "",
    environment: env.PIPEDREAM_PROJECT_ENVIRONMENT?.trim() || "production",
  };
  if (!account.clientId || !account.clientSecret || !account.projectId)
    throw new UsageError(
      "--pipedream-account needs PIPEDREAM_CLIENT_ID, PIPEDREAM_CLIENT_SECRET and PIPEDREAM_PROJECT_ID: your Pipedream project's OAuth client and its id",
    );
  const { environment } = account;
  if (environment !== "development" && environment !== "production")
    throw new UsageError("PIPEDREAM_PROJECT_ENVIRONMENT must be development or production");
  return new Map(
    [...exporters].map(([app, read]) => [
      app,
      async (transport: Transport) => {
        ctx.note(
          `${EXPORTERS[app]}: reading through Pipedream Connect account ${account.accountId}.`,
        );
        const proxy = pipedreamTransport({ ...account, environment }, transport, (token) =>
          ctx.secrets.push(token),
        );
        await proxy.ready();
        return read(proxy.transport);
      },
    ]),
  );
}

/** The World creation every route answers in `worldCreation`. */
function creationOf(answer: JsonObject) {
  const creation = isObject(answer.worldCreation) ? answer.worldCreation : {};
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const id = text(creation.id);
  const status = text(creation.status);
  if (!id || !UUID.test(id) || !status)
    throw new WorldCommandError("Hue answered without a World creation id and status");
  return {
    id,
    status,
    url: text(creation.url),
    worldVersionId: text(creation.worldVersionId),
    apps: creation.apps,
    assumptions: creation.assumptions,
    errorCode: text(creation.errorCode),
    faults: Array.isArray(creation.faults) ? creation.faults.slice(0, 10) : [],
    report: isObject(creation.report) ? creation.report : undefined,
  };
}

function printIntake(
  print: (line: string) => void,
  { apps, assumptions }: { apps?: unknown; assumptions?: unknown },
) {
  const selected = Array.isArray(apps)
    ? apps.flatMap((entry: unknown) =>
        isObject(entry) && typeof entry.app === "string" ? [entry.app] : [],
      )
    : [];
  if (selected.length) print(`Apps: ${selected.join(", ")}`);
  const notes = Array.isArray(assumptions)
    ? assumptions.filter((note: unknown) => typeof note === "string" && note.trim())
    : [];
  if (notes.length) {
    print("Assumptions:");
    for (const note of notes) print(`  ${note}`);
  }
}

/**
 * Every regular file under `directory`, hidden ones skipped, each assigned to an app. A symbolic
 * link is never followed: a link planted in an exported tree would otherwise read and upload its
 * target, wherever it points, under the link's name. A file past Hue's per-file bound is refused
 * before anything is created.
 */
async function filesFrom(ctx: Context, directory: string, apps: string[]): Promise<Upload[]> {
  const root = resolve(ctx.cwd, directory);
  let entries;
  let realRoot: string;
  try {
    if (!(await stat(root)).isDirectory())
      throw new UsageError(`--files ${directory} is not a directory`);
    realRoot = await realpath(root);
    entries = await readdir(root, { withFileTypes: true, recursive: true });
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(
      `Unable to read --files ${directory}: ${(error as NodeJS.ErrnoException).code ?? "unreadable"}`,
    );
  }
  const uploads: Upload[] = [];
  for (const entry of entries) {
    const path = join(entry.parentPath, entry.name);
    const label = relative(root, path);
    const parts = label.split(sep);
    if (parts.some((part) => part.startsWith("."))) continue;
    if (entry.isSymbolicLink()) {
      ctx.note(`Skipped ${label}: symbolic links are not uploaded.`);
      continue;
    }
    if (!entry.isFile()) continue;
    // The walk's own path resolving to itself proves no component is a symbolic link out of the
    // tree (the walk does not descend into linked directories, so this only guards a changed
    // tree).
    // shortcut: a component swapped for a link between this check and the open can still escape;
    // worth openat-style reads only if exports ever walk trees an attacker can change mid-run.
    if ((await realpath(path).catch(() => null)) !== join(realRoot, label)) {
      ctx.note(`Skipped ${label}: it does not resolve inside ${directory}.`);
      continue;
    }
    const inApp = parts.length > 1 && apps.includes(parts[0]!);
    const app = inApp ? parts[0]! : apps.length === 1 ? apps[0]! : undefined;
    if (!app)
      throw new UsageError(
        `${join(directory, label)} is not in an app's directory: with several apps, put each app's files in ${join(directory, "<app>")}/`,
      );
    const digested = await digest(path).catch((error: unknown) => {
      throw unreadable(join(directory, label), error);
    });
    if (digested === "tooLarge")
      throw new UsageError(
        // Divided step by step: the release inventory reads dist with a tokenizer that accepts
        // division only as an identifier or number over a numeric literal.
        `${join(directory, label)} is larger than Hue's ${MAX_FILE_DATA_BYTES / 1024 / 1024} MiB file limit`,
      );
    const { byteSize, sha256 } = digested;
    if (!byteSize) {
      ctx.note(`Skipped ${label}: the file is empty.`);
      continue;
    }
    const changed = () =>
      new WorldCommandError(`${label} changed after it was read; run the command again`);
    uploads.push({
      app,
      // The path in the export: under the directory, or under the app's own with several apps,
      // so two files never share a name.
      name: (apps.length > 1 ? parts.slice(1) : parts).join("/"),
      label,
      byteSize,
      sha256,
      bytes: async () => {
        const handle = await openNoFollow(path).catch((error: unknown) => {
          throw unreadable(join(directory, label), error);
        });
        let bytes;
        try {
          // The size gates the read so a file grown since the walk is never loaded whole.
          const info = await handle.stat();
          if (!info.isFile() || info.size !== byteSize) throw changed();
          bytes = await handle.readFile();
        } catch (error) {
          if (error instanceof WorldCommandError) throw error;
          throw unreadable(join(directory, label), error);
        } finally {
          await handle.close().catch(() => undefined);
        }
        if (
          bytes.byteLength !== byteSize ||
          createHash("sha256").update(bytes).digest("hex") !== sha256
        )
          throw changed();
        return bytes;
      },
    });
  }
  if (!uploads.length) throw new UsageError(`--files ${directory} holds no files`);
  return uploads.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
}

/** A file that could not be read, named with the filesystem's code: the command's error, not a
 * crash. */
function unreadable(file: string, error: unknown): WorldCommandError {
  return new WorldCommandError(
    `Unable to read ${file}: ${(error as NodeJS.ErrnoException).code ?? "unreadable"}`,
  );
}

/** Opens the file for reading without following a symbolic link in its final component; a FIFO
 * or device never blocks the open. */
function openNoFollow(path: string) {
  // O_NOFOLLOW is absent on Windows, where the dirent check already rejected links.
  return open(
    path,
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
  );
}

/** Size and SHA-256 of the file, read without following a final symbolic link and given up past
 * Hue's per-file bound rather than reading on. */
async function digest(path: string): Promise<{ byteSize: number; sha256: string } | "tooLarge"> {
  const handle = await openNoFollow(path);
  try {
    const hash = createHash("sha256");
    let byteSize = 0;
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      byteSize += bytesRead;
      if (byteSize > MAX_FILE_DATA_BYTES) return "tooLarge";
    }
    return { byteSize, sha256: hash.digest("hex") };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Sends each file Hue asks for to its signed URL. The URLs are capabilities: never printed. */
async function upload(
  ctx: Context,
  origin: string,
  answer: JsonObject,
  groups: Map<string, Upload[]>,
) {
  const asked = Array.isArray(answer.uploads) ? answer.uploads : [];
  for (const entry of asked) {
    if (!isObject(entry) || typeof entry.app !== "string" || typeof entry.file !== "number")
      throw new WorldCommandError("Hue answered an upload without its app and file");
    // `file` numbers the app's files from 1, in the order the request listed them.
    const source = groups.get(entry.app)?.[entry.file - 1];
    if (!source)
      throw new WorldCommandError(
        `Hue asked for ${entry.app} file ${entry.file}, which the command did not send`,
      );
    // Each signed URL is answered beside the uploads, under the name `urlKey` gives.
    const location = typeof entry.urlKey === "string" ? answer[entry.urlKey] : undefined;
    let target: URL;
    try {
      target = new URL(String(location));
    } catch {
      throw new WorldCommandError(`Hue answered no upload URL for ${source.label}`);
    }
    const pinned = await linkTarget(target, origin).catch(() => {
      throw new WorldCommandError(
        `The upload URL's host for ${source.label} could not be resolved`,
      );
    });
    if (!pinned)
      throw new WorldCommandError(
        `Hue answered an upload URL for ${source.label} that is neither on Hue's origin nor public HTTPS`,
      );
    ctx.secrets.push(target.href, target.search);
    const headers: Record<string, string> = {};
    if (isObject(entry.uploadHeaders))
      for (const [name, value] of Object.entries(entry.uploadHeaders))
        if (typeof value === "string" && name.toLowerCase() !== "content-length")
          headers[name] = value;
    const { status } = await send(
      "The upload store",
      {
        method: typeof entry.method === "string" ? entry.method : "PUT",
        url: target.href,
        headers,
        body: new Uint8Array(await source.bytes()),
        timeoutMs: UPLOAD_TIMEOUT_MS,
      },
      pinned === "origin"
        ? ctx.transport
        : {
            ...ctx.transport,
            fetch: ((input: string, init: RequestInit = {}) =>
              pinnedFetch(input, init, pinned)) as typeof fetch,
          },
      slowDown,
    );
    if (status < 200 || status >= 300)
      throw new WorldCommandError(`The upload of ${source.label} failed (HTTP ${status})`);
    ctx.note(`Uploaded ${source.app}: ${source.label} (${source.byteSize} bytes)`);
  }
}

/** One request to a Hue JSON route with retries of transient failures; the same body and
 * idempotency key are sent each time. A request with a `deadline` (a `performance.now()` time)
 * waits for Hue to slow down only until then. Resolves to the answer's JSON object. */
async function hueJson(
  ctx: Context,
  hue: { origin: string; apiKey: string },
  method: "GET" | "POST",
  path: string,
  { body, deadline }: { body?: JsonObject; deadline?: number } = {},
): Promise<JsonObject> {
  const answer = await send(
    "Hue",
    {
      method,
      url: `${hue.origin}${path}`,
      headers: {
        authorization: `Bearer ${hue.apiKey}`,
        "user-agent": `hue-sdk-typescript/${sdkVersion} hue-world`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    ctx.transport,
    (answer) => {
      const wait = slowDown(answer);
      const left = deadline === undefined ? Infinity : deadline - performance.now();
      return wait === undefined || left <= 0 ? undefined : Math.min(wait, left);
    },
  );
  if (answer.status < 200 || answer.status >= 300)
    throw new WorldCommandError(refusal(answer.status, answer.body));
  if (!isObject(answer.body)) throw new WorldCommandError(`Hue answered ${path} without JSON`);
  return answer.body;
}

/** What Hue's refusal says: its status, its `error` code and each fault or invalid field. */
function refusal(status: number, json: unknown): string {
  const hint =
    status === 401
      ? " HUE_API_KEY was not accepted."
      : status === 403
        ? " HUE_API_KEY needs Read and write access."
        : status === 404
          ? " This Hue does not serve World creation yet, or the World was not found."
          : "";
  if (!isObject(json)) return `Hue refused the request (HTTP ${status}).${hint}`;
  const issues = Array.isArray(json.issues)
    ? json.issues
        .filter(isObject)
        .slice(0, 10)
        .map(
          (issue) =>
            `${Array.isArray(issue.path) ? issue.path.join(".") : ""}: ${typeof issue.message === "string" ? issue.message : ""}`,
        )
    : [];
  const faults = Array.isArray(json.faults)
    ? json.faults.slice(0, 10).map((fault) => describe(fault, 1))
    : [];
  const error = typeof json.error === "string" ? json.error : undefined;
  return `Hue refused the request (HTTP ${status}${error ? `, ${error}` : ""}).${hint}${[...faults, ...issues].map((line) => `\n  ${line}`).join("")}`;
}

/** A value of Hue's answer on one line: text as is, a number, a list's items or an object's
 * entries. */
function describe(value: unknown, depth = 0): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || value === null)
    return String(value);
  const text =
    depth > 2
      ? JSON.stringify(value)
      : Array.isArray(value)
        ? value.map((item) => describe(item, depth + 1)).join("; ")
        : isObject(value)
          ? Object.entries(value)
              .map(([key, item]) => `${key} ${describe(item, depth + 1)}`)
              .join(", ")
          : "";
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

/** Each section of the World's report: its label and the fields that name one of its rows. */
const REPORT_SECTIONS: Record<string, { label: string; names: string[] }> = {
  stored: { label: "Stored", names: ["collection"] },
  normalized: { label: "Normalized", names: ["code"] },
  standIns: { label: "Stand-ins", names: ["collection"] },
  assumptions: { label: "Assumptions", names: ["collection", "field"] },
  notSimulated: { label: "Not simulated", names: ["kind"] },
  excluded: { label: "Excluded", names: ["code"] },
};

/** The fields that say whose a report row is, not what it counts. */
const ROW_IDENTITY = new Set(["app", "account", "instanceKey"]);

/** The World's report by app account: each section's total, then a line per row, such as
 * `linear issues: 1200`. A section Hue adds later prints as it comes. */
function printReport(print: (line: string) => void, report: JsonObject) {
  for (const [key, value] of Object.entries(report)) {
    if (key === "truncated") {
      if (value === true) print("The report lists its first rows only.");
      continue;
    }
    if (key === "users" && Array.isArray(value)) {
      printUsers(print, value.filter(isObject));
      continue;
    }
    if (key === "readings" && Array.isArray(value)) {
      const omitted = typeof report.readingsOmitted === "number" ? report.readingsOmitted : 0;
      printReadings(print, value.filter(isObject), omitted);
      continue;
    }
    if (key === "readingsOmitted" && Array.isArray(report.readings)) continue;
    const section = Object.hasOwn(REPORT_SECTIONS, key) ? REPORT_SECTIONS[key] : undefined;
    if (!Array.isArray(value)) {
      // A value Hue adds later prints as it comes, and only when it holds something.
      const shown = value === null || value === undefined ? "" : describe(value);
      if (shown) print(`${section?.label ?? key}: ${shown}`);
      continue;
    }
    const rows = value.filter(isObject);
    // A section Hue adds later prints only when it has entries, its rows named by their fields.
    if (!section && !rows.length) continue;
    // Rows of a section Hue adds later may carry no count: each such row is one entry.
    const counted = rows.some((row) => typeof row.count === "number");
    const count = (row: JsonObject) =>
      typeof row.count === "number" ? row.count : counted || section ? 0 : 1;
    print(
      `${section?.label ?? key}: ${rows.length ? rows.reduce((sum, row) => sum + count(row), 0) : "none"}`,
    );
    for (const row of rows.slice(0, LISTED)) {
      const account = typeof row.account === "string" && row.account ? ` (${row.account})` : "";
      const names =
        section?.names ??
        Object.keys(row).filter(
          (field) =>
            !ROW_IDENTITY.has(field) &&
            field !== "count" &&
            (typeof row[field] === "string" || typeof row[field] === "number"),
        );
      const name = names.map((field) => text(row[field], "?")).join(".");
      print(`  ${text(row.app, "?")}${account} ${name}: ${count(row)}`);
    }
    if (rows.length > LISTED) print(`  ... and ${rows.length - LISTED} more`);
  }
}

/** The users a users file or document gave each app account, such as
 * `  slack: 6 (states login, role, slack_connection; 20 inferred)`. */
function printUsers(print: (line: string) => void, rows: JsonObject[]) {
  if (!rows.length) return;
  const count = (row: JsonObject) => (typeof row.count === "number" ? row.count : 0);
  print(`Users: ${rows.reduce((sum, row) => sum + count(row), 0)}`);
  for (const row of rows.slice(0, LISTED)) {
    const account = typeof row.account === "string" && row.account ? ` (${row.account})` : "";
    const instance =
      typeof row.instanceKey === "string" && row.instanceKey && row.instanceKey !== row.app
        ? ` ${row.instanceKey}`
        : "";
    const states = Array.isArray(row.states)
      ? row.states.filter((state): state is string => typeof state === "string")
      : [];
    const details = [
      ...(states.length ? [`states ${states.join(", ")}`] : []),
      ...(typeof row.inferred === "number" && row.inferred > 0 ? [`${row.inferred} inferred`] : []),
    ];
    print(
      `  ${text(row.app, "?")}${instance}${account}: ${count(row)}${details.length ? ` (${details.join("; ")})` : ""}`,
    );
  }
  if (rows.length > LISTED) print(`  ... and ${rows.length - LISTED} more`);
}

/** What Hue read from a users document, one line per reading, such as `  users_doc: Ana leads support.` */
function printReadings(print: (line: string) => void, rows: JsonObject[], omitted: number) {
  if (!rows.length && !omitted) return;
  print(`Readings: ${rows.length + omitted}`);
  for (const row of rows.slice(0, LISTED)) {
    const said = typeof row.text === "string" ? row.text : describe(row);
    print(`  ${typeof row.label === "string" && row.label ? `${row.label}: ` : ""}${said}`);
  }
  const more = Math.max(0, rows.length - LISTED) + omitted;
  if (more) print(`  ... and ${more} more`);
}

// ---------------------------------------------------------------------------------------------
// hue world run
// ---------------------------------------------------------------------------------------------

function parseRunArguments(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        origin: { type: "string" },
        "require-calls": { type: "boolean", default: false },
        ...envFileOptions,
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

async function runInWorld(argv: string[], ctx: Context, io: WorldCommandIo): Promise<number> {
  // Everything after `--` is the command, options included.
  const split = argv.indexOf("--");
  const { values, positionals } = parseRunArguments(split < 0 ? argv : argv.slice(0, split));
  if (values.help) {
    ctx.stdout.write(`${WORLD_USAGE}\n`);
    return 0;
  }
  const command = split < 0 ? [] : argv.slice(split + 1);
  const [version, ...extra] = positionals;
  if (!version)
    throw new UsageError("Name the World version: hue world run <world version id> -- <command>");
  if (!UUID.test(version)) throw new UsageError(`${version} is not a World version id`);
  if (extra.length)
    throw new UsageError(`Unexpected argument: ${extra[0]}; put the command after --`);
  if (!command.length) throw new UsageError("Name the command to run after --");
  const { origin, apiKey, env } = await connect(ctx, values);
  const client = createWorldClient({ apiKey, baseUrl: origin });

  // While the command runs, a stop request is the command's: the first is passed on (a terminal's
  // Ctrl+C reached it too, and a second SIGINT is harmless to a command that exits on it) and
  // another a second later kills it. Before it starts or after it ends, a stop ends the wait for
  // Hue.
  let running: Running | undefined;
  let stoppedAt: number | undefined;
  const removeInterrupt = (io.onInterrupt ?? defaultOnInterrupt)((signal) => {
    const now = performance.now();
    if (!running) ctx.stopping.abort();
    else if (stoppedAt === undefined) {
      stoppedAt = now;
      running.signal(signal);
    } else if (now - stoppedAt >= REPEATED_STOP_MS) running.signal("SIGKILL");
  });
  try {
    let instance;
    try {
      instance = await client.createInstance(
        { idempotencyKey: randomUUID(), worldVersionId: version },
        { signal: ctx.stopping.signal },
      );
    } catch (error) {
      if (!ctx.stopping.signal.aborted)
        throw new WorldCommandError(instanceRefusal(error, version));
      ctx.note("Stopped before the instance started.");
      return 130;
    }
    const finish = (status: "completed" | "abandoned") =>
      client.finishInstance(instance.id, { idempotencyKey: randomUUID(), status });
    const handoff = worldHandoff(instance);
    if (!handoff || ctx.stopping.signal.aborted) {
      await finish("abandoned").catch(() => undefined);
      if (!handoff)
        throw new WorldCommandError(
          "This Hue started the instance without simulated app URLs; it cannot run a command",
        );
      ctx.note(`Stopped. Instance ${instance.id} was abandoned.`);
      return 130;
    }
    ctx.secrets.push(handoff.token);
    for (const server of Object.values(handoff.mcpConfig.mcpServers))
      for (const value of Object.values(server.headers ?? {})) ctx.secrets.push(value);
    let code: number;
    // From here on the instance is finished whatever fails, so it never stays live until it
    // expires.
    try {
      let mcp: McpConfigFile;
      try {
        mcp = await writeMcpConfig(handoff);
      } catch (error) {
        throw new WorldCommandError(
          `Unable to write the MCP configuration file: ${(error as NodeJS.ErrnoException).code ?? "unwritable"}`,
        );
      }
      try {
        ctx.note(
          `World instance ${instance.id} of version ${version} is live until ${handoff.expiresAt}.`,
        );
        // The parent's variables minus Hue's project credentials and any other World's variables.
        const childEnv = {
          ...agentEnvironment(handoff, { parent: env }),
          HUE_MCP_CONFIG: mcp.path,
        };
        // A stop that came while the file was written ends here: the command never starts. The
        // spawn follows synchronously, so no later stop can slip in before it.
        if (ctx.stopping.signal.aborted) throw new StoppedBeforeCommand();
        code = await runCommand(ctx, command, childEnv, (handle) => (running = handle));
      } finally {
        await mcp
          .dispose()
          .catch(() =>
            ctx.note(`Warning: could not remove ${mcp.path}; it held the instance's token.`),
          );
      }
    } catch (error) {
      await finish("abandoned").catch(() => undefined);
      if (!(error instanceof StoppedBeforeCommand)) throw error;
      ctx.note(`Stopped. Instance ${instance.id} was abandoned.`);
      return 130;
    }
    const status = code === 0 ? "completed" : "abandoned";
    try {
      const sealed = await finish(status);
      ctx.note(`The command exited with code ${code}; instance ${instance.id} ${status}.`);
      const evidence = await sealedEvidence(
        ctx,
        client,
        instance.id,
        sealed.completingUntil ?? null,
      );
      if (!evidence) return code || 130;
      if (printSummary(ctx.note, evidence) === 0) {
        ctx.note(
          "Warning: no app calls reached the World. The command may still be using a mock or the real app.",
        );
        if (code === 0 && values["require-calls"]) return 1;
      }
    } catch (error) {
      if (!(error instanceof HueWorldError)) throw error;
      ctx.note(`Error: Hue could not finish or report instance ${instance.id}: ${error.message}`);
      return code || 1;
    }
    return code;
  } catch (error) {
    if (error instanceof WorldCommandError) {
      ctx.note(`Error: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    removeInterrupt();
  }
}

/** A running command; a stop signal reaches its whole process group where it has one. */
interface Running {
  signal: (signal: NodeJS.Signals) => void;
}

/**
 * Runs the command without a shell and resolves to its exit code: 128 plus the signal number when
 * a signal ended it, 127 when it could not start. Without a terminal the command gets a process
 * group of its own, so a stop request reaches whatever it started, and what it leaves running
 * when it exits is stopped (SIGTERM, then SIGKILL after 5 seconds), since it would still hold the
 * World's token. With a terminal it stays in the terminal's foreground group, where Ctrl+C
 * already reaches everything it started and it can still read the terminal.
 */
async function runCommand(
  ctx: Context,
  command: string[],
  env: Record<string, string>,
  track: (running: Running | undefined) => void,
): Promise<number> {
  const grouped = process.platform !== "win32" && process.stdin.isTTY !== true;
  const child = spawn(command[0]!, command.slice(1), { env, stdio: "inherit", detached: grouped });
  /** Signals the command's group; false once nothing in it is left. */
  const group = (signal: NodeJS.Signals | 0) => {
    if (!grouped || child.pid === undefined) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      return false;
    }
  };
  track({ signal: (signal) => void (group(signal) || child.kill(signal)) });
  try {
    const code = await new Promise<number>((settle) => {
      child.once("error", (error: NodeJS.ErrnoException) => {
        ctx.note(`Unable to start ${command[0]}: ${error.code ?? error.message}`);
        settle(127);
      });
      child.once("exit", (exitCode, signal) =>
        settle(exitCode ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0)),
      );
    });
    if (group(0)) {
      group("SIGTERM");
      const killAt = performance.now() + COMMAND_KILL_GRACE_MS;
      while (group(0) && performance.now() < killAt)
        await new Promise((resolve) => setTimeout(resolve, 50));
      // A group found empty is never signalled again: its ID may be reused.
      if (group(0)) group("SIGKILL");
    }
    return code;
  } finally {
    track(undefined);
  }
}

function instanceRefusal(error: unknown, version: string): string {
  if (!(error instanceof HueWorldError)) return "Hue could not start the instance";
  if (error.status === 401) return "Hue did not accept HUE_API_KEY (HTTP 401)";
  if (error.status === 403) return "HUE_API_KEY needs Read and write access (HTTP 403)";
  if (error.status === 404) return `This project has no World version ${version} (HTTP 404)`;
  if (error.diagnostic === "world_preparing")
    return "The World version is still being prepared; run the command again shortly";
  return `Hue could not start the instance: ${error.message}`;
}

/** The instance's ledger and diff once Hue has sealed it: a finished gateway instance seals
 * after its completion grace, and its evidence answers 409 until then. Undefined when stopped. */
async function sealedEvidence(
  ctx: Context,
  client: WorldClient,
  id: string,
  completingUntil: string | null,
): Promise<{ ledger: JsonObject; diff: JsonObject } | undefined> {
  const grace = completingUntil ? Date.parse(completingUntil) - Date.now() : 0;
  if (grace > 0) await ctx.sleep(Math.min(grace + 250, SEAL_WAIT_MS));
  const deadline = performance.now() + SEAL_WAIT_MS;
  for (;;) {
    if (ctx.stopping.signal.aborted) return undefined;
    try {
      const ledger = await client.getEvidence(id, { section: "ledger", bodies: false });
      const diff = await client.getEvidence(id, { section: "diff" });
      return { ledger, diff };
    } catch (error) {
      if (
        !(error instanceof HueWorldError) ||
        error.status !== 409 ||
        performance.now() >= deadline
      )
        throw error;
      await ctx.sleep(1_000);
    }
  }
}

const text = (value: unknown, fallback: string) =>
  typeof value === "string" && value ? value : fallback;

/** Counts of each distinct line, in first-seen order: `3 × linear/graphql issues (ok)`. */
function counted(lines: string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return [...counts].map(([line, count]) => `${count} × ${line}`);
}

function section(print: (line: string) => void, title: string, total: number, lines: string[]) {
  print(`${title}: ${total || "none"}`);
  for (const line of lines.slice(0, LISTED)) print(`  ${line}`);
  if (lines.length > LISTED) print(`  ... and ${lines.length - LISTED} more`);
}

/** Prints the calls the command made, what it changed and the calls the World does not
 * simulate; returns the number of calls. */
function printSummary(
  print: (line: string) => void,
  evidence: { ledger: JsonObject; diff: JsonObject },
): number {
  const listOf = (part: unknown) =>
    isObject(part) && Array.isArray(part.items) ? part.items.filter(isObject) : [];
  const calls = listOf(evidence.ledger.ledger).map((call) => {
    const classification = text(call.classification, "unclassified");
    return {
      line: `${text(call.surface, "unrouted")} ${text(call.operation, "unknown")} (${classification})`,
      gap: (call.gap !== null && call.gap !== undefined) || GAP_CLASSIFICATIONS.has(classification),
    };
  });
  section(print, "Calls", calls.length, counted(calls.map((call) => call.line)));
  const writes = listOf(evidence.diff.diff).map((change) => {
    if (!isObject(change.ref)) return describe(change);
    const fields = Array.isArray(change.changedFields)
      ? change.changedFields.filter((field) => typeof field === "string")
      : [];
    const where = [change.ref.instance, change.ref.collection, change.ref.id]
      .filter((part) => typeof part === "string")
      .join(" ");
    return `${text(change.change, "changed")} ${where}${
      fields.length
        ? ` (${fields.slice(0, 5).join(", ")}${fields.length > 5 ? `, ${fields.length - 5} more` : ""})`
        : ""
    }`;
  });
  section(print, "Writes", writes.length, writes);
  const gaps = calls.filter((call) => call.gap);
  const coverage = isObject(evidence.ledger.coverage) ? evidence.ledger.coverage : {};
  const reported = isObject(coverage.firstGap)
    ? [
        `reported: ${text(coverage.firstGap.provider, "unknown")} ${text(coverage.firstGap.operation, "unknown")} (${text(coverage.firstGap.code, "gap")})`,
      ]
    : [];
  section(print, "Coverage gaps", gaps.length + reported.length, [
    ...counted(gaps.map((call) => call.line)),
    ...reported,
  ]);
  return calls.length;
}
