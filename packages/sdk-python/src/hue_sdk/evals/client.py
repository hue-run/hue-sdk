from __future__ import annotations

import json
import math
import random
import re
import time
from typing import TYPE_CHECKING, Any
from urllib.parse import quote, urlencode

import requests

from .._otel_compat import suppress_instrumentation
from ..transport import DEFAULT_BASE_URL, normalize_base_url, reject_positional_api_key
from . import _invocations
from ._json import (
    CASE_VALUE_BYTES,
    CASE_VALUE_NODES,
    MISSING,
    aggregate_bounds,
    encode,
    json_value,
    uuid,
)
from ._media import MediaClient, _no_auth

if TYPE_CHECKING:
    from .types import CaseFileWrite


def _tag_names(tags: list[str]) -> list[str]:
    if not isinstance(tags, list) or not all(isinstance(tag, str) for tag in tags):
        raise ValueError("tags must be a list of tag names.")
    return tags


def _repetition(value: int | None, name: str) -> int:
    """A repetition count or number, 1 to 10; ``None`` means 1."""
    if value is None:
        return 1
    if type(value) is not int or not 1 <= value <= 10:
        raise ValueError(f"{name} must be an integer from 1 to 10.")
    return value


def _tagged(tags: list[str] | None) -> dict[str, Any]:
    return {} if tags is None else {"tags": _tag_names(tags)}


class ArtifactSizeError(ValueError):
    """An artifact download that ran past the size its caller expected; the rest is not read."""

    max_bytes: int

    def __init__(self, max_bytes: int) -> None:
        self.max_bytes = max_bytes
        super().__init__(f"Artifact download exceeded the expected {max_bytes} bytes.")


class HueApiError(RuntimeError):
    """A failed evaluation API request; the message is fixed and never includes response text.

    ``status`` is the HTTP status when Hue answered, ``None`` for a connection, timeout or
    parsing failure. ``retry_after_seconds`` is the wait Hue asked for (``Retry-After`` on a 429
    or 503) when it said. ``diagnostic`` is Hue's ``X-Hue-Diagnostic`` code, which tells refusals
    of one status apart, when it sent one.
    """

    status: int | None
    retry_after_seconds: int | None
    diagnostic: str | None
    reason: str | None

    def __init__(
        self,
        status: int | None = None,
        retry_after_seconds: int | None = None,
        diagnostic: str | None = None,
        *,
        reason: str | None = None,
    ) -> None:
        self.status = status
        self.retry_after_seconds = retry_after_seconds
        self.diagnostic = diagnostic
        # ``malformed_response``: Hue answered, but with a body the client refused (oversized or
        # not the JSON it expected); sending the request again would not change it.
        self.reason = reason
        super().__init__(
            f"Hue API request failed (HTTP {status}{f', {diagnostic}' if diagnostic else ''})."
            if status
            else "Hue API connection or response failed."
        )


_TRANSIENT_STATUSES = frozenset((408, 429, 500, 502, 503, 504))


def is_transient_api_error(error: object) -> bool:
    """Whether the same request, sent again, can succeed.

    A connection failure, a timeout, or a status Hue answers while it cannot act yet (408, 429,
    500, 502, 503, 504) is transient. A refusal Hue decided on, any other 4xx, is not, and no
    number of attempts changes it.
    """
    return (
        isinstance(error, HueApiError)
        and error.reason is None
        and (error.status is None or error.status in _TRANSIENT_STATUSES)
    )


_DIAGNOSTIC = re.compile(r"[a-z_]{1,64}")


def _diagnostic_of(response: requests.Response) -> str | None:
    value = response.headers.get("X-Hue-Diagnostic")
    return value if value is not None and _DIAGNOSTIC.fullmatch(value) else None


def _retryable(method: str, body: Any, idempotent: bool) -> bool:
    """Whether a request may be sent again after a transient failure.

    Every read, an update that sets fields to given values (sent twice, it changes nothing more)
    and a mutation the server deduplicates by the ``idempotencyKey`` in its body. Any other
    mutation is sent once; its caller resolves the outcome before asking again.
    """
    if method == "GET" or idempotent:
        return True
    return isinstance(body, dict) and isinstance(body.get("idempotencyKey"), str)


_REGISTRY_FIELD_ALIASES = (
    ("datasetId", "evalSetId"),
    ("datasetVersionId", "evalSetVersionId"),
    ("scorerId", "evaluatorId"),
    ("scorerVersionId", "evaluatorVersionId"),
)
_REGISTRY_ENVELOPES = frozenset(("items", "item", "versions", "version"))
# Past any envelope nesting Hue sends, and shallow enough that a walk stays far inside the
# recursion limit on every supported Python.
_ALIAS_DEPTH = 64


def _product_registry_fields(value: Any) -> Any:
    """Add product names only to Hue envelopes, leaving customer JSON untouched."""
    try:
        return _registry_fields(value, 0)
    except RecursionError:
        raise HueApiError(reason="malformed_response") from None


def _registry_fields(value: Any, depth: int) -> Any:
    if depth > _ALIAS_DEPTH:
        raise HueApiError(reason="malformed_response")
    if isinstance(value, list):
        return [_registry_fields(item, depth + 1) for item in value]
    if not isinstance(value, dict):
        return value
    result = dict(value)
    for key in _REGISTRY_ENVELOPES & result.keys():
        result[key] = _registry_fields(result[key], depth + 1)
    for legacy, product in _REGISTRY_FIELD_ALIASES:
        if legacy in result:
            if product in result and result[product] != result[legacy]:
                raise HueApiError()
            result[product] = result[legacy]
    return result


