"""The experiment runner must refuse a repetition count outside the create bound.

``create_experiment`` only sends 1 to 10. A run reads the count back from the Hue
origin and must reject any other positive integer before it builds one work unit
per case per repetition, including when the origin returns no cases.
"""

from __future__ import annotations

import json
import multiprocessing
import os
import resource
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit
from uuid import uuid4

import pytest

from hue_sdk import Hue
from hue_sdk.evals import EvaluationClient, HueApiError, TraceEvidence, run_experiment

# Far past the documented 1 to 10 create bound, and far past the runner's 5000-item cap.
_UNBOUNDED = 10**12
_PROBE_SECONDS = 8


def _ids() -> dict[str, str]:
    return {
        "project_id": str(uuid4()),
        "experiment_id": str(uuid4()),
        "version_id": str(uuid4()),
        "dataset_id": str(uuid4()),
        "case_id": str(uuid4()),
        "run_id": str(uuid4()),
        "scorer_id": str(uuid4()),
    }


def _serve(state: dict[str, object]):
    """Loopback origin. Responses are the experiment document a run fetches."""

    def payload(method: str, path: str) -> tuple[int, dict[str, object]]:
        repetitions = state["repetitions"]
        case_count = state["case_count"]
        if path.endswith("/projects/current"):
            return 200, {
                "id": state["project_id"],
                "organizationId": str(uuid4()),
                "name": "Synthetic",
                "slug": "synthetic",
            }
        if path.endswith(f"/experiments/{state['experiment_id']}"):
            body: dict[str, object] = {
                "id": state["experiment_id"],
                "datasetVersionId": state["version_id"],
                "caseCount": case_count,
                "config": {},
                "configDigest": "c" * 64,
                "evaluation": {
                    "id": state["run_id"],
                    "scorerVersions": [
                        {
                            "id": state["scorer_id"],
                            "contentDigest": "b" * 64,
                            "definition": {"kind": "builtin", "name": "exact"},
                        }
                    ],
                },
            }
            if repetitions != 1:
                body["repetitions"] = repetitions
            return 200, body
        if path.endswith(f"/dataset-versions/{state['version_id']}"):
            return 200, {
                "id": state["version_id"],
                "datasetId": state["dataset_id"],
                "frozenAt": "2026-09-15T00:00:00Z",
                "contentDigest": "a" * 64,
            }
        if path.endswith(f"/experiments/{state['experiment_id']}/items") and method == "GET":
            items = [{"id": state["case_id"], "executions": []}] if case_count else []
            return 200, {"items": items, "nextCursor": None}
        if path.endswith("/experiments") and method == "POST":
            return 200, {"id": state["experiment_id"]}
        return 404, {}

    seen: list[tuple[str, str, bytes]] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self._reply("GET")

        def do_POST(self):
            self._reply("POST")

        def _reply(self, method: str) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length)
            path = urlsplit(self.path).path
            seen.append((method, path, raw))
            status, body = payload(method, path)
            raw = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *_args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    return server, thread, f"http://127.0.0.1:{server.server_port}", seen


def _stop(server: ThreadingHTTPServer, thread: Thread) -> None:
    server.shutdown()
    server.server_close()
    thread.join(5)


def _probe(spec: dict[str, object]) -> None:
    """Run one experiment in a child so an unbounded count cannot exhaust this process."""
    if spec["limit_memory"]:
        # VmSize is the address space already mapped. A refusal fits in a small margin.
        # Building one unit per repetition does not.
        with open(f"/proc/{os.getpid()}/status", encoding="ascii") as status:
            vm_size = next(
                int(line.split()[1]) * 1024 for line in status if line.startswith("VmSize:")
            )
        margin = 64 * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (vm_size + margin, vm_size + margin))
    calls: list[int] = []

    def target(_inputs: object, _context: object) -> None:
        calls.append(1)

    checkpoint = Path(str(spec["checkpoint"]))
    hue = Hue(str(spec["url"]), "synthetic-key", capture_content=False)
    outcome = "accepted"
    try:
        run_experiment(
            client=EvaluationClient(str(spec["url"]), "synthetic-key"),
            hue=hue,
            experiment_id=str(spec["experiment_id"]),
            target=target,
            checkpoint_directory=checkpoint,
            persist_result_content=False,
            trace_evidence=TraceEvidence("omit", "Repetition bound probe"),
            concurrency=1,
        )
    except MemoryError:
        outcome = "allocated"
    except Exception:
        outcome = "rejected"
    finally:
        hue.shutdown()
    Path(str(spec["result"])).write_text(
        json.dumps(
            {
                "outcome": outcome,
                "calls": len(calls),
                "checkpoint": checkpoint.exists(),
            }
        ),
        encoding="utf-8",
    )


