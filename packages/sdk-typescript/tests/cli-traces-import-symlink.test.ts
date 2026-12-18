import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

// A local user who can create a name in the import output directory plants the
// predictable temporary file as a symlink after prepare lists the directory and
// before the write. The plant happens at the open syscall, so a stat of that
// path between the listing and the open still loses.

const cli = join(import.meta.dir, "../src/setup/cli.ts");
const tracer = join(import.meta.dir, "fixtures/trace-import-symlink-race.py");
const SENTINEL = "sentinel-not-trace-bytes\n";
const TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
const BATCH_MARKER = "hue-import-symlink-batch-marker";
const BLOB_MARKER = "hue-import-symlink-blob-marker";
const IMPORT_ID = "3f2c1a0e-5b6d-4c7e-8f90-a1b2c3d4e5f6";
/** Placeholder shaped like an import authorization. Not a real credential. */
const TOKEN = `hue_it_${"a".repeat(43)}`;

const directories: string[] = [];
const stops: (() => void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "hue-import-symlink-"));
  directories.push(directory);
  return directory;
}

async function worldWritable(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await chmod(path, 0o777);
}

/** The bytes a mode-0666 file would expose if a temporary write followed a symlink. */
function leaked(bytes: Buffer): string | undefined {
  if (bytes.equals(Buffer.from(SENTINEL))) return undefined;
  const decoded =
    bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
  const text = decoded.toString("utf8");
  if (text.includes(BLOB_MARKER)) return "large value";
  if (text.includes(BATCH_MARKER)) return "batch";
  if (text.includes(TRACE_ID)) return "trace record";
  if (text.includes('"helper":"hue-sdk"') || text.includes('"traces"')) return "manifest";
  return `other contents (${bytes.byteLength} bytes)`;
}

async function expectPrivate(paths: string[]): Promise<void> {
  const exposed: Record<string, string> = {};
  for (const path of paths) {
    const kind = leaked(await readFile(path));
    if (kind) exposed[path] = kind;
  }
  expect(exposed).toEqual({});
}

async function sinkFile(directory: string, name: string): Promise<string> {
  const path = join(directory, `${name}.sink`);
  await writeFile(path, SENTINEL, { mode: 0o666 });
  await chmod(path, 0o666);
  return path;
}

function attackEnv(sinks: {
  manifest: string;
  batch: string;
  blob: string;
  progress: string;
}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HUE_ATTACK_SINK_MANIFEST: sinks.manifest,
    HUE_ATTACK_SINK_BATCH: sinks.batch,
    HUE_ATTACK_SINK_BLOB: sinks.blob,
    HUE_ATTACK_SINK_PROGRESS: sinks.progress,
  };
}

