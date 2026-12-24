import { describe, expect, test } from "bun:test";
import { SpanKind, TraceFlags, type Tracer } from "@opentelemetry/api";
import type { Logger } from "@opentelemetry/api-logs";
import { LoggerProvider } from "@opentelemetry/sdk-logs";
import { TracerProvider } from "@opentelemetry/sdk-trace";
import { createHueTransport } from "../src/index.js";
import { apiKey, attr, receiver, type Attribute, type WireRecord } from "./sdk-receiver.js";

/** One surface of the export. `span` is the client span attribute map, which is already scrubbed. */
type Marker = "span" | "event" | "link" | "log";

function leaked(marker: Marker): string[] {
  return ["userinfo", "path", "query", "fragment"].map((part) => `synthetic-${marker}-${part}`);
}

/**
 * URL fields a client span's own attributes would have rewritten. Each marker uses its own host
 * so a scrub of one map cannot be copied onto another and still pass.
 */
function urlFields(marker: Marker): Record<string, string> {
  const host = `${marker}.example.test`;
  const secretUrl = `https://synthetic-user:synthetic-${marker}-userinfo@${host}/token/synthetic-${marker}-path?code=synthetic-${marker}-query`;
  return {
    "url.full": secretUrl,
    "http.url": secretUrl,
    "http.target": `/orders/${marker}?code=synthetic-${marker}-query`,
    "url.path": `/orders/${marker}#synthetic-${marker}-fragment`,
    "url.query": `code=synthetic-${marker}-query`,
  };
}

type LinkRecord = { attributes?: Attribute[] };

function isLinkRecord(value: unknown): value is LinkRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function linksOf(span: WireRecord): LinkRecord[] {
  const record: unknown = span;
  if (record === null || typeof record !== "object" || !("links" in record)) return [];
  const { links } = record;
  if (!Array.isArray(links)) return [];
  return links.filter(isLinkRecord);
}

function stringAttr(attributes: Attribute[] | undefined, key: string): string | undefined {
  return attributes?.find((item) => item.key === key)?.value.stringValue;
}

function expectScrubbed(attributes: Attribute[] | undefined, marker: Marker): void {
  const safeUrl = `https://${marker}.example.test/token/[redacted]`;
  expect(stringAttr(attributes, "url.full")).toBe(safeUrl);
  expect(stringAttr(attributes, "http.url")).toBe(safeUrl);
  expect(stringAttr(attributes, "http.target")).toBe(`/orders/${marker}`);
  expect(stringAttr(attributes, "url.path")).toBe(`/orders/${marker}`);
  expect(attributes?.some((item) => item.key === "url.query")).toBe(false);
  const encoded = JSON.stringify(attributes);
  for (const secret of leaked(marker)) expect(encoded).not.toContain(secret);
}

const linkContext = {
  traceId: "ab".repeat(16),
  spanId: "cd".repeat(8),
  traceFlags: TraceFlags.SAMPLED,
};

async function exportRecords(
  captureContent: boolean,
  record: (tools: { span: Tracer; log: Logger }) => void,
): Promise<{
  spans: WireRecord[];
  logs: WireRecord[];
  wire: string;
  stop: () => Promise<void>;
}> {
  const endpoint = receiver();
  const transport = createHueTransport({
    apiKey,
    serviceName: "url-fields",
    captureContent,
    baseUrl: endpoint.url,
    liveSpans: false,
  });
  const tracerProvider = new TracerProvider({ spanProcessors: [transport.spanProcessor] });
  const loggerProvider = new LoggerProvider({ processors: [transport.logRecordProcessor] });
  record({
    span: tracerProvider.getTracer("synthetic"),
    log: loggerProvider.getLogger("synthetic"),
  });
  await tracerProvider.forceFlush();
  await loggerProvider.forceFlush();
  await transport.flush();
  return {
    spans: endpoint.accepted().filter((item) => item.name === "oauth-callback"),
    logs: endpoint.requests
      .filter((request) => request.signal === "logs")
      .flatMap((request) => request.records),
    wire: endpoint.requests.map((request) => request.raw).join("\n"),
    stop: async () => {
      await tracerProvider.shutdown();
      await loggerProvider.shutdown();
      await transport.shutdown();
      endpoint.server.stop(true);
    },
  };
}

describe("URL fields on events, links, and logs", () => {
  test.each([true, false])(
    "a client span event drops url.query and exports scrubbed URL aliases (captureContent=%p)",
    async (captureContent) => {
      const exported = await exportRecords(captureContent, ({ span: tracer }) => {
        const span = tracer.startSpan("oauth-callback", {
          kind: SpanKind.CLIENT,
          attributes: { "http.request.method": "GET", ...urlFields("span") },
        });
        span.addEvent("redirect", urlFields("event"));
        span.end();
      });
      try {
        expect(exported.spans).toHaveLength(1);
        const span = exported.spans[0]!;
        expect(attr(span, "http.request.method")?.stringValue).toBe("GET");
        expectScrubbed(span.attributes, "span");
        expect(span.events).toHaveLength(1);
        expectScrubbed(span.events?.[0]?.attributes, "event");
        for (const secret of leaked("event")) expect(exported.wire).not.toContain(secret);
      } finally {
        await exported.stop();
      }
    },
  );

  test.each([true, false])(
    "a client span link drops url.query and exports scrubbed URL aliases (captureContent=%p)",
    async (captureContent) => {
      const exported = await exportRecords(captureContent, ({ span: tracer }) => {
        const span = tracer.startSpan("oauth-callback", {
          kind: SpanKind.CLIENT,
          attributes: { "http.request.method": "GET", ...urlFields("span") },
          links: [{ context: linkContext, attributes: urlFields("link") }],
        });
        span.end();
      });
      try {
        expect(exported.spans).toHaveLength(1);
        const span = exported.spans[0]!;
        expectScrubbed(span.attributes, "span");
        const links = linksOf(span);
        expect(links).toHaveLength(1);
        expectScrubbed(links[0]?.attributes, "link");
        for (const secret of leaked("link")) expect(exported.wire).not.toContain(secret);
      } finally {
        await exported.stop();
      }
    },
  );

  test.each([true, false])(
    "a log record drops url.query and exports scrubbed URL aliases (captureContent=%p)",
    async (captureContent) => {
      const exported = await exportRecords(captureContent, ({ log }) => {
        log.emit({
          body: "webhook",
          attributes: { ...urlFields("log"), "app.record": "log" },
        });
      });
      try {
        expect(exported.logs).toHaveLength(1);
        const record = exported.logs[0]!;
        expect(stringAttr(record.attributes, "app.record")).toBe("log");
        expectScrubbed(record.attributes, "log");
        for (const secret of leaked("log")) expect(exported.wire).not.toContain(secret);
      } finally {
        await exported.stop();
      }
    },
  );
});
