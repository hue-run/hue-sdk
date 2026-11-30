from __future__ import annotations

import asyncio
import copy
import os
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Condition, Event, Lock
from time import monotonic, sleep
from typing import Any, TypeVar, cast
from uuid import uuid4
from weakref import WeakKeyDictionary

from opentelemetry.context import Context

from ..client import Hue
from ._checkpoint import CheckpointStore
from ._failure import error_cause, error_type
from ._files import (
    TARGET_FILE_ROLES,
    EvaluatorFilesNotRemovedError,
    download_case_files,
    download_case_inputs,
    remove_evaluator_files,
    verify_case_files,
)
from ._json import (
    MISSING,
    VALUE_BYTES,
    VALUE_DEPTH,
    VALUE_NODES,
    JsonLimitError,
    json_value,
    uuid,
)
from .client import EvaluationClient
from .scorers import invoke, persisted_score, score_locally, validate_bindings
from .types import LocalFile, LocalScorer, RunnerReport, ScoreContext, TargetContext, TraceEvidence

_T = TypeVar("_T")


class UncertainExecutionError(RuntimeError):
    case_id: str
    execution_id: str | None

    def __init__(self, case_id: str, execution_id: str | None = None) -> None:
        self.case_id, self.execution_id = case_id, execution_id
        super().__init__(
            "Execution has no saved outcome. Inspect it and explicitly authorize a new attempt; "
            "the target will not run again."
        )


class OutcomeSerializationError(RuntimeError):
    execution_id: str

    def __init__(self, execution_id: str) -> None:
        self.execution_id = execution_id
        super().__init__(
            "Target completed but its output could not be serialized. Resolve completion "
            "explicitly; the target will not run again."
        )


class TelemetryExportError(RuntimeError):
    execution_id: str

    def __init__(self, execution_id: str) -> None:
        self.execution_id = execution_id
        super().__init__(
            "Target outcome is saved but trace acknowledgement is unavailable. "
            "Restore/export the trace or explicitly complete with omitted evidence; "
            "never rerun the target."
        )


# How long a receipt is polled for the root span after a flush reported a failure: ingestion of
# an accepted batch is not instant, and a span that is not there by then was not delivered.
_RECEIPT_WAIT_SECONDS = 5.0
# How often the receipt is read again while the root is there but spans are still arriving.
_RECEIPT_POLL_SECONDS = 0.5


# One case per client reads its receipt at a time: the client runs one verification worker, and
# a case waiting behind another must not spend its own wait in the queue. Runs on different
# clients do not wait for one another.
_receipt_turns: WeakKeyDictionary[Hue, Lock] = WeakKeyDictionary()
_receipt_turns_lock = Lock()


def _receipt_turn(hue: Hue) -> Lock:
    with _receipt_turns_lock:
        turn = _receipt_turns.get(hue)
        if turn is None:
            turn = _receipt_turns[hue] = Lock()
        return turn


def _trace_landed(hue: Hue, trace: dict[str, Any] | None) -> bool:
    """Whether Hue holds the case's root span and every span the case ended, from the receipt.

    False when the span is not there by the wait's end, when the receipt cannot be read, and for
    a checkpoint saved without the count of spans the case ended: without it the receipt cannot
    tell a lost child span from a landed trace, and does not accept. Cases in flight take turns,
    each with the whole wait from the moment its turn starts.
    """
    if not trace or trace.get("spans") is None:
        return False
    with _receipt_turn(hue):
        return _trace_landed_now(hue, trace)


def _trace_landed_now(hue: Hue, trace: dict[str, Any]) -> bool:
    deadline = monotonic() + _RECEIPT_WAIT_SECONDS
    try:
        while True:
            # The receipt answers as soon as the root is there, so spans still arriving behind
            # it are polled for until the wait ends.
            result = hue.verify_trace(
                trace["traceId"],
                expected_span_ids=[trace["spanId"]],
                timeout_millis=max(250, int((deadline - monotonic()) * 1000)),
            )
            held = result.receipt.span_count if result.receipt is not None else 0
            if result.verified and held >= trace["spans"]:
                return True
            if not result.verified or monotonic() + _RECEIPT_POLL_SECONDS >= deadline:
                return False
            sleep(_RECEIPT_POLL_SECONDS)
    except Exception:
        return False


