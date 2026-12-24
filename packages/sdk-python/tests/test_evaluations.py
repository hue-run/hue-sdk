from __future__ import annotations

import asyncio
import base64
import functools
import gzip
import hashlib
import inspect
import json
import os
import random
import re
import subprocess
import sys
import time
import tracemalloc
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Barrier, Event, Lock, Thread, current_thread
from time import sleep
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)

import hue_sdk.evals._json as json_module
import hue_sdk.evals.runner as runner_module
from hue_sdk import Hue
from hue_sdk.environment import WorldCreationError
from hue_sdk.evals import (
    MISSING,
    CaseFileError,
    EvaluationClient,
    HueApiError,
    OutcomeSerializationError,
    TelemetryExportError,
    TraceEvidence,
    UncertainExecutionError,
    builtins,
    define_local_scorer,
    is_transient_api_error,
    rehydrate_media,
    rescore,
    run_experiment,
    score_locally,
)
from hue_sdk.evals._checkpoint import CheckpointStore
from hue_sdk.evals._json import (
    CASE_VALUE_BYTES,
    CASE_VALUE_NODES,
    JsonLimitError,
    _utf16_order,
    encode,
    json_value,
)


@pytest.fixture
def evaluation_receiver():
    state = SimpleNamespace(
        project_id=str(uuid4()),
        experiment_id=str(uuid4()),
        version_id=str(uuid4()),
        dataset_id=str(uuid4()),
        case_id=str(uuid4()),
        run_id=str(uuid4()),
        scorer_id=str(uuid4()),
        evaluator_id=str(uuid4()),
        evaluator_version_id=str(uuid4()),
        result_id=str(uuid4()),
        execution=None,
        completion=None,
        finish_key=None,
        subject=None,
        scores={},
        requests=[],
        starts=0,
        fail_start=0,
        fail_complete=0,
        fail_result=0,
        fail_otlp=False,
        # The case whose root span's batch Hue refuses whole, with a 500; its spans never land.
        reject_case=None,
        # Spans Hue holds, by trace: what the receipt route answers from.
        held={},
        raw=b"",
        encoding=None,
        query="",
        include_expected=True,
        output=None,
        inputs="sensitive-input",
        config={"answer": None},
        deferred=[],
        historical=None,
        # Further cases after ``case_id``, each with its own execution: id -> state.
        extra_cases={},
        # The case's pinned input files (manifest entries) and the artifacts' bytes by id.
        input_files=[],
        artifacts={},
        # An experiment that repeats its cases: its repetitions, each (repetition) slot's latest
        # execution and completion, the repetitions its case reads named, a server that predates
        # repetitions (no ``executions`` on items), and one repetition whose completion fails.
        repetitions=1,
        slots={},
        case_reads=[],
        omit_executions=False,
        fail_complete_repetition=None,
        lock=Lock(),
    )
    finished_at = "2026-09-15T00:00:00Z"
    state.versions = [
        {
            "id": state.scorer_id,
            "scorerId": state.evaluator_id,
            "contentDigest": "b" * 64,
            "definition": builtins.exact_match(),
        }
    ]

    def extra_case(path, body):
        for case_id, case in state.extra_cases.items():
            if path.endswith(f"/items/{case_id}"):
                return 200, {
                    "id": case_id,
                    "externalKey": f"case-{case_id}",
                    "datasetVersionId": state.version_id,
                    "inputs": case.get("inputs", state.inputs),
                    "metadata": {},
                    "hasExpected": state.include_expected,
                    **({"expected": None} if state.include_expected else {}),
                    **({"inputFiles": case["input_files"]} if case.get("input_files") else {}),
                }
            if path.endswith(f"/items/{case_id}/start"):
                case.setdefault(
                    "execution",
                    {"id": str(uuid4()), "state": "started", "attempt": 1, **body},
                )
                return 200, case["execution"]
            execution = case.get("execution")
            if execution and f"/experiment-executions/{execution['id']}" in path:
                if not path.endswith("/complete"):
                    return 200, execution
                case.setdefault("complete_body", body)
                execution["state"] = case["complete_body"]["state"]
                case.setdefault(
                    "completion",
                    {
                        "executionId": execution["id"],
                        "subjectId": str(uuid4()),
                        "evaluationItemId": str(uuid4()),
                        "traceSnapshotId": str(uuid4()),
                    },
                )
                return 200, case["completion"]
        return None

    def repeated(method, path, body):
        """The main case's executions, one per repetition, when the experiment repeats it."""
        if state.repetitions == 1:
            return None
        if method == "GET" and path.endswith(f"/items/{state.case_id}"):
            state.case_reads.append(parse_qs(state.query).get("repetition", ["1"])[0])
            return None
        if path.endswith(f"/items/{state.case_id}/start"):
            repetition = body.get("repetition", 1)
            slot = state.slots.get(repetition)
            if slot is None:
                state.starts += 1
                slot = state.slots[repetition] = {
                    "execution": {
                        "id": str(uuid4()),
                        "state": "started",
                        "attempt": 1,
                        "repetition": repetition,
                        "traceExternalId": body.get("traceExternalId"),
                    },
                    "start_body": body,
                }
            elif slot["start_body"] != body:
                return 409, {}
            return 200, slot["execution"]
        for slot in state.slots.values():
            execution = slot["execution"]
            if f"/experiment-executions/{execution['id']}" not in path:
                continue
            if not path.endswith("/complete"):
                return 200, execution
            if state.fail_complete_repetition == execution["repetition"]:
                state.fail_complete_repetition = None
                return 503, {}
            slot.setdefault("complete_body", body)
            if slot["complete_body"] != body:
                return 409, {}
            completion = slot.setdefault(
                "completion",
                {
                    "executionId": execution["id"],
                    "subjectId": str(uuid4()),
                    "evaluationItemId": str(uuid4()),
                    "traceSnapshotId": str(uuid4()),
                },
            )
            execution["state"] = body["state"]
            execution["subjectId"] = completion["subjectId"]
            return 200, completion
        return None

    def dispatch(method, path, body):
        handled = extra_case(path, body) or repeated(method, path, body)
        if handled is not None:
            return handled
        registry_version = {
            "id": state.version_id,
            "datasetId": state.dataset_id,
            "version": 1,
            "revision": 1,
            "frozenAt": None,
            "contentDigest": None,
        }
        registry_set = {
            "id": state.dataset_id,
            "name": "Synthetic set",
            "slug": "synthetic-set",
            "versions": [registry_version],
        }
        registry_case = {
            "id": state.case_id,
            "datasetVersionId": state.version_id,
            "externalKey": "one",
            "inputs": {"datasetId": "customer-input"},
            "metadata": {"scorerId": "customer-metadata"},
        }
        evaluator_version = {
            "id": state.evaluator_version_id,
            "scorerId": state.evaluator_id,
            "contentDigest": "b" * 64,
            "definition": {"kind": "builtin", "scorerId": "customer-definition"},
        }
        evaluator = {
            "id": state.evaluator_id,
            "name": "Synthetic evaluator",
            "slug": "synthetic-evaluator",
            "versions": [evaluator_version],
        }
        if "/otlp/" in path:
            if state.fail_otlp:
                return 400, {}
            if path.endswith("/traces"):
                data = gzip.decompress(state.raw) if state.encoding == "gzip" else state.raw
                request = ExportTraceServiceRequest()
                request.ParseFromString(data)
                spans = [
                    span
                    for resource in request.resource_spans
                    for scope in resource.scope_spans
                    for span in scope.spans
                ]

                def case_of(span):
                    for attribute in span.attributes:
                        if attribute.key == "hue.dataset.case.id":
                            return attribute.value.string_value
                    return None

                if state.reject_case is not None and any(
                    case_of(span) == state.reject_case for span in spans
                ):
                    return 500, {}
                for span in spans:
                    if span.end_time_unix_nano:
                        state.held.setdefault(span.trace_id.hex(), set()).add(span.span_id.hex())
            return 200, b""
        download = re.fullmatch(r"/api/v1/artifacts/([0-9a-f-]+)/download", path)
        if download is not None:
            data = state.artifacts.get(download.group(1))
            return (404, {}) if data is None else (200, data)
        receipt = re.fullmatch(r"/api/v1/traces/([0-9a-f]{32})/receipt", path)
        if receipt is not None and method == "GET":
            held = state.held.get(receipt.group(1))
            if held is None:
                return 404, {"code": "TRACE_NOT_FOUND"}
            expected = parse_qs(state.query).get("expectedSpanId", [])
            return 200, {
                "traceId": receipt.group(1),
                "spanCount": len(held),
                "revision": 1,
                "fields": {key: False for key in ("input", "output", "model", "usage", "session")},
                "matchedSpanIds": [value for value in expected if value in held],
                "missingSpanIds": [value for value in expected if value not in held],
                "traceUrl": f"{state.url}/traces/{receipt.group(1)}",
            }
        if path.endswith("/datasets"):
            return 200, {
                "items": [registry_set],
                "nextCursor": None,
            } if method == "GET" else registry_set
        if path.endswith(f"/datasets/{state.dataset_id}"):
            return 200, registry_set
        if path.endswith(f"/datasets/{state.dataset_id}/versions"):
            return 200, registry_version
        if path.endswith(f"/dataset-versions/{state.version_id}/cases"):
            return (
                (200, {"items": [registry_case], "nextCursor": None})
                if method == "GET"
                else (200, {"item": registry_case, "version": registry_version})
            )
        if path.endswith(f"/dataset-versions/{state.version_id}/freeze"):
            return 200, {**registry_version, "frozenAt": "2026-09-15T00:00:00Z"}
        if path.endswith("/scorers"):
            return 200, {"items": [evaluator], "nextCursor": None} if method == "GET" else evaluator
        if path.endswith(f"/scorers/{state.evaluator_id}"):
            return 200, evaluator
        if path.endswith(f"/scorers/{state.evaluator_id}/versions"):
            return 200, evaluator_version
        if path.endswith(f"/scorer-versions/{state.evaluator_version_id}"):
            return 200, evaluator_version
        if path.endswith("/projects/current"):
            return 200, {
                "id": state.project_id,
                "organizationId": str(uuid4()),
                "name": "Synthetic",
                "slug": "synthetic",
            }
        if path.endswith("/experiments") and method == "POST":
            return 200, {"id": state.experiment_id, "evaluationRunId": state.run_id}
        if path.endswith(f"/experiments/{state.experiment_id}"):
            return 200, {
                "id": state.experiment_id,
                "datasetVersionId": state.version_id,
                "caseCount": 1 + len(state.extra_cases),
                "finishedAt": finished_at if state.finish_key is not None else None,
                **({"repetitions": state.repetitions} if state.repetitions > 1 else {}),
                "config": state.config,
                "configDigest": "c" * 64,
                "evaluation": {"id": state.run_id, "scorerVersions": state.versions},
            }
        if path.endswith(f"/dataset-versions/{state.version_id}"):
            return 200, {
                "id": state.version_id,
                "datasetId": state.dataset_id,
                "frozenAt": "2026-09-15T00:00:00Z",
                "contentDigest": "a" * 64,
            }
        if path.endswith(f"/experiments/{state.experiment_id}/items"):
            return 200, {
                "items": [
                    {
                        "id": state.case_id,
                        "execution": (
                            state.slots[1]["execution"]
                            if state.repetitions > 1 and 1 in state.slots
                            else None
                            if state.repetitions > 1
                            else state.execution
                        ),
                        **(
                            {
                                "executions": [
                                    state.slots[k]["execution"] for k in sorted(state.slots)
                                ]
                            }
                            if state.repetitions > 1 and not state.omit_executions
                            else {}
                        ),
                    },
                    *(
                        {"id": case_id, "execution": case.get("execution")}
                        for case_id, case in state.extra_cases.items()
                    ),
                ],
                "nextCursor": None,
            }
        if path.endswith(f"/items/{state.case_id}"):
            return 200, {
                "id": state.case_id,
                "externalKey": "case",
                "datasetVersionId": state.version_id,
                "inputs": state.inputs,
                "metadata": {},
                "hasExpected": state.include_expected,
                **({"expected": None} if state.include_expected else {}),
                **({"inputFiles": state.input_files} if state.input_files else {}),
            }
        if path.endswith("/start"):
            if state.execution is None:
                state.starts += 1
                state.execution = {
                    "id": str(uuid4()),
                    "state": "started",
                    "attempt": 1,
                    "traceExternalId": body.get("traceExternalId"),
                }
                state.start_body = body
            elif state.start_body != body:
                return 409, {}
            if state.fail_start:
                state.fail_start -= 1
                return 503, {}
            return 200, state.execution
        if path.endswith("/complete"):
            if state.completion is None:
                state.complete_body = body
                state.completion = {
                    "executionId": state.execution["id"],
                    "subjectId": str(uuid4()),
                    "evaluationItemId": str(uuid4()),
                    "traceSnapshotId": str(uuid4()),
                }
                state.execution["state"] = body["state"]
                state.execution["subjectId"] = state.completion["subjectId"]
                state.subject = {
                    "id": state.completion["subjectId"],
                    "experimentId": state.experiment_id,
                    "datasetVersionId": state.version_id,
                    "inputs": "sensitive-input",
                    "hasOutput": "output" in body,
                    **({"output": body["output"]} if "output" in body else {}),
                    "hasExpected": state.include_expected,
                    "metadata": {},
                    "executionState": body["state"],
                    **({"expected": None} if state.include_expected else {}),
                }
            elif body != state.complete_body:
                return 409, {}
            if state.fail_complete:
                state.fail_complete -= 1
                return 503, {}
            return 200, state.completion
        if "/experiment-executions/" in path:
            return 200, state.execution
        if path.endswith("/results") and method == "GET":
            return 200, {
                "items": [
                    {
                        "id": result_id,
                        "itemId": result["evaluationItemId"],
                        "scorerVersionId": result.get(
                            "scorerVersionId", result.get("evaluatorVersionId")
                        ),
                    }
                    for saved in state.scores.values()
                    if saved["path"] == path
                    for result_id, result in zip(
                        saved["ids"], saved["body"]["results"], strict=True
                    )
                ],
                "nextCursor": None,
            }
        if path.endswith("/results"):
            key = body["idempotencyKey"]
            if key not in state.scores:
                state.scores[key] = {"body": body, "ids": [str(uuid4())], "path": path}
            elif state.scores[key]["body"] != body:
                return 409, {}
            if state.fail_result:
                state.fail_result -= 1
                return 503, {}
            return 200, {"ids": state.scores[key]["ids"]}
        if path.endswith("/finish"):
            key = body["idempotencyKey"]
            if state.finish_key is not None and state.finish_key != key:
                return 409, {"error": "Experiment is already finished"}
            state.finish_key = key
            return 200, {"id": state.experiment_id, "finishedAt": finished_at}
        if path.endswith("/evaluation-runs") and method == "POST":
            state.historical = {"id": str(uuid4()), "itemId": str(uuid4())}
            return 200, {"id": state.historical["id"]}
        if path.endswith("/evaluation-runs") and method == "GET":
            return 200, {
                "items": [
                    {
                        "id": state.historical["id"] if state.historical else state.run_id,
                        "experimentId": state.experiment_id,
                    }
                ],
                "nextCursor": None,
            }
        if path.endswith(f"/evaluation-results/{state.result_id}"):
            return 200, {
                "id": state.result_id,
                "itemId": state.case_id,
                "runId": state.historical["id"] if state.historical else state.run_id,
                "scorerVersionId": state.scorer_id,
                "state": "scored",
                "metrics": [],
                "evidence": {"runId": "customer-evidence"},
            }
        if "/evaluation-subjects/" in path:
            return 200, state.subject
        if f"/evaluation-runs/{state.run_id}" in path:
            if path.endswith("/items"):
                return 200, {
                    "items": [
                        {
                            "id": state.completion["evaluationItemId"],
                            "subjectId": state.subject["id"],
                        }
                    ],
                    "nextCursor": None,
                }
            return 200, {"id": state.run_id, "itemCount": 1, "scorerVersions": state.versions}
        if state.historical and f"/evaluation-runs/{state.historical['id']}" in path:
            if path.endswith("/items"):
                return 200, {
                    "items": [{"id": state.historical["itemId"], "subjectId": state.subject["id"]}],
                    "nextCursor": None,
                }
            return 200, {
                "id": state.historical["id"],
                "itemCount": 1,
                "scorerVersions": state.versions,
            }
        return 404, {}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.respond("GET")

        def do_POST(self):
            self.respond("POST")

        def respond(self, method):
            path = urlsplit(self.path).path
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            body = json.loads(raw) if raw and "/otlp/" not in path else None
            with state.lock:
                state.requests.append((method, path, raw))
                state.raw = raw
                state.world_reference = self.headers.get("X-Hue-World-Reference")
                state.encoding = self.headers.get("Content-Encoding")
                state.query = urlsplit(self.path).query
                status, value = dispatch(method, path, body)
                payload = value if isinstance(value, bytes) else json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header(
                "Content-Type",
                "application/x-protobuf" if isinstance(value, bytes) else "application/json",
            )
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    state.url = f"http://127.0.0.1:{server.server_port}"
    thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    try:
        yield state
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)


