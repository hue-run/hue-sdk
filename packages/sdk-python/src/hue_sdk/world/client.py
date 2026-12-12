from __future__ import annotations

import json
import math
import random
import re
import socket
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from typing import Any, cast
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import uuid4

import requests
from requests.adapters import HTTPAdapter
from urllib3.connectionpool import ConnectionPool

from .._otel_compat import suppress_instrumentation
from ..evals._json import MISSING, encode, json_value, uuid
from ..transport import DEFAULT_BASE_URL, normalize_base_url, reject_positional_api_key
from .readiness import (
    PREPARATION_DIAGNOSTICS,
    TERMINAL_WORLD_DIAGNOSTICS,
    WorldPreparationProgress,
    parse_preparation,
)
from .types import (
    ActionResult,
    CoverageGapResult,
    EnvironmentRun,
    FinishStatus,
    Json,
    RunState,
    SealedRun,
    StepPage,
    WorldEvidenceSection,
)

_RETRYABLE = frozenset({408, 429, 500, 502, 503, 504})
_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
# A Retry-After longer than this waits this long: the gateway asks for 1 s, never minutes.
_MAX_RETRY_AFTER_SECONDS = 10.0
_WORLD_PREPARATION_WAIT_SECONDS = 120.0
MAX_GRACE_WAIT_SECONDS = 10.0
SEAL_WAIT_SECONDS = 30.0
SEAL_POLL_SECONDS = 0.25
# Version 00 reserves the high six trace-flags bits; only the low two are currently defined.
_TRACEPARENT = re.compile(r"^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-0[0-3]$")
_EVIDENCE_SECTIONS = ("all", "start", "end", "diff", "ledger")


