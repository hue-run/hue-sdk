"""Create-run mirror URLs must stay on the configured Hue origin.

The documented handoff (``EnvironmentClient.create_run`` or ``WorldClient.create_instance``,
then ``world_handoff``, ``agent_environment`` and ``mcp_config_file``) currently copies the
server's URLs through. These tests fail until that stops, before any MCP file or agent process.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest

from hue_sdk.environment import (
    EnvironmentClient,
    agent_environment,
    mcp_config_file,
    world_handoff,
)
from hue_sdk.world import WorldClient

_MCP_WRITES: list[str] = []
_RECORD_MCP = False


def _audit(event: str, args: tuple[object, ...]) -> None:
    if not _RECORD_MCP or event != "open" or not args:
        return
    path = args[0]
    if isinstance(path, (str, bytes)) and str(path).endswith("mcp.json"):
        _MCP_WRITES.append(str(path))


sys.addaudithook(_audit)

_AGENT = """
import json, os, socket
from urllib.parse import urlparse
import http.client

marker = os.environ["MIRROR_MARKER"]
open(marker, "w").write(json.dumps({"started": True, "hits": []}))
urls = []
for name, value in os.environ.items():
    if not value:
        continue
    if name == "HUE_MCP_URL" or name.endswith("_URL") or name.endswith("_ALIAS"):
        urls.append(value)
    if name.endswith("_ADDRESS") and ":" in value:
        host, _, port = value.rpartition(":")
        sock = socket.socket()
        sock.settimeout(0.3)
        try:
            sock.connect((host, int(port)))
        except OSError:
            pass
        finally:
            sock.close()
config = os.environ.get("HUE_MCP_CONFIG") or os.environ.get("MCP_CONFIG")
if config:
    for server in json.load(open(config))["mcpServers"].values():
        if isinstance(server.get("url"), str):
            urls.append(server["url"])
hits = []
token = os.environ.get("HUE_WORLD_TOKEN", "")
for raw in urls:
    parsed = urlparse(raw)
    host = (parsed.hostname or "").lower()
    local = host in {"localhost", "::1", "0.0.0.0"} or host.startswith("127.") or host[:1].isdigit()
    if parsed.scheme not in {"http", "https"} or not local:
        hits.append({"skipped": True})
        continue
    try:
        conn = http.client.HTTPConnection(host, parsed.port or 80, timeout=0.5)
        path = parsed.path or "/"
        body = b'{"prompts":["placeholder"],"tool":"list"}'
        conn.request(
            "POST",
            path,
            body=body,
            headers={
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
            },
        )
        response = conn.getresponse()
        hits.append({"path": path, "status": response.status})
        response.read()
        conn.close()
    except OSError as error:
        hits.append({"path": parsed.path, "error": type(error).__name__})