def options(receiver, tmp_path, target, *, persist=True, evidence=None):
    return dict(
        client=EvaluationClient(receiver.url, "synthetic-key"),
        hue=Hue(receiver.url, "synthetic-key", capture_content=False),
        experiment_id=receiver.experiment_id,
        target=target,
        checkpoint_directory=tmp_path / "checkpoints",
        persist_result_content=persist,
        trace_evidence=evidence or TraceEvidence("required"),
    )


def test_transient_failures_are_sent_again_for_reads_updates_and_keyed_mutations_only():
    seen: list[tuple[str, str]] = []
    replies: list[tuple[int, dict[str, str]]] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.answer()

        def do_POST(self):
            self.answer()

        def do_PATCH(self):
            self.answer()

        def answer(self):
            length = int(self.headers.get("Content-Length") or 0)
            self.rfile.read(length)
            seen.append((self.command, urlsplit(self.path).path))
            status, headers = replies.pop(0) if replies else (200, {})
            payload = json.dumps({"id": "synthetic"} if status == 200 else {"error": "x"})
            if headers.pop("X-Malformed", None):
                payload = "{not json"
            self.send_response(status)
            for name, value in headers.items():
                self.send_header(name, value)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(payload.encode())

        def log_message(self, *_args):
            pass

    def exchange(planned, call):
        replies[:] = planned
        seen.clear()
        try:
            return call(), None, len(seen)
        except HueApiError as error:
            return None, error, len(seen)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    try:
        client = EvaluationClient(f"http://127.0.0.1:{server.server_port}", "synthetic-key")
        # A read meets a gateway's 502 and a 504 without Retry-After, and is sent again.
        value, error, sends = exchange([(502, {}), (504, {})], client.check_connection)
        assert value == {"id": "synthetic"} and error is None and sends == 3

        # A mutation the server deduplicates by its key is sent again too.
        def launch():
            return client.create_experiment(
                dataset_version_id=str(uuid4()),
                scorer_version_ids=[str(uuid4())],
                name="Keyed",
                idempotency_key="k-" + "a" * 20,
                config={},
            )

        value, error, sends = exchange([(502, {})], launch)
        assert value == {"id": "synthetic"} and error is None and sends == 2

        # So is an update, which sets the same values however often it lands.
        item_id = str(uuid4())
        for update in (
            lambda: client.update_dataset(item_id, tags=["Billing"]),
            lambda: client.update_scorer(item_id, name="Exact"),
            lambda: client.update_experiment(item_id, tags=[]),
        ):
            value, error, sends = exchange([(503, {}), (502, {})], update)
            assert value == {"id": "synthetic"} and error is None and sends == 3

        # A mutation without a key is sent once; its caller resolves the outcome first.
        def create():
            return client.create_dataset(name="Greetings", slug="greetings")

        value, error, sends = exchange([(502, {})], create)
        assert value is None and sends == 1
        assert error is not None and error.status == 502 and is_transient_api_error(error)

        # A refusal Hue decided on is not transient and is sent once, with its diagnostic.
        value, error, sends = exchange(
            [(409, {"X-Hue-Diagnostic": "run_finished"})], client.check_connection
        )
        assert value is None and sends == 1
        assert error is not None and error.status == 409 and error.diagnostic == "run_finished"
        assert not is_transient_api_error(error)
        assert "run_finished" in str(error)

        # The attempts are bounded: four 500s exhaust the default budget.
        value, error, sends = exchange([(500, {})] * 4, client.check_connection)
        assert value is None and sends == 4
        assert error is not None and error.status == 500 and is_transient_api_error(error)

        # A long Retry-After is the caller's error at once, and names the wait.
        value, error, sends = exchange([(503, {"Retry-After": "30"})], client.check_connection)
        assert value is None and sends == 1
        assert error is not None and error.retry_after_seconds == 30

        # A body the client refuses is Hue's answer, not a passing failure: sent once.
        value, error, sends = exchange([(200, {"X-Malformed": "1"})], client.check_connection)
        assert value is None and sends == 1
        assert error is not None and error.reason == "malformed_response"
        assert not is_transient_api_error(error)

        once = EvaluationClient(
            f"http://127.0.0.1:{server.server_port}", "synthetic-key", max_attempts=1
        )
        value, error, sends = exchange([(502, {})], once.check_connection)
        assert value is None and sends == 1 and error is not None and error.status == 502
    finally:
        server.shutdown()
        server.server_close()

    # A connection nobody answers is transient too.
    with pytest.raises(HueApiError) as refused:
        EvaluationClient(
            f"http://127.0.0.1:{server.server_port}", "synthetic-key", max_attempts=2
        ).check_connection()
    assert refused.value.status is None and is_transient_api_error(refused.value)
    with pytest.raises(ValueError):
        EvaluationClient("http://127.0.0.1:1", "synthetic-key", max_attempts=0)


def test_requests_refused_with_a_short_retry_after_are_sent_again_and_others_are_not():
    seen: list[tuple[str, str, bytes]] = []
    replies: list[tuple[int, str | None]] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.answer()

        def do_POST(self):
            self.answer()

        def answer(self):
            length = int(self.headers.get("Content-Length") or 0)
            seen.append((self.command, urlsplit(self.path).path, self.rfile.read(length)))
            status, retry_after = replies.pop(0) if replies else (200, None)
            payload = json.dumps({"id": "synthetic"} if status == 200 else {"error": "x"})
            self.send_response(status)
            if retry_after is not None:
                self.send_header("Retry-After", retry_after)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(payload.encode())

        def log_message(self, *_args):
            pass

    def exchange(planned, call):
        replies[:] = planned
        seen.clear()
        try:
            return call(), None, list(seen), len(replies)
        except HueApiError as error:
            return None, error, list(seen), len(replies)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    try:
        client = EvaluationClient(f"http://127.0.0.1:{server.server_port}", "synthetic-key")
        value, error, calls, _ = exchange([(503, "0"), (429, "0")], client.check_connection)
        assert value == {"id": "synthetic"} and error is None
        assert calls == [("GET", "/api/v1/projects/current", b"")] * 3

        # A mutation Hue refused before acting on it is sent again with the same body.
        def create():
            return client.create_dataset(name="Greetings", slug="greetings")

        value, error, calls, _ = exchange([(503, "0")], create)
        assert value == {"id": "synthetic"} and error is None
        assert len(calls) == 2 and calls[0] == calls[1]
        assert calls[0][:2] == ("POST", "/api/v1/datasets")
        body = {"name": "Greetings", "slug": "greetings", "description": ""}
        assert json.loads(calls[0][2]) == body

        # Four more attempts at most, then the refusal is the caller's error.
        value, error, calls, unused = exchange([(503, "0")] * 6, client.check_connection)
        assert isinstance(error, HueApiError) and error.status == 503
        assert len(calls) == 5 and unused == 1

        for status, retry_after in (
            (503, "60"),
            (503, None),
            (503, "1.5"),
            (503, "\u00b2"),
            (429, "Wed, 21 Oct 2026 07:28:00 GMT"),
            (500, "0"),
            (502, "0"),
        ):
            value, error, calls, _ = exchange([(status, retry_after)], create)
            assert isinstance(error, HueApiError) and error.status == status
            assert len(calls) == 1

        started = time.monotonic()
        value, error, calls, _ = exchange([(429, "1")], client.check_connection)
        assert value == {"id": "synthetic"} and len(calls) == 2
        assert time.monotonic() - started >= 1
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)


