from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import time
from pathlib import Path

import pytest
from conftest import learn_no_upload_route
from opentelemetry import trace
from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import (
    ExportLogsServiceRequest,
    ExportLogsServiceResponse,
)
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
    ExportTraceServiceResponse,
)
from opentelemetry.sdk._logs import LoggerProvider
from opentelemetry.sdk._logs.export import (
    LogRecordExporter,
    LogRecordExportResult,
    SimpleLogRecordProcessor,
)
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from hue_sdk import Hue, ProjectValidationError, create_hue_safe
from hue_sdk.transport import MAX_CONTENT_BYTES, TRUNCATED_KEY

KEY = "synthetic-local-project-key"


def noise(length: int) -> str:
    """``length`` characters of random base64: text gzip cannot shrink below about 3/4."""
    return base64.b64encode(os.urandom(length))[:length].decode()


def attrs(span):
    return {attribute.key: attribute.value for attribute in span.attributes}


def body_of(log):
    return {entry.key: entry.value for entry in log.body.kvlist_value.values}


@pytest.mark.parametrize("create", [Hue, create_hue_safe])
def test_content_is_captured_by_default_and_redacted(receiver, create):
    with create(
        receiver.url,
        KEY,
        redactor=lambda field, value: "[redacted]" if value == "synthetic-secret" else value,
    ) as hue:
        with hue.span("root") as root:
            root.set_input("synthetic-secret")
            root.set_output("reply")
            with hue.model("synthetic-model", provider="synthetic") as model:
                model.set_input([{"role": "user", "content": "task"}])
                model.set_output([{"role": "assistant", "content": "reply"}])
                model.log_inference(output="reply")
            with hue.tool("lookup") as tool:
                tool.set_input({"query": "task"})
                tool.set_output({"answer": "result"})
        assert hue.force_flush()
    spans = {span.name: attrs(span) for span in receiver.spans()}
    assert spans["root"]["input.value"].string_value == '"[redacted]"'
    assert spans["root"]["output.value"].string_value == '"reply"'
    assert "gen_ai.input.messages" in spans["chat synthetic-model"]
    assert "gen_ai.output.messages" in spans["chat synthetic-model"]
    assert "gen_ai.tool.call.arguments" in spans["execute_tool lookup"]
    assert "gen_ai.tool.call.result" in spans["execute_tool lookup"]
    assert receiver.logs()
    assert all(b"synthetic-secret" not in body for _, _, body in receiver.requests)


def test_actual_trace_log_correlation_and_content(receiver):
    with Hue(receiver.url + "/", KEY, capture_content=True) as hue:
        assert hue.validate_project().slug == "synthetic-sdk"
        with hue.context(session_id="conversation", user_id="observed-user"):
            with hue.span("root") as root:
                root.set_input(None)
                root.set_output("")
                with hue.model("test-model", provider="synthetic") as model:
                    model.set_input([{"role": "user", "content": "hi"}])
                    model.set_usage(input_tokens=0)
                    model.log_inference(output=None)
                with hue.tool("lookup", call_id="call-1") as tool:
                    tool.set_input({"query": "test"})
                    tool.set_output({"answer": 42})
        assert hue.force_flush()
    spans = {span.name: span for span in receiver.spans()}
    root, model, tool = spans["root"], spans["chat test-model"], spans["execute_tool lookup"]
    assert len(root.trace_id) == 16 and len(root.span_id) == 8
    assert root.trace_id == model.trace_id == tool.trace_id
    assert model.parent_span_id == root.span_id == tool.parent_span_id
    assert attrs(root)["input.value"].string_value == "null"
    assert attrs(root)["output.value"].string_value == '""'
    assert attrs(model)["gen_ai.usage.input_tokens"].int_value == 0
    assert "gen_ai.usage.output_tokens" not in attrs(model)
    assert attrs(model)["gen_ai.conversation.id"].string_value == "conversation"
    assert attrs(tool)["user.id"].string_value == "observed-user"
    assert json.loads(attrs(tool)["gen_ai.tool.call.arguments"].string_value) == {"query": "test"}
    log = receiver.logs()[0]
    assert log.trace_id == model.trace_id and log.span_id == model.span_id
    assert log.event_name == "gen_ai.client.inference.operation.details"
    (field,) = log.body.kvlist_value.values
    assert field.key == "gen_ai.output.messages" and field.value.WhichOneof("value") is None
    assert attrs(log)["gen_ai.operation.name"].string_value == "chat"
    assert attrs(log)["gen_ai.provider.name"].string_value == "synthetic"
    assert attrs(log)["gen_ai.request.model"].string_value == "test-model"
    assert attrs(log)["gen_ai.conversation.id"].string_value == "conversation"
    assert "hue.capture_content" not in attrs(log)
    for path, headers, _ in receiver.requests:
        assert path.startswith("/api/v1/")
        assert headers["Authorization"] == f"Bearer {KEY}"
        if path.endswith(("/traces", "/logs")):
            assert headers["Content-Type"] == "application/x-protobuf"


@pytest.mark.parametrize("capture_content", [True, False])
def test_model_records_system_instructions_and_tool_definitions(receiver, capture_content):
    system_instructions = [{"type": "text", "content": "Answer in one sentence."}]
    tools = [
        {
            "type": "function",
            "name": "lookup",
            "description": "Look up an order",
            "parameters": {"type": "object", "properties": {"id": {"type": "string"}}},
        }
    ]
    with Hue(receiver.url, KEY, capture_content=capture_content) as hue:
        with hue.model(
            "synthetic-model",
            provider="synthetic",
            system_instructions=system_instructions,
            tools=tools,
        ) as model:
            model.log_inference(
                system_instructions=system_instructions,
                output=[{"role": "assistant", "parts": [{"type": "text", "content": "Shipped."}]}],
            )
        # A value that is not JSON is omitted and counted; the block still runs.
        with hue.model("synthetic-model", provider="synthetic", name="invalid", tools={1j}):
            pass
        assert hue.export_status.instrumentation_failures == (1 if capture_content else 0)
        hue.force_flush()
    spans = {span.name: attrs(span) for span in receiver.spans()}
    model_attributes, invalid = spans["chat synthetic-model"], spans["invalid"]
    assert "gen_ai.tool.definitions" not in invalid
    if not capture_content:
        assert "gen_ai.system_instructions" not in model_attributes
        assert "gen_ai.tool.definitions" not in model_attributes
        assert receiver.logs() == []
        return
    assert (
        json.loads(model_attributes["gen_ai.system_instructions"].string_value)
        == system_instructions
    )
    assert json.loads(model_attributes["gen_ai.tool.definitions"].string_value) == tools
    (log,) = receiver.logs()
    body = body_of(log)
    assert set(body) == {"gen_ai.output.messages", "gen_ai.system_instructions"}
    (part,) = body["gen_ai.system_instructions"].array_value.values
    assert {entry.key: entry.value.string_value for entry in part.kvlist_value.values} == {
        "type": "text",
        "content": "Answer in one sentence.",
    }


def test_tool_result_over_the_cap_is_cut_and_listed_not_omitted(receiver):
    # 640 Ki two-byte characters: 1.25 MiB of UTF-8, over the 1 MiB value cap. The result's
    # recorded prefix reaches Hue with the call, instead of the whole value being omitted.
    large = {"body": "\u00e9" * (640 * 1024), "pages": 3}
    with Hue(receiver.url, KEY, capture_content=True) as hue:
        # A receiver without the upload route (the loopback receiver) gets the value cut.
        learn_no_upload_route(hue)
        with hue.tool("read_document") as call:
            call.set_input({"id": "doc_1"})
            call.set_output(large)
        assert hue.export_status.instrumentation_failures == 0
        hue.force_flush()
    (span,) = [span for span in receiver.spans() if span.name == "execute_tool read_document"]
    attributes = attrs(span)
    result = attributes["gen_ai.tool.call.result"].string_value
    encoded = result.encode("utf-8")
    assert MAX_CONTENT_BYTES - 4 < len(encoded) <= MAX_CONTENT_BYTES
    assert result.startswith('{"body":"\u00e9\u00e9')
    assert [item.string_value for item in attributes[TRUNCATED_KEY].array_value.values] == [
        "gen_ai.tool.call.result"
    ]
    # Arguments within the cap are whole, and listed nowhere.
    assert json.loads(attributes["gen_ai.tool.call.arguments"].string_value) == {"id": "doc_1"}


def test_tool_records_the_mcp_server_that_handled_the_call(receiver):
    with Hue(receiver.url, KEY, capture_content=False) as hue:
        with hue.tool("get_thread", mcp={"name": "gmail", "version": "1.2.3"}):
            pass
        with hue.tool("get_thread", mcp={"name": ""}):
            pass
        assert hue.export_status.instrumentation_failures == 1
        hue.force_flush()
    labeled, unlabeled = [
        span for span in receiver.spans() if span.name == "execute_tool get_thread"
    ]
    assert attrs(labeled)["mcp.server.name"].string_value == "gmail"
    assert attrs(labeled)["mcp.server.version"].string_value == "1.2.3"
    assert "mcp.server.name" not in attrs(unlabeled)


HOSTED_TOOL_CALLS_FIXTURE = (
    Path(__file__).resolve().parents[2]
    / "sdk-typescript"
    / "tests"
    / "fixtures"
    / "hosted-tool-calls.json"
)


class _Model:
    """Stands in for an SDK response object: read through ``model_dump()`` like pydantic."""

    def __init__(self, data):
        self._data = data

    def model_dump(self):
        return self._data


