"""URL credential fields on span events, span links, and log attributes.

A client span's own ``url.full`` is sanitized before export. The same fields on an
event, a link, or a log record must be sanitized the same way, including when content
capture is off. These tests fail until that copy drops the credential material.
"""

from __future__ import annotations

import pytest
from opentelemetry.trace import Link, SpanContext, SpanKind, TraceFlags
from test_http_capture import attributes

from hue_sdk import Hue

# Obvious placeholders. The sanitizer keeps the label and replaces the following segment.
_USER = "synthetic-user"
_USERINFO = "synthetic-password"
_PATH = "synthetic_url_secret"
_QUERY = "synthetic_query_secret"
_FRAGMENT = "synthetic-fragment"
_RAW = f"http://{_USER}:{_USERINFO}@example.test/token/{_PATH}/items?token={_QUERY}#{_FRAGMENT}"
_PATH_AND_QUERY = f"/token/{_PATH}/items?token={_QUERY}"
_QUERY_ONLY = f"token={_QUERY}"
_FIELDS = {
    "app.id": "kept",
    "url.full": _RAW,
    "http.url": _RAW,
    "http.target": _PATH_AND_QUERY,
    "url.path": f"/token/{_PATH}/items",
    "url.query": _QUERY_ONLY,
}
_SAFE_URL = "http://example.test/token/[redacted]/items"
_SAFE_PATH = "/token/[redacted]/items"
_SECRETS = (_USERINFO, _PATH, _QUERY, _FRAGMENT)


def _assert_safe(values: dict) -> None:
    assert values["app.id"] == "kept"
    assert values["url.full"] == _SAFE_URL
    assert values["http.url"] == _SAFE_URL
    assert values["http.target"] == _SAFE_PATH
    assert values["url.path"] == _SAFE_PATH
    assert "url.query" not in values
    for secret in _SECRETS:
        assert secret not in repr(values)


def _event(span, name: str):
    match = [event for event in span.events if event.name == name]
    assert len(match) == 1
    return match[0]


@pytest.mark.parametrize("capture_content", (True, False))
@pytest.mark.parametrize("kind", (SpanKind.CLIENT, SpanKind.INTERNAL))
def test_event_link_and_log_url_fields_drop_credentials_before_export(
    receiver, capture_content, kind
):
    """The exported record keeps URL identity and drops userinfo, query, fragment, and the
    credential path segment. A client span's own attributes already do this. Events, links,
    and logs must do it on the same export, with content capture on or off."""
    link_context = SpanContext(0x10, 0x20, False, TraceFlags(1))
    with Hue(
        receiver.url,
        "synthetic-http-key",
        capture_content=capture_content,
        live_spans=False,
    ) as hue:
        tracer = hue.tracer_provider.get_tracer("application")
        with tracer.start_as_current_span(
            "operation",
            kind=kind,
            attributes={"http.request.method": "GET", **_FIELDS} if kind == SpanKind.CLIENT else {},
            links=[Link(link_context, attributes=dict(_FIELDS))],
        ) as span:
            span.add_event("callback", dict(_FIELDS))
            span.add_event("query-only", {"app.id": "kept", "url.query": _QUERY_ONLY})
            hue.logger_provider.get_logger("application").emit(
                body="synthetic-log-body",
                attributes=dict(_FIELDS),
            )
        assert hue.force_flush()

    spans = [
        span for span in receiver.spans() if any(event.name == "callback" for event in span.events)
    ]
    assert len(spans) == 1
    (exported,) = spans
    own = attributes(exported)
    if kind == SpanKind.CLIENT:
        # The client span's own URL attributes are already sanitized. Its name becomes the method.
        assert exported.name == "GET"
        assert own["url.full"] == _SAFE_URL
        assert own["http.url"] == _SAFE_URL
        assert own["http.target"] == _SAFE_PATH
        assert own["url.path"] == _SAFE_PATH
        assert "url.query" not in own
        assert own["http.request.method"] == "GET"
    else:
        assert exported.name == "operation"
        assert "url.full" not in own
    _assert_safe(attributes(_event(exported, "callback")))
    query_only = attributes(_event(exported, "query-only"))
    assert query_only["app.id"] == "kept"
    assert "url.query" not in query_only
    assert _QUERY not in repr(query_only)
    (link,) = exported.links
    _assert_safe(attributes(link))

    logs = receiver.logs()
    assert len(logs) == 1
    (log,) = logs
    _assert_safe(attributes(log))
    if capture_content:
        assert log.body.string_value == "synthetic-log-body"
    else:
        assert log.body.string_value == ""

    payload = b"".join(body for _path, _headers, body in receiver.requests)
    for secret in _SECRETS:
        assert secret.encode() not in payload
