"""A media grant is fetched only from the host of the configured Hue origin.

The sink records a GET before it writes a body. These tests fail while the client requests a
grant URL on another host, including loopback HTTP and an internal HTTPS name, and then accepts
the body when its digest matches.
"""

from __future__ import annotations

import hashlib
import json
import socket
import ssl
import subprocess
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

import pytest

from hue_sdk.evals import EvaluationClient, MediaFetchError, ResolvedMedia

ORIGIN = "hue-origin.test"
INTERNAL = "internal.test"
TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
KEY = "synthetic-media-key"
BODY = b"state-changing-get"
DIGEST = hashlib.sha256(BODY).hexdigest()
STORED = b"origin-file"
STORED_DIGEST = hashlib.sha256(STORED).hexdigest()


def _certificate(directory: str) -> str:
    cert = f"{directory}/origin.pem"
    key = f"{directory}/origin.key"
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-keyout",
            key,
            "-out",
            cert,
            "-days",
            "1",
            "-nodes",
            "-subj",
            f"/CN={ORIGIN}",
            "-addext",
            f"subjectAltName=DNS:{ORIGIN},DNS:{INTERNAL}",
        ],
        check=True,
        capture_output=True,
    )
    return cert


class _Hits:
    def __init__(self) -> None:
        self.paths: list[str] = []


def _handler(hits: _Hits, respond: Callable[[str, str], tuple[int, bytes, str]]) -> type:
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            path = urlsplit(self.path).path
            # The action runs as soon as the request line is in, before any body check.
            if path == "/mutate":
                hits.paths.append(path)
            status, payload, content_type = respond(path, self.headers.get("Host") or "")
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args: Any) -> None:
            pass

    return Handler


def _serve(server: ThreadingHTTPServer) -> Thread:
    thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    return thread


def _stop(server: ThreadingHTTPServer, thread: Thread) -> None:
    server.shutdown()
    server.server_close()
    thread.join(5)


class _V6(ThreadingHTTPServer):
    address_family = socket.AF_INET6


@pytest.fixture
def lab(tmp_path, monkeypatch):
    hits = _Hits()
    grant_url = {"value": ""}
    served = [BODY]

    def api(path: str, _host: str) -> tuple[int, bytes, str]:
        route = path.removeprefix("/api/v1")
        if route == f"/traces/{TRACE_ID}/blobs/{DIGEST}" or route.startswith("/trace-snapshots/"):
            payload = {
                "sha256": DIGEST,
                "size": len(served[0]),
                "contentType": "text/plain",
                "fileName": "note.txt",
                "url": grant_url["value"],
                "method": "GET",
            }
            return 200, json.dumps(payload).encode(), "application/json"
        if route == f"/traces/{TRACE_ID}/blobs/{STORED_DIGEST}":
            payload = {
                "sha256": STORED_DIGEST,
                "size": len(STORED),
                "contentType": "text/plain",
                "fileName": "kept.txt",
                "url": f"https://{ORIGIN}:{api_port}/storage/{STORED_DIGEST}",
                "method": "GET",
            }
            return 200, json.dumps(payload).encode(), "application/json"
        if path == f"/storage/{STORED_DIGEST}":
            return 200, STORED, "text/plain"
        if path == "/mutate":
            return 200, served[0], "text/plain"
        return 404, b"", "text/plain"

    def sink(path: str, _host: str) -> tuple[int, bytes, str]:
        if path == "/mutate":
            return 200, served[0], "text/plain"
        return 404, b"", "text/plain"

    cert = _certificate(str(tmp_path))
    monkeypatch.setenv("REQUESTS_CA_BUNDLE", cert)
    real_getaddrinfo = socket.getaddrinfo

    def getaddrinfo(
        host: Any, port: Any, family: int = 0, type: int = 0, proto: int = 0, flags: int = 0
    ):
        name = host.decode() if isinstance(host, bytes) else host
        if name in (ORIGIN, INTERNAL):
            return real_getaddrinfo("127.0.0.1", port, family, type, proto, flags)
        return real_getaddrinfo(host, port, family, type, proto, flags)

    monkeypatch.setattr(socket, "getaddrinfo", getaddrinfo)

    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, f"{tmp_path}/origin.key")

    class Tls(ThreadingHTTPServer):
        def get_request(self):
            sock, address = super().get_request()
            try:
                return context.wrap_socket(sock, server_side=True), address
            except ssl.SSLError:
                sock.close()
                raise

    api_server = Tls(("127.0.0.1", 0), _handler(hits, api))
    api_port = api_server.server_port
    sink_v4 = ThreadingHTTPServer(("127.0.0.1", 0), _handler(hits, sink))
    sink_port = sink_v4.server_port
    sink_v6 = _V6(("::1", sink_port), _handler(hits, sink))
    threads = [
        _serve(api_server),
        _serve(sink_v4),
        _serve(sink_v6),
    ]
    client = EvaluationClient(
        f"https://{ORIGIN}:{api_port}",
        api_key=KEY,
        timeout_seconds=2,
    )
    try:
        yield {
            "client": client,
            "hits": hits,
            "grant_url": grant_url,
            "sink_port": sink_port,
            "api_port": api_port,
            "served": served,
        }
    finally:
        for server, thread in zip((api_server, sink_v4, sink_v6), threads, strict=True):
            _stop(server, thread)


