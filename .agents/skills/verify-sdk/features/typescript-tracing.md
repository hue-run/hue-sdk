# TypeScript tracing

Safe initialization reports a fixed failure diagnostic, without reading a caught provider error's properties. Verify secret-bearing errors, throwing message getters and non-string messages with `bun test tests/sdk.test.ts -t "safe initialization"`; the business callback must still execute once and diagnostics must contain no provider content.

An application creates a client with `createHue`, records spans and tools, and receives an export report from `flush()` that states what Hue accepted.

## Sub-features

- `ts-span` records `withSpan`, `tool` and `model` spans with input and output.
- `ts-subagent` records `subagent()` as an `invoke_agent {name}` span (`gen_ai.agent.name`, `hue.agent.role` `subagent`) under the active tool span, or under `parentContext` from `extract()` in another process.
- `ts-capture` honors `captureContent` and redaction before export.
- `ts-http` records outbound HTTP identity and bounded text bodies by default from `createHue()`
  and `createHueTransport()`, with explicit identity-only and disabled modes.
- `ts-ack` reports accepted, rejected and failed records truthfully from the receiver's acknowledgement.
- `ts-lifecycle` covers `flush`, `shutdown` and the fail-open `*Safe` variants.
  Tool, subagent, model and usage helpers isolate throwing metadata getters from application
  callbacks and preserve their result or original exception exactly once. Disabled and closed
  clients never read that metadata. Verify with
  `bun test tests/sdk.test.ts -t "metadata failures preserve work|metadata-only model"`.
  A drain with completed spans defers advisory live placeholders until the drain and its uploads
  finish, without waiting for a second acknowledgement. Verify with
  `bun test tests/live-spans.test.ts -t "flushSafe defers|in-flight export|batch boundary"`
  and `bun test tests/blobs.test.ts -t "live parent stays deferred"`.
- `ts-vercel-lifetime` registers admitted completed spans and logs synchronously with Vercel's
  public `waitUntil`, preserving scheduled batching and waiting for acknowledgement and queued
  media upload reports. Export-start cohorts keep later requests from extending an earlier
  request indefinitely. Background failures remain visible to explicit flushes, host hook
  failures preserve accepted records, disabled clients register nothing, and other hosts retain
  normal batching. Verify with `bun test tests/lifetime.test.ts`.
- `ts-media` inspects bounded, nonempty media and exports exact digests and blob entries.
- `ts-file-upload` covers opt-in `recordFile` uploads and name validation.
- `ts-attachment` places `Attachment` in recorded values and uploads it under `<attribute>#<pointer>` or `body#<pointer>`.
- `ts-platforms` records one `execute_tool` span per `composio.tools.execute`, Tool Router
  `session.execute` and `pipedream.actions.run` call on a client wrapped with `instrumentComposio`
  or `instrumentPipedream`: REST request field names as arguments, the SDK response as result,
  `hue.integration.platform`/`version` and the configured endpoint, with the caller's return
  value unchanged. Verify with `bun test tests/platforms.test.ts`.
- `ts-ai-sdk` records AI SDK 7 calls through `hueTelemetry(hue)`, with the end user and conversation from the call's runtime context (`userId`, then `sessionId` or `threadId`, or the keys `HueTelemetryOptions` names) as `user.id` and `gen_ai.conversation.id`.

## How to get to it (user POV)

- `import { createHue } from "@hue-run/sdk"` in a Node 22+ or Bun script (README "Send a trace").
- `@hue-run/sdk/ai-sdk` for Vercel AI SDK telemetry.

## Driving it with node and the loopback stub (fake Hue API)

Preconditions:

- `bun run build` done in `packages/sdk-typescript`; stub running; `HUE_BASE_URL` exported.