@pytest.mark.parametrize("capture_content", [True, False])
def test_record_provider_tool_calls_records_hosted_calls_as_extension_spans(
    receiver, capture_content
):
    if not HOSTED_TOOL_CALLS_FIXTURE.is_file():
        pytest.skip("Shared fixtures are not part of this checkout")
    fixture = json.loads(HOSTED_TOOL_CALLS_FIXTURE.read_text(encoding="utf-8"))
    with Hue(receiver.url, KEY, capture_content=capture_content) as hue:
        with hue.context(session_id="hosted-session"):
            with hue.model("synthetic-model", provider="openai") as span:
                span.record_provider_tool_calls(
                    _Model(fixture["openai"]["response"]),
                    request=fixture["openai"]["request"],
                    servers={
                        "gmail": {
                            "name": None,
                            "version": "2.0",
                            "provider": "google.gmail",
                            "surface": "google.gmail/mcp",
                        }
                    },
                )
        with hue.model("synthetic-model", provider="anthropic", name="anthropic-call") as span:
            span.record_provider_tool_calls(
                fixture["anthropic"]["response"], request=fixture["anthropic"]["request"]
            )
        # Outside a model() block the provider is unknown: counted, nothing recorded.
        with hue.span("plain") as span:
            span.record_provider_tool_calls(fixture["openai"]["response"])
        assert hue.export_status.instrumentation_failures == 1
        hue.force_flush()
    spans = receiver.spans()
    by_name = {span.name: span for span in spans}

    def children(parent_name):
        parent = by_name[parent_name]
        return [span for span in spans if span.parent_span_id == parent.span_id]

    openai = children("chat synthetic-model")
    assert [span.name for span in openai] == [
        "execute_tool search_threads",
        "execute_tool create_draft",
        "execute_tool web_search",
        "execute_tool file_search",
        "execute_tool code_interpreter",
        "tools/list",
    ]
    named = {span.name: span for span in openai}

    def text(span, key):
        value = attrs(span).get(key)
        return None if value is None else value.string_value

    def loads(span, key):
        value = text(span, key)
        return None if value is None else json.loads(value)

    listing = named["tools/list"]
    assert text(listing, "mcp.method.name") == "tools/list"
    assert text(listing, "mcp.server.name") == "gmail"
    assert text(listing, "mcp.server.version") == "2.0"
    assert text(listing, "hue.mcp.provider") == "google.gmail"
    assert text(listing, "hue.mcp.surface") == "google.gmail/mcp"
    assert text(listing, "server.address") == "mcp.example.test"
    search = named["execute_tool search_threads"]
    assert text(search, "gen_ai.operation.name") == "execute_tool"
    assert text(search, "gen_ai.tool.type") == "extension"
    assert text(search, "gen_ai.tool.call.id") == "mcp_1"
    assert text(search, "mcp.server.name") == "gmail"
    assert text(search, "server.address") == "mcp.example.test"
    assert text(search, "gen_ai.conversation.id") == "hosted-session"
    assert search.status.code == 0
    draft = named["execute_tool create_draft"]
    assert text(draft, "error.type") == "mcp_error" and draft.status.code == 2
    assert text(named["execute_tool web_search"], "gen_ai.tool.call.id") == "ws_1"
    assert text(named["execute_tool web_search"], "mcp.server.name") is None
    assert text(named["execute_tool file_search"], "error.type") == "failed"
    assert named["execute_tool file_search"].status.code == 2
    assert text(named["execute_tool code_interpreter"], "error.type") is None
    anthropic = {span.name: span for span in children("anthropic-call")}
    assert list(anthropic) == [
        "execute_tool web_search",
        "execute_tool post_message",
        "execute_tool code_execution",
    ]
    post = anthropic["execute_tool post_message"]
    assert text(post, "mcp.server.name") == "slack"
    assert text(post, "server.address") == "mcp.example.test"
    assert text(post, "gen_ai.tool.call.id") == "mcptoolu_1"
    assert text(post, "error.type") == "mcp_error" and post.status.code == 2
    assert text(anthropic["execute_tool code_execution"], "error.type") == "unavailable"
    assert anthropic["execute_tool code_execution"].status.code == 2
    assert anthropic["execute_tool web_search"].status.code == 0
    assert children("plain") == []
    telemetry = b"".join(data for path, _, data in receiver.requests if path.endswith("/traces"))
    # The request's credentials are never read, whatever the mode.
    assert b"synthetic-oauth-token" not in telemetry
    if not capture_content:
        for span in [*openai, *anthropic.values()]:
            for key in (
                "gen_ai.tool.call.arguments",
                "gen_ai.tool.call.result",
                "gen_ai.tool.definitions",
            ):
                assert text(span, key) is None
        assert b"from:maya" not in telemetry and b"Create a draft" not in telemetry
        return
    assert loads(listing, "gen_ai.tool.definitions") == [
        {
            "type": "function",
            "name": "create_draft",
            "description": "Create a draft",
            "parameters": {"type": "object", "properties": {"to": {"type": "string"}}},
        },
        {"type": "function", "name": "search_threads", "parameters": {"type": "object"}},
    ]
    # MCP arguments arrive as JSON text and are recorded as the structure they encode.
    assert loads(search, "gen_ai.tool.call.arguments") == {"query": "from:maya"}
    assert loads(search, "gen_ai.tool.call.result") == '{"threads":[{"id":"t1"}]}'
    assert loads(draft, "gen_ai.tool.call.arguments") == {"to": "maya@example.test"}
    assert text(draft, "gen_ai.tool.call.result") is None
    assert loads(named["execute_tool web_search"], "gen_ai.tool.call.arguments") == {
        "type": "search",
        "query": "renewal terms",
    }
    assert loads(named["execute_tool file_search"], "gen_ai.tool.call.arguments") == {
        "queries": ["contract"]
    }
    assert loads(named["execute_tool code_interpreter"], "gen_ai.tool.call.arguments") == {
        "code": "print(1)",
        "container_id": "cntr_1",
    }
    assert loads(named["execute_tool code_interpreter"], "gen_ai.tool.call.result") == [
        {"type": "logs", "logs": "1\n"}
    ]
    assert loads(anthropic["execute_tool web_search"], "gen_ai.tool.call.result") == [
        {"type": "web_search_result", "url": "https://example.test/terms", "title": "Terms"}
    ]
    assert loads(post, "gen_ai.tool.call.arguments") == {"channel": "C1", "text": "Update posted"}
    assert loads(anthropic["execute_tool code_execution"], "gen_ai.tool.call.result") == {
        "type": "code_execution_tool_result_error",
        "error_code": "unavailable",
    }


def test_provider_tool_recorder_uses_span_metadata_after_model_scope_exits(receiver):
    with Hue(receiver.url, KEY, capture_content=False) as hue:
        with hue.model("synthetic-model", provider="openai") as span:
            pass
        span.record_provider_tool_calls({"output": []})
        assert hue.export_status.instrumentation_failures == 0


def test_harmless_truncated_response_stays_exportable(receiver):
    with Hue(receiver.url, KEY, capture_content=False) as hue:
        with hue.model("synthetic-model", provider="openai") as span:
            span.record_provider_tool_calls(
                {"output": [{"type": "message", "content": []} for _ in range(200)]}
            )
        assert hue.export_status.instrumentation_failures == 0
        assert hue.force_flush()


def test_context_records_the_workspace_on_nested_helpers(receiver):
    with Hue(receiver.url, KEY, capture_content=False) as hue:
        with hue.context(workspace_id="workspace-1", user_id="user-1"):
            with hue.span("request"):
                with hue.model("synthetic-model", provider="synthetic"):
                    pass
                with hue.tool("lookup"):
                    pass
                with hue.context(workspace_id="workspace-2"), hue.span("other-workspace"):
                    pass
        with hue.span("unscoped"):
            pass
        assert hue.force_flush()
    spans = {span.name: attrs(span) for span in receiver.spans()}
    for name in ("request", "chat synthetic-model", "execute_tool lookup"):
        assert spans[name]["hue.workspace.id"].string_value == "workspace-1"
        assert spans[name]["user.id"].string_value == "user-1"
    assert spans["other-workspace"]["hue.workspace.id"].string_value == "workspace-2"
    assert spans["other-workspace"]["user.id"].string_value == "user-1"
    assert "hue.workspace.id" not in spans["unscoped"]


def test_tool_records_the_hue_provider_and_surface(receiver):
    with Hue(receiver.url, KEY, capture_content=False) as hue:
        with hue.tool(
            "labeled",
            mcp={"name": "gmail", "provider": "google.gmail", "surface": "google.gmail/mcp"},
        ):
            pass
        with hue.tool("blank", mcp={"name": "gmail", "provider": " ", "surface": ""}):
            pass
        with hue.tool(
            "invalid",
            mcp={"name": "gmail", "provider": "google\x00gmail", "surface": "\ud800", "version": 3},
        ):
            pass
        with hue.tool("oversized", mcp={"provider": "p" * 257, "surface": "s" * 256}):
            pass
        assert hue.export_status.instrumentation_failures == 6
        hue.force_flush()
    spans = {span.name.removeprefix("execute_tool "): attrs(span) for span in receiver.spans()}
    assert spans["labeled"]["hue.mcp.provider"].string_value == "google.gmail"
    assert spans["labeled"]["hue.mcp.surface"].string_value == "google.gmail/mcp"
    assert spans["labeled"]["mcp.server.name"].string_value == "gmail"
    for name in ("blank", "invalid"):
        assert spans[name]["mcp.server.name"].string_value == "gmail"
        assert "mcp.server.version" not in spans[name]
        assert "hue.mcp.provider" not in spans[name]
        assert "hue.mcp.surface" not in spans[name]
    assert "hue.mcp.provider" not in spans["oversized"]
    assert spans["oversized"]["hue.mcp.surface"].string_value == "s" * 256


