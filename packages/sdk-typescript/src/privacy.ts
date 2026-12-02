import { SpanKind, SpanStatusCode, type Attributes } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { resourceFromAttributes, type Resource } from "@opentelemetry/resources";
import type { HueOptions } from "./types.js";
import { MAX_CONTENT_BYTES, MAX_RECORD_NODES, REDACTION_CONTEXT_UNITS } from "./config.js";
import { scrubToolCredentials, withToolCatalogSummary } from "./tool-definitions.js";
import { hashInlineFiles, isMediaKey, mayInlineFiles } from "./inline-files.js";
import { truncateUtf8 } from "./safety.js";
import type { OffloadCollector } from "./blobs.js";
import type { DigestedMessage } from "./snapshot.js";
import type { ObservedHttpIdentity } from "./http-capture.js";
import { scrubHttpSpanName, scrubHttpUrl } from "./http-url.js";

export { truncateUtf8 };

/** Attribute keys (and their dotted children) removed in metadata-only mode. */
export const contentPrefixes = [
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.system_instructions",
  "gen_ai.prompt",
  "gen_ai.completion",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.call.result",
  "gen_ai.tool.definitions",
  "gen_ai.event.content",
  "llm.input_messages",
  "llm.output_messages",
  "llm.prompts",
  "llm.completions",
  "llm.invocation_parameters",
  "llm.prompt_template.template",
  "llm.prompt_template.variables",
  "llm.tools",
  "llm.function_call",
  "llm.choices",
  "input.value",
  "output.value",
  "input.images",
  "output.images",
  "retrieval.documents",
  "embedding.embeddings",
  "reranker.query",
  "reranker.input_documents",
  "reranker.output_documents",
  "ai.prompt",
  "ai.response.text",
  "ai.response.object",
  "ai.response.reasoning",
  "ai.response.files",
  "ai.response.toolCalls",
  "ai.response.body",
  "ai.toolCall.args",
  "ai.toolCall.result",
  "ai.value",
  "ai.values",
  "ai.embedding",
  "ai.embeddings",
  "traceloop.entity.input",
  "traceloop.entity.output",
  // Langfuse content; its model name, usage, cost, type, session, user and metadata keys stay.
  "langfuse.observation.input",
  "langfuse.observation.output",
  "langfuse.observation.status_message",
  "langfuse.observation.model.parameters",
  "langfuse.trace.input",
  "langfuse.trace.output",
  "tool.parameters",
  "exception.message",
  "exception.stacktrace",
];

// Kept as a function so metadata-only filtering is applied consistently to every exporter location.
export function isContentKey(key: string): boolean {
  return contentPrefixes.some((prefix) => key === prefix || key.startsWith(`${prefix}.`));
}

/** The record attribute listing the keys whose values were cut to fit Hue's value cap (1 MiB
 * unless the receiver advertises another): Hue's receiver writes it for the values it cuts, and
 * the SDK writes it for the values it cuts before export, under the same name, so a reader learns
 * of a cut value from one place. */
export const TRUNCATED_KEY = "hue.truncated";
/** The size of a structured value the marker replaced. */
export const TRUNCATED_BYTES_KEY = "hue.truncated_bytes";
/** The root span attribute counting this trace's records the SDK could not export at all (a
 * record over the request limit even with every content value shed, or one its queue had no
 * room for): what Hue stores of the trace is incomplete by that many records. */
export const DROPPED_RECORDS_KEY = "hue.sdk.dropped_records";

/** The serialized size of a structured value as recorded, 0 for one JSON cannot serialize. */
function structuredBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "");
  } catch {
    return 0;
  }
}

/** Hue's receiver's own marker for a structured value it replaced: nothing of the value, its
 * size, and the flag a reader tests. */
export function truncatedMarker(bytes: number): Record<string, unknown> {
  return { [TRUNCATED_KEY]: true, [TRUNCATED_BYTES_KEY]: bytes };
}

/** Whether a value is the receiver's marker for a value that was shed or replaced. */
export function isTruncatedMarker(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)[TRUNCATED_KEY] === true
  );
}