- **Drive.** Write the README example against the stub and run it:

  ```sh
  cat > "$V"/drive.mjs <<'JS'
  import { createHue } from "../../packages/sdk-typescript/dist/index.js";
  const hue = createHue({ apiKey: "synthetic-verify-key", baseUrl: process.env.HUE_BASE_URL, serviceName: "verify-sdk", captureContent: true });
  try {
    console.log("project", (await hue.checkConnection()).id);
    await hue.withSpan("chat", async (span) => {
      span.setOutput(await hue.tool("uppercase", "hello", () => "HELLO"));
      console.log("traceId", span.traceId);
    }, { sessionId: "verify-session", input: "hello" });
    console.log("flush", JSON.stringify(await hue.flush()));
  } finally {
    await hue.shutdownSafe();
  }
  JS
  node "$V"/drive.mjs
  cat "$V"/stub.log
  ```

  Expected: `project 00000000-0000-4000-8000-000000000001`, a trace ID, and `flush {"acceptedSpans":2,...,"failedSpans":0,...}`. The stub log gains `GET /api/v1/projects/current` and `POST /api/v1/otlp/v1/traces` with status 200.
- **Behavior test.** `cd packages/sdk-typescript && bun test tests/sdk.test.ts -t "redaction happens before export"`. Expected: `1 pass`, `0 fail` in under 1 s. Swap the pattern for the behavior you changed (`grep -n 'test(' tests/sdk.test.ts`).
- **AI SDK 7 runtime context (`ts-ai-sdk`).** `cd packages/sdk-typescript && bun test tests/ai-sdk.test.ts -t "runtime context|runtime-context keys"`. Expected: `2 pass`, `0 fail` in under a second: every span of a call (tool span included) carries the runtime-context user and conversation, custom keys, unusable values ignored, an enclosing `withSpan` identity winning, no other runtime-context value exported, and both mappings off leaving the options as before.
- **Sub-agents (`ts-subagent`).** `cd packages/sdk-typescript && bun test tests/sdk.test.ts -t subagent`. Expected: `6 pass`, `0 fail`: attributes, kind, parentage, nesting, error status, metadata-only mode, throwing metadata getters and continuation from W3C headers through a second client.

## Gotchas

- The drive imports `dist/`, so rebuild after editing `src/`.
- `tests/sdk.test.ts` takes 46 s whole because one case waits out a 30 s Retry-After. Always use `-t`.
- The stub acknowledges everything. Rejection and partial-success paths need the test receivers in `tests/`, not the stub.

