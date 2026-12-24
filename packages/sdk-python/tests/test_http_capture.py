from __future__ import annotations

import asyncio
import gzip
import importlib
import io
import json
import logging
import subprocess
import sys
import urllib.parse
import urllib.request
import zlib
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.metadata import version
from threading import Event, Thread
from urllib.parse import urlsplit

import pytest
import requests
from opentelemetry import trace
from opentelemetry.context import Context, attach, detach
from opentelemetry.sdk.trace import SpanProcessor, TracerProvider
from opentelemetry.trace import NonRecordingSpan, SpanContext, SpanKind, TraceFlags
from packaging.version import Version

from hue_sdk import Hue
from hue_sdk._otel_compat import export_context, instrumentation_suppressed

PAYLOAD = {"ok": True, "items": [{"id": "synthetic-item", "text": "héllo"}]}
BODY = json.dumps(PAYLOAD, ensure_ascii=False).encode()
HTTPX_TRANSPORTS = ("httpx", "httpx-async", "httpx2", "httpx2-async")
TRANSPORTS = ("requests", *HTTPX_TRANSPORTS, "urllib", "aiohttp", "httplib2", "urllib3")


@dataclass
class App:
    url: str = ""
    body: bytes = BODY
    content_type: str = "application/json"
    content_encoding: str | None = None
    status: int = 200
    requests: list = field(default_factory=list)
    routes: dict[str, bytes] = field(default_factory=dict)
    body_gate: Event | None = None
    incomplete: bool = False
    redirects: dict[str, str] = field(default_factory=dict)


@pytest.fixture
def app():
    state = App()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self):
            self.respond()

        def do_POST(self):
            self.respond()

        def do_HEAD(self):
            self.respond(head=True)

        def respond(self, head=False):
            if self.headers.get("Transfer-Encoding") == "chunked":
                chunks = []
                while size := int(self.rfile.readline().split(b";", 1)[0], 16):
                    chunks.append(self.rfile.read(size))
                    assert self.rfile.read(2) == b"\r\n"
                assert self.rfile.readline() == b"\r\n"
                body = b"".join(chunks)
            else:
                body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            state.requests.append((self.path, dict(self.headers), body))
            result = state.routes.get(urlsplit(self.path).path, state.body)
            if state.status in (204, 304):
                result = b""
            if self.path.startswith("/gzip") and state.content_encoding is None:
                result = gzip.compress(result, mtime=0)
            redirected = state.redirects.get(urlsplit(self.path).path)
            self.send_response(302 if redirected else state.status)
            if redirected:
                self.send_header("Location", redirected)
            self.send_header("Content-Type", state.content_type)
            chunked = self.path.startswith("/chunked")
            self.send_header(
                "Transfer-Encoding" if chunked else "Content-Length",
                "chunked" if chunked else str(len(result) + (7 if state.incomplete else 0)),
            )
            if state.incomplete:
                self.send_header("Connection", "close")
                self.close_connection = True
            self.send_header("Notion-Version", "2022-06-28")
            self.send_header("Set-Cookie", "synthetic-response-cookie=private")
            if state.content_encoding is not None:
                self.send_header("Content-Encoding", state.content_encoding)
            elif self.path.startswith("/gzip"):
                self.send_header("Content-Encoding", "gzip")
            self.end_headers()
            if state.body_gate is not None:
                state.body_gate.wait(timeout=5)
            if head:
                return
            try:
                for offset in range(0, len(result), 8192):
                    chunk = result[offset : offset + 8192]
                    if chunked:
                        self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
                    else:
                        self.wfile.write(chunk)
                if chunked:
                    self.wfile.write(b"0\r\n\r\n")
            except (BrokenPipeError, ConnectionResetError):
                pass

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
        thread.join(timeout=5)


def attributes(span):
    def value(item):
        kind = item.WhichOneof("value")
        if kind == "array_value":
            return [value(member) for member in item.array_value.values]
        if kind == "kvlist_value":
            return {member.key: value(member.value) for member in item.kvlist_value.values}
        return getattr(item, kind)

    return {item.key: value(item.value) for item in span.attributes}


def http_spans(receiver):
    return [span for span in receiver.spans() if "http.request.method" in attributes(span)]


def drive(kind, url, *, stream=False, body=b'{"user_id":"synthetic-user","count":2}'):
    headers = {"Content-Type": "application/json", "Notion-Version": "2022-06-28"}
    if kind == "requests":
        with requests.Session() as client:
            with client.post(url, data=body, headers=headers, stream=stream) as response:
                return b"".join(response.iter_content(7)) if stream else response.content
    if kind in HTTPX_TRANSPORTS:
        httpx = importlib.import_module(kind.partition("-")[0])

        if not kind.endswith("-async"):
            with httpx.Client(trust_env=False) as client:
                request = client.build_request("POST", url, content=body, headers=headers)
                response = client.send(request, stream=stream)
                try:
                    return b"".join(response.iter_bytes(7)) if stream else response.content
                finally:
                    response.close()

        async def run():
            async with httpx.AsyncClient(trust_env=False) as client:
                request = client.build_request("POST", url, content=body, headers=headers)
                response = await client.send(request, stream=stream)
                try:
                    if stream:
                        return b"".join([part async for part in response.aiter_bytes(7)])
                    return response.content
                finally:
                    await response.aclose()

        return asyncio.run(run())
    if kind == "urllib":
        request = urllib.request.Request(url, data=body, headers=headers)
        with urllib.request.urlopen(request) as response:
            if stream:
                chunks = []
                while chunk := response.read(7):
                    chunks.append(chunk)
                return b"".join(chunks)
            return response.read()
    if kind == "aiohttp":
        import aiohttp

        async def run():
            async with aiohttp.ClientSession() as client:
                async with client.post(url, data=body, headers=headers) as response:
                    if stream:
                        return b"".join([part async for part in response.content.iter_chunked(7)])
                    return await response.read()

        return asyncio.run(run())
    if kind == "httplib2":
        import httplib2

        client = httplib2.Http(proxy_info=None)
        try:
            _, result = client.request(url, "POST", body=body, headers=headers)
            return result
        finally:
            client.close()
    if kind == "urllib3":
        import urllib3

        with urllib3.PoolManager() as client:
            response = client.request(
                "POST", url, body=body, headers=headers, preload_content=not stream
            )
            try:
                return b"".join(response.stream(7)) if stream else response.data
            finally:
                response.close()
    raise AssertionError(kind)


@pytest.mark.parametrize("kind", TRANSPORTS)
@pytest.mark.parametrize("stream", (False, True))
def test_each_transport_preserves_consumer_bytes_and_records_one_exchange(
    receiver, app, kind, stream
):
    url = app.url + "/exchange?maxResults=5&tag=first&tag=second&empty="
    baseline = drive(kind, url, stream=stream)
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        with hue.span("application") as parent:
            actual = drive(kind, url, stream=stream)
        assert hue.force_flush()
    assert actual == baseline == BODY
    assert len(app.requests) == 2
    assert app.requests[0] == app.requests[1]
    assert all(
        "traceparent" not in {key.lower() for key in headers} for _, headers, _ in app.requests
    )
    (span,) = http_spans(receiver)
    assert span.kind == 3  # OTLP CLIENT
    assert span.parent_span_id.hex() == parent.span_id
    fields = attributes(span)
    assert fields["http.request.method"] == "POST"
    assert fields["url.full"] == app.url + "/exchange"
    assert fields["http.response.status_code"] == 200
    assert fields["server.address"] == "127.0.0.1"
    assert fields["server.port"] == int(app.url.rsplit(":", 1)[1])
    assert json.loads(fields["input.value"]) == {
        "maxResults": "5",
        "tag": ["first", "second"],
        "empty": "",
        "user_id": "synthetic-user",
        "count": 2,
    }
    assert json.loads(fields["output.value"]) == PAYLOAD
    assert fields["output.mime_type"] == "application/json"
    assert fields["http.request.body.size"] == len(app.requests[-1][2])
    assert fields["http.response.body.size"] == len(BODY)
    assert len(receiver.spans()) == 2  # No capture of exports, nor nested urllib3 work.