def test_tool_source_labels_use_utf16_length_like_typescript_and_fern(receiver):
    accepted = "😀" * 128  # 256 UTF-16 code units: the inclusive limit.
    rejected = "😀" * 129
    with Hue(receiver.url, KEY, capture_content=False) as hue:
        with hue.tool("accepted", mcp={"provider": accepted, "surface": accepted}):
            pass
        with hue.tool("rejected", mcp={"provider": rejected, "surface": rejected}):
            pass
        assert hue.export_status.instrumentation_failures == 2
        hue.force_flush()
    spans = {span.name.removeprefix("execute_tool "): attrs(span) for span in receiver.spans()}
    assert spans["accepted"]["hue.mcp.provider"].string_value == accepted
    assert spans["accepted"]["hue.mcp.surface"].string_value == accepted
    assert "hue.mcp.provider" not in spans["rejected"]
    assert "hue.mcp.surface" not in spans["rejected"]


@pytest.mark.parametrize("capture_content", [True, False])
def test_record_file_links_a_file_by_content_hash_without_exporting_it(receiver, capture_content):
    body = "synthetic-file-body"
    digest = hashlib.sha256(body.encode()).hexdigest()
    pdf = "AB" * 32
    with Hue(receiver.url, KEY, capture_content=capture_content) as hue:
        with hue.span("request") as span:
            span.record_file(
                role="input", media_type="text/plain", data=body.encode(), name="notes.txt"
            )
            span.record_file(
                role="output", media_type="application/pdf", sha256=pdf, byte_size=2048
            )
            # A str is hashed as UTF-8; a blank optional name is omitted and counted.
            span.record_file(role="attachment", media_type="text/plain", data=body, name=" ")
            # Each of these is omitted and counted; the block keeps running.
            span.record_file(role="draft", media_type="text/plain", data=body)
            span.record_file(role="input", media_type="text/plain", sha256="not-a-digest")
            span.record_file(role="input", media_type="text/plain", data=body, sha256="0" * 64)
            span.record_file(role="input", media_type="text/plain", sha256=digest, byte_size=-1)
            span.record_file(role="input", media_type="text/plain", sha256=digest, byte_size=2**63)
            span.record_file(role="input", media_type="", sha256=digest)
        assert hue.export_status.instrumentation_failures == (7 if capture_content else 6)
        hue.force_flush()
    (request,) = receiver.spans()
    files = [
        {item.key: item.value.string_value or item.value.int_value for item in event.attributes}
        for event in request.events
        if event.name == "hue.file"
    ]
    assert files == [
        {
            "hue.file.sha256": digest,
            "hue.file.role": "input",
            "hue.file.media_type": "text/plain",
            "hue.file.size": len(body),
            **({"hue.file.name": "notes.txt"} if capture_content else {}),
        },
        {
            "hue.file.sha256": pdf.lower(),
            "hue.file.role": "output",
            "hue.file.media_type": "application/pdf",
            "hue.file.size": 2048,
        },
        {
            "hue.file.sha256": digest,
            "hue.file.role": "attachment",
            "hue.file.media_type": "text/plain",
            "hue.file.size": len(body),
        },
    ]
    telemetry = b"".join(data for path, _, data in receiver.requests if path.endswith("/traces"))
    assert body.encode() not in telemetry


def test_record_file_on_an_ended_span_counts_once_without_hashing(receiver, monkeypatch):
    import hue_sdk.client as client_module

    hashed: list[bytes] = []
    real_sha256 = hashlib.sha256

    def counting(data=b"", *args, **kwargs):
        hashed.append(bytes(data))
        return real_sha256(data, *args, **kwargs)

    with Hue(receiver.url, KEY, capture_content=True) as hue:
        with hue.span("request") as span:
            pass
        monkeypatch.setattr(client_module.hashlib, "sha256", counting)
        # The span has ended: one counted omission, and the bytes are never hashed.
        span.record_file(role="input", media_type="text/plain", data=b"bytes", name=" ")
        assert hue.export_status.instrumentation_failures == 1
        assert hashed == []
        hue.force_flush()
    (request,) = receiver.spans()
    assert [event.name for event in request.events] == []


def test_record_file_rejects_oversized_data_before_hashing_or_exporting(receiver, monkeypatch):
    from hue_sdk.client import _MAX_FILE_DATA_BYTES

    hashed: list[bytes] = []
    real_sha256 = hashlib.sha256

    def counting(data=b"", *args, **kwargs):
        hashed.append(bytes(data))
        return real_sha256(data, *args, **kwargs)

    with Hue(receiver.url, KEY, capture_content=True) as hue:
        with hue.span("request") as span:
            monkeypatch.setattr("hue_sdk.client.hashlib.sha256", counting)
            span.record_file(
                role="input",
                media_type="application/octet-stream",
                data=bytes(_MAX_FILE_DATA_BYTES + 1),
            )
            span.record_file(
                role="input",
                media_type="text/plain",
                data="x" * (_MAX_FILE_DATA_BYTES + 1),
            )
            assert hue.export_status.instrumentation_failures == 2
            assert hashed == []
        hue.force_flush()
    (request,) = receiver.spans()
    assert [event.name for event in request.events] == []


@pytest.mark.parametrize("workspace_id", [123, "", "\x00bad", "\ud800", "😀" * 2049])
def test_context_rejects_invalid_workspace_identifiers(receiver, workspace_id):
    with Hue(receiver.url, KEY, capture_content=False) as hue:
        with hue.context(workspace_id=workspace_id):
            with hue.span("request"):
                pass
        assert hue.export_status.instrumentation_failures == 1
        hue.force_flush()
    span = next(span for span in receiver.spans() if span.name == "request")
    assert "hue.workspace.id" not in attrs(span)


def test_disabled_client_does_not_count_invalid_mcp(receiver):
    hue = Hue(receiver.url, KEY, capture_content=False, enabled=False)
    with hue.tool("get_thread", mcp={"name": ""}):
        pass
    with hue.tool("get_thread", mcp="gmail"):
        pass
    assert hue.export_status.instrumentation_failures == 0
    assert hue.shutdown()


def test_inference_log_carries_request_metadata_and_a_structured_body(receiver):
    with Hue(receiver.url, KEY, capture_content=True) as hue:
        with hue.context(session_id="session-attributes"), hue.span("request") as root:
            with hue.model(
                "synthetic-model", provider="synthetic", operation="generate_content"
            ) as model:
                model.log_inference(
                    output=[{"role": "assistant", "parts": [{"type": "text", "content": "hi"}]}]
                )
                with hue.tool("lookup") as tool:
                    tool.log_inference(output="nested")  # Inherited through the task-local scope.
                model.log_inference(output="override", model="explicit-model")
                model.log_inference()  # No fields: an empty structured body, attributes intact.
            model.log_inference(output="after")  # The helper keeps its metadata after the block.
            root.log_inference(
                output="plain", operation="chat", provider="caller", model="caller-model"
            )
            root.log_inference(output="bare")
            assert hue.export_status.instrumentation_failures == 0
            root.log_inference(output="invalid", model="")
            assert hue.export_status.instrumentation_failures == 1
        assert not hue.force_flush()  # The counted label failure, not a delivery problem.
        status = hue.export_status
        assert status.failed_log_batches == status.dropped_log_records == 0
    spans = {span.name: span for span in receiver.spans()}
    logs = receiver.logs()
    assert len(logs) == 8
    structured, nested, override, empty, after, plain, bare, invalid = logs
    assert [body_of(log)["gen_ai.output.messages"].string_value for log in logs[4:]] == [
        "after",
        "plain",
        "bare",
        "invalid",
    ]
    for log in (structured, nested, empty, after):
        assert attrs(log)["gen_ai.operation.name"].string_value == "generate_content"
        assert attrs(log)["gen_ai.provider.name"].string_value == "synthetic"
        assert attrs(log)["gen_ai.request.model"].string_value == "synthetic-model"
        assert attrs(log)["gen_ai.conversation.id"].string_value == "session-attributes"
    assert structured.span_id == after.span_id == spans["generate_content synthetic-model"].span_id
    (message,) = body_of(structured)["gen_ai.output.messages"].array_value.values
    fields = {entry.key: entry.value for entry in message.kvlist_value.values}
    assert fields["role"].string_value == "assistant"
    (part,) = fields["parts"].array_value.values
    part_fields = {entry.key: entry.value for entry in part.kvlist_value.values}
    assert part_fields["type"].string_value == "text"
    assert part_fields["content"].string_value == "hi"
    assert nested.span_id == spans["execute_tool lookup"].span_id
    assert body_of(nested)["gen_ai.output.messages"].string_value == "nested"
    assert body_of(override)["gen_ai.output.messages"].string_value == "override"
    assert attrs(override)["gen_ai.request.model"].string_value == "explicit-model"
    assert attrs(override)["gen_ai.operation.name"].string_value == "generate_content"
    assert attrs(override)["gen_ai.provider.name"].string_value == "synthetic"
    assert empty.body.WhichOneof("value") == "kvlist_value" and not empty.body.kvlist_value.values
    assert plain.span_id == spans["request"].span_id
    assert attrs(plain)["gen_ai.operation.name"].string_value == "chat"
    assert attrs(plain)["gen_ai.provider.name"].string_value == "caller"
    assert attrs(plain)["gen_ai.request.model"].string_value == "caller-model"
    assert attrs(plain)["gen_ai.conversation.id"].string_value == "session-attributes"
    assert [attribute.key for attribute in bare.attributes] == ["gen_ai.conversation.id"]
    assert set(attrs(invalid)) == {"gen_ai.conversation.id"}
    assert all("hue.capture_content" not in attrs(log) for log in logs)


