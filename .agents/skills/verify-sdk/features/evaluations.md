# Evaluations

Code runs eval sets against a local target with `@hue-run/sdk/evals` (TypeScript) or `hue_sdk.evals` (Python): clients for eval sets, evaluators and runs, local scorers, checkpoints and resumable uploads.

## Sub-features

- `eval-client` creates and reads eval sets, evaluators and runs through `/api/v1` paths.
- `eval-runner` runs targets, scores locally, checkpoints and resumes. An experiment with `repetitions` runs each case once per repetition, each with its own execution, checkpoint and `repetition` in the target context; `collectExperimentVerdicts` returns a row per repetition. `hue eval --repeat` drives it (see [hue CLI](hue-cli.md)).
- `eval-upload-handoff` calls optional replayable `onUploaded` hooks before simulation attempt completion or worker queue acknowledgment. A failed handoff preserves uploaded outputs for recovery.
- `eval-direct` runs direct cases and files (TypeScript).
- `eval-world-reference` admits cases built from a trace and pinned to a user World: a worker that supplies `target` declares `world-model-reference:v1` beside `environment:v1` (TypeScript; `hue eval --worker` included) and both evaluation clients send `X-Hue-World-Reference: 1` on every request. A case whose read lists `worldModelReference` with a null `environmentVersionId` is a World case at every decision (`pinsWorld`): `hue eval --check` counts it in `worldCases`, the worker and runner take the World path, and the World is created from the execution with no `environmentVersionId`.
- `eval-media` reads recorded media back (`client.media.fetch`, `client.media.resolve`), rehydrates case inputs from case files (`rehydrateMedia`, `rehydrate_media`) and pins files on case writes (`CaseWrite.files`, `add_case(files=...)`).
- `eval-files-py` hands pinned input files to Python targets and local scorers (`TargetContext.files`, `ScoreContext["files"]`).

## How to get to it (user POV)

- `import { ... } from "@hue-run/sdk/evals"` (packages/sdk-typescript/EVALUATIONS.md).
- `from hue_sdk.evals import EvaluationClient, run_experiment` (packages/sdk-python/EVALUATIONS.md).

## Driving it with the package tests

Preconditions:

- Dependencies installed (Launch). The tests start their own loopback evaluation receivers; the stub is not used.

- **TypeScript.** `cd packages/sdk-typescript && bun test tests/evals.test.ts -t "<behavior>"`. The whole file is 42 tests in about 17 s. Related files: `attempt`, `checkpoint-lock`, `files`, `verdicts`, `scorer-publication`, `local-worker`.
- **Verdict pagination.** From `packages/sdk-typescript`, run `bun test tests/verdicts.test.ts -t "reads 5,010"` for a synthetic run with 2,505 executions and two evaluators. The two tests check complete verdicts for all subjects and for one subject on the last result page. The full npm verifier repeats the suite against the installed tarball.
- **Oversized trace.** `cd packages/sdk-typescript && bun test tests/evals.test.ts -t "snapshot limits"`. Expected: a completion Hue refuses with 413 `evidence_too_large` is sent again under `fail_case` (failed, evidence omitted) or `pending` (true state), and without a policy the refusal is raised while the next case still runs.
- **Judge budget.** `cd packages/sdk-typescript && bun test tests/evals.test.ts -t "judge budget"`. Expected: `getJudgeBudget()` returns the organization's monthly AI budget (`organizationBudget`) unchanged, `null` when the server has none, and an older server's response without it.
- **Upload handoff.** `cd packages/sdk-typescript && bun test tests/cli-eval-direct.test.ts -t "hosted judge.*handoff"`. Expected: a failed initial checkpoint write, a failed attempt marker and an interrupted worker acknowledgment resume the original uploaded outputs without invoking the agent again. Uses synthetic loopback receivers.
- **World deadline.** `cd packages/sdk-typescript && bun test tests/local-worker.test.ts -t "world's deadline|World handoff received"`. Expected: a running target receives the abort signal at the deadline plus its margin, and a handoff that arrives after the margin records `TargetTimeout` without calling the target.
- **Python.** `cd packages/sdk-python && uv run --frozen --all-groups pytest tests/test_evaluations.py -q -k product_registry`. Expected: selected tests pass in about 1 s.
- **World reference.** `cd packages/sdk-typescript && bun test tests/files.test.ts tests/environment-files.test.ts -t "registrations declare|declared only with an environment target|registers the capability"` and `cd packages/sdk-python && uv run --frozen --all-groups pytest tests/test_evaluations.py -q -k keep_distinct_ids`. Expected: `registeredCapabilities` with `target` returns `environment:v1` and `world-model-reference:v1`, refuses the latter without `target`; the Python receiver sees `X-Hue-World-Reference: 1`. `tests/evals.test.ts` asserts the header on every TypeScript client request. Model-reference cases: `bun test tests/cli-eval-direct.test.ts tests/local-worker.test.ts -t "model reference|reference cases"`. Expected: `--check` reports `mode: simulation, worldCases: 1`; the command worker and `runLocalAgent` create one World per reference case whose create body has `executionId` and no `environmentVersionId`.