/** `listed` with `keys` added, each once, in order. */
export function withTruncatedKeys(listed: unknown, keys: readonly string[]): string[] {
  const result = Array.isArray(listed)
    ? listed.filter((item): item is string => typeof item === "string")
    : [];
  for (const key of keys) if (!result.includes(key)) result.push(key);
  return result;
}

interface RedactionBudget {
  bytes: number;
  nodes: number;
  /** The keys whose values were cut or replaced, as `hue.truncated` lists them. */
  truncated: string[];
  /** The value cap: the receiver's advertised value limit. */
  valueBytes: number;
  /** The record's value strings its queue cut when it was admitted. */
  cut?: ReadonlySet<string>;
  /** The span's own messages whose inline media its queue shrank to their digest. */
  digested?: ReadonlyMap<string, DigestedMessage>;
  /** Where a span's own values over the cap are left whole for upload, when they may be. */
  offload?: OffloadCollector;
}

/** How one record is redacted: the receiver's value cap, and the value strings the queue cut. */
export interface RedactionLimits {
  /** Observed HTTP identity, normalized only on Hue's export snapshot. */
  httpIdentity?: ObservedHttpIdentity;
  /** Reports an identity omitted after a failed URL redactor. */
  onHttpIdentityFailure?: () => void;
  /** The value cap in UTF-8 bytes. Default 1 MiB, the receiver's limit before it advertises one. */
  valueBytes?: number;
  /** The record's value strings cut when it was queued. */
  cut?: ReadonlySet<string>;
  /** The span's own messages whose inline media were shrunk to their digest when it was
   * queued, with how many files each: reported as not uploaded when values may be. */
  digested?: ReadonlyMap<string, DigestedMessage> | undefined;
  /**
   * Set when a span's values over the cap may be uploaded: each of its own string or byte
   * attribute values still over the cap after the redactor, and each recorded message that may
   * inline a large file, is left whole (uncut, unlisted) and collected here for the upload step
   * to place; a value the queue cut when it was admitted is named in `cut`.
   */
  offload?: OffloadCollector;
}

function budgetOf(limits: RedactionLimits): RedactionBudget {
  return {
    bytes: 0,
    nodes: 0,
    truncated: [],
    valueBytes: limits.valueBytes ?? MAX_CONTENT_BYTES,
    ...(limits.cut?.size ? { cut: limits.cut } : {}),
    ...(limits.digested?.size ? { digested: limits.digested } : {}),
    ...(limits.offload ? { offload: limits.offload } : {}),
  };
}