def test_nested_model_scopes_restore_the_outer_request_metadata(receiver):
    with Hue(receiver.url, KEY, capture_content=True) as hue:
        with hue.model("outer", provider="p") as outer:
            with hue.model("inner", provider="q") as inner:
                inner.log_inference(output="inner")
            with hue.span("sibling") as sibling:
                sibling.log_inference(output="sibling")  # Created after inner exited: outer again.
            outer.log_inference(output="outer")
        with hue.span("outside") as outside:
            outside.log_inference(output="outside")  # No scope, no session: no attributes.
        assert hue.export_status.instrumentation_failures == 0
        assert hue.force_flush()
    inner_log, sibling_log, outer_log, outside_log = receiver.logs()
    assert attrs(inner_log)["gen_ai.request.model"].string_value == "inner"
    assert attrs(inner_log)["gen_ai.provider.name"].string_value == "q"
    assert attrs(sibling_log)["gen_ai.request.model"].string_value == "outer"
    assert attrs(outer_log)["gen_ai.request.model"].string_value == "outer"
    assert attrs(outer_log)["gen_ai.provider.name"].string_value == "p"
    assert list(outside_log.attributes) == []


def test_metadata_only_excludes_helper_content_and_exception_text(receiver):
    def forbidden_redactor(*_args):
        raise AssertionError("Disabled content must not reach a redactor")

    with Hue(receiver.url, KEY, capture_content=False, redactor=forbidden_redactor) as hue:
        with pytest.raises(RuntimeError), hue.span("safe-name") as span:
            span.set_input("sensitive-input")
            span.set_output({"secret": "sensitive-output"})
            span.log_inference(input="sensitive-log", output="sensitive-output")
            raise RuntimeError("sensitive-exception-message")
        assert hue.force_flush()
        assert hue.export_status.instrumentation_failures == 0
        assert KEY not in repr(hue)
    combined = b"".join(body for _, _, body in receiver.requests)
    assert b"sensitive-" not in combined
    assert b"RuntimeError" in combined
    span = receiver.spans()[0]
    assert span.status.code == 2
    assert "input.value" not in attrs(span)
    assert receiver.logs() == []
    assert not any(path.endswith("/logs") for path, _, _ in receiver.requests)


def test_redaction_before_export_and_failure_does_not_leak(receiver):
    def redact(_field, value):
        if value == "fail":
            raise ValueError("sensitive-redactor-diagnostic")
        return {"email": "[redacted]"}

    with Hue(receiver.url, KEY, capture_content=True, redactor=redact) as hue:
        with hue.span("redacted") as span:
            span.set_input({"email": "person@example.test"})
            span.set_output("fail")
            assert hue.export_status.instrumentation_failures == 1
            span.log_inference(output={"email": "person@example.test"})
        assert not hue.force_flush()
    combined = b"".join(body for _, _, body in receiver.requests)
    assert b"person@example.test" not in combined
    assert b"sensitive-redactor" not in combined
    assert b"[redacted]" in combined
    assert "output.value" not in attrs(receiver.spans()[0])


def test_context_is_task_local_and_w3c_context_propagates(receiver):
    with Hue(receiver.url, KEY, capture_content=False) as hue:

        async def task(label):
            with hue.context(session_id=label):
                await asyncio.sleep(0)
                with hue.span(label):
                    headers = {}
                    hue.inject(headers)
                    assert "Authorization" not in headers
                    with hue.span(label + "-child", parent_context=hue.extract(headers)):
                        pass

        async def both():
            await asyncio.gather(task("one"), task("two"))

        asyncio.run(both())
        with hue.span("outside"):
            pass
        assert hue.force_flush()
    spans = {span.name: span for span in receiver.spans()}
    for label in ("one", "two"):
        assert attrs(spans[label])["gen_ai.conversation.id"].string_value == label
        assert attrs(spans[label + "-child"])["gen_ai.conversation.id"].string_value == label
        assert spans[label + "-child"].parent_span_id == spans[label].span_id
    assert "gen_ai.conversation.id" not in attrs(spans["outside"])


def test_subagent_nests_under_the_tool_that_started_it_and_its_work_under_it(receiver):
    with Hue(receiver.url, KEY, live_spans=False) as hue:

        @hue.subagent("checker")
        async def check(draft):
            await asyncio.sleep(0)
            return "checked"

        async def research():
            with hue.subagent("researcher", input="research the topic") as agent:
                with hue.model("synthetic-model", provider="synthetic"):
                    pass
                with hue.tool("search") as search:
                    search.set_output("hits")
                with hue.tool("verify"):
                    answer = await check("draft")
                agent.set_output(answer)
                return answer

        with hue.context(session_id="parent-session"):
            with hue.span(
                "invoke_agent planner",
                attributes={
                    "gen_ai.operation.name": "invoke_agent",
                    "gen_ai.agent.name": "planner",
                    "hue.agent.role": "orchestrator",
                },
            ):
                with hue.tool("delegate"):
                    assert asyncio.run(research()) == "checked"
        assert hue.force_flush()
        assert hue.export_status.instrumentation_failures == 0
    spans = {span.name: span for span in receiver.spans()}
    assert len(receiver.spans()) == 7
    planner = spans["invoke_agent planner"]
    researcher = spans["invoke_agent researcher"]
    checker = spans["invoke_agent checker"]
    assert attrs(planner)["hue.agent.role"].string_value == "orchestrator"
    for span, agent in ((researcher, "researcher"), (checker, "checker")):
        assert attrs(span)["gen_ai.operation.name"].string_value == "invoke_agent"
        assert attrs(span)["gen_ai.agent.name"].string_value == agent
        assert attrs(span)["hue.agent.role"].string_value == "subagent"
        assert span.kind == trace.SpanKind.INTERNAL.value + 1  # OTLP numbers kinds from 1
        assert attrs(span)["gen_ai.conversation.id"].string_value == "parent-session"
        assert span.trace_id == planner.trace_id
    assert spans["execute_tool delegate"].parent_span_id == planner.span_id
    assert researcher.parent_span_id == spans["execute_tool delegate"].span_id
    for child in ("chat synthetic-model", "execute_tool search", "execute_tool verify"):
        assert spans[child].parent_span_id == researcher.span_id
    assert checker.parent_span_id == spans["execute_tool verify"].span_id
    assert attrs(researcher)["input.value"].string_value == '"research the topic"'
    assert attrs(researcher)["output.value"].string_value == '"checked"'
    assert attrs(checker)["output.value"].string_value == '"checked"'
    assert "input.value" not in attrs(checker)


@pytest.mark.parametrize("completion_order", [(0, 1), (1, 0)])
def test_subagent_shared_between_tasks_restores_each_parent(receiver, completion_order, caplog):
    with Hue(receiver.url, KEY, live_spans=False) as hue:
        helper = hue.subagent("shared")

        async def overlap():
            entered = [asyncio.Event(), asyncio.Event()]
            release = [asyncio.Event(), asyncio.Event()]

            async def work(index):
                with hue.span(f"request {index}"):
                    with helper:
                        entered[index].set()
                        await release[index].wait()
                        with hue.tool(f"inside {index}"):
                            pass
                    with hue.tool(f"after {index}"):
                        pass

            tasks = [asyncio.create_task(work(index)) for index in range(2)]
            await asyncio.gather(*(event.wait() for event in entered))
            for index in completion_order:
                release[index].set()
                await tasks[index]

        asyncio.run(overlap())
        assert hue.force_flush()
        assert hue.export_status.instrumentation_failures == 0
    spans = receiver.spans()
    by_name = {span.name: span for span in spans if span.name != "invoke_agent shared"}
    agents = [span for span in spans if span.name == "invoke_agent shared"]
    assert len(agents) == 2
    for index in range(2):
        parent = by_name[f"request {index}"]
        agent = next(span for span in agents if span.parent_span_id == parent.span_id)
        assert by_name[f"execute_tool inside {index}"].parent_span_id == agent.span_id
        assert by_name[f"execute_tool after {index}"].parent_span_id == parent.span_id
    assert "Failed to detach context" not in caplog.text


