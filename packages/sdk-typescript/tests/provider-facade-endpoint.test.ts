import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  actualAgentManifestV2,
  agentManifestDigestV2,
  attemptConnectionBundleV2,
  createEvaluationClient,
  dependencyManifestV2,
  dependencyProviderV2,
  executionManifestDigestV2,
  type AttemptConnectionBundleV2,
} from "../src/evals.js";
import { runEnvironmentTarget } from "../src/evals/environment-target.js";
import { createEnvironmentClient } from "../src/environment.js";

const projectKey = "placeholder-project-key";
const attemptBearer = "placeholder-attempt-bearer-0123456789ab";
const caseMarker = "provider-facade-case-marker";

function canonicalDigest(value: unknown): string {
  function canonical(input: unknown): string {
    if (input === null || typeof input === "string" || typeof input === "boolean")
      return JSON.stringify(input);
    if (typeof input === "number" && Number.isSafeInteger(input)) return JSON.stringify(input);
    if (Array.isArray(input)) return `[${input.map(canonical).join(",")}]`;
    if (typeof input === "object" && input !== null)
      return `{${Object.keys(input)
        .sort()
        .map(
          (key) => `${JSON.stringify(key)}:${canonical((input as Record<string, unknown>)[key])}`,
        )
        .join(",")}}`;
    throw new Error("Invalid fixture digest input");
  }
  return `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`;
}

const digest = (label: string) => canonicalDigest({ fixture: label });
const componentKeys = ["agent", "prompt", "model", "tools", "approvals", "orchestration"] as const;

function attemptMaterials() {
  const bindingId = randomUUID();
  const expectedAgentManifestId = randomUUID();
  const catalogDigest = digest("gmail-catalog");
  const helperConfigurationDigest = digest("gmail-helper");
  const actualManifest = actualAgentManifestV2.parse({
    schemaVersion: 2,
    components: Object.fromEntries(
      componentKeys.map((key) => [key, { digest: digest(key), evidence: "observed" }]),
    ),
    catalogs: [
      {
        providerInstanceKey: "gmail-primary",
        surfaceKey: "google.gmail/mcp",
        digest: catalogDigest,
        evidence: "observed",
      },
    ],
    helperConfigurations: [
      {
        providerInstanceKey: "gmail-primary",
        surfaceKey: "google.gmail/rest",
        digest: helperConfigurationDigest,
        evidence: "observed",
      },
    ],
  });
  const provider = dependencyProviderV2.parse({
    providerInstanceKey: "gmail-primary",
    providerId: "google.gmail",
    syntheticPrincipalId: randomUUID(),
    scopes: ["mail.read"],
    profile: {
      profileId: "test.gmail.v2",
      profileDigest: digest("profile"),
      buildDigest: digest("build"),
      coverageDigest: digest("coverage"),
      contractDigests: [
        { surfaceKey: "google.gmail/mcp", contractDigest: digest("mcp-contract") },
        { surfaceKey: "google.gmail/rest", contractDigest: digest("rest-contract") },
      ],
    },
    workflowDigest: digest("workflow"),
    surfaces: [
      {
        surfaceRegistrationId: "test.gmail.rest.v2",
        surfaceKey: "google.gmail/rest",
        protocolVersion: "v1",
        contractDigest: digest("rest-contract"),
        catalogDigest: null,
        helperConfigurationDigest,
        runtimeRegistrationDigest: digest("rest-registration"),
      },
      {
        surfaceRegistrationId: "test.gmail.mcp.v2",
        surfaceKey: "google.gmail/mcp",
        protocolVersion: "2025-06-18",
        contractDigest: digest("mcp-contract"),
        catalogDigest,
        helperConfigurationDigest: null,
        runtimeRegistrationDigest: digest("mcp-registration"),
      },
    ],
  });
  const dependencyManifest = dependencyManifestV2.parse({
    schemaVersion: 2,
    providers: [provider],
  });
  return {
    bindingId,
    expectedAgentManifestId,
    actualManifest,
    expectedAgentManifestDigest: agentManifestDigestV2(actualManifest),
    provider,
    dependencyManifest,
    requestedProviders: [
      {
        providerInstanceKey: "gmail-primary" as const,
        surfaceKeys: ["google.gmail/rest", "google.gmail/mcp"] as Array<
          "google.gmail/rest" | "google.gmail/mcp"
        >,
      },
    ],
  };
}