## Gotchas

Invocation contract checks: `cd packages/sdk-typescript && bun test tests/eval-invocations.test.ts`
and `cd packages/sdk-python && uv run --frozen --all-groups pytest tests/test_eval_invocations.py`.
Both languages preserve creation bytes on safe retries, URL-encode project-scoped identity
lookups, create a frozen baseline, preserve all five server receipt verdicts and reject receipts
from a different manifest. The npm verifier and installed Python release consumer run these
tests against archives. Shared runners default to 20 and accept positive safe integer concurrency;
automatic recovery never repeats an uncertain world-backed target.
Terminal executions with a saved subject resume scoring in the original scoring run from a
fresh checkpoint directory. TypeScript: `bun test tests/evals.test.ts -t "fresh checkpoint recovers"`
recovers the original subjects and scores of an already-finished experiment with one finish
request across both calls. Python: `pytest tests/test_evaluations.py -k remote_completion` checks
that an already-finished run keeps its existing result IDs or recovers missing scores without
repeating a target or sending a second finish request.

- The stub does not implement evaluation routes; a script that calls `EvaluationClient` against it fails. Use the test receivers.
- A live run against a real Hue project needs a maintainer's project key and is not part of PR verification.

## Generated media files

Both SDKs accept the same 22 generated-file content types: PDF, DOCX, PPTX, XLSX, `application/json`, `text/plain`, `text/csv`, `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `image/avif`, `audio/mpeg`, `audio/wav`, `audio/ogg`, `audio/webm`, `audio/mp4`, `audio/flac`, `audio/opus`, `audio/aac`, `video/mp4` and `video/webm`. TypeScript adds GIF and six audio types; Python now restricts managed outputs to this list. Python input files still accept arbitrary valid MIME types. Verify rejection of unsupported outputs such as `audio/pcm`, byte identity, content types, generated-file reservation and completion with a synthetic receiver. For `.mp4` and `.webm`, verify that the declared MIME type distinguishes audio from video.

The file lifecycle checks are:

- **TypeScript.** From `packages/sdk-typescript`, run `bun test tests/files.test.ts -t "downloads pinned inputs, uploads generated files and grades them locally"`.
- **Python.** From `packages/sdk-python`, run `uv run --frozen --all-groups pytest tests/test_managed.py -q -k claim_upload_checkpoint_flush_and_duplicate`.

## Reading media back and case files

The tests run synthetic loopback Hue and storage routes; the storage route asserts that the project key never reaches it.

- **Media read-back.** TypeScript: from `packages/sdk-typescript`, `bun test tests/media.test.ts` (24 tests, about 5 s: digest verification, `digest_mismatch`, `missing` and `not_found`, one `Retry-After` retry, one retry of a grant whose connection breaks mid-answer and none of one cut past 64 KiB, a redirect failed with its status and never retried, a plain HTTP link refused unless its loopback host is written `localhost`, `127.0.0.1` or `[::1]`, `forbidden`, timeout, a download that ends when bytes stop but not while they keep arriving, `too_large`, snapshots, a snapshot's untyped parts typed from `blobs` (the record's `hue.blobs`, in every form Hue reads), entries with an out-of-range size ignored, text kept as its first 16 KiB never written and listed as `prefix_only` for every entry naming its field, `resolve` over messages with a failure, `as: "bytes"`, `rehydrateMedia`, an Anthropic source with a null type, an own `__proto__` key kept, and blob content written back as base64 for every media type, so Hue reads it as the same bytes). Python: from `packages/sdk-python`, `uv run --frozen --all-groups pytest tests/test_media.py -q` (62 tests, about 30 s, the same behaviors plus the case write files below).
- **Media links from a remote origin.** Those tests run a loopback Hue origin, which keeps the rule above. From any other origin a link must be HTTPS to a host whose every address is public: the host is resolved once and the download connects to that address (TypeScript `pinnedDownload` in `src/pinned-download.ts`; Python `_PinnedAdapter`, never through a proxy), with TLS checked for the link's host. A link to loopback, a private network, or a name with any such address fails with `failed` before any request. To check it, serve Hue over HTTPS under a name the test resolves to loopback and answer links to `127.0.0.1`, `[::1]`, `localhost`, `https://127.0.0.1` and a name whose later lookups change; the probe must record no request.
- **Case write files.** TypeScript: `bun test tests/case-files.test.ts`. Python: `uv run --frozen --all-groups pytest tests/test_media.py -q -k add_case`. Expected: uploads reserve the declared identity, stage the exact bytes, settle `ready`, the case body carries `files: [{artifactId, role}]`, a repeated write uploads nothing, a corrected content type reserves a new artifact, the version ID's case does not change the artifact, an artifact a reference names and a file uploads as is pinned once, files outside the policy (a name counted in UTF-16 code units, a name or type beside an `artifactId`, a `path` that cannot be read) or a case Hue would refuse (its revision, key, values or size as sent) are refused with no request, a `path` is hashed a slice at a time and read again whole only to be uploaded, one file at a time (TypeScript: the check reads at most 1 MiB at a time before any upload, and each file is read whole only after the one before it was sent; Python: the write's traced allocations stay under two 8 MiB files of four), and a `path` rewritten, grown, shrunk or removed after its reservation is refused (`TypeError`, `ValueError`) before any of its bytes are sent, without completing its artifact or writing the case.
- **Python runner files.** `uv run --frozen --all-groups pytest tests/test_evaluations.py -q -k "pinned or evaluator_only"`. Expected: the target sees only agent-visible files (0600 in a 0700 directory), no target, of the case or a later one, finds an evaluator-only file on disk, the local scorer sees every pinned file in `run_experiment` and in `rescore`, and a mismatched download raises `CaseFileError` before any execution starts.
- **TypeScript direct case files.** `bun test tests/files.test.ts -t "evaluator-only files are gone"`. Expected: the scorer grades the evaluator-only template from disk, and when the case ends that copy is gone while the agent's copies, its work and its outputs stay.