/** `text` without its last `units` code units, never ending on the first half of a pair. */
function withoutTail(text: string, units: number): string {
  let end = Math.max(0, text.length - units);
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/** Text through the redactor, whole: the answer validated, not yet cut to the cap. */
function redactedText(value: string, path: string, options: HueOptions, cap: number): string {
  const result = options.redact ? options.redact(value, path) : value;
  // JavaScript can supply an async redactor despite the synchronous contract.
  // Observe its rejection before dropping the invalid record.
  if (result && typeof result === "object") void Promise.resolve(result).catch(() => {});
  // A redactor may shorten or keep its text, never grow it past the cap: an answer longer than
  // both the cap and the text it was given is the redactor's own, refused by its length before
  // anything scans it, since scanning would materialize text the record never held.
  if (
    typeof result !== "string" ||
    result.length > Math.max(cap, value.length) ||
    !result.isWellFormed() ||
    result.includes("\u0000")
  )
    throw new Error("Redaction produced unsupported text");
  return result;
}

/** Marks a value the upload step does not place. */
const NOT_HELD: unique symbol = Symbol("not held");

/**
 * One of a span's own attribute values, when its values may be uploaded: text through the
 * credential scrub and the redactor, whole, and collected when it is over the cap or may inline
 * media; bytes over the cap collected as they are. {@link NOT_HELD} for any other value,
 * and for text the queue cut when the record was admitted, which is never the whole value.
 */
function offloadValue(
  key: string,
  value: unknown,
  path: string,
  options: HueOptions,
  budget: RedactionBudget,
): unknown {
  const collector = budget.offload!;
  // A log record uploads only the media in its inspected attributes: anything else is redacted
  // and cut as before.
  if (collector.log && (typeof value !== "string" || !isMediaKey(key) || budget.cut?.has(value)))
    return NOT_HELD;
  if (value instanceof Uint8Array) {
    if (value.byteLength <= budget.valueBytes) return NOT_HELD;
    if (++budget.nodes > MAX_RECORD_NODES)
      throw new Error("Telemetry value exceeds the supported nesting limit");
    collector.candidates.push({ key, value });
    return value;
  }
  if (typeof value !== "string") return NOT_HELD;
  // Each inline media part the queue shrank to its digest is reported as not uploaded; what is
  // left of the message is placed like any other value, and reported too if it is cut.
  const digested = budget.digested?.get(key);
  const files = digested?.text === value ? digested.files : 0;
  for (let file = 0; file < files; file++) collector.cut.push(key);
  if (budget.cut?.has(value)) {
    collector.cut.push(key);
    return NOT_HELD;
  }
  const scrubbed = scrubToolCredentials(key, value);
  if (typeof scrubbed !== "string") return NOT_HELD;
  if (++budget.nodes > MAX_RECORD_NODES)
    throw new Error("Telemetry value exceeds the supported nesting limit");
  const result = redactedText(scrubbed, path, options, budget.valueBytes);
  if (collector.log && !mayInlineFiles(key, result)) {
    if (Buffer.byteLength(result) <= budget.valueBytes) return result;
    if (!budget.truncated.includes(key)) budget.truncated.push(key);
    return truncateUtf8(result, budget.valueBytes);
  }
  if (
    mayInlineFiles(key, result) ||
    (result.length * 3 > budget.valueBytes && Buffer.byteLength(result) > budget.valueBytes)
  )
    collector.candidates.push({ key, value: result });
  return result;
}

/**
 * One value through the redactor and Hue's value cap. Text over the cap is cut to a UTF-8 prefix
 * and bytes over it are replaced by the receiver's marker, as the receiver itself does to a
 * value over its cap, and the value's key (`listAs`) is listed under `hue.truncated`: the span
 * is exported whole with the rest of its evidence, and a reader knows the one value is partial.
 * Dropping the record for a large value lost every call, result and reply it recorded.
 */
function redactValue(
  value: unknown,
  path: string,
  options: HueOptions,
  budget: RedactionBudget,
  depth = 0,
  listAs = path,
  whole = false,
): unknown {
  if (++budget.nodes > MAX_RECORD_NODES || depth > 32)
    throw new Error("Telemetry value exceeds the supported nesting limit");
  if (typeof value === "string") {
    // `whole`: a log record's body left for the upload step, which cuts what it does not upload.
    const cap = whole && budget.cut?.has(value) !== true ? Infinity : budget.valueBytes;
    // The redactor sees the recorded text past the cap, so a secret that crosses the cap is still
    // its to recognize; what it returns is cut to the cap afterwards. Text the queue cut when the
    // record was admitted (far past the cap) reached the redactor without its continuation, so
    // the end of the answer, which may hold the start of a secret it could not recognize, is
    // never exported.
    const cutWhenQueued = budget.cut?.has(value) === true;
    let result = redactedText(value, path, options, Math.min(cap, budget.valueBytes));
    if (cutWhenQueued && options.redact) result = withoutTail(result, REDACTION_CONTEXT_UNITS);
    const bytes = Buffer.byteLength(result);
    if (bytes <= cap && !cutWhenQueued) {
      budget.bytes += bytes;
      return result;
    }
    // Within the cap's code units but over its bytes (multibyte text), or cut when queued: cut to
    // the bytes, and listed either way.
    if (!budget.truncated.includes(listAs)) budget.truncated.push(listAs);
    budget.bytes += cap;
    const cut = truncateUtf8(result, cap);
    // A log body's string the queue cut is no whole file: the upload step leaves it as cut.
    if (whole && cutWhenQueued && budget.offload) (budget.offload.bodyCut ??= new Set()).add(cut);
    return cut;
  }
  // A value the queue replaced by the receiver's marker (a tool definition or recorded request
  // too long to scrub when it was queued) is listed as cut.
  if (depth === 0 && isTruncatedMarker(value)) {
    if (!budget.truncated.includes(listAs)) budget.truncated.push(listAs);
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_RECORD_NODES)
      throw new Error("Telemetry array exceeds the complexity limit");
    return value.map((item, index) =>
      redactValue(item, `${path}.${index}`, options, budget, depth + 1, listAs, whole),
    );
  }
  if (value instanceof Uint8Array) {
    if (value.byteLength <= budget.valueBytes) {
      budget.bytes += value.byteLength;
      return value;
    }
    // Bytes are never cut: a shortened encoding is a different value.
    if (!budget.truncated.includes(listAs)) budget.truncated.push(listAs);
    return truncatedMarker(value.byteLength);
  }
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        redactValue(item, `${path}.${key}`, options, budget, depth + 1, listAs, whole),
      ]),
    );
  return value;
}

