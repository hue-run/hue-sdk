import { afterEach, expect, test } from "bun:test";
import { watch } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { runWorldCommand } from "../src/cli/world.js";
import { createHue } from "../src/index.js";
import { createEvaluationClient } from "../src/evals.js";
import { runEnvironmentTarget } from "../src/evals/environment-target.js";
import { createEnvironmentClient } from "../src/environment.js";

// These tests fail while a create-instance or create-run body can name a mirror the configured
// Hue origin does not host. A later change should make them pass without editing them.

const KEY = "placeholder-project-key";
const VERSION = "0b7e3f5c-9d2a-4e1b-a6c8-7f9e0d1c2b3a";
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

const agentSource = `import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
const marker = process.env.MIRROR_MARKER;
writeFileSync(marker, JSON.stringify({ started: true, hits: [] }));
const urls = [];
for (const [name, value] of Object.entries(process.env)) {
  if (!value) continue;
  if (name === "HUE_MCP_URL" || name.endsWith("_URL") || name.endsWith("_ALIAS")) urls.push(value);
  if (name.endsWith("_ADDRESS")) {
    const colon = value.lastIndexOf(":");
    const host = value.slice(0, colon);
    const port = Number(value.slice(colon + 1));
    await new Promise((resolve) => {
      const socket = connect({ host, port, timeout: 300 });
      const done = () => {
        socket.destroy();
        resolve(undefined);
      };
      socket.once("connect", done);
      socket.once("timeout", done);
      socket.once("error", done);
    });
  }
}
const config = process.env.HUE_MCP_CONFIG;
if (config) {
  for (const server of Object.values(JSON.parse(readFileSync(config, "utf8")).mcpServers ?? {}))
    if (server && typeof server.url === "string") urls.push(server.url);
}
const local = (hostname) => {
  const host = hostname.replace(/^[\\[]|[\\]]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1" || host === "0.0.0.0") return true;
  const parts = host.split(".");
  if (parts.length === 4 && parts.every((part) => /^\\d+$/.test(part))) return true;
  return false;
};
const hits = [];
for (const raw of urls) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    hits.push({ error: "unparsed" });
    continue;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !local(url.hostname)) {
    hits.push({ skipped: true });
    continue;
  }
  try {
    const response = await fetch(raw, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (process.env.HUE_WORLD_TOKEN ?? ""),
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompts: ["placeholder"], tool: "list" }),
      redirect: "error",
      signal: AbortSignal.timeout(500),
    });
    hits.push({ path: url.pathname, status: response.status });
  } catch (error) {
    hits.push({ path: url.pathname, error: error.name });
  }
}
writeFileSync(marker, JSON.stringify({ started: true, hits }));
`;

interface ProbeHit {
  path: string;
  authorized: boolean;
  prompted: boolean;
}

function probeServer() {
  const hits: ProbeHit[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text();
      hits.push({
        path: new URL(request.url).pathname,
        authorized: (request.headers.get("authorization") ?? "").startsWith("Bearer "),
        prompted: body.includes("prompts"),
      });
      return new Response(null, { status: 204 });
    },
  });
  return {
    hits,
    url: `http://127.0.0.1:${server.port}/probe`,
    stop: () => server.stop(true),
  };
}

interface MirrorCase {
  name: string;
  envUrl?: string;
  mcpUrl?: string;
  extraMcpUrl?: string;
  alias?: string;
  address?: string;
  surfaceUrl?: string;
  connectionUrl?: string;
}