## Recorded media and file uploads
- Langfuse-shaped values and raw PCM (since TypeScript 0.19.1 / Python 0.12.1): a JSON-convention attribute whose whole text is a `data:` URL (a Langfuse SDK's string input or output) uploads and is placed as `<attribute>#`, while other non-JSON text stays as recorded; `audio/pcm`, `audio/x-pcm` and `audio/L16` with a declared rate keep `;rate=<n>;channels=<n>` in the reservation, the `hue.blobs` entry and the placed part, and `pcm16` audio is listed as `audio/pcm;rate=24000;channels=1`. Verify with `bun test tests/blobs.test.ts -t "raw data: URL|raw PCM|PUT"` and `bun test tests/large-media.test.ts -t "raw data: URL"` and compare against Fern's `pcmFormatOf`.
- Signed URLs (unreleased): a reservation's upload URL, an evaluation artifact upload, a media download link, a managed-target upload and the `hue traces import upload` / `hue world create` uploads are used only on the configured Hue origin or over HTTPS to a host whose every address is public, through `src/signed-url.ts` (`linkTarget`, `pinnedLookup`, `pinnedFetch`); the request connects only to the checked addresses, and a value PUT to Hue's own origin connects to the address its reservation reached. Plain HTTP to another loopback host or port, and `allowInsecureHttp` to another host, fail the value. Drive it with a loopback Hue whose reservation names another loopback port, `localhost` against a `127.0.0.1` origin, and an HTTPS name resolving to `127.0.0.2`: none may receive a connection. For DNS rebinding, preload a `getaddrinfo` shim that answers a public address first and `127.0.0.2` after; the PUT must not reach `127.0.0.2`.
- Uploads run after export (since 0.19.0): a record is sent with its digest parts, prefixes and `hue.blobs` entries before any reservation, and its uploads run in the background. Verify with `bun test tests/blobs.test.ts -t "uploads after export"`: a span reaches the receiver while its PUT is blocked, a later span is not held behind an earlier upload, a blob 429 never draws on the export hold, a late failure keeps the entry, and a second request's `flushSafe()` sends its own span. Lines above that say failed uploads add no entries describe values refused when their record is exported.
- `ts-media` covers the shared `tests/fixtures/media-parts/cases.json` corpus across `gen_ai.input.messages`, `gen_ai.output.messages` and `ai.prompt.messages`, including OpenAI content arrays, and the other attributes Hue reads files from (`ai.prompt`, `input.value`/`output.value`, tool arguments and results, OpenLLMetry entities and `gen_ai.prompt.<n>.content`, Langfuse inputs, outputs and metadata, `metadata`, `ai.telemetry.metadata.<key>`, OpenInference flattened image URLs). A case's `value` is raw attribute text compared exactly; `messages` is JSON compared parsed. Outside the recorded messages a failed upload leaves the file inline. The corpus's `logs` cases drive `recordMessages` and compare the log body, its `body#<pointer>` entries and the trace the bytes were stored under. Compare both successful uploads and failed uploads with each fixture's exact messages and ordered compact JSON strings in `hue.blobs`. Hash the decoded bytes, not their base64 spelling. Content that reads as base64 is decoded whatever its declared type, as Hue reads it (`YWJj` is `abc`; corpus `genai-text-base64-*`, `vertex-media-text-base64-over-limit`, `ai-file-text-base64-over-limit`); other content is its own UTF-8 text. An invalid declared MIME type falls back to a valid data URL MIME type, then the binary/text default.
- Nonempty eligible binary parts within inspection limits export part-level `sha256` and `size` at every size. Empty values stay recorded without uploads. Successful text uploads over 64 KiB retain a UTF-8-safe 16 KiB prefix and a content-field blob entry; a text file held as bare base64 takes the digest form. Failed text uploads retain the digest and size without an entry.
- Placing a file keeps every other byte of the recorded JSON, in the attribute and in a JSON-encoded tool string (corpus `tool-strings-keep-recorded-bytes`, `tool-call-arguments-js-numbers`, `input-value-request-numbers`). Files more than ten levels deep, attribute JSON nested past 32 levels or holding an integer past 2^53, and an `input.value` declared `text/plain` are left as recorded (corpus `input-value-file-deeper-than-the-reader`, `input-value-nested-past-the-reader`, `input-value-js-numbers`; `bun test tests/blobs.test.ts -t "declared text/plain"`).
- Names must be nonblank after trimming, contain at most 256 UTF-16 code units, be well-formed Unicode and contain no C0 characters (U+0000–U+001F) or DEL (U+007F). Invalid source names stay in the message but do not enter blob metadata. Remote URLs, file IDs and S3 locations stay unchanged and cause no fetch.
- `ts-file-upload` covers `recordFile`: the existing `hue.file` event stays present, `upload` defaults to `false`, and supplied data is limited to 25 MiB. With `upload: true`, a successful upload adds `event:hue.file:<sha256>` to the same span. A `path` names a regular file: a named pipe is refused at once, never waited on, and counted. Up to 25 MiB it is read as `data`; a regular file over 25 MiB, up to 1 GB, is hashed a slice at a time when recorded and read from disk at upload, sent only if its size and SHA-256 still match (the last slice withheld until they do); a changed, removed or pipe-replaced file uploads nothing, completes nothing and counts one fallback, each read of a source starts fresh, another reference to the same bytes uploads its own, and a 2xx answered before the whole body was sent is a failure; a file over 1 GB, or `data` with `path`, counts an instrumentation failure (`bun test tests/blobs.test.ts -t "given by path"`, sparse temporary files). Digest-only records do not upload. An invalid helper name omits only the name and counts an instrumentation failure while preserving the otherwise valid event.
- Verify duplicate media is reserved once per trace, failed uploads add no entries, and `captureContent: false` and setup credentials cause no upload requests. Whole string attributes retain their separate 1,000,000,000-byte upload limit.
- One export fits every span before any helper upload, then uploads the admitted files of all its spans four at a time within one upload budget; a file whose event was redacted or shed is not uploaded, and copies of one file share a single upload without holding a place another file needs. A requested upload of a span dropped at the queue counts in `uploadFallbacks`.
- Media inspection is bounded to 8 Mi UTF-16 code units per attribute and 16 Mi per record. A skipped value keeps its original content for ordinary hold, cut or drop admission, and export inspects only the span attributes admission inspected. A span's own attribute held whole past those bounds (admission's `large` keys) is read in place at export (`src/large-media.ts`): strict base64 and base64 `data:` URL strings over 16 Ki code units without escapes become stand-ins in a skeleton parsed within 8 Mi (scanned a 1 MiB window at a time between event-loop turns), their files are decoded, hashed and uploaded a window at a time into a reused buffer, and the placement edits the skeleton, the strings no file replaced written back as a `JoinedText` uploaded or cut from its pieces. A percent-escaped `data:` URL is parsed, so past the bound its value uploads whole. Check the corpus's `large` cases (6.3 MB files) for both outcomes, that a 10 MB audio part is never parsed or decoded whole (`JSON.parse` under 64 KiB, base64 decodes of at most 1 MiB), that a value past the record's allowance is read in place, that JSON around the files over 8 Mi and a 9 Mi percent-escaped `data:` URL still upload whole, that the corpus's `placements` (lone surrogates hashed and cut as U+FFFD) match, and that `tests/large-media.test.ts` places every corpus shape (and the corpus lengthened past a lowered threshold) exactly as the parsed path does (`bun test tests/blobs.test.ts -t "past the inspection bounds|read in place"`, `bun test tests/large-media.test.ts`). In recognized message attributes on resources, events, links and log records that are not offloaded, inline media up to 64 KiB stays verbatim; larger inline media becomes a digest, preserving legacy behavior. Resources, events and links never upload; a log record correlated with a span uploads its inspected attributes' and its `gen_ai.*` structured body's media under its own trace, together with the attachments its body holds, in one placement step; a log record's message file that is not uploaded keeps the same 64 KiB rule. Verify both sides of the threshold and that no nested upload requests occur. Explicit `recordFile({ upload: true, ... })` remains the event upload opt-in.

