/**
 * Drives `hue login` while the project directory is a real directory for every path lookup and a
 * symlink for every create, rename, or permission change. A second lookup of the same path still
 * sees the original directory; only a write that does not follow the replaced directory keeps the
 * pasted key out of the substitute.
 */
import { mock } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { PassThrough, Writable } from "node:stream";

const PLACEHOLDER = "placeholder-login-key";
const ORIGIN = "https://hue.example";

const realFs = { ...fs };
const realPromises = { ...fsp };
const realSync = {
  unlinkSync: realFs.unlinkSync,
  renameSync: realFs.renameSync,
  symlinkSync: realFs.symlinkSync,
  lstatSync: realFs.lstatSync,
  readdirSync: realFs.readdirSync,
  readFileSync: realFs.readFileSync,
};

type Attack = {
  project: string;
  stash: string;
  attacker: string;
  active: boolean;
  swapped: boolean;
};

const session: {
  attack?: Attack;
  inside: boolean;
  mutations: number;
  /** Setup swaps only for the private `.hue` tree, so earlier ignore-file writes stay put. */
  hueOnly: boolean;
  installationRecord: boolean;
} = {
  inside: false,
  mutations: 0,
  hueOnly: false,
  installationRecord: false,
};
const seen = new Map<string, boolean>();

function showReal(): void {
  const current = session.attack;
  if (session.inside || !current?.active || !current.swapped) return;
  session.inside = true;
  try {
    realSync.unlinkSync(current.project);
    realSync.renameSync(current.stash, current.project);
    current.swapped = false;
  } finally {
    session.inside = false;
  }
}

function showLink(): void {
  const current = session.attack;
  if (session.inside || !current?.active || current.swapped) return;
  session.inside = true;
  try {
    realSync.renameSync(current.project, current.stash);
    realSync.symlinkSync(current.attacker, current.project);
    current.swapped = true;
    session.mutations += 1;
  } finally {
    session.inside = false;
  }
}

function observe(): void {
  const current = session.attack;
  if (!current) return;
  let names: string[] = [];
  try {
    names = realSync.readdirSync(current.attacker);
  } catch {
    return;
  }
  for (const name of names) {
    let hasPlaceholder = seen.get(name) ?? false;
    try {
      const info = realSync.lstatSync(join(current.attacker, name));
      if (info.isFile()) {
        const text = realSync.readFileSync(join(current.attacker, name), "utf8");
        hasPlaceholder = hasPlaceholder || text.includes(PLACEHOLDER);
        session.installationRecord =
          session.installationRecord || text.includes('"installationSecret"');
      }
    } catch {
      // The entry can disappear between the listing and the read.
    }
    seen.set(name, hasPlaceholder);
  }
}

function lookup<T>(run: () => Promise<T>): Promise<T> {
  showReal();
  return run();
}

function switches(path: string): boolean {
  return !session.hueOnly || path.includes(`${sep}.hue`);
}

async function mutate<T>(path: string, run: () => Promise<T>): Promise<T> {
  if (switches(path)) showLink();
  observe();
  try {
    return await run();
  } finally {
    observe();
  }
}

function lookupSync<T>(run: () => T): T {
  showReal();
  return run();
}

function mutateSync<T>(path: string, run: () => T): T {
  if (switches(path)) showLink();
  observe();
  try {
    return run();
  } finally {
    observe();
  }
}

const hookedPromises = {
  ...realPromises,
  access: (...args: Parameters<typeof realPromises.access>) =>
    lookup(() => realPromises.access(...args)),
  chmod: (...args: Parameters<typeof realPromises.chmod>) =>
    mutate(String(args[0]), () => realPromises.chmod(...args)),
  chown: (...args: Parameters<typeof realPromises.chown>) =>
    mutate(String(args[0]), () => realPromises.chown(...args)),
  copyFile: (...args: Parameters<typeof realPromises.copyFile>) =>
    mutate(String(args[0]), () => realPromises.copyFile(...args)),
  lstat: (...args: Parameters<typeof realPromises.lstat>) =>
    lookup(() => realPromises.lstat(...args)),
  mkdir: (...args: Parameters<typeof realPromises.mkdir>) =>
    mutate(String(args[0]), () => realPromises.mkdir(...args)),
  open: (...args: Parameters<typeof realPromises.open>) =>
    mutate(String(args[0]), () => realPromises.open(...args)),
  readFile: (...args: Parameters<typeof realPromises.readFile>) =>
    lookup(() => realPromises.readFile(...args)),
  readlink: (...args: Parameters<typeof realPromises.readlink>) =>
    lookup(() => realPromises.readlink(...args)),
  realpath: (...args: Parameters<typeof realPromises.realpath>) =>
    lookup(() => realPromises.realpath(...args)),
  rename: (...args: Parameters<typeof realPromises.rename>) =>
    mutate(String(args[0]), () => realPromises.rename(...args)),
  rm: (...args: Parameters<typeof realPromises.rm>) =>
    mutate(String(args[0]), () => realPromises.rm(...args)),
  stat: (...args: Parameters<typeof realPromises.stat>) => lookup(() => realPromises.stat(...args)),
  symlink: (...args: Parameters<typeof realPromises.symlink>) =>
    mutate(String(args[0]), () => realPromises.symlink(...args)),
  truncate: (...args: Parameters<typeof realPromises.truncate>) =>
    mutate(String(args[0]), () => realPromises.truncate(...args)),
  unlink: (...args: Parameters<typeof realPromises.unlink>) =>
    mutate(String(args[0]), () => realPromises.unlink(...args)),
  writeFile: (...args: Parameters<typeof realPromises.writeFile>) =>
    mutate(String(args[0]), () => realPromises.writeFile(...args)),
};