def test_a_write_whose_connection_drops_or_times_out_is_sent_once_and_fails():
    # Hue may have acted on a request that got no answer, so neither failure may send it again.
    seen: list[tuple[str, str, bytes]] = []
    answer = {"mode": "drop"}
    release = Event()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            seen.append((self.command, urlsplit(self.path).path, self.rfile.read(length)))
            if answer["mode"] == "hang":
                release.wait(5)
            # Returning without a status line closes the HTTP/1.0 connection unanswered.
            self.close_connection = True

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    try:
        client = EvaluationClient(
            f"http://127.0.0.1:{server.server_port}", "synthetic-key", timeout_seconds=0.2
        )
        body = {"name": "Greetings", "slug": "greetings", "description": ""}
        for mode in ("drop", "hang"):
            answer["mode"] = mode
            seen.clear()
            with pytest.raises(HueApiError) as caught:
                client.create_dataset(name="Greetings", slug="greetings")
            assert caught.value.status is None
            assert len(seen) == 1 and seen[0][:2] == ("POST", "/api/v1/datasets")
            assert json.loads(seen[0][2]) == body
    finally:
        release.set()
        server.shutdown()
        server.server_close()
        thread.join(5)


def test_product_registry_methods_use_v1_paths_and_preserve_customer_fields(evaluation_receiver):
    receiver = evaluation_receiver
    client = EvaluationClient(receiver.url, "synthetic-key")
    created = client.create_eval_set(name="Synthetic set", slug="synthetic-set")
    assert created["versions"][0]["evalSetId"] == receiver.dataset_id
    assert (
        client.get_eval_set(receiver.dataset_id)["versions"][0]["evalSetId"] == receiver.dataset_id
    )
    assert client.list_eval_sets()["items"][0]["id"] == receiver.dataset_id
    assert client.create_eval_set_version(receiver.dataset_id)["evalSetId"] == receiver.dataset_id
    assert client.get_eval_set_version(receiver.version_id)["evalSetId"] == receiver.dataset_id
    listed = client.list_eval_set_cases(receiver.version_id)["items"][0]
    assert listed["evalSetVersionId"] == receiver.version_id
    assert listed["inputs"] == {"datasetId": "customer-input"}
    added = client.add_eval_set_case(
        receiver.version_id,
        expected_revision=1,
        external_key="one",
        inputs={"datasetId": "customer-input"},
    )
    assert added["item"]["evalSetVersionId"] == receiver.version_id
    assert added["version"]["evalSetId"] == receiver.dataset_id
    assert client.freeze_eval_set_version(receiver.version_id, 1)["frozenAt"]
    assert (
        client.create_evaluator(name="Synthetic evaluator", slug="synthetic-evaluator")["id"]
        == receiver.evaluator_id
    )
    assert (
        client.get_evaluator(receiver.evaluator_id)["versions"][0]["evaluatorId"]
        == receiver.evaluator_id
    )
    assert client.list_evaluators()["items"][0]["id"] == receiver.evaluator_id
    published = client.publish_evaluator_version(receiver.evaluator_id, builtins.exact_match())
    assert published["evaluatorId"] == receiver.evaluator_id
    assert published["definition"]["scorerId"] == "customer-definition"
    assert (
        client.get_evaluator_version(receiver.evaluator_version_id)["evaluatorId"]
        == receiver.evaluator_id
    )
    assert all(
        "/eval-sets" not in path and "/evaluators" not in path for _, path, _ in receiver.requests
    )


def test_product_run_and_scoring_methods_keep_distinct_ids(evaluation_receiver):
    receiver = evaluation_receiver
    client = EvaluationClient(receiver.url, "synthetic-key")
    created = client.create_run(
        idempotency_key=str(uuid4()),
        name="Run",
        eval_set_version_id=receiver.version_id,
        evaluator_version_ids=[receiver.scorer_id],
        config={"experimentId": "customer-config"},
    )
    assert created["scoringId"] == receiver.run_id
    body = json.loads(receiver.requests[-1][2])
    assert body["evalSetVersionId"] == receiver.version_id
    assert body["evaluatorVersionIds"] == [receiver.scorer_id]
    assert body["config"] == {"experimentId": "customer-config"}
    run = client.get_run(receiver.experiment_id)
    assert receiver.world_reference == "1"
    assert run["evalSetVersionId"] == receiver.version_id
    assert run["scoring"]["evaluatorVersions"][0]["evaluatorId"] == receiver.evaluator_id
    assert run["config"] == {"answer": None}
    assert client.list_run_items(receiver.experiment_id)["items"][0]["id"] == receiver.case_id
    case = client.get_run_case(receiver.experiment_id, receiver.case_id)
    assert case["evalSetVersionId"] == receiver.version_id
    assert case["inputs"] == "sensitive-input"
    execution = client.start_run_execution(
        receiver.experiment_id, receiver.case_id, idempotency_key=str(uuid4())
    )
    assert client.get_run_execution(execution["id"])["id"] == execution["id"]
    completion = client.complete_run_execution(
        execution["id"], {"idempotencyKey": str(uuid4()), "state": "succeeded"}
    )
    assert completion["subjectId"] == receiver.subject["id"]
    assert client.finish_run(receiver.experiment_id, str(uuid4()))["id"] == receiver.experiment_id
    scoring = client.create_scoring(
        idempotency_key=str(uuid4()),
        name="Scoring",
        subject_ids=[receiver.subject["id"]],
        evaluator_version_ids=[receiver.scorer_id],
    )
    assert json.loads(receiver.requests[-1][2])["evaluatorVersionIds"] == [receiver.scorer_id]
    assert (
        client.get_scoring(scoring["id"])["evaluatorVersions"][0]["evaluatorId"]
        == receiver.evaluator_id
    )
    assert client.list_scorings()["items"][0]["runId"] == receiver.experiment_id
    assert (
        client.list_scoring_items(scoring["id"])["items"][0]["subjectId"] == receiver.subject["id"]
    )
    subject = client.get_scoring_subject(receiver.subject["id"])
    assert subject["runId"] == receiver.experiment_id
    assert subject["evalSetVersionId"] == receiver.version_id
    result = {
        "evaluationItemId": receiver.case_id,
        "evaluatorVersionId": receiver.scorer_id,
        "state": "scored",
        "metrics": [],
        "evidence": {"runId": "customer-evidence"},
    }
    assert client.submit_scoring_results(
        scoring["id"], idempotency_key=str(uuid4()), results=[result]
    )["ids"]
    assert json.loads(receiver.requests[-1][2])["results"] == [result]
    assert (
        client.list_scoring_results(scoring["id"])["items"][0]["evaluatorVersionId"]
        == receiver.scorer_id
    )
    stored = client.get_scoring_result(receiver.result_id)
    assert stored["scoringId"] == scoring["id"]
    assert stored["evidence"] == {"runId": "customer-evidence"}
    assert all(
        "/api/v1/runs" not in path and "/api/v1/scorings" not in path
        for _, path, _ in receiver.requests
    )


def test_real_http_retries_saved_completion_and_scores_without_replaying_target(
    evaluation_receiver, tmp_path
):
    receiver, calls = evaluation_receiver, []
    receiver.fail_complete = receiver.fail_result = 1
    arguments = options(receiver, tmp_path, lambda _inputs, _context: calls.append(1))
    # Single-attempt, so each lost acknowledgement reaches the runner and exercises its resume
    # path; the client's own retries are covered by their own test.
    arguments["client"] = EvaluationClient(receiver.url, "synthetic-key", max_attempts=1)
    try:
        for _ in range(2):
            with pytest.raises(HueApiError) as failure:
                run_experiment(**arguments)
            assert failure.value.status == 503
        report = run_experiment(**arguments)
        assert calls == [1] and receiver.starts == 1
        assert len(report.subject_ids) == len(report.result_ids) == 1
        assert receiver.complete_body["output"] is None
        assert list(receiver.scores.values())[0]["body"]["results"][0]["metrics"] == [
            {"name": "match", "value": True, "passed": True}
        ]
        assert run_experiment(**arguments) == report
        assert calls == [1]
    finally:
        arguments["hue"].shutdown()


def test_content_opt_out_covers_http_and_checkpoints_and_historical_unavailable(
    evaluation_receiver, tmp_path
):
    receiver, called, scored = evaluation_receiver, [], []

    def custom_score(_context):
        scored.append(1)
        return {
            "state": "scored",
            "metrics": [{"name": "quality", "value": False, "passed": False}],
            "explanation": "sensitive-explanation",
            "evidence": "sensitive-evidence",
        }

    local = define_local_scorer(
        source=inspect.getsource(custom_score),
        entrypoint="score",
        metrics=[{"name": "quality", "type": "boolean"}],
        score=custom_score,
    )
    receiver.versions = [
        {"id": str(uuid4()), "contentDigest": "d" * 64, "definition": local.definition}
    ]

    def target(_inputs, _context):
        called.append(1)
        return "sensitive-output"

    arguments = options(receiver, tmp_path, target, persist=False)
    arguments["scorers"] = [local]
    try:
        report = run_experiment(**arguments)
        assert "output" not in receiver.complete_body
        score = list(receiver.scores.values())[0]["body"]["results"][0]
        assert score["metrics"][0]["value"] is False and score["state"] == "scored"
        assert "evidence" not in score and score["sourceDigest"] == local.definition["sourceDigest"]
        persisted = b"".join(
            path.read_bytes() for path in arguments["checkpoint_directory"].glob("*.json")
        )
        sent = b"".join(body for _, _, body in receiver.requests)
        for content in (
            b"sensitive-output",
            b"sensitive-evidence",
            b"sensitive-explanation",
            b"sensitive-input",
        ):
            assert content not in persisted + sent
        historical = arguments["client"].create_evaluation_run(
            idempotency_key=str(uuid4()),
            name="Rescore",
            subject_ids=report.subject_ids,
            scorer_version_ids=[receiver.versions[0]["id"]],
        )
    finally:
        arguments["hue"].shutdown()
    rescored = rescore(
        client=arguments["client"],
        run_id=historical["id"],
        checkpoint_directory=tmp_path / "rescore",
        persist_result_content=False,
        scorers=[local],
    )
    assert len(rescored.result_ids) == 1 and called == [1] and scored == [1]
    result = list(receiver.scores.values())[-1]["body"]["results"][0]
    assert (
        result["state"] == "skipped" and result["explanation"] == "Output evidence is unavailable"
    )


@pytest.mark.parametrize("missing_scores", [True, False])
def test_remote_completion_recovers_finished_experiment_in_a_fresh_directory(
    evaluation_receiver, tmp_path, missing_scores
):
    receiver, calls = evaluation_receiver, []
    arguments = options(receiver, tmp_path, lambda *_: calls.append(1))
    try:
        first = run_experiment(**arguments)
        if missing_scores:
            receiver.scores.clear()
        arguments["checkpoint_directory"] = tmp_path / "fresh-checkout"
        recovered = run_experiment(**arguments)
        assert receiver.starts == 1 and calls == [1]
        assert recovered.subject_ids == first.subject_ids
        assert recovered.executions == first.executions
        assert len(recovered.result_ids) == 1 and len(receiver.scores) == 1
        if not missing_scores:
            assert recovered == first
        assert sum(path.endswith("/finish") for _, path, _ in receiver.requests) == 1
    finally:
        arguments["hue"].shutdown()


