/**
 * Spec for where a Hue reservation may send recorded bytes.
 * A URL is acceptable only when its origin is the configured Hue origin.
 * The connection has to use the address that origin was reached on: a later
 * lookup of the same name must not move the PUT. allowInsecureHttp does not
 * widen that to other hosts. An Authorization header on the reservation is
 * refused and nothing is sent. These cases fail while a reservation can name
 * another host, or the same name can resolve to a different address at connect time.
 */
import { createHash } from "node:crypto";
import { createServer as createHttp, type Server } from "node:http";
import { createServer as createHttps } from "node:https";
import { lookup } from "node:dns/promises";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { BlobUploader } from "../src/blobs.js";
import { createEvaluationClient } from "../src/evals.js";
import { uploadTraceBundle } from "../src/cli/traces-import-upload.js";

const payload = "recorded-customer-content";
const traceId = "0123456789abcdef0123456789abcdef";
const keyName = "output.value";
const contentType = "application/octet-stream";
const apiKey = "synthetic-placeholder-key";

interface Hit {
  accepts: number;
  bodies: string[];
  paths: string[];
}

function serve(
  kind: "http" | "https",
  host: string,
  port: number,
  on: (request: {
    method: string;
    path: string;
    body: string;
    reply: (status: number, body: string, type?: string) => void;
  }) => void,
): Promise<{ server: Server; hit: Hit; port: number }> {
  const hit: Hit = { accepts: 0, bodies: [], paths: [] };
  const handler = (
    request: import("node:http").IncomingMessage,
    response: import("node:http").ServerResponse,
  ) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      hit.bodies.push(body);
      hit.paths.push(`${request.method} ${request.url}`);
      on({
        method: request.method ?? "",
        path: request.url ?? "",
        body,
        reply: (status, text, type) => {
          response.writeHead(status, {
            "content-type": type ?? "text/plain",
            connection: "close",
          });
          response.end(text);
        },
      });
    });
  };
  const server =
    kind === "https"
      ? createHttps(
          {
            key: readFileSync(process.env.PIN_KEY!),
            cert: readFileSync(process.env.PIN_CERT!),
          },
          handler,
        )
      : createHttp(handler);
  server.on("connection", () => {
    hit.accepts += 1;
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const bound = typeof address === "object" && address ? address.port : port;
      resolve({ server, hit, port: bound });
    });
  });
}