mock.module("node:fs/promises", () => hookedPromises);
mock.module("node:fs", () => ({
  ...realFs,
  promises: hookedPromises,
  accessSync: (...args: Parameters<typeof realFs.accessSync>) =>
    lookupSync(() => realFs.accessSync(...args)),
  chmodSync: (...args: Parameters<typeof realFs.chmodSync>) =>
    mutateSync(String(args[0]), () => realFs.chmodSync(...args)),
  lstatSync: (...args: Parameters<typeof realFs.lstatSync>) =>
    lookupSync(() => realFs.lstatSync(...args)),
  mkdirSync: (...args: Parameters<typeof realFs.mkdirSync>) =>
    mutateSync(String(args[0]), () => realFs.mkdirSync(...args)),
  openSync: (...args: Parameters<typeof realFs.openSync>) =>
    mutateSync(String(args[0]), () => realFs.openSync(...args)),
  readFileSync: (...args: Parameters<typeof realFs.readFileSync>) =>
    lookupSync(() => realFs.readFileSync(...args)),
  realpathSync: (...args: Parameters<typeof realFs.realpathSync>) =>
    lookupSync(() => realFs.realpathSync(...args)),
  renameSync: (...args: Parameters<typeof realFs.renameSync>) =>
    mutateSync(String(args[0]), () => realFs.renameSync(...args)),
  statSync: (...args: Parameters<typeof realFs.statSync>) =>
    lookupSync(() => realFs.statSync(...args)),
  unlinkSync: (...args: Parameters<typeof realFs.unlinkSync>) =>
    mutateSync(String(args[0]), () => realFs.unlinkSync(...args)),
  writeFileSync: (...args: Parameters<typeof realFs.writeFileSync>) =>
    mutateSync(String(args[0]), () => realFs.writeFileSync(...args)),
}));

function syntheticHue(): typeof fetch {
  const impl = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input instanceof Request ? input.url : input);
    const authorization = new Headers(init?.headers).get("authorization");
    const accepted = authorization === `Bearer ${PLACEHOLDER}`;
    if (url === `${ORIGIN}/api/v1/projects/current`) {
      return accepted
        ? Response.json({
            id: "22222222-2222-4222-8222-222222222222",
            name: "Synthetic",
            slug: "synthetic",
            organizationId: "33333333-3333-4333-8333-333333333333",
          })
        : Response.json({ error: "rejected" }, { status: 401 });
    }
    if (url === `${ORIGIN}/api/v1/datasets`) {
      return accepted
        ? Response.json({ items: [], nextCursor: null })
        : Response.json({ error: "rejected" }, { status: 403 });
    }
    if (url === `${ORIGIN}/api/mcp`) {
      return accepted
        ? Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { tools: [{ name: "get_project_context" }] },
          })
        : Response.json({ error: "rejected" }, { status: 403 });
    }
    return new Response("not found", { status: 404 });
  };
  return impl as typeof fetch;
}

function collector(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  return { stream, text: () => chunks.join("") };
}

const parent = await realPromises.realpath(
  await realPromises.mkdtemp(join(tmpdir(), "hue-login-swap-")),
);
const project = join(parent, "project");
const stash = join(parent, "project-real");
const attacker = join(parent, "attacker");
await realPromises.mkdir(project);
await realPromises.mkdir(attacker, { mode: 0o700 });
session.attack = { project, stash, attacker, active: true, swapped: false };

const mode = process.argv[2] ?? "login";
session.hueOnly = mode === "setup";
const stdout = collector();
const stderr = collector();
let code = 1;
let setupError = "";
try {
  if (mode === "setup") {
    const { FileSetupInstallationStore } = await import("../src/setup/installation.js");
    const store = new FileSetupInstallationStore(project, ORIGIN);
    await store.loadOrCreate();
    code = 0;
  } else {
    const { runLoginCommand } = await import("../src/cli/login.js");
    const stdin = new PassThrough();
    stdin.end(`${PLACEHOLDER}\n`);
    code = await runLoginCommand(["--origin", ORIGIN, "--no-browser", "--keys", "both"], {
      stdin,
      stdout: stdout.stream,
      stderr: stderr.stream,
      cwd: project,
      env: { PATH: "" },
      fetch: syntheticHue(),
      openBrowser: () => Promise.reject(new Error("browser must not open")),
    });
  }
} catch (error) {
  setupError = error instanceof Error ? error.message : "setup failed";
  code = 1;
} finally {
  observe();
  showReal();
  if (session.attack) session.attack.active = false;
}

const created = [...seen.keys()];
const keyWritten = [...seen.values()].some(Boolean);
let storedInProject = false;
try {
  storedInProject = (await realPromises.readFile(join(project, ".env.hue"), "utf8")).includes(
    PLACEHOLDER,
  );
} catch {
  storedInProject = false;
}
await realPromises.rm(parent, { recursive: true, force: true });

if (created.length > 0 || keyWritten) {
  console.error(
    `${mode} wrote into the directory substituted for the project (files: ${created.join(", ") || "none"}; pasted key present: ${keyWritten}; installation record present: ${session.installationRecord}; exit ${code}${setupError ? `; ${setupError}` : ""})`,
  );
  process.exit(1);
}
if (session.mutations === 0) {
  console.error(
    `${mode} never reached a hooked create or rename (exit ${code})${setupError ? `; ${setupError}` : ""}\n${stderr.text()}`,
  );
  process.exit(2);
}
if (mode === "login" && code === 0 && !storedInProject) {
  console.error("login exited 0 without storing the key in the original project directory");
  process.exit(2);
}
if (stdout.text().includes(PLACEHOLDER) || stderr.text().includes(PLACEHOLDER)) {
  console.error("login printed the pasted key");
  process.exit(2);
}
process.exit(0);
