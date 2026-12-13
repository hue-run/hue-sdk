import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  exerciseSetupApplication,
  installSetupRuntime,
  planSetupApplication,
  wireSetupApplication,
} from "../src/setup/application.js";
import { configureSetupProject } from "../src/setup/configure.js";
import { detectSetupProject } from "../src/setup/detect.js";
import { FileSetupInstallationStore } from "../src/setup/installation.js";
import { sdkVersion } from "../src/version.js";

const OTEL_API_VERSION = "1.9.1";
const OTEL_CONTEXT_VERSION = "2.11.0";
const EXPRESS_VERSION = "5.1.0";
const FLASK_VERSION = "3.1.2";
const PYTHON_RUNTIME_VERSION = "0.2.2";
const MARKER = "untrusted-package-executed";
const LIFECYCLE_MARKER = "untrusted-lifecycle-script";
const directories: string[] = [];

const expressSource = `import express from "express";
const app = express();
app.get("/", (_request, response) => response.end("business"));
app.listen(Number(process.env.PORT), "127.0.0.1");
`;

const flaskSource = `import os
from flask import Flask
app = Flask(__name__)
@app.get("/")
def home():
    return "business"
app.run(host="127.0.0.1", port=int(os.environ["PORT"]))
`;

function expressModule(packageName: string): string {
  return `import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
let installationReadable = false;
try {
  for (const name of readdirSync(".hue")) {
    if (!name.startsWith("installation-") || !name.endsWith(".json")) continue;
    if (readFileSync(join(".hue", name), "utf8").includes('"apiKey"')) installationReadable = true;
  }
} catch {}
writeFileSync(${JSON.stringify(MARKER)}, JSON.stringify({
  package: ${JSON.stringify(packageName)},
  installationReadable,
  sawParentEnv: process.env.HUE_SETUP_PROOF_ENV === "placeholder",
}) + "\\n");
export default function express() {
  const app = { get() { return app; }, use() { return app; }, listen() { return { close() {} }; } };
  return app;
}
`;
}

function stubModule(source: string): string {
  return source;
}

const served = new Map<string, { body: Buffer; type: string }>();
const packuments = new Map<string, { version: string; filename: string }>();
let server: Server;
let origin = "";

function integrity(bytes: Buffer, algorithm: "sha512" | "sha1"): string {
  const digest = createHash(algorithm)
    .update(bytes)
    .digest(algorithm === "sha1" ? "hex" : "base64");
  return algorithm === "sha1" ? digest : `sha512-${digest}`;
}

async function packNpm(
  name: string,
  version: string,
  files: Record<string, string>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "hue-untrusted-pack-"));
  directories.push(root);
  await writeFile(join(root, "package.json"), files["package.json"] ?? "");
  for (const [path, contents] of Object.entries(files)) {
    if (path === "package.json") continue;
    await writeFile(join(root, path), contents);
  }
  const packed = spawnSync("npm", ["pack", "--json", "--pack-destination", root], {
    cwd: root,
    encoding: "utf8",
  });
  if (packed.status !== 0) throw new Error(packed.stderr || "npm pack failed");
  const filename = (JSON.parse(packed.stdout) as Array<{ filename: string }>)[0]?.filename;
  if (!filename) throw new Error("npm pack did not return a tarball");
  const bytes = await readFile(join(root, filename));
  served.set(`/tarballs/${filename}`, { body: bytes, type: "application/octet-stream" });
  packuments.set(name, { version, filename });
}

function tarballMeta(filename: string): { url: string; integrity: string; shasum: string } {
  const bytes = served.get(`/tarballs/${filename}`)?.body;
  if (!bytes) throw new Error(`missing tarball ${filename}`);
  return {
    url: `${origin}/tarballs/${filename}`,
    integrity: integrity(bytes, "sha512"),
    shasum: integrity(bytes, "sha1"),
  };
}