def _decide_export(
    hue: Hue,
    checkpoint: dict[str, Any],
    sequence_before: int,
    flushed: bool,
    trace_evidence: TraceEvidence,
    save: Callable[[], None],
) -> None:
    """Settle ``exportState`` after the case's flush, from the issues the flush left.

    The client is shared by every case in flight, so a failure the flush reports may be another
    case's. Each issue names the traces of the records it concerned: one that names this trace is
    this case's failure, final because its evidence is incomplete; one that names only others is
    not this case's; one that names no trace, one the bounded history has rolled past, and a
    flush that did not succeed without a new issue (it timed out, or it still reports an older
    case's failure) may be anyone's, and this case's trace receipt decides: its root span landed,
    or the case stays ``pending`` for the receipt to decide again on resume.
    """
    trace = checkpoint.get("trace") or {}
    retained = hue.export_issues()
    # A warning (a value exported cut because it could not be uploaded) is not a failure.
    issues = [
        issue for issue in retained if issue.sequence > sequence_before and issue.kind != "warning"
    ]
    named = [
        issue
        for issue in issues
        if issue.trace_ids is not None and trace.get("traceId") in issue.trace_ids
    ]
    unattributed = [issue for issue in issues if issue.trace_ids is None]
    changed = hue.export_failure_sequence() != sequence_before
    evicted = changed and (
        not issues or (bool(retained) and retained[0].sequence > sequence_before + 1)
    )
    if named:
        checkpoint["exportState"] = "failed"
        if trace_evidence.mode == "pending":
            # The outcome stands as the target gave it: the trace is declared and still to
            # arrive, with the count of spans the case ended, and Hue attaches it once it holds
            # every one of them.
            _pending_completion(checkpoint)
        save()
        if trace_evidence.mode == "required":
            raise TelemetryExportError(checkpoint["executionId"])
        return
    if unattributed or evicted or not flushed:
        if _trace_landed(hue, trace):
            checkpoint["exportState"] = "accepted"
            save()
        elif trace_evidence.mode == "pending":
            _pending_completion(checkpoint)
            save()
        elif trace_evidence.mode != "omit":
            raise TelemetryExportError(checkpoint["executionId"])
        return
    checkpoint["exportState"] = "accepted"
    save()


def _settings(persist: bool, concurrency: int, timeout: int) -> None:
    if type(persist) is not bool:
        raise TypeError("Choose persist_result_content explicitly: True or False.")
    if type(concurrency) is not int or not 1 <= concurrency <= 9_007_199_254_740_991:
        raise ValueError("concurrency must be a positive safe integer.")
    if type(timeout) is not int or not 100 <= timeout <= 60_000:
        raise ValueError("schema_timeout_millis must be 100–60000.")


def _pages(
    page: Callable[[str | None], dict[str, Any]], *, limit: int = 5000
) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    cursors: set[str] = set()
    after = None
    while True:
        response = page(after)
        items.extend(response["items"])
        if len(items) > limit:
            raise ValueError(f"Runner supports at most {limit} items.")
        if response["nextCursor"] is None:
            return items
        after = uuid(response["nextCursor"])
        if after in cursors:
            raise ValueError("API pagination repeated a cursor.")
        cursors.add(after)


def _pool(
    items: list[dict[str, Any]], concurrency: int, execute: Callable[[dict[str, Any]], None]
) -> None:
    iterator = iter(items)
    lock, stopped = Lock(), Event()
    failures: list[BaseException] = []

    def worker() -> None:
        while True:
            with lock:
                if stopped.is_set():
                    return
                item = next(iterator, None)
            if item is None:
                return
            try:
                execute(item)
            except BaseException as error:
                with lock:
                    failures.append(error)
                    stopped.set()
                return

    with ThreadPoolExecutor(max_workers=concurrency, thread_name_prefix="hue-eval") as executor:
        futures = [executor.submit(worker) for _ in range(min(concurrency, len(items)))]
        for future in futures:
            future.result()
    if len(failures) == 1:
        raise failures[0]
    if failures:
        raise RuntimeError(
            "Multiple case operations failed; resume uses saved outcomes."
        ) from failures[0]