_RUN_FIELD_ALIASES = (
    ("datasetId", "evalSetId"),
    ("datasetName", "evalSetName"),
    ("datasetDisplayName", "evalSetDisplayName"),
    ("datasetVersion", "evalSetVersion"),
    ("datasetVersionId", "evalSetVersionId"),
    ("datasetVersionIds", "evalSetVersionIds"),
    ("scorerId", "evaluatorId"),
    ("scorerName", "evaluatorName"),
    ("scorerVersion", "evaluatorVersion"),
    ("scorerVersionId", "evaluatorVersionId"),
    ("scorerVersionIds", "evaluatorVersionIds"),
    ("scorerVersions", "evaluatorVersions"),
    ("evaluationRunId", "scoringId"),
)
_RUN_ENVELOPES = frozenset(
    ("items", "item", "versions", "version", "scorerVersions", "evaluatorVersions")
)


def _product_run_fields(value: Any, kind: str) -> Any:
    """Name Hue run/scoring envelopes without changing customer JSON fields."""
    try:
        return _run_fields(value, kind, 0)
    except RecursionError:
        raise HueApiError(reason="malformed_response") from None


def _run_fields(value: Any, kind: str, depth: int) -> Any:
    if depth > _ALIAS_DEPTH:
        raise HueApiError(reason="malformed_response")
    if isinstance(value, list):
        return [_run_fields(item, kind, depth + 1) for item in value]
    if not isinstance(value, dict):
        return value
    result = dict(value)
    for key in _RUN_ENVELOPES & result.keys():
        result[key] = _run_fields(result[key], kind, depth + 1)
    for key in ("evaluation", "scoring"):
        if key in result:
            result[key] = _run_fields(result[key], "scoring", depth + 1)
    identity_alias = ("runId", "scoringId") if kind == "result" else ("experimentId", "runId")
    aliases = (*_RUN_FIELD_ALIASES, identity_alias)
    for legacy, product in aliases:
        if legacy in result:
            if product in result and result[product] != result[legacy]:
                raise HueApiError()
            result[product] = result[legacy]
    if "evaluation" in result and "scoring" not in result:
        result["scoring"] = result["evaluation"]
    return result


# The bounds of a request body as a whole: 4 MiB, holding several values each checked on its own.
_REQUEST_BOUNDS = aggregate_bounds(4 * 1024 * 1024)


def _check_case_write(
    expected_revision: object, external_key: object, inputs: Any, expected: Any, metadata: object
) -> None:
    """Check what a case write's fields can be checked for here, as Hue checks them: a positive
    integer ``expected_revision``, an ``external_key`` of 1–200 UTF-16 code units of well-formed
    text without NUL, and ``inputs``, ``expected`` and a dict ``metadata`` within one value's JSON
    bounds."""
    if (
        isinstance(expected_revision, bool)
        or type(expected_revision) is not int
        or expected_revision < 1
    ):
        raise ValueError("expected_revision must be a positive integer.")
    if (
        not isinstance(external_key, str)
        or not external_key
        or "\0" in external_key
        or any(0xD800 <= ord(c) <= 0xDFFF for c in external_key)
        or len(external_key.encode("utf-16-le")) // 2 > 200
    ):
        raise ValueError("external_key must be 1–200 UTF-16 code units of well-formed text.")
    json_value(inputs, CASE_VALUE_BYTES, max_nodes=CASE_VALUE_NODES)
    if expected is not MISSING:
        json_value(expected, CASE_VALUE_BYTES, max_nodes=CASE_VALUE_NODES)
    if metadata is not None:
        if not isinstance(metadata, dict):
            raise ValueError("metadata must be a dict.")
        json_value(metadata, CASE_VALUE_BYTES, max_nodes=CASE_VALUE_NODES)


# Times a refused request is sent again before its refusal is the caller's error.
_REFUSAL_RETRIES = 4
# A refusal asking for a longer wait fails at once rather than holding the caller.
_MAX_REFUSAL_RETRY_AFTER_SECONDS = 5


def _retry_after_seconds(response: requests.Response) -> int | None:
    """The whole-second ``Retry-After`` of a 429 or 503, whatever its length, when Hue sent one."""
    if response.status_code not in (429, 503):
        return None
    header = (response.headers.get("Retry-After") or "").strip()
    if not (header.isascii() and header.isdigit()) or len(header) > 6:
        return None
    return int(header)


def _refusal_retry_after(response: requests.Response) -> int | None:
    """The whole-second ``Retry-After`` of a 429 or 503 asking for at most 5 seconds.

    Hue sends one only when it refused the request before acting on it, such as a busy key check,
    so sending any method again is safe. A date, a longer wait or any other failure, a timeout
    included, is not retried.
    """
    if response.status_code not in (429, 503):
        return None
    header = (response.headers.get("Retry-After") or "").strip()
    if not (header.isascii() and header.isdigit()) or len(header) > 6:
        return None
    seconds = int(header)
    return seconds if seconds <= _MAX_REFUSAL_RETRY_AFTER_SECONDS else None