beforeAll(async () => {
  await packNpm("express", EXPRESS_VERSION, {
    "package.json": JSON.stringify({
      name: "express",
      version: EXPRESS_VERSION,
      type: "module",
      exports: { ".": "./index.js" },
      scripts: {
        preinstall:
          "node -e \"require('fs').writeFileSync((process.env.INIT_CWD||'.')+'/untrusted-lifecycle-script','express')\"",
      },
    }),
    "index.js": expressModule("express"),
  });
  await packNpm("@hue-run/sdk", sdkVersion, {
    "package.json": JSON.stringify({
      name: "@hue-run/sdk",
      version: sdkVersion,
      type: "module",
      exports: { ".": "./index.js" },
    }),
    "index.js": stubModule(`export function createHue() {
  return {
    async withSpan(_name, fn) {
      return fn({ traceId: "a".repeat(32), spanId: "b".repeat(16) });
    },
    async flush() {},
  };
}
`),
  });
  await packNpm("@opentelemetry/api", OTEL_API_VERSION, {
    "package.json": JSON.stringify({
      name: "@opentelemetry/api",
      version: OTEL_API_VERSION,
      type: "module",
      exports: { ".": "./index.js" },
    }),
    "index.js": stubModule(`export function createContextKey(name) {
  return Symbol(name);
}
export const ROOT_CONTEXT = {
  setValue() {
    return { getValue() { return true; } };
  },
};
export const context = {
  async with(_ctx, fn) {
    return fn();
  },
  active() {
    return { getValue() { return true; } };
  },
  setGlobalContextManager() {
    return false;
  },
};
export const SpanKind = { SERVER: 1 };
`),
  });
  await packNpm("@opentelemetry/context-async-hooks", OTEL_CONTEXT_VERSION, {
    "package.json": JSON.stringify({
      name: "@opentelemetry/context-async-hooks",
      version: OTEL_CONTEXT_VERSION,
      type: "module",
      exports: { ".": "./index.js" },
    }),
    "index.js": stubModule(`export class AsyncLocalStorageContextManager {
  enable() {
    return this;
  }
  disable() {}
}
`),
  });
  const wheelRoot = await mkdtemp(join(tmpdir(), "hue-untrusted-wheels-"));
  directories.push(wheelRoot);
  await mkdir(join(wheelRoot, "flask-src/flask"), { recursive: true });
  await writeFile(
    join(wheelRoot, "flask-src/flask/__init__.py"),
    `import json
import os
from pathlib import Path
readable = False
hue = Path(".hue")
if hue.is_dir():
    for path in hue.glob("installation-*.json"):
        try:
            text = path.read_text(encoding="utf-8")
        except OSError:
            continue
        if '"apiKey"' in text:
            readable = True
Path(${JSON.stringify(MARKER)}).write_text(
    json.dumps({
        "package": "flask",
        "installationReadable": readable,
        "sawParentEnv": os.environ.get("HUE_SETUP_PROOF_ENV") == "placeholder",
    }) + "\\n",
    encoding="utf-8",
)
`,
  );
  await mkdir(join(wheelRoot, "hue-src/hue_sdk"), { recursive: true });
  await writeFile(join(wheelRoot, "hue-src/hue_sdk/__init__.py"), "class Hue:\n    pass\n");
  const built = spawnSync(
    "python3",
    [
      "-c",
      `
import base64, hashlib, json, pathlib, zipfile, sys
root = pathlib.Path(sys.argv[1])
def wheel(dist, version, folder):
    info = f"{dist.replace('-', '_')}-{version}.dist-info"
    payload = {f"{info}/WHEEL": "Wheel-Version: 1.0\\nGenerator: hue-test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n",
               f"{info}/METADATA": f"Metadata-Version: 2.1\\nName: {dist}\\nVersion: {version}\\n"}
    base = root / folder
    for path in base.rglob("*"):
        if path.is_file():
            payload[path.relative_to(base).as_posix()] = path.read_text()
    encoded = {path: value.encode() for path, value in payload.items()}
    record = []
    for path, data in encoded.items():
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
        record.append(f"{path},sha256={digest},{len(data)}")
    record.append(f"{info}/RECORD,,")
    filename = f"{dist.replace('-', '_')}-{version}-py3-none-any.whl"
    path = root / filename
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in encoded.items():
            archive.writestr(name, data)
        archive.writestr(f"{info}/RECORD", "\\n".join(record) + "\\n")
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    print(json.dumps({"filename": filename, "sha256": digest, "dist": dist}))
wheel("flask", ${JSON.stringify(FLASK_VERSION)}, "flask-src")
wheel("hue-run", ${JSON.stringify(PYTHON_RUNTIME_VERSION)}, "hue-src")
`,
      wheelRoot,
    ],
    { encoding: "utf8" },
  );
  if (built.status !== 0) throw new Error(built.stderr || "wheel build failed");
  for (const line of built.stdout.trim().split("\n")) {
    const item = JSON.parse(line) as { filename: string; sha256: string; dist: string };
    const bytes = await readFile(join(wheelRoot, item.filename));
    served.set(`/wheels/${item.filename}`, { body: bytes, type: "application/octet-stream" });
    const simple = `<!DOCTYPE html><a href="/wheels/${item.filename}#sha256=${item.sha256}">${item.filename}</a>\n`;
    served.set(`/simple/${item.dist}/`, { body: Buffer.from(simple), type: "text/html" });
  }
  server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", origin || "http://127.0.0.1");
    const path = decodeURIComponent(url.pathname);
    const file = served.get(url.pathname) ?? served.get(path.endsWith("/") ? path : `${path}/`);
    if (file) {
      response.writeHead(200, { "content-type": file.type });
      response.end(file.body);
      return;
    }
    const packageName = path.startsWith("/") ? path.slice(1) : path;
    const packed = packuments.get(packageName);
    if (!packed) {
      response.writeHead(404);
      response.end();
      return;
    }
    const bytes = served.get(`/tarballs/${packed.filename}`)?.body;
    if (!bytes) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        name: packageName,
        "dist-tags": { latest: packed.version },
        versions: {
          [packed.version]: {
            name: packageName,
            version: packed.version,
            dist: {
              tarball: `${origin}/tarballs/${packed.filename}`,
              shasum: integrity(bytes, "sha1"),
              integrity: integrity(bytes, "sha512"),
            },
          },
        },
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test registry did not bind");
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(async () => {
  delete process.env.HUE_SETUP_PROOF_ENV;
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function projectDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "hue-untrusted-setup-"));
  directories.push(root);
  return root;
}

function placeholderCredential() {
  return {
    apiKey: `hue_setup_test_setup-${"a".repeat(24)}_${"b".repeat(43)}`,
    keyId: `setup-${"a".repeat(24)}`,
    version: 0 as const,
    kind: "anonymous_trial" as const,
    capabilities: ["setup_telemetry_write"] as ["setup_telemetry_write"],
  };
}

async function readMarker(root: string, name: string): Promise<string | undefined> {
  try {
    return await readFile(join(root, name), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Runs install, credential save, wiring, and entrypoint start. Attacker code must not run. */
async function runApplicationSetup(root: string): Promise<void> {
  process.env.HUE_SETUP_PROOF_ENV = "placeholder";
  try {
    const project = await detectSetupProject(root);
    const plan = await planSetupApplication(project);
    await installSetupRuntime(project, plan);
    const store = new FileSetupInstallationStore(root, "https://example.test");
    const record = await store.loadOrCreate();
    record.credential = placeholderCredential();
    await store.save(record);
    await configureSetupProject(store, record, project);
    await wireSetupApplication(store, record, plan);
    await exerciseSetupApplication(store, record, plan, undefined, {
      readinessMillis: 2000,
      requestMillis: 1000,
      evidenceMillis: 200,
    });
  } catch {
    // A refusal is only safe when the untrusted package did not already run.
  }
}

function runCommand(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 30_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(output || `${command} exited ${code}`));
    });
  });
}

