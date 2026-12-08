import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, open, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Writable } from "node:stream";
import { traceImportLimits, validateManifest } from "../src/cli/traces-import-convert.js";
import { MANIFEST_FILE, PROGRESS_FILE } from "../src/cli/traces-import-prepare.js";
import { runTracesCommand } from "../src/cli/traces-import.js";
import {
  uploadTraceBundle,
  UploadStop,
  type UploadReport,
} from "../src/cli/traces-import-upload.js";

// A prepared bundle is a directory the operator points `hue traces import upload` at. These tests
// are the bound on that read: a member over its cap, or a symlink or fifo standing in for one, is
// refused before the process reads the rest of it. They fail while the upload reads the whole
// member first (or follows a link) and pass once that read is capped.

const runFifo = promisify(execFile);
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const TRACE = "0af7651916cd43dd8448eb211c80319c";
const TOKEN = `hue_it_${"b".repeat(43)}`;
const IMPORT_ID = "3f2c1a0e-5b6d-4c7e-8f90-a1b2c3d4e5f6";
const IMPORT_URL = `http://127.0.0.1/api/v1/trace-imports/${IMPORT_ID}`;
/** How far past the cap the fixture file extends. Larger than SLACK, so a full read cannot pass. */
const OVERSHOOT = 8 * 1024 * 1024;
/** Room for the manifest, a size probe, and /proc accounting. Not room for the overshoot. */
const SLACK = 1024 * 1024;
const REFUSE_MS = 2_000;
const DECLARED_BLOB = 64;

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

class ReadDidNotFinish extends Error {
  constructor() {
    super("the upload was still reading when the size limit required it to have refused");
    this.name = "ReadDidNotFinish";
  }
}

interface Call {
  method: string;
  path: string;
  bytes: number;
}
type Outcome = { settled: "report"; report: UploadReport } | { settled: "thrown"; error: unknown };

async function scratch(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "hue-import-bounds-"));
  directories.push(directory);
  return directory;
}

async function processBytesRead(): Promise<number> {
  const text = await readFile("/proc/self/io", "utf8");
  const line = text.split("\n").find((item) => item.startsWith("rchar:"));
  if (!line) throw new Error("/proc/self/io has no rchar");
  return Number(line.slice("rchar:".length).trim());
}

async function sparse(path: string, size: number): Promise<void> {
  const handle = await open(path, "w");
  await handle.truncate(size);
  await handle.close();
}

async function grow(path: string, size: number): Promise<void> {
  const handle = await open(path, "r+");
  await handle.truncate(size);
  await handle.close();
}

async function makeFifo(path: string): Promise<void> {
  await runFifo("mkfifo", [path]);
}

/** Opens the write end so a blocked read of this fifo can finish, then closes it. */
async function unblockFifo(path: string): Promise<void> {
  const handle = await open(path, "w");
  await handle.close();
}

function bodyBytes(body: RequestInit["body"]): number {
  if (typeof body === "string") return Buffer.byteLength(body);
  if (body instanceof Uint8Array) return body.byteLength;
  return 0;
}

function registered(): Response {
  return Response.json(
    { trace_import: { id: IMPORT_ID, state: "registered" }, registered: true },
    { status: 201 },
  );
}

async function settleWithin<T>(work: Promise<T>, unblock: () => Promise<void>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ReadDidNotFinish()), REFUSE_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } catch (error) {
    if (error instanceof ReadDidNotFinish) {
      await unblock();
      await work.catch(() => {});
    }
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function upload(
  directory: string,
  hooks: {
    fetch?: (input: string, init: RequestInit) => Promise<Response>;
    unblock?: () => Promise<void>;
  } = {},
): Promise<{ calls: Call[]; read: number; outcome: Outcome }> {
  const calls: Call[] = [];
  const fetch = async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    calls.push({ method: init.method ?? "GET", path: url.pathname, bytes: bodyBytes(init.body) });
    if (hooks.fetch) return hooks.fetch(input, init);
    throw new Error(`upload reached the network at ${url.pathname}`);
  };
  const before = await processBytesRead();
  const work = uploadTraceBundle(
    { directory, token: TOKEN, importUrl: IMPORT_URL },
    {
      fetch,
      sleep: async () => {},
      onInterrupt: () => () => {},
      checkpointIntervalMs: 0,
      progress: () => {},
    },
  );
  let outcome: Outcome;
  try {
    outcome = {
      settled: "report",
      report: await settleWithin(work, hooks.unblock ?? (async () => {})),
    };
  } catch (error) {
    outcome = { settled: "thrown", error };
  }
  return { calls, read: (await processBytesRead()) - before, outcome };
}

