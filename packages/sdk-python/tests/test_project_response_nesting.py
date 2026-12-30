"""A project document from the configured Hue origin must stay inside project validation.

Deeply nested JSON makes the standard decoder raise RecursionError. That has to surface
as ProjectValidationError: an experiment must not start a case, and a missing-trace
lookup must return an unverified result to the caller waiting on the receipt.
"""

from __future__ import annotations

import json
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlsplit

import pytest

from hue_sdk import Hue, ProjectValidationError
from hue_sdk.evals import EvaluationClient, TraceEvidence, run_experiment

KEY = "placeholder"
PROJECT = {
    "id": "00000000-0000-4000-8000-000000000001",
    "name": "Synthetic SDK project",
    "slug": "synthetic-sdk",
    "organizationId": "00000000-0000-4000-8000-000000000002",
}
TRACE_ID = "a" * 32


def _deep(text_at) -> bytes:
    """A document the recursive decoder refuses. The C recursion budget sits above
    sys.getrecursionlimit, so a document only that deep is still accepted."""
    depth = 1000
    while depth <= 1_000_000:
        text = text_at(depth)
        try:
            json.loads(text)
        except RecursionError:
            return text.encode()
        depth *= 2
    raise AssertionError("decoder accepted a million-deep document")


NESTED_ARRAY = _deep(lambda depth: "[" * depth + "]" * depth)
NESTED_OBJECT = _deep(lambda depth: '{"a":' * depth + "null" + "}" * depth)


@contextmanager
def origin(project_body: bytes, *, missing_trace: bool = False):
    """Loopback Hue origin. The evaluation client sends X-Hue-World-Reference and
    already turns this body into an API error; the telemetry client does not."""
    seen: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            path = urlsplit(self.path).path
            seen.append(path)
            if path == "/api/v1/projects/current":
                if self.headers.get("X-Hue-World-Reference"):
                    body, status = json.dumps(PROJECT).encode(), 200
                else:
                    body, status = project_body, 200
            elif missing_trace and path.startswith("/api/v1/traces/") and path.endswith("/receipt"):
                body, status = b'{"code":"TRACE_NOT_FOUND"}', 404
            else:
                body, status = b"", 500
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", seen
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@pytest.mark.parametrize("body", [NESTED_ARRAY, NESTED_OBJECT], ids=["array", "object"])
def test_nested_project_response_is_a_validation_error(body):
    with origin(body) as (url, seen):
        with Hue(url, KEY, capture_content=False) as hue:
            with pytest.raises(ProjectValidationError):
                hue.validate_project()
    assert "/api/v1/projects/current" in seen


@pytest.mark.parametrize("body", [NESTED_ARRAY, NESTED_OBJECT], ids=["array", "object"])
def test_experiment_does_not_run_cases_when_project_json_is_nested(body, tmp_path):
    started: list[object] = []

    def target(_case, _context):
        started.append(True)

    with origin(body) as (url, seen):
        with Hue(url, KEY, capture_content=False) as hue:
            with pytest.raises(ProjectValidationError):
                run_experiment(
                    client=EvaluationClient(url, KEY),
                    hue=hue,
                    experiment_id="00000000-0000-4000-8000-000000000099",
                    target=target,
                    checkpoint_directory=tmp_path,
                    persist_result_content=False,
                    trace_evidence=TraceEvidence("omit", reason="synthetic omission"),
                )
    assert started == []
    assert list(tmp_path.iterdir()) == []
    assert len(seen) >= 2
    assert all(path == "/api/v1/projects/current" for path in seen)


@pytest.mark.parametrize("body", [NESTED_ARRAY, NESTED_OBJECT], ids=["array", "object"])
def test_missing_trace_returns_when_project_json_is_nested(body):
    with origin(body, missing_trace=True) as (url, seen):
        with Hue(url, KEY, capture_content=False) as hue:
            result = hue.verify_trace(TRACE_ID, timeout_millis=1_000)
    assert result.verified is False
    assert result.receipt is None
    assert "/api/v1/projects/current" in seen