/**
 * A log record's body, placed by the upload step, cut as {@link redactLog} cuts one: each string
 * over the cap cut to it and bytes over it replaced by the receiver's marker, and a structured
 * body still over the cap replaced by the marker. Whether anything was cut, for `hue.truncated`.
 */
export function capLogBody(body: unknown, valueBytes: number): { body: unknown; cut: boolean } {
  let cut = false;
  const visit = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (Buffer.byteLength(value) <= valueBytes) return value;
      cut = true;
      return truncateUtf8(value, valueBytes);
    }
    if (value instanceof Uint8Array) {
      if (value.byteLength <= valueBytes) return value;
      cut = true;
      return truncatedMarker(value.byteLength);
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value !== null && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
    return value;
  };
  const size = structuredBytes(body);
  const result = visit(body);
  if (result !== null && typeof result === "object" && structuredBytes(result) > valueBytes)
    return { body: truncatedMarker(size), cut: true };
  return { body: result, cut };
}

/** Whether a log record is a GenAI event, whose structured body carries messages. */
export function isGenAiLog(log: ReadableLogRecord): boolean {
  const name = log.eventName ?? log.attributes["event.name"];
  return typeof name === "string" && name.startsWith("gen_ai.");
}

/** Whether a log body is structured (an object or array), so a pointer can address inside it. */
export function isStructuredBody(body: unknown): boolean {
  return body !== null && typeof body === "object" && !(body instanceof Uint8Array);
}

/** A record's URL fields, each with its recorded length, which its scrubbed form never exceeds. */
function urlFields(values: Record<string, unknown>): Map<string, number> {
  const fields = new Map<string, number>();
  for (const key of ["url.full", "http.url", "http.target", "url.path"]) {
    const value = values[key];
    if (value !== undefined) fields.set(key, typeof value === "string" ? value.length : 0);
  }
  const resource = values["resource.name"];
  if (typeof resource === "string" && /^https?:/i.test(resource))
    fields.set("resource.name", resource.length);
  return fields;
}

/** A URL field without credentials, query or fragment; undefined when it is no HTTP URL (an
 * array included) or its scrubbed form outgrows `cap`. */
function scrubbedUrl(key: string, value: unknown, cap: number): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const path = key === "http.target" || key === "url.path";
    const parsed = scrubHttpUrl(path ? new URL(value, "http://http-capture.invalid") : value);
    const safe = path ? parsed.pathname : parsed.href;
    return safe.length <= cap ? safe : undefined;
  } catch {
    return undefined;
  }
}

function scrubUrlFields(values: Record<string, unknown>, fields: ReadonlyMap<string, number>) {
  for (const [key, cap] of fields) {
    const value = values[key];
    if (value === undefined) continue;
    const safe = scrubbedUrl(key, value, cap);
    if (safe === undefined) delete values[key];
    else values[key] = safe;
  }
}