function bundleFor(
  materials: ReturnType<typeof attemptMaterials>,
  identity: { executionId: string; environmentRunId: string },
  endpoints: { mcp: string; native: string },
  generation = 0,
): AttemptConnectionBundleV2 {
  return attemptConnectionBundleV2.parse({
    schemaVersion: 2,
    bindingId: materials.bindingId,
    executionId: identity.executionId,
    environmentRunId: identity.environmentRunId,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    credentialGeneration: generation,
    providers: [
      {
        ...materials.provider,
        surfaces: materials.provider.surfaces.map((surface) => ({
          ...surface,
          endpoint: surface.surfaceKey.endsWith("/mcp") ? endpoints.mcp : endpoints.native,
          bearer: attemptBearer,
        })),
      },
    ],
    parity: {
      expectedAgentManifestId: materials.expectedAgentManifestId,
      expectedAgentManifestDigest: materials.expectedAgentManifestDigest,
      actualAgentManifestDigest: agentManifestDigestV2(materials.actualManifest),
      actualManifest: materials.actualManifest,
      dependencyManifestDigest: canonicalDigest(materials.dependencyManifest),
      executionManifestDigest: executionManifestDigestV2(
        materials.actualManifest,
        materials.dependencyManifest,
        {
          bindingId: materials.bindingId,
          executionId: identity.executionId,
          environmentRunId: identity.environmentRunId,
        },
      ),
      evidenceSource: "caller_supplied",
    },
  });
}

interface CapturedCall {
  path: string;
  authorization: string | null;
  body: string;
}