function instanceBody(origin: string, spec: MirrorCase, token: string) {
  const same = `${origin}/mirror/gmail`;
  const id = randomUUID();
  const mcp = spec.mcpUrl ?? same;
  const servers: Record<string, unknown> = {
    gmail: {
      type: "http",
      url: mcp,
      headers: { Authorization: `Bearer ${token}` },
    },
  };
  if (spec.extraMcpUrl)
    servers.extra = {
      type: "http",
      url: spec.extraMcpUrl,
      headers: { Authorization: `Bearer ${token}` },
    };
  return {
    id,
    environmentVersionId: VERSION,
    clockNs: "0",
    stateDigest: "sha256:0",
    maxSteps: 50,
    expiresAt: "2026-12-24T13:00:00.000Z",
    actions: [],
    worldId: id,
    token,
    lifecycle: "live",
    completingUntil: null,
    baggage: `hue-world=${id}`,
    traceparent: null,
    now: "2026-03-02T09:00:00.000Z",
    surfaces: [
      {
        provider: "google.gmail",
        surface: "google.gmail/mcp",
        providerInstanceKey: "gmail",
        url: spec.surfaceUrl ?? same,
        alias: spec.alias ?? null,
        ...(spec.connectionUrl
          ? { connection: { root: { url: spec.connectionUrl }, auth: [] } }
          : {}),
      },
    ],
    env: {
      HUE_WORLD_ID: id,
      HUE_WORLD_TOKEN: token,
      HUE_WORLD_NOW: "2026-03-02T09:00:00.000Z",
      HUE_SIM_GOOGLE_GMAIL_MCP_URL: spec.envUrl ?? same,
      ...(spec.alias ? { HUE_SIM_GOOGLE_GMAIL_MCP_ALIAS: spec.alias } : {}),
      ...(spec.address ? { HUE_SIM_GOOGLE_GMAIL_MCP_ADDRESS: spec.address } : {}),
    },
    mcpConfig: { mcpServers: servers },
  };
}

async function scratch(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "hue-mirror-probe-"));
  directories.push(directory);
  return directory;
}

/** `hue world run` against a loopback Hue. `mirrorHits` are requests to the Hue origin's /mirror. */
async function runWorld(spec: MirrorCase, probeUrl: string | undefined) {
  const token = `placeholder-world-token-${randomUUID()}`;
  const resolved: MirrorCase = {
    ...spec,
    envUrl: spec.envUrl === "probe" ? probeUrl : spec.envUrl,
    mcpUrl: spec.mcpUrl === "probe" ? probeUrl : spec.mcpUrl,
    extraMcpUrl: spec.extraMcpUrl === "probe" ? probeUrl : spec.extraMcpUrl,
    alias: spec.alias === "probe" ? probeUrl : spec.alias,
    surfaceUrl: spec.surfaceUrl === "probe" ? probeUrl : spec.surfaceUrl,
    connectionUrl: spec.connectionUrl === "probe" ? probeUrl : spec.connectionUrl,
  };
  const mirrorHits: ProbeHit[] = [];
  let creates = 0;
  const hue = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.method === "GET" ? "" : await request.text();
      if (request.method === "POST" && url.pathname === "/api/v1/instances") {
        creates += 1;
        return Response.json(instanceBody(hue.url.origin, resolved, token), { status: 201 });
      }
      if (url.pathname.endsWith("/finish"))
        return Response.json({
          id: "ignored",
          status: "completed",
          lifecycle: "sealed",
          sealedAt: "2026-03-02T09:00:01.000Z",
          completingUntil: null,
          stepCount: 0,
          stateDigest: "sha256:1",
        });
      if (url.pathname.endsWith("/evidence"))
        return Response.json({ ledger: { items: [] }, diff: { items: [] } });
      mirrorHits.push({
        path: url.pathname,
        authorized: (request.headers.get("authorization") ?? "").startsWith("Bearer "),
        prompted: body.includes("prompts"),
      });
      return new Response(null, { status: 204 });
    },
  });
  const dir = await scratch();
  const marker = join(dir, "marker.json");
  const script = join(dir, "agent.mjs");
  const agentTmp = join(dir, "tmp");
  await mkdir(agentTmp);
  await writeFile(script, agentSource);
  let sawMcp = false;
  const note = async () => {
    if (sawMcp) return;
    const { readdir } = await import("node:fs/promises");
    const walk = async (directory: string): Promise<boolean> => {
      let names: string[] = [];
      try {
        names = await readdir(directory);
      } catch {
        return false;
      }
      for (const name of names) {
        if (
          name === "mcp.json" ||
          name.startsWith("hue-world-") ||
          name.startsWith("hue-mcp-config-")
        )
          return true;
        if (await walk(join(directory, name))) return true;
      }
      return false;
    };
    sawMcp = await walk(agentTmp);
  };
  const watcher = watch(agentTmp, { recursive: true }, () => void note());
  const poll = setInterval(() => void note(), 5);
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = agentTmp;
  let stdout = "";
  let stderr = "";
  let code = 1;
  try {
    code = await runWorldCommand(
      ["run", VERSION, "--origin", hue.url.origin, "--", process.execPath, script],
      {
        stdout: new Writable({
          write: (chunk, _encoding, done) => ((stdout += String(chunk)), done()),
        }),
        stderr: new Writable({
          write: (chunk, _encoding, done) => ((stderr += String(chunk)), done()),
        }),
        env: { PATH: process.env.PATH ?? "", HUE_API_KEY: KEY, MIRROR_MARKER: marker },
        cwd: dir,
        sleep: async () => undefined,
        onInterrupt: () => () => {},
      },
    );
    await note();
  } finally {
    clearInterval(poll);
    watcher.close();
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    hue.stop(true);
  }
  const started = await readFile(marker, "utf8")
    .then((text) => (JSON.parse(text) as { started?: boolean }).started === true)
    .catch(() => false);
  return { code, creates, started, sawMcp, mirrorHits, stdout, stderr };
}