function refusalOf(outcome: Outcome): { code: string; message: string } {
  if (outcome.settled === "thrown") {
    if (outcome.error instanceof ReadDidNotFinish) throw outcome.error;
    expect(outcome.error).toBeInstanceOf(UploadStop);
    if (!(outcome.error instanceof UploadStop))
      throw new Error("upload rejected with another error");
    return { code: outcome.error.code, message: outcome.error.message };
  }
  expect(outcome.report.state).toBe("failed");
  const error = outcome.report.error;
  expect(error).toBeDefined();
  if (!error) throw new Error("failed report without an error");
  return error;
}

async function assertUntouched(directory: string): Promise<void> {
  const entries = await readdir(directory);
  expect(entries).not.toContain(PROGRESS_FILE);
  expect(entries.some((name) => name.endsWith(".tmp"))).toBe(false);
}

function batchPath(directory: string, digest: string): string {
  return join(directory, `${TRACE}.${digest}.json.gz`);
}

function blobPath(directory: string, digest: string): string {
  return join(directory, `${digest}.blob`);
}

async function writeManifest(
  directory: string,
  members: {
    batches: { sha256: string; bytes: number; span_count: number }[];
    blobs?: { sha256: string; byte_size: number; content_type: string }[];
  },
): Promise<void> {
  const manifest = {
    version: 1,
    source: { formats: ["otlp_json"], helper: "hue-sdk-typescript/0.32.0" },
    traces: [
      {
        trace_id: TRACE,
        span_count: members.batches.reduce((sum, batch) => sum + batch.span_count, 0),
        batches: members.batches,
        blobs: members.blobs ?? [],
      },
    ],
  };
  expect(validateManifest(manifest)).toBeUndefined();
  await writeFile(join(directory, MANIFEST_FILE), JSON.stringify(manifest));
}

const oneBatch = (digest: string, bytes: number) => [{ sha256: digest, bytes, span_count: 1 }];

/** Manifest registration, then a refusal. Enough for the upload to reach a member read. */
function manifestThenStop(
  beforeResponse?: (input: string) => Promise<void>,
): (input: string, init: RequestInit) => Promise<Response> {
  return async (input) => {
    const path = new URL(input).pathname;
    if (beforeResponse) await beforeResponse(input);
    if (path.endsWith("/manifest")) return registered();
    return Response.json({ error: "not used", code: "test_stop" }, { status: 400 });
  };
}