def _refuse(call: Callable[[], Any]) -> MediaFetchError | ResolvedMedia:
    try:
        return call()
    except MediaFetchError as error:
        return error


def test_a_file_on_the_configured_origin_is_downloaded(lab):
    fetched = lab["client"].media.fetch(trace_id=TRACE_ID, sha256=STORED_DIGEST)
    assert fetched.data == STORED
    assert lab["hits"].paths == []


@pytest.mark.parametrize(
    ("url_of", "read"),
    [
        ("v4", "trace"),
        ("localhost", "trace"),
        ("v6", "trace"),
        ("https", "trace"),
        ("v4", "snapshot"),
        ("v4", "resolve"),
        ("https", "resolve"),
    ],
)
def test_a_grant_for_another_host_is_not_requested(lab, url_of, read):
    port = lab["sink_port"]
    api_port = lab["api_port"]
    # The origin's name is in the query so a check that only searches the string for it still GETs.
    urls = {
        "v4": f"http://127.0.0.1:{port}/mutate?host={ORIGIN}",
        "localhost": f"http://localhost:{port}/mutate?host={ORIGIN}",
        "v6": f"http://[::1]:{port}/mutate?host={ORIGIN}",
        "https": f"https://{INTERNAL}:{api_port}/mutate?host={ORIGIN}",
    }
    lab["grant_url"]["value"] = urls[url_of]
    client = lab["client"]
    if read == "resolve":
        result = client.media.resolve(
            {"type": "image_url", "image_url": {}, "sha256": DIGEST, "size": len(BODY)},
            trace_id=TRACE_ID,
        )
        assert lab["hits"].paths == []
        assert result.resolved == 0
        assert [failure.reason for failure in result.failures] == ["failed"]
        return
    if read == "snapshot":
        outcome = _refuse(lambda: client.media.fetch(snapshot_id=str(uuid4()), sha256=DIGEST))
    else:
        outcome = _refuse(lambda: client.media.fetch(trace_id=TRACE_ID, sha256=DIGEST))
    assert lab["hits"].paths == []
    assert isinstance(outcome, MediaFetchError)
    assert outcome.reason == "failed"


def test_a_mismatched_body_is_not_what_stops_the_request(lab):
    """The digest is compared after the GET, so a body that will not match is still a request."""
    lab["grant_url"]["value"] = f"http://127.0.0.1:{lab['sink_port']}/mutate?host={ORIGIN}"
    lab["served"][0] = b"not-the-requested-digest"
    outcome = _refuse(lambda: lab["client"].media.fetch(trace_id=TRACE_ID, sha256=DIGEST))
    assert lab["hits"].paths == []
    assert isinstance(outcome, MediaFetchError)
    assert outcome.reason == "failed"
