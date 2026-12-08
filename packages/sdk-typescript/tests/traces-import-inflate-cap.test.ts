import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { gzipSync } from "node:zlib";
import { runTracesCommand } from "../src/cli/traces-import.js";
import {
  MAX_BATCH_DECODED_BYTES,
  sha256Hex,
  traceImportLimits,
} from "../src/cli/traces-import-convert.js";

/**
 * Receipt inflate must stop at the prepared decoded cap. These tests fail while
 * `spanIdsOf` gunzips a batch with no maxOutputLength: a gzip under the 4 MiB
 * compressed cap expands, the upload reads its span ids, and the process keeps
 * the inflated bytes. Node's default cap is the buffer length limit, so the same
 * path grows until that limit or the machine is exhausted.
 */

const TOKEN = `hue_it_${"c".repeat(43)}`;
const IMPORT_ID = "3f2c1a0e-5b6d-4c7e-8f90-a1b2c3d4e5f6";
const TRACE_ID = "11".repeat(16);
const SMALL_SPAN = "0123456789abcdef";
const BOMB_SPAN = "fedcba9876543210";
/** Past the decoded cap by enough that a full inflate cannot hide in the cap's slack. */
const BOMB_DECODED_BYTES = 12 * 1024 * 1024;
/** A capped inflate keeps about one decoded-cap of chunks. A full 12 MiB inflate sits above this. */
const INFLATE_CEILING_BYTES = 6 * 1024 * 1024;

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function batchJson(spanId: string, totalBytes: number): Buffer {
  const prefix = `{"resourceSpans":[{"scopeSpans":[{"spans":[{"spanId":"${spanId}","name":"`;
  const suffix = `"}]}]}]}`;
  const pad = totalBytes - prefix.length - suffix.length;
  if (pad < 1) throw new Error(`batch JSON needs more than ${totalBytes} bytes of frame`);
  return Buffer.from(prefix + "a".repeat(pad) + suffix);
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

interface BundleFile {
  bytes: Buffer;
  sha256: string;
  /** Manifest `bytes`. Defaults to the file length, which must sit inside the compressed cap. */
  declaredBytes?: number;
}

async function writeBundle(file: BundleFile, progress?: { importUrl: string }): Promise<string> {
  const declaredBytes = file.declaredBytes ?? file.bytes.byteLength;
  const manifest = {
    version: 1 as const,
    source: { formats: ["otlp_json" as const], helper: "hue-traces-import" },
    traces: [
      {
        trace_id: TRACE_ID,
        span_count: 1,
        batches: [{ sha256: file.sha256, bytes: declaredBytes, span_count: 1 }],
        blobs: [],
        origin: "unknown" as const,
      },
    ],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const directory = await mkdtemp(join(tmpdir(), "hue-import-inflate-"));
  directories.push(directory);
  await writeFile(join(directory, "manifest.json"), manifestBytes);
  await writeFile(join(directory, `${TRACE_ID}.${file.sha256}.json.gz`), file.bytes);
  await writeFile(join(directory, "authorization"), `${TOKEN}\n`);
  if (progress) {
    await writeFile(
      join(directory, "progress.json"),
      JSON.stringify({
        version: 1,
        manifest_digest: sha256Hex(manifestBytes),
        import_url: progress.importUrl,
        traces: {
          [TRACE_ID]: { state: "pending", blobs: [], batches: [file.sha256], conflicts: [] },
        },
      }),
    );
  }
  return directory;
}

function isReport(value: unknown): value is { state: string; traces: { verified: number } } {
  if (typeof value !== "object" || value === null) return false;
  if (!("state" in value) || typeof value.state !== "string") return false;
  if (!("traces" in value) || typeof value.traces !== "object" || value.traces === null)
    return false;
  return "verified" in value.traces && typeof value.traces.verified === "number";
}

function parsedReport(stdout: string): { state: string; traces: { verified: number } } | undefined {
  try {
    const value: unknown = JSON.parse(stdout);
    return isReport(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

interface Drive {
  receipts: string[];
  batchPosts: number;
  manifestPosts: number;
  completed: boolean;
  verified: number;
  stderr: string;
  error: unknown;
  /** arrayBuffers growth while the command ran. A full inflate of the bomb stays in this count. */
  inflated: number;
  directory: string;
}

async function drive(options: {
  file: BundleFile;
  /** Progress already lists the batch, so the upload must not post it again. */
  resumed?: boolean;
  onBatch?: (directory: string) => Promise<void>;
}): Promise<Drive> {
  const receipts: string[] = [];
  let batchPosts = 0;
  let manifestPosts = 0;
  let directory = "";
  let peak = 0;
  const sample = () => {
    peak = Math.max(peak, process.memoryUsage().arrayBuffers);
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      sample();
      const url = new URL(request.url);
      const action = url.pathname.slice(`/api/v1/trace-imports/${IMPORT_ID}`.length);
      if (request.method === "POST" && action === "/batches") {
        batchPosts += 1;
        await options.onBatch?.(directory);
        sample();
        return Response.json({});
      }
      if (request.method === "GET" && action === `/traces/${TRACE_ID}/receipt`) {
        receipts.push(...url.searchParams.getAll("expectedSpanId"));
        sample();
        return Response.json({ missingSpanIds: [] });
      }
      if (request.method === "PUT" && action === "/manifest") {
        manifestPosts += 1;
        return Response.json(
          { trace_import: { id: IMPORT_ID, state: "registered" } },
          { status: 201 },
        );
      }
      return Response.json({});
    },
  });
  const importUrl = `http://127.0.0.1:${server.port}/api/v1/trace-imports/${IMPORT_ID}`;
  directory = await writeBundle(options.file, options.resumed ? { importUrl } : undefined);
  Bun.gc(true);
  const before = process.memoryUsage().arrayBuffers;
  const timer = setInterval(sample, 0);
  let code = 0;
  let stdout = "";
  let stderr = "";
  let error: unknown;
  try {
    code = await runTracesCommand(
      [
        "import",
        "upload",
        directory,
        "--authorization-file",
        join(directory, "authorization"),
        "--import-url",
        importUrl,
        "--json",
      ],
      {
        sleep: async () => {},
        onInterrupt: () => () => {},
        checkpointIntervalMs: 0,
        stdout: new Writable({
          write(chunk, _encoding, done) {
            stdout += String(chunk);
            done();
          },
        }),
        stderr: new Writable({
          write(chunk, _encoding, done) {
            stderr += String(chunk);
            done();
          },
        }),
      },
    );
  } catch (caught) {
    error = caught;
    sample();
  } finally {
    clearInterval(timer);
    sample();
    server.stop(true);
  }
  const report = stdout ? parsedReport(stdout) : undefined;
  return {
    receipts,
    batchPosts,
    manifestPosts,
    completed: error === undefined && code === 0 && report?.state === "completed",
    verified: report?.traces.verified ?? 0,
    stderr,
    error,
    inflated: peak - before,
    directory,
  };
}

function bomb(spanId: string): BundleFile {
  const decoded = batchJson(spanId, BOMB_DECODED_BYTES);
  const bytes = gzipSync(decoded);
  return { bytes, sha256: sha256(bytes) };
}

describe("hue traces import upload receipt inflate", () => {
  test("accepts a batch whose decoded gzip payload is the prepared cap", async () => {
    const decoded = batchJson(SMALL_SPAN, MAX_BATCH_DECODED_BYTES);
    expect(decoded.byteLength).toBe(MAX_BATCH_DECODED_BYTES);
    const bytes = gzipSync(decoded);
    expect(bytes.byteLength).toBeLessThanOrEqual(traceImportLimits.batchBytes);
    const result = await drive({ file: { bytes, sha256: sha256(bytes) } });
    expect(result.error).toBeUndefined();
    expect(result.manifestPosts).toBe(1);
    expect(result.batchPosts).toBe(1);
    expect(result.receipts).toEqual([SMALL_SPAN]);
    expect(result.completed).toBe(true);
    expect(result.verified).toBe(1);
  });

  test("refuses an acknowledged batch whose gzip expands past the decoded cap", async () => {
    const file = bomb(BOMB_SPAN);
    expect(file.bytes.byteLength).toBeLessThanOrEqual(traceImportLimits.batchBytes);
    expect(file.bytes.byteLength).toBeGreaterThan(0);
    const result = await drive({ file });
    expect(result.manifestPosts).toBe(1);
    expect(result.batchPosts).toBe(1);
    expect(result.receipts).not.toContain(BOMB_SPAN);
    expect(result.completed).toBe(false);
    expect(result.verified).toBe(0);
    expect(result.inflated).toBeLessThan(INFLATE_CEILING_BYTES);
  });

  test("refuses that batch on resume without posting it again", async () => {
    const file = bomb(BOMB_SPAN);
    const result = await drive({ file, resumed: true });
    expect(result.manifestPosts).toBe(1);
    expect(result.batchPosts).toBe(0);
    expect(result.receipts).not.toContain(BOMB_SPAN);
    expect(result.completed).toBe(false);
    expect(result.verified).toBe(0);
    expect(result.inflated).toBeLessThan(INFLATE_CEILING_BYTES);
  });

  test("refuses a resumed file larger than the compressed cap without reading its span id", async () => {
    const decoded = batchJson(BOMB_SPAN, traceImportLimits.batchBytes + 64 * 1024);
    const bytes = gzipSync(decoded, { level: 0 });
    expect(bytes.byteLength).toBeGreaterThan(traceImportLimits.batchBytes);
    const result = await drive({
      file: { bytes, sha256: sha256(bytes), declaredBytes: 1024 },
      resumed: true,
    });
    expect(result.manifestPosts).toBe(1);
    expect(result.batchPosts).toBe(0);
    expect(result.receipts).not.toContain(BOMB_SPAN);
    expect(result.completed).toBe(false);
    expect(result.verified).toBe(0);
  });

  test("refuses a batch file swapped for an oversized gzip after the compressed check", async () => {
    const decoded = batchJson(SMALL_SPAN, 128);
    const bytes = gzipSync(decoded);
    const original: BundleFile = { bytes, sha256: sha256(bytes) };
    const replacement = bomb(BOMB_SPAN);
    let swapped = false;
    const result = await drive({
      file: original,
      onBatch: async (directory) => {
        await writeFile(
          join(directory, `${TRACE_ID}.${original.sha256}.json.gz`),
          replacement.bytes,
        );
        swapped = true;
      },
    });
    expect(swapped).toBe(true);
    expect(result.manifestPosts).toBe(1);
    expect(result.batchPosts).toBe(1);
    expect(result.receipts).not.toContain(BOMB_SPAN);
    expect(result.inflated).toBeLessThan(INFLATE_CEILING_BYTES);
    if (!result.receipts.includes(SMALL_SPAN)) {
      expect(result.completed).toBe(false);
      expect(result.verified).toBe(0);
    }
  });
});