def test_subagent_reuse_in_nested_and_inherited_contexts(receiver):
    with Hue(receiver.url, KEY, live_spans=False) as hue:
        helper = hue.subagent("shared")

        async def child():
            with helper:
                await asyncio.sleep(0)
                with hue.tool("child"):
                    pass

        async def parent():
            with hue.span("request"):
                with helper:
                    with helper:
                        with hue.tool("nested"):
                            pass
                    await asyncio.create_task(child())
                    with hue.tool("parent"):
                        pass
                with hue.tool("after"):
                    pass

        asyncio.run(parent())
        assert hue.force_flush()
        assert hue.export_status.instrumentation_failures == 0
    spans = receiver.spans()
    by_name = {span.name: span for span in spans if span.name != "invoke_agent shared"}
    agents = [span for span in spans if span.name == "invoke_agent shared"]
    outer = next(span for span in agents if span.parent_span_id == by_name["request"].span_id)
    inner = [span for span in agents if span.parent_span_id == outer.span_id]
    assert len(inner) == 2
    assert by_name["execute_tool nested"].parent_span_id in {span.span_id for span in inner}
    assert by_name["execute_tool child"].parent_span_id in {span.span_id for span in inner}
    assert (
        by_name["execute_tool nested"].parent_span_id
        != by_name["execute_tool child"].parent_span_id
    )
    assert by_name["execute_tool parent"].parent_span_id == outer.span_id
    assert by_name["execute_tool after"].parent_span_id == by_name["request"].span_id


def test_subagent_records_errors_and_omits_content_in_metadata_only_mode(receiver):
    class SubagentFailed(Exception):
        pass

    with Hue(receiver.url, KEY, capture_content=False, live_spans=False) as hue:

        @hue.subagent("summarizer")
        def summarize(text):
            return f"summary of {text}"

        with pytest.raises(SubagentFailed):
            with hue.subagent("failing", input="synthetic-secret input"):
                raise SubagentFailed("synthetic-secret failure")
        assert summarize("synthetic-secret document") == "summary of synthetic-secret document"
        assert summarize.__name__ == "summarize"
        with hue.subagent("  "):
            pass
        assert not hue.force_flush()  # the unusable name is a counted instrumentation failure
        assert hue.export_status.instrumentation_failures == 1
    spans = {span.name: span for span in receiver.spans()}
    failing = spans["invoke_agent failing"]
    assert failing.status.code == 2 and not failing.status.message
    assert attrs(failing)["error.type"].string_value.endswith("SubagentFailed")
    assert attrs(failing)["hue.agent.role"].string_value == "subagent"
    assert "input.value" not in attrs(failing)
    assert "output.value" not in attrs(spans["invoke_agent summarizer"])
    assert attrs(spans["invoke_agent unknown"])["gen_ai.agent.name"].string_value == "unknown"
    assert all(b"synthetic-secret" not in body for _, _, body in receiver.requests)


def test_subagent_in_another_process_continues_the_trace_from_w3c_headers(receiver):
    headers: dict[str, str] = {}
    with Hue(receiver.url, KEY, service_name="orchestrator", live_spans=False) as caller:
        with caller.span("request"), caller.tool("delegate") as delegate:
            Hue.inject(headers)
            tool_span_id = delegate.span_id
        assert caller.force_flush()
    assert list(headers) == ["traceparent"] and tool_span_id in headers["traceparent"]
    # The receiving process: only the headers cross the boundary.
    with Hue(receiver.url, KEY, service_name="subagent", live_spans=False) as worker:
        with worker.context(session_id="remote-session"):
            with worker.subagent("remote-researcher", parent_context=Hue.extract(headers)):
                with worker.tool("search"):
                    pass
        assert worker.force_flush()
    spans = {span.name: span for span in receiver.spans()}
    delegate_span = spans["execute_tool delegate"]
    remote = spans["invoke_agent remote-researcher"]
    assert remote.trace_id == delegate_span.trace_id
    assert remote.parent_span_id == delegate_span.span_id
    assert attrs(remote)["hue.agent.role"].string_value == "subagent"
    assert attrs(remote)["gen_ai.conversation.id"].string_value == "remote-session"
    assert spans["execute_tool search"].parent_span_id == remote.span_id


def test_borrowed_provider_and_existing_processors_survive_shutdown(receiver):
    global_provider = trace.get_tracer_provider()
    provider = TracerProvider(shutdown_on_exit=False)
    memory = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(memory))
    hue = Hue(receiver.url, KEY, capture_content=False, tracer_provider=provider)
    with provider.get_tracer("external-instrumentation").start_as_current_span("external-parent"):
        with hue.span("helper-child"):
            pass
    assert hue.shutdown()
    assert trace.get_tracer_provider() is global_provider
    with provider.get_tracer("still-usable").start_as_current_span("after-hue-shutdown"):
        pass
    assert len(memory.get_finished_spans()) == 3
    assert len(receiver.spans()) == 2
    assert hue.export_status.dropped_trace_records == 1
    assert not hue.shutdown()
    with hue.span("too-late") as span:
        span.set_output("safe-noop")
    provider.shutdown()


def wire_resources(receiver):
    """service.name of the resource each OTLP request carried, per signal."""
    resources = {}
    for path, _, body in receiver.requests:
        if path.endswith("/traces"):
            resources["traces"] = ExportTraceServiceRequest.FromString(body).resource_spans[0]
        elif path.endswith("/logs"):
            resources["logs"] = ExportLogsServiceRequest.FromString(body).resource_logs[0]
    return {signal: group.resource for signal, group in resources.items()}


def test_attach_mode_logs_share_the_borrowed_tracer_provider_resource(receiver):
    provider = TracerProvider(
        resource=Resource.create({"service.name": "my-app"}), shutdown_on_exit=False
    )
    with Hue(
        receiver.url, KEY, capture_content=True, tracer_provider=provider, service_name="ignored"
    ) as hue:
        assert isinstance(hue.logger_provider, LoggerProvider)
        assert hue.logger_provider.resource == provider.resource
        with hue.span("attached") as span:
            span.log_inference(output="correlated")
        assert hue.force_flush()
    resources = wire_resources(receiver)
    assert {
        signal: attrs(resource)["service.name"].string_value
        for signal, resource in resources.items()
    } == {
        "traces": "my-app",
        "logs": "my-app",
    }
    assert resources["traces"] == resources["logs"]
    provider.shutdown()


class MemoryLogExporter(LogRecordExporter):
    def __init__(self):
        self.records = []

    def export(self, batch):
        self.records.extend(batch)
        return LogRecordExportResult.SUCCESS

    def shutdown(self, timeout_millis=30_000):
        pass

    def force_flush(self, timeout_millis=30_000):
        return True


def test_borrowed_logger_provider_shares_resource_and_survives_shutdown(receiver):
    with pytest.raises(TypeError, match="SDK LoggerProvider"):
        Hue(receiver.url, KEY, capture_content=False, logger_provider=object())
    memory = MemoryLogExporter()
    logger_provider = LoggerProvider(
        resource=Resource.create({"service.name": "logs-app"}), shutdown_on_exit=False
    )
    logger_provider.add_log_record_processor(SimpleLogRecordProcessor(memory))
    hue = Hue(receiver.url, KEY, capture_content=True, logger_provider=logger_provider)
    assert hue.logger_provider is logger_provider
    assert isinstance(hue.tracer_provider, TracerProvider)
    assert hue.tracer_provider.resource == logger_provider.resource
    with hue.span("borrowed-logs") as span:
        span.log_inference(output="correlated")
    assert hue.shutdown()
    resources = wire_resources(receiver)
    assert attrs(resources["traces"])["service.name"].string_value == "logs-app"
    assert resources["traces"] == resources["logs"]
    # The borrowed provider and its other processors stay usable; Hue counts the late record.
    logger_provider.get_logger("still-usable").emit(body="after-hue-shutdown")
    assert len(memory.records) == 2
    assert len(receiver.logs()) == 1
    assert hue.export_status.dropped_log_records == 1
    logger_provider.shutdown()


def test_context_exit_flushes_buffered_correlated_logs_without_explicit_flush(receiver):
    with Hue(receiver.url, KEY, capture_content=True) as hue:
        with hue.span("buffered-log") as span:
            span.log_inference(output="completed")
            trace_id, span_id = span.trace_id, span.span_id
    assert len(receiver.spans()) == len(receiver.logs()) == 1
    log = receiver.logs()[0]
    assert log.trace_id.hex() == trace_id and log.span_id.hex() == span_id


def test_slow_export_has_bounded_flush_shutdown_and_keeps_buffered_logs(receiver):
    receiver.delay_seconds = 0.3
    hue = Hue(receiver.url, KEY, capture_content=True)
    try:
        with hue.span("slow-export") as span:
            span.log_inference(output="still-buffered")
        for operation in (hue.force_flush, hue.force_flush, hue.shutdown, hue.shutdown):
            started = time.monotonic()
            assert not operation(timeout_millis=10)
            assert time.monotonic() - started < 0.2
        assert hue.shutdown(timeout_millis=5000)
        assert len(receiver.spans()) == len(receiver.logs()) == 1
        assert not hue.force_flush()
    finally:
        hue.shutdown()


def test_bad_provider_rejected_before_starting_processors(receiver):
    with pytest.raises(TypeError, match="SDK TracerProvider"):
        Hue(receiver.url, KEY, capture_content=False, tracer_provider=object())


def test_warning_only_partial_success_does_not_report_rejection(receiver):
    response = ExportTraceServiceResponse()
    response.partial_success.error_message = "Non-fatal warning"
    receiver.reply(200, response.SerializeToString())
    with Hue(receiver.url, KEY, capture_content=False) as hue:
        with hue.span("warning-only"):
            pass
        assert hue.force_flush()


@pytest.mark.parametrize(
    "url",
    [
        "http://example.com",
        "http://localhost.evil.test",
        "ftp://localhost",
        "https://user:password@example.com",
        "https://example.com?key=private",
        "https://example.com/#private",
        "https://example.com/api/v1",
        "https://",
        "https://example.com:bad",
        "https://example.com/\\evil",
        " https://example.com",
    ],
)
def test_unsafe_base_urls_rejected_without_echoing_values(url):
    with pytest.raises(ValueError) as error:
        Hue(url, KEY, capture_content=False)
    assert "private" not in str(error.value)
    assert "password" not in str(error.value)


