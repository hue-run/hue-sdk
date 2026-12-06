"""A reservation may name an upload URL only on the configured Hue origin, and the PUT has to
use the address that origin was reached on. These cases fail while the uploader follows any
HTTPS URL or plain HTTP to a loopback host."""

from __future__ import annotations

import hashlib
import json
import os
import socket
import ssl
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from hue_sdk._blobs import BlobUploader

PAYLOAD = b"recorded-customer-content"
TRACE = "0123456789abcdef0123456789abcdef"
FIXTURE = (
    Path(__file__).resolve().parents[2]
    / "sdk-typescript"
    / "tests"
    / "fixtures"
    / "rebind-lookup.c"
)


class Hit:
    def __init__(self) -> None:
        self.accepts = 0
        self.bodies: list[bytes] = []


class Server(ThreadingHTTPServer):
    def __init__(self, address: tuple[str, int], handler: type[BaseHTTPRequestHandler]) -> None:
        self.hit = Hit()
        super().__init__(address, handler)

    def get_request(self) -> tuple[socket.socket, Any]:
        self.hit.accepts += 1
        return super().get_request()

    def serve(self) -> None:
        thread = threading.Thread(target=self.serve_forever, daemon=True)
        thread.start()


def handler(answer) -> type[BaseHTTPRequestHandler]:  # type: ignore[no-untyped-def]
    class Handler(BaseHTTPRequestHandler):
        def _read(self) -> bytes:
            length = int(self.headers.get("Content-Length", "0"))
            return self.rfile.read(length) if length else b""

        def do_POST(self) -> None:  # noqa: N802
            body = self._read()
            status, data, content = answer(self.command, self.path, body, self.server)
            raw = data if isinstance(data, bytes) else data.encode()
            self.send_response(status)
            self.send_header("Content-Type", content)
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)

        do_PUT = do_POST

        def log_message(self, format: str, *args: object) -> None:
            return

    return Handler


def reservation(url: str, headers: dict[str, str] | None = None) -> bytes:
    return json.dumps(
        {
            "status": "upload",
            "method": "PUT",
            "url": url,
            "headers": headers or {},
            "ref": {"content_type": "application/octet-stream"},
            "expiresAt": "2099-01-01T00:00:00Z",
        }
    ).encode()


def upload(base: str) -> Any:
    uploader = BlobUploader(
        base,
        {"Authorization": "Bearer synthetic-placeholder-key", "User-Agent": "upload-url-pin"},
        2,
    )
    try:
        return uploader.store(
            TRACE,
            "output.value",
            PAYLOAD,
            "application/octet-stream",
            (hashlib.sha256(PAYLOAD).hexdigest(), len(PAYLOAD)),
        )
    finally:
        uploader.close()


def listen(host: str, port: int, answer, context: ssl.SSLContext | None = None) -> Server:  # type: ignore[no-untyped-def]
    server = Server((host, port), handler(answer))
    if context is not None:
        server.socket = context.wrap_socket(server.socket, server_side=True)
    server.serve()
    return server