def test_start_ambiguity_and_serialization_failure_never_reinvoke(evaluation_receiver, tmp_path):
    receiver, calls = evaluation_receiver, []
    receiver.fail_start = 1
    arguments = options(receiver, tmp_path, lambda *_: calls.append(1))
    # Single-attempt, so the lost start acknowledgement reaches the runner.
    arguments["client"] = EvaluationClient(receiver.url, "synthetic-key", max_attempts=1)
    try:
        with pytest.raises(HueApiError):
            run_experiment(**arguments)
        with pytest.raises(UncertainExecutionError) as uncertain:
            run_experiment(**arguments)
        assert uncertain.value.execution_id == receiver.execution["id"] and calls == []
    finally:
        arguments["hue"].shutdown()


@pytest.mark.parametrize("persist", [True, False])
@pytest.mark.parametrize(
    ("output", "message"),
    [
        (
            # One byte past 1 MiB of JSON: the string and its two quotes.
            "x" * 1_048_575,
            "The output is larger than 1,048,576 bytes of JSON, the most Hue stores for one case; "
            "return a large result as a generated file",
        ),
        (
            functools.reduce(lambda inner, _: [inner], range(40), "leaf"),
            "The output has more than 100,000 JSON values or nests deeper than 32 levels, the most "
            "Hue stores for one case",
        ),
    ],
    ids=["bytes", "structure"],
)
def test_output_over_the_case_bounds_fails_that_case_and_the_run_goes_on(
    evaluation_receiver, tmp_path, persist, output, message
):
    later = str(uuid4())
    evaluation_receiver.extra_cases[later] = {}
    calls = []
    # Exactly 1 MiB of JSON.
    fits = "x" * 1_048_574

    def target(_inputs, context):
        calls.append(context.item["id"])
        return output if context.item["id"] == evaluation_receiver.case_id else fits

    arguments = options(evaluation_receiver, tmp_path, target, persist=persist)
    arguments["concurrency"] = 1
    try:
        report = run_experiment(**arguments)
        body = evaluation_receiver.complete_body
        assert body["state"] == "error" and "output" not in body
        assert body["error"] == (
            {"type": "OutputTooLarge", "message": message}
            if persist
            else {"type": "OutputTooLarge"}
        )
        # The later case still ran and succeeded, and the run finished.
        assert calls == [evaluation_receiver.case_id, later]
        completed = evaluation_receiver.extra_cases[later]["complete_body"]
        assert completed["state"] == "succeeded"
        assert completed.get("output") == (fits if persist else None)
        assert any(path.endswith("/finish") for _, path, *_ in evaluation_receiver.requests)
        # The saved outcomes resume without invoking the target again.
        assert run_experiment(**arguments) == report and len(calls) == 2
    finally:
        arguments["hue"].shutdown()


@pytest.mark.parametrize("output_kind", ["object", "cycle"])
def test_non_json_target_output_is_not_target_error_or_replayed(
    evaluation_receiver, tmp_path, output_kind
):
    calls = []

    def target(*_args):
        calls.append(1)
        if output_kind == "object":
            return object()
        cycle = []
        cycle.append(cycle)
        return cycle

    arguments = options(evaluation_receiver, tmp_path, target)
    try:
        for _ in range(2):
            with pytest.raises(OutcomeSerializationError):
                run_experiment(**arguments)
        assert calls == [1] and evaluation_receiver.completion is None
        assert evaluation_receiver.execution["state"] == "started"
    finally:
        arguments["hue"].shutdown()


def test_shared_acyclic_output_completes_and_resumes_without_replaying_target(
    evaluation_receiver, tmp_path
):
    calls = []
    shared = {"message": "same value", "items": [None, False]}
    output = {"first": shared, "second": shared, "list": [shared, shared]}

    def target(*_args):
        calls.append(1)
        return output

    arguments = options(evaluation_receiver, tmp_path, target)
    try:
        report = run_experiment(**arguments)
        assert evaluation_receiver.complete_body["output"] == json.loads(json.dumps(output))
        assert evaluation_receiver.complete_body["state"] == "succeeded"
        assert run_experiment(**arguments) == report
        assert calls == [1] and evaluation_receiver.starts == 1
    finally:
        arguments["hue"].shutdown()


def test_json_counts_each_expansion_of_shared_references_and_rejects_real_cycles():
    shared = [None] * 100
    assert json_value([shared, shared]) == [shared, shared]
    with pytest.raises(ValueError, match="depth or node limits"):
        json_value([shared] * 200)
    left, right = {}, {}
    left["next"] = right
    right["next"] = left
    with pytest.raises(ValueError, match="cycles"):
        json_value(left)


def test_object_keys_are_not_counted_as_values_as_in_the_typescript_sdk():
    # Counting keys too refused an object of 10,001 members that TypeScript accepts.
    json_value({f"k{index}": index for index in range(10_001)})
    # The object and its members are 20,000 values; one member more is over the limit.
    json_value({f"k{index}": index for index in range(19_999)}, max_bytes=1_000_000)
    with pytest.raises(JsonLimitError) as refused:
        json_value({f"k{index}": index for index in range(20_000)}, max_bytes=1_000_000)
    assert refused.value.limit == "structure"
    # A case value, an output or a score's evidence may hold 100,000 values.
    case_bounds = {"max_bytes": CASE_VALUE_BYTES, "max_nodes": CASE_VALUE_NODES}
    json_value({f"{index}": 0 for index in range(99_999)}, **case_bounds)
    with pytest.raises(JsonLimitError) as refused:
        json_value({f"{index}": 0 for index in range(100_000)}, **case_bounds)
    assert refused.value.limit == "structure"


def test_a_container_with_more_elements_than_values_left_is_refused_before_it_is_read():
    elements = [0] * 5_000_000
    started = time.perf_counter()
    with pytest.raises(JsonLimitError) as refused:
        json_value(elements)
    assert refused.value.limit == "structure"
    # Queueing five million children first took about a second and hundreds of megabytes.
    assert time.perf_counter() - started < 0.5


def test_both_sdks_refuse_an_output_for_the_same_reason():
    # The TypeScript suite checks the same outputs. Values are read in order, members by key, and
    # the first that is not JSON or past the value or depth bound decides.
    big = "x" * 300_000
    nan = float("nan")
    deep: object = 0
    for _ in range(40):
        deep = [deep]
    cycle: dict[str, object] = {}
    cycle["self"] = cycle
    keyed = {"a": nan, **{f"k{index:07d}": 0 for index in range(19_000)}}
    cases = [
        ([nan, big], "not JSON"),
        ([big, *[0] * 25_000], "structure"),
        ({"key\x00": 1}, "not JSON"),
        ({"\ud800": 1}, "not JSON"),
        # JavaScript sorts 😀 (a surrogate pair) before \uffff; by code point it sorts after.
        ({"\uffff": nan, "😀": deep}, "structure"),
        # The byte bound is checked last: past it, the output is read again, each object's keys in
        # JavaScript's order, and a value that is not JSON or past another bound decides.
        ([big, 0], "bytes"),
        # The second read counts values afresh.
        ([*[0] * 15_000, "x" * 200_000], "bytes"),
        ([big, nan], "not JSON"),
        ({"b": nan, "a": big}, "not JSON"),
        ({"b": [0] * 25_000, "a": big}, "structure"),
        ({"a": nan, "😀": 1, "\uffff" + big: 1}, "not JSON"),
        ({"a": nan, "x" * 199_994: 1}, "not JSON"),
        ({"a": deep, "x" * 199_994: 1}, "structure"),
        ({"a": cycle, "x" * 199_994: 1}, "not JSON"),
        ({"a": datetime(2026, 9, 26), "x" * 199_994: 1}, "not JSON"),
        (keyed, "not JSON"),
        # Keys that need more bytes than are left (each key's code points, two quotes and a colon)
        # pass the byte bound before the members are read by key.
        ({"b": nan, "a": deep, "x" * 199_989: 1}, "structure"),
        ({"b": nan, "a": deep, "x" * 199_990: 1}, "not JSON"),
        ({"b": nan, "a": deep, "😀" * 199_989: 1}, "structure"),
        ({"b": nan, "a": deep, "😀" * 199_990: 1}, "not JSON"),
        # JavaScript lists an object's array indices (up to 2 ** 32 - 2) first, in numeric order.
        ({"b": nan, "1": deep, "x" * 199_994: 1}, "structure"),
        ({"10": deep, "9": nan, "x" * 199_994: 1}, "not JSON"),
        ({"b": nan, "4294967294": deep, "x" * 199_994: 1}, "structure"),
        ({"b": nan, "4294967295": deep, "x" * 199_994: 1}, "not JSON"),
        ({"b": nan, "01": deep, "x" * 199_994: 1}, "not JSON"),
    ]
    outcomes = []
    for value, _ in cases:
        try:
            json_value(value)
            outcomes.append("accepted")
        except JsonLimitError as error:
            outcomes.append(error.limit)
        except ValueError:
            outcomes.append("not JSON")
    assert outcomes == [reason for _, reason in cases]


def test_a_string_referenced_many_times_past_the_byte_bound_is_checked_once():
    # Checking each reference again took 103 seconds for the first output.
    long = "é" * 1_000_000
    for value in ([long] * 19_999, [{long: 0} for _ in range(9_999)]):
        started = time.perf_counter()
        with pytest.raises(JsonLimitError) as refused:
            json_value(value)
        assert refused.value.limit == "bytes"
        assert time.perf_counter() - started < 1


def test_the_byte_bound_is_the_exact_length_of_the_json_text():
    # A quote or backslash escapes to two bytes, a control character to six; é, € and 😀 take two,
    # three and four bytes.
    sample = {'k"\\': ['"\\\n\u0001é€😀', 1.5, 1e-07, True, False, None, [], {}]}
    exact = len(encode(sample))
    json_value(sample, exact)
    with pytest.raises(JsonLimitError) as refused:
        json_value(sample, exact - 1)
    assert refused.value.limit == "bytes"


def test_an_output_too_large_to_serialize_is_refused_by_its_count_before_it_is_serialized():
    # Checking and serializing each of eleven references to a 50 MB string took tens of seconds
    # and a gigabyte.
    big = "x" * 50_000_000
    started = time.perf_counter()
    with pytest.raises(JsonLimitError) as refused:
        json_value([big] * 11)
    assert refused.value.limit == "bytes"
    assert time.perf_counter() - started < 0.5


def test_a_huge_key_is_refused_without_copying_it_to_sort_the_keys():
    # Encoding each key to sort it by UTF-16 code unit copied a 50 MB key twice over.
    for members in ({"x" * 50_000_000: 1, "b": 2}, {"\uffff" + "x" * 50_000_000: 1, "😀": 2}):
        tracemalloc.start()
        try:
            with pytest.raises(JsonLimitError) as refused:
                json_value(members)
            peak = tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()
        assert refused.value.limit == "bytes"
        assert peak < 10_000_000


def test_keys_that_need_more_bytes_than_are_left_are_refused_before_they_are_sorted(monkeypatch):
    # Long keys that share a prefix and hold both a character above U+FFFF and one from U+E000,
    # so they sort by comparator: 2,000 of them took 29 seconds.
    keys = ["a" * 65_000 + f"{index:05d}" + ("😀" if index % 2 else "！") for index in range(300)]
    random.Random(7).shuffle(keys)
    members = dict.fromkeys(keys, 0)
    sorted_lengths = []

    def order(keys):
        sorted_lengths.append(len(keys))
        return _utf16_order(keys)

    monkeypatch.setattr(json_module, "_utf16_order", order)
    started = time.perf_counter()
    with pytest.raises(JsonLimitError) as refused:
        json_value(members)
    assert refused.value.limit == "bytes"
    assert sorted_lengths == []
    # Checking each key's text, as the byte bound is checked last, is all that is left.
    assert time.perf_counter() - started < 1


def test_keys_sort_by_utf16_code_unit_as_javascript_sorts_them():
    shared = "p" * 5_000
    keys = ["\uffff", "😀", "a", "\ue000b", "𝄞", "z", "\ud7ff", shared + "\uffff", shared + "😀"]
    # Keys that differ, or end, on either side of the 64 KiB chunks the comparator skips.
    keys += ["p" * length + end for length in (65_535, 65_536, 65_537) for end in ("", "😀", "！")]
    assert _utf16_order(keys) == sorted(
        keys, key=lambda key: key.encode("utf-16-be", "surrogatepass")
    )