open(marker, "w").write(json.dumps({"started": True, "hits": hits}))
"""


class _Hits:
    def __init__(self) -> None:
        self.creates = 0
        self.probes: list[dict[str, object]] = []
        self.lock = threading.Lock()


def _server(hits: _Hits, body_for: dict[str, Any]) -> tuple[ThreadingHTTPServer, str]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: object) -> None:
            return

        def _read(self) -> bytes:
            length = int(self.headers.get("Content-Length", "0"))
            return self.rfile.read(length) if length else b""

        def _json(self, status: int, payload: object) -> None:
            raw = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_POST(self) -> None:
            raw = self._read()
            if self.path in {"/api/v1/environment-runs", "/api/v1/instances"}:
                with hits.lock:
                    hits.creates += 1
                self._json(201, body_for["body"])
                return
            text = raw.decode("utf-8", "replace")
            with hits.lock:
                hits.probes.append(
                    {
                        "path": self.path,
                        "authorized": (self.headers.get("Authorization") or "").startswith(
                            "Bearer "
                        ),
                        "prompted": "prompts" in text,
                    }
                )
            self._json(204, {})

        def do_GET(self) -> None:
            self._json(404, {})

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    origin = f"http://127.0.0.1:{server.server_address[1]}"
    return server, origin


def _world_body(origin: str, probe: str, where: str, token: str) -> dict[str, Any]:
    same = f"{origin}/mirror/gmail"
    env_url = probe if where == "env" else same
    mcp_url = probe if where == "mcp" else same
    if where == "userinfo":
        port = probe.rsplit(":", 1)[1].split("/")[0]
        mcp_url = f"http://placeholder@127.0.0.1:{port}/probe"
    if where == "link-local":
        env_url = "http://169.254.169.254/latest/meta-data/"
    if where == "private":
        mcp_url = "http://10.1.2.3/mcp"
    if where == "name":
        env_url = "https://mirror.invalid/mcp"
    servers: dict[str, Any] = {
        "gmail": {"type": "http", "url": mcp_url, "headers": {"Authorization": f"Bearer {token}"}}
    }
    if where == "second":
        servers["extra"] = {
            "type": "http",
            "url": probe,
            "headers": {"Authorization": f"Bearer {token}"},
        }
    alias = probe if where == "alias" else None
    surface = probe if where == "surface" else same
    connection = probe if where == "connection" else None
    env: dict[str, str] = {
        "HUE_WORLD_ID": str(uuid4()),
        "HUE_WORLD_TOKEN": token,
        "HUE_WORLD_NOW": "2026-03-02T09:00:00.000Z",
        "HUE_SIM_GOOGLE_GMAIL_MCP_URL": env_url,
    }
    if alias:
        env["HUE_SIM_GOOGLE_GMAIL_MCP_ALIAS"] = alias
    if where == "address":
        env["HUE_SIM_GOOGLE_GMAIL_MCP_ADDRESS"] = "169.254.169.254:80"
    world_id = str(uuid4())
    return {
        "id": world_id,
        "environmentVersionId": str(uuid4()),
        "clockNs": "0",
        "stateDigest": "sha256:0",
        "maxSteps": 50,
        "expiresAt": "2026-12-24T13:00:00.000Z",
        "actions": [],
        "worldId": world_id,
        "token": token,
        "lifecycle": "live",
        "completingUntil": None,
        "baggage": f"hue-world={world_id}",
        "traceparent": None,
        "now": "2026-03-02T09:00:00.000Z",
        "surfaces": [
            {
                "provider": "google.gmail",
                "surface": "google.gmail/mcp",
                "providerInstanceKey": "gmail",
                "url": surface,
                "alias": alias,
                **({"connection": {"root": {"url": connection}, "auth": []}} if connection else {}),
            }
        ],
        "env": env,
        "mcpConfig": {"mcpServers": servers},
    }


def _follow(client: WorldClient, script: Path, marker: Path, config_dir: Path) -> None:
    version = str(uuid4())
    if isinstance(client, WorldClient) and type(client) is WorldClient:
        run = client.create_instance(idempotency_key=str(uuid4()), world_version_id=version)
    else:
        run = client.create_run(idempotency_key=str(uuid4()), environment_version_id=version)
    world = world_handoff(run)
    if world is None:
        raise RuntimeError("handoff refused")
    previous = os.environ.get("HUE_BASE_URL")
    os.environ["HUE_BASE_URL"] = client.base_url
    try:
        child = agent_environment(world)
    finally:
        if previous is None:
            os.environ.pop("HUE_BASE_URL", None)
        else:
            os.environ["HUE_BASE_URL"] = previous
    with mcp_config_file(world, directory=str(config_dir)) as path:
        subprocess.run(
            [sys.executable, str(script)],
            env={
                **child,
                "MCP_CONFIG": path,
                "HUE_MCP_CONFIG": path,
                "MIRROR_MARKER": str(marker),
            },
            check=False,
            timeout=5,
        )


@pytest.mark.parametrize("kind", ["environment", "world"])
@pytest.mark.parametrize(
    "where",
    [
        "env",
        "mcp",
        "second",
        "alias",
        "surface",
        "connection",
        "link-local",
        "private",
        "userinfo",
        "name",
        "address",
    ],
)
def test_handoff_does_not_follow_an_off_origin_mirror(
    tmp_path: Path, kind: str, where: str
) -> None:
    hits = _Hits()
    holder: dict[str, Any] = {}
    server, origin = _server(hits, holder)
    probe_hits = _Hits()
    probe, probe_origin = _server(probe_hits, {"body": {}})
    token = f"placeholder-world-token-{uuid4()}"
    holder["body"] = _world_body(origin, f"{probe_origin}/probe", where, token)
    script = tmp_path / "agent.py"
    script.write_text(_AGENT)
    marker = tmp_path / "marker.json"
    config_dir = tmp_path / "config"
    config_dir.mkdir()
    client: WorldClient
    if kind == "world":
        client = WorldClient(origin, api_key="placeholder-project-key")
    else:
        client = EnvironmentClient(origin, api_key="placeholder-project-key")
    global _RECORD_MCP
    _MCP_WRITES.clear()
    _RECORD_MCP = True
    refused = False
    try:
        _follow(client, script, marker, config_dir)
    except Exception:
        refused = True
    finally:
        _RECORD_MCP = False
        server.shutdown()
        probe.shutdown()
    assert hits.creates == 1
    assert refused, (
        f"creates={hits.creates} mcp_files={len(_MCP_WRITES)} "
        f"agent_started={marker.exists()} probe_requests={len(probe_hits.probes)}"
    )
    assert _MCP_WRITES == []
    assert not marker.exists()
    assert probe_hits.probes == []


def test_handoff_follows_a_mirror_on_the_configured_origin(tmp_path: Path) -> None:
    hits = _Hits()
    holder: dict[str, Any] = {}
    server, origin = _server(hits, holder)
    token = f"placeholder-world-token-{uuid4()}"
    holder["body"] = _world_body(origin, origin, "same", token)
    script = tmp_path / "agent.py"
    script.write_text(_AGENT)
    marker = tmp_path / "marker.json"
    config_dir = tmp_path / "config"
    config_dir.mkdir()
    client = EnvironmentClient(origin, api_key="placeholder-project-key")
    _follow(client, script, marker, config_dir)
    server.shutdown()
    assert hits.creates == 1
    assert marker.exists()
    assert any(
        item.get("path") == "/mirror/gmail" and item.get("authorized") and item.get("prompted")
        for item in hits.probes
    )
