"""A netrc entry must not replace the project bearer on Hue requests.

``requests`` trusts the process environment by default. A machine entry for the Hue host, or a
``default`` entry, becomes HTTP basic auth and overwrites ``Authorization``. These tests call
the real clients against a loopback receiver and fail while that replacement still happens.
"""

from __future__ import annotations

from urllib.parse import urlparse

import pytest

from hue_sdk import Hue, TraceVerificationError
from hue_sdk.environment import EnvironmentClient, HueEnvironmentError
from hue_sdk.evals import EvaluationClient, MediaFetchError

KEY = "project-service-key"
TRACE_ID = "1" * 32
RUN_ID = "00000000-0000-4000-8000-000000000010"
ARTIFACT_ID = "00000000-0000-4000-8000-000000000011"
DIGEST = "ab" * 32


def _netrc(receiver_url: str, entry: str) -> str:
    host = urlparse(receiver_url).hostname
    if entry == "host":
        head = f"machine {host}"
    elif entry == "default":
        head = "default"
    else:
        raise AssertionError(entry)
    return f"{head}\nlogin netrc-login\npassword netrc-placeholder\n"


def _expect_bearer(requests: list) -> None:
    paths = [path for path, _, _ in requests]
    required = (
        "/api/v1/projects/current",
        "/api/v1/otlp/v1/traces",
        "/api/v1/otlp/v1/logs",
        f"/api/v1/traces/{TRACE_ID}/receipt",
        f"/api/v1/environment-runs/{RUN_ID}",
        f"/api/v1/artifacts/{ARTIFACT_ID}/download",
        f"/blobs/{DIGEST}",
    )
    missing = [path for path in required if not any(path in seen for seen in paths)]
    assert not missing, missing
    replaced = []
    for path, headers, _ in requests:
        authorization = headers.get("Authorization", "")
        if authorization != f"Bearer {KEY}":
            scheme = authorization.split(" ", 1)[0] or "missing"
            replaced.append(f"{path} sent {scheme}")
    assert not replaced, "\n".join(replaced)


@pytest.mark.parametrize("entry", ["host", "default"])
def test_netrc_does_not_replace_project_bearer(receiver, monkeypatch, tmp_path, entry):
    netrc = tmp_path / "netrc"
    netrc.write_text(_netrc(receiver.url, entry))
    monkeypatch.setenv("NETRC", str(netrc))
    for name in (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ):
        monkeypatch.delenv(name, raising=False)

    with Hue(receiver.url, KEY, capture_content=True, export_timeout_seconds=2) as hue:
        hue.validate_project()
        with hue.model("probe-model", provider="synthetic") as span:
            span.log_inference(output="ok")
        hue.force_flush()
        with pytest.raises(TraceVerificationError):
            hue.verify_trace(TRACE_ID, timeout_millis=400)

    EvaluationClient(receiver.url, KEY, timeout_seconds=2).check_connection()
    with pytest.raises(HueEnvironmentError):
        EnvironmentClient(receiver.url, KEY, timeout_seconds=2).get_run(RUN_ID)
    client = EvaluationClient(receiver.url, KEY, timeout_seconds=2)
    client.download_artifact(ARTIFACT_ID)
    with pytest.raises(MediaFetchError):
        client.media.fetch(sha256=DIGEST, trace_id=TRACE_ID)

    _expect_bearer(receiver.requests)