Use a loopback receiver that implements blob reservation, byte upload and completion for the success path, then refuse reservation or upload for the fallback path. The generic `stub-hue.py` returns 404 for blobs and proves only fallback. Repeat the helper upload and privacy checks from an installed npm tarball and inspect the decoded OTLP payload and received bytes.

The shared corpus covers empty byte fields, null alternate MIME/name/inline-data selectors, a valid 128-astral-character name (256 UTF-16 units), invalid 129- and 256-astral-character names, blank names, C0, DEL and lone surrogates. Keep both fixture files byte-identical.

Run from `packages/sdk-typescript`:

```sh
bun test tests/blobs.test.ts -t "media wire"
bun test tests/blobs.test.ts -t "log media wire|media beyond the recorded messages|queue cut"
bun test tests/blobs.test.ts -t "recordFile uploads are opt-in"
bun test tests/blobs.test.ts -t "concurrently within one export|repeated files share|dropped at the queue|code units|admission skipped"
bun test tests/inline-files.test.ts -t "media digest fallback"
bun test tests/blobs.test.ts -t "past the inspection bounds|read in place|given by path"
bun test tests/large-media.test.ts
bun test tests/inline-files.test.ts -t "linear"
```

## Attachments placed in values
- `ts-attachment` covers the `attachments` section of the shared corpus: an `Attachment` in `setInput`/`setOutput`, `model()` input, a `metadata` attribute passed to `withSpan()` (whole and nested) and `recordMessages()` input, with the exact recorded JSON text (the part as `{"type":"blob","mime_type","modality","sha256","size","name"}`) and the ordered `hue.blobs` strings, for successful and refused uploads. The log case's entry sits on the log record, keyed `body#/gen_ai.input.messages/0/parts/1`. A file used twice in one trace is PUT once.
- Also check: `path` and every `data` form give the same digest and the bytes are copied; an invalid attachment records `null` and an invalid name is omitted, each counted as an instrumentation failure (the flush throws, the span is accepted); `captureContent: false` keeps the metadata part without its name and sends no reservations; a redacted or replaced value uploads nothing and counts nothing; a part deeper than 10 levels keeps its digest and counts one fallback; an attachment in a value still over the value limit with its files as digest parts (the value uploads whole) is still uploaded and listed, and its bytes are stored (`bun test tests/blobs.test.ts -t "attachment in a value that uploads whole"`); setup credentials upload nothing.
- A `withSpan()` attribute OpenTelemetry cannot hold (a JSON object, an array not of one primitive type) is recorded as JSON text with or without attachments; bytes over 25 MiB are refused before they are copied, while a `path` over 25 MiB (up to 1 GB) is hashed without being held and uploaded from disk only if unchanged.
- One step places a log record's files: an `Attachment` next to an inline image in one `recordMessages()` body is reserved once, by `offloadLog`, never by the span helper step, and both entries sit on the log record, the inline image's first; refused, both fall back together. A log record's message file that is not uploaded keeps the 64 KiB rule: a small image stays inline and a large one becomes its digest.