def test_a_whole_value_unmarks_its_cut_key_and_concurrent_cuts_list_both(receiver):
    from concurrent.futures import ThreadPoolExecutor

    large = "\u00e9" * (640 * 1024)
    with Hue(receiver.url, KEY, capture_content=True) as hue:
        # A whole value set after a cut one unmarks its key; another listed key stays.
        with hue.span("replaced") as span:
            span.set_input(large)
            span.set_output(large)
            span.set_output("short")
        # Two threads cutting on one span at once: each key is listed, neither write is lost.
        with hue.span("concurrent") as span:
            with ThreadPoolExecutor(max_workers=2) as pool:
                pool.submit(span.set_input, large).result()
                for _ in range(20):
                    first = pool.submit(span.set_output, large)
                    second = pool.submit(span.set_attribute, "custom", "x")
                    first.result()
                    second.result()
                a = pool.submit(span.set_input, large)
                b = pool.submit(span.set_output, large)
                a.result()
                b.result()
        assert hue.export_status.instrumentation_failures == 0
        hue.force_flush()
    spans = {span.name: attrs(span) for span in receiver.spans()}
    replaced = spans["replaced"]
    assert replaced["output.value"].string_value == '"short"'
    assert [item.string_value for item in replaced[TRUNCATED_KEY].array_value.values] == [
        "input.value"
    ]
    concurrent = spans["concurrent"]
    assert sorted(item.string_value for item in concurrent[TRUNCATED_KEY].array_value.values) == [
        "input.value",
        "output.value",
    ]


def test_invalid_capture_choice_and_json_are_rejected(receiver):
    with pytest.raises(TypeError):
        Hue(receiver.url, KEY, capture_content="yes")
    with Hue(receiver.url, KEY, capture_content=True) as hue:
        # A receiver without the upload route (the loopback receiver) gets the value cut.
        learn_no_upload_route(hue)
        with hue.span("invalid") as span:
            span.set_input(float("nan"))
            span.set_output("x" * MAX_CONTENT_BYTES)
            span.set_usage(input_tokens=-1)
            span.set_usage(output_tokens=True)
        assert not hue.force_flush()
        # The NaN input and the two usages are failures; the output over the cap is cut.
        assert hue.export_status.instrumentation_failures == 3
    (invalid,) = [span for span in receiver.spans() if span.name == "invalid"]
    stored = attrs(invalid)
    assert set(stored) == {"output.value", TRUNCATED_KEY}
    assert len(stored["output.value"].string_value.encode("utf-8")) == MAX_CONTENT_BYTES


@pytest.mark.parametrize("status", [401, 403, 404, 429, 500])
def test_project_errors_retain_status_without_echoing_response(receiver, status):
    receiver.reply(status, b"secret-server-message")
    with Hue(receiver.url, KEY, capture_content=False) as hue:
        with pytest.raises(ProjectValidationError, match=f"HTTP {status}") as error:
            hue.validate_project()
        assert KEY not in str(error.value) and "secret" not in str(error.value)


def test_project_redirect_is_not_followed(receiver):
    receiver.reply(307, Location=receiver.url + "/stolen-key")
    with Hue(receiver.url, KEY, capture_content=False) as hue:
        with pytest.raises(ProjectValidationError):
            hue.validate_project()
    assert [path for path, _, _ in receiver.requests] == ["/api/v1/projects/current"]


@pytest.mark.parametrize("signal", ["traces", "logs"])
def test_partial_rejection_is_failure_without_replaying_accepted_records(receiver, signal):
    response = ExportTraceServiceResponse() if signal == "traces" else ExportLogsServiceResponse()
    if signal == "traces":
        response.partial_success.rejected_spans = 1
    else:
        response.partial_success.rejected_log_records = 1
    response.partial_success.error_message = "secret-customer-data"
    receiver.reply(200, response.SerializeToString())
    with Hue(receiver.url, KEY, capture_content=True) as hue:
        with hue.span("partial") as span:
            if signal == "logs":
                span.log_inference(output="hello")
                # Flush the log while the span is still open, making response order explicit.
                assert not hue.force_flush()
        assert not hue.force_flush()
        status = hue.export_status
        assert (
            status.failed_trace_batches if signal == "traces" else status.failed_log_batches
        ) == 1
    assert len([path for path, _, _ in receiver.requests if path.endswith("/" + signal)]) == 1


@pytest.mark.parametrize("status,body", [(401, b""), (413, b""), (201, b""), (200, b"invalid")])
def test_otlp_http_and_malformed_responses_report_failure(receiver, status, body):
    receiver.reply(status, body)
    with Hue(receiver.url, KEY, capture_content=False) as hue:
        with hue.span("rejected"):
            pass
        assert not hue.force_flush()
        assert hue.export_status.failed_trace_batches == 1
    assert len(receiver.requests) == 1


def test_otlp_redirect_does_not_send_key_to_new_path(receiver):
    receiver.reply(307, Location=receiver.url + "/stolen-key")
    with Hue(receiver.url, KEY, capture_content=False) as hue:
        with hue.span("redirect"):
            pass
        assert not hue.force_flush()
    assert [path for path, _, _ in receiver.requests] == ["/api/v1/otlp/v1/traces"]


def test_standard_exporter_retries_transient_response(receiver):
    receiver.reply(503)
    with Hue(receiver.url, KEY, capture_content=False, export_timeout_seconds=5) as hue:
        with hue.span("retry"):
            pass
        assert hue.force_flush()
    assert len(receiver.requests) == 2
    assert receiver.requests[0][2] == receiver.requests[1][2]


def test_encoded_batches_are_split_on_the_wire_and_single_oversize_is_visible(receiver):
    with Hue(receiver.url, KEY, capture_content=True) as hue:
        # 1.6 MB of each signal that gzip cannot shrink below 1 MiB: within the 4 MiB batch
        # target before gzip, over the receiver's limit on the wire, so batches travel in parts.
        for index in range(8):
            with hue.span(f"large-{index}") as span:
                span.set_input(noise(200_000))
                span.log_inference(output=noise(200_000))
        assert hue.force_flush()
        assert len(receiver.spans()) == len(receiver.logs()) == 8
        assert all(int(h["X-Wire-Bytes"]) <= 1_048_576 for _, h, _ in receiver.requests)
        assert all(len(body) <= 4 * 1_048_576 for _, _, body in receiver.requests)
        assert len(receiver.requests) >= 4
        with hue.span("too-large-custom-record") as span:
            # Metadata is never shed: caller-controlled custom attributes gzip cannot fit into
            # one request leave the record unsendable, and that is visible.
            for index in range(6):
                span.set_attribute(f"custom.content.{index}", noise(250_000))
        assert not hue.force_flush()
        assert hue.export_status.failed_trace_batches == 1
        issues = [issue for issue in hue.export_issues() if issue.kind == "dropped"]
        assert [issue.message for issue in issues] == [
            "Hue telemetry record exceeds the receiver's request limit without its content"
        ]
    assert len(receiver.spans()) == 8


def test_content_prefixes_list_every_recognized_key_identically_to_typescript():
    from hue_sdk.snapshots import CONTENT_PREFIXES

    assert CONTENT_PREFIXES == (
        "gen_ai.input.messages",
        "gen_ai.output.messages",
        "gen_ai.system_instructions",
        "gen_ai.prompt",
        "gen_ai.completion",
        "gen_ai.tool.call.arguments",
        "gen_ai.tool.call.result",
        "gen_ai.tool.definitions",
        "gen_ai.event.content",
        "llm.input_messages",
        "llm.output_messages",
        "llm.prompts",
        "llm.completions",
        "llm.invocation_parameters",
        "llm.prompt_template.template",
        "llm.prompt_template.variables",
        "llm.tools",
        "llm.function_call",
        "llm.choices",
        "input.value",
        "output.value",
        "input.images",
        "output.images",
        "retrieval.documents",
        "embedding.embeddings",
        "reranker.query",
        "reranker.input_documents",
        "reranker.output_documents",
        "ai.prompt",
        "ai.response.text",
        "ai.response.object",
        "ai.response.reasoning",
        "ai.response.files",
        "ai.response.toolCalls",
        "ai.response.body",
        "ai.toolCall.args",
        "ai.toolCall.result",
        "ai.value",
        "ai.values",
        "ai.embedding",
        "ai.embeddings",
        "traceloop.entity.input",
        "traceloop.entity.output",
        "langfuse.observation.input",
        "langfuse.observation.output",
        "langfuse.observation.status_message",
        "langfuse.observation.model.parameters",
        "langfuse.trace.input",
        "langfuse.trace.output",
        "tool.parameters",
        "exception.message",
        "exception.stacktrace",
    )
    typescript = Path(__file__).resolve().parents[2] / "sdk-typescript" / "src" / "privacy.ts"
    if not typescript.is_file():
        pytest.skip("TypeScript source is not part of this checkout")
    block = re.search(r"export const contentPrefixes = \[(.*?)\];", typescript.read_text(), re.S)
    assert block is not None
    assert tuple(re.findall(r'"([^"]+)"', block.group(1))) == CONTENT_PREFIXES


