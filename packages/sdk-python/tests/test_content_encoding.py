"""API clients refuse a response encoding urllib3 cannot decode within each read.

With Brotli installed, urllib3 can decode a whole ``br`` body before the first chunk
reaches a client's size cap. Each test answers the configured origin, or a storage URL
it names, with 14 Brotli bytes that expand to 16 MiB: above every cap on these reads
(at most 4.5 MiB) and above ``BOUND``.
"""

from __future__ import annotations

import hashlib
import json
import tracemalloc
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock, Thread
from typing import Any

import urllib3.util.request

from hue_sdk._blobs import BlobUploader
from hue_sdk.evals import EvaluationClient
from hue_sdk.managed import ManagedTargetHandler, ManagedTargetResult
from hue_sdk.world import WorldClient

KEY = "synthetic-key"
TRACE_ID = "ab" * 16
DIGEST = "cd" * 32
RUN_ID = "00000000-0000-4000-8000-0000000000a1"
ARTIFACT_ID = "00000000-0000-4000-8000-0000000000b2"
EXECUTION_ID = "00000000-0000-4000-8000-0000000000c3"
BOUND = 8 * 1024 * 1024
BROTLI_16_MIB = bytes.fromhex("cfffff7ff82700e2b14020f7fe7f")


class _Origin:
    """Loopback stand-in for the configured Hue origin and a storage host it names."""

    def __init__(self) -> None:
        self._offers: list[tuple[int, bytes, dict[str, str]]] = []
        self.accept_encodings: list[str | None] = []
        self._lock = Lock()
        origin = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self) -> None:
                self._reply()

            def do_POST(self) -> None:
                self._reply()

            def _reply(self) -> None:
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                status, body, headers = origin._take(self.headers.get("Accept-Encoding"))
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                try:
                    self.wfile.write(body)
                except OSError:
                    return

            def log_message(self, *_args: object) -> None:
                return

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = Thread(
            target=self._server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        self._thread.start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self._server.server_port}"

    def offer(self, body: bytes, *, status: int = 200, **headers: str) -> None:
        with self._lock:
            self._offers.append((status, body, {"Content-Type": "application/json", **headers}))

    def brotli(self, *, status: int = 200, **headers: str) -> None:
        self.offer(BROTLI_16_MIB, status=status, **{"Content-Encoding": "br", **headers})

    def _take(self, accept_encoding: str | None) -> tuple[int, bytes, dict[str, str]]:
        with self._lock:
            self.accept_encodings.append(accept_encoding)
            # A client may retry a refused reply; the origin answers it with nothing.
            return self._offers.pop(0) if self._offers else (503, b"", {})

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


def _bounded(origin: _Origin, action: Callable[[], Any]) -> None:
    # Without Brotli support in urllib3 these tests would pass vacuously.
    assert "br" in urllib3.util.request.ACCEPT_ENCODING
    tracemalloc.start()
    try:
        try:
            action()
        except Exception:
            pass
        _current, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
        origin.close()
    assert peak < BOUND
    assert origin.accept_encodings
    assert set(origin.accept_encodings) == {"gzip, deflate"}


def test_evaluation_api_read_refuses_brotli():
    origin = _Origin()
    origin.brotli()
    client = EvaluationClient(origin.url, KEY, timeout_seconds=5, max_attempts=1)
    _bounded(origin, client.check_connection)


def test_artifact_download_refuses_brotli():
    origin = _Origin()
    origin.brotli()
    client = EvaluationClient(origin.url, KEY, timeout_seconds=5, max_attempts=1)
    _bounded(origin, lambda: client.download_artifact(ARTIFACT_ID, max_bytes=1_000_000))


def test_media_grant_refuses_brotli():
    origin = _Origin()
    origin.brotli()
    client = EvaluationClient(origin.url, KEY, timeout_seconds=5, max_attempts=1)
    _bounded(origin, lambda: client.media.fetch(sha256=DIGEST, trace_id=TRACE_ID, max_bytes=1024))


def test_media_file_refuses_brotli():
    origin = _Origin()
    grant = {"sha256": DIGEST, "url": f"{origin.url}/object", "size": 1_000_000}
    origin.offer(json.dumps(grant).encode())
    origin.brotli(**{"Content-Type": "application/octet-stream"})
    client = EvaluationClient(origin.url, KEY, timeout_seconds=5, max_attempts=1)
    _bounded(
        origin,
        lambda: client.media.fetch(sha256=DIGEST, trace_id=TRACE_ID, max_bytes=1_000_000),
    )


def test_world_read_refuses_brotli():
    origin = _Origin()
    origin.brotli()
    client = WorldClient(origin.url, KEY, timeout_seconds=5, max_attempts=1)
    _bounded(origin, lambda: client.get_run(RUN_ID))


def test_world_preparation_body_refuses_brotli():
    origin = _Origin()
    origin.brotli(status=503, **{"X-Hue-Diagnostic": "world_preparing"})
    client = WorldClient(origin.url, KEY, timeout_seconds=5, max_attempts=1)
    _bounded(origin, lambda: client.get_run(RUN_ID))


def test_managed_claim_refuses_brotli():
    origin = _Origin()
    origin.brotli()
    handler = ManagedTargetHandler(
        machine_credential="synthetic-machine",
        base_url=origin.url,
        target=lambda _context: ManagedTargetResult(output=None),
        flush_telemetry=lambda: None,
        max_execution_millis=5_000,
    )
    deadline = (datetime.now(timezone.utc) + timedelta(seconds=60)).isoformat(
        timespec="milliseconds"
    )
    invocation = {
        "protocolVersion": 1,
        "executionId": EXECUTION_ID,
        "attempt": 1,
        "input": {"query": "synthetic"},
        "config": {},
        "inputFiles": [],
        "deadline": deadline.replace("+00:00", "Z"),
        "traceparent": f"00-{TRACE_ID}-1234567890abcdef-01",
    }
    headers = {
        "Authorization": "Bearer synthetic-machine",
        "X-Hue-Invocation-Token": "synthetic-scoped-token",
    }
    _bounded(origin, lambda: handler.handle(invocation, headers))


def test_blob_reservation_refuses_brotli():
    origin = _Origin()
    origin.brotli()
    uploader = BlobUploader(origin.url, {"Authorization": f"Bearer {KEY}"}, 5)
    value = b"x"
    digest = (hashlib.sha256(value).hexdigest(), len(value))
    _bounded(origin, lambda: uploader.store(TRACE_ID, "message", value, "text/plain", digest))
