"""Nested arrays a Hue origin can return must become HueApiError, not RecursionError.

The JSON parser already accepts these bodies on Python 3.10. Compatibility methods walk
them again. These tests fail until that walk reports malformed_response.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

import pytest

from hue_sdk.evals import EvaluationClient, HueApiError

# The parser accepts this depth on Python 3.10. The alias walk does not: each list adds a
# comprehension frame on 3.10 and 3.11.
NESTING = 500
RESOURCE_ID = "11111111-1111-4111-8111-111111111111"
IDEMPOTENCY_KEY = "synthetic-idempotency-key"

Call = Callable[[EvaluationClient], object]


def nested_arrays() -> bytes:
    return b"[" * NESTING + b"0" + b"]" * NESTING


def nested_under(key: str) -> bytes:
    return b'{"' + key.encode("ascii") + b'":' + nested_arrays() + b"}"


@contextmanager
def origin(body: bytes) -> Iterator[EvaluationClient]:
    class Handler(BaseHTTPRequestHandler):
        def _read(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            if length:
                self.rfile.read(length)

        def _send(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            self._send()

        def do_POST(self) -> None:
            self._read()
            self._send()

        def do_PATCH(self) -> None:
            self._read()
            self._send()

        def log_message(self, *_args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    client = EvaluationClient(
        f"http://127.0.0.1:{server.server_port}",
        api_key="synthetic-project-key",
        max_attempts=1,
    )
    try:
        yield client
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)


def _assert_malformed(client: EvaluationClient, call: Call, body: bytes) -> None:
    parsed = json.loads(body)
    assert client.get_experiment(RESOURCE_ID) == parsed
    try:
        call(client)
    except HueApiError as error:
        assert error.reason == "malformed_response"
        assert error.status is None
    except RecursionError:
        pytest.fail("field aliasing raised RecursionError")
    else:
        pytest.fail("field aliasing returned the nested arrays")


def _compatibility_calls() -> list[tuple[str, Call]]:
    return [
        (
            "create_eval_set",
            lambda client: client.create_eval_set(name="synthetic", slug="synthetic"),
        ),
        ("update_eval_set", lambda client: client.update_eval_set(RESOURCE_ID, name="synthetic")),
        ("get_eval_set", lambda client: client.get_eval_set(RESOURCE_ID)),
        ("list_eval_sets", lambda client: client.list_eval_sets()),
        ("create_eval_set_version", lambda client: client.create_eval_set_version(RESOURCE_ID)),
        ("get_eval_set_version", lambda client: client.get_eval_set_version(RESOURCE_ID)),
        ("list_eval_set_cases", lambda client: client.list_eval_set_cases(RESOURCE_ID)),
        (
            "add_eval_set_case",
            lambda client: client.add_eval_set_case(
                RESOURCE_ID, expected_revision=1, external_key="case", inputs={"q": "synthetic"}
            ),
        ),
        (
            "freeze_eval_set_version",
            lambda client: client.freeze_eval_set_version(RESOURCE_ID, 1),
        ),
        (
            "create_evaluator",
            lambda client: client.create_evaluator(name="synthetic", slug="synthetic"),
        ),
        ("update_evaluator", lambda client: client.update_evaluator(RESOURCE_ID, name="synthetic")),
        ("get_evaluator", lambda client: client.get_evaluator(RESOURCE_ID)),
        ("list_evaluators", lambda client: client.list_evaluators()),
        (
            "publish_evaluator_version",
            lambda client: client.publish_evaluator_version(RESOURCE_ID, {"rubric": "synthetic"}),
        ),
        ("get_evaluator_version", lambda client: client.get_evaluator_version(RESOURCE_ID)),
        (
            "create_run",
            lambda client: client.create_run(
                idempotency_key=IDEMPOTENCY_KEY,
                name="synthetic",
                eval_set_version_id=RESOURCE_ID,
                evaluator_version_ids=[RESOURCE_ID],
                config={},
            ),
        ),
        ("get_run", lambda client: client.get_run(RESOURCE_ID)),
        ("list_run_items", lambda client: client.list_run_items(RESOURCE_ID)),
        ("get_run_case", lambda client: client.get_run_case(RESOURCE_ID, RESOURCE_ID)),
        (
            "start_run_execution",
            lambda client: client.start_run_execution(
                RESOURCE_ID, RESOURCE_ID, idempotency_key=IDEMPOTENCY_KEY
            ),
        ),
        ("get_run_execution", lambda client: client.get_run_execution(RESOURCE_ID)),
        (
            "complete_run_execution",
            lambda client: client.complete_run_execution(
                RESOURCE_ID, {"idempotencyKey": IDEMPOTENCY_KEY}
            ),
        ),
        ("finish_run", lambda client: client.finish_run(RESOURCE_ID, IDEMPOTENCY_KEY)),
        (
            "create_scoring",
            lambda client: client.create_scoring(
                idempotency_key=IDEMPOTENCY_KEY,
                name="synthetic",
                subject_ids=[RESOURCE_ID],
                evaluator_version_ids=[RESOURCE_ID],
            ),
        ),
        ("get_scoring", lambda client: client.get_scoring(RESOURCE_ID)),
        ("list_scorings", lambda client: client.list_scorings()),
        ("list_scoring_items", lambda client: client.list_scoring_items(RESOURCE_ID)),
        ("get_scoring_subject", lambda client: client.get_scoring_subject(RESOURCE_ID)),
        (
            "submit_scoring_results",
            lambda client: client.submit_scoring_results(
                RESOURCE_ID, idempotency_key=IDEMPOTENCY_KEY, results=[{"caseId": RESOURCE_ID}]
            ),
        ),
        ("list_scoring_results", lambda client: client.list_scoring_results(RESOURCE_ID)),
        ("get_scoring_result", lambda client: client.get_scoring_result(RESOURCE_ID)),
    ]


_CALLS = _compatibility_calls()


@pytest.mark.parametrize("call", [call for _, call in _CALLS], ids=[name for name, _ in _CALLS])
def test_compatibility_method_refuses_nested_arrays(call: Call) -> None:
    body = nested_arrays()
    with origin(body) as client:
        _assert_malformed(client, call, body)


@pytest.mark.parametrize(
    "key",
    ("items", "versions", "evaluation", "scoring", "scorerVersions", "evaluatorVersions"),
)
def test_get_run_refuses_nested_arrays_under_run_envelopes(key: str) -> None:
    body = nested_under(key)
    with origin(body) as client:
        _assert_malformed(client, lambda client: client.get_run(RESOURCE_ID), body)


@pytest.mark.parametrize("key", ("evaluation", "scoring", "items"))
def test_get_scoring_refuses_nested_arrays_under_scoring_envelopes(key: str) -> None:
    body = nested_under(key)
    with origin(body) as client:
        _assert_malformed(client, lambda client: client.get_scoring(RESOURCE_ID), body)


@pytest.mark.parametrize("key", ("items", "item", "versions", "version"))
def test_get_eval_set_refuses_nested_arrays_under_registry_envelopes(key: str) -> None:
    body = nested_under(key)
    with origin(body) as client:
        _assert_malformed(client, lambda client: client.get_eval_set(RESOURCE_ID), body)


def test_shallow_compatibility_response_is_returned() -> None:
    body = b'{"name":"synthetic"}'
    with origin(body) as client:
        assert client.get_run(RESOURCE_ID) == {"name": "synthetic"}
        assert client.get_scoring(RESOURCE_ID) == {"name": "synthetic"}
        assert client.get_eval_set(RESOURCE_ID) == {"name": "synthetic"}