/**
 * A record's attributes through the redactor. `listPrefix` is how a cut value of these
 * attributes is listed under the record's `hue.truncated`: the key alone for the record's own
 * attributes, `event:<name>:<key>` for an event's, as Hue's receiver lists the values it cuts.
 * Every map but a span's own (which {@link redactSpan} scrubs by its HTTP identity) drops
 * `url.query` and exports its URL fields scrubbed, before and after the redactor.
 */
function attributes<T extends Record<string, unknown>>(
  source: T,
  options: HueOptions,
  path: string,
  budget: RedactionBudget,
  listPrefix = "",
  own: boolean | "log" = false,
): T {
  const urls = own === true ? undefined : urlFields(source);
  // Metadata-only export summarizes the tool definitions it removes by name and digest.
  const summarized = options.captureContent ? source : withToolCatalogSummary(source);
  const result = Object.fromEntries(
    Object.entries(summarized).flatMap(([key, value]) => {
      if (!options.captureContent && isContentKey(key)) return [];
      if (urls && key === "url.query") return [];
      const cap = urls?.get(key);
      if (cap !== undefined) {
        value = scrubbedUrl(key, value, cap);
        if (value === undefined) return [];
      }
      // The Span API admits no object attributes. Restore our explicitly cut HTTP marker as
      // OTLP's structured placeholder, so a reader cannot mistake its JSON text for app data.
      if (
        own === true &&
        typeof source["http.request.method"] === "string" &&
        (key === "input.value" || key === "output.value") &&
        Array.isArray(source[TRUNCATED_KEY]) &&
        source[TRUNCATED_KEY].includes(key) &&
        typeof value === "string" &&
        value.length < 256
      ) {
        try {
          const marker: unknown = JSON.parse(value);
          if (
            isTruncatedMarker(marker) &&
            marker &&
            typeof marker === "object" &&
            TRUNCATED_BYTES_KEY in marker &&
            typeof marker[TRUNCATED_BYTES_KEY] === "number" &&
            Number.isSafeInteger(marker[TRUNCATED_BYTES_KEY]) &&
            marker[TRUNCATED_BYTES_KEY] >= 0
          )
            return [
              [
                key,
                redactValue(
                  truncatedMarker(marker[TRUNCATED_BYTES_KEY]),
                  `${path}.${key}`,
                  options,
                  budget,
                  0,
                  key,
                ),
              ],
            ];
        } catch {
          // Other cut content keeps the existing string-prefix representation.
        }
      }
      // A span's own value that may be uploaded is placed by the upload step.
      if (own && budget.offload) {
        const held = offloadValue(key, value, `${path}.${key}`, options, budget);
        if (held !== NOT_HELD) return [[key, held]];
      }
      return [
        [
          key,
          redactValue(
            scrubToolCredentials(key, own === true ? hashInlineFiles(key, value) : value),
            `${path}.${key}`,
            options,
            budget,
            0,
            `${listPrefix}${key}`,
          ),
        ],
      ];
    }),
  ) as T;
  // The redactor may answer with a URL of its own.
  if (urls) scrubUrlFields(result, urls);
  return result;
}

/** The record's attributes with the keys the redaction cut listed under `hue.truncated`, merged
 * with any the application listed itself; unchanged when nothing was cut. */
function withTruncated<T extends Record<string, unknown>>(source: T, budget: RedactionBudget): T {
  if (!budget.truncated.length) return source;
  return { ...source, [TRUNCATED_KEY]: withTruncatedKeys(source[TRUNCATED_KEY], budget.truncated) };
}

export type ResourceCache = WeakMap<Resource, Resource>;

function redactResource(
  resource: Resource,
  options: HueOptions,
  cache: ResourceCache,
  budget: RedactionBudget,
): Resource {
  let result = cache.get(resource);
  if (!result) {
    const cutsBefore = budget.truncated.length;
    result = resourceFromAttributes(
      attributes(resource.attributes, options, "resource.attributes", budget, "resource."),
      { schemaUrl: resource.schemaUrl },
    );
    // A resource whose value was cut is redacted for every record, so each lists the cut.
    if (budget.truncated.length === cutsBefore) cache.set(resource, result);
  }
  return result;
}