def test_large_inline_files_in_messages_export_as_their_digest(receiver):
    image = bytes((index * 7) % 256 for index in range(100 * 1024))
    image_base64 = base64.b64encode(image).decode()
    image_digest = hashlib.sha256(image).hexdigest()
    # Beyond the 1 MiB snapshot budget: dropped whole before, exported as a digest now.
    document = bytes((index * 13) % 256 for index in range(2 * 1024 * 1024))
    document_digest = hashlib.sha256(document).hexdigest()
    text = "line\n" * 20000 + "end"
    provider = TracerProvider()
    with Hue(receiver.url, KEY, capture_content=True, tracer_provider=provider) as hue:
        # A receiver without the upload route (the loopback receiver) keeps files as recorded,
        # a message's as their digest.
        learn_no_upload_route(hue)
        span = provider.get_tracer("third-party").start_span("external")
        span.set_attribute(
            "gen_ai.input.messages",
            json.dumps(
                [
                    {
                        "role": "user",
                        "parts": [
                            {"type": "text", "content": "Summarize the contract"},
                            {
                                "type": "blob",
                                "modality": "document",
                                "mime_type": "application/pdf",
                                "content": base64.b64encode(document).decode(),
                            },
                            {"type": "blob", "modality": "text", "content": "c21hbGw="},
                        ],
                    }
                ]
            ),
        )
        # AI SDK 6 file parts: a data: URL is decoded, text content is hashed as UTF-8.
        span.set_attribute(
            "ai.prompt.messages",
            json.dumps(
                [
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "file",
                                "mediaType": "image/png",
                                "filename": "chart.png",
                                "data": f"data:image/png;base64,{image_base64}",
                            },
                            {"type": "file", "mediaType": "text/plain", "data": text},
                        ],
                    }
                ]
            ),
        )
        # Not a message attribute: left alone even though it carries the same part.
        span.set_attribute(
            "input.value", json.dumps({"parts": [{"type": "blob", "content": image_base64}]})
        )
        span.end()
        assert hue.force_flush()
    (exported,) = [span for span in receiver.spans() if span.name == "external"]
    values = attrs(exported)
    (message,) = json.loads(values["gen_ai.input.messages"].string_value)
    assert message["parts"] == [
        {"type": "text", "content": "Summarize the contract"},
        {
            "type": "blob",
            "modality": "document",
            "mime_type": "application/pdf",
            "sha256": document_digest,
            "size": len(document),
        },
        {
            "type": "blob",
            "modality": "text",
            "sha256": hashlib.sha256(b"small").hexdigest(),
            "size": 5,
        },
    ]
    (prompt,) = json.loads(values["ai.prompt.messages"].string_value)
    assert prompt["content"] == [
        {
            "type": "file",
            "mediaType": "image/png",
            "filename": "chart.png",
            "sha256": image_digest,
            "size": len(image),
        },
        {
            "type": "file",
            "mediaType": "text/plain",
            "sha256": hashlib.sha256(text.encode()).hexdigest(),
            "size": len(text.encode()),
        },
    ]
    assert image_base64 in values["input.value"].string_value
    telemetry = b"".join(data for path, _, data in receiver.requests if path.endswith("/traces"))
    assert base64.b64encode(document)[:64] not in telemetry


def test_export_replaces_hosted_tool_credentials_in_tool_definitions(receiver):
    hosted_mcp = {
        "type": "mcp",
        "server_label": "gmail",
        "server_url": "https://mcp.example.test/gmail",
        "authorization": "synthetic-oauth-token",
        "headers": {"X-Api-Key": "synthetic-header-secret"},
        "require_approval": "never",
    }
    # A function tool whose parameters are named like credentials: parameter schemas are kept.
    fetch_page = json.dumps(
        {
            "type": "function",
            "name": "fetch_page",
            "parameters": {
                "type": "object",
                "properties": {"headers": {"type": "object"}, "api_key": {"type": "string"}},
                "required": ["headers"],
            },
        }
    )
    provider = TracerProvider()
    with Hue(receiver.url, KEY, capture_content=True, tracer_provider=provider) as hue:
        span = provider.get_tracer("third-party").start_span("external")
        span.set_attribute("llm.tools.0.tool.json_schema", json.dumps(hosted_mcp))
        span.set_attribute("llm.tools.1.tool.json_schema", fetch_page)
        span.set_attribute(
            "gen_ai.tool.definitions",
            json.dumps(
                [
                    {
                        "type": "provider",
                        "name": "gmail",
                        "id": "openai.mcp",
                        "args": {"serverLabel": "gmail", "authorization": "synthetic-oauth-token"},
                    }
                ]
            ),
        )
        span.set_attribute(
            "llm.invocation_parameters",
            json.dumps(
                {
                    "max_tokens": 100,
                    "mcp_servers": [
                        {
                            "type": "url",
                            "url": "https://mcp.example.test/slack",
                            "name": "slack",
                            "authorization_token": "synthetic-oauth-token",
                        }
                    ],
                }
            ),
        )
        span.set_attribute("ai.prompt.tools", ["not JSON: authorization"])
        span.set_attribute("output.value", "The authorization field was set.")
        span.end()
        assert hue.force_flush()
    (exported,) = receiver.spans()
    values = attrs(exported)
    assert json.loads(values["llm.tools.0.tool.json_schema"].string_value) == {
        **hosted_mcp,
        "authorization": "[redacted]",
        "headers": "[redacted]",
    }
    assert values["llm.tools.1.tool.json_schema"].string_value == fetch_page
    assert json.loads(values["gen_ai.tool.definitions"].string_value)[0]["args"] == {
        "serverLabel": "gmail",
        "authorization": "[redacted]",
    }
    parameters = json.loads(values["llm.invocation_parameters"].string_value)
    assert parameters["mcp_servers"][0]["authorization_token"] == "[redacted]"
    assert parameters["max_tokens"] == 100
    assert values["ai.prompt.tools"].array_value.values[0].string_value == (
        "not JSON: authorization"
    )
    assert values["output.value"].string_value == "The authorization field was set."
    telemetry = b"".join(data for path, _, data in receiver.requests if path.endswith("/traces"))
    assert b"synthetic-oauth-token" not in telemetry
    assert b"synthetic-header-secret" not in telemetry


def test_oversized_tool_request_is_scrubbed_whole_before_it_is_cut(receiver):
    provider = TracerProvider()
    with Hue(receiver.url, KEY, capture_content=True, tracer_provider=provider) as hue:
        # A receiver without the upload route (the loopback receiver) gets the value cut.
        learn_no_upload_route(hue)
        tracer = provider.get_tracer("third-party")
        oversized = tracer.start_span("oversized")
        # Over the value cap: its credentials are removed from the whole request before it is
        # cut to a prefix that no longer parses, and the record is kept.
        request = {
            "tools": [{"type": "mcp", "headers": {"Authorization": "Bearer synthetic-cut-token"}}],
            "input": "x" * 1_100_000,
        }
        oversized.set_attribute("input.value", json.dumps(request))
        oversized.end()
        assert hue.force_flush()
    (span,) = [span for span in receiver.spans() if span.name == "oversized"]
    stored = attrs(span)
    value = stored["input.value"].string_value
    assert len(value.encode("utf-8")) == MAX_CONTENT_BYTES
    assert value.startswith('{"tools":[{"type":"mcp","headers":"[redacted]"}]')
    assert b"synthetic-cut-token" not in b"".join(body for _, _, body in receiver.requests)
    assert [item.string_value for item in stored[TRUNCATED_KEY].array_value.values] == [
        "input.value"
    ]


def test_tool_request_too_large_to_parse_within_the_record_budget_is_marked_not_parsed(
    receiver, monkeypatch
):
    from hue_sdk import _tool_definitions

    parsed: list[int] = []
    original = _tool_definitions._parse
    monkeypatch.setattr(
        _tool_definitions, "_parse", lambda text: parsed.append(len(text)) or original(text)
    )
    provider = TracerProvider()
    with Hue(
        receiver.url,
        KEY,
        capture_content=True,
        tracer_provider=provider,
        max_queue_bytes=2 * 1024 * 1024,
    ) as hue:
        tracer = provider.get_tracer("third-party")
        # A client whose receiver lacks the upload route (the loopback receiver does) cuts values
        # when they are queued, as before uploads existed.
        learning = tracer.start_span("learns the receiver lacks uploads")
        learning.set_attribute("custom.blob", "u" * (1024 * 1024 + 1))
        learning.end()
        assert hue.force_flush()
        oversized = tracer.start_span("oversized")
        # Longer than the record's budget: never parsed on the application thread, so the value
        # is replaced by the receiver's marker rather than exported unscrubbed; the span is kept.
        oversized.set_attribute("input.value", json.dumps({"tools": [], "input": "x" * 3_000_000}))
        oversized.end()
        small = tracer.start_span("small")
        small.set_attribute("input.value", json.dumps({"tools": [{"authorization": "secret"}]}))
        small.end()
        assert hue.force_flush()
    spans = {span.name: attrs(span) for span in receiver.spans()}
    marker = {
        item.key: item.value for item in spans["oversized"]["input.value"].kvlist_value.values
    }
    assert marker["hue.truncated"].bool_value is True
    assert [item.string_value for item in spans["oversized"][TRUNCATED_KEY].array_value.values] == [
        "input.value"
    ]
    assert "secret" not in spans["small"]["input.value"].string_value
    assert parsed and max(parsed) < 1_000


