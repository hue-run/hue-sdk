/**
 * Node's fetch reads NODE_EXTRA_CA_CERTS only at startup, so the first run mints a CA and
 * starts again with it. Bun's fetch does not use dns.lookup, which is why this is not a bun test.
 *
 * A media grant is fetched only from the host of the configured Hue origin. The sink records a
 * GET before it writes a body. These tests fail while the client requests another host.
 */
import { createHash, randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { Buffer } from "node:buffer"
import { mkdtempSync, readFileSync } from "node:fs"
import { createServer as createHttp } from "node:http"
import { createServer as createHttps } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import dns from "node:dns"
import process from "node:process"
import { URL } from "node:url"
import { after, describe, test } from "node:test"
import assert from "node:assert/strict"

if (!process.env.HUE_MEDIA_GRANT_CA) {
  const dir = mkdtempSync(join(tmpdir(), "hue-media-grant-"))
  const cert = join(dir, "origin.pem")
  const key = join(dir, "origin.key")
  const minted = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=hue-origin.test",
      "-addext",
      "subjectAltName=DNS:hue-origin.test,DNS:internal.test",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  if (minted.status !== 0) {
    process.stderr.write(minted.stderr)
    process.exit(minted.status ?? 1)
  }
  const child = spawnSync(process.execPath, ["--test", process.argv[1]], {
    stdio: "inherit",
    env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, HUE_MEDIA_GRANT_CA: cert, HUE_MEDIA_GRANT_KEY: key },
  })
  process.exit(child.status ?? 1)
}

const { createEvaluationClient, MediaFetchError } = await import("../dist/evals.js")

const origin = "hue-origin.test"
const internal = "internal.test"
const traceId = "4bf92f3577b34da6a3ce929d0e0e4736"
const key = "synthetic-media-key"
const body = Buffer.from("state-changing-get")
const digest = createHash("sha256").update(body).digest("hex")
const stored = Buffer.from("origin-file")
const storedDigest = createHash("sha256").update(stored).digest("hex")

const lookup = dns.lookup
dns.lookup = function (hostname, options, callback) {
  if (typeof options === "function") {
    callback = options
    options = {}
  }
  if (hostname === origin || hostname === internal) hostname = "127.0.0.1"
  return lookup.call(dns, hostname, options, callback)
}
const lookupPromise = dns.promises.lookup
dns.promises.lookup = function (hostname, options) {
  if (hostname === origin || hostname === internal) hostname = "127.0.0.1"
  return lookupPromise.call(dns.promises, hostname, options)
}

function listen(server, host) {
  return new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)))
}

const hits = []
const grant = { url: "" }
const served = { bytes: body }

function record(request, response) {
  const path = new URL(request.url ?? "/", "http://sink").pathname
  if (path === "/mutate") hits.push(path)
  if (path === `/storage/${storedDigest}`) {
    response.writeHead(200, { "content-type": "text/plain", "content-length": stored.length })
    response.end(stored)
    return
  }
  const blob = new RegExp(
    `^/api/v1/(?:traces/${traceId}|trace-snapshots/[0-9a-f-]+)/blobs/([0-9a-f]{64})$`,
  ).exec(path)
  if (blob) {
    const asked = blob[1]
    const file = asked === storedDigest
    const payload = JSON.stringify({
      sha256: asked,
      size: file ? stored.length : served.bytes.length,
      contentType: "text/plain",
      fileName: "note.txt",
      url: file ? `https://${origin}:${apiPort}/storage/${storedDigest}` : grant.url,
      method: "GET",
    })
    response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) })
    response.end(payload)
    return
  }
  if (path === "/mutate") {
    response.writeHead(200, { "content-type": "text/plain", "content-length": served.bytes.length })
    response.end(served.bytes)
    return
  }
  response.writeHead(404)
  response.end()
}

const https = createHttps(
  {
    cert: readFileSync(process.env.HUE_MEDIA_GRANT_CA),
    key: readFileSync(process.env.HUE_MEDIA_GRANT_KEY),
  },
  (request, response) => record(request, response),
)
const apiPort = await listen(https, "127.0.0.1")
const http = createHttp((request, response) => record(request, response))
const sinkPort = await listen(http, "127.0.0.1")
const http6 = createHttp((request, response) => record(request, response))
await new Promise((resolve, reject) => {
  http6.once("error", reject)
  http6.listen(sinkPort, "::1", resolve)
})
after(() => {
  https.close()
  http.close()
  http6.close()
})

const client = createEvaluationClient({
  apiKey: key,
  baseUrl: `https://${origin}:${apiPort}`,
  timeoutMillis: 2000,
})

describe("media grant host", { concurrency: false }, () => {
test("a file on the configured origin is downloaded", async () => {
  const file = await client.media.fetch({ traceId, sha256: storedDigest })
  assert.deepEqual(Buffer.from(file.bytes), stored)
  assert.deepEqual(hits, [])
})

const urls = {
  v4: () => `http://127.0.0.1:${sinkPort}/mutate?host=${origin}`,
  localhost: () => `http://localhost:${sinkPort}/mutate?host=${origin}`,
  v6: () => `http://[::1]:${sinkPort}/mutate?host=${origin}`,
  https: () => `https://${internal}:${apiPort}/mutate?host=${origin}`,
}

for (const [name, urlOf] of Object.entries(urls)) {
  for (const read of name === "v4" || name === "https" ? ["trace", "resolve"] : ["trace"]) {
    test(`${read} does not request a ${name} grant`, async () => {
      hits.length = 0
      served.bytes = body
      grant.url = urlOf()
      if (read === "resolve") {
        const resolved = await client.media.resolve(
          { type: "image_url", image_url: {}, sha256: digest, size: body.length },
          { traceId },
        )
        assert.deepEqual(hits, [])
        assert.equal(resolved.resolved, 0)
        assert.deepEqual(resolved.failures.map((failure) => failure.reason), ["failed"])
        return
      }
      let error
      try {
        await client.media.fetch({ traceId, sha256: digest })
      } catch (caught) {
        error = caught
      }
      assert.deepEqual(hits, [])
      assert.ok(error instanceof MediaFetchError)
      assert.equal(error.reason, "failed")
    })
  }
}

test("a snapshot grant for another host is not requested", async () => {
  hits.length = 0
  served.bytes = body
  grant.url = `http://127.0.0.1:${sinkPort}/mutate?host=${origin}`
  let error
  try {
    await client.media.fetch({ snapshotId: randomUUID(), sha256: digest })
  } catch (caught) {
    error = caught
  }
  assert.deepEqual(hits, [])
  assert.ok(error instanceof MediaFetchError)
  assert.equal(error.reason, "failed")
})

test("a mismatched body is not what stops the request", async () => {
  hits.length = 0
  served.bytes = Buffer.from("not-the-requested-digest")
  grant.url = `http://127.0.0.1:${sinkPort}/mutate?host=${origin}`
  let error
  try {
    await client.media.fetch({ traceId, sha256: digest })
  } catch (caught) {
    error = caught
  }
  assert.deepEqual(hits, [])
  assert.ok(error instanceof MediaFetchError)
  assert.equal(error.reason, "failed")
})
})