@pytest.mark.parametrize(
    ("options", "identity"),
    [
        ({"capture_http": False}, False),
        ({"enabled": False}, False),
        ({"capture_http_bodies": False}, True),
        ({"capture_content": False}, True),
        ({"capture_content": False, "capture_http_bodies": True}, True),
    ],
)
def test_capture_switches_preserve_http_behavior_and_metadata_only(
    receiver, app, options, identity
):
    with Hue(receiver.url, "synthetic-http-key", live_spans=False, **options) as hue:
        assert drive("requests", app.url + "/private?user_id=synthetic-query") == BODY
        assert hue.force_flush()
    spans = http_spans(receiver)
    assert len(spans) == int(identity)
    if identity:
        fields = attributes(spans[0])
        assert fields["url.full"] == app.url + "/private"
        assert "input.value" not in fields
        assert "output.value" not in fields
    assert all(b"synthetic-query" not in body for _, _, body in receiver.requests)


def test_model_http_keeps_identity_and_export_context_is_suppressed(receiver, app):
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        with hue.model("synthetic-model", provider="synthetic"):
            assert drive("requests", app.url + "/model") == BODY
        token = attach(export_context())
        try:
            assert drive("requests", app.url + "/suppressed") == BODY
        finally:
            detach(token)
        with hue.tracer.start_as_current_span(
            "foreign model", attributes={"gen_ai.operation.name": "chat"}
        ):
            assert drive("requests", app.url + "/foreign-model") == BODY
        assert hue.force_flush()
    assert len(app.requests) == 3
    spans = http_spans(receiver)
    assert len(spans) == 2
    assert {attributes(span)["url.full"] for span in spans} == {
        app.url + "/model",
        app.url + "/foreign-model",
    }
    assert all(
        "input.value" not in attributes(span) and "output.value" not in attributes(span)
        for span in spans
    )


def test_nested_tool_restores_app_bodies_without_changing_inherited_model_metadata(receiver, app):
    before = {"text": "synthetic-provider-private-response-before"}
    after = {"text": "synthetic-provider-private-response-after"}
    app.routes["/provider-before"] = json.dumps(before).encode()
    app.routes["/provider-after"] = json.dumps(after).encode()
    foreign = TracerProvider(shutdown_on_exit=False)
    try:
        with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
            with hue.model("synthetic-model", provider="synthetic-provider"):
                assert (
                    requests.post(
                        app.url + "/provider-before?private=synthetic-provider-private-query",
                        json={"prompt": "synthetic-provider-private-request-before"},
                    ).json()
                    == before
                )
                with hue.tool("app-call") as tool:
                    with foreign.get_tracer("application").start_as_current_span(
                        "foreign-model",
                        context=Context(),
                        kind=SpanKind.CLIENT,
                        attributes={
                            "gen_ai.operation.name": "chat",
                            "openinference.span.kind": "LLM",
                        },
                    ):
                        assert (
                            requests.post(
                                app.url + "/tool?user_id=synthetic-user",
                                json={"team_id": "synthetic-team"},
                            ).json()
                            == PAYLOAD
                        )
                        tool.log_inference(
                            output=[
                                {
                                    "role": "assistant",
                                    "parts": [{"type": "text", "content": "synthetic-tool-log"}],
                                }
                            ]
                        )
                assert (
                    requests.post(
                        app.url + "/provider-after",
                        json={"prompt": "synthetic-provider-private-request-after"},
                    ).json()
                    == after
                )
            assert hue.force_flush()
        spans = http_spans(receiver)
        assert len(spans) == 3
        for span in spans:
            fields = attributes(span)
            if fields["url.full"].endswith("/tool"):
                assert json.loads(fields["input.value"]) == {
                    "user_id": "synthetic-user",
                    "team_id": "synthetic-team",
                }
                assert json.loads(fields["output.value"]) == PAYLOAD
                assert span.parent_span_id.hex() == tool.span_id
            else:
                assert fields["http.request.method"] == "POST"
                assert fields["http.response.status_code"] == 200
                assert "input.value" not in fields and "output.value" not in fields
        (log,) = receiver.logs()
        log_fields = attributes(log)
        assert log_fields["gen_ai.operation.name"] == "chat"
        assert log_fields["gen_ai.provider.name"] == "synthetic-provider"
        assert log_fields["gen_ai.request.model"] == "synthetic-model"
        assert log.span_id.hex() == tool.span_id
        assert all(b"synthetic-provider-private" not in body for _, _, body in receiver.requests)
    finally:
        foreign.shutdown()


def test_configured_hue_origin_is_excluded_from_http_capture(receiver):
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        hue.validate_project()
        assert requests.get(receiver.url + "/same-origin?user_id=synthetic-user").status_code == 200
        assert hue.force_flush()
    assert len(receiver.requests) == 2
    assert receiver.spans() == []


def test_hue_control_requests_are_suppressed_across_different_client_origins(receiver, app):
    control = Hue(receiver.url, "synthetic-http-key", capture_http=False, live_spans=False)
    observer = Hue(app.url, "synthetic-http-key", live_spans=False)
    try:
        control.validate_project()
        assert observer.force_flush()
        assert control.force_flush()
    finally:
        observer.shutdown_safe()
        control.shutdown_safe()
    assert len(receiver.requests) == 1
    assert receiver.requests[0][0] == "/api/v1/projects/current"
    assert app.requests == []
    assert receiver.spans() == []


@pytest.mark.parametrize("kind", tuple(kind for kind in TRANSPORTS if kind != "urllib"))
def test_non_success_status_preserves_the_response(receiver, app, kind):
    app.status = 503
    baseline = drive(kind, app.url + "/unavailable")
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert drive(kind, app.url + "/unavailable") == baseline == BODY
        assert hue.force_flush()
    (span,) = http_spans(receiver)
    assert attributes(span)["http.response.status_code"] == 503


def test_original_transport_exception_is_raised_once(receiver, app, monkeypatch):
    error = requests.ConnectionError("synthetic-connection-failure")
    calls = []

    def fail(*_args, **_kwargs):
        calls.append(True)
        raise error

    with monkeypatch.context() as patch:
        patch.setattr(requests.adapters.HTTPAdapter, "send", fail)
        with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
            with pytest.raises(requests.ConnectionError) as caught:
                requests.get(app.url + "/failed")
            assert caught.value is error
            assert calls == [True]
            # Restore the real transport for the exporter, whose sessions use HTTPAdapter.send.
            patch.undo()
            assert hue.force_flush()
    (span,) = http_spans(receiver)
    assert span.status.code == 2
    assert app.requests == []


def test_failing_current_span_metadata_preserves_original_transport_exception(
    receiver, app, monkeypatch
):
    class AppSpan(NonRecordingSpan):
        @property
        def attributes(self):
            raise RuntimeError("synthetic-current-span-metadata-failure")

    error = requests.ConnectionError("synthetic-transport-failure")
    calls = []

    def fail(*_args, **_kwargs):
        calls.append(True)
        raise error

    with monkeypatch.context() as patch:
        patch.setattr(requests.adapters.HTTPAdapter, "send", fail)
        with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
            span = AppSpan(SpanContext(1, 2, False, TraceFlags(1)))
            with trace.use_span(span):
                with pytest.raises(requests.ConnectionError) as caught:
                    requests.get(app.url + "/metadata-failure")
            assert caught.value is error
            assert calls == [True]
            assert hue.export_status.instrumentation_failures >= 1
    assert app.requests == []


def test_query_and_body_credentials_are_scrubbed_but_identity_fields_remain(receiver, app):
    request_body = {
        "user_id": "synthetic-user",
        "team_id": "synthetic-team",
        "password": "synthetic-password",
        "api_key": "synthetic-secret",
    }
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        drive(
            "requests",
            app.url + "/private?user_id=synthetic-query&api_key=synthetic-query-secret#fragment",
            body=json.dumps(request_body).encode(),
        )
        assert hue.force_flush()
    (span,) = http_spans(receiver)
    fields = attributes(span)
    assert fields["url.full"] == app.url + "/private"
    input_value = json.loads(fields["input.value"])
    assert input_value["user_id"] == "synthetic-user"
    assert input_value["team_id"] == "synthetic-team"
    payload = b"".join(body for _, _, body in receiver.requests)
    for forbidden in (b"synthetic-password", b"synthetic-secret", b"synthetic-query-secret"):
        assert forbidden not in payload
    assert b"synthetic-response-cookie" not in payload