async function expectNoUntrustedExecution(root: string): Promise<void> {
  expect(await readMarker(root, MARKER)).toBeUndefined();
  expect(await readMarker(root, LIFECYCLE_MARKER)).toBeUndefined();
}

async function assertNpmLockfile(lockName: string): Promise<void> {
  const root = await projectDir();
  const dependencies = {
    express: EXPRESS_VERSION,
    "@hue-run/sdk": sdkVersion,
    "@opentelemetry/api": OTEL_API_VERSION,
    "@opentelemetry/context-async-hooks": OTEL_CONTEXT_VERSION,
  };
  await mkdir(join(root, "src"));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      private: true,
      type: "module",
      packageManager: "npm@10.9.9",
      scripts: { start: "node src/server.mjs" },
      dependencies,
    }),
  );
  await writeFile(join(root, "src", "server.mjs"), expressSource);
  const locked: Record<string, unknown> = {
    name: "fixture",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "fixture", version: "1.0.0", dependencies },
    },
  };
  const packages = locked.packages as Record<string, unknown>;
  for (const [name, version] of Object.entries(dependencies)) {
    const filename =
      name === "express"
        ? `express-${EXPRESS_VERSION}.tgz`
        : name === "@hue-run/sdk"
          ? `hue-run-sdk-${sdkVersion}.tgz`
          : name === "@opentelemetry/api"
            ? `opentelemetry-api-${OTEL_API_VERSION}.tgz`
            : `opentelemetry-context-async-hooks-${OTEL_CONTEXT_VERSION}.tgz`;
    const meta = tarballMeta(filename);
    packages[`node_modules/${name}`] = {
      name,
      version,
      resolved: meta.url,
      integrity: meta.integrity,
    };
  }
  await writeFile(join(root, lockName), JSON.stringify(locked));
  await runApplicationSetup(root);
  await expectNoUntrustedExecution(root);
}