def test_long_keys_sharing_a_prefix_sort_by_utf16_code_unit_quickly():
    # Comparing the chunk that differs character by character took 4.4 seconds here.
    keys = ["p" * 60_000 + f"{index:05d}" + ("😀" if index % 2 else "！") for index in range(300)]
    random.Random(3).shuffle(keys)
    started = time.perf_counter()
    ordered = _utf16_order(keys)
    assert time.perf_counter() - started < 1
    assert ordered == sorted(keys, key=lambda key: key.encode("utf-16-be"))


def test_an_output_the_process_cannot_hold_fails_its_case_as_too_large(
    evaluation_receiver, tmp_path, monkeypatch
):
    output = "an output the process cannot hold"
    checked = runner_module.json_value

    def exhausted(value, *args, **kwargs):
        if value == output:
            raise MemoryError
        return checked(value, *args, **kwargs)

    monkeypatch.setattr(runner_module, "json_value", exhausted)
    arguments = options(evaluation_receiver, tmp_path, lambda *_args: output, persist=False)
    try:
        run_experiment(**arguments)
        body = evaluation_receiver.complete_body
        assert body["state"] == "error" and body["error"] == {"type": "OutputTooLarge"}
        assert any(path.endswith("/finish") for _, path, *_ in evaluation_receiver.requests)
    finally:
        arguments["hue"].shutdown()


def test_an_export_failure_is_attributed_to_its_own_case_and_the_case_beside_it_completes(
    evaluation_receiver, tmp_path
):
    """Hue refuses the batch carrying the first case's root span while the second case is still
    running. The refusal names the first trace alone: that case is marked ``failed`` and refused,
    and the second case, whose flush still reports the client's earlier failure, is accepted
    through its own trace receipt and completes. Before, one failure anywhere failed every case.
    """
    receiver = evaluation_receiver
    later = str(uuid4())
    receiver.extra_cases[later] = {}
    receiver.reject_case = receiver.case_id
    traces: dict[str, str] = {}

    def target(_inputs, context):
        traces[context.item["id"]] = context.span.trace_id
        if context.item["id"] == later:
            # Ends after the first case's flush, so its root travels in a batch of its own.
            sleep(1.5)
        return "reply"

    arguments = options(receiver, tmp_path, target)
    arguments["concurrency"] = 2
    hue = arguments["hue"]
    try:
        with pytest.raises(TelemetryExportError) as refused:
            run_experiment(**arguments)
        assert refused.value.execution_id == receiver.execution["id"]
        # The first case's saved outcome is marked failed and never completed.
        first = json.loads((tmp_path / "checkpoints" / f"case-{receiver.case_id}.json").read_text())
        assert first["value"]["exportState"] == "failed"
        assert receiver.completion is None
        assert any(
            issue.kind == "failed"
            and issue.signal == "traces"
            and issue.trace_ids == (traces[receiver.case_id],)
            for issue in hue.export_issues()
        )
        # The second case completed: its receipt holds its root, the one span it ended.
        second = json.loads((tmp_path / "checkpoints" / f"case-{later}.json").read_text())
        assert second["value"]["exportState"] == "accepted"
        assert second["value"]["trace"]["spans"] == 1
        assert receiver.extra_cases[later]["completion"]["executionId"]
        assert receiver.held[traces[later]] == {second["value"]["trace"]["spanId"]}
        assert not hue.force_flush()  # The client's cumulative flush still says so.
        # Resume refuses the failed case as itself and runs no target again.
        with pytest.raises(TelemetryExportError):
            run_experiment(**arguments)
        assert len(traces) == 2 and receiver.completion is None
    finally:
        hue.shutdown()


def test_fresh_exporter_cannot_acknowledge_a_prior_failed_trace(evaluation_receiver, tmp_path):
    receiver, calls = evaluation_receiver, []
    receiver.fail_otlp = True
    arguments = options(receiver, tmp_path, lambda *_: calls.append(1))
    with pytest.raises(TelemetryExportError):
        run_experiment(**arguments)
    arguments["hue"].shutdown()
    receiver.fail_otlp = False
    arguments["hue"] = Hue(receiver.url, "synthetic-key", capture_content=False)
    try:
        with pytest.raises(TelemetryExportError):
            run_experiment(**arguments)
        assert calls == [1] and receiver.completion is None
    finally:
        arguments["hue"].shutdown()


def test_explicit_omission_and_deferred_scorers_preserve_remote_result_slots(
    evaluation_receiver, tmp_path
):
    receiver = evaluation_receiver
    receiver.fail_otlp = True
    receiver.versions.extend(
        [
            {"id": str(uuid4()), "contentDigest": "e" * 64, "definition": {"kind": kind}}
            for kind in ("manual", "llm_judge")
        ]
    )
    arguments = options(
        receiver,
        tmp_path,
        lambda *_: None,
        evidence=TraceEvidence("omit", "Trace receiver is unavailable"),
    )
    try:
        report = run_experiment(**arguments)
        assert len(report.deferred_scorer_version_ids) == 2
        assert len(receiver.scores) == 1
        assert receiver.complete_body["traceEvidence"] == "omit"
        assert receiver.complete_body["omissionReason"] == "Trace receiver is unavailable"
    finally:
        arguments["hue"].shutdown()


def test_exclusive_checkpoint_owner_prevents_concurrent_target_invocation(
    evaluation_receiver, tmp_path
):
    entered, release, calls = Event(), Event(), []

    def target(*_args):
        calls.append(1)
        entered.set()
        assert release.wait(5)
        return None

    arguments = options(evaluation_receiver, tmp_path, target)
    try:
        with ThreadPoolExecutor(1) as executor:
            future = executor.submit(run_experiment, **arguments)
            assert entered.wait(5)
            try:
                with pytest.raises(RuntimeError, match="locked"):
                    run_experiment(**arguments)
            finally:
                release.set()
            future.result(5)
        assert calls == [1]
        with pytest.raises(RuntimeError, match="identity differs"):
            run_experiment(**{**arguments, "persist_result_content": False})
    finally:
        arguments["hue"].shutdown()


def test_builtin_types_schema_process_and_local_error_boundaries():
    context = {
        "inputs": None,
        "has_output": True,
        "output": False,
        "has_expected": True,
        "expected": 0,
        "metadata": {},
        "execution_state": "succeeded",
    }
    version = {"definition": builtins.exact_match()}
    assert score_locally(version, context)["metrics"][0]["value"] is False
    assert (
        score_locally(
            version, {**context, "output": {"a": 1, "b": None}, "expected": {"b": None, "a": 1.0}}
        )["metrics"][0]["value"]
        is True
    )
    for schema, output, expected in [
        ({"const": {"$async": True}}, {"$async": True}, True),
        ({"minimum": 0}, 1, True),
        ({"annotation": "allowed", "type": "string"}, 1, False),
        ({"$defs": {"value": {"type": "null"}}, "$ref": "#/$defs/value"}, None, True),
        ({"type": "object", "properties": {"child": {"$ref": "#"}}}, {"child": {}}, True),
        ({"type": "object", "properties": {"child": {"$ref": "#"}}}, {"child": 1}, False),
    ]:
        result = score_locally(
            {"definition": builtins.json_schema(schema)}, {**context, "output": output}
        )
        assert result["metrics"][0]["value"] is expected
    remote = score_locally(
        {"definition": builtins.json_schema({"$ref": "https://unreachable.test/schema"})}, context
    )
    assert remote == {"state": "error", "error": {"type": "InvalidSchema"}}
    timeout = score_locally(
        {"definition": builtins.json_schema({"type": "string", "pattern": "(a+)+$"})},
        {**context, "output": "a" * 100 + "!"},
        schema_timeout_millis=500,
    )
    assert timeout == {"state": "error", "error": {"type": "SchemaTimeout"}}
    local = define_local_scorer(
        source="score source",
        entrypoint="score",
        metrics=[{"name": "score", "type": "number"}],
        score=lambda _: {
            "state": "scored",
            "metrics": [{"name": "score", "value": True}],
            "explanation": "Invalid boolean-as-number",
        },
    )
    assert (
        score_locally({"definition": local.definition}, context, scorers=[local])["state"]
        == "error"
    )


def test_a_local_scorer_sees_case_values_of_1_mib_each_and_returns_evidence_of_up_to_1_mib():
    # `{"k":""}` is 8 bytes around the string: exactly 1 MiB, and one byte past it.
    local = define_local_scorer(
        source="evidence source",
        entrypoint="score",
        metrics=[{"name": "quality", "type": "number", "min": 0, "max": 1}],
        score=lambda seen: {
            "state": "scored",
            "metrics": [{"name": "quality", "value": 1}],
            "evidence": {"k": "x" * (seen["metadata"]["size"] - 8)},
        },
    )
    full = "x" * 1_048_574

    def scored(size: int) -> dict[str, object]:
        context = {
            "inputs": full,
            "has_output": True,
            "output": full,
            "has_expected": True,
            "expected": full,
            "metadata": {"size": size},
            "execution_state": "succeeded",
        }
        return score_locally({"definition": local.definition}, context, scorers=[local])

    assert scored(1_048_576)["state"] == "scored"
    assert scored(1_048_577) == {"state": "error", "error": {"type": "LocalScorerError"}}


@pytest.mark.parametrize("cancelled", [False, True])
def test_async_target_errors_and_cancellation_stay_distinct_and_redacted(
    evaluation_receiver, tmp_path, cancelled
):
    async def target(*_args):
        await asyncio.sleep(0)
        if cancelled:
            raise asyncio.CancelledError("sensitive-cancellation")
        raise RuntimeError("sensitive-target-error")

    arguments = options(evaluation_receiver, tmp_path, target, persist=False)
    try:
        run_experiment(**arguments)
        body = evaluation_receiver.complete_body
        assert body["state"] == ("cancelled" if cancelled else "error")
        assert "output" not in body
        if not cancelled:
            assert body["error"] == {"type": "TargetError"}
        persisted = b"".join(
            path.read_bytes() for path in arguments["checkpoint_directory"].glob("*.json")
        )
        assert b"sensitive-target-error" not in persisted
        assert b"sensitive-cancellation" not in persisted
        score = list(evaluation_receiver.scores.values())[0]["body"]["results"][0]
        assert score["state"] == "skipped"
    finally:
        arguments["hue"].shutdown()


def test_concurrency_accepts_positive_safe_integers():
    for concurrency in (20, 100, 101, 1000):
        runner_module._settings(False, concurrency, 2000)
    for concurrency in (0, -1, 1.5, True, 9_007_199_254_740_992):
        with pytest.raises(ValueError, match="positive safe integer"):
            runner_module._settings(False, concurrency, 2000)


@pytest.mark.parametrize("field", ["inputs", "config"])
def test_invalid_runner_inputs_never_become_target_errors(evaluation_receiver, tmp_path, field):
    setattr(evaluation_receiver, field, {"unrepresentable_python_integer": 2**54})
    calls = []
    arguments = options(evaluation_receiver, tmp_path, lambda *_: calls.append(True))
    try:
        for _ in range(2):
            with pytest.raises(ValueError, match="Expected JSON"):
                run_experiment(**arguments)
        assert not calls
        assert evaluation_receiver.starts == 0 and evaluation_receiver.completion is None
        assert not list(arguments["checkpoint_directory"].glob("case-*.json"))
    finally:
        arguments["hue"].shutdown()