def _pins(versions: list[dict[str, Any]]) -> list[dict[str, str]]:
    return sorted(
        ({"id": v["id"], "contentDigest": v["contentDigest"]} for v in versions),
        key=lambda value: value["id"],
    )


def _deferred(versions: list[dict[str, Any]]) -> list[str]:
    return [v["id"] for v in versions if v["definition"]["kind"] not in ("builtin", "local_code")]


def _scores(
    versions: list[dict[str, Any]],
    context: dict[str, Any],
    scorers: list[LocalScorer],
    persist: bool,
    timeout: int,
) -> list[dict[str, Any]]:
    results = []
    for version in versions:
        definition = version["definition"]
        if definition["kind"] not in ("builtin", "local_code"):
            continue
        score = persisted_score(
            score_locally(
                version, cast(ScoreContext, context), scorers=scorers, schema_timeout_millis=timeout
            ),
            persist,
        )
        results.append(
            {
                "key": str(uuid4()),
                "payload": {
                    **score,
                    "scorerVersionId": version["id"],
                    **(
                        {"sourceDigest": definition["sourceDigest"]}
                        if definition["kind"] == "local_code"
                        else {}
                    ),
                },
            }
        )
    return results


def _upload(
    client: EvaluationClient, run_id: str, scores: list[dict[str, Any]], save: Callable[[], None]
) -> None:
    for score in scores:
        if "receipt" in score:
            continue
        if not score["payload"].get("evaluationItemId"):
            raise ValueError("Scoring requires an acknowledged evaluation item.")
        result = client.submit_results(
            run_id, idempotency_key=score["key"], results=[score["payload"]]
        )
        score["receipt"] = result["ids"]
        save()


class OutputTooLargeError(ValueError):
    """A target's output beyond what Hue stores for one case.

    Recorded as that case's error (type ``OutputTooLarge``), never raised: the other cases keep
    running. The message is the TypeScript SDK's.
    """

    def __init__(self, limit: str) -> None:
        super().__init__(
            f"The output is larger than {VALUE_BYTES:,} bytes of JSON, the most Hue stores for "
            "one case; return a large result as a generated file"
            if limit == "bytes"
            else f"The output has more than {VALUE_NODES:,} JSON values or nests deeper than "
            f"{VALUE_DEPTH} levels, the most Hue stores for one case"
        )


def _pending_completion(checkpoint: dict[str, Any]) -> None:
    """Complete with the trace pending: declared and still to arrive, with how many spans the case
    ended, as the checkpoint recorded at its flush, so a root span alone is never taken for the
    trace. A checkpoint saved without the count sends none."""
    complete = checkpoint["complete"]
    complete["traceEvidence"] = "pending"
    complete.pop("omissionReason", None)
    spans = (checkpoint.get("trace") or {}).get("spans")
    if isinstance(spans, int) and spans > 0:
        complete["traceSpanCount"] = spans
    else:
        complete.pop("traceSpanCount", None)


def _accepted_completion(checkpoint: dict[str, Any]) -> None:
    """The reverse, once the receipt accepted the trace after all: required evidence, no count."""
    checkpoint["complete"]["traceEvidence"] = "required"
    checkpoint["complete"].pop("traceSpanCount", None)


def _typed_error(target_error: Exception, persist_result_content: bool) -> dict[str, object]:
    """Why the case stopped: an output past its bound, the agent, a world never created, or a
    service it called (``_failure.py``), with the service's own word for what failed as the
    error's ``cause`` when its answer names one (Hue's gateway diagnostic)."""
    if isinstance(target_error, OutputTooLargeError):
        kind: str = "OutputTooLarge"
        cause = None
    else:
        kind = error_type(target_error)
        cause = error_cause(target_error) if kind != "TargetError" else None
    return {
        "type": kind,
        **({"cause": cause} if cause else {}),
        **({"message": _error_message(target_error)} if persist_result_content else {}),
    }


def _error_message(error: Exception) -> str:
    # The caller opted into storing result content; the API still rejects NUL and lone surrogates.
    return "".join(
        char for char in str(error)[:4000] if char != "\0" and not 0xD800 <= ord(char) <= 0xDFFF
    )


def _code_scorer_here(versions: list[dict[str, Any]]) -> bool:
    """Whether a pinned local code scorer grades here: every one is bound in this process."""
    return any(version["definition"]["kind"] == "local_code" for version in versions)