def _run_probe(spec: dict[str, object]) -> dict[str, object]:
    ctx = multiprocessing.get_context("spawn")
    process = ctx.Process(target=_probe, args=(spec,))
    process.start()
    process.join(_PROBE_SECONDS)
    if process.is_alive():
        process.kill()
        process.join(5)
        return {"outcome": "hung", "calls": None, "checkpoint": None}
    result = Path(str(spec["result"]))
    if not result.exists():
        return {"outcome": "crashed", "calls": None, "checkpoint": None}
    return json.loads(result.read_text(encoding="utf-8"))


def _assert_refused(result: dict[str, object]) -> None:
    assert result == {"outcome": "rejected", "calls": 0, "checkpoint": False}


def test_create_experiment_refuses_an_unbounded_repetition_count_before_sending():
    state: dict[str, object] = {**_ids(), "repetitions": 1, "case_count": 0}
    server, thread, url, seen = _serve(state)
    try:
        client = EvaluationClient(url, "synthetic-key")
        before = len(seen)
        with pytest.raises(ValueError):
            client.create_experiment(
                idempotency_key="unbounded",
                name="Unbounded",
                dataset_version_id=str(state["version_id"]),
                scorer_version_ids=[str(state["scorer_id"])],
                config={},
                repetitions=_UNBOUNDED,
            )
        assert len(seen) == before
        client.create_experiment(
            idempotency_key="ten",
            name="Ten",
            dataset_version_id=str(state["version_id"]),
            scorer_version_ids=[str(state["scorer_id"])],
            config={},
            repetitions=10,
        )
        assert json.loads(seen[-1][2])["repetitions"] == 10
    finally:
        _stop(server, thread)


def test_runner_refuses_unbounded_repetitions_with_no_cases_before_walking_them(tmp_path: Path):
    state: dict[str, object] = {**_ids(), "repetitions": _UNBOUNDED, "case_count": 0}
    server, thread, url, _seen = _serve(state)
    try:
        result = _run_probe(
            {
                "url": url,
                "experiment_id": state["experiment_id"],
                "checkpoint": str(tmp_path / "checkpoints"),
                "result": str(tmp_path / "result.json"),
                "limit_memory": False,
            }
        )
    finally:
        _stop(server, thread)
    _assert_refused(result)


def test_runner_refuses_unbounded_repetitions_before_allocating_a_work_unit_per_case(
    tmp_path: Path,
):
    state: dict[str, object] = {**_ids(), "repetitions": _UNBOUNDED, "case_count": 1}
    server, thread, url, _seen = _serve(state)
    try:
        result = _run_probe(
            {
                "url": url,
                "experiment_id": state["experiment_id"],
                "checkpoint": str(tmp_path / "checkpoints"),
                "result": str(tmp_path / "result.json"),
                "limit_memory": True,
            }
        )
    finally:
        _stop(server, thread)
    _assert_refused(result)


def test_runner_still_starts_a_case_when_the_origin_reports_the_maximum_repetitions(
    tmp_path: Path,
):
    state: dict[str, object] = {**_ids(), "repetitions": 10, "case_count": 1}
    server, thread, url, seen = _serve(state)
    calls: list[int] = []
    hue = Hue(url, "synthetic-key", capture_content=False)
    try:
        with pytest.raises(HueApiError) as raised:
            run_experiment(
                client=EvaluationClient(url, "synthetic-key"),
                hue=hue,
                experiment_id=state["experiment_id"],
                target=lambda _inputs, _context: calls.append(1),
                checkpoint_directory=tmp_path / "checkpoints",
                persist_result_content=False,
                trace_evidence=TraceEvidence("omit", "Repetition bound probe"),
                concurrency=1,
            )
    finally:
        hue.shutdown()
        _stop(server, thread)
    assert raised.value.status == 404
    assert calls == []
    assert any(path.endswith(f"/items/{state['case_id']}") for _method, path, _body in seen)