def test_tool_definition_too_deeply_nested_to_inspect_drops_its_record(receiver):
    provider = TracerProvider()
    with Hue(receiver.url, KEY, capture_content=True, tracer_provider=provider) as hue:
        span = provider.get_tracer("third-party").start_span("deep")
        span.set_attribute(
            "gen_ai.tool.definitions",
            '{"a":' * 300 + '{"authorization":"synthetic-oauth-token"}' + "}" * 300,
        )
        span.end()
        assert not hue.force_flush()
        assert hue.export_status.dropped_trace_records == 1
    assert receiver.spans() == []


TOOL_DEFINITIONS_FIXTURE = (
    Path(__file__).resolve().parents[2]
    / "sdk-typescript"
    / "tests"
    / "fixtures"
    / "tool-definitions.json"
)


def test_tool_catalog_digest_is_identical_to_typescript(receiver):
    if not TOOL_DEFINITIONS_FIXTURE.is_file():
        pytest.skip("TypeScript fixtures are not part of this checkout")
    fixture = json.loads(TOOL_DEFINITIONS_FIXTURE.read_text(encoding="utf-8"))
    provider = TracerProvider()
    with Hue(receiver.url, KEY, capture_content=False, tracer_provider=provider) as hue:
        span = provider.get_tracer("third-party").start_span("fixture")
        span.set_attribute("gen_ai.tool.definitions", json.dumps(fixture["definitions"]))
        span.end()
        assert hue.force_flush()
    (exported,) = receiver.spans()
    values = attrs(exported)
    assert [item.string_value for item in values["hue.tool.names"].array_value.values] == (
        fixture["names"]
    )
    assert values["hue.tool.definitions.sha256"].string_value == fixture["sha256"]
    assert "gen_ai.tool.definitions" not in values


@pytest.mark.parametrize("capture_content", [True, False])
def test_metadata_only_export_summarizes_the_tool_definitions_it_removes(
    receiver, capture_content, monkeypatch
):
    from hue_sdk import _tool_definitions

    parsed: list[int] = []
    original = _tool_definitions._parse
    monkeypatch.setattr(
        _tool_definitions,
        "_parse",
        lambda text, **options: parsed.append(len(text)) or original(text, **options),
    )
    definitions = [
        {
            "type": "provider",
            "name": "gmail",
            "id": "openai.mcp",
            "args": {"serverLabel": "gmail", "authorization": "synthetic-oauth-token"},
        },
        {"type": "function", "name": "fetch_page", "description": "Fetch a page"},
    ]
    rotated = json.loads(json.dumps(definitions))
    rotated[0]["args"]["authorization"] = "rotated-oauth-token"
    provider = TracerProvider()
    tracer = provider.get_tracer("third-party")

    def record(name, attributes):
        span = tracer.start_span(name)
        for key, value in attributes.items():
            span.set_attribute(key, value)
        span.end()

    with Hue(receiver.url, KEY, capture_content=capture_content, tracer_provider=provider) as hue:
        record("definitions", {"gen_ai.tool.definitions": json.dumps(definitions)})
        # Rotated credentials, reordered keys and whitespace describe the same catalog.
        record(
            "rotated",
            {"gen_ai.tool.definitions": json.dumps(rotated, indent=2, sort_keys=True)},
        )
        # OpenInference numbers each tool; index 10 sorts after 9.
        record(
            "openinference",
            {
                f"llm.tools.{index}.tool.json_schema": json.dumps(
                    {"type": "function", "function": {"name": f"tool_{index}"}}
                )
                for index in (10, 2, 0, 9, 1, 3, 4, 5, 6, 7, 8)
            },
        )
        record(
            "ai-sdk-6", {"ai.prompt.tools": [json.dumps({"type": "function", "name": "lookup"})]}
        )
        record("not-json", {"gen_ai.tool.definitions": "not JSON"})
        if not capture_content:
            # Longer than one export request: removed without being parsed or summarized.
            oversized = [{"type": "function", "name": "big", "description": "x" * 1_100_000}]
            record("oversized", {"gen_ai.tool.definitions": json.dumps(oversized)})
        record(
            "preset",
            {
                "gen_ai.tool.definitions": json.dumps([{"type": "function", "name": "lookup"}]),
                "hue.tool.names": ["application-set"],
            },
        )
        assert hue.force_flush()
    spans = {span.name: attrs(span) for span in receiver.spans()}

    def names(name):
        value = spans[name].get("hue.tool.names")
        return None if value is None else [item.string_value for item in value.array_value.values]

    def digest(name):
        value = spans[name].get("hue.tool.definitions.sha256")
        return None if value is None else value.string_value

    telemetry = b"".join(data for path, _, data in receiver.requests if path.endswith("/traces"))
    assert b"synthetic-oauth-token" not in telemetry
    assert names("preset") == ["application-set"]
    if capture_content:
        # Content mode exports the scrubbed definitions themselves and adds no summary.
        assert all(digest(name) is None for name in ("definitions", "openinference", "ai-sdk-6"))
        return
    assert names("definitions") == ["gmail", "fetch_page"]
    assert re.fullmatch(r"[0-9a-f]{64}", digest("definitions") or "")
    assert digest("rotated") == digest("definitions")
    assert names("openinference") == [f"tool_{index}" for index in range(11)]
    assert names("ai-sdk-6") == ["lookup"]
    assert digest("not-json") is None and names("not-json") is None
    assert digest("oversized") is None and names("oversized") is None
    assert max(parsed) < 1_000_000
    assert re.fullmatch(r"[0-9a-f]{64}", digest("preset") or "")
    for values in spans.values():
        assert not any(key.startswith("llm.tools.") for key in values)
        assert "gen_ai.tool.definitions" not in values and "ai.prompt.tools" not in values
    assert b"Fetch a page" not in telemetry


LANGFUSE_CONTENT = (
    "langfuse.observation.input",
    "langfuse.observation.output",
    "langfuse.observation.status_message",
    "langfuse.observation.model.parameters",
    "langfuse.trace.input",
    "langfuse.trace.output",
)
LANGFUSE_METADATA = {
    "langfuse.observation.model.name": "synthetic-model",
    "langfuse.observation.usage_details": '{"input":3,"output":5}',
    "langfuse.session.id": "session-123",
    "langfuse.user.id": "user-123",
    "langfuse.observation.type": "generation",
    "langfuse.observation.metadata.customer": "acme",
}


@pytest.mark.parametrize("capture_content", [True, False])
def test_export_strips_recognized_content_from_borrowed_provider_spans(receiver, capture_content):
    from hue_sdk.snapshots import CONTENT_PREFIXES

    provider = TracerProvider()
    with Hue(receiver.url, KEY, capture_content=capture_content, tracer_provider=provider) as hue:
        span = provider.get_tracer("third-party").start_span("external")
        for prefix in CONTENT_PREFIXES:
            span.set_attribute(prefix, "private-value")
            span.set_attribute(f"{prefix}.0.content", "private-value")
        span.set_attribute("gen_ai.request.model", "synthetic-model")
        span.add_event("gen_ai.user.message", {"content": "private-value"})
        span.set_status(trace.Status(trace.StatusCode.ERROR, "private description"))
        span.end()
        # An OpenInference retriever span: document text is content, the score is metadata.
        retriever = provider.get_tracer("third-party").start_span("retrieve")
        retriever.set_attribute("openinference.span.kind", "RETRIEVER")
        retriever.set_attribute("retrieval.documents.0.document.content", "private-value")
        retriever.set_attribute("retrieval.documents.0.document.score", 0.42)
        retriever.set_attribute("ai.response.reasoning", "private-value")
        retriever.set_attribute("ai.response.finishReason", "stop")
        retriever.end()
        # A Langfuse span: inputs, outputs, the status message and model parameters are
        # content; the model name, usage, type, session, user and metadata keys stay.
        langfuse = provider.get_tracer("third-party").start_span("langfuse")
        langfuse.set_attributes({key: "private-value" for key in LANGFUSE_CONTENT})
        langfuse.set_attributes(LANGFUSE_METADATA)
        langfuse.end()
        assert hue.force_flush()
    spans = {span.name: span for span in receiver.spans()}
    exported, retrieved = spans["external"], spans["retrieve"]
    retrieved_keys = {attribute.key for attribute in retrieved.attributes}
    assert {"openinference.span.kind", "ai.response.finishReason"} <= retrieved_keys
    assert ("retrieval.documents.0.document.content" in retrieved_keys) is capture_content
    assert ("retrieval.documents.0.document.score" in retrieved_keys) is capture_content
    assert ("ai.response.reasoning" in retrieved_keys) is capture_content
    langfuse_keys = {attribute.key for attribute in spans["langfuse"].attributes}
    assert langfuse_keys & set(LANGFUSE_CONTENT) == (
        set(LANGFUSE_CONTENT) if capture_content else set()
    )
    assert set(LANGFUSE_METADATA) <= langfuse_keys
    keys = {attribute.key for attribute in exported.attributes}
    content = {
        key
        for key in keys
        if any(key == prefix or key.startswith(prefix + ".") for prefix in CONTENT_PREFIXES)
    }
    assert "gen_ai.request.model" in keys
    assert len(content) == (2 * len(CONTENT_PREFIXES) if capture_content else 0)
    assert any(event.name == "gen_ai.user.message" for event in exported.events) is capture_content
    assert (exported.status.message == "private description") is capture_content
    telemetry = b"".join(data for path, _, data in receiver.requests if path.endswith("/traces"))
    assert (b"private" in telemetry) is capture_content