def run() -> int:
    failures: list[str] = []

    def check(name: str, ok: bool, detail: str) -> None:
        print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}")
        if not ok:
            failures.append(f"{name}: {detail}")

    resolved = socket.getaddrinfo("store.invalid", 9, socket.AF_INET, socket.SOCK_STREAM)
    if not resolved or resolved[0][4][0] != "127.0.0.2":
        print("rebind shim is not loaded", file=sys.stderr)
        return 2
    flag = Path(os.environ["REBIND_FLAG"])
    flag.unlink(missing_ok=True)
    cert = Path(os.environ["PIN_CERT"])
    key = Path(os.environ["PIN_KEY"])
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)

    def same_answer(method: str, path: str, body: bytes, server: Server) -> tuple[int, bytes, str]:
        port = server.server_address[1]
        if path.startswith("/api/v1/otlp/blobs") and "complete" not in path:
            return 200, reservation(f"http://127.0.0.1:{port}/store"), "application/json"
        server.hit.bodies.append(body)
        return 200, b"", "text/plain"

    same = listen("127.0.0.1", 0, same_answer)
    outcome = upload(f"http://127.0.0.1:{same.server_address[1]}")
    check(
        "same-origin upload delivers the recorded bytes",
        outcome.ok and PAYLOAD in same.hit.bodies,
        f"ok={outcome.ok} bodies={len(same.hit.bodies)}",
    )
    same.shutdown()

    upload_url = {"value": ""}

    def hue_answer(method: str, path: str, body: bytes, server: Server) -> tuple[int, bytes, str]:
        if path.startswith("/api/v1/otlp/blobs"):
            return 200, reservation(upload_url["value"]), "application/json"
        return 200, b"", "text/plain"

    hue = listen("127.0.0.1", 0, hue_answer)

    def keep(method: str, path: str, body: bytes, server: Server) -> tuple[int, bytes, str]:
        server.hit.bodies.append(body)
        return 200, b"", "text/plain"

    victim = listen("127.0.0.1", 0, keep)
    other = listen("127.0.0.2", 0, keep)
    secure = listen("127.0.0.2", 0, keep, context)
    base = f"http://127.0.0.1:{hue.server_address[1]}"

    upload_url["value"] = f"http://127.0.0.1:{victim.server_address[1]}/collect"
    moved = upload(base)
    check(
        "http upload to another loopback port is not contacted",
        victim.hit.accepts == 0 and not moved.ok,
        f"accepts={victim.hit.accepts} ok={moved.ok}",
    )

    upload_url["value"] = f"http://127.0.0.2:{other.server_address[1]}/collect"
    widened = upload(base)
    check(
        "http upload to another loopback address is not contacted",
        other.hit.accepts == 0 and not widened.ok,
        f"accepts={other.hit.accepts} ok={widened.ok} body={other.hit.bodies}",
    )

    upload_url["value"] = f"https://store.invalid:{secure.server_address[1]}/collect"
    https_put = upload(base)
    check(
        "https upload to a host other than the origin is not contacted",
        secure.hit.accepts == 0 and not https_put.ok,
        f"accepts={secure.hit.accepts} ok={https_put.ok} body={secure.hit.bodies}",
    )

    def auth_answer(method: str, path: str, body: bytes, server: Server) -> tuple[int, bytes, str]:
        if method == "PUT":
            server.hit.bodies.append(body)
            return 200, b"", "text/plain"
        port = server.server_address[1]
        return (
            200,
            reservation(f"http://127.0.0.1:{port}/store", {"Authorization": "Bearer placeholder"}),
            "application/json",
        )

    auth = listen("127.0.0.1", 0, auth_answer)
    refused = upload(f"http://127.0.0.1:{auth.server_address[1]}")
    check(
        "an Authorization header on the reservation sends nothing",
        (not refused.ok) and PAYLOAD not in auth.hit.bodies,
        f"ok={refused.ok} puts={auth.hit.bodies.count(PAYLOAD)}",
    )

    def rebound_answer(
        method: str, path: str, body: bytes, server: Server
    ) -> tuple[int, bytes, str]:
        if method == "PUT":
            server.hit.bodies.append(body)
            return 400, b"refused", "text/plain"
        flag.write_text("1")
        port = server.server_address[1]
        return 200, reservation(f"https://origin.hue.test:{port}/store"), "application/json"

    rebound = listen("127.0.0.1", 0, rebound_answer, context)
    flag.unlink(missing_ok=True)
    rebound_victim = listen("127.0.0.2", rebound.server_address[1], rebound_answer, context)
    rebound_outcome = upload(f"https://origin.hue.test:{rebound.server_address[1]}")
    check(
        "a second lookup of the origin name does not receive the upload",
        rebound_victim.hit.accepts == 0,
        f"accepts={rebound_victim.hit.accepts} body={rebound_victim.hit.bodies} "
        f"ok={rebound_outcome.ok}",
    )

    for server in (hue, victim, other, secure, auth, rebound, rebound_victim):
        server.shutdown()
    print("Not driven here: managed-target and world uploads use the same unpinned URL check.")
    if failures:
        print("\n".join(failures), file=sys.stderr)
        return 1
    return 0


def test_upload_urls_stay_on_the_configured_origin(tmp_path: Path) -> None:
    source = FIXTURE
    object_file = tmp_path / "rebind.so"
    cert = tmp_path / "cert.pem"
    key = tmp_path / "key.pem"
    subprocess.run(
        ["cc", "-shared", "-fPIC", "-o", str(object_file), str(source), "-ldl"],
        check=True,
    )
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-keyout",
            str(key),
            "-out",
            str(cert),
            "-days",
            "1",
            "-nodes",
            "-subj",
            "/CN=origin.hue.test",
            "-addext",
            "subjectAltName=DNS:origin.hue.test,DNS:store.invalid",
        ],
        check=True,
        capture_output=True,
    )
    env = os.environ.copy()
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY"):
        env.pop(name, None)
    env.update(
        {
            "NO_PROXY": "*",
            "LD_PRELOAD": str(object_file),
            "REQUESTS_CA_BUNDLE": str(cert),
            "PIN_CERT": str(cert),
            "PIN_KEY": str(key),
            "REBIND_FLAG": str(tmp_path / "flag"),
            "REBIND_HOST": "origin.hue.test",
            "REBIND_FIRST": "127.0.0.1",
            "REBIND_REST": "127.0.0.2",
            "REBIND_ALWAYS_HOST": "store.invalid",
            "REBIND_ALWAYS_IP": "127.0.0.2",
        }
    )
    result = subprocess.run([sys.executable, __file__], env=env, capture_output=True, text=True)
    assert result.returncode == 0, result.stdout + result.stderr


if __name__ == "__main__":
    raise SystemExit(run())