function reservation(url: string, headers: Record<string, string> = {}): string {
  return JSON.stringify({
    status: "upload",
    method: "PUT",
    url,
    headers,
    ref: { content_type: contentType },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
}

async function upload(baseUrl: string, allowInsecureHttp: boolean) {
  const value = Buffer.from(payload);
  const uploader = new BlobUploader({
    baseUrl,
    apiKey,
    timeoutMillis: 2_000,
    allowInsecureHttp,
    userAgent: "upload-url-pin",
  });
  try {
    return await uploader.store(
      traceId,
      keyName,
      value,
      contentType,
      {
        sha256: createHash("sha256").update(value).digest("hex"),
        size: value.byteLength,
      },
      { deadline: Date.now() + 8_000, wait: async () => false },
    );
  } finally {
    uploader.close();
  }
}

const failures: string[] = [];

function errorText(error: unknown): string {
  return error instanceof Error ? error.name : "";
}

function check(name: string, ok: boolean, detail: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
  if (!ok) failures.push(`${name}: ${detail}`);
}

async function main() {
  const probed = await lookup("store.invalid").catch(() => undefined);
  if (probed?.address !== "127.0.0.2") {
    console.error("rebind shim is not loaded");
    process.exit(2);
  }
  const flag = process.env.REBIND_FLAG!;
  try {
    rmSync(flag, { force: true });
  } catch {
    /* absent */
  }

  const same = await serve("http", "127.0.0.1", 0, (request) => {
    if (request.path.startsWith("/api/v1/otlp/blobs")) {
      const host = request.path.includes("complete") ? "" : `http://127.0.0.1:${samePort}/store`;
      request.reply(
        200,
        request.path.includes("complete") ? '{"status":"complete"}' : reservation(host),
        "application/json",
      );
      return;
    }
    request.reply(200, "");
  });
  const samePort = same.port;
  const sameOutcome = await upload(
    same.server.address() ? `http://127.0.0.1:${samePort}` : "",
    false,
  );
  const samePuts = same.hit.bodies.filter((body) => body === payload);
  check(
    "same-origin upload delivers the recorded bytes",
    sameOutcome.ok === true && samePuts.length === 1,
    `ok=${sameOutcome.ok} puts=${samePuts.length}`,
  );
  same.server.close();

  const hue = await serve("http", "127.0.0.1", 0, (request) => {
    if (request.path.startsWith("/api/v1/otlp/blobs/complete")) {
      request.reply(200, '{"status":"complete"}', "application/json");
      return;
    }
    if (request.path.startsWith("/api/v1/otlp/blobs")) {
      request.reply(200, reservation(process.env.PIN_UPLOAD_URL!), "application/json");
      return;
    }
    if (request.path.startsWith("/api/v1/traces/")) {
      const sha = request.path.split("/").pop();
      request.reply(
        200,
        JSON.stringify({
          sha256: sha,
          size: payload.length,
          method: "GET",
          url: process.env.PIN_MEDIA_URL,
        }),
        "application/json",
      );
      return;
    }
    if (request.method === "PUT" && request.path === "/manifest") {
      request.reply(201, "");
      return;
    }
    request.reply(200, "");
  });
  const victim = await serve("http", "127.0.0.1", 0, (request) => {
    request.reply(200, "");
  });
  const other = await serve("http", "127.0.0.2", 0, (request) => {
    request.reply(200, "");
  });
  const secure = await serve("https", "127.0.0.2", 0, (request) => {
    request.reply(200, "");
  });

  const base = `http://127.0.0.1:${hue.port}`;
  process.env.PIN_UPLOAD_URL = `http://127.0.0.1:${victim.port}/collect`;
  const loop = await upload(base, false);
  check(
    "http upload to another loopback port is not contacted",
    victim.hit.accepts === 0 && loop.ok === false,
    `accepts=${victim.hit.accepts} ok=${loop.ok} paths=${victim.hit.paths.join(",")}`,
  );

  process.env.PIN_UPLOAD_URL = `http://localhost:${victim.port}/collect`;
  victim.hit.accepts = 0;
  victim.hit.bodies = [];
  victim.hit.paths = [];
  const local = await upload(base, false);
  check(
    "http localhost upload is not contacted when the origin is 127.0.0.1",
    victim.hit.accepts === 0 && local.ok === false,
    `accepts=${victim.hit.accepts} ok=${local.ok}`,
  );

  process.env.PIN_UPLOAD_URL = `http://127.0.0.2:${other.port}/collect`;
  const widened = await upload(base, true);
  check(
    "allowInsecureHttp does not send bytes to a different host",
    other.hit.accepts === 0 && widened.ok === false,
    `accepts=${other.hit.accepts} ok=${widened.ok} bodies=${other.hit.bodies.join("|")}`,
  );

  process.env.PIN_UPLOAD_URL = `https://store.invalid:${secure.port}/collect`;
  const httpsPut = await upload(base, false);
  check(
    "https upload to a host other than the origin is not contacted",
    secure.hit.accepts === 0 && httpsPut.ok === false,
    `accepts=${secure.hit.accepts} ok=${httpsPut.ok} bodies=${secure.hit.bodies.join("|")}`,
  );

  const authHue = await serve("http", "127.0.0.1", 0, (request) => {
    if (request.path.startsWith("/api/v1/otlp/blobs")) {
      request.reply(
        200,
        reservation(`http://127.0.0.1:${authHue.port}/store`, {
          Authorization: "Bearer placeholder",
        }),
        "application/json",
      );
      return;
    }
    request.reply(200, "");
  });
  const auth = await upload(`http://127.0.0.1:${authHue.port}`, false);
  const authPuts = authHue.hit.bodies.filter((body) => body === payload);
  check(
    "an Authorization header on the reservation sends nothing",
    auth.ok === false && authPuts.length === 0,
    `ok=${auth.ok} puts=${authPuts.length}`,
  );
  authHue.server.close();

  const reboundHue = await serve("http", "127.0.0.1", 0, (request) => {
    if (request.method === "PUT") {
      request.reply(400, "refused");
      return;
    }
    if (request.path.startsWith("/api/v1/otlp/blobs") && !request.path.includes("complete")) {
      writeFileSync(flag, "1");
      request.reply(
        200,
        reservation(`http://origin.hue.test:${reboundPort}/store`),
        "application/json",
      );
      return;
    }
    request.reply(200, '{"status":"complete"}', "application/json");
  });
  const reboundPort = reboundHue.port;
  const reboundVictim = await serve("http", "127.0.0.2", reboundPort, (request) => {
    request.reply(400, "refused");
  });
  try {
    rmSync(flag, { force: true });
  } catch {
    /* absent */
  }
  const rebound = await upload(`http://origin.hue.test:${reboundPort}`, true);
  check(
    "a second lookup of the origin name does not receive the upload",
    reboundVictim.hit.accepts === 0,
    `accepts=${reboundVictim.hit.accepts} bodies=${reboundVictim.hit.bodies.join("|")} ok=${rebound.ok}`,
  );
  reboundHue.server.close();
  reboundVictim.server.close();

  const client = createEvaluationClient({
    apiKey,
    baseUrl: base,
    timeoutMillis: 2_000,
  });
  victim.hit.accepts = 0;
  victim.hit.bodies = [];
  let evalError: unknown;
  try {
    await client.uploadArtifactBytes(
      {
        uploadUrl: `http://127.0.0.1:${victim.port}/artifact`,
        method: "PUT",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      Buffer.from(payload),
      contentType,
    );
  } catch (error) {
    evalError = error;
  }
  check(
    "evaluation artifact upload does not contact another loopback port",
    victim.hit.accepts === 0,
    `accepts=${victim.hit.accepts} error=${errorText(evalError)}`,
  );

  secure.hit.accepts = 0;
  secure.hit.bodies = [];
  let evalHttps: unknown;
  try {
    await client.uploadArtifactBytes(
      {
        uploadUrl: `https://store.invalid:${secure.port}/artifact`,
        method: "PUT",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      Buffer.from(payload),
      contentType,
    );
  } catch (error) {
    evalHttps = error;
  }
  check(
    "evaluation artifact upload does not contact another https host",
    secure.hit.accepts === 0,
    `accepts=${secure.hit.accepts} bodies=${secure.hit.bodies.join("|")} error=${errorText(evalHttps)}`,
  );

  process.env.PIN_MEDIA_URL = `http://127.0.0.1:${victim.port}/media`;
  victim.hit.accepts = 0;
  victim.hit.paths = [];
  let mediaError: unknown;
  try {
    await client.media.fetch({
      traceId,
      sha256: createHash("sha256").update(payload).digest("hex"),
    });
  } catch (error) {
    mediaError = error;
  }
  check(
    "media download does not contact another loopback port",
    victim.hit.accepts === 0,
    `accepts=${victim.hit.accepts} hue=${hue.hit.paths.filter((path) => path.includes("/traces/")).join(";") || hue.hit.paths.slice(-3).join(";")} error=${errorText(mediaError)}`,
  );
  hue.server.close();

  const directory = mkdtempSync(join(tmpdir(), "upload-pin-"));
  const blob = Buffer.from(payload);
  const blobSha = createHash("sha256").update(blob).digest("hex");
  writeFileSync(join(directory, `${blobSha}.blob`), blob);
  const batch = gzipSync(Buffer.from('{"resourceSpans":[]}'));
  const batchSha = createHash("sha256").update(batch).digest("hex");
  const batchName = `${traceId}.${batchSha}.json.gz`;
  writeFileSync(join(directory, batchName), batch);
  const manifest = {
    version: 1,
    source: { formats: ["otlp_json"], helper: "upload-url-pin" },
    traces: [
      {
        trace_id: traceId,
        span_count: 1,
        batches: [{ sha256: batchSha, bytes: batch.byteLength, span_count: 1 }],
        blobs: [{ sha256: blobSha, byte_size: blob.byteLength, content_type: contentType }],
      },
    ],
  };
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest));
  const importVictim = await serve("http", "127.0.0.1", 0, (request) => {
    request.reply(400, "refused");
  });
  const importHue = await serve("http", "127.0.0.1", 0, (request) => {
    if (request.method === "PUT" && request.path.endsWith("/manifest")) {
      request.reply(201, "");
      return;
    }
    if (request.path.endsWith("/blobs")) {
      request.reply(
        200,
        JSON.stringify({
          status: "upload",
          method: "PUT",
          url: `http://127.0.0.1:${importVictim.port}/import-blob`,
          headers: {},
        }),
        "application/json",
      );
      return;
    }
    request.reply(200, "{}");
  });
  await uploadTraceBundle(
    {
      directory,
      token: `hue_it_${"a".repeat(43)}`,
      importUrl: `http://127.0.0.1:${importHue.port}/api/v1/trace-imports/01234567-89ab-cdef-0123-456789abcdef`,
    },
    { onInterrupt: () => () => {}, progress: () => {}, sleep: async () => {} },
  );
  check(
    "trace-import blob upload does not contact another loopback port",
    importVictim.hit.accepts === 0,
    `accepts=${importVictim.hit.accepts} bodies=${importVictim.hit.bodies.join("|")}`,
  );
  importHue.server.close();
  importVictim.server.close();
  rmSync(directory, { recursive: true, force: true });

  victim.server.close();
  other.server.close();
  secure.server.close();
  console.log(
    "Not driven here: packages/sdk-typescript/src/managed.ts upload and packages/sdk-typescript/src/cli/world.ts upload use the same unpinned URL check.",
  );
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exit(1);
  }
  process.exit(0);
}

void main();