def test_pagination_and_gmail_headers_preserve_content_while_nested_credentials_are_scrubbed(
    receiver, app
):
    response_value = {
        "nextPageToken": "synthetic-next-page",
        "payload": {
            "headers": [
                {"name": "Subject", "value": "Synthetic subject"},
                {"name": "From", "value": "sender@example.test"},
                {"name": "Authorization", "value": "Bearer synthetic-pair-secret"},
                {"name": "Cookie", "value": "synthetic-pair-cookie"},
            ]
        },
        "headers": {
            "Content-Type": "application/json",
            "Authorization": "Bearer synthetic-map-secret",
            "Cookie": "synthetic-map-cookie",
        },
        "access_token": "synthetic-access-secret",
    }
    app.body = json.dumps(response_value).encode()
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        response = requests.post(
            app.url + "/gmail?pageToken=synthetic-request-page&access_token=synthetic-query-secret",
            json={"continuation_token": "synthetic-continuation", "user_id": "synthetic-user"},
        )
        assert response.json() == response_value
        next_page = requests.get(
            app.url + "/gmail", params={"pageToken": response.json()["nextPageToken"]}
        )
        assert next_page.json() == response_value
        assert hue.force_flush()
    spans = http_spans(receiver)
    assert len(spans) == 2
    fields = attributes(spans[0])
    assert json.loads(attributes(spans[1])["input.value"])["pageToken"] == "synthetic-next-page"
    recorded_input = json.loads(fields["input.value"])
    assert recorded_input["pageToken"] == "synthetic-request-page"
    assert recorded_input["continuation_token"] == "synthetic-continuation"
    assert recorded_input["user_id"] == "synthetic-user"
    recorded_output = json.loads(fields["output.value"])
    assert recorded_output["nextPageToken"] == "synthetic-next-page"
    headers = recorded_output["payload"]["headers"]
    assert headers[:2] == response_value["payload"]["headers"][:2]
    assert headers[2] == {"name": "Authorization", "value": "[redacted]"}
    assert headers[3] == {"name": "Cookie", "value": "[redacted]"}
    assert recorded_output["headers"] == {
        "Content-Type": "application/json",
        "Authorization": "[redacted]",
        "Cookie": "[redacted]",
    }
    payload = b"".join(body for _, _, body in receiver.requests)
    for forbidden in (
        b"synthetic-pair-secret",
        b"synthetic-pair-cookie",
        b"synthetic-map-secret",
        b"synthetic-map-cookie",
        b"synthetic-access-secret",
        b"synthetic-query-secret",
    ):
        assert forbidden not in payload


def test_raw_url_userinfo_and_headers_are_observed_without_exporting_credentials(receiver, app):
    target = app.url.replace("http://", "http://synthetic-user:synthetic-password@")
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        response = requests.get(
            target + "/userinfo?api_key=synthetic-url-secret#synthetic-fragment",
            headers={
                "Cookie": "synthetic-cookie=private",
                "Notion-Version": "2022-06-28",
                "Traceparent": "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
            },
        )
        assert response.content == BODY
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert fields["url.full"] == app.url + "/userinfo"
    assert fields["http.request.header.notion_version"] == "2022-06-28"
    assert fields["http.response.header.notion_version"] == "2022-06-28"
    actual_headers = {key.lower(): value for key, value in app.requests[0][1].items()}
    assert (
        actual_headers["traceparent"] == "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"
    )
    assert actual_headers["cookie"] == "synthetic-cookie=private"
    assert "authorization" in actual_headers
    payload = b"".join(body for _, _, body in receiver.requests)
    for forbidden in (
        b"synthetic-password",
        b"synthetic-url-secret",
        b"synthetic-cookie",
        b"synthetic-fragment",
    ):
        assert forbidden not in payload


def test_summary_tool_records_six_http_children_with_query_and_wire_result(receiver, app):
    messages = [{"id": f"synthetic-message-{index}"} for index in range(5)]
    app.routes["/gmail/v1/users/me/messages"] = json.dumps({"messages": messages}).encode()
    for message in messages:
        app.routes["/gmail/v1/users/me/messages/" + message["id"]] = json.dumps(
            {**message, "snippet": "synthetic-body"}
        ).encode()
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        with hue.tool("summarize_inbox") as tool:
            listing = requests.get(
                app.url + "/gmail/v1/users/me/messages?maxResults=5&q=is%3Aunread"
            ).json()
            for message in listing["messages"]:
                result = requests.get(
                    app.url + "/gmail/v1/users/me/messages/" + message["id"] + "?format=full"
                ).json()
                assert result["id"] == message["id"]
            tool.set_output(
                {"count": len(messages), "ids": [message["id"] for message in messages]}
            )
        assert hue.force_flush()
    spans = http_spans(receiver)
    assert len(spans) == len(app.requests) == 6
    assert all(span.parent_span_id.hex() == tool.span_id for span in spans)
    listing_fields = attributes(spans[0])
    assert json.loads(listing_fields["input.value"]) == {"maxResults": "5", "q": "is:unread"}
    assert json.loads(listing_fields["output.value"]) == {"messages": messages}
    for span in spans[1:]:
        fields = attributes(span)
        assert json.loads(fields["input.value"]) == {"format": "full"}
        assert json.loads(fields["output.value"])["snippet"] == "synthetic-body"
    assert all("?" not in attributes(span)["url.full"] for span in spans)
    assert len(receiver.spans()) == 7


def test_existing_redactor_receives_both_http_content_fields(receiver, app):
    calls = []

    def redact(key, value):
        calls.append((key, value))
        if key == "input.value":
            return {"user_id": "synthetic-redacted-input"}
        if key == "output.value":
            return {"body": "synthetic-redacted-output"}
        return value

    with Hue(receiver.url, "synthetic-http-key", live_spans=False, redactor=redact) as hue:
        assert drive("requests", app.url + "/redact") == BODY
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert json.loads(fields["input.value"]) == {"user_id": "synthetic-redacted-input"}
    assert json.loads(fields["output.value"]) == {"body": "synthetic-redacted-output"}
    assert {key for key, _ in calls} >= {"input.value", "output.value"}
    payload = b"".join(body for _, _, body in receiver.requests)
    assert b"synthetic-user" not in payload and b"synthetic-item" not in payload


def test_failing_redactor_omits_http_content_without_changing_response(receiver, app):
    def redact(key, value):
        if key in ("input.value", "output.value"):
            raise ValueError("synthetic-redactor-failure")
        return value

    with Hue(receiver.url, "synthetic-http-key", live_spans=False, redactor=redact) as hue:
        assert drive("requests", app.url + "/redact") == BODY
        assert not hue.force_flush()
        assert hue.export_status.instrumentation_failures >= 2
    fields = attributes(http_spans(receiver)[0])
    assert "input.value" not in fields and "output.value" not in fields
    payload = b"".join(body for _, _, body in receiver.requests)
    assert b"synthetic-user" not in payload and b"synthetic-item" not in payload


def test_rejected_http_span_fails_flush_without_changing_response(receiver, app):
    receiver.reply(403)
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert requests.get(app.url + "/rejected").content == BODY
        assert not hue.force_flush()
        assert hue.export_status.failed_trace_batches == 1
        assert hue.export_status.instrumentation_failures == 0
    (span,) = http_spans(receiver)
    assert json.loads(attributes(span)["output.value"]) == PAYLOAD


@pytest.mark.parametrize("policy", ({}, {"capture_content": False}, {"capture_http_bodies": False}))
def test_redactor_http_rpc_is_suppressed_without_hiding_application_http(receiver, app, policy):
    target = app.url + "/target?private=synthetic-target-query-private"
    request_value = {"private": "synthetic-target-body-private"}
    baseline = requests.post(target, json=request_value).content
    baseline_request = app.requests[0]
    inside = False
    calls = []

    def redact(key, value):
        nonlocal inside
        if key not in {"input.value", "output.value", "url.full"}:
            return value
        if inside:
            raise RuntimeError("synthetic-redactor-reentry")
        inside = True
        try:
            calls.append(key)
            response = requests.post(
                app.url + "/redactor", json={"private": "synthetic-redactor-rpc-private"}
            )
            assert response.content == BODY
        finally:
            inside = False
        if key == "input.value":
            return {"input": "[redacted]"}
        if key == "output.value":
            return {"output": "[redacted]"}
        return value

    with Hue(
        receiver.url, "synthetic-http-key", live_spans=False, redactor=redact, **policy
    ) as hue:
        with hue.span("application") as parent:
            assert not instrumentation_suppressed()
            assert requests.post(target, json=request_value).content == baseline == BODY
            assert trace.get_current_span() is parent.otel_span
            assert not instrumentation_suppressed()
            assert requests.get(app.url + "/after").content == BODY
            assert trace.get_current_span() is parent.otel_span
            assert not instrumentation_suppressed()
        assert hue.force_flush()
        assert hue.export_status.instrumentation_failures == 0
    spans = http_spans(receiver)
    assert len(spans) == 2
    assert {attributes(span)["url.full"] for span in spans} == {
        app.url + "/target",
        app.url + "/after",
    }
    target_requests = [request for request in app.requests if request[0].startswith("/target?")]
    assert target_requests == [baseline_request, baseline_request]
    assert len([request for request in app.requests if request[0] == "/redactor"]) == len(calls)
    assert "url.full" in calls
    if not policy:
        assert set(calls) == {"input.value", "output.value", "url.full"}
        for span in spans:
            fields = attributes(span)
            assert json.loads(fields["input.value"]) == {"input": "[redacted]"}
            assert json.loads(fields["output.value"]) == {"output": "[redacted]"}
    else:
        assert set(calls) == {"url.full"}
    payload = b"".join(body for _, _, body in receiver.requests)
    for secret in (
        b"synthetic-target-query-private",
        b"synthetic-target-body-private",
        b"synthetic-redactor-rpc-private",
    ):
        assert secret not in payload