describe("hue traces import upload read bounds", () => {
  test("the upload command refuses a manifest over 32 MiB without reading the file", async () => {
    const root = await scratch();
    const directory = join(root, "bundle");
    await writeFile(join(root, "authorization.txt"), `${TOKEN}\n${IMPORT_URL}\n`);
    await mkdir(directory);
    await sparse(join(directory, MANIFEST_FILE), traceImportLimits.manifestBytes + OVERSHOOT);
    let stdout = "";
    let stderr = "";
    const before = await processBytesRead();
    const code = await runTracesCommand(
      [
        "import",
        "upload",
        directory,
        "--authorization-file",
        join(root, "authorization.txt"),
        "--json",
      ],
      {
        stdout: new Writable({
          write: (chunk, _encoding, done) => ((stdout += String(chunk)), done()),
        }),
        stderr: new Writable({
          write: (chunk, _encoding, done) => ((stderr += String(chunk)), done()),
        }),
        sleep: async () => {},
        onInterrupt: () => () => {},
        fetch: async () => {
          throw new Error("upload reached the network");
        },
      },
    );
    const read = (await processBytesRead()) - before;
    expect(read).toBeLessThanOrEqual(traceImportLimits.manifestBytes + SLACK);
    expect(code).toBe(1);
    expect(`${stderr}\n${stdout}`).toMatch(/32 MiB|over the/);
    await assertUntouched(directory);
  }, 20_000);

  test("refuses a manifest symlink without reading or registering it", async () => {
    const directory = await scratch();
    const digest = "ab".repeat(32);
    await writeManifest(directory, { batches: oneBatch(digest, 1) });
    await writeFile(batchPath(directory, digest), "x");
    await writeFile(
      join(directory, "payload.json"),
      await readFile(join(directory, MANIFEST_FILE)),
    );
    await rm(join(directory, MANIFEST_FILE));
    await symlink(join(directory, "payload.json"), join(directory, MANIFEST_FILE));
    const { calls, outcome } = await upload(directory);
    expect(calls).toHaveLength(0);
    const stop = refusalOf(outcome);
    expect(stop.code).toBe("bundle_invalid");
    expect(stop.message).toMatch(/symbolic link|not a regular file/);
    await assertUntouched(directory);
  });

  test("refuses a manifest fifo without waiting for a writer", async () => {
    const directory = await scratch();
    const manifest = join(directory, MANIFEST_FILE);
    await makeFifo(manifest);
    const { outcome } = await upload(directory, { unblock: () => unblockFifo(manifest) });
    const stop = refusalOf(outcome);
    expect(stop.code).toBe("bundle_invalid");
    expect(stop.message).toMatch(/symbolic link|not a regular file/);
    await assertUntouched(directory);
  });

  test("refuses a batch over 4 MiB without reading the file or posting it", async () => {
    const directory = await scratch();
    const digest = "ab".repeat(32);
    await writeManifest(directory, { batches: oneBatch(digest, 1) });
    const path = batchPath(directory, digest);
    await sparse(path, traceImportLimits.batchBytes + OVERSHOOT);
    const { calls, read, outcome } = await upload(directory, { fetch: manifestThenStop() });
    expect(read).toBeLessThanOrEqual(traceImportLimits.batchBytes + SLACK);
    expect(calls.some((call) => call.path.endsWith("/batches"))).toBe(false);
    const stop = refusalOf(outcome);
    expect(stop.code).toBe("bundle_invalid");
    expect(stop.message).toMatch(/4 MiB|over the|larger than|regular file/);
    await assertUntouched(directory);
  });

  test("refuses a batch that grows past 4 MiB after the presence check", async () => {
    const directory = await scratch();
    const digest = "ab".repeat(32);
    const path = batchPath(directory, digest);
    await writeManifest(directory, { batches: oneBatch(digest, 1) });
    await writeFile(path, "x");
    const { calls, read, outcome } = await upload(directory, {
      // The presence stat has already returned. Growing the file here is the gap before the read.
      fetch: manifestThenStop(async (input) => {
        if (new URL(input).pathname.endsWith("/manifest"))
          await grow(path, traceImportLimits.batchBytes + OVERSHOOT);
      }),
    });
    expect(read).toBeLessThanOrEqual(traceImportLimits.batchBytes + SLACK);
    expect(
      calls.filter((call) => call.path.endsWith("/batches")).every((call) => call.bytes <= 1),
    ).toBe(true);
    const stop = refusalOf(outcome);
    expect(stop.code).toBe("bundle_invalid");
    expect(stop.message).toMatch(/4 MiB|over the|larger than|regular file/);
    await assertUntouched(directory);
  });

  test("refuses a batch replaced by a symlink to a fifo after the presence check", async () => {
    const directory = await scratch();
    const digest = "ab".repeat(32);
    const path = batchPath(directory, digest);
    const fifo = join(directory, "device");
    await writeManifest(directory, { batches: oneBatch(digest, 1) });
    await writeFile(path, "x");
    await makeFifo(fifo);
    const { outcome } = await upload(directory, {
      unblock: () => unblockFifo(fifo),
      fetch: manifestThenStop(async (input) => {
        if (!new URL(input).pathname.endsWith("/manifest")) return;
        await rm(path);
        await symlink(fifo, path);
      }),
    });
    const stop = refusalOf(outcome);
    expect(stop.code).toBe("bundle_invalid");
    expect(stop.message).toMatch(/symbolic link|not a regular file/);
    await assertUntouched(directory);
  });

  test("refuses a batch symlink whose target matches the declared bytes", async () => {
    const directory = await scratch();
    const bytes = Buffer.from("batch-bytes");
    const digest = sha256(bytes);
    await writeManifest(directory, { batches: oneBatch(digest, bytes.byteLength) });
    await writeFile(join(directory, "payload.bin"), bytes);
    await symlink(join(directory, "payload.bin"), batchPath(directory, digest));
    const { calls, outcome } = await upload(directory, { fetch: manifestThenStop() });
    expect(calls.some((call) => call.path.endsWith("/batches"))).toBe(false);
    const stop = refusalOf(outcome);
    expect(stop.code).toBe("bundle_invalid");
    expect(stop.message).toMatch(/symbolic link|not a regular file/);
  });

  test("refuses a large value over its declared size without reading the file or posting it", async () => {
    const directory = await scratch();
    const batchDigest = "ab".repeat(32);
    const blobDigest = "cd".repeat(32);
    await writeManifest(directory, {
      batches: oneBatch(batchDigest, 1),
      blobs: [{ sha256: blobDigest, byte_size: DECLARED_BLOB, content_type: "text/plain" }],
    });
    await writeFile(batchPath(directory, batchDigest), "x");
    await sparse(blobPath(directory, blobDigest), OVERSHOOT);
    const { calls, read, outcome } = await upload(directory, { fetch: manifestThenStop() });
    expect(read).toBeLessThanOrEqual(DECLARED_BLOB + SLACK);
    expect(calls.some((call) => call.path.endsWith("/blobs"))).toBe(false);
    const stop = refusalOf(outcome);
    expect(stop.code).toBe("bundle_invalid");
    expect(stop.message).toMatch(/larger than|over the|regular file|byte/);
    await assertUntouched(directory);
  });

  test("refuses a large value that grows past its declared size after the presence check", async () => {
    const directory = await scratch();
    const batchDigest = "ab".repeat(32);
    const blobDigest = "cd".repeat(32);
    const path = blobPath(directory, blobDigest);
    await writeManifest(directory, {
      batches: oneBatch(batchDigest, 1),
      blobs: [{ sha256: blobDigest, byte_size: DECLARED_BLOB, content_type: "text/plain" }],
    });
    await writeFile(batchPath(directory, batchDigest), "x");
    await writeFile(path, "y".repeat(DECLARED_BLOB));
    const { calls, read, outcome } = await upload(directory, {
      fetch: manifestThenStop(async (input) => {
        if (new URL(input).pathname.endsWith("/manifest")) await grow(path, OVERSHOOT);
      }),
    });
    expect(read).toBeLessThanOrEqual(DECLARED_BLOB + SLACK);
    expect(calls.some((call) => call.path.endsWith("/blobs"))).toBe(false);
    const stop = refusalOf(outcome);
    expect(stop.code).toBe("bundle_invalid");
    expect(stop.message).toMatch(/larger than|over the|regular file|byte/);
    await assertUntouched(directory);
  });

  test("refuses a large value replaced by a symlink to a fifo after the presence check", async () => {
    const directory = await scratch();
    const batchDigest = "ab".repeat(32);
    const blobDigest = "cd".repeat(32);
    const path = blobPath(directory, blobDigest);
    const fifo = join(directory, "device");
    await writeManifest(directory, {
      batches: oneBatch(batchDigest, 1),
      blobs: [{ sha256: blobDigest, byte_size: DECLARED_BLOB, content_type: "text/plain" }],
    });
    await writeFile(batchPath(directory, batchDigest), "x");
    await writeFile(path, "y".repeat(DECLARED_BLOB));
    await makeFifo(fifo);
    const { outcome } = await upload(directory, {
      unblock: () => unblockFifo(fifo),
      fetch: manifestThenStop(async (input) => {
        if (!new URL(input).pathname.endsWith("/manifest")) return;
        await rm(path);
        await symlink(fifo, path);
      }),
    });
    const stop = refusalOf(outcome);
    expect(stop.code).toBe("bundle_invalid");
    expect(stop.message).toMatch(/symbolic link|not a regular file/);
    await assertUntouched(directory);
  });

  test("refuses a large-value symlink whose target matches the declared bytes", async () => {
    const directory = await scratch();
    const batchDigest = "ab".repeat(32);
    const bytes = Buffer.from("y".repeat(DECLARED_BLOB));
    const blobDigest = sha256(bytes);
    await writeManifest(directory, {
      batches: oneBatch(batchDigest, 1),
      blobs: [{ sha256: blobDigest, byte_size: bytes.byteLength, content_type: "text/plain" }],
    });
    await writeFile(batchPath(directory, batchDigest), "x");
    await writeFile(join(directory, "payload.bin"), bytes);
    await symlink(join(directory, "payload.bin"), blobPath(directory, blobDigest));
    const { calls, outcome } = await upload(directory, { fetch: manifestThenStop() });
    expect(calls.some((call) => call.path.endsWith("/blobs"))).toBe(false);
    const stop = refusalOf(outcome);
    expect(stop.code).toBe("bundle_invalid");
    expect(stop.message).toMatch(/symbolic link|not a regular file/);
  });

  test("does not read a batch whole again when it grows after the batch was accepted", async () => {
    const directory = await scratch();
    const bytes = Buffer.from("batch-bytes");
    const digest = sha256(bytes);
    const path = batchPath(directory, digest);
    await writeManifest(directory, { batches: oneBatch(digest, bytes.byteLength) });
    await writeFile(path, bytes);
    const { read, outcome } = await upload(directory, {
      fetch: async (input) => {
        const pathName = new URL(input).pathname;
        if (pathName.endsWith("/manifest")) return registered();
        if (pathName.endsWith("/batches")) {
          await grow(path, traceImportLimits.batchBytes + OVERSHOOT);
          return Response.json({});
        }
        if (pathName.endsWith("/receipt")) return Response.json({ missingSpanIds: [] });
        if (pathName.endsWith("/reconcile")) return Response.json({});
        if (pathName.endsWith("/complete"))
          return Response.json({ trace_import: { id: IMPORT_ID, state: "completed" } });
        return Response.json({ error: "not used", code: "test_stop" }, { status: 400 });
      },
    });
    if (outcome.settled === "thrown" && outcome.error instanceof ReadDidNotFinish)
      throw outcome.error;
    expect(read).toBeLessThanOrEqual(traceImportLimits.batchBytes + SLACK);
  });

  test("refuses a progress fifo without waiting for a writer", async () => {
    const directory = await scratch();
    const digest = "ab".repeat(32);
    await writeManifest(directory, { batches: oneBatch(digest, 1) });
    await writeFile(batchPath(directory, digest), "x");
    const progress = join(directory, PROGRESS_FILE);
    await makeFifo(progress);
    const { outcome } = await upload(directory, { unblock: () => unblockFifo(progress) });
    const stop = refusalOf(outcome);
    expect(["progress_invalid", "bundle_invalid"]).toContain(stop.code);
    expect(stop.message).toMatch(/symbolic link|not a regular file/);
  });

  test("refuses a progress symlink without reading its target", async () => {
    const directory = await scratch();
    const digest = "ab".repeat(32);
    await writeManifest(directory, { batches: oneBatch(digest, 1) });
    await writeFile(batchPath(directory, digest), "x");
    const target = join(directory, "progress-target");
    await sparse(target, OVERSHOOT);
    await symlink(target, join(directory, PROGRESS_FILE));
    const { read, outcome } = await upload(directory);
    expect(read).toBeLessThanOrEqual(SLACK);
    const stop = refusalOf(outcome);
    expect(["progress_invalid", "bundle_invalid"]).toContain(stop.code);
    expect(stop.message).toMatch(/symbolic link|not a regular file/);
  });
});