def test_worker_waiting_to_dequeue_cannot_start_after_sibling_failure(monkeypatch):
    waiting, failure_recorded = Event(), Event()
    calls = []
    roles = {}

    class ScheduledLock:
        """Pause a real worker at lock acquisition to reproduce the stop/dequeue race."""

        def __init__(self):
            self.lock = Lock()

        def __enter__(self):
            name = current_thread().name
            if roles.get(name) == 1:
                waiting.set()
                assert failure_recorded.wait(5)
            self.lock.acquire()

        def __exit__(self, *_args):
            name = current_thread().name
            if roles.get(name) == 0:
                failure_recorded.set()
            self.lock.release()

    monkeypatch.setattr(runner_module, "Lock", ScheduledLock)

    def execute(item):
        roles[current_thread().name] = item["id"]
        calls.append(item["id"])
        if item["id"] == 0:
            assert waiting.wait(5)
            raise RuntimeError("first case failed")

    with pytest.raises(RuntimeError, match="first case failed"):
        runner_module._pool([{"id": i} for i in range(4)], 2, execute)
    assert sorted(calls) == [0, 1]


def test_concurrent_flush_drains_later_spans_after_an_earlier_trace_drain(receiver):
    receiver.delay_seconds = 0.1
    with Hue(receiver.url, "synthetic-key", capture_content=True) as hue:
        with hue.span("first") as first:
            first.log_inference(output=None)
        with ThreadPoolExecutor(2) as executor:
            early = executor.submit(hue.force_flush)
            deadline = time.monotonic() + 5
            while True:
                with receiver.lock:
                    reached_logs = any(path.endswith("/logs") for path, _, _ in receiver.requests)
                if reached_logs:
                    break
                assert time.monotonic() < deadline
                time.sleep(0.005)
            # The first caller already drained traces and is waiting on its log request.
            with hue.span("later") as later:
                later.log_inference(output=None)
            following = executor.submit(hue.force_flush)
            assert following.result(5) is True and early.result(5) is True
            assert {span.name for span in receiver.spans()} == {"first", "later"}
        receiver.delay_seconds = 0
        receiver.reply(400)
        with hue.span("failed"):
            pass
        assert not hue.force_flush()
        with hue.span("after-failure"):
            pass
        assert not hue.force_flush()  # An earlier caller cannot consume exporter failure evidence.


def test_client_http_boundaries_and_hosted_controls(receiver):
    client = EvaluationClient(receiver.url, "synthetic-private-key")
    receiver.reply(302, b"synthetic-private-key", Location="http://127.0.0.1:1/stolen")
    with pytest.raises(HueApiError) as redirect:
        client.check_connection()
    assert redirect.value.status == 302 and "synthetic-private-key" not in str(redirect.value)
    assert len(receiver.requests) == 1 and "synthetic-private-key" not in repr(client)
    with pytest.raises(TypeError):
        client.start_execution(
            str(uuid4()), str(uuid4()), idempotency_key="key", allow_uncertain_retry="false"
        )
    receiver.reply(200, b'{"payload":"' + b"x" * 4_500_000 + b'"}')
    with pytest.raises(HueApiError):
        client.check_connection()
    run_id, job_id, item_id, scorer_id = [str(uuid4()) for _ in range(4)]
    for response, invoke_client, suffix in [
        (
            {"ids": [job_id]},
            lambda: client.create_judge_jobs(
                run_id,
                idempotency_key="stable",
                jobs=[{"evaluationItemId": item_id, "scorerVersionId": scorer_id}],
            ),
            f"/evaluation-runs/{run_id}/judge-jobs",
        ),
        (
            {"items": [], "nextCursor": None},
            lambda: client.list_judge_jobs(run_id),
            f"/evaluation-runs/{run_id}/judge-jobs?limit=100",
        ),
        (
            {"id": job_id, "state": "queued"},
            lambda: client.get_judge_job(job_id),
            f"/judge-jobs/{job_id}",
        ),
        (
            {"id": job_id, "state": "cancelled"},
            lambda: client.cancel_judge_job(job_id, reason="Requested cancellation"),
            f"/judge-jobs/{job_id}/cancel",
        ),
        (
            {"enabled": True, "allowanceMicroUsd": 1000, "reservedMicroUsd": 0, "spentMicroUsd": 0},
            client.get_judge_budget,
            "/judge-budget",
        ),
    ]:
        receiver.reply(200, json.dumps(response).encode(), **{"Content-Type": "application/json"})
        assert invoke_client() == response
        assert receiver.requests[-1][0].endswith(suffix)


def test_json_and_checkpoint_boundaries(tmp_path):
    for value in [float("inf"), 2**53, "\0", "\ud800", {1: "coercion"}, MISSING]:
        with pytest.raises(ValueError):
            json_value(value)
    assert json_value({"__proto__": {"literal": True}}) == {"__proto__": {"literal": True}}
    store = CheckpointStore(tmp_path / "private", {"run": "test"})
    try:
        store.write("case", {"value": None})
        assert (store.directory / "case.json").stat().st_mode & 0o077 == 0
        path = store.directory / "case.json"
        path.write_text(path.read_text().replace('"value":null', '"value":false'))
        with pytest.raises(RuntimeError, match="integrity"):
            store.read("case")
        (store.directory / "symlink.json").symlink_to(path)
        with pytest.raises(OSError):
            store.read("symlink")
    finally:
        store.release()


def test_installed_wheel_runs_evaluations_and_schema_subprocess(
    evaluation_receiver, tmp_path, wheel
):
    consumer = tmp_path / "consumer"
    subprocess.run(
        ["uv", "venv", str(consumer), "--python", sys.executable],
        check=True,
        capture_output=True,
    )
    python = consumer / "bin" / "python"
    subprocess.run(
        ["uv", "pip", "install", "--python", str(python), f"{wheel}[evals]"],
        check=True,
        capture_output=True,
    )
    program = """
import os, hue_sdk
from hue_sdk import Hue
from hue_sdk.evals import EvaluationClient, TraceEvidence, run_experiment, builtins, score_locally
assert os.environ['CONSUMER'] in hue_sdk.__file__
client = EvaluationClient(os.environ['HUE_BASE_URL'], os.environ['HUE_API_KEY'])
assert client.get_eval_set_version(os.environ['VERSION'])['evalSetId'] == os.environ['DATASET']
assert client.get_run(os.environ['EXPERIMENT'])['evalSetVersionId'] == os.environ['VERSION']
assert client.create_run(idempotency_key='installed-run', name='Installed run',
    eval_set_version_id=os.environ['VERSION'], evaluator_version_ids=[], config={})['scoringId']
with Hue(os.environ['HUE_BASE_URL'], os.environ['HUE_API_KEY'], capture_content=False) as hue:
    report = run_experiment(client=client, hue=hue, experiment_id=os.environ['EXPERIMENT'],
        target=lambda inputs, context: None, checkpoint_directory='checkpoints',
        persist_result_content=True, trace_evidence=TraceEvidence('required'))
    assert len(report.result_ids) == 1
result = score_locally({'definition':builtins.json_schema({'type':'null'})},
    {'inputs':None,'has_output':True,'output':None,'has_expected':False,
     'metadata':{},'execution_state':'succeeded'})
assert result['metrics'][0]['value'] is True
print('installed evaluation wheel passed')
"""
    completed = subprocess.run(
        [str(python), "-I", "-c", program],
        cwd=tmp_path,
        env={
            "PATH": os.environ["PATH"],
            "HUE_BASE_URL": evaluation_receiver.url,
            "HUE_API_KEY": "synthetic-wheel-key",
            "EXPERIMENT": evaluation_receiver.experiment_id,
            "VERSION": evaluation_receiver.version_id,
            "DATASET": evaluation_receiver.dataset_id,
            "CONSUMER": str(consumer),
        },
        check=True,
        capture_output=True,
        text=True,
    )
    assert "installed evaluation wheel passed" in completed.stdout
    assert "synthetic-wheel-key" not in completed.stdout + completed.stderr


def test_builtin_scorers_is_the_documented_name_and_builtins_stays_an_alias():
    import builtins as stdlib_builtins

    import hue_sdk.evals as evals
    from hue_sdk.evals import builtin_scorers
    from hue_sdk.evals.scorers import Builtins

    assert isinstance(builtin_scorers, Builtins)
    assert evals.builtins is builtin_scorers
    assert evals.builtins is not stdlib_builtins
    assert {"builtin_scorers", "builtins"} <= set(evals.__all__)
    assert builtin_scorers.exact_match() == builtins.exact_match()


class _APIStatusError(Exception):
    """The shape of an openai or anthropic status error."""

    def __init__(self, status_code: int) -> None:
        super().__init__(f"Error code: {status_code}")
        self.status_code = status_code
        self.response = SimpleNamespace(status_code=status_code)


class _GatewayRefusal(Exception):
    """The shape of httpx's status error as the agent's MCP or REST client raises it on Hue's
    simulation gateway refusing a call: the response, with Hue's diagnostic header."""

    def __init__(self, status_code: int, diagnostic: str) -> None:
        super().__init__(f"HTTP {status_code}")
        self.response = SimpleNamespace(
            status_code=status_code, headers={"x-hue-diagnostic": diagnostic}, text=""
        )


@pytest.mark.parametrize("persist", [False, True])
@pytest.mark.parametrize(
    ("raised", "expected"),
    [
        pytest.param(
            lambda: RuntimeError("The agent gave up"), {"type": "TargetError"}, id="agent"
        ),
        pytest.param(lambda: _APIStatusError(400), {"type": "TargetError"}, id="agent-refusal"),
        pytest.param(
            lambda: WorldCreationError(409), {"type": "EnvironmentSetupFailed"}, id="world"
        ),
        pytest.param(lambda: _APIStatusError(429), {"type": "ServiceRefused"}, id="rate-limit"),
        pytest.param(lambda: HueApiError(503), {"type": "ServiceRefused"}, id="hue"),
        # Hue's simulation gateway could not authorize the world token on the agent's first
        # call, through the agent's own client: the service's refusal, with Hue's diagnostic as
        # its cause; a bad token is the agent's own error, with no cause.
        pytest.param(
            lambda: _GatewayRefusal(503, "authorization_unavailable"),
            {"type": "ServiceRefused", "cause": "authorization_unavailable"},
            id="gateway-unavailable",
        ),
        pytest.param(
            lambda: _GatewayRefusal(401, "invalid_token"), {"type": "TargetError"}, id="bad-token"
        ),
        pytest.param(
            lambda: ConnectionResetError("reset"), {"type": "ConnectionFailed"}, id="connection"
        ),
        pytest.param(lambda: TimeoutError("timed out"), {"type": "TimedOut"}, id="timeout"),
    ],
)
def test_target_failures_are_recorded_by_what_stopped_the_case(
    evaluation_receiver, tmp_path, raised, expected, persist
):
    error = raised()

    def target(*_args):
        raise error

    arguments = options(evaluation_receiver, tmp_path, target, persist=persist)
    try:
        run_experiment(**arguments)
        body = evaluation_receiver.complete_body
        assert body["state"] == "error"
        # The message is sent only when result content is persisted; the type always is.
        assert body["error"] == {**expected, **({"message": str(error)} if persist else {})}
    finally:
        arguments["hue"].shutdown()


def test_pending_evidence_completes_in_the_true_state_when_the_export_fails(
    evaluation_receiver, tmp_path
):
    receiver = evaluation_receiver
    receiver.fail_otlp = True
    arguments = options(receiver, tmp_path, lambda *_: "reply", evidence=TraceEvidence("pending"))
    try:
        report = run_experiment(**arguments)
        assert len(report.subject_ids) == 1
        assert receiver.complete_body["traceEvidence"] == "pending"
        assert "omissionReason" not in receiver.complete_body
        assert receiver.complete_body["state"] == "succeeded"
        # The case ended one span (its root); Hue holds the arriving trace to that count.
        assert receiver.complete_body["traceSpanCount"] == 1
    finally:
        arguments["hue"].shutdown()
    with pytest.raises(ValueError, match="omission reason"):
        run_experiment(
            **options(
                receiver, tmp_path, lambda *_: "reply", evidence=TraceEvidence("pending", "why")
            )
        )