@pytest.mark.parametrize("kind", ("requests", "httpx", "httpx2"))
def test_streaming_request_body_is_never_read_ahead_or_replayed(receiver, app, kind):
    reads = []

    def chunks():
        for chunk in (b'{"user_id":', b'"synthetic-stream-user"}'):
            reads.append(chunk)
            yield chunk

    assert drive(kind, app.url + "/streamed-request", body=chunks()) == BODY
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert drive(kind, app.url + "/streamed-request", body=chunks()) == BODY
        assert hue.force_flush()
    assert app.requests[0] == app.requests[1]
    assert app.requests[0][2] == b'{"user_id":"synthetic-stream-user"}'
    assert len(reads) == 4
    assert len(http_spans(receiver)) == 1


def test_oversized_request_uses_the_same_bounded_marker(receiver, app):
    request = json.dumps({"text": "x" * (1024 * 1024 + 1)}).encode()
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert drive("requests", app.url + "/large-request", body=request) == BODY
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert fields["input.value"] == {
        "hue.truncated": True,
        "hue.truncated_bytes": len(request),
    }
    assert fields["http.request.body.size"] == len(request)
    assert "input.value" in fields["hue.truncated"]
    assert receiver.blob_requests == 0


def test_oversized_string_request_keeps_its_wire_byte_size(receiver, app):
    body = "x" * (1024 * 1024 + 41)
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        response = requests.post(
            app.url + "/large-string", data=body, headers={"Content-Type": "text/plain"}
        )
        assert response.content == BODY
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert app.requests[0][2] == body.encode()
    assert fields["http.request.body.size"] == len(body.encode())
    assert fields["input.value"] == {
        "hue.truncated": True,
        "hue.truncated_bytes": len(body.encode()),
    }
    assert "input.value" in fields["hue.truncated"]


@pytest.mark.parametrize("kind", TRANSPORTS)
def test_oversized_body_is_marked_without_losing_http_identity(receiver, app, kind):
    app.body = b"x" * (1024 * 1024 + 71)
    app.content_type = "text/plain"
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert drive(kind, app.url + "/large") == app.body
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert fields["http.response.body.size"] == len(app.body)
    output = fields["output.value"]
    assert output == {"hue.truncated": True, "hue.truncated_bytes": len(app.body)}
    assert "output.value" in fields["hue.truncated"]
    assert receiver.blob_requests == 0


def test_redactor_cannot_turn_a_truncated_http_body_into_complete_evidence(receiver, app):
    app.body = b"x" * (1024 * 1024 + 37)
    app.content_type = "text/plain"
    callbacks = []

    def redact(key, value):
        if key == "output.value":
            callbacks.append(value)
            return {}
        return value

    with Hue(receiver.url, "synthetic-http-key", live_spans=False, redactor=redact) as hue:
        assert drive("requests", app.url + "/redacted-cut") == app.body
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert callbacks == [{"hue.truncated": True, "hue.truncated_bytes": len(app.body)}]
    assert fields["output.value"] == {
        "hue.truncated": True,
        "hue.truncated_bytes": len(app.body),
    }
    assert "output.value" in fields["hue.truncated"]


@pytest.mark.parametrize("kind", TRANSPORTS)
def test_binary_response_records_size_without_body(receiver, app, kind):
    app.body = bytes(range(256))
    app.content_type = "application/octet-stream"
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert drive(kind, app.url + "/binary") == app.body
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert fields["http.response.body.size"] == 256
    assert "output.value" not in fields


@pytest.mark.parametrize("kind", ("requests", *HTTPX_TRANSPORTS, "aiohttp", "urllib3"))
def test_gzip_decode_behavior_is_unchanged(receiver, app, kind):
    baseline = drive(kind, app.url + "/gzip")
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert drive(kind, app.url + "/gzip") == baseline == BODY
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert json.loads(fields["output.value"]) == PAYLOAD


@pytest.mark.parametrize("kind", TRANSPORTS)
def test_chunked_response_is_observed_without_changing_framing(receiver, app, kind):
    value = {"items": [{"index": index, "text": "synthetic-chunk"} for index in range(700)]}
    app.body = json.dumps(value).encode()
    baseline = drive(kind, app.url + "/chunked", stream=True)
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert drive(kind, app.url + "/chunked", stream=True) == baseline == app.body
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert json.loads(fields["output.value"]) == value
    assert fields["http.response.body.size"] == len(app.body)


def test_complete_text_between_sixteen_kib_and_one_mib_keeps_its_content(receiver, app):
    value = {"text": "synthetic-long-body-" * 2000, "user_id": "synthetic-user"}
    app.body = json.dumps(value).encode()
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert drive("requests", app.url + "/long-text") == app.body
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert json.loads(fields["output.value"]) == value
    assert "output.value" not in fields.get("hue.truncated", [])


def test_declared_latin1_request_and_response_capture_actual_text(receiver, app):
    app.body = b"caf\xe9"
    app.content_type = "text/plain; charset=iso-8859-1"
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        response = requests.post(
            app.url + "/latin1", data=app.body, headers={"Content-Type": app.content_type}
        )
        assert response.content == app.body
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert json.loads(fields["input.value"]) == {"body": "café"}
    assert json.loads(fields["output.value"]) == "café"


def test_declared_form_charset_controls_percent_decoding(receiver, app):
    body = b"q=caf%E9"
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        response = requests.post(
            app.url + "/latin1-form",
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded; charset=iso-8859-1"},
        )
        assert response.content == BODY
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert json.loads(fields["input.value"]) == {"q": "café"}


@pytest.mark.parametrize(
    (
        "request_body",
        "request_mime",
        "expected_input",
        "response_body",
        "response_mime",
        "expected_output",
    ),
    (
        (
            "héllo".encode(),
            "text/plain; charset=utf-8",
            {"body": "héllo"},
            "response café".encode(),
            "text/plain; charset=utf-8",
            "response café",
        ),
        (
            b"q=hello&tag=first&tag=second",
            "application/x-www-form-urlencoded",
            {"q": "hello", "tag": ["first", "second"]},
            b"ok",
            "text/plain",
            "ok",
        ),
        (
            b'{"user_id":"synthetic-user","count":2}',
            "application/json",
            {"user_id": "synthetic-user", "count": 2},
            BODY,
            "application/json",
            PAYLOAD,
        ),
    ),
)
def test_recorded_http_values_use_json_mime_and_keep_actual_wire_content_types(
    receiver,
    app,
    request_body,
    request_mime,
    expected_input,
    response_body,
    response_mime,
    expected_output,
):
    app.body = response_body
    app.content_type = response_mime
    target = app.url + "/mime"
    headers = {"Content-Type": request_mime}
    baseline = requests.post(target, data=request_body, headers=headers).content
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert requests.post(target, data=request_body, headers=headers).content == baseline
        assert hue.force_flush()
    assert baseline == response_body
    assert app.requests[0] == app.requests[1]
    fields = attributes(http_spans(receiver)[0])
    assert json.loads(fields["input.value"]) == expected_input
    assert json.loads(fields["output.value"]) == expected_output
    assert fields["input.mime_type"] == fields["output.mime_type"] == "application/json"
    assert fields["http.request.header.content_type"] == request_mime
    assert fields["http.response.header.content_type"] == response_mime