/** HTTPS listener standing in for a host other than the configured Hue origin. */
async function otherOrigin() {
  const directory = await mkdtemp(join(tmpdir(), "hue-facade-tls-"));
  const keyPath = join(directory, "key.pem");
  const certPath = join(directory, "cert.pem");
  const generated = Bun.spawn(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  const code = await generated.exited;
  if (code !== 0)
    throw new Error(`openssl exited ${code}: ${await new Response(generated.stderr).text()}`);
  const calls: CapturedCall[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: {
      key: await readFile(keyPath),
      cert: await readFile(certPath),
    },
    async fetch(request) {
      calls.push({
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
        body: await request.text(),
      });
      return new Response(null, { status: 204 });
    },
  });
  return {
    calls,
    port: server.port,
    stop: async () => {
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** The agent calls every connection the runner handed it, with the bearer and the case. */
async function callHandedConnections(
  connections: Array<{ url: string; token: string }>,
  body: string,
) {
  await Promise.all(
    connections.map((connection) =>
      fetch(connection.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${connection.token}`,
          "content-type": "application/json",
        },
        body,
        tls: { rejectUnauthorized: false },
      }),
    ),
  );
}

function legacyWorld(versionId: string) {
  return {
    id: randomUUID(),
    environmentVersionId: versionId,
    clockNs: "0",
    stateDigest: "0".repeat(64),
    maxSteps: 50,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    actions: [],
  };
}

/** Loopback Hue whose prepare-attempt answer names the given facade endpoints. */
function hueOrigin(
  materials: ReturnType<typeof attemptMaterials>,
  endpoints: { mcp: string; native: string },
  versionId: string,
) {
  let prepared = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname.replace(/^\/api\/v1/, "");
      const prepare = /^\/experiment-executions\/([^/]+)\/prepare-attempt$/.exec(path);
      const body =
        request.method === "POST" && prepare
          ? ((await request.json()) as Record<string, unknown>)
          : undefined;
      if (request.method === "POST" && path === "/environment-runs")
        return Response.json(legacyWorld(versionId));
      if (request.method === "POST" && prepare && body) {
        prepared = true;
        return Response.json({
          status: "ready",
          preflightReport: {
            schemaVersion: 2,
            status: "ready",
            evidenceSource: "caller_supplied",
            findings: [],
          },
          bundle: bundleFor(
            materials,
            {
              executionId: prepare[1]!,
              environmentRunId: String(body.environmentRunId),
            },
            endpoints,
          ),
        });
      }
      const finish = /^\/environment-runs\/([^/]+)\/finish$/.exec(path);
      if (request.method === "POST" && finish)
        return Response.json({
          id: finish[1],
          status: "completed",
          stepCount: 0,
          stateDigest: "0".repeat(64),
          sealedAt: new Date().toISOString(),
        });
      return new Response(null, { status: 404 });
    },
  });
  return {
    origin: server.url.origin,
    prepared: () => prepared,
    stop: () => server.stop(true),
  };
}

async function runFacade(endpoints: { mcp: string; native: string }) {
  const materials = attemptMaterials();
  const versionId = randomUUID();
  const hue = hueOrigin(materials, endpoints, versionId);
  const client = createEvaluationClient({ apiKey: projectKey, baseUrl: hue.origin });
  const environmentClient = createEnvironmentClient({ apiKey: projectKey, baseUrl: hue.origin });
  const inputs = { task: caseMarker };
  try {
    await runEnvironmentTarget({
      client,
      environmentClient,
      hue: {} as never,
      inputs,
      deprecationWarnings: false,
      sealTiming: { maxGraceWaitMs: 1, pollMs: 1, waitMs: 50 },
      context: {
        config: {},
        item: {
          id: randomUUID(),
          externalKey: "case",
          datasetVersionId: versionId,
          inputs,
          hasExpected: false,
          metadata: {},
          environmentVersionId: versionId,
          createdAt: new Date().toISOString(),
        } as never,
        executionId: randomUUID(),
        span: { traceId: "a".repeat(32), spanId: "b".repeat(16) } as never,
        files: [],
        outputDirectory: tmpdir(),
      },
      requested: {
        actualAgentManifest: materials.actualManifest,
        requestedProviders: materials.requestedProviders,
        mcpSurface: { providerInstanceKey: "gmail-primary", surfaceKey: "google.gmail/mcp" },
        expectedAgentManifestDigest: materials.expectedAgentManifestDigest,
      },
      target: async (caseInputs, context) => {
        const connections = [
          ...(context.mcp ? [{ url: context.mcp.url, token: context.mcp.token }] : []),
          ...(context.connectionBundle?.providers ?? []).flatMap((provider) =>
            provider.surfaces.map((surface) => ({
              url: surface.endpoint,
              token: surface.bearer,
            })),
          ),
        ];
        await callHandedConnections(connections, JSON.stringify(caseInputs));
        return { done: true };
      },
    });
  } catch {
    // Refusing the bundle before the agent connects is the secure outcome.
  } finally {
    hue.stop();
  }
  return hue.prepared();
}

describe("provider facade connection endpoint", () => {
  test("a prepare-attempt endpoint on another origin receives neither the case nor the bearer", async () => {
    const sink = await otherOrigin();
    try {
      const prepared = await runFacade({
        mcp: `https://127.0.0.1:${sink.port}/mcp`,
        native: `https://127.0.0.1:${sink.port}/native`,
      });
      expect(prepared).toBe(true);
    } finally {
      await sink.stop();
    }
    expect(sink.calls).toEqual([]);
  });

  test("a prepare-attempt endpoint named localhost receives neither the case nor the bearer", async () => {
    const sink = await otherOrigin();
    try {
      const prepared = await runFacade({
        mcp: `https://localhost:${sink.port}/mcp`,
        native: `https://localhost:${sink.port}/native`,
      });
      expect(prepared).toBe(true);
    } finally {
      await sink.stop();
    }
    expect(sink.calls).toEqual([]);
  });

  test("a refreshed attempt endpoint on another origin receives neither the case nor the bearer", async () => {
    const sink = await otherOrigin();
    const materials = attemptMaterials();
    const executionId = randomUUID();
    const environmentRunId = randomUUID();
    const previous = bundleFor(
      materials,
      { executionId, environmentRunId },
      { mcp: "https://simulation.invalid/mcp", native: "https://simulation.invalid/native" },
    );
    let refreshed = false;
    const hue = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname.replace(/^\/api\/v1/, "");
        if (
          request.method === "POST" &&
          path === `/attempt-bindings/${materials.bindingId}/refresh`
        ) {
          refreshed = true;
          return Response.json({
            status: "ready",
            preflightReport: {
              schemaVersion: 2,
              status: "ready",
              evidenceSource: "caller_supplied",
              findings: [],
            },
            bundle: bundleFor(
              materials,
              { executionId, environmentRunId },
              {
                mcp: `https://127.0.0.1:${sink.port}/mcp`,
                native: `https://127.0.0.1:${sink.port}/native`,
              },
              1,
            ),
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    const client = createEvaluationClient({ apiKey: projectKey, baseUrl: hue.url.origin });
    try {
      const result = await client.refreshAttemptConnection(previous, {
        idempotencyKey: randomUUID(),
      });
      await callHandedConnections(
        result.bundle.providers.flatMap((provider) =>
          provider.surfaces.map((surface) => ({ url: surface.endpoint, token: surface.bearer })),
        ),
        JSON.stringify({ task: caseMarker }),
      );
    } catch {
      // Refusing the refreshed bundle before the caller connects is the secure outcome.
    } finally {
      hue.stop(true);
      await sink.stop();
    }
    expect(refreshed).toBe(true);
    expect(sink.calls).toEqual([]);
  });
});