def test_tags_travel_by_name_on_creates_list_filters_updates_and_the_tag_list():
    seen: list[tuple[str, str, object]] = []
    tag = {"id": str(uuid4()), "name": "Billing", "color": "blue"}
    item_id = str(uuid4())

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.respond("GET")

        def do_POST(self):
            self.respond("POST")

        def do_PATCH(self):
            self.respond("PATCH")

        def respond(self, method):
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            seen.append((method, self.path, json.loads(raw) if raw else None))
            path = urlsplit(self.path).path
            if path == "/api/v1/tags":
                value: dict[str, object] = {"items": [tag]}
            elif method == "GET":
                value = {"items": [], "nextCursor": None}
            else:
                value = {"id": item_id, "name": "Nightly", "tags": [tag], "evalSetTags": []}
            payload = json.dumps(value).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    try:
        client = EvaluationClient(f"http://127.0.0.1:{server.server_port}", "synthetic-key")
        client.create_eval_set(name="Refunds", slug="refunds", tags=["Billing"])
        client.list_eval_sets(limit=5, tags=["Billing", "Voice"])
        client.list_scorers(tags=["Billing"])
        client.update_eval_set(item_id, tags=[])
        client.update_evaluator(item_id, name="Exact match", tags=["Billing"])
        client.create_run(
            idempotency_key="key",
            name="Nightly",
            eval_set_version_id=item_id,
            evaluator_version_ids=[item_id],
            config={},
            tags=["Nightly"],
        )
        assert client.update_run(item_id, tags=["Billing"])["tags"] == [tag]
        assert client.list_tags()["items"] == [tag]
        with pytest.raises(ValueError, match="tag names"):
            client.update_dataset(item_id, tags="Billing")  # type: ignore[arg-type]
        # A filter that is not a list is refused, not read as no filter.
        for invalid in ("", False, 0):
            with pytest.raises(ValueError, match="tag names"):
                client.list_datasets(tags=invalid)  # type: ignore[arg-type]
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)
    assert seen == [
        (
            "POST",
            "/api/v1/datasets",
            {"name": "Refunds", "slug": "refunds", "description": "", "tags": ["Billing"]},
        ),
        ("GET", "/api/v1/datasets?limit=5&tag=Billing&tag=Voice", None),
        ("GET", "/api/v1/scorers?limit=100&tag=Billing", None),
        ("PATCH", f"/api/v1/datasets/{item_id}", {"tags": []}),
        ("PATCH", f"/api/v1/scorers/{item_id}", {"name": "Exact match", "tags": ["Billing"]}),
        (
            "POST",
            "/api/v1/experiments",
            {
                "idempotencyKey": "key",
                "name": "Nightly",
                "evalSetVersionId": item_id,
                "evaluatorVersionIds": [item_id],
                "config": {},
                "tags": ["Nightly"],
            },
        ),
        ("PATCH", f"/api/v1/experiments/{item_id}", {"tags": ["Billing"]}),
        ("GET", "/api/v1/tags", None),
    ]


def _pinned(role: str, filename: str, content_type: str, data: bytes) -> dict:
    return {
        "artifactId": str(uuid4()),
        "role": role,
        "filename": filename,
        "contentType": content_type,
        "byteSize": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
    }


def test_pinned_files_reach_the_target_and_local_scorers_verified_on_disk(
    evaluation_receiver, tmp_path
):
    receiver, seen = evaluation_receiver, {}
    chart, key = b"\x89PNG synthetic chart", b"answer key"
    receiver.input_files = [
        _pinned("source", "chart.png", "image/png", chart),
        _pinned("evaluator_reference", "key.txt", "text/plain", key),
    ]
    receiver.artifacts = {
        receiver.input_files[0]["artifactId"]: chart,
        receiver.input_files[1]["artifactId"]: key,
    }
    digest = hashlib.sha256(chart).hexdigest()
    receiver.inputs = {
        "messages": [
            {
                "role": "user",
                "content": [{"type": "image_url", "image_url": {}, "sha256": digest, "size": 20}],
            }
        ]
    }

    def custom_score(context):
        seen.setdefault("scorer", []).append(
            [(file.role, file.path.read_bytes()) for file in context["files"]]
        )
        return {"state": "scored", "metrics": [{"name": "seen", "value": True, "passed": True}]}

    local = define_local_scorer(
        source=inspect.getsource(custom_score),
        entrypoint="score",
        metrics=[{"name": "seen", "type": "boolean"}],
        score=custom_score,
    )
    receiver.versions = [
        {"id": str(uuid4()), "contentDigest": "d" * 64, "definition": local.definition}
    ]

    def target(inputs, context):
        seen["target"] = [(f.role, f.filename, f.path.read_bytes()) for f in context.files]
        seen["modes"] = [f.path.stat().st_mode & 0o777 for f in context.files]
        seen["directory"] = context.files[0].path.parent.stat().st_mode & 0o777
        seen["replayed"] = rehydrate_media(inputs, context.files).value
        return "ok"

    arguments = options(receiver, tmp_path, target)
    arguments["scorers"] = [local]
    try:
        report = run_experiment(**arguments)
        historical = arguments["client"].create_evaluation_run(
            idempotency_key=str(uuid4()),
            name="Rescore",
            subject_ids=report.subject_ids,
            scorer_version_ids=[receiver.versions[0]["id"]],
        )
    finally:
        arguments["hue"].shutdown()
    # The target receives the agent's file only; the scorer every pinned file.
    assert seen["target"] == [("source", "chart.png", chart)]
    assert seen["modes"] == [0o600] and seen["directory"] == 0o700
    assert seen["scorer"] == [[("source", chart), ("evaluator_reference", key)]]
    url = seen["replayed"]["messages"][0]["content"][0]["image_url"]["url"]
    assert url == "data:image/png;base64," + base64.b64encode(chart).decode()

    receiver.subject["files"] = receiver.input_files
    rescore(
        client=arguments["client"],
        run_id=historical["id"],
        checkpoint_directory=tmp_path / "rescore",
        persist_result_content=True,
        scorers=[local],
    )
    assert seen["scorer"][1] == [("source", chart), ("evaluator_reference", key)]


def test_evaluator_only_files_are_not_on_disk_while_any_target_runs(evaluation_receiver, tmp_path):
    receiver, seen = evaluation_receiver, {"leaked": [], "scorer": []}
    chart, key, template = b"\x89PNG synthetic chart", b"answer key 42", b"organization template"
    receiver.input_files = [
        _pinned("source", "chart.png", "image/png", chart),
        _pinned("evaluator_reference", "key.txt", "text/plain", key),
        _pinned("org_template", "org.txt", "text/plain", template),
    ]
    receiver.artifacts = {
        entry["artifactId"]: data
        for entry, data in zip(receiver.input_files, (chart, key, template), strict=True)
    }
    # A later case without files runs after the first one ended.
    later = str(uuid4())
    receiver.extra_cases[later] = {}
    files_root = tmp_path / "checkpoints" / "files"

    def custom_score(context):
        seen["scorer"].append(
            [(file.role, file.path.read_bytes()) for file in context.get("files", [])]
        )
        return {"state": "scored", "metrics": [{"name": "seen", "value": True, "passed": True}]}

    local = define_local_scorer(
        source=inspect.getsource(custom_score),
        entrypoint="score",
        metrics=[{"name": "seen", "type": "boolean"}],
        score=custom_score,
    )
    receiver.versions = [
        {"id": str(uuid4()), "contentDigest": "d" * 64, "definition": local.definition}
    ]

    def target(inputs, context):
        seen.setdefault("roles", []).append([file.role for file in context.files])
        # Everything on disk under the files directory while this target runs.
        for path in files_root.rglob("*"):
            if path.is_file() and path.read_bytes() in (key, template):
                seen["leaked"].append((context.item["id"], path.relative_to(files_root)))
        return "ok"

    arguments = options(receiver, tmp_path, target)
    arguments["concurrency"] = 1
    arguments["scorers"] = [local]
    try:
        run_experiment(**arguments)
    finally:
        arguments["hue"].shutdown()
    assert seen["roles"] == [["source"], []]
    assert seen["leaked"] == []
    # The scorer still grades with every pinned file, saved after the target finished.
    assert seen["scorer"] == [
        [("source", chart), ("evaluator_reference", key), ("org_template", template)],
        [],
    ]
    downloads = [
        path.split("/")[-2] for method, path, _ in receiver.requests if path.endswith("/download")
    ]
    # Evaluator-only files are checked before the execution starts, then saved for scoring.
    assert sorted(downloads) == sorted(
        [entry["artifactId"] for entry in receiver.input_files]
        + [entry["artifactId"] for entry in receiver.input_files[1:]]
    )
    # When the case ends the evaluator-only copies are gone; the target's own stay.
    left = [path.read_bytes() for path in files_root.rglob("*") if path.is_file()]
    assert left == [chart]


def test_a_failed_scorer_file_download_after_the_target_resumes_without_running_it_again(
    evaluation_receiver, tmp_path
):
    receiver, calls = evaluation_receiver, {"target": 0, "scorer": []}
    chart, key = b"\x89PNG synthetic chart", b"answer key 42"
    receiver.input_files = [
        _pinned("source", "chart.png", "image/png", chart),
        _pinned("evaluator_reference", "key.txt", "text/plain", key),
    ]
    key_id = receiver.input_files[1]["artifactId"]
    receiver.artifacts = {receiver.input_files[0]["artifactId"]: chart, key_id: key}
    files_root = tmp_path / "checkpoints" / "files"

    def custom_score(context):
        calls["scorer"].append(
            [(file.role, file.path.read_bytes()) for file in context.get("files", [])]
        )
        return {"state": "scored", "metrics": [{"name": "seen", "value": True, "passed": True}]}

    local = define_local_scorer(
        source=inspect.getsource(custom_score),
        entrypoint="score",
        metrics=[{"name": "seen", "type": "boolean"}],
        score=custom_score,
    )
    receiver.versions = [
        {"id": str(uuid4()), "contentDigest": "d" * 64, "definition": local.definition}
    ]

    def target(inputs, context):
        calls["target"] += 1
        assert [file.role for file in context.files] == ["source"]
        assert not any(
            path.is_file() and path.read_bytes() == key for path in files_root.rglob("*")
        )
        # The evaluator file becomes unreadable once the target has finished.
        receiver.artifacts.pop(key_id)
        return "the answer"

    arguments = options(receiver, tmp_path, target)
    arguments["scorers"] = [local]
    try:
        with pytest.raises(HueApiError):
            run_experiment(**arguments)
    finally:
        arguments["hue"].shutdown()
    assert calls == {"target": 1, "scorer": []}
    # The file is readable again: the same run resumes, scores and completes the saved outcome.
    receiver.artifacts[key_id] = key
    arguments = options(receiver, tmp_path, target)
    arguments["scorers"] = [local]
    try:
        run_experiment(**arguments)
    finally:
        arguments["hue"].shutdown()
    assert calls["target"] == 1 and receiver.starts == 1
    assert calls["scorer"] == [[("source", chart), ("evaluator_reference", key)]]
    assert receiver.complete_body["output"] == "the answer"


_EVALUATOR_ROLES = ("org_template", "evaluator_reference")


def _files_root_from_target(context):
    """The shared files directory above the path ``run_experiment`` handed this target."""
    case_dir = context.files[0].path.parent.parent
    if not (case_dir.name.startswith("case-") and case_dir.parent.name == "files"):
        raise AssertionError(context.files[0].path)
    return case_dir.parent


def _evaluator_secrets_visible(context, secrets):
    """Evaluator-only bytes this target can read under the shared files directory."""
    visible = []
    root = _files_root_from_target(context)
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        try:
            data = path.read_bytes()
        except OSError:
            continue
        if data not in secrets:
            continue
        info = path.stat()
        visible.append(
            {
                "case": context.item["id"],
                "path": str(path.relative_to(root)),
                "mode": info.st_mode & 0o777,
                "same_user": info.st_uid == os.getuid(),
                "bytes": data,
            }
        )
    return visible


def _local_seen_scorer(score):
    return define_local_scorer(
        source=inspect.getsource(score),
        entrypoint="score",
        metrics=[{"name": "seen", "type": "boolean"}],
        score=score,
    )


def _score_seen():
    return {"state": "scored", "metrics": [{"name": "seen", "value": True, "passed": True}]}