function run(
  args: string[],
  env: NodeJS.ProcessEnv,
  trace: boolean,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const program = trace ? "python3" : process.execPath;
  const programArgs = trace ? [tracer, "--", process.execPath, cli, ...args] : [cli, ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(program, programArgs, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out: ${args.join(" ")}\n${stderr}`));
    }, 60_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function traceFile(directory: string): Promise<string> {
  const path = join(directory, "trace.json");
  const span = {
    traceId: TRACE_ID,
    spanId: "b7ad6b7169203331",
    name: BATCH_MARKER,
    kind: 1,
    startTimeUnixNano: "1760000000000000000",
    endTimeUnixNano: "1760000002000000000",
    attributes: [
      {
        key: "gen_ai.prompt",
        value: { stringValue: `${"a".repeat(1024 * 1024)}${BLOB_MARKER}` },
      },
      { key: "user.id", value: { stringValue: "user-7" } },
    ],
    status: { code: 0 },
  };
  await writeFile(
    path,
    JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: "chatbot" } }],
          },
          scopeSpans: [{ scope: { name: "synthetic" }, spans: [span] }],
        },
      ],
    }),
  );
  return path;
}

describe("hue traces import temporary files", () => {
  test("prepare does not write a batch, large value, or manifest through a symlink planted after the output directory is listed", async () => {
    const root = await scratch();
    const input = await traceFile(root);
    const sinks = {
      manifest: await sinkFile(root, "manifest"),
      batch: await sinkFile(root, "batch"),
      blob: await sinkFile(root, "blob"),
      progress: await sinkFile(root, "progress"),
    };
    const parent = join(root, "parent");
    const target = join(root, "target");
    const linked = join(parent, "bundle.hue-import");
    await worldWritable(parent);
    await worldWritable(target);
    await symlink(target, linked);

    const throughLink = await run(
      ["traces", "import", "prepare", input, "--out", linked, "--json"],
      attackEnv(sinks),
      true,
    );
    expect(throughLink.stderr).not.toContain("trace-import-symlink-race:");
    await expectPrivate([sinks.manifest, sinks.batch, sinks.blob, sinks.progress]);
  });

  test("prepare does not write through a temp symlink in an output directory other users can write", async () => {
    const root = await scratch();
    const input = await traceFile(root);
    const reused = join(root, "reused");
    await worldWritable(reused);
    const sinks = {
      manifest: await sinkFile(root, "manifest"),
      batch: await sinkFile(root, "batch"),
      blob: await sinkFile(root, "blob"),
      progress: await sinkFile(root, "progress"),
    };
    const throughReused = await run(
      ["traces", "import", "prepare", input, "--out", reused, "--json"],
      attackEnv(sinks),
      true,
    );
    expect(throughReused.stderr).not.toContain("trace-import-symlink-race:");
    await expectPrivate([sinks.manifest, sinks.batch, sinks.blob, sinks.progress]);
  });

  test("upload does not write progress through a symlink planted on progress.json.tmp", async () => {
    const root = await scratch();
    const input = await traceFile(root);
    const prepared = join(root, "prepared");
    const preparing = await run(
      ["traces", "import", "prepare", input, "--out", prepared, "--json"],
      process.env,
      false,
    );
    expect(preparing.code).toBe(0);

    const shared = join(root, "shared");
    await cp(prepared, shared, { recursive: true });
    await chmod(shared, 0o777);
    const sinks = {
      manifest: await sinkFile(root, "manifest"),
      batch: await sinkFile(root, "batch"),
      blob: await sinkFile(root, "blob"),
      progress: await sinkFile(root, "progress"),
    };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (request.method === "PUT" && path.endsWith("/manifest"))
          return Response.json({ registered: true }, { status: 201 });
        if (request.method === "POST" && path.endsWith("/blobs"))
          return Response.json({ status: "exists" });
        if (request.method === "POST" && path.endsWith("/blobs/complete"))
          return Response.json({ status: "complete" });
        if (request.method === "POST" && path.endsWith("/batches")) return Response.json({});
        if (request.method === "GET" && path.endsWith("/receipt"))
          return Response.json({ missingSpanIds: [] });
        if (request.method === "POST" && path.endsWith("/reconcile")) return Response.json({});
        if (request.method === "POST" && path.endsWith("/complete")) return Response.json({});
        return new Response("no", { status: 404 });
      },
    });
    stops.push(() => server.stop(true));
    const importUrl = `http://127.0.0.1:${server.port}/api/v1/trace-imports/${IMPORT_ID}`;
    const authorization = join(root, "authorization.json");
    await writeFile(
      authorization,
      JSON.stringify({ authorization: TOKEN, upload_url: importUrl }),
      {
        mode: 0o600,
      },
    );
    const uploaded = await run(
      [
        "traces",
        "import",
        "upload",
        shared,
        "--authorization-file",
        authorization,
        "--import-url",
        importUrl,
        "--json",
      ],
      attackEnv(sinks),
      true,
    );
    expect(uploaded.stderr).not.toContain("trace-import-symlink-race:");
    await expectPrivate([sinks.progress]);
  });
});