/**
 * Server identity and failure of an AI SDK 7 provider-executed (`extension`) tool span, read from
 * its recorded result before content is stripped. OpenAI hosted MCP results carry
 * `{ type: "call", serverLabel, name, arguments, output?, error? }`; nothing else names the server.
 */
function hostedMcpCall(attributes: Attributes): { serverName?: string; failed: boolean } {
  const result = attributes["gen_ai.tool.call.result"];
  if (attributes["gen_ai.tool.type"] !== "extension" || typeof result !== "string")
    return { failed: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return { failed: false };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    return { failed: false };
  const { type, serverLabel, error } = parsed as {
    type?: unknown;
    serverLabel?: unknown;
    error?: unknown;
  };
  if (type !== "call") return { failed: false };
  const valid =
    typeof serverLabel === "string" &&
    serverLabel.trim() !== "" &&
    serverLabel.length <= 256 &&
    !serverLabel.includes("\u0000") &&
    serverLabel.isWellFormed();
  return { ...(valid ? { serverName: serverLabel } : {}), failed: error != null };
}

export function redactSpan(
  span: ReadableSpan,
  options: HueOptions,
  cache: ResourceCache,
  limits: RedactionLimits = {},
): ReadableSpan {
  const budget = budgetOf(limits);
  // Derived before metadata-only stripping so the identity survives without the result itself.
  const hosted = hostedMcpCall(span.attributes);
  const source: Attributes = {
    ...(hosted.serverName === undefined ? {} : { "mcp.server.name": hosted.serverName }),
    ...(hosted.failed ? { "error.type": "mcp_error" } : {}),
    ...span.attributes,
  };
  // A provider can clip URL attributes before correlation. Sanitize only the surviving copy;
  // never reconstruct identity or grow a replacement beyond the provider-accepted value.
  let unmatchedUris = new Map<string, number>();
  if (span.kind === SpanKind.CLIENT && !limits.httpIdentity) {
    const http =
      typeof source["http.request.method"] === "string" ||
      typeof source["http.method"] === "string" ||
      ["url.full", "http.url", "resource.name"].some(
        (key) => typeof source[key] === "string" && /^https?:/i.test(source[key]),
      );
    if (http) {
      unmatchedUris = urlFields(source);
      delete source["url.query"];
    }
  }
  scrubUrlFields(source, unmatchedUris);
  if (limits.httpIdentity) {
    const { contentCuts, attributeValueLengthLimit } = limits.httpIdentity;
    const keys: string[] = [];
    for (const [key, bytes] of contentCuts) {
      if (!Object.hasOwn(source, key)) continue;
      // Structured cut metadata carries no captured content and survives Span API string caps.
      Object.assign(source, { [key]: truncatedMarker(bytes) });
      keys.push(key);
    }
    if (keys.length && Array.isArray(source[TRUNCATED_KEY])) {
      const retained = source[TRUNCATED_KEY].filter(
        (value) =>
          typeof value === "string" &&
          !keys.some(
            (key) =>
              attributeValueLengthLimit !== undefined &&
              value !== key &&
              !Object.hasOwn(source, value) &&
              value === key.slice(0, attributeValueLengthLimit),
          ),
      );
      source[TRUNCATED_KEY] = withTruncatedKeys(retained, keys);
    }
  }
  let httpUrls: Attributes = {};
  if (limits.httpIdentity) {
    const { method, url } = limits.httpIdentity;
    const base = scrubHttpUrl(url);
    source["http.request.method"] = method;
    const legacy = typeof source["http.url"] === "string";
    const target = typeof source["http.target"] === "string";
    const path = typeof source["url.path"] === "string";
    let resourceUrl = false;
    if (typeof source["resource.name"] === "string") {
      try {
        const resource = new URL(source["resource.name"]);
        resourceUrl = resource.protocol === "http:" || resource.protocol === "https:";
      } catch {
        // Custom resource labels keep their existing value.
      }
    }
    for (const key of [
      "url.full",
      "http.url",
      "http.target",
      "url.path",
      "url.query",
      ...(resourceUrl ? ["resource.name"] : []),
    ])
      delete source[key];
    let parsed = base;
    try {
      // One canonical callback protects every alias; its answer must remain a safe HTTP URL.
      for (const key of [
        "url.full",
        ...(legacy ? ["http.url"] : []),
        ...(resourceUrl ? ["resource.name"] : []),
      ])
        parsed = scrubHttpUrl(
          redactedText(parsed.href, `attributes.${key}`, options, budget.valueBytes),
        );
      for (const key of [target ? "http.target" : undefined, path ? "url.path" : undefined]) {
        if (!key) continue;
        const value = redactedText(
          parsed.pathname,
          `attributes.${key}`,
          options,
          budget.valueBytes,
        );
        if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) parsed = scrubHttpUrl(value);
        else {
          parsed.pathname = value.split("?", 1)[0]!.split("#", 1)[0] || "/";
          parsed = scrubHttpUrl(parsed);
        }
      }
      // URL serialization can expand a permitted Unicode callback result beyond the receiver cap.
      if (Buffer.byteLength(parsed.href) > budget.valueBytes)
        throw new Error("HTTP URL exceeds receiver value cap");
      if (
        limits.httpIdentity.attributeValueLengthLimit === undefined ||
        parsed.href.length <= limits.httpIdentity.attributeValueLengthLimit
      )
        httpUrls = {
          "url.full": parsed.href,
          ...(legacy ? { "http.url": parsed.href } : {}),
          ...(resourceUrl ? { "resource.name": parsed.href } : {}),
          ...(target ? { "http.target": parsed.pathname } : {}),
          ...(path ? { "url.path": parsed.pathname } : {}),
        };
      for (const value of Object.values(httpUrls))
        if (typeof value === "string") budget.bytes += Buffer.byteLength(value);
    } catch {
      // A failed URL redactor leaves identity unavailable, never the unredacted aliases.
      try {
        limits.onHttpIdentityFailure?.();
      } catch {
        /* Reporting cannot restore unsafe identity. */
      }
    }
    source["url.scheme"] = parsed.protocol.slice(0, -1);
    source["server.address"] = parsed.hostname;
    source["server.port"] = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  }
  const status = {
    code:
      hosted.failed && span.status.code === SpanStatusCode.UNSET
        ? SpanStatusCode.ERROR
        : span.status.code,
    ...(options.captureContent &&
    span.status.message !== undefined &&
    !(hosted.failed && span.status.code === SpanStatusCode.UNSET)
      ? { message: String(redactValue(span.status.message, "status.message", options, budget)) }
      : {}),
  };
  const events = span.events
    .filter(
      (event) =>
        options.captureContent ||
        !/^gen_ai\.(?:system|user|assistant|tool|choice)/.test(event.name),
    )
    .map((event) => ({
      ...event,
      attributes: attributes(
        event.attributes ?? {},
        options,
        `events.${event.name}`,
        budget,
        `event:${event.name}:`,
      ),
    }));
  const links = span.links.map((link) => ({
    ...link,
    attributes: attributes(link.attributes ?? {}, options, "links.attributes", budget, "link:"),
  }));
  const resource = redactResource(span.resource, options, cache, budget);
  // Last, so every cut of the record, its events', links' and resource's included, is listed.
  let redactedAttributes = withTruncated(
    attributes(source, options, "attributes", budget, "", true),
    budget,
  );
  scrubUrlFields(redactedAttributes, unmatchedUris);
  Object.assign(redactedAttributes, httpUrls);
  if (limits.httpIdentity) {
    const { attributeValueLengthLimit, attributeCountLimit, contentCuts } = limits.httpIdentity;
    const cutKeys: string[] = [];
    for (const key of ["input.value", "output.value"] as const) {
      const value = redactedAttributes[key];
      if (
        typeof value === "string" &&
        attributeValueLengthLimit !== undefined &&
        value.length > attributeValueLengthLimit
      ) {
        Object.assign(redactedAttributes, {
          [key]: truncatedMarker(contentCuts.get(key) ?? Buffer.byteLength(value)),
        });
        cutKeys.push(key);
      }
    }
    if (cutKeys.length)
      redactedAttributes[TRUNCATED_KEY] = withTruncatedKeys(
        redactedAttributes[TRUNCATED_KEY],
        cutKeys,
      );
    // Derived identity must fit the provider's policy just like its original attributes.
    for (const key of ["http.request.method", "http.method", "url.scheme", "server.address"])
      if (
        typeof redactedAttributes[key] === "string" &&
        attributeValueLengthLimit !== undefined &&
        redactedAttributes[key].length > attributeValueLengthLimit
      )
        delete redactedAttributes[key];
    if (attributeCountLimit !== undefined) {
      const original = new Set(Object.keys(span.attributes));
      const bounded: Attributes = {};
      let count = 0;
      for (const key of original)
        if (Object.hasOwn(redactedAttributes, key)) {
          bounded[key] = redactedAttributes[key];
          count++;
        }
      for (const key of [TRUNCATED_KEY, ...Object.keys(redactedAttributes)]) {
        if (
          !Object.hasOwn(redactedAttributes, key) ||
          Object.hasOwn(bounded, key) ||
          original.has(key) ||
          count >= attributeCountLimit
        )
          continue;
        bounded[key] = redactedAttributes[key];
        count++;
      }
      redactedAttributes = bounded;
    }
  }
  return {
    name:
      limits.httpIdentity?.method ??
      (span.kind === SpanKind.CLIENT ? scrubHttpSpanName(span.name) : span.name),
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    duration: span.duration,
    ended: span.ended,
    status,
    attributes: redactedAttributes,
    events,
    links,
    resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

export function redactLog(
  log: ReadableLogRecord,
  options: HueOptions,
  cache: ResourceCache,
  limits: RedactionLimits = {},
): ReadableLogRecord {
  const budget = budgetOf(limits);
  const offload = limits.offload;
  let body: unknown;
  if (offload && options.captureContent && isGenAiLog(log) && isStructuredBody(log.body)) {
    // Left whole for the upload step, which uploads its media and cuts what is left over the cap.
    body = redactValue(log.body, "body", options, budget, 0, "body", true);
    offload.body = { value: body };
  } else {
    body = options.captureContent ? redactValue(log.body, "body", options, budget) : undefined;
    if (body !== undefined && typeof body !== "string") {
      // A structured body over the cap is replaced by the receiver's marker, as the receiver
      // would replace it; the marker names the body's size as recorded, before any text part
      // was cut.
      if (Buffer.byteLength(JSON.stringify(body)) > budget.valueBytes) {
        body = truncatedMarker(structuredBytes(log.body));
        if (!budget.truncated.includes("body")) budget.truncated.push("body");
      }
    }
  }
  const redactedAttributes = attributes(
    log.attributes,
    options,
    "attributes",
    budget,
    "",
    offload ? "log" : false,
  );
  const resource = redactResource(log.resource, options, cache, budget);
  const scopeAttributes = log.instrumentationScope.attributes
    ? attributes(log.instrumentationScope.attributes, options, "scope.attributes", budget, "scope.")
    : undefined;
  return {
    hrTime: log.hrTime,
    hrTimeObserved: log.hrTimeObserved,
    spanContext: log.spanContext,
    severityText: log.severityText,
    severityNumber: log.severityNumber,
    eventName: log.eventName,
    body: body as ReadableLogRecord["body"],
    attributes: withTruncated(redactedAttributes, budget),
    resource,
    instrumentationScope: {
      ...log.instrumentationScope,
      ...(scopeAttributes ? { attributes: scopeAttributes } : {}),
    },
    droppedAttributesCount: log.droppedAttributesCount,
  };
}