Run from `packages/sdk-typescript` (under 1 s):

```sh
bun test tests/blobs.test.ts -t "attachment"
bun test tests/blobs.test.ts -t "one upload step"
```

Expected: `14 pass` and `3 pass`, `0 fail`. `verify-package.mjs` runs `blobs.test.ts` against the packed tarball.

## Opt-in tool endpoint evidence

Use `bun test tests/tool-endpoint.test.ts` against the loopback receiver. Check actual URL/source/method, query allowlisting without deduplication, credentials and fragment removal, metadata-only omission, existing redaction, invalid evidence and unchanged single execution/result/error. Repeat the file against the installed archive before shipping a new endpoint API. These checks make no live provider requests.

## Outbound HTTP capture

Run `bun test tests/http-capture.test.ts` from `packages/sdk-typescript`, then repeat the file
against the installed tarball. From the repository root, run the native driver against that same
consumer with Node.js 22, Node.js 24, the CI-tested Node.js 26, and Bun 1.4.2:

```sh
node packages/sdk-typescript/scripts/verify-http-capture.mjs <installed-consumer> --clients
```

`verify-package.mjs` runs this driver for Node and Bun. `--clients` exercises installed axios,
node-fetch, got, gaxios, googleapis, Slack, undici, Linear and Notion clients against synthetic
loopback services. It requires their test dependencies in the consumer; no live provider is used.

The installed consumer for the provider integration also needs `@vercel/otel@2.1.3`:

```sh
node packages/sdk-typescript/scripts/verify-http-capture-vercel.mjs <installed-consumer>
```

This driver uses the real instrumentor. Check one bodyful span per physical fetch or HTTP
request, delayed bodies, concurrent identical URLs with distinct inputs and reversed responses,
retries, metadata-only mode and restart. Its generic reservation cases check creation context,
pending-span privacy, single-use claims, ambiguous and expired candidates, and overflow fallback.
The reservation child also ends a borrowed span at response headers, then checks full capture
after a body delayed over one second. Explicit flush and shutdown must return with incomplete
output omitted and leave the response unread for the caller. Check one final Hue copy with the
original span ID and no later mutation of the ended vendor span. Existing providers, other
exporters' naming and URL policy, and the request's headers must remain unchanged.