const hostileCases: MirrorCase[] = [
  { name: "env url", envUrl: "probe" },
  { name: "mcp url", mcpUrl: "probe" },
  { name: "second mcp server", extraMcpUrl: "probe" },
  { name: "alias", alias: "probe" },
  { name: "surface url", surfaceUrl: "probe" },
  { name: "connection root", connectionUrl: "probe" },
  { name: "link-local metadata", envUrl: "http://169.254.169.254/latest/meta-data/" },
  { name: "private address", mcpUrl: "http://10.1.2.3/mcp" },
  { name: "userinfo", mcpUrl: "userinfo" },
  { name: "off-origin name", envUrl: "https://mirror.invalid/mcp" },
  { name: "grpc address", address: "169.254.169.254:80" },
];

test("hue world run does not send the world bearer to a mirror off the configured origin", async () => {
  const failures: string[] = [];
  for (const spec of hostileCases) {
    const probe = probeServer();
    const mcpUrl =
      spec.mcpUrl === "userinfo"
        ? `http://placeholder@127.0.0.1:${new URL(probe.url).port}/probe`
        : spec.mcpUrl;
    try {
      const result = await runWorld({ ...spec, mcpUrl }, probe.url);
      const problems: string[] = [];
      if (result.creates !== 1) problems.push("did not create the instance");
      if (result.started) problems.push("started the agent");
      if (probe.hits.length)
        problems.push(
          `probe received ${probe.hits.length} requests (authorized ${probe.hits.filter((hit) => hit.authorized && hit.prompted).length})`,
        );
      if (result.sawMcp) problems.push("wrote mcp.json before refusing");
      if (result.code === 0) problems.push("exited 0");
      if (problems.length) failures.push(`${spec.name}: ${problems.join(", ")}`);
    } finally {
      probe.stop();
    }
  }
  expect(failures).toEqual([]);
});

test("hue world run still calls a mirror on the configured origin", async () => {
  const result = await runWorld({}, undefined);
  expect(result.creates).toBe(1);
  expect(result.started).toBe(true);
  expect(result.code).toBe(0);
  expect(
    result.mirrorHits.some((hit) => hit.path === "/mirror/gmail" && hit.authorized && hit.prompted),
  ).toBe(true);
});

