"""Project bearer must survive a netrc file the process can read.

requests trusts NETRC or ~/.netrc whenever the caller omits auth. A machine
entry for the Hue host, or a default entry, is applied as HTTP basic auth and
replaces Authorization. These tests fail until each call that sends the
project bearer passes the no-op auth guard (or turns environment trust off).
"""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock, Thread

import pytest

from hue_sdk import Hue, TraceVerificationError, __version__
from hue_sdk.evals import EvaluationClient, MediaFetchError
from hue_sdk.receipts import verify_trace
from hue_sdk.world import WorldClient

PROJECT_KEY = "synthetic-project-key"
BEARER = f"Bearer {PROJECT_KEY}"
NETRC_USER = "synthetic-netrc-user"
NETRC_PASSWORD = "synthetic-netrc-password"
RUN_ID = "00000000-0000-4000-8000-000000000001"
TRACE_ID = "ab" * 16
DIGEST = "cd" * 32
PROJECT = (
    b'{"id":"synthetic-id","name":"synthetic-name",'
    b'"slug":"synthetic-slug","organizationId":"synthetic-org"}'
)

_PROXY_VARS = (
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
)


class _Recorder(ThreadingHTTPServer):
    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), _Handler)
        self.calls: list[tuple[str, str, str | None]] = []


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self) -> None:
        self._record()

    def do_POST(self) -> None:
        self._record()

    def do_PUT(self) -> None:
        self._record()

    def do_PATCH(self) -> None:
        self._record()

    def _record(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        server = self.server
        assert isinstance(server, _Recorder)
        server.calls.append((self.command, self.path, self.headers.get("Authorization")))
        if self.path.startswith("/api/v1/traces/") and self.path.endswith("/receipt"):
            body, status = b"", 401
        elif self.path == "/api/v1/projects/current":
            body, status = PROJECT, 200
        else:
            body, status = b"{}", 200
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        return


@pytest.fixture
def api():
    server = _Recorder()
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    origin = f"http://{host}:{port}"
    try:
        yield server, origin
    finally:
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()


def _isolate_env(monkeypatch: pytest.MonkeyPatch, home: str) -> None:
    monkeypatch.setenv("HOME", home)
    monkeypatch.delenv("NETRC", raising=False)
    for name in _PROXY_VARS:
        monkeypatch.delenv(name, raising=False)


def _netrc_env(monkeypatch: pytest.MonkeyPatch, tmp_path, text: str) -> None:
    home = tmp_path / "home"
    home.mkdir()
    _isolate_env(monkeypatch, str(home))
    path = tmp_path / "netrc"
    path.write_text(text)
    monkeypatch.setenv("NETRC", str(path))


def _netrc_home(monkeypatch: pytest.MonkeyPatch, tmp_path, text: str) -> None:
    home = tmp_path / "home"
    home.mkdir()
    _isolate_env(monkeypatch, str(home))
    (home / ".netrc").write_text(text)


def _default_entry() -> str:
    return f"default login {NETRC_USER} password {NETRC_PASSWORD}\n"


def _host_entry() -> str:
    return f"machine 127.0.0.1 login {NETRC_USER} password {NETRC_PASSWORD}\n"


def _assert_bearer(calls: list[tuple[str, str, str | None]], fragment: str) -> None:
    matched = [authorization for _, path, authorization in calls if fragment in path]
    assert matched, calls
    assert all(authorization == BEARER for authorization in matched)


def test_evaluation_get_keeps_bearer_when_netrc_env_has_default_entry(api, monkeypatch, tmp_path):
    server, origin = api
    _netrc_env(monkeypatch, tmp_path, _default_entry())
    EvaluationClient(origin, api_key=PROJECT_KEY, max_attempts=1).check_connection()
    _assert_bearer(server.calls, "/api/v1/projects/current")


def test_evaluation_post_keeps_bearer_when_home_netrc_matches_host(api, monkeypatch, tmp_path):
    server, origin = api
    _netrc_home(monkeypatch, tmp_path, _host_entry())
    EvaluationClient(origin, api_key=PROJECT_KEY, max_attempts=1).create_dataset(
        name="synthetic-name", slug="synthetic-slug"
    )
    _assert_bearer(server.calls, "/api/v1/datasets")


def test_artifact_download_keeps_bearer_when_netrc_env_has_default_entry(
    api, monkeypatch, tmp_path
):
    server, origin = api
    _netrc_env(monkeypatch, tmp_path, _default_entry())
    EvaluationClient(origin, api_key=PROJECT_KEY, max_attempts=1).download_artifact(RUN_ID)
    _assert_bearer(server.calls, f"/api/v1/artifacts/{RUN_ID}/download")


def test_media_grant_keeps_bearer_when_home_netrc_matches_host(api, monkeypatch, tmp_path):
    server, origin = api
    _netrc_home(monkeypatch, tmp_path, _host_entry())
    client = EvaluationClient(origin, api_key=PROJECT_KEY, max_attempts=1)
    with pytest.raises(MediaFetchError):
        client.media.fetch(sha256=DIGEST, trace_id=TRACE_ID)
    _assert_bearer(server.calls, f"/api/v1/traces/{TRACE_ID}/blobs/{DIGEST}")


def test_world_read_keeps_bearer_when_netrc_env_has_default_entry(api, monkeypatch, tmp_path):
    server, origin = api
    _netrc_env(monkeypatch, tmp_path, _default_entry())
    WorldClient(origin, api_key=PROJECT_KEY, max_attempts=1, timeout_seconds=2).get_run(RUN_ID)
    _assert_bearer(server.calls, f"/api/v1/instances/{RUN_ID}")


def test_project_validation_keeps_bearer_when_home_netrc_matches_host(api, monkeypatch, tmp_path):
    server, origin = api
    _netrc_home(monkeypatch, tmp_path, _host_entry())
    with Hue(
        origin,
        api_key=PROJECT_KEY,
        capture_content=False,
        capture_http=False,
        export_timeout_seconds=2,
    ) as hue:
        hue.validate_project()
    _assert_bearer(server.calls, "/api/v1/projects/current")


def test_trace_receipt_keeps_bearer_when_netrc_env_has_default_entry(api, monkeypatch, tmp_path):
    server, origin = api
    _netrc_env(monkeypatch, tmp_path, _default_entry())
    with pytest.raises(TraceVerificationError):
        verify_trace(
            origin,
            {"Authorization": BEARER},
            TRACE_ID,
            expected_span_ids=None,
            required_fields=None,
            timeout_millis=1000,
            request_timeout=1,
            poll_lock=Lock(),
        )
    _assert_bearer(server.calls, f"/api/v1/traces/{TRACE_ID}/receipt")


def test_otlp_export_keeps_bearer_when_home_netrc_matches_host(api, monkeypatch, tmp_path):
    server, origin = api
    _netrc_home(monkeypatch, tmp_path, _host_entry())
    with Hue(
        origin,
        api_key=PROJECT_KEY,
        capture_content=False,
        capture_http=False,
        export_timeout_seconds=2,
    ) as hue:
        with hue.span("synthetic-span"):
            pass
        hue.logger_provider.get_logger("hue-run", __version__).emit(body="synthetic-log")
        hue.force_flush(timeout_millis=3000)
    _assert_bearer(server.calls, "/api/v1/otlp/")