def _verified_postgres_url(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    try:
        url = urlsplit(value)
        return (
            url.scheme in ("postgres", "postgresql")
            and bool(url.hostname and url.username and url.password and len(url.path) > 1)
            and parse_qs(url.query).get("sslmode") == ["verify-full"]
        )
    except ValueError:
        return False


class HueEnvironmentError(RuntimeError):
    """Sanitized transport/refusal error; response bodies and credentials are never included."""

    def __init__(
        self,
        status: int | None = None,
        retry_after: float | None = None,
        diagnostic: str | None = None,
        preparation: WorldPreparationProgress | None = None,
    ) -> None:
        self.status = status
        # The server's Retry-After in seconds, bounded, when a 429 or 503 carried one.
        self.retry_after = retry_after
        self.diagnostic = diagnostic
        self.preparation = preparation
        detail = f", {diagnostic}" if diagnostic else ""
        super().__init__(
            f"Hue environment request failed (HTTP {status}{detail})."
            if status is not None
            else "Hue environment connection or response failed."
        )


class WorldCreationError(HueEnvironmentError):
    """``create_run`` could not create the world, so no agent acted in it. Raised out of an
    experiment target, the runner records it as ``EnvironmentSetupFailed``, an infrastructure
    error, not as the agent failing."""


_DIAGNOSTIC = re.compile(r"^[a-z_]{1,64}$")
# Names of the handoff's mirror URL (``URL``, ``ALIAS``) and gRPC ``host:port`` (``ADDRESS``)
# carriers.
_MIRROR_URL_ENV = re.compile(r"^HUE_(?:SIM|WORLD)_[A-Z0-9_]+_(?:URL|ALIAS)$")
_MIRROR_ADDRESS_ENV = re.compile(r"^HUE_(?:SIM|WORLD)_[A-Z0-9_]+_ADDRESS$")
_GRPC_ADDRESS = re.compile(r"^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):\d{1,5}$", re.IGNORECASE)
# A hint option value a client would read as a URL: a scheme, or a scheme-relative ``//host``.
_URL_LIKE = re.compile(r"^\s*(?:[a-z][a-z0-9+.-]*:|[\\/]{2})", re.IGNORECASE)


def _assert_mirrors_on_origin(run: Any, base_url: str) -> None:
    """Raise unless every mirror a create response names is on ``base_url``'s origin, and every
    gRPC address on its host: the world token and the agent's traffic go there, so a response
    must not point them at another host, a private or link-local address, or a URL carrying
    credentials."""
    base = urlsplit(base_url)
    host = f"[{base.hostname}]" if ":" in (base.hostname or "") else (base.hostname or "")
    default_port = 443 if base.scheme == "https" else 80
    port = f":{base.port}" if base.port not in (None, default_port) else ""
    origin = f"{base.scheme}://{host}{port}".lower()

    # A prefix match rather than a parsed host, so no URL parser can read a different host.
    def on_origin(value: object) -> bool:
        return (
            isinstance(value, str)
            and value[: len(origin)].lower() == origin
            and (len(value) == len(origin) or value[len(origin)] == "/")
        )

    run = run if isinstance(run, dict) else {}
    urls: list[object] = [
        server.get("url") if isinstance(server, dict) else None
        for server in ((run.get("mcpConfig") or {}).get("mcpServers") or {}).values()
    ]
    for name, value in (run.get("env") or {}).items():
        if _MIRROR_URL_ENV.match(name):
            urls.append(value)
        elif _MIRROR_ADDRESS_ENV.match(name):
            match = _GRPC_ADDRESS.fullmatch(value) if isinstance(value, str) else None
            if not match or match.group(1).lower() != host:
                urls.append(None)
    for surface in run.get("surfaces") or []:
        surface = surface if isinstance(surface, dict) else {}
        urls.append(surface.get("url"))
        if surface.get("alias") is not None:
            urls.append(surface["alias"])
        connection = surface.get("connection")
        if isinstance(connection, dict):
            urls.append((connection.get("root") or {}).get("url"))
            for hint in connection.get("clients") or []:
                for option in (hint or {}).get("options") or []:
                    value = (option or {}).get("value")
                    if isinstance(value, str) and _URL_LIKE.match(value):
                        urls.append(value)
    if not all(on_origin(url) for url in urls):
        raise WorldCreationError(diagnostic="mirror_off_origin")


def _diagnostic(response: requests.Response) -> str | None:
    """The response's diagnostic code, or None when absent or invalid."""
    value = response.headers.get("X-Hue-Diagnostic")
    return value if value is not None and _DIAGNOSTIC.fullmatch(value) else None


class EnvironmentSealTimeoutError(HueEnvironmentError):
    """A world stayed open through its completion grace and bounded seal wait."""

    def __init__(self, run_id: str) -> None:
        self.run_id = run_id
        super().__init__()
        self.args = (f"World {run_id} was not sealed after its completion grace",)


def _retry_after(response: requests.Response) -> float | None:
    """Whole seconds only, as the gateway sends them; a date or garbage is ignored."""
    if response.status_code not in (429, 503):
        return None
    header = (response.headers.get("Retry-After") or "").strip()
    if not header.isdigit() or len(header) > 6:
        return None
    return min(float(header), _MAX_RETRY_AFTER_SECONDS)


def _invalid_constant(_value: str) -> None:
    raise ValueError("Invalid JSON constant.")


class _ReadDeadline:
    """Ends one bounded read by elapsed time. Per-read socket timeouts restart with every byte,
    so a peer that trickles its handshake, headers or body could hold the read far longer; when
    the window passes, every connection the read opened is shut down and the blocked read fails.

    Name resolution and connecting come before there is a socket to shut down: resolving the
    host is not bounded, and each address is tried with the socket timeout rather than the window.
    """

    def __init__(self, seconds: float, cancel_event: threading.Event | None = None) -> None:
        self._lock = threading.Lock()
        self._sockets: list[socket.socket] = []
        self.passed = False
        self._timer = threading.Timer(seconds, self._pass)
        self._timer.daemon = True
        self._timer.start()
        self._closed = threading.Event()
        self._cancel_watch: threading.Thread | None = None
        if cancel_event is not None:

            def watch() -> None:
                while not self._closed.is_set():
                    if cancel_event.is_set():
                        self._pass()
                        return
                    self._closed.wait(0.05)

            self._cancel_watch = threading.Thread(target=watch, daemon=True)
            self._cancel_watch.start()

    def track(self, sock: socket.socket) -> None:
        # Keep a plain duplicate: TLS detaches the original before its handshake, and shutting
        # the duplicate down ends every read on the connection, TLS, proxy or not.
        duplicate = socket.fromfd(sock.fileno(), sock.family, sock.type, sock.proto)
        with self._lock:
            self._sockets.append(duplicate)
            if self.passed:
                _shut_down(duplicate)

    def _pass(self) -> None:
        with self._lock:
            self.passed = True
            for sock in self._sockets:
                _shut_down(sock)

    def close(self) -> None:
        self._closed.set()
        self._timer.cancel()
        with self._lock:
            for sock in self._sockets:
                sock.close()
            self._sockets.clear()
        if self._cancel_watch is not None:
            self._cancel_watch.join(timeout=0.2)


def _shut_down(sock: socket.socket) -> None:
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


# The deadline of the bounded read in progress on this thread, for the connections it opens.
_read_deadline = threading.local()


def _track(sock: socket.socket) -> None:
    deadline: _ReadDeadline | None = getattr(_read_deadline, "current", None)
    if deadline is not None:
        deadline.track(sock)


_deadline_connections: dict[type[Any], type[Any]] = {}


def _deadline_connection(base: type[Any]) -> type[Any]:
    """``base`` with each new socket handed to the current bounded read's deadline.

    The pool's own class is extended rather than replaced, so a SOCKS or other proxy connection
    keeps its behavior. ``_new_conn`` is urllib3's socket factory in 1.26 and 2.x (verified with
    1.26.20, 2.7.0 and 2.8.0); if a release drops it, reads fall back to the socket timeout.
    """
    if getattr(base, "_hue_read_deadline", False):
        return base
    cached = _deadline_connections.get(base)
    if cached is not None:
        return cached

    def _new_conn(self: Any) -> socket.socket:
        sock: socket.socket = base._new_conn(self)
        _track(sock)
        return sock

    connection = type(base.__name__, (base,), {"_new_conn": _new_conn, "_hue_read_deadline": True})
    return _deadline_connections.setdefault(base, connection)


class _DeadlineAdapter(HTTPAdapter):
    """Opens connections whose sockets the current bounded read can shut down."""

    def get_connection_with_tls_context(self, *args: Any, **kwargs: Any) -> ConnectionPool:
        pool: Any = super().get_connection_with_tls_context(*args, **kwargs)
        if isinstance(getattr(pool, "ConnectionCls", None), type):
            pool.ConnectionCls = _deadline_connection(pool.ConnectionCls)
        return cast(ConnectionPool, pool)


class WorldClient:
    """Synchronous project-key client for Hue's authoritative simulated worlds.

    ``EnvironmentClient(api_key=...)`` uses Hue Cloud; ``base_url`` overrides the origin, and a
    bare key in the first position raises ``TypeError`` naming ``api_key=`` instead. Unlike
    ``EvaluationClient``, this client retries mutations: all carry an identity the World API
    deduplicates, and it waits Hue's ``Retry-After`` on 429 and 503. Responses retain the HTTP
    camelCase keys.
    """

    base_url: str

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        api_key: str | None = None,
        *,
        project_id: str | None = None,
        timeout_seconds: float = 10,
        max_attempts: int = 4,
    ) -> None:
        reject_positional_api_key(base_url)
        self.base_url = normalize_base_url(base_url)
        if not isinstance(api_key, str) or not api_key or any(c.isspace() for c in api_key):
            raise ValueError("api_key must be a nonempty project service key without whitespace.")
        if (
            type(timeout_seconds) not in (int, float)
            or not math.isfinite(timeout_seconds)
            or timeout_seconds <= 0
        ):
            raise ValueError("timeout_seconds must be positive and finite.")
        if type(max_attempts) is not int or not 1 <= max_attempts <= 10:
            raise ValueError("max_attempts must be 1–10.")
        self._headers = {"Authorization": f"Bearer {api_key}"}
        if project_id is not None:
            self._headers["X-Hue-Project"] = uuid(project_id)
        self._timeout = timeout_seconds
        self._max_attempts = max_attempts

    def __repr__(self) -> str:
        return f"{type(self).__name__}()"

    def create_instance(
        self,
        *,
        idempotency_key: str,
        world_version_id: str,
        execution_id: str | None = None,
        max_steps: int | None = None,
        ttl_seconds: int | None = None,
        seed: str | None = None,
        traceparent: str | None = None,
        agent_revision: str | None = None,
        cancel_event: threading.Event | None = None,
        native_connections: bool = False,
    ) -> EnvironmentRun:
        """Start an isolated instance from an immutable World version."""
        return self.create_run(
            idempotency_key=idempotency_key,
            environment_version_id=world_version_id,
            execution_id=execution_id,
            max_steps=max_steps,
            ttl_seconds=ttl_seconds,
            seed=seed,
            traceparent=traceparent,
            agent_revision=agent_revision,
            cancel_event=cancel_event,
            native_connections=native_connections,
        )

    @contextmanager
    def with_postgres(
        self,
        *,
        idempotency_key: str,
        world_version_id: str,
        ttl_seconds: int | None = None,
        cancel_event: threading.Event | None = None,
    ) -> Iterator[tuple[str, EnvironmentRun]]:
        """Pass one instance's verified Postgres URL to your client and finish on exit."""
        if cancel_event is not None and not isinstance(cancel_event, threading.Event):
            raise TypeError("cancel_event must be a threading.Event.")
        if cancel_event is not None and cancel_event.is_set():
            raise HueEnvironmentError()
        instance = self.create_instance(
            idempotency_key=idempotency_key,
            world_version_id=world_version_id,
            ttl_seconds=ttl_seconds,
            native_connections=True,
        )
        instance_id = instance["id"]
        status: FinishStatus = "abandoned"
        failure: BaseException | None = None
        try:
            apps = instance.get("nativeApps")
            app_key = (
                next(
                    (
                        app.get("appKey")
                        for app in apps
                        if isinstance(app, dict) and app.get("providerId") == "postgres"
                    ),
                    None,
                )
                if isinstance(apps, list)
                else None
            )
            if not isinstance(app_key, str) or not 1 <= len(app_key) <= 128:
                raise ValueError("World instance has no Postgres app.")
            deadline = time.monotonic() + 60
            payload = encode({"appKey": app_key})
            path = f"/environment-runs/{uuid(instance_id)}/native-connection"
            while (remaining := deadline - time.monotonic()) > 0:
                if cancel_event is not None and cancel_event.is_set():
                    raise HueEnvironmentError()
                connection = self._send(
                    "POST",
                    path,
                    payload,
                    timeout_seconds=min(self._timeout, remaining),
                    cancel_event=cancel_event,
                )
                if not isinstance(connection, dict):
                    break
                url = connection.get("url")
                if connection.get("state") == "ready" and _verified_postgres_url(url):
                    if cancel_event is not None and cancel_event.is_set():
                        raise HueEnvironmentError()
                    yield cast(str, url), instance
                    if cancel_event is not None and cancel_event.is_set():
                        raise HueEnvironmentError()
                    status = "completed"
                    return
                if connection.get("state") != "preparing":
                    break
                wait = min(0.5, max(0, deadline - time.monotonic()))
                if cancel_event is None:
                    time.sleep(wait)
                elif cancel_event.wait(wait):
                    raise HueEnvironmentError()
            raise HueEnvironmentError()
        except BaseException as error:
            failure = error
            raise
        finally:
            try:
                self.finish_instance(instance_id, idempotency_key=str(uuid4()), status=status)
            except HueEnvironmentError as cleanup_error:
                if failure is None:
                    raise
                raise failure from cleanup_error

    def get_instance(self, instance_id: str) -> RunState:
        """Read current or sealed instance state."""
        return self.get_run(instance_id)

    def finish_instance(
        self, instance_id: str, *, idempotency_key: str, status: FinishStatus
    ) -> SealedRun:
        """Complete or abandon an instance and freeze its evidence."""
        return self.finish_run(instance_id, idempotency_key=idempotency_key, status=status)

    def _resource_path(self, path: str) -> str:
        """Use canonical instance resources without changing request bodies."""
        for previous, current in (
            ("/environment-runs", "/instances"),
            ("/environment-versions", "/world-versions"),
            ("/environments", "/worlds"),
        ):
            if (
                path == previous
                or path.startswith(previous + "/")
                or path.startswith(previous + "?")
            ):
                return current + path[len(previous) :]
        return path

    @suppress_instrumentation()
    def _send(
        self,
        method: str,
        path: str,
        payload: bytes | None,
        *,
        timeout_seconds: float | None = None,
        cancel_event: threading.Event | None = None,
        native_connections: bool = False,
    ) -> Any:
        # A bounded read's window starts before the request and covers the whole exchange.
        deadline = (
            _ReadDeadline(timeout_seconds, cancel_event) if timeout_seconds is not None else None
        )
        _read_deadline.current = deadline
        try:
            with requests.Session() as session:
                if deadline is not None:
                    adapter = _DeadlineAdapter()
                    session.mount("http://", adapter)
                    session.mount("https://", adapter)
                with session.request(
                    method,
                    f"{self.base_url}/api/v1{self._resource_path(path)}",
                    data=payload,
                    headers={
                        **self._headers,
                        **({"X-Hue-Native-Connections": "1"} if native_connections else {}),
                        **({"Content-Type": "application/json"} if payload is not None else {}),
                    },
                    timeout=self._timeout if timeout_seconds is None else timeout_seconds,
                    allow_redirects=False,
                    stream=True,
                ) as response:
                    if not 200 <= response.status_code < 300:
                        diagnostic = _diagnostic(response)
                        preparation = None
                        if response.status_code == 503 and diagnostic in PREPARATION_DIAGNOSTICS:
                            try:
                                error_chunks: list[bytes] = []
                                error_bytes = 0
                                for chunk in response.iter_content(chunk_size=4096):
                                    error_bytes += len(chunk)
                                    if error_bytes > 16 * 1024 or (
                                        deadline is not None and deadline.passed
                                    ):
                                        break
                                    error_chunks.append(chunk)
                                else:
                                    preparation = parse_preparation(
                                        json.loads(b"".join(error_chunks)), diagnostic
                                    )
                            except (
                                requests.RequestException,
                                OSError,
                                ValueError,
                                UnicodeError,
                                RecursionError,
                            ):
                                pass
                        raise HueEnvironmentError(
                            response.status_code, _retry_after(response), diagnostic, preparation
                        )
                    chunks: list[bytes] = []
                    size = 0
                    for chunk in response.iter_content(chunk_size=8192):
                        if deadline is not None and deadline.passed:
                            raise HueEnvironmentError()
                        size += len(chunk)
                        if size > _MAX_RESPONSE_BYTES:
                            raise HueEnvironmentError()
                        chunks.append(chunk)
                    if deadline is not None and deadline.passed:
                        raise HueEnvironmentError()
                    return json.loads(
                        b"".join(chunks).decode("utf-8"), parse_constant=_invalid_constant
                    )
        except HueEnvironmentError:
            raise
        except (requests.RequestException, OSError, ValueError, UnicodeError, RecursionError):
            raise HueEnvironmentError() from None
        finally:
            _read_deadline.current = None
            if deadline is not None:
                deadline.close()

    def _request(
        self,
        method: str,
        path: str,
        body: Any = MISSING,
        *,
        wait_for_world: bool = False,
        cancel_event: threading.Event | None = None,
        native_connections: bool = False,
    ) -> Any:
        if cancel_event is not None and not isinstance(cancel_event, threading.Event):
            raise TypeError("cancel_event must be a threading.Event.")
        # Validate/serialize before retrying. Neither caller mutation nor another
        # attempt can change these bytes, the invocation ID, or the idempotency key.
        payload = None if body is MISSING else encode(json_value(body, 1024 * 1024))
        ordinary_failures = 0
        preparing_until: float | None = None
        while True:
            if cancel_event is not None and cancel_event.is_set():
                raise HueEnvironmentError()
            remaining = None if preparing_until is None else preparing_until - time.monotonic()
            if remaining is not None and remaining <= 0:
                raise HueEnvironmentError()
            try:
                return self._send(
                    method,
                    path,
                    payload,
                    timeout_seconds=(
                        self._timeout if remaining is None else min(self._timeout, remaining)
                    )
                    if wait_for_world
                    else None,
                    cancel_event=cancel_event,
                    native_connections=native_connections,
                )
            except HueEnvironmentError as error:
                if cancel_event is not None and cancel_event.is_set():
                    raise
                preparing = (
                    wait_for_world and error.status == 503 and error.diagnostic == "world_preparing"
                )
                if preparing:
                    if preparing_until is None:
                        preparing_until = time.monotonic() + _WORLD_PREPARATION_WAIT_SECONDS
                    wait = max(0.1, error.retry_after if error.retry_after is not None else 1.0)
                else:
                    ordinary_failures += 1
                    if (
                        (error.status is not None and error.status not in _RETRYABLE)
                        or (error.status == 503 and error.diagnostic in TERMINAL_WORLD_DIAGNOSTICS)
                        or ordinary_failures >= self._max_attempts
                    ):
                        raise
                    backoff = min(0.1 * 2 ** (ordinary_failures - 1), 2)
                    wait = (
                        error.retry_after
                        if error.retry_after is not None
                        else backoff + random.random() * backoff
                    )
                if preparing_until is not None:
                    remaining = preparing_until - time.monotonic()
                    if remaining <= 0:
                        raise
                    wait = min(wait, remaining)
                if cancel_event is None:
                    time.sleep(wait)
                elif cancel_event.wait(wait):
                    raise HueEnvironmentError() from None

    def _request_once(self, method: str, path: str, *, timeout_seconds: float) -> Any:
        """Make one bounded request without retries, for a deadline-bound seal read."""
        return self._send(method, path, None, timeout_seconds=timeout_seconds)

    def create_run(
        self,
        *,
        idempotency_key: str,
        environment_version_id: str,
        execution_id: str | None = None,
        seed: str | None = None,
        max_steps: int | None = None,
        ttl_seconds: int | None = None,
        traceparent: str | None = None,
        agent_revision: str | None = None,
        cancel_event: threading.Event | None = None,
        native_connections: bool = False,
    ) -> EnvironmentRun:
        """Create or replay a world. `traceparent` is the case span's W3C context; its trace ID
        must equal the trace the execution declared. `agent_revision` (1–256 characters) joins
        the world's fingerprint. Both are part of the idempotency digest."""
        if traceparent is not None and not (
            isinstance(traceparent, str) and _TRACEPARENT.match(traceparent)
        ):
            raise ValueError("traceparent must be a version-00 W3C trace context.")
        if agent_revision is not None and not (
            isinstance(agent_revision, str) and 1 <= len(agent_revision) <= 256
        ):
            raise ValueError("agent_revision must be 1–256 characters.")
        try:
            run = self._request(
                "POST",
                "/environment-runs",
                {
                    "idempotencyKey": idempotency_key,
                    "environmentVersionId": uuid(environment_version_id),
                    **({"executionId": uuid(execution_id)} if execution_id is not None else {}),
                    **({"seed": seed} if seed is not None else {}),
                    **({"maxSteps": max_steps} if max_steps is not None else {}),
                    **({"ttlSeconds": ttl_seconds} if ttl_seconds is not None else {}),
                    **({"traceparent": traceparent} if traceparent is not None else {}),
                    **({"agentRevision": agent_revision} if agent_revision is not None else {}),
                },
                wait_for_world=True,
                cancel_event=cancel_event,
                native_connections=native_connections,
            )
        except HueEnvironmentError as error:
            raise WorldCreationError(
                error.status, error.retry_after, error.diagnostic, error.preparation
            ) from None
        _assert_mirrors_on_origin(run, self.base_url)
        return cast(EnvironmentRun, run)

    def get_run(self, run_id: str) -> RunState:
        run = self._request("GET", f"/environment-runs/{uuid(run_id)}")
        return self._run_state(run)

    @staticmethod
    def _run_state(run: Any) -> RunState:
        state: dict[str, Any] = {"validity": "not_assessed", "coverageGap": None}
        state.update(run)
        return cast(RunState, state)

    def _get_run_once(self, run_id: str, *, timeout_seconds: float) -> RunState:
        run = self._request_once(
            "GET", f"/environment-runs/{uuid(run_id)}", timeout_seconds=timeout_seconds
        )
        return self._run_state(run)

    def record_coverage_gap(
        self,
        run_id: str,
        *,
        idempotency_key: str,
        provider: str,
        operation: str,
        code: str,
        args: dict[str, Json],
        description: str,
    ) -> CoverageGapResult:
        """Record a known gap; transport retries preserve the supplied durable identity."""
        if type(args) is not dict:
            raise ValueError("Coverage gap arguments must be a JSON object.")
        json_value(args, 16_000)
        return self._request(
            "POST",
            f"/environment-runs/{uuid(run_id)}/coverage-gap",
            {
                "idempotencyKey": uuid(idempotency_key),
                "provider": provider,
                "operation": operation,
                "code": code,
                "args": args,
                "description": description,
            },
        )

    def act(
        self,
        run_id: str,
        *,
        invocation_id: str,
        action: str,
        args: dict[str, Json] | None = None,
    ) -> ActionResult:
        """Repeat the same identity and arguments to replay a recorded invocation."""
        return self._request(
            "POST",
            f"/environment-runs/{uuid(run_id)}/actions",
            {
                "invocationId": uuid(invocation_id),
                "action": action,
                "args": {} if args is None else args,
            },
        )

    def list_steps(
        self, run_id: str, *, after: int | None = None, limit: int | None = None
    ) -> StepPage:
        """Page by numeric step ordinal (including zero), never by step UUID."""
        query: dict[str, int] = {}
        if after is not None:
            if type(after) is not int or after < -1:
                raise ValueError("Step cursor must be an ordinal.")
            query["after"] = after
        if limit is not None:
            if type(limit) is not int or not 1 <= limit <= 100:
                raise ValueError("Page limit must be 1–100.")
            query["limit"] = limit
        suffix = "?" + urlencode(query) if query else ""
        return self._request("GET", f"/environment-runs/{uuid(run_id)}/steps{suffix}")

    def finish_run(self, run_id: str, *, idempotency_key: str, status: FinishStatus) -> SealedRun:
        return self._request(
            "POST",
            f"/environment-runs/{uuid(run_id)}/finish",
            {"idempotencyKey": idempotency_key, "status": status},
        )

    def wait_for_seal(self, run_id: str, *, completing_until: str | None = None) -> RunState:
        """Wait until a completed world leaves ``open`` after its completion grace.

        A status read after the grace asks the World API to seal an overdue world. Transient
        connection and gateway errors are retried through a bounded 30-second post-grace window,
        and once connected each read ends with that window however slowly the server answers.
        Connecting uses the client's timeout for each address, and resolving the host is not
        bounded, so either can outlast the window. Pass the ``completingUntil`` value returned by
        :meth:`finish_run`; an absent or malformed value causes an immediate status read.

        Raises:
            EnvironmentSealTimeoutError: The world was still open, or every read failed
                transiently, when the window ended. It subclasses ``HueEnvironmentError`` and
                keeps ``status=None`` like a connection failure, so check for it before
                inspecting ``status``.
            HueEnvironmentError: A read was refused with a status that is not retried, such
                as 404.
        """
        try:
            grace_end = datetime.fromisoformat(
                (completing_until or "").replace("Z", "+00:00")
            ).timestamp()
        except (TypeError, ValueError, OverflowError):
            grace_end = time.time()
        wait = min(max(0.0, grace_end - time.time()), MAX_GRACE_WAIT_SECONDS)
        deadline = time.monotonic() + wait + SEAL_WAIT_SECONDS
        if wait:
            time.sleep(wait)
        while True:
            try:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise EnvironmentSealTimeoutError(run_id)
                state = self._get_run_once(run_id, timeout_seconds=min(self._timeout, remaining))
                if state["status"] != "open":
                    return state
            except HueEnvironmentError as error:
                if isinstance(error, EnvironmentSealTimeoutError):
                    raise
                if error.status is not None and error.status not in _RETRYABLE:
                    raise
                if time.monotonic() >= deadline:
                    raise EnvironmentSealTimeoutError(run_id) from error
                delay = min(
                    max(SEAL_POLL_SECONDS, error.retry_after or 0.0),
                    max(0.0, deadline - time.monotonic()),
                )
                time.sleep(delay)
                continue
            if time.monotonic() >= deadline:
                raise EnvironmentSealTimeoutError(run_id)
            time.sleep(min(SEAL_POLL_SECONDS, max(0.0, deadline - time.monotonic())))

    def get_evidence(
        self,
        run_id: str,
        *,
        section: WorldEvidenceSection = "all",
        bodies: bool = True,
    ) -> dict[str, Any]:
        """The evaluator-only evidence of a sealed world: a project key reads it, a world token
        never does; an open world answers 409 until it is sealed. The server's shape is the
        authority (docs/simulation-gateway-evidence.md in Fern)."""
        if section not in _EVIDENCE_SECTIONS:
            raise ValueError("section must be all, start, end, diff or ledger.")
        if type(bodies) is not bool:
            raise TypeError("bodies must be a boolean.")
        query = urlencode({"section": section, "bodies": "true" if bodies else "false"})
        return self._request("GET", f"/environment-runs/{uuid(run_id)}/evidence?{query}")


class EnvironmentClient(WorldClient):
    """Compatibility client using the original REST resource names."""

    def _resource_path(self, path: str) -> str:
        return path


# Error aliases share identity so existing exception handlers continue to catch them.
HueWorldError = HueEnvironmentError
WorldSealTimeoutError = EnvironmentSealTimeoutError