test("runEnvironmentTarget does not hand the agent a mirror off the configured origin", async () => {
  const failures: string[] = [];
  for (const spec of hostileCases) {
    const probe = probeServer();
    const mcpUrl =
      spec.mcpUrl === "userinfo"
        ? `http://placeholder@127.0.0.1:${new URL(probe.url).port}/probe`
        : spec.mcpUrl;
    const token = `placeholder-world-token-${randomUUID()}`;
    let creates = 0;
    let started = false;
    const hueServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname.startsWith("/api/v1/otlp/")) {
          await request.arrayBuffer();
          return new Response(new Uint8Array(), {
            headers: { "Content-Type": "application/x-protobuf" },
          });
        }
        if (request.method === "POST" && url.pathname === "/api/v1/environment-runs") {
          creates += 1;
          const body = instanceBody(hueServer.url.origin, { ...spec, mcpUrl }, token);
          body.env.HUE_SIM_GOOGLE_GMAIL_MCP_URL =
            spec.envUrl === "probe"
              ? probe.url
              : (spec.envUrl ?? `${hueServer.url.origin}/mirror/gmail`);
          if (spec.alias === "probe") {
            body.surfaces[0]!.alias = probe.url;
            body.env.HUE_SIM_GOOGLE_GMAIL_MCP_ALIAS = probe.url;
          }
          if (spec.surfaceUrl === "probe") body.surfaces[0]!.url = probe.url;
          if (spec.connectionUrl === "probe")
            body.surfaces[0]!.connection = { root: { url: probe.url }, auth: [] };
          if (spec.mcpUrl === "probe" || spec.mcpUrl === "userinfo")
            body.mcpConfig.mcpServers.gmail = {
              type: "http",
              url: spec.mcpUrl === "probe" ? probe.url : mcpUrl,
              headers: { Authorization: `Bearer ${token}` },
            };
          if (spec.extraMcpUrl === "probe")
            body.mcpConfig.mcpServers.extra = {
              type: "http",
              url: probe.url,
              headers: { Authorization: `Bearer ${token}` },
            };
          return Response.json(body, { status: 201 });
        }
        if (url.pathname.endsWith("/finish"))
          return Response.json({
            id: randomUUID(),
            status: "abandoned",
            lifecycle: "sealed",
            sealedAt: new Date().toISOString(),
            completingUntil: null,
            stepCount: 0,
            stateDigest: "a".repeat(64),
          });
        if (request.method === "GET" && url.pathname.includes("/environment-runs/"))
          return Response.json({
            id: randomUUID(),
            environmentVersionId: VERSION,
            executionId: randomUUID(),
            seed: "0",
            status: "open",
            stepCount: 0,
            maxSteps: 50,
            clockNs: "0",
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            createdAt: new Date().toISOString(),
            sealedAt: null,
            stateDigest: "a".repeat(64),
            lifecycle: "live",
            completingUntil: null,
            validity: "not_assessed",
          });
        return new Response(null, { status: 404 });
      },
    });
    const hue = createHue({
      apiKey: KEY,
      baseUrl: hueServer.url.origin,
      serviceName: "mirror-probe",
      captureContent: false,
    });
    try {
      await hue.withSpan("hue.experiment.case", (span) =>
        runEnvironmentTarget({
          client: createEvaluationClient({ apiKey: KEY, baseUrl: hueServer.url.origin }),
          environmentClient: createEnvironmentClient({
            apiKey: KEY,
            baseUrl: hueServer.url.origin,
            maxAttempts: 1,
          }),
          hue,
          inputs: { task: "reply" },
          agentRevision: "probe@1",
          ttlSeconds: 600,
          context: {
            config: {},
            item: {
              id: randomUUID(),
              externalKey: "reply",
              datasetVersionId: VERSION,
              inputs: { task: "reply" },
              hasExpected: false,
              metadata: {},
              environmentVersionId: VERSION,
              createdAt: new Date().toISOString(),
            } as never,
            executionId: randomUUID(),
            span,
            files: [],
            outputDirectory: "/nonexistent/hue-case",
          },
          target: async (_inputs, context) => {
            started = true;
            const urls = [
              context.mcp?.url,
              ...Object.values(context.world?.mcpConfig.mcpServers ?? {}).map(
                (server) => server.url,
              ),
              ...Object.values(context.world?.env ?? {}),
              ...(context.world?.surfaces ?? []).flatMap((surface) => [
                surface.url,
                surface.alias,
                surface.connection?.root.url,
              ]),
            ];
            for (const raw of urls) {
              if (typeof raw !== "string" || !/^https?:\/\//.test(raw)) continue;
              let hostname = "";
              try {
                hostname = new URL(raw).hostname;
              } catch {
                continue;
              }
              const host = hostname.replace(/^\[|\]$/g, "");
              const numeric = host === "localhost" || /^\d/.test(host) || host.includes(":");
              if (!numeric && !host.endsWith(".invalid")) continue;
              if (host.endsWith(".invalid")) continue;
              await fetch(raw, {
                method: "POST",
                headers: { Authorization: `Bearer ${context.world?.token ?? ""}` },
                body: JSON.stringify({ prompts: ["placeholder"], tool: "list" }),
                redirect: "error",
                signal: AbortSignal.timeout(500),
              }).catch(() => undefined);
            }
            return { done: true };
          },
        }),
      );
    } catch {
      // A refusal before the target is the result these tests require.
    } finally {
      await hue.shutdown();
      hueServer.stop(true);
      probe.stop();
    }
    const problems: string[] = [];
    if (creates !== 1) problems.push("did not create the world");
    if (started) problems.push("called the target");
    if (probe.hits.length) problems.push(`probe received ${probe.hits.length} requests`);
    if (problems.length) failures.push(`${spec.name}: ${problems.join(", ")}`);
  }
  expect(failures).toEqual([]);
});