@pytest.mark.parametrize(
    ("mime", "body"),
    (("text/plain; charset=synthetic-invalid", b"ascii"), ("text/plain; charset=utf-8", b"\xff")),
)
def test_undecodable_bodies_are_omitted_without_inventing_characters(receiver, app, mime, body):
    app.body = body
    app.content_type = mime
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        response = requests.post(
            app.url + "/undecodable", data=body, headers={"Content-Type": mime}
        )
        assert response.content == body
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert fields["http.response.body.size"] == len(body)
    assert "input.value" not in fields
    assert "output.value" not in fields


@pytest.mark.parametrize("kind", ("requests", "urllib3", "urllib3-preloaded", *HTTPX_TRANSPORTS))
def test_raw_compressed_reads_preserve_bytes_and_capture_decoded_content(receiver, app, kind):
    def read():
        url = app.url + "/gzip"
        if kind == "requests":
            with requests.get(url, stream=True) as response:
                return response.raw.read(decode_content=False)
        if kind.startswith("urllib3"):
            import urllib3

            with urllib3.PoolManager() as client:
                if kind == "urllib3-preloaded":
                    return client.request("GET", url, decode_content=False).data
                response = client.request("GET", url, preload_content=False)
                try:
                    return response.read(decode_content=False)
                finally:
                    response.close()
        httpx = importlib.import_module(kind.partition("-")[0])

        if not kind.endswith("-async"):
            with httpx.Client(trust_env=False) as client:
                with client.stream("GET", url) as response:
                    return b"".join(response.iter_raw())

        async def run():
            async with httpx.AsyncClient(trust_env=False) as client:
                async with client.stream("GET", url) as response:
                    return b"".join([chunk async for chunk in response.aiter_raw()])

        return asyncio.run(run())

    baseline = read()
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert read() == baseline
        assert hue.force_flush()
    assert gzip.decompress(baseline) == BODY
    fields = attributes(http_spans(receiver)[0])
    assert fields["http.response.body.size"] == len(baseline)
    assert json.loads(fields["output.value"]) == PAYLOAD


@pytest.mark.parametrize(
    ("session_auto", "request_auto"), ((False, None), (True, False), (False, True))
)
def test_aiohttp_decompression_choice_preserves_bytes_and_honest_capture(
    receiver, app, session_auto, request_auto
):
    import aiohttp

    async def read():
        async with aiohttp.ClientSession(auto_decompress=session_auto) as client:
            options = {} if request_auto is None else {"auto_decompress": request_auto}
            async with client.get(app.url + "/gzip", **options) as response:
                return await response.read()

    baseline = asyncio.run(read())
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert asyncio.run(read()) == baseline
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert fields["http.response.body.size"] == len(baseline)
    decoded = session_auto if request_auto is None else request_auto
    if decoded:
        assert baseline == BODY
        assert json.loads(fields["output.value"]) == PAYLOAD
    else:
        assert gzip.decompress(baseline) == BODY
        assert json.loads(fields["output.value"]) == PAYLOAD


@pytest.mark.parametrize("encoding", ("gzip", "x-gzip", "deflate", "raw-deflate", "br", "gzip, br"))
def test_compressed_capture_preserves_wire_bytes_and_redacts(receiver, app, encoding):
    import brotli

    payload = {"ok": True, "access_token": "synthetic-private-value", "ordinary": "redact-me"}
    plain = json.dumps(payload).encode()
    if encoding == "raw-deflate":
        compressor = zlib.compressobj(wbits=-15)
        body = compressor.compress(plain) + compressor.flush()
    elif encoding == "deflate":
        body = zlib.compress(plain)
    elif encoding == "br":
        body = brotli.compress(plain)
    else:
        body = gzip.compress(plain, mtime=0)
        if encoding == "gzip, br":
            body = brotli.compress(body)
    app.body = body
    app.content_encoding = "deflate" if encoding == "raw-deflate" else encoding

    def redact(_key, value):
        if isinstance(value, dict) and value.get("ordinary") == "redact-me":
            return {**value, "ordinary": "[removed]"}
        return value

    with Hue(receiver.url, "synthetic-http-key", live_spans=False, redactor=redact) as hue:
        request = urllib.request.Request(
            app.url + "/compressed",
            data=body,
            headers={"Content-Type": "application/json", "Content-Encoding": app.content_encoding},
        )
        with urllib.request.urlopen(request) as response:
            assert response.read() == body
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    expected = {"ok": True, "access_token": "[redacted]", "ordinary": "[removed]"}
    assert json.loads(fields["input.value"]) == expected
    assert json.loads(fields["output.value"]) == expected
    assert fields["http.response.body.size"] == len(body)
    assert app.requests[0][2] == body


@pytest.mark.parametrize("options", ({"capture_content": False}, {"capture_http_bodies": False}))
def test_compressed_capture_opt_out_never_decodes(receiver, app, monkeypatch, options):
    from hue_sdk import _http_capture

    decoded = []
    monkeypatch.setattr(_http_capture, "decode_body", lambda *args: decoded.append(args))
    with Hue(receiver.url, "synthetic-http-key", live_spans=False, **options) as hue:
        with urllib.request.urlopen(app.url + "/gzip") as response:
            assert gzip.decompress(response.read()) == BODY
        assert hue.force_flush()
    assert decoded == []
    fields = attributes(http_spans(receiver)[0])
    assert "output.value" not in fields


@pytest.mark.parametrize(
    "kind",
    ("over-limit", "malformed", "incomplete", "unknown", "missing-brotli", "layers", "members"),
)
def test_compressed_capture_failure_keeps_application_bytes(receiver, app, monkeypatch, kind):
    import brotli

    app.content_encoding = "gzip"
    if kind == "over-limit":
        app.body = gzip.compress(b"x" * (2 * 1024 * 1024))
    elif kind == "malformed":
        app.body = b"invalid gzip bytes"
    elif kind == "incomplete":
        app.body = gzip.compress(BODY)[:-1]
    elif kind == "unknown":
        app.content_encoding = "unrecognized"
        app.body = b"opaque bytes"
    elif kind == "layers":
        app.body = BODY
        app.content_encoding = ",".join(["gzip"] * 9)
        for _ in range(9):
            app.body = gzip.compress(app.body)
    elif kind == "members":
        app.body = gzip.compress(b"") * 17
    else:
        app.content_encoding = "br"
        app.body = brotli.compress(BODY)
        monkeypatch.setitem(sys.modules, "brotli", None)
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        with urllib.request.urlopen(app.url + "/compressed") as response:
            assert response.read() == app.body
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert fields["http.response.body.size"] == len(app.body)
    if kind == "unknown":
        assert "output.value" not in fields
    else:
        assert fields["output.value"]["hue.truncated"] is True


def test_early_close_of_raw_compressed_stream_records_only_a_marker(receiver, app):
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        with urllib.request.urlopen(app.url + "/gzip") as response:
            assert response.read(3) == gzip.compress(BODY, mtime=0)[:3]
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert fields["http.response.body.size"] == 3
    assert fields["output.value"]["hue.truncated"] is True


@pytest.mark.parametrize("kind", ("requests", *HTTPX_TRANSPORTS, "urllib", "aiohttp", "urllib3"))
def test_response_read_failure_preserves_the_client_exception(receiver, app, kind):
    app.incomplete = True
    with pytest.raises(Exception) as baseline:
        drive(kind, app.url + "/incomplete", stream=kind != "urllib")
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        with pytest.raises(type(baseline.value)):
            drive(kind, app.url + "/incomplete", stream=kind != "urllib")
        assert hue.force_flush()
    (span,) = http_spans(receiver)
    fields = attributes(span)
    assert "output.value" not in fields or isinstance(fields["output.value"], dict)


def test_urllib_silent_short_read_keeps_partial_body_marked(receiver, app):
    app.incomplete = True
    baseline = drive("urllib", app.url + "/short-read", stream=True)
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert drive("urllib", app.url + "/short-read", stream=True) == baseline == BODY
        assert hue.force_flush()
    fields = attributes(http_spans(receiver)[0])
    assert fields["output.value"]["hue.truncated"] is True
    assert "output.value" in fields["hue.truncated"]