## World client names

`WorldClient.createWorld`, `listWorlds` and `getWorld` share the existing identity, pagination,
validation and transport behavior with the compatibility methods. Run
`bun test tests/world-client.test.ts` from `packages/sdk-typescript` for canonical and legacy
routes, identical request bodies, runtime IDs, account tokens and opaque model cursors. The
installed-package verifier runs the same file against the packed exports. World APIs in this
checkout remain subject to the release boundary in `WORLDS.md`.

Each `WorldSurface` may carry `connection` (`WorldSurfaceConnection`, `WorldClientHint`). Run
`bun test tests/world.test.ts -t "connection reaches the handoff"` from `packages/sdk-typescript`
and `uv run --frozen --all-groups pytest tests/test_environment.py -q -k surface_connection` from
`packages/sdk-python`: the handoff keeps it as the World API states it, as its own copy, and
invents none for an older Hue.

The handoff's `env` keeps only the documented carriers (`HUE_WORLD_*`, `BAGGAGE`, `TRACEPARENT`,
`HUE_SIM_*` URL/alias/address/token); `worldHandoff` and `world_handoff` drop every other name a server
sends, so a hostile origin cannot set proxy, loader or Git variables on the spawned agent. Run
`bun test tests/world.test.ts -t "documented env carriers"` from `packages/sdk-typescript` and
`uv run --frozen --all-groups pytest tests/test_environment.py -q -k documented_env_carriers`
from `packages/sdk-python`.

Both SDKs accept `HUE_SIM_*_ADDRESS` carriers for gRPC connections. Run
`bun test tests/world.test.ts -t "inherited gRPC addresses"` from `packages/sdk-typescript` and
`uv run --frozen --all-groups pytest tests/test_environment.py -q -k inherited_grpc` from
`packages/sdk-python`: the handoff to agent-environment path removes inherited addresses and
retains only the current World's unqualified or account-specific addresses.

Run `bun test tests/world-readiness.test.ts tests/world-models.test.ts` from
`packages/sdk-typescript` and `uv run --frozen --all-groups pytest
tests/test_world_readiness.py tests/test_world_preparation.py -q` from `packages/sdk-python`
for optional processing and preparation metadata, the unchanged two-minute preparation wait,
same-key retry identity, cancellation, terminal refusals without repeated requests, oversized
metadata rejection, and sanitized error content. Build and install an npm tarball or Python
wheel when changing these exported types or transport paths.