def _needed_input_files(
    files: list[dict[str, Any]] | None, versions: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Pinned inputs this process downloads: the agent-visible roles for the target, and the
    scorer-only roles (organization templates, evaluator references) only when a local code
    scorer grades here."""
    if not files:
        return []
    if _code_scorer_here(versions):
        return list(files)
    return [file for file in files if file["role"] in TARGET_FILE_ROLES]


class _EvaluatorFileGate:
    """Keeps one run's targets apart from evaluator-only files on disk. Every target holds it
    shared; a case grading with those files holds it alone, from their download to their removal,
    and a waiting grader holds back targets not yet started. A failed removal shuts it for good."""

    def __init__(self) -> None:
        self._condition = Condition()
        self._targets = 0
        self._graders = 0
        self._failed: Path | None = None

    def enter_target(self) -> Callable[[], None]:
        """Count a target as running until the returned function is called."""
        with self._condition:
            self._condition.wait_for(lambda: self._failed is not None or not self._graders)
            if self._failed is not None:
                raise EvaluatorFilesNotRemovedError(self._failed)
            self._targets += 1
        left = Event()

        def leave() -> None:
            with self._condition:
                if left.is_set():
                    return
                left.set()
                self._targets -= 1
                self._condition.notify_all()

        return leave

    def grade(self, directory: Path, grade: Callable[[], _T]) -> _T:
        """Run ``grade`` while no target runs, then remove ``directory``, the files it saved."""
        with self._condition:
            self._graders += 1
        try:
            with self._condition:
                self._condition.wait_for(lambda: not self._targets)
            try:
                return grade()
            finally:
                try:
                    remove_evaluator_files(directory)
                except EvaluatorFilesNotRemovedError:
                    with self._condition:
                        self._failed = self._failed or directory
                    raise
        finally:
            with self._condition:
                self._graders -= 1
                self._condition.notify_all()


def run_experiment(
    *,
    client: EvaluationClient,
    hue: Hue,
    experiment_id: str,
    target: Callable[[Any, TargetContext], Any],
    checkpoint_directory: str | Path,
    persist_result_content: bool,
    trace_evidence: TraceEvidence,
    scorers: list[LocalScorer] | None = None,
    concurrency: int = 20,
    schema_timeout_millis: int = 2000,
    files_directory: str | Path | None = None,
) -> RunnerReport:
    """Run trusted sync/async targets locally; never automatically repeat uncertain work.

    This synchronous entry point runs callbacks in worker threads. In an async application,
    call it with asyncio.to_thread. Custom callbacks have no claimed cancellation timeout.

    A case's pinned input files are downloaded and checked against its manifest before its
    execution starts, under ``files_directory`` (default ``<checkpoint_directory>/files``, mode
    0700): the target receives the agent-visible ones as ``context.files`` and local scorers
    receive every one as ``files`` in their context. Evaluator-only files are not on disk while
    a target runs: they are checked before the execution starts without being kept, saved for
    the scorers after the target finished and removed when the case ends. A file that does not
    match its manifest raises ``CaseFileError`` without spending the case's execution.
    """
    _settings(persist_result_content, concurrency, schema_timeout_millis)
    if not isinstance(trace_evidence, TraceEvidence) or trace_evidence.mode not in (
        "required",
        "omit",
        "pending",
    ):
        raise TypeError("Choose a trace evidence policy explicitly.")
    if trace_evidence.mode == "omit" and (
        not isinstance(trace_evidence.reason, str)
        or not trace_evidence.reason.strip()
        or len(trace_evidence.reason) > 4000
    ):
        raise ValueError("Omitting trace evidence requires a bounded reason.")
    if trace_evidence.mode != "omit" and trace_evidence.reason is not None:
        raise ValueError("Only omitted evidence carries an omission reason.")
    if hue.base_url != client.base_url:
        raise ValueError("Telemetry and evaluations must use the same Hue origin.")
    project, telemetry_project = client.check_connection(), hue.validate_project()
    if project["id"] != telemetry_project.id:
        raise ValueError("Telemetry and evaluations must use the same Hue project.")
    experiment = client.get_experiment(experiment_id)
    configuration = json_value(experiment["config"])
    version = client.get_dataset_version(experiment["datasetVersionId"])
    if not version["frozenAt"] or not version["contentDigest"]:
        raise ValueError("Experiment dataset must be frozen.")
    versions = experiment["evaluation"]["scorerVersions"]
    local = scorers or []
    validate_bindings(versions, local)
    deferred = _deferred(versions)
    items = _pages(lambda after: client.list_experiment_items(experiment_id, after=after))
    if len(items) != experiment["caseCount"]:
        raise ValueError("Frozen experiment case count differs from its API items.")
    evidence = {
        "mode": trace_evidence.mode,
        **({"reason": trace_evidence.reason} if trace_evidence.mode == "omit" else {}),
    }
    store = CheckpointStore(
        checkpoint_directory,
        {
            "kind": "experiment",
            "projectId": project["id"],
            "baseUrl": client.base_url,
            "experimentId": experiment_id,
            "datasetVersionId": version["id"],
            "datasetDigest": version["contentDigest"],
            "configDigest": experiment["configDigest"],
            "pins": _pins(versions),
            "persistResultContent": persist_result_content,
            "captureContent": hue.capture_content,
            "traceEvidence": evidence,
        },
    )
    report = RunnerReport(experiment["evaluation"]["id"], [], [], deferred)
    report_lock = Lock()
    recovered_completion = Event()

    def recover_completion(execution: dict[str, Any]) -> bool:
        if not execution.get("subjectId") or execution["state"] not in (
            "succeeded",
            "error",
            "cancelled",
        ):
            return False
        with report_lock:
            report.subject_ids.append(execution["subjectId"])
        recovered_completion.set()
        return True

    files_root = Path(os.path.abspath(files_directory or Path(checkpoint_directory) / "files"))
    # The target's own copies stay for inspection; the scorers' copies of evaluator-only files go
    # as soon as the case is graded.
    gate = _EvaluatorFileGate()

    def prepare(
        file: str, finished: dict[str, Any], case: dict[str, Any], output: Any
    ) -> dict[str, Any]:
        """The scores and completion of a target that finished, saved as the ``prepared``
        checkpoint. The scorers' copies of evaluator-only files are fetched here, after the
        target, while no target of this run runs, and removed once graded."""
        needed = _needed_input_files(case.get("inputFiles"), versions)
        has_output = finished["hasOutput"]

        def score() -> list[dict[str, Any]]:
            score_files: list[LocalFile] = (
                download_case_inputs(client, needed, files_root / file)[0] if needed else []
            )
            return _scores(
                versions,
                {
                    "inputs": case["inputs"],
                    "has_expected": case["hasExpected"],
                    **({"expected": case["expected"]} if case["hasExpected"] else {}),
                    "metadata": case["metadata"],
                    "has_output": has_output,
                    **({"output": output} if has_output else {}),
                    "execution_state": finished["state"],
                    **({"files": score_files} if score_files else {}),
                },
                local,
                persist_result_content,
                schema_timeout_millis,
            )

        scores = (
            gate.grade(files_root / file / "evaluator-inputs", score)
            if any(entry["role"] not in TARGET_FILE_ROLES for entry in needed)
            else score()
        )
        complete = {
            "idempotencyKey": str(uuid4()),
            "state": finished["state"],
            **({"output": output} if persist_result_content and has_output else {}),
            **({"error": finished["error"]} if "error" in finished else {}),
            # A pending policy asks for the trace as required until the export's outcome is
            # known.
            "traceEvidence": (
                "required" if trace_evidence.mode == "pending" else trace_evidence.mode
            ),
            **({"omissionReason": trace_evidence.reason} if trace_evidence.mode == "omit" else {}),
        }
        prepared = {
            "stage": "prepared",
            "executionId": finished["executionId"],
            "complete": complete,
            "scores": scores,
            "exportState": "pending",
            "trace": dict(finished["trace"]),
        }
        store.write(file, prepared)
        return prepared

    def run_case(item: dict[str, Any]) -> None:
        file = f"case-{uuid(item['id'])}"
        case_directory = files_root / file
        checkpoint = store.read(file)
        if checkpoint is not None and checkpoint["stage"] == "finished":
            # The target finished and its outcome is saved: score it without a second
            # invocation. Without persisted result content its output is lost, so the execution
            # is reported as uncertain instead of guessed.
            if checkpoint["hasOutput"] and "output" not in checkpoint:
                raise UncertainExecutionError(item["id"], checkpoint["executionId"])
            case = client.get_experiment_case(experiment_id, item["id"])
            checkpoint = prepare(file, checkpoint, case, checkpoint.get("output", MISSING))
        if checkpoint is not None and checkpoint["stage"] != "prepared":
            if checkpoint["stage"] == "serialization_failed":
                raise OutcomeSerializationError(checkpoint["executionId"])
            execution = (
                client.start_execution(
                    experiment_id,
                    item["id"],
                    idempotency_key=checkpoint["startKey"],
                    trace_external_id=checkpoint["traceExternalId"],
                )
                if checkpoint["stage"] == "starting"
                else client.get_execution(checkpoint["executionId"])
            )
            if recover_completion(execution):
                return
            raise UncertainExecutionError(item["id"], execution["id"])
        if checkpoint is None:
            if item["execution"] is not None:
                if recover_completion(item["execution"]):
                    return
                raise UncertainExecutionError(item["id"], item["execution"]["id"])
            case = client.get_experiment_case(experiment_id, item["id"])
            if case["datasetVersionId"] != version["id"]:
                raise ValueError("Case is not from the pinned dataset version.")
            # Validate before creating a remote execution. SDK/input failures are
            # not target failures, and cannot consume a case's execution slot.
            target_inputs = copy.deepcopy(json_value(case["inputs"]))
            target_config = copy.deepcopy(configuration)
            target_case = copy.deepcopy(case)
            # Pinned files are verified before an execution exists for the same reason. Only the
            # agent-visible ones are saved now: evaluator-only files a local code scorer needs are
            # checked and dropped, and saved for scoring after the target finished, so they are
            # not on disk while it runs.
            needed = _needed_input_files(case.get("inputFiles"), versions)
            agent_files = [entry for entry in needed if entry["role"] in TARGET_FILE_ROLES]
            verify_case_files(
                client, [entry for entry in needed if entry["role"] not in TARGET_FILE_ROLES]
            )
            target_files: list[LocalFile] = (
                download_case_inputs(client, agent_files, case_directory)[1] if agent_files else []
            )
            sequence_before = hue.export_failure_sequence()
            finished: dict[str, Any] | None = None
            # Taken before the execution exists, so a shut gate spends no execution slot.
            leave_target = gate.enter_target()
            try:
                with hue.span(
                    "hue.experiment.case",
                    parent_context=Context(),
                    attributes={
                        "hue.experiment.id": experiment_id,
                        "hue.dataset.case.id": item["id"],
                    },
                ) as span:
                    span.set_input(case["inputs"])
                    start = {
                        "stage": "starting",
                        "startKey": str(uuid4()),
                        "traceExternalId": span.trace_id,
                    }
                    store.write(file, start)
                    execution = client.start_execution(
                        experiment_id,
                        item["id"],
                        idempotency_key=start["startKey"],
                        trace_external_id=span.trace_id,
                    )
                    store.write(file, {"stage": "running", "executionId": execution["id"]})
                    state, output, target_error = "succeeded", MISSING, None
                    try:
                        output = invoke(
                            target,
                            target_inputs,
                            TargetContext(target_config, target_case, span, tuple(target_files)),
                        )
                    except asyncio.CancelledError as error:
                        state = "cancelled"
                        span.record_error(error)
                    except Exception as error:
                        state, target_error = "error", error
                        span.record_error(error)
                    finally:
                        leave_target()
                    if output is not MISSING:
                        try:
                            json_value(output)
                        except (JsonLimitError, MemoryError) as error:
                            # An output over the size, count or depth bounds, or too large to read
                            # in memory, is the target's own failure: the case completes as an error
                            # and the run goes on. Output that is not JSON at all still stops the
                            # run for inspection.
                            state, output = "error", MISSING
                            limit = error.limit if isinstance(error, JsonLimitError) else "bytes"
                            target_error = OutputTooLargeError(limit)
                            span.record_error(target_error)
                        except (ValueError, TypeError, RecursionError):
                            store.write(
                                file,
                                {"stage": "serialization_failed", "executionId": execution["id"]},
                            )
                            raise OutcomeSerializationError(execution["id"]) from None
                        else:
                            span.set_output(output)
                    finished = {
                        "stage": "finished",
                        "executionId": execution["id"],
                        "trace": {"traceId": span.trace_id, "spanId": span.span_id},
                        "state": state,
                        "hasOutput": output is not MISSING,
                        **(
                            {"output": output}
                            if persist_result_content and output is not MISSING
                            else {}
                        ),
                        **(
                            {"error": _typed_error(target_error, persist_result_content)}
                            if target_error is not None
                            else {}
                        ),
                    }
                    # Saved before any further request: a failure while the scorers' files are
                    # fetched leaves an outcome a resume scores without running the target again.
                    store.write(file, finished)
                    checkpoint = prepare(file, finished, case, output)
            except BaseException:
                if finished is not None and (
                    checkpoint is None or checkpoint["stage"] != "prepared"
                ):
                    # A failure after the outcome was saved (fetching the scorers' files): the root
                    # has ended, so the count of spans the case ended is saved with the outcome, and
                    # a resume holds the trace's receipt to it before completing.
                    ended = hue.spans_ended(finished["trace"]["traceId"])
                    if ended is not None:
                        finished["trace"]["spans"] = ended
                        store.write(file, finished)
                raise
            finally:
                leave_target()
            # The root has ended: the count of spans this case ended is what its receipt is held
            # to, saved before the flush so a resume can hold the receipt to it too.
            ended = hue.spans_ended(span.trace_id)
            if ended is not None:
                checkpoint["trace"]["spans"] = ended
                store.write(file, checkpoint)
            flushed = hue.force_flush()
            _decide_export(
                hue,
                checkpoint,
                sequence_before,
                flushed,
                trace_evidence,
                lambda: store.write(file, checkpoint),
            )
        client.get_execution(checkpoint["executionId"])
        if (
            "completion" not in checkpoint
            and checkpoint["exportState"] != "accepted"
            and checkpoint["complete"]["traceEvidence"] != "omit"
        ):
            # A saved outcome still pending is decided by its receipt now, a pending completion
            # included: the trace may have landed since, and then Hue freezes it at completion.
            # One marked failed, or one the receipt does not hold, is refused as itself under the
            # required policy and completes pending under the pending policy; never run again.
            if checkpoint["exportState"] == "pending" and _trace_landed(
                hue, checkpoint.get("trace")
            ):
                checkpoint["exportState"] = "accepted"
                # A completion made pending by an earlier read is required again: the trace
                # landed, so Hue freezes it at completion as for any accepted case.
                if checkpoint["complete"].get("traceEvidence") == "pending":
                    _accepted_completion(checkpoint)
                store.write(file, checkpoint)
            elif trace_evidence.mode == "pending":
                # Under the pending policy a saved outcome the receipt does not accept completes
                # with the trace pending rather than being refused.
                if checkpoint["complete"].get("traceEvidence") != "pending":
                    _pending_completion(checkpoint)
                    store.write(file, checkpoint)
            else:
                raise TelemetryExportError(checkpoint["executionId"])

        def save() -> None:
            store.write(file, checkpoint)

        if "completion" not in checkpoint:
            checkpoint["completion"] = client.complete_execution(
                checkpoint["executionId"], checkpoint["complete"]
            )
            for score in checkpoint["scores"]:
                score["payload"]["evaluationItemId"] = checkpoint["completion"]["evaluationItemId"]
            save()
        _upload(client, report.run_id, checkpoint["scores"], save)
        with report_lock:
            report.subject_ids.append(checkpoint["completion"]["subjectId"])
            for score in checkpoint["scores"]:
                report.result_ids.extend(score["receipt"])

    try:
        # Evaluator-only copies a stopped run left behind go before any target starts.
        if files_root.is_dir():
            for case_directory in files_root.iterdir():
                if case_directory.is_dir() and not case_directory.is_symlink():
                    remove_evaluator_files(case_directory / "evaluator-inputs")
        _pool(items, concurrency, run_case)
        if recovered_completion.is_set():
            recovered = rescore(
                client=client,
                run_id=report.run_id,
                checkpoint_directory=Path(checkpoint_directory) / "recovered-scores",
                persist_result_content=persist_result_content,
                scorers=local,
                concurrency=concurrency,
                schema_timeout_millis=schema_timeout_millis,
            )
            report.result_ids[:] = list(dict.fromkeys([*report.result_ids, *recovered.result_ids]))
        finish = store.read("finish")
        if finish is None:
            finish = {"key": str(uuid4())}
            store.write("finish", finish)
        client.finish_experiment(experiment_id, finish["key"])
        return report
    finally:
        store.release()


def rescore(
    *,
    client: EvaluationClient,
    run_id: str,
    checkpoint_directory: str | Path,
    persist_result_content: bool,
    scorers: list[LocalScorer] | None = None,
    concurrency: int = 20,
    schema_timeout_millis: int = 2000,
    files_directory: str | Path | None = None,
) -> RunnerReport:
    """Score existing immutable subjects. This entry point has no target callback.

    When a local code scorer grades here, each subject's frozen input and output files are
    downloaded, verified, under ``files_directory`` (default ``<checkpoint_directory>/files``)
    and passed to scorers as ``files``.
    """
    _settings(persist_result_content, concurrency, schema_timeout_millis)
    project, run = client.check_connection(), client.get_evaluation_run(run_id)
    versions, local = run["scorerVersions"], scorers or []
    validate_bindings(versions, local)
    deferred = _deferred(versions)
    items = _pages(lambda after: client.list_evaluation_items(run_id, after=after))
    if len(items) != run["itemCount"]:
        raise ValueError("Evaluation run item count differs from its API items.")
    receipts = {
        (result["itemId"], result["scorerVersionId"]): result["id"]
        for result in _pages(
            lambda after: client.list_results(run_id, after=after), limit=5000 * 100
        )
    }

    store = CheckpointStore(
        checkpoint_directory,
        {
            "kind": "rescore",
            "projectId": project["id"],
            "baseUrl": client.base_url,
            "runId": run_id,
            "pins": _pins(versions),
            "persistResultContent": persist_result_content,
        },
    )
    report, report_lock = RunnerReport(run_id, [], [], deferred), Lock()
    files_root = Path(os.path.abspath(files_directory or Path(checkpoint_directory) / "files"))
    code_scorer_here = _code_scorer_here(versions)

    def execute(item: dict[str, Any]) -> None:
        file = f"item-{uuid(item['id'])}"
        saved = store.read(file)
        pending = [v for v in versions if (item["id"], v["id"]) not in receipts]
        if saved is None and not any(v["id"] not in deferred for v in pending):
            saved = {"scores": []}
        if saved is None:
            subject = client.get_subject(item["subjectId"])
            subject_directory = files_root / f"subject-{uuid(item['subjectId'])}"
            try:
                files = (
                    download_case_files(client, subject["files"], subject_directory)
                    if code_scorer_here and subject.get("files")
                    else []
                )
                scores = _scores(
                    pending,
                    {
                        "inputs": subject["inputs"],
                        "has_output": subject["hasOutput"],
                        "has_expected": subject["hasExpected"],
                        **({"output": subject["output"]} if subject["hasOutput"] else {}),
                        **({"expected": subject["expected"]} if subject["hasExpected"] else {}),
                        "metadata": subject["metadata"],
                        "execution_state": subject["executionState"],
                        **({"files": files} if files else {}),
                    },
                    local,
                    persist_result_content,
                    schema_timeout_millis,
                )
            finally:
                # The copies can hold evaluator-only files, which a later run's target must not
                # find.
                remove_evaluator_files(subject_directory)
            for score in scores:
                score["payload"]["evaluationItemId"] = item["id"]
            saved = {"scores": scores}
            store.write(file, saved)
        for score in saved["scores"]:
            receipt = receipts.get((item["id"], score["payload"]["scorerVersionId"]))
            if receipt:
                score["receipt"] = [receipt]
        _upload(client, run_id, saved["scores"], lambda: store.write(file, saved))
        with report_lock:
            report.subject_ids.append(item["subjectId"])
            report.result_ids.extend(
                receipts[(item["id"], v["id"])]
                for v in versions
                if v["id"] not in deferred and (item["id"], v["id"]) in receipts
            )
            for score in saved["scores"]:
                report.result_ids.extend(score["receipt"])

    try:
        _pool(items, concurrency, execute)
        report.result_ids[:] = list(dict.fromkeys(report.result_ids))
        return report
    finally:
        store.release()