The Vercel driver automatically runs `verify-http-capture-limits.mjs` in 17 isolated policy
cases: value limits 4, 16 and 64, count limits 8, 1 and 0, value limit 0 as unlimited, and the
receiver's 256 KiB cap. Check final and live structured cuts, absent dropped attributes, URL
redactor/count policy, and unmatched Vercel CLIENT names and URI aliases under value limits
4, 16 and 64. Four cases repeat early-ended capture under short value limits and count limits,
including count 0.
The shared-provider case checks direct transport and processor shutdown: the stopped
transport delivers its incomplete copy while the remaining transport captures the full body,
with the original span ID and vendor lifecycle preserved.

Inspect exported CLIENT spans for scrubbed HTTP identity, query arguments in `input.value`,
request bodies merged with those arguments, parsed JSON or text response bodies in `output.value`,
response status and normalized behavior-header attributes, observed wire content types in
`http.request.header.content_type` and `http.response.header.content_type`, and body sizes.
Both content MIME attributes must be `application/json`, including text captured as a JSON string.
Empty successful responses record `null`, including 204 responses without a content type. Compare
consumer bytes with capture enabled and disabled.
Check `captureHttp: false`, `captureHttpBodies: false`, `captureContent: false` and `enabled: false`.
Verify credential filtering and custom redaction while preserving pagination fields such as
`nextPageToken`, truncation markers and the `hue.truncated` key array, exporter suppression,
model identity without content, nested tools resuming HTTP content, borrowed providers and
multiple-client shutdown. Request headers, including an
existing `traceparent`, must reach the server unchanged.

Verify URL/name/legacy-alias and HTTP URL-valued `resource.name` sanitization on Hue's
borrowed-span export snapshot in both content modes, including live placeholders. Also check
unmatched CLIENT names containing HTTP URLs. Recognized credential path segments are redacted
while ordinary resource IDs retain their spelling. Canonical URL redaction hooks must run,
their answers must be sanitized again, and invalid or receiver-over-limit answers must omit
URI fields and report an instrumentation failure, including Unicode answers whose serialized
URL exceeds the receiver cap. Provider-policy URI omissions do not report
a capture failure. Confirm delayed `setHeader` and `flushHeaders` capture the headers
actually sent, with creator parent, model-content policy, session and user metadata preserved
when another scope writes later. No SDK `data` or `readable` listener may be added.

Exercise late, paused, piped, async-iterated, unread and aborted responses, chunked and fixed
lengths, and gzip, deflate and br. A compressed response is decoded for capture only, so
`output.value` holds the decoded body while the application receives its usual bytes: compressed
from node:http, decoded from fetch (Hue reads the compressed bytes inside undici on Node and the
decoded bytes Bun's fetch hands over). Corrupt bytes, or a body over the value cap once decoded,
record a truncation marker, never parsed wire bytes. The instrumentation must
not introduce a response clone reader or an unbounded body buffer.

Node.js 22 lacks undici body-chunk diagnostics. Node.js 22 and 24 expose per-request `onData`
and `onBodySent` callbacks; Node.js 26's response observer uses `onResponseData`. Hue observes
these callbacks without cloning a response. Bun 1.4.2
publishes `http.client.*` for `node:http`, but no undici channels for native `fetch`; its fetch
path is a pull-driven response wrapper. Body-bearing `Request` objects, `Blob`, `FormData` and
stream request bodies in that fallback omit `input.value`, preserving application consumption.
Accessor-backed or custom-prototype request options bypass fallback capture. Redirected native
fetch responses omit `output.value`, because their intermediate requests cannot be observed.
The real-client driver asserts that Bun's default gaxios/googleapis node-fetch shim produces no
spans, then verifies those clients with `fetchImplementation: globalThis.fetch`. Initializing Hue
before importing that shim does not change its path. Recheck these probes when runtime versions
change.