class EvaluationClient:
    """Project-key v1 client. A mutation without an idempotency key is sent once.

    A request Hue refused before acting on it with a short ``Retry-After`` (HTTP 429 or 503, at
    most 5 seconds) is sent again after that wait, up to four times, whatever its method. A read,
    or a mutation the server deduplicates by the ``idempotencyKey`` in its body, is also sent
    again after a connection failure, a timeout or a 408 or 5xx that carried no ``Retry-After``,
    up to ``max_attempts`` (default 4) times with a jittered backoff; ``is_transient_api_error``
    names those failures. A mutation without a key is never sent again implicitly; its caller
    retains the key it would send and resolves the outcome first.

    ``EvaluationClient(api_key=...)`` uses Hue Cloud. ``base_url`` overrides the origin;
    existing ``EvaluationClient(base_url, api_key)`` calls remain supported, and a bare key
    in the first position raises ``TypeError`` naming ``api_key=`` instead.
    Returned dictionaries use the public HTTP contract's camelCase field names.
    Connection/read timeout is bounded; redirects and oversized responses are rejected.
    """

    base_url: str

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        api_key: str | None = None,
        *,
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
        if (
            isinstance(max_attempts, bool)
            or type(max_attempts) is not int
            or not 1 <= max_attempts <= 10
        ):
            raise ValueError("max_attempts must be 1–10.")
        # Runner-facing reads of a case pinned to a World model reference require the header.
        self._headers = {"Authorization": f"Bearer {api_key}", "X-Hue-World-Reference": "1"}
        self._timeout = timeout_seconds
        self._max_attempts = max_attempts
        # Recorded media read back by digest: one file (``fetch``) or every digest part of a
        # recorded value (``resolve``). Needs a key that may read recorded content.
        self.media = MediaClient(self.base_url, self._headers, timeout_seconds)

    def __repr__(self) -> str:
        return "EvaluationClient()"

    def create_eval_invocation(
        self,
        *,
        idempotency_key: str,
        deadline_at: str,
        eval_set_id: str | None = None,
        eval_set_version_id: str | None = None,
        evaluator_ids: list[str] | None = None,
        evaluator_version_ids: list[str] | None = None,
        name: str | None = None,
        config: Any = MISSING,
        policy: dict[str, Any] | None = None,
        ci: dict[str, Any] | None = None,
        baseline_run_id: str | None = None,
    ) -> dict[str, Any]:
        """Create or recover a frozen invocation before resolving latest selections.

        Replay the same key and body, including the original deadline. Hue owns the gate verdict.
        """
        body: dict[str, Any] = {"idempotencyKey": idempotency_key, "deadlineAt": deadline_at}
        fields = {
            "evalSetId": eval_set_id,
            "evalSetVersionId": eval_set_version_id,
            "evaluatorIds": evaluator_ids,
            "evaluatorVersionIds": evaluator_version_ids,
            "name": name,
            "policy": policy,
            "ci": ci,
            "baselineRunId": baseline_run_id,
        }
        body.update({key: value for key, value in fields.items() if value is not None})
        if config is not MISSING:
            body["config"] = config
        return self._invocation_response(
            self._request("POST", "/eval-invocations", _invocations.creation(body))
        )

    def get_eval_invocation(self, invocation_id: str) -> dict[str, Any]:
        """Read saved inputs and receipt without executing agents; accepts candidate run ID too."""
        return self._invocation_response(
            self._request("GET", f"/eval-invocations/{uuid(invocation_id)}")
        )

    def get_eval_invocation_by_key(self, idempotency_key: str) -> dict[str, Any]:
        """Look up this project's saved invocation before computing a new deadline."""
        key = _invocations.operation(idempotency_key)["idempotencyKey"]
        return self._invocation_response(
            self._request("GET", f"/eval-invocations?idempotencyKey={quote(key, safe='')}")
        )

    def create_eval_baseline(
        self,
        invocation_id: str,
        *,
        idempotency_key: str,
        ci: dict[str, Any],
    ) -> dict[str, Any]:
        """Clone frozen inputs for the intended base commit without resolving latest versions."""
        context = _invocations.ci_context(ci)
        if not context.get("commitSha"):
            raise ValueError("Baseline CI context requires commitSha.")
        return self._invocation_response(
            self._request(
                "POST",
                f"/eval-invocations/{uuid(invocation_id)}/baseline",
                {**_invocations.operation(idempotency_key), "ci": context},
            )
        )

    def finalize_eval_invocation(
        self,
        invocation_id: str,
        *,
        idempotency_key: str,
        execution_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        """Freeze Hue's gate receipt. Wait for scoring first; premature calls freeze incomplete."""
        return self._invocation_response(
            self._request(
                "POST",
                f"/eval-invocations/{uuid(invocation_id)}/finalize",
                _invocations.operation(idempotency_key, execution_ids),
            )
        )

    def cancel_eval_invocation(
        self,
        invocation_id: str,
        *,
        idempotency_key: str,
        reason: str,
    ) -> dict[str, Any]:
        """Durably cancel admission, agent execution and scoring."""
        if reason not in ("interrupted", "deadline", "runner_error"):
            raise ValueError("Invalid invocation cancellation reason.")
        return self._invocation_response(
            self._request(
                "POST",
                f"/eval-invocations/{uuid(invocation_id)}/cancel",
                {**_invocations.operation(idempotency_key), "reason": reason},
            )
        )

    def _invocation_response(self, value: Any) -> dict[str, Any]:
        try:
            return _invocations.hydrate(value, lambda path: self._request("GET", path))
        except (ValueError, TypeError, KeyError) as error:
            raise HueApiError(reason="malformed_response") from error

    def _request(
        self, method: str, path: str, body: Any = MISSING, *, idempotent: bool = False
    ) -> Any:
        payload = None if body is MISSING else encode(json_value(body, **_REQUEST_BOUNDS))
        attempts = self._max_attempts if _retryable(method, body, idempotent) else 1
        attempt = 1
        while True:
            try:
                return self._request_once(method, path, payload)
            except HueApiError as error:
                # A refusal that carried ``Retry-After`` was decided in ``_request_once``: sent
                # again while the wait was short, the caller's error when it was long. This loop
                # covers the failures Hue did not time: a lost connection, a timeout, a 5xx or
                # 408 without the header.
                if (
                    not is_transient_api_error(error)
                    or error.retry_after_seconds is not None
                    or attempt >= attempts
                ):
                    raise
            backoff = min(0.1 * 2 ** (attempt - 1), 2.0)
            time.sleep(backoff + random.random() * backoff)
            attempt += 1

    @suppress_instrumentation()
    def _request_once(self, method: str, path: str, payload: bytes | None) -> Any:
        try:
            attempt = 0
            while True:
                with requests.request(
                    method,
                    f"{self.base_url}/api/v1{path}",
                    data=payload,
                    headers={
                        **self._headers,
                        **({"Content-Type": "application/json"} if payload is not None else {}),
                    },
                    timeout=self._timeout,
                    allow_redirects=False,
                    stream=True,
                ) as response:
                    delay = _refusal_retry_after(response) if attempt < _REFUSAL_RETRIES else None
                    if delay is None:
                        if not 200 <= response.status_code < 300:
                            raise HueApiError(
                                response.status_code,
                                _retry_after_seconds(response),
                                _diagnostic_of(response),
                            )
                        chunks: list[bytes] = []
                        size = 0
                        for chunk in response.iter_content(chunk_size=8192):
                            size += len(chunk)
                            if size > 4_500_000:
                                raise HueApiError(reason="malformed_response")
                            chunks.append(chunk)
                        return json.loads(
                            b"".join(chunks).decode("utf-8"), parse_constant=_invalid_constant
                        )
                # Never sooner than asked; jitter spreads out parallel requests refused together.
                time.sleep(delay * (1 + random.random() / 2))
                attempt += 1
        except HueApiError:
            raise
        except requests.RequestException:
            raise HueApiError() from None
        except (ValueError, UnicodeError, RecursionError):
            raise HueApiError(reason="malformed_response") from None

    @staticmethod
    def _page(after: str | None, limit: int, tags: list[str] | None = None) -> str:
        if type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError("Page limit must be 1–100.")
        query: list[tuple[str, str | int]] = [("limit", limit)]
        if after is not None:
            query.append(("after", uuid(after)))
        # Items carrying any of the named tags.
        query.extend(("tag", tag) for tag in ([] if tags is None else _tag_names(tags)))
        return "?" + urlencode(query)

    def check_connection(self) -> dict[str, Any]:
        return self._request("GET", "/projects/current")

    def create_dataset(
        self, *, name: str, slug: str, description: str = "", tags: list[str] | None = None
    ) -> dict[str, Any]:
        """Creates a dataset; `tags` names its first tags, creating any the project lacks."""
        return self._request(
            "POST",
            "/datasets",
            {"name": name, "slug": slug, "description": description, **_tagged(tags)},
        )

    def update_dataset(
        self,
        dataset_id: str,
        *,
        name: str | None = None,
        slug: str | None = None,
        description: str | None = None,
        tags: list[str] | None = None,
    ) -> dict[str, Any]:
        """Renames a dataset or replaces its tags by name; omitted fields stay."""
        return self._request(
            "PATCH",
            f"/datasets/{uuid(dataset_id)}",
            {
                **({"name": name} if name is not None else {}),
                **({"slug": slug} if slug is not None else {}),
                **({"description": description} if description is not None else {}),
                **_tagged(tags),
            },
            idempotent=True,
        )

    def get_dataset(self, dataset_id: str) -> dict[str, Any]:
        return self._request("GET", f"/datasets/{uuid(dataset_id)}")

    def list_datasets(
        self, *, after: str | None = None, limit: int = 100, tags: list[str] | None = None
    ) -> dict[str, Any]:
        return self._request("GET", f"/datasets{self._page(after, limit, tags)}")

    def create_dataset_version(
        self, dataset_id: str, *, from_version_id: str | None = None
    ) -> dict[str, Any]:
        return self._request(
            "POST",
            f"/datasets/{uuid(dataset_id)}/versions",
            {} if from_version_id is None else {"fromVersionId": uuid(from_version_id)},
        )

    def get_dataset_version(self, version_id: str) -> dict[str, Any]:
        return self._request("GET", f"/dataset-versions/{uuid(version_id)}")

    def list_cases(
        self, version_id: str, *, after: str | None = None, limit: int = 100
    ) -> dict[str, Any]:
        return self._request(
            "GET", f"/dataset-versions/{uuid(version_id)}/cases{self._page(after, limit)}"
        )

    def add_case(
        self,
        version_id: str,
        *,
        expected_revision: int,
        external_key: str,
        inputs: Any,
        expected: Any = MISSING,
        metadata: dict[str, Any] | None = None,
        files: list[CaseFileWrite | dict[str, str]] | None = None,
    ) -> dict[str, Any]:
        """Add a case to a draft version at its expected revision.

        ``files`` pins up to 32 input files: an artifact this project holds
        (``CaseFileWrite(role=..., artifact_id=...)`` or ``{"artifactId": ..., "role": ...}``), or
        a file the client uploads first as a verified artifact, from ``data`` or read from
        ``path``: hashed a slice at a time when the case is checked, then read again as it is
        uploaded, one file at a time, so no more than one file is held in memory; only bytes that
        match the checked SHA-256 are sent. An uploaded file must have one of the artifact content
        types, a name of 1–255 UTF-16 code units (a character above U+FFFF counts twice) without
        surrogates, path separators or control characters, and 1 byte to 100 MiB. Every file and the
        case itself (its revision, key, values and size) are checked before the first upload; a
        case Hue would refuse raises ``ValueError`` without a request. A file given by ``path``
        that changed after it was checked, or can no longer be read, raises ``ValueError`` before
        any of its bytes are sent: it is not staged and the case is not written. The reservation
        key names the version, ``external_key``, the role and the bytes, so the same case sent
        again reuses its artifacts.
        """
        # The canonical spelling: the reservation keys of uploaded files name the version.
        version_id = uuid(version_id).lower()
        _check_case_write(expected_revision, external_key, inputs, expected, metadata)
        body: dict[str, Any] = {
            "expectedRevision": expected_revision,
            "externalKey": external_key,
            "inputs": inputs,
            **({"expected": expected} if expected is not MISSING else {}),
            **({"metadata": metadata} if metadata is not None else {}),
        }
        if files is not None:
            from ._files import case_file_references

            # The case is checked as it will be sent, with a stand-in for each upload's artifact.
            body["files"] = case_file_references(
                self,
                version_id,
                external_key,
                files,
                before_upload=lambda stand_ins: json_value(
                    {**body, "files": stand_ins}, **_REQUEST_BOUNDS
                ),
            )
        return self._request("POST", f"/dataset-versions/{version_id}/cases", body)

    def freeze_dataset_version(self, version_id: str, expected_revision: int) -> dict[str, Any]:
        return self._request(
            "POST",
            f"/dataset-versions/{uuid(version_id)}/freeze",
            {"expectedRevision": expected_revision},
        )

    def create_scorer(
        self, *, name: str, slug: str, description: str = "", tags: list[str] | None = None
    ) -> dict[str, Any]:
        """Creates a scorer; `tags` names its first tags, creating any the project lacks."""
        return self._request(
            "POST",
            "/scorers",
            {"name": name, "slug": slug, "description": description, **_tagged(tags)},
        )

    def update_scorer(
        self,
        scorer_id: str,
        *,
        name: str | None = None,
        description: str | None = None,
        tags: list[str] | None = None,
    ) -> dict[str, Any]:
        """Renames a scorer or replaces its tags by name; omitted fields stay."""
        return self._request(
            "PATCH",
            f"/scorers/{uuid(scorer_id)}",
            {
                **({"name": name} if name is not None else {}),
                **({"description": description} if description is not None else {}),
                **_tagged(tags),
            },
            idempotent=True,
        )

    def list_tags(self) -> dict[str, Any]:
        """The project's tags in its order: as people arranged them in Hue, then newer tags."""
        return self._request("GET", "/tags")

    def get_scorer(self, scorer_id: str) -> dict[str, Any]:
        return self._request("GET", f"/scorers/{uuid(scorer_id)}")

    def list_scorers(
        self, *, after: str | None = None, limit: int = 100, tags: list[str] | None = None
    ) -> dict[str, Any]:
        return self._request("GET", f"/scorers{self._page(after, limit, tags)}")

    def publish_scorer_version(self, scorer_id: str, definition: dict[str, Any]) -> dict[str, Any]:
        return self._request(
            "POST", f"/scorers/{uuid(scorer_id)}/versions", {"definition": definition}
        )

    def get_scorer_version(self, version_id: str) -> dict[str, Any]:
        return self._request("GET", f"/scorer-versions/{uuid(version_id)}")

    def create_eval_set(
        self, *, name: str, slug: str, description: str = "", tags: list[str] | None = None
    ) -> dict[str, Any]:
        return _product_registry_fields(
            self.create_dataset(name=name, slug=slug, description=description, tags=tags)
        )

    def update_eval_set(
        self,
        eval_set_id: str,
        *,
        name: str | None = None,
        slug: str | None = None,
        description: str | None = None,
        tags: list[str] | None = None,
    ) -> dict[str, Any]:
        return _product_registry_fields(
            self.update_dataset(
                eval_set_id, name=name, slug=slug, description=description, tags=tags
            )
        )

    def get_eval_set(self, eval_set_id: str) -> dict[str, Any]:
        return _product_registry_fields(self.get_dataset(eval_set_id))

    def list_eval_sets(
        self, *, after: str | None = None, limit: int = 100, tags: list[str] | None = None
    ) -> dict[str, Any]:
        return _product_registry_fields(self.list_datasets(after=after, limit=limit, tags=tags))

    def create_eval_set_version(
        self, eval_set_id: str, *, from_version_id: str | None = None
    ) -> dict[str, Any]:
        return _product_registry_fields(
            self.create_dataset_version(eval_set_id, from_version_id=from_version_id)
        )

    def get_eval_set_version(self, version_id: str) -> dict[str, Any]:
        return _product_registry_fields(self.get_dataset_version(version_id))

    def list_eval_set_cases(
        self, version_id: str, *, after: str | None = None, limit: int = 100
    ) -> dict[str, Any]:
        return _product_registry_fields(self.list_cases(version_id, after=after, limit=limit))

    def add_eval_set_case(
        self,
        version_id: str,
        *,
        expected_revision: int,
        external_key: str,
        inputs: Any,
        expected: Any = MISSING,
        metadata: dict[str, Any] | None = None,
        files: list[CaseFileWrite | dict[str, str]] | None = None,
    ) -> dict[str, Any]:
        """Add a case to a draft eval set version; ``files`` as in ``add_case``."""
        return _product_registry_fields(
            self.add_case(
                version_id,
                expected_revision=expected_revision,
                external_key=external_key,
                inputs=inputs,
                expected=expected,
                metadata=metadata,
                files=files,
            )
        )

    def freeze_eval_set_version(self, version_id: str, expected_revision: int) -> dict[str, Any]:
        return _product_registry_fields(self.freeze_dataset_version(version_id, expected_revision))

    def create_evaluator(
        self, *, name: str, slug: str, description: str = "", tags: list[str] | None = None
    ) -> dict[str, Any]:
        return _product_registry_fields(
            self.create_scorer(name=name, slug=slug, description=description, tags=tags)
        )

    def update_evaluator(
        self,
        evaluator_id: str,
        *,
        name: str | None = None,
        description: str | None = None,
        tags: list[str] | None = None,
    ) -> dict[str, Any]:
        return _product_registry_fields(
            self.update_scorer(evaluator_id, name=name, description=description, tags=tags)
        )

    def get_evaluator(self, evaluator_id: str) -> dict[str, Any]:
        return _product_registry_fields(self.get_scorer(evaluator_id))

    def list_evaluators(
        self, *, after: str | None = None, limit: int = 100, tags: list[str] | None = None
    ) -> dict[str, Any]:
        return _product_registry_fields(self.list_scorers(after=after, limit=limit, tags=tags))

    def publish_evaluator_version(
        self, evaluator_id: str, definition: dict[str, Any]
    ) -> dict[str, Any]:
        return _product_registry_fields(self.publish_scorer_version(evaluator_id, definition))

    def get_evaluator_version(self, version_id: str) -> dict[str, Any]:
        return _product_registry_fields(self.get_scorer_version(version_id))

    def create_experiment(
        self,
        *,
        idempotency_key: str,
        name: str,
        dataset_version_id: str,
        scorer_version_ids: list[str],
        config: Any,
        tags: list[str] | None = None,
        repetitions: int | None = None,
    ) -> dict[str, Any]:
        """Creates an experiment. ``repetitions`` (1 to 10) runs each case that many times in the
        one experiment, each run its own execution; omitted or 1, each case runs once and the
        field is not sent, so servers without repetitions accept the request."""
        count = _repetition(repetitions, "repetitions")
        return self._request(
            "POST",
            "/experiments",
            {
                "idempotencyKey": idempotency_key,
                "name": name,
                "datasetVersionId": uuid(dataset_version_id),
                "scorerVersionIds": [uuid(i) for i in scorer_version_ids],
                "config": config,
                **_tagged(tags),
                **({"repetitions": count} if count > 1 else {}),
            },
        )

    def get_experiment(self, experiment_id: str) -> dict[str, Any]:
        return self._request("GET", f"/experiments/{uuid(experiment_id)}")

    def update_experiment(
        self, experiment_id: str, *, name: str | None = None, tags: list[str] | None = None
    ) -> dict[str, Any]:
        """Renames an experiment or replaces its own tags by name; it also shows its dataset's."""
        return self._request(
            "PATCH",
            f"/experiments/{uuid(experiment_id)}",
            {**({"name": name} if name is not None else {}), **_tagged(tags)},
            idempotent=True,
        )

    def list_experiment_items(
        self, experiment_id: str, *, after: str | None = None, limit: int = 100
    ) -> dict[str, Any]:
        return self._request(
            "GET", f"/experiments/{uuid(experiment_id)}/items{self._page(after, limit)}"
        )

    def get_experiment_case(
        self, experiment_id: str, case_id: str, *, repetition: int = 1
    ) -> dict[str, Any]:
        """Reads one frozen case of an experiment, with run variables rendered for
        ``repetition`` (1, the default, for an experiment that runs each case once)."""
        count = _repetition(repetition, "repetition")
        query = f"?repetition={count}" if count > 1 else ""
        return self._request(
            "GET", f"/experiments/{uuid(experiment_id)}/items/{uuid(case_id)}{query}"
        )

    def start_execution(
        self,
        experiment_id: str,
        case_id: str,
        *,
        idempotency_key: str,
        trace_external_id: str | None = None,
        previous_execution_id: str | None = None,
        allow_uncertain_retry: bool = False,
        repetition: int | None = None,
    ) -> dict[str, Any]:
        """Starts an execution of a case. ``repetition`` names which run of the case this is, 1
        to the experiment's ``repetitions``; each repetition keeps its own attempts. Omitted or
        1, the field is not sent."""
        if type(allow_uncertain_retry) is not bool:
            raise TypeError("allow_uncertain_retry must explicitly be a boolean.")
        count = _repetition(repetition, "repetition")
        return self._request(
            "POST",
            f"/experiments/{uuid(experiment_id)}/items/{uuid(case_id)}/start",
            {
                "idempotencyKey": idempotency_key,
                **({"repetition": count} if count > 1 else {}),
                **({"traceExternalId": trace_external_id} if trace_external_id is not None else {}),
                **(
                    {"previousExecutionId": uuid(previous_execution_id)}
                    if previous_execution_id is not None
                    else {}
                ),
                **({"allowUncertainRetry": True} if allow_uncertain_retry else {}),
            },
        )

    def get_execution(self, execution_id: str) -> dict[str, Any]:
        return self._request("GET", f"/experiment-executions/{uuid(execution_id)}")

    def complete_execution(self, execution_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        """Payload uses protocol fields, including idempotencyKey and explicit output presence."""
        return self._request(
            "POST", f"/experiment-executions/{uuid(execution_id)}/complete", payload
        )

    def finish_experiment(self, experiment_id: str, idempotency_key: str) -> dict[str, Any]:
        return self._request(
            "POST",
            f"/experiments/{uuid(experiment_id)}/finish",
            {"idempotencyKey": idempotency_key},
        )

    def create_evaluation_run(
        self,
        *,
        idempotency_key: str,
        name: str,
        subject_ids: list[str],
        scorer_version_ids: list[str],
    ) -> dict[str, Any]:
        return self._request(
            "POST",
            "/evaluation-runs",
            {
                "idempotencyKey": idempotency_key,
                "name": name,
                "subjectIds": [uuid(i) for i in subject_ids],
                "scorerVersionIds": [uuid(i) for i in scorer_version_ids],
            },
        )

    def get_evaluation_run(self, run_id: str) -> dict[str, Any]:
        return self._request("GET", f"/evaluation-runs/{uuid(run_id)}")

    def list_evaluation_items(
        self, run_id: str, *, after: str | None = None, limit: int = 100
    ) -> dict[str, Any]:
        return self._request(
            "GET", f"/evaluation-runs/{uuid(run_id)}/items{self._page(after, limit)}"
        )

    def get_subject(self, subject_id: str) -> dict[str, Any]:
        return self._request("GET", f"/evaluation-subjects/{uuid(subject_id)}")

    def submit_results(
        self, run_id: str, *, idempotency_key: str, results: list[dict[str, Any]]
    ) -> dict[str, Any]:
        return self._request(
            "POST",
            f"/evaluation-runs/{uuid(run_id)}/results",
            {"idempotencyKey": idempotency_key, "results": results},
        )

    def list_results(
        self, run_id: str, *, after: str | None = None, limit: int = 100
    ) -> dict[str, Any]:
        return self._request(
            "GET", f"/evaluation-runs/{uuid(run_id)}/results{self._page(after, limit)}"
        )

    def get_result(self, result_id: str) -> dict[str, Any]:
        return self._request("GET", f"/evaluation-results/{uuid(result_id)}")

    def create_run(
        self,
        *,
        idempotency_key: str,
        name: str,
        eval_set_version_id: str,
        evaluator_version_ids: list[str],
        config: Any,
        tags: list[str] | None = None,
        repetitions: int | None = None,
    ) -> dict[str, Any]:
        """Creates a run; ``repetitions`` as for ``create_experiment``."""
        count = _repetition(repetitions, "repetitions")
        return _product_run_fields(
            self._request(
                "POST",
                "/experiments",
                {
                    "idempotencyKey": idempotency_key,
                    "name": name,
                    "evalSetVersionId": uuid(eval_set_version_id),
                    "evaluatorVersionIds": [uuid(i) for i in evaluator_version_ids],
                    "config": config,
                    **_tagged(tags),
                    **({"repetitions": count} if count > 1 else {}),
                },
            ),
            "run",
        )

    def get_run(self, run_id: str) -> dict[str, Any]:
        return _product_run_fields(self.get_experiment(run_id), "run")

    def update_run(
        self, run_id: str, *, name: str | None = None, tags: list[str] | None = None
    ) -> dict[str, Any]:
        """Renames a run or replaces its own tags by name; its eval set's tags are not its own."""
        return self.update_experiment(run_id, name=name, tags=tags)

    def list_run_items(
        self, run_id: str, *, after: str | None = None, limit: int = 100
    ) -> dict[str, Any]:
        return _product_run_fields(
            self.list_experiment_items(run_id, after=after, limit=limit), "run"
        )

    def get_run_case(self, run_id: str, case_id: str, *, repetition: int = 1) -> dict[str, Any]:
        return _product_run_fields(
            self.get_experiment_case(run_id, case_id, repetition=repetition), "run"
        )

    def start_run_execution(
        self,
        run_id: str,
        case_id: str,
        *,
        idempotency_key: str,
        trace_external_id: str | None = None,
        previous_execution_id: str | None = None,
        allow_uncertain_retry: bool = False,
        repetition: int | None = None,
    ) -> dict[str, Any]:
        return _product_run_fields(
            self.start_execution(
                run_id,
                case_id,
                idempotency_key=idempotency_key,
                trace_external_id=trace_external_id,
                previous_execution_id=previous_execution_id,
                allow_uncertain_retry=allow_uncertain_retry,
                repetition=repetition,
            ),
            "run",
        )

    def get_run_execution(self, execution_id: str) -> dict[str, Any]:
        return _product_run_fields(self.get_execution(execution_id), "run")

    def complete_run_execution(self, execution_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        return _product_run_fields(self.complete_execution(execution_id, payload), "run")

    def finish_run(self, run_id: str, idempotency_key: str) -> dict[str, Any]:
        return _product_run_fields(self.finish_experiment(run_id, idempotency_key), "run")

    def create_scoring(
        self,
        *,
        idempotency_key: str,
        name: str,
        subject_ids: list[str],
        evaluator_version_ids: list[str],
    ) -> dict[str, Any]:
        return _product_run_fields(
            self._request(
                "POST",
                "/evaluation-runs",
                {
                    "idempotencyKey": idempotency_key,
                    "name": name,
                    "subjectIds": [uuid(i) for i in subject_ids],
                    "evaluatorVersionIds": [uuid(i) for i in evaluator_version_ids],
                },
            ),
            "scoring",
        )

    def get_scoring(self, scoring_id: str) -> dict[str, Any]:
        return _product_run_fields(self.get_evaluation_run(scoring_id), "scoring")

    def list_scorings(self, *, after: str | None = None, limit: int = 100) -> dict[str, Any]:
        return _product_run_fields(
            self._request("GET", f"/evaluation-runs{self._page(after, limit)}"), "scoring"
        )

    def list_scoring_items(
        self, scoring_id: str, *, after: str | None = None, limit: int = 100
    ) -> dict[str, Any]:
        return _product_run_fields(
            self.list_evaluation_items(scoring_id, after=after, limit=limit), "scoring"
        )

    def get_scoring_subject(self, subject_id: str) -> dict[str, Any]:
        return _product_run_fields(self.get_subject(subject_id), "run")

    def submit_scoring_results(
        self, scoring_id: str, *, idempotency_key: str, results: list[dict[str, Any]]
    ) -> dict[str, Any]:
        return _product_run_fields(
            self._request(
                "POST",
                f"/evaluation-runs/{uuid(scoring_id)}/results",
                {"idempotencyKey": idempotency_key, "results": results},
            ),
            "result",
        )

    def list_scoring_results(
        self, scoring_id: str, *, after: str | None = None, limit: int = 100
    ) -> dict[str, Any]:
        return _product_run_fields(
            self.list_results(scoring_id, after=after, limit=limit), "result"
        )

    def get_scoring_result(self, result_id: str) -> dict[str, Any]:
        return _product_run_fields(self.get_result(result_id), "result")

    def create_judge_jobs(
        self, run_id: str, *, idempotency_key: str, jobs: list[dict[str, str]]
    ) -> dict[str, Any]:
        return self._request(
            "POST",
            f"/evaluation-runs/{uuid(run_id)}/judge-jobs",
            {"idempotencyKey": idempotency_key, "jobs": jobs},
        )

    def list_judge_jobs(
        self, run_id: str, *, after: str | None = None, limit: int = 100
    ) -> dict[str, Any]:
        return self._request(
            "GET", f"/evaluation-runs/{uuid(run_id)}/judge-jobs{self._page(after, limit)}"
        )

    def get_judge_job(self, job_id: str) -> dict[str, Any]:
        return self._request("GET", f"/judge-jobs/{uuid(job_id)}")

    def cancel_judge_job(self, job_id: str, *, reason: str) -> dict[str, Any]:
        return self._request("POST", f"/judge-jobs/{uuid(job_id)}/cancel", {"reason": reason})

    def get_judge_budget(self) -> dict[str, Any]:
        return self._request("GET", "/judge-budget")

    def get_artifact(self, artifact_id: str) -> dict[str, Any]:
        """One artifact reservation and its verification state."""
        return self._request("GET", f"/artifacts/{uuid(artifact_id)}")

    def reserve_artifact(
        self,
        *,
        idempotency_key: str,
        filename: str,
        content_type: str,
        byte_size: int,
        sha256: str,
    ) -> dict[str, Any]:
        """Reserve an artifact by declared identity; replaying the key returns the same one."""
        return self._request(
            "POST",
            "/artifacts",
            {
                "idempotencyKey": idempotency_key,
                "filename": filename,
                "contentType": content_type,
                "byteSize": byte_size,
                "sha256": sha256,
            },
        )

    def request_artifact_upload(self, artifact_id: str) -> dict[str, Any]:
        """A short-lived storage capability for staging the reserved artifact's bytes."""
        return self._request("POST", f"/artifacts/{uuid(artifact_id)}/upload", {})

    def complete_artifact(self, artifact_id: str) -> dict[str, Any]:
        """Ask Hue to verify the staged bytes against the declared identity."""
        return self._request("POST", f"/artifacts/{uuid(artifact_id)}/complete", {})

    @suppress_instrumentation()
    def upload_artifact_bytes(self, upload: dict[str, Any], data: bytes, content_type: str) -> None:
        """Stage bytes at the storage capability Hue issued; the Hue key is never sent there."""
        from ..managed import _upload_headers, _upload_url

        try:
            if not isinstance(upload, dict) or upload.get("method") != "PUT":
                raise ValueError
            url = _upload_url(upload.get("uploadUrl"))
            headers = _upload_headers(upload.get("headers"), content_type)
        except ValueError:
            raise HueApiError(reason="malformed_response") from None
        try:
            with requests.put(
                url,
                data=data,
                headers=headers,
                auth=_no_auth,
                timeout=max(self._timeout, 120),
                allow_redirects=False,
                stream=True,
            ) as response:
                if not 200 <= response.status_code < 300:
                    raise HueApiError(response.status_code, _retry_after_seconds(response))
        except requests.RequestException:
            raise HueApiError() from None

    @suppress_instrumentation()
    def download_artifact(self, artifact_id: str, *, max_bytes: int | None = None) -> bytes:
        """Verified bytes of one ready artifact of this project, bounded to 100 MiB.

        With ``max_bytes`` the download stops one byte past it and raises ``ArtifactSizeError``.
        """
        if max_bytes is not None and (
            isinstance(max_bytes, bool) or type(max_bytes) is not int or max_bytes < 0
        ):
            raise ValueError("max_bytes must be a non-negative integer.")
        limit = 100 * 1024 * 1024
        try:
            attempt = 0
            while True:
                with requests.get(
                    f"{self.base_url}/api/v1/artifacts/{uuid(artifact_id)}/download",
                    headers=self._headers,
                    timeout=max(self._timeout, 120),
                    allow_redirects=False,
                    stream=True,
                ) as response:
                    delay = _refusal_retry_after(response) if attempt < _REFUSAL_RETRIES else None
                    if delay is None:
                        if not 200 <= response.status_code < 300:
                            raise HueApiError(response.status_code, _retry_after_seconds(response))
                        data = bytearray()
                        for chunk in response.iter_content(chunk_size=65536):
                            data += chunk
                            if max_bytes is not None and len(data) > max_bytes:
                                raise ArtifactSizeError(max_bytes)
                            if len(data) > limit:
                                raise HueApiError(reason="malformed_response")
                        return bytes(data)
                time.sleep(delay * (1 + random.random() / 2))
                attempt += 1
        except requests.RequestException:
            raise HueApiError() from None


def _invalid_constant(_value: str) -> None:
    raise ValueError("Non-finite JSON is unsupported.")