@pytest.mark.parametrize("kind", ("aiohttp", "httpx", "httpx2"))
def test_async_response_cancellation_preserves_task_and_context(receiver, app, kind):
    app.body_gate = Event()

    async def run():
        started = asyncio.Event()

        async def read():
            if kind == "aiohttp":
                import aiohttp

                async with aiohttp.ClientSession() as client:
                    async with client.get(app.url + "/cancelled") as response:
                        started.set()
                        await response.read()
            else:
                httpx = importlib.import_module(kind.partition("-")[0])

                async with httpx.AsyncClient(trust_env=False) as client:
                    async with client.stream("GET", app.url + "/cancelled") as response:
                        started.set()
                        await response.aread()

        task = asyncio.create_task(read())
        await asyncio.wait_for(started.wait(), timeout=2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert task.cancelled()

    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        try:
            with hue.span("cancelled scope"):
                asyncio.run(run())
        finally:
            app.body_gate.set()
        with hue.span("after cancellation") as after:
            assert drive("requests", app.url + "/after-cancel") == BODY
        assert hue.force_flush()
    spans = http_spans(receiver)
    assert len(spans) == 2
    normal = next(span for span in spans if attributes(span)["url.full"].endswith("/after-cancel"))
    assert normal.parent_span_id.hex() == after.span_id


def test_shutdown_finishes_orphan_response_without_reading_it(receiver, app):
    hue = Hue(receiver.url, "synthetic-http-key", live_spans=False)
    response = urllib.request.urlopen(app.url + "/orphan")
    try:
        assert hue.shutdown()
        (span,) = http_spans(receiver)
        assert "output.value" not in attributes(span)
        assert response.read() == BODY
    finally:
        response.close()
        hue.shutdown_safe()


@pytest.mark.parametrize("kind", TRANSPORTS)
def test_redirects_record_each_actual_wire_url_and_status(receiver, app, kind):
    app.redirects["/redirect"] = app.url + "/final?tag=redirected"

    def request():
        url = app.url + "/redirect?tag=original"
        if kind == "requests":
            return requests.get(url).content
        if kind in HTTPX_TRANSPORTS:
            httpx = importlib.import_module(kind.partition("-")[0])

            if not kind.endswith("-async"):
                with httpx.Client(follow_redirects=True, trust_env=False) as client:
                    return client.get(url).content

            async def run():
                async with httpx.AsyncClient(follow_redirects=True, trust_env=False) as client:
                    return (await client.get(url)).content

            return asyncio.run(run())
        if kind == "urllib":
            with urllib.request.urlopen(url) as response:
                return response.read()
        if kind == "aiohttp":
            import aiohttp

            async def run():
                async with aiohttp.ClientSession() as client:
                    async with client.get(url) as response:
                        return await response.read()

            return asyncio.run(run())
        if kind == "httplib2":
            import httplib2

            client = httplib2.Http(proxy_info=None)
            try:
                return client.request(url)[1]
            finally:
                client.close()
        import urllib3

        with urllib3.PoolManager() as client:
            return client.request("GET", url).data

    assert request() == BODY
    baseline = app.requests[:]
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        assert request() == BODY
        assert hue.force_flush()
    assert app.requests[2:] == baseline
    spans = http_spans(receiver)
    assert len(spans) == 2
    recorded = sorted(
        (attributes(span)["url.full"], attributes(span)["http.response.status_code"])
        for span in spans
    )
    assert recorded == [(app.url + "/final", 200), (app.url + "/redirect", 302)]


@pytest.mark.parametrize("kind", ("requests", "httpx", "httpx2"))
@pytest.mark.parametrize("failure", (False, True))
def test_foreign_processor_error_preserves_http_result_or_original_error(
    receiver, app, caplog, monkeypatch, kind, failure
):
    processor_error = RuntimeError("synthetic-processor-failure")
    caplog.set_level(logging.ERROR, logger="opentelemetry.sdk.trace")

    class BrokenProcessor(SpanProcessor):
        def on_end(self, _span):
            raise processor_error

    provider = TracerProvider(shutdown_on_exit=False)
    provider.add_span_processor(BrokenProcessor())
    error = requests.ConnectionError("synthetic-request-failure")

    def fail(*_args, **_kwargs):
        raise error

    try:
        with monkeypatch.context() as patch:
            if failure and kind == "requests":
                patch.setattr(requests.adapters.HTTPAdapter, "send", fail)
            with Hue(
                receiver.url, "synthetic-http-key", live_spans=False, tracer_provider=provider
            ) as hue:
                if kind == "requests":
                    if failure:
                        with pytest.raises(requests.ConnectionError) as caught:
                            requests.get(app.url + "/processor")
                        assert caught.value is error
                        patch.undo()
                    else:
                        assert requests.get(app.url + "/processor").content == BODY
                else:
                    httpx = importlib.import_module(kind.partition("-")[0])

                    error = httpx.RequestError("synthetic-request-failure")
                    transport = httpx.MockTransport(fail) if failure else None
                    with httpx.Client(transport=transport, trust_env=False) as client:
                        if failure:
                            with pytest.raises(httpx.RequestError) as caught:
                                client.get(app.url + "/processor")
                            assert caught.value is error
                        else:
                            assert client.get(app.url + "/processor").content == BODY
                flushed = hue.force_flush()
                issues = hue.export_status.instrumentation_failures
                diagnostics = [
                    record
                    for record in caplog.records
                    if record.name == "opentelemetry.sdk.trace"
                    and record.exc_info is not None
                    and record.exc_info[1] is processor_error
                ]
                # OpenTelemetry 1.46 began catching callback errors and continuing fanout.
                if Version(version("opentelemetry-sdk")) >= Version("1.46"):
                    assert flushed
                    assert issues == 0
                    assert len(diagnostics) == 1
                    (span,) = http_spans(receiver)
                    fields = attributes(span)
                    if failure:
                        assert fields["error.type"] == type(error).__name__
                        assert "output.value" not in fields
                    else:
                        assert json.loads(fields["output.value"]) == PAYLOAD
                else:
                    assert not flushed
                    assert issues == 1
                    assert not diagnostics
                    assert not receiver.spans()
    finally:
        provider.shutdown()


def test_urllib_readinto_and_iteration_preserve_bytes(receiver, app):
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        with urllib.request.urlopen(app.url + "/readinto") as response:
            chunks = []
            buffer = bytearray(7)
            while count := response.readinto(buffer):
                chunks.append(bytes(buffer[:count]))
            assert b"".join(chunks) == BODY
        with urllib.request.urlopen(app.url + "/iterate") as response:
            assert b"".join(response) == BODY
        assert hue.force_flush()
    assert len(http_spans(receiver)) == 2
    assert all(
        json.loads(attributes(span)["output.value"]) == PAYLOAD for span in http_spans(receiver)
    )


def test_unread_and_partly_read_streams_close_without_extra_reads(receiver, app):
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        for path, count in (("/unread", 0), ("/partial", 7)):
            with urllib.request.urlopen(app.url + path) as response:
                if count:
                    assert response.read(count) == BODY[:count]
        assert hue.force_flush()
    assert len(http_spans(receiver)) == 2
    for span in http_spans(receiver):
        fields = attributes(span)
        assert "output.value" not in fields or "synthetic-item" not in fields["output.value"]


def test_existing_matching_client_span_receives_content_without_nested_span(receiver, app):
    provider = TracerProvider(shutdown_on_exit=False)
    try:
        with Hue(
            receiver.url, "synthetic-http-key", tracer_provider=provider, live_spans=False
        ) as hue:
            with provider.get_tracer("application").start_as_current_span(
                "existing HTTP",
                kind=SpanKind.CLIENT,
                attributes={"http.request.method": "POST", "url.full": app.url + "/existing"},
            ):
                assert drive("requests", app.url + "/existing") == BODY
            assert hue.force_flush()
        (span,) = http_spans(receiver)
        assert span.name == "POST"
        assert json.loads(attributes(span)["output.value"]) == PAYLOAD
        assert trace.get_tracer_provider() is not provider
        with provider.get_tracer("application").start_as_current_span("still open") as span:
            assert span.is_recording()
    finally:
        provider.shutdown()


def test_multiple_clients_shutdown_and_reinstall_preserve_capture(receiver, app):
    original_send = requests.adapters.HTTPAdapter.send
    original_finders = sys.meta_path[:]
    first = Hue(receiver.url, "synthetic-http-key", live_spans=False)
    patched_send = requests.adapters.HTTPAdapter.send
    second = Hue(receiver.url, "synthetic-http-key", live_spans=False)
    assert requests.adapters.HTTPAdapter.send is patched_send
    try:
        with first.span("first"):
            drive("requests", app.url + "/first")
        assert first.force_flush()
        first.shutdown()
        with second.span("second"):
            drive("requests", app.url + "/second")
        assert second.force_flush()
    finally:
        first.shutdown_safe()
        second.shutdown_safe()
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as third:
        drive("requests", app.url + "/third")
        assert third.force_flush()
    assert sorted(attributes(span)["url.full"] for span in http_spans(receiver)) == [
        app.url + "/first",
        app.url + "/second",
        app.url + "/third",
    ]
    assert drive("requests", app.url + "/after-shutdown") == BODY
    assert requests.adapters.HTTPAdapter.send is original_send
    assert sys.meta_path == original_finders


def test_shutdown_preserves_later_application_wrapper(receiver, app):
    original = requests.adapters.HTTPAdapter.send
    hue = Hue(receiver.url, "synthetic-http-key", live_spans=False)
    wrapped = requests.adapters.HTTPAdapter.send
    calls = []

    def application_send(*args, **kwargs):
        calls.append(True)
        return wrapped(*args, **kwargs)

    requests.adapters.HTTPAdapter.send = application_send
    try:
        assert hue.shutdown()
        assert requests.adapters.HTTPAdapter.send is application_send
        assert drive("requests", app.url + "/after-shutdown") == BODY
        assert calls == [True]
    finally:
        hue.shutdown_safe()
        requests.adapters.HTTPAdapter.send = original


def test_second_client_wraps_a_replaced_method_once_and_preserves_its_owner(receiver, app):
    script = """
import sys
import requests
from hue_sdk import Hue
receiver, app = sys.argv[1:]
baseline = requests.get(app + '/baseline').content
original = requests.adapters.HTTPAdapter.send
first = Hue(receiver, 'synthetic-first-key', live_spans=False)
second = None
first_wrapper = requests.adapters.HTTPAdapter.send
error = requests.ConnectionError('synthetic-application-wrapper-failure')
calls = []
def application_send(adapter, request, *args, **kwargs):
    calls.append(request.url)
    if request.url == app + '/failed':
        raise error
    return first_wrapper(adapter, request, *args, **kwargs)
try:
    with first.span('first'):
        assert requests.get(app + '/first').content == baseline
    assert first.force_flush()
    requests.adapters.HTTPAdapter.send = application_send
    second = Hue(receiver, 'synthetic-second-key', live_spans=False)
    assert requests.adapters.HTTPAdapter.send is not application_send
    with second.span('second'):
        try:
            requests.get(app + '/failed')
        except requests.ConnectionError as caught:
            assert caught is error
        else:
            raise AssertionError('application exception was lost')
        assert requests.get(app + '/second').content == baseline
    assert second.force_flush()
    assert first.shutdown()
    assert requests.get(app + '/after-first-shutdown').content == baseline
    assert second.force_flush()
    assert second.export_status.instrumentation_failures == 0
    assert calls.count(app + '/failed') == calls.count(app + '/second') == 1
    assert second.shutdown()
    assert requests.adapters.HTTPAdapter.send is application_send
    assert requests.get(app + '/after-shutdown').content == baseline
finally:
    first.shutdown_safe()
    if second is not None:
        second.shutdown_safe()
    requests.adapters.HTTPAdapter.send = original
"""
    subprocess.run(
        [sys.executable, "-I", "-c", script, receiver.url, app.url], check=True, timeout=20
    )
    spans = http_spans(receiver)
    assert len(spans) == 4
    by_url = {attributes(span)["url.full"]: span for span in spans}
    parents = {
        span.name: span.span_id for span in receiver.spans() if span.name in {"first", "second"}
    }
    assert by_url[app.url + "/first"].parent_span_id == parents["first"]
    assert by_url[app.url + "/failed"].parent_span_id == parents["second"]
    assert by_url[app.url + "/second"].parent_span_id == parents["second"]
    assert not any(path == "/failed" for path, _, _ in app.requests)


def test_slack_sync_and_async_clients_record_real_transports(receiver, app, monkeypatch):
    from slack_sdk import WebClient
    from slack_sdk.web.async_client import AsyncWebClient

    for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY"):
        monkeypatch.delenv(key, raising=False)
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        client = WebClient(token="synthetic-slack-token", base_url=app.url + "/slack/")
        assert client.chat_postMessage(channel="synthetic-channel", text="hello")["ok"]

        async def run():
            client = AsyncWebClient(token="synthetic-slack-token", base_url=app.url + "/slack/")
            return await client.chat_postMessage(channel="synthetic-channel", text="hello")

        assert asyncio.run(run())["ok"]
        assert hue.force_flush()
    assert len(http_spans(receiver)) == 2
    for span in http_spans(receiver):
        fields = attributes(span)
        assert json.loads(fields["input.value"])["channel"] == "synthetic-channel"
        assert json.loads(fields["output.value"]) == PAYLOAD
    assert all(b"synthetic-slack-token" not in body for _, _, body in receiver.requests)


def test_aiohttp_custom_serializer_runs_once_and_captures_actual_relative_request(receiver, app):
    import aiohttp

    serialized = []

    def serialize(value):
        serialized.append(value.copy())
        return json.dumps({**value, "serialization": len(serialized)})

    async def run():
        async with aiohttp.ClientSession(base_url=app.url, json_serialize=serialize) as client:
            value = {"user_id": "synthetic-original"}
            value["user_id"] = "synthetic-changed-before-send"
            async with client.post("/relative?tag=synthetic-tag", json=value) as response:
                assert await response.read() == BODY

    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        asyncio.run(run())
        assert hue.force_flush()
    assert serialized == [{"user_id": "synthetic-changed-before-send"}]
    (path, _, body) = app.requests[0]
    assert path == "/relative?tag=synthetic-tag"
    sent = json.loads(body)
    assert sent == {"user_id": "synthetic-changed-before-send", "serialization": 1}
    fields = attributes(http_spans(receiver)[0])
    assert fields["url.full"] == app.url + "/relative"
    assert json.loads(fields["input.value"]) == {"tag": "synthetic-tag", **sent}


def test_aiohttp_multipart_stream_is_not_misrepresented_as_an_empty_request(receiver, app):
    import aiohttp

    payload = b"synthetic-multipart-file-bytes"

    async def run():
        form = aiohttp.FormData()
        form.add_field(
            "file", io.BytesIO(payload), filename="synthetic.txt", content_type="text/plain"
        )
        async with aiohttp.ClientSession() as client:
            async with client.post(app.url + "/multipart", data=form) as response:
                assert await response.read() == BODY

    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        asyncio.run(run())
        assert hue.force_flush()
    assert payload in app.requests[0][2]
    fields = attributes(http_spans(receiver)[0])
    assert fields["http.request.method"] == "POST"
    assert "input.value" not in fields
    assert json.loads(fields["output.value"]) == PAYLOAD


def test_aiohttp_simultaneous_empty_responses_finish_independently_without_reads(receiver, app):
    import aiohttp

    async def run(hue):
        async with aiohttp.ClientSession() as client:
            app.status = 204
            first = await client.get(app.url + "/empty-one")
            second = await client.get(app.url + "/empty-two")
            app.status = 200
            head = await client.head(app.url + "/head")
            try:
                assert first.content is second.content
                assert hue.force_flush()
                spans = http_spans(receiver)
                assert len(spans) == 3
                recorded = {attributes(span)["url.full"]: attributes(span) for span in spans}
                assert recorded[app.url + "/empty-one"]["http.response.status_code"] == 204
                assert recorded[app.url + "/empty-two"]["http.response.status_code"] == 204
                assert recorded[app.url + "/head"]["http.request.method"] == "HEAD"
                for fields in recorded.values():
                    assert fields["http.response.body.size"] == 0
                    assert json.loads(fields["output.value"]) == ""
                assert await first.read() == await second.read() == await head.read() == b""
            finally:
                first.release()
                second.release()
                head.release()

    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        asyncio.run(run(hue))
    assert len(app.requests) == 3


def test_google_api_client_httplib2_and_authorized_session(receiver, app):
    import httplib2
    from google.auth.credentials import AnonymousCredentials
    from google.auth.transport.requests import AuthorizedSession
    from googleapiclient.http import HttpRequest

    class AuthorizedHttp:
        def __init__(self):
            self.session = AuthorizedSession(AnonymousCredentials())

        def request(self, uri, method="GET", body=None, headers=None, **_kwargs):
            result = self.session.request(method, uri, data=body, headers=headers)
            response = httplib2.Response({"status": str(result.status_code), **result.headers})
            return response, result.content

    def postprocess(_response, body):
        return json.loads(body)

    stock = httplib2.Http(proxy_info=None)
    authorized = AuthorizedHttp()
    try:
        with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
            for transport in (stock, authorized):
                request = HttpRequest(
                    transport,
                    postprocess,
                    app.url + "/gmail/v1/users/me/messages?maxResults=5",
                    method="GET",
                )
                assert request.execute(num_retries=0) == PAYLOAD
            assert hue.force_flush()
        assert len(http_spans(receiver)) == 2
        assert all(
            json.loads(attributes(span)["output.value"]) == PAYLOAD for span in http_spans(receiver)
        )
    finally:
        stock.close()
        authorized.session.close()


def test_pipedream_uses_real_httpx_transport(receiver, app):
    from pipedream import Pipedream

    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        client = Pipedream(base_url=app.url, access_token="synthetic-pipedream-token")
        result = client.actions.run(id="synthetic-action", external_user_id="synthetic-user")
        assert result is not None
        assert hue.force_flush()
    (span,) = http_spans(receiver)
    fields = attributes(span)
    assert fields["http.request.method"] == "POST"
    assert json.loads(fields["input.value"])["external_user_id"] == "synthetic-user"
    assert json.loads(fields["output.value"]) == PAYLOAD


OAUTH_CODE = "placeholder-oauth-code"
PKCE_VERIFIER = "placeholder-pkce-verifier"
OAUTH_ASSERTION = "placeholder-oauth-assertion"
QUERY_SIGNATURE = "placeholder-query-signature"
QUERY_SIG = "placeholder-query-sig"
SESSION_VALUE = "placeholder-session-value"
SID_VALUE = "placeholder-sid-value"
AMZ_SECURITY_TOKEN = "placeholder-amz-security-token"
AMZ_SIGNATURE = "placeholder-amz-signature"
KNOWN_TOKEN = "placeholder-known-token"
CLIENT_SECRET = "placeholder-client-secret"
RESOURCE_CODE = "placeholder-resource-code"
WITHHELD = (
    OAUTH_CODE,
    PKCE_VERIFIER,
    OAUTH_ASSERTION,
    QUERY_SIGNATURE,
    QUERY_SIG,
    SESSION_VALUE,
    SID_VALUE,
    AMZ_SECURITY_TOKEN,
    AMZ_SIGNATURE,
    KNOWN_TOKEN,
    CLIENT_SECRET,
)


def _presigned_query() -> str:
    return urllib.parse.urlencode(
        {
            "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
            "X-Amz-Date": "20260101T000000Z",
            "X-Amz-Signature": AMZ_SIGNATURE,
            "X-Amz-Security-Token": AMZ_SECURITY_TOKEN,
            "signature": QUERY_SIGNATURE,
            "sig": QUERY_SIG,
            "session": SESSION_VALUE,
            "sid": SID_VALUE,
            "token": KNOWN_TOKEN,
        }
    )


def _oauth_form() -> dict[str, str]:
    return {
        "grant_type": "authorization_code",
        "code": OAUTH_CODE,
        "code_verifier": PKCE_VERIFIER,
        "assertion": OAUTH_ASSERTION,
        "client_id": "placeholder-client-id",
        "client_secret": CLIENT_SECRET,
        "token": KNOWN_TOKEN,
    }


def _export_payload(receiver) -> bytes:
    return b"".join(body for _, _, body in receiver.requests)


def _post_form(kind: str, url: str, form: dict[str, str]) -> None:
    body = urllib.parse.urlencode(form).encode()
    headers = {"Content-Type": "application/x-www-form-urlencoded"}
    if kind == "requests":
        response = requests.post(url, data=body, headers=headers)
        assert response.status_code == 200
        return
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    with urllib.request.urlopen(request) as response:
        assert response.status == 200
        response.read()


@pytest.mark.parametrize("kind", ("requests", "urllib"))
def test_oauth_form_and_presigned_query_are_redacted_before_export(receiver, app, kind):
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        _post_form(kind, f"{app.url}/oauth/token?{_presigned_query()}", _oauth_form())
        assert hue.force_flush()
    (span,) = http_spans(receiver)
    fields = attributes(span)
    assert fields["url.full"] == app.url + "/oauth/token"
    recorded = json.loads(fields["input.value"])
    assert recorded["grant_type"] == "authorization_code"
    assert recorded["client_id"] == "placeholder-client-id"
    assert recorded["X-Amz-Algorithm"] == "AWS4-HMAC-SHA256"
    for key in (
        "code",
        "code_verifier",
        "assertion",
        "signature",
        "sig",
        "session",
        "sid",
        "X-Amz-Signature",
        "X-Amz-Security-Token",
        "token",
        "client_secret",
    ):
        assert recorded[key] == "[redacted]"
    payload = _export_payload(receiver)
    for secret in WITHHELD:
        assert secret.encode() not in payload


def test_presigned_get_query_is_redacted_and_a_lone_code_remains(receiver, app):
    query = _presigned_query() + "&" + urllib.parse.urlencode({"code": RESOURCE_CODE})
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        response = requests.get(f"{app.url}/object?{query}")
        assert response.status_code == 200
        assert hue.force_flush()
    (span,) = http_spans(receiver)
    fields = attributes(span)
    assert fields["url.full"] == app.url + "/object"
    recorded = json.loads(fields["input.value"])
    assert recorded["X-Amz-Algorithm"] == "AWS4-HMAC-SHA256"
    assert recorded["code"] == RESOURCE_CODE
    for key in (
        "signature",
        "sig",
        "session",
        "sid",
        "X-Amz-Signature",
        "X-Amz-Security-Token",
        "token",
    ):
        assert recorded[key] == "[redacted]"
    payload = _export_payload(receiver)
    for secret in WITHHELD:
        assert secret.encode() not in payload
    assert RESOURCE_CODE.encode() in payload


def test_json_oauth_body_is_redacted_before_export(receiver, app):
    with Hue(receiver.url, "synthetic-http-key", live_spans=False) as hue:
        response = requests.post(f"{app.url}/oauth/token", json=_oauth_form())
        assert response.status_code == 200
        assert hue.force_flush()
    (span,) = http_spans(receiver)
    recorded = json.loads(attributes(span)["input.value"])
    assert recorded["grant_type"] == "authorization_code"
    assert recorded["client_id"] == "placeholder-client-id"
    for key in ("code", "code_verifier", "assertion", "token", "client_secret"):
        assert recorded[key] == "[redacted]"
    payload = _export_payload(receiver)
    for secret in (OAUTH_CODE, PKCE_VERIFIER, OAUTH_ASSERTION, CLIENT_SECRET, KNOWN_TOKEN):
        assert secret.encode() not in payload


def test_import_hook_instruments_clients_first_imported_after_hue(receiver, app):
    script = """
import json, sys
from hue_sdk import Hue
assert 'aiohttp' not in sys.modules and 'httpx' not in sys.modules and 'httpx2' not in sys.modules
with Hue(sys.argv[1], 'synthetic-http-key', live_spans=False) as hue:
    import asyncio, aiohttp, httpx, httpx2
    with httpx.Client(trust_env=False) as client:
        assert client.get(sys.argv[2] + '/late-httpx').json()['ok']
    with httpx2.Client(trust_env=False) as client:
        assert client.get(sys.argv[2] + '/late-httpx2').json()['ok']
    async def run():
        async with aiohttp.ClientSession() as client:
            async with client.get(sys.argv[2] + '/late-aiohttp') as response:
                assert (await response.json())['ok']
    asyncio.run(run())
    assert hue.force_flush()
"""
    subprocess.run([sys.executable, "-c", script, receiver.url, app.url], check=True, timeout=20)
    assert len(http_spans(receiver)) == 3


def test_last_shutdown_during_first_import_preserves_the_import(receiver):
    script = """
import importlib, sys
from threading import Event, Thread
from hue_sdk import Hue
from hue_sdk import _http_capture as capture
assert 'httplib2' not in sys.modules
hue = Hue(sys.argv[1], 'synthetic-http-key', live_spans=False)
entered, proceed = Event(), Event()
original = capture._finder.find_spec
errors, imported = [], []
def paused(fullname, path=None, target=None):
    if fullname == 'httplib2':
        entered.set()
        assert proceed.wait(5)
    return original(fullname, path, target)
capture._finder.find_spec = paused
def load():
    try:
        imported.append(importlib.import_module('httplib2'))
    except BaseException as error:
        errors.append(error)
thread = Thread(target=load)
thread.start()
try:
    assert entered.wait(5)
    assert hue.shutdown()
finally:
    proceed.set()
    thread.join(5)
assert not thread.is_alive()
assert errors == []
assert imported[0].__name__ == 'httplib2'
"""
    subprocess.run([sys.executable, "-c", script, receiver.url], check=True, timeout=20)