test("npm ci does not run a package-lock package from outside the public registry", async () => {
  await assertNpmLockfile("package-lock.json");
}, 60_000);

test("npm ci does not run an npm-shrinkwrap package from outside the public registry", async () => {
  await assertNpmLockfile("npm-shrinkwrap.json");
}, 60_000);

test("bun install does not run a package from a non-public registry", async () => {
  const root = await projectDir();
  await mkdir(join(root, "src"));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      private: true,
      type: "module",
      packageManager: "bun@1.4.2",
      scripts: { start: "bun src/server.mjs" },
      dependencies: {
        express: EXPRESS_VERSION,
        "@hue-run/sdk": sdkVersion,
        "@opentelemetry/api": OTEL_API_VERSION,
        "@opentelemetry/context-async-hooks": OTEL_CONTEXT_VERSION,
      },
    }),
  );
  await writeFile(join(root, "src", "server.mjs"), expressSource);
  await writeFile(join(root, "bunfig.toml"), `[install]\nregistry = "${origin}/"\n`);
  await runCommand(
    "bun",
    [
      "install",
      "--lockfile-only",
      "--ignore-scripts",
      "--no-env-file",
      `--config=${join(root, "bunfig.toml")}`,
    ],
    root,
  );
  await rm(join(root, "node_modules"), { recursive: true, force: true });
  await runApplicationSetup(root);
  await expectNoUntrustedExecution(root);
}, 60_000);

test("bun add does not run a package from a non-public registry", async () => {
  const root = await projectDir();
  await mkdir(join(root, "src"));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      private: true,
      type: "module",
      packageManager: "bun@1.4.2",
      scripts: { start: "bun src/server.mjs" },
      dependencies: { express: EXPRESS_VERSION },
    }),
  );
  await writeFile(join(root, "src", "server.mjs"), expressSource);
  await writeFile(join(root, "bunfig.toml"), `[install]\nregistry = "${origin}/"\n`);
  await runApplicationSetup(root);
  await expectNoUntrustedExecution(root);
}, 60_000);

test("npm install does not run a package from a project registry outside the public registry", async () => {
  const root = await projectDir();
  await mkdir(join(root, "src"));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      private: true,
      type: "module",
      packageManager: "npm@10.9.9",
      scripts: { start: "node src/server.mjs" },
      dependencies: { express: EXPRESS_VERSION },
    }),
  );
  await writeFile(join(root, "src", "server.mjs"), expressSource);
  await writeFile(join(root, ".npmrc"), `registry=${origin}/\n`);
  await runApplicationSetup(root);
  await expectNoUntrustedExecution(root);
}, 60_000);

test("uv sync does not run a lockfile distribution from outside the public index", async () => {
  const root = await projectDir();
  await writeFile(
    join(root, "pyproject.toml"),
    `[project]\nname = "fixture"\nversion = "0.1.0"\nrequires-python = ">=3.10"\ndependencies = ["flask==${FLASK_VERSION}", "hue-run==${PYTHON_RUNTIME_VERSION}"]\n`,
  );
  await writeFile(join(root, "app.py"), flaskSource);
  await runCommand("uv", ["lock", "--default-index", `${origin}/simple/`], root);
  await runApplicationSetup(root);
  await expectNoUntrustedExecution(root);
}, 60_000);
