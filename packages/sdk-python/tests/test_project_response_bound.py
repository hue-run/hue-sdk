"""The current-project response must stay bounded on every caller of that check.

GET /api/v1/projects/current is how project validation, a missing-trace receipt
check, and experiment startup learn the project. A peer that answers the
configured origin can send a body far larger than a project document, or a
small gzip body that expands while it is read. The read timeout is silence
between socket reads, so a fast stream is not a bound. These tests refuse that
body before the process retains it.
"""

from __future__ import annotations

import gzip
import json
import socket
import tracemalloc
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Lock, Thread
from time import monotonic

from hue_sdk import Hue, Project, ProjectValidationError
from hue_sdk.evals import EvaluationClient, TraceEvidence, run_experiment

KEY = "synthetic-project-key"
TRACE_ID = "a" * 32
# A project document is a few short strings. The peer offers several mebibytes.
OFFERED_BYTES = 8 * 1024 * 1024
# Far below the offer, and above a small document plus socket buffering.
RETAINED_BYTES = 1024 * 1024
PROJECT = {
    "id": "proj_synthetic",
    "name": "Synthetic",
    "slug": "synthetic",
    "organizationId": "org_synthetic",
}


class _Offer:
    def __init__(self, body: bytes, *, status: int = 200, headers: dict[str, str] | None = None):
        self.body = body
        self.status = status
        self.headers = headers or {}
        self.accepted = 0
        self.done = Event()


class _Origin:
    """Loopback stand-in for the configured Hue origin. One scripted body per request."""

    def __init__(self, offers: list[_Offer]):
        self.offers = offers
        self.paths: list[str] = []
        self._index = 0
        self._lock = Lock()
        origin = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self):
                offer = origin._take(self.path)
                self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 8192)
                try:
                    self._send(offer)
                finally:
                    offer.done.set()
                    self.close_connection = True

            def _send(self, offer: _Offer) -> None:
                self.send_response(offer.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(offer.body)))
                self.send_header("Connection", "close")
                for name, value in offer.headers.items():
                    self.send_header(name, value)
                self.end_headers()
                view = memoryview(offer.body)
                try:
                    for start in range(0, len(view), 4096):
                        block = view[start : start + 4096]
                        self.wfile.write(block)
                        self.wfile.flush()
                        offer.accepted += len(block)
                except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
                    return

            def log_message(self, *_args):
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.timeout = 5
        self.thread = Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        self.thread.start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server.server_port}"

    def _take(self, path: str) -> _Offer:
        with self._lock:
            self.paths.append(path.split("?", 1)[0])
            index = self._index
            self._index += 1
        if index >= len(self.offers):
            raise AssertionError(f"unexpected request {path}")
        return self.offers[index]

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


def _plain_offer(*, status: int = 200) -> _Offer:
    return _Offer(b"x" * OFFERED_BYTES, status=status)


def _gzip_offer() -> _Offer:
    return _Offer(
        gzip.compress(b"x" * OFFERED_BYTES, compresslevel=1),
        headers={"Content-Encoding": "gzip"},
    )


def _project_offer() -> _Offer:
    return _Offer(json.dumps(PROJECT).encode())


def _missing_trace_offer() -> _Offer:
    return _Offer(json.dumps({"code": "TRACE_NOT_FOUND"}).encode(), status=404)


def _hue(url: str, *, timeout: float = 5) -> Hue:
    return Hue(url, KEY, capture_content=False, export_timeout_seconds=timeout)


def _peak_while(action) -> tuple[object, int]:
    tracemalloc.start()
    try:
        try:
            result = action()
        except ProjectValidationError as error:
            result = error
        current, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    del current
    return result, peak


def _assert_retained(offer: _Offer, result: object, peak: int) -> None:
    assert offer.done.wait(5)
    assert isinstance(result, ProjectValidationError)
    assert peak < RETAINED_BYTES
    # Wire bytes the process accepted. A gzip member is small; its expanded
    # size is the peak above. A plain body is large on the wire too.
    if len(offer.body) > RETAINED_BYTES:
        assert offer.accepted < RETAINED_BYTES


def test_project_document_is_accepted():
    origin = _Origin([_project_offer()])
    try:
        project = _hue(origin.url).validate_project()
    finally:
        origin.close()
    assert isinstance(project, Project)
    assert project.id == PROJECT["id"]
    assert project.organization_id == PROJECT["organizationId"]
    assert origin.paths == ["/api/v1/projects/current"]


def test_fast_oversized_project_response_is_not_retained():
    """A fast multi-mebibyte body finishes inside the read timeout and is still refused."""
    offer = _plain_offer()
    origin = _Origin([offer])
    started = monotonic()
    try:
        result, peak = _peak_while(lambda: _hue(origin.url, timeout=0.5).validate_project())
    finally:
        origin.close()
    assert monotonic() - started < 0.5
    _assert_retained(offer, result, peak)


def test_gzip_project_response_is_bounded_after_decompression():
    offer = _gzip_offer()
    origin = _Origin([offer])
    try:
        result, peak = _peak_while(lambda: _hue(origin.url).validate_project())
    finally:
        origin.close()
    assert len(offer.body) < RETAINED_BYTES  # the attack is expansion, not the wire size
    _assert_retained(offer, result, peak)


def test_oversized_project_error_body_is_not_retained():
    offer = _plain_offer(status=500)
    origin = _Origin([offer])
    try:
        result, peak = _peak_while(lambda: _hue(origin.url).validate_project())
    finally:
        origin.close()
    _assert_retained(offer, result, peak)


def test_missing_trace_lookup_does_not_retain_an_oversized_project_body():
    offer = _plain_offer()
    origin = _Origin([_missing_trace_offer(), offer])
    hue = _hue(origin.url)

    def lookup():
        # Short caller budget: once the receipt is missing, the client loads the project.
        # The read can finish after that budget; keep tracing until the peer is done.
        result = hue.verify_trace(TRACE_ID, timeout_millis=50)
        assert offer.done.wait(5)
        return result

    try:
        result, peak = _peak_while(lookup)
    finally:
        hue.shutdown()
        origin.close()
    assert result.verified is False and result.project is None
    assert "/api/v1/projects/current" in origin.paths
    assert peak < RETAINED_BYTES
    assert offer.accepted < RETAINED_BYTES


def test_experiment_startup_does_not_retain_an_oversized_project_body(tmp_path):
    offer = _plain_offer()
    # The evaluation client reads this endpoint first, under its own cap, then
    # startup checks the telemetry project. The second answer is the one with no cap.
    origin = _Origin([_project_offer(), offer])
    client = EvaluationClient(origin.url, KEY, timeout_seconds=5, max_attempts=1)
    hue = _hue(origin.url)
    called: list[str] = []
    checkpoint = tmp_path / "checkpoint"

    def target(_inputs, _context):
        called.append("target")
        return None

    def start():
        return run_experiment(
            client=client,
            hue=hue,
            experiment_id="exp_synthetic",
            target=target,
            checkpoint_directory=checkpoint,
            persist_result_content=False,
            trace_evidence=TraceEvidence("omit", reason="synthetic"),
        )

    try:
        result, peak = _peak_while(start)
    finally:
        hue.shutdown()
        origin.close()
    assert isinstance(result, ProjectValidationError)
    assert peak < RETAINED_BYTES
    assert offer.accepted < RETAINED_BYTES
    assert called == []
    assert not checkpoint.exists()