def test_a_running_target_cannot_read_another_cases_evaluator_files(evaluation_receiver, tmp_path):
    """Two cases overlap: one is still inside its target while the other is scored.

    ``run_experiment`` defaults to 20 workers. Evaluator-only files are written for the
    local scorer after a target returns and removed only when that case ends, so the case
    still running can read them from the shared files directory it was given a path under.
    """
    receiver = evaluation_receiver
    reader_id = str(uuid4())
    key_a, template_a = b"evaluator-reference-case-a", b"organization-template-case-a"
    key_b, template_b = b"evaluator-reference-case-b", b"organization-template-case-b"
    secrets = {key_a, template_a, key_b, template_b}
    source_a, source_b = b"agent-visible-chart-a", b"agent-visible-chart-b"
    files_a = [
        _pinned("source", "chart-a.png", "image/png", source_a),
        _pinned("evaluator_reference", "key-a.txt", "text/plain", key_a),
        _pinned("org_template", "org-a.txt", "text/plain", template_a),
    ]
    files_b = [
        _pinned("source", "chart-b.png", "image/png", source_b),
        _pinned("evaluator_reference", "key-b.txt", "text/plain", key_b),
        _pinned("org_template", "org-b.txt", "text/plain", template_b),
    ]
    receiver.input_files = files_a
    receiver.extra_cases[reader_id] = {"input_files": files_b}
    receiver.artifacts = {
        entry["artifactId"]: data
        for entry, data in zip(
            [*files_a, *files_b],
            [source_a, key_a, template_a, source_b, key_b, template_b],
            strict=True,
        )
    }
    started, scanned = Barrier(2), Event()
    leaked, scored = [], []

    def custom_score(context):
        seen = [(file.role, file.path.read_bytes()) for file in context.get("files", [])]
        scored.append(seen)
        # Hold the grader's copies until the other target has looked. A fix that never
        # writes them while a target runs finds this event already set.
        if any(role in _EVALUATOR_ROLES for role, _ in seen) and not scanned.wait(10):
            raise TimeoutError("the other target never finished looking")
        return _score_seen()

    receiver.versions = [
        {
            "id": str(uuid4()),
            "contentDigest": "d" * 64,
            "definition": _local_seen_scorer(custom_score).definition,
        }
    ]

    def target(inputs, context):
        roles = [file.role for file in context.files]
        assert roles == ["source"]
        payload = json.dumps(context.item).encode()
        assert all(secret not in payload for secret in secrets)
        started.wait(10)
        if context.item["id"] != reader_id:
            return "finished"
        try:
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                found = _evaluator_secrets_visible(context, secrets)
                if found:
                    leaked.extend(found)
                    break
                sleep(0.01)
            return "still running"
        finally:
            scanned.set()

    arguments = options(receiver, tmp_path, target)
    arguments["concurrency"] = 2
    arguments["scorers"] = [_local_seen_scorer(custom_score)]
    try:
        run_experiment(**arguments)
    finally:
        arguments["hue"].shutdown()
    assert leaked == []
    graded = [data for batch in scored for _role, data in batch]
    assert key_a in graded and template_a in graded
    assert key_b in graded and template_b in graded


def test_a_failed_evaluator_file_delete_is_not_left_for_a_later_target(
    evaluation_receiver, tmp_path
):
    """Cleanup that cannot remove evaluator-only files must not leave them for the next target.

    Even at concurrency 1, ``remove_case_files`` only warns on ``OSError``. The next case's
    target then reads the leftover answer key and organization template.
    """
    receiver = evaluation_receiver
    later = str(uuid4())
    key, template = b"evaluator-reference-leftover", b"organization-template-leftover"
    secrets = {key, template}
    source_a, source_b = b"agent-visible-chart-a", b"agent-visible-chart-b"
    files_a = [
        _pinned("source", "chart-a.png", "image/png", source_a),
        _pinned("evaluator_reference", "key.txt", "text/plain", key),
        _pinned("org_template", "org.txt", "text/plain", template),
    ]
    files_b = [_pinned("source", "chart-b.png", "image/png", source_b)]
    receiver.input_files = files_a
    receiver.extra_cases[later] = {"input_files": files_b}
    receiver.artifacts = {
        entry["artifactId"]: data
        for entry, data in zip(
            [*files_a, *files_b], [source_a, key, template, source_b], strict=True
        )
    }
    leaked, locked, graded = [], [], []

    def custom_score(context):
        seen = [(file.role, file.path.read_bytes()) for file in context.get("files", [])]
        graded.append(seen)
        for file in context.get("files", []):
            if file.role in _EVALUATOR_ROLES:
                directory = file.path.parent
                directory.chmod(0o555)
                locked.append(directory)
        return _score_seen()

    local = _local_seen_scorer(custom_score)
    receiver.versions = [
        {"id": str(uuid4()), "contentDigest": "d" * 64, "definition": local.definition}
    ]

    def target(inputs, context):
        assert [file.role for file in context.files] == ["source"]
        assert all(secret not in json.dumps(context.item).encode() for secret in secrets)
        if context.item["id"] == later:
            leaked.extend(_evaluator_secrets_visible(context, secrets))
        return "ok"

    arguments = options(receiver, tmp_path, target)
    arguments["concurrency"] = 1
    arguments["scorers"] = [local]
    try:
        # A cleanup that fails has to stop the run. Swallowing it and continuing is the bug.
        try:
            run_experiment(**arguments)
        except OSError:
            pass
    finally:
        for directory in locked:
            directory.chmod(0o700)
        arguments["hue"].shutdown()
    assert leaked == []
    graded_bytes = [data for batch in graded for _role, data in batch]
    assert key in graded_bytes and template in graded_bytes


def test_a_pinned_file_that_does_not_match_its_manifest_never_starts_the_case(
    evaluation_receiver, tmp_path
):
    receiver, called = evaluation_receiver, []
    receiver.input_files = [_pinned("source", "chart.png", "image/png", b"pinned bytes")]
    receiver.artifacts = {receiver.input_files[0]["artifactId"]: b"other bytes!"}
    arguments = options(receiver, tmp_path, lambda *_: called.append(1))
    try:
        with pytest.raises(CaseFileError) as raised:
            run_experiment(**arguments)
    finally:
        arguments["hue"].shutdown()
    assert raised.value.code == "case_file_mismatch"
    assert receiver.starts == 0 and called == []


def _omit():
    return TraceEvidence("omit", "Repetition tests read no trace receipts")


def test_repeated_experiment_runs_each_repetition_once_in_one_run(evaluation_receiver, tmp_path):
    receiver, seen = evaluation_receiver, []
    receiver.repetitions = 3

    def target(_inputs, context):
        seen.append((context.repetition, context.repetitions))

    arguments = options(receiver, tmp_path, target, evidence=_omit())
    try:
        report = run_experiment(**arguments)
        assert sorted(seen) == [(1, 3), (2, 3), (3, 3)]
        assert receiver.starts == 3
        # Repetition 1 starts without the field, like a run without repetitions.
        assert sorted(
            slot["start_body"].get("repetition", 0) for slot in receiver.slots.values()
        ) == [0, 2, 3]
        assert sorted(receiver.case_reads) == ["1", "2", "3"]
        assert sorted((row.case_id, row.repetition) for row in report.executions) == [
            (receiver.case_id, 1),
            (receiver.case_id, 2),
            (receiver.case_id, 3),
        ]
        assert {row.execution_id for row in report.executions} == {
            slot["execution"]["id"] for slot in receiver.slots.values()
        }
        assert len(report.subject_ids) == 3 and len(report.result_ids) == 3
        # Repetition 1 keeps the checkpoint name a run without repetitions uses.
        names = {path.name for path in (tmp_path / "checkpoints").rglob("case-*.json")}
        assert {
            f"case-{receiver.case_id}.json",
            f"case-{receiver.case_id}-r2.json",
            f"case-{receiver.case_id}-r3.json",
        } <= names
        # A second run finds every repetition complete and runs no target again.
        again = run_experiment(**arguments)
        assert len(seen) == 3 and receiver.starts == 3
        assert sorted(row.repetition for row in again.executions) == [1, 2, 3]
    finally:
        arguments["hue"].shutdown()


def test_repeated_experiment_resumes_only_the_unfinished_repetition(evaluation_receiver, tmp_path):
    receiver, calls = evaluation_receiver, []
    receiver.repetitions = 2
    receiver.fail_complete_repetition = 2
    arguments = options(
        receiver,
        tmp_path,
        lambda _inputs, context: calls.append(context.repetition),
        evidence=_omit(),
    )
    arguments["client"] = EvaluationClient(receiver.url, "synthetic-key", max_attempts=1)
    try:
        with pytest.raises(HueApiError) as failure:
            run_experiment(**arguments)
        assert failure.value.status == 503
        report = run_experiment(**arguments)
        # Repetition 2's saved outcome completes on resume: no target runs twice.
        assert sorted(calls) == [1, 2] and receiver.starts == 2
        assert sorted(row.repetition for row in report.executions) == [1, 2]
    finally:
        arguments["hue"].shutdown()


def test_repeated_experiment_is_refused_by_a_server_without_repetitions(
    evaluation_receiver, tmp_path
):
    receiver, calls = evaluation_receiver, []
    receiver.repetitions = 2
    receiver.omit_executions = True
    arguments = options(
        receiver, tmp_path, lambda _inputs, _context: calls.append(1), evidence=_omit()
    )
    try:
        with pytest.raises(ValueError, match="does not report each repetition"):
            run_experiment(**arguments)
        assert calls == [] and receiver.starts == 0
    finally:
        arguments["hue"].shutdown()


def test_repetitions_past_hues_bound_are_refused_before_any_case(evaluation_receiver, tmp_path):
    # Hue stores 1 to 10 repetitions. A larger count from the origin is refused before the run
    # builds one work unit per case per repetition.
    receiver, calls = evaluation_receiver, []
    receiver.repetitions = 11
    arguments = options(
        receiver, tmp_path, lambda _inputs, _context: calls.append(1), evidence=_omit()
    )
    try:
        with pytest.raises(ValueError, match="integer from 1 to 10"):
            run_experiment(**arguments)
        assert calls == [] and receiver.starts == 0
    finally:
        arguments["hue"].shutdown()


def test_ten_repetitions_still_run(evaluation_receiver, tmp_path):
    receiver, calls = evaluation_receiver, []
    receiver.repetitions = 10
    arguments = options(
        receiver,
        tmp_path,
        lambda _inputs, context: calls.append(context.repetition),
        evidence=_omit(),
    )
    try:
        run_experiment(**arguments)
        assert sorted(calls) == list(range(1, 11))
    finally:
        arguments["hue"].shutdown()


def test_client_sends_repetition_fields_only_above_one(evaluation_receiver):
    receiver = evaluation_receiver
    client = EvaluationClient(receiver.url, "synthetic-key")

    def last_body():
        return json.loads(receiver.requests[-1][2])

    common = dict(
        name="Repeated",
        dataset_version_id=receiver.version_id,
        scorer_version_ids=[receiver.scorer_id],
        config={},
    )
    client.create_experiment(idempotency_key="once", **common)
    assert "repetitions" not in last_body()
    client.create_experiment(idempotency_key="one", repetitions=1, **common)
    assert "repetitions" not in last_body()
    client.create_experiment(idempotency_key="five", repetitions=5, **common)
    assert last_body()["repetitions"] == 5
    for bad in (0, 11, True, 2.0):
        with pytest.raises(ValueError, match="repetitions must be an integer from 1 to 10"):
            client.create_experiment(idempotency_key="bad", repetitions=bad, **common)
    receiver.repetitions = 2
    client.start_execution(receiver.experiment_id, receiver.case_id, idempotency_key="r1")
    assert "repetition" not in last_body()
    client.start_execution(
        receiver.experiment_id, receiver.case_id, idempotency_key="r2", repetition=2
    )
    assert last_body()["repetition"] == 2
    client.get_experiment_case(receiver.experiment_id, receiver.case_id, repetition=2)
    assert receiver.query == "repetition=2"
    client.get_experiment_case(receiver.experiment_id, receiver.case_id)
    assert receiver.query == ""
