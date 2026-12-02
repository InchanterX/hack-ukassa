"""Controlled model failures, never evidence of actual B + Live inference."""
from contextlib import closing
from copy import deepcopy
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import create_app
from generator import Generator, parse_json
from plan import InvalidPlan, validate_plan
from shop import specification

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "B.json"


def candidate():
    return json.loads(FIXTURE.read_text())


def test_coverage_reports_all_fault_categories_and_names():
    plan = candidate()
    del plan["capabilities"]["get_order"]
    plan["capabilities"]["allocate_order"] = deepcopy(plan["capabilities"]["prepare_order"])
    plan["unsupported"] = ["cancel_order", "cancel_order", "allocate_order", "allocate_order"]
    with pytest.raises(InvalidPlan) as error:
        validate_plan(specification("B"), plan, "B")
    assert str(error.value) == (
        "coverage: missing=['get_order']; duplicates=['allocate_order', 'cancel_order']; "
        "overlap=['allocate_order', 'cancel_order']; unknown=['allocate_order']"
    )


@pytest.mark.parametrize("secret_location", ["unknown", "warning", "header", "literal"])
async def test_controlled_model_rejection_sanitized(monkeypatch, secret_location):
    secret = "runtime-private-sentinel"
    monkeypatch.setenv("LLM_API_KEY", secret)
    plan = candidate()
    del plan["capabilities"]["get_order"]
    if secret_location == "unknown":
        plan["unsupported"].append(secret)
    if secret_location == "warning":
        plan["warnings"].append("Authorization: Bearer " + secret)
    if secret_location == "header":
        plan["headers"] = {"Authorization": "Bearer " + secret, "Cookie": "buyer=private-cookie"}
    if secret_location == "literal":
        plan["capabilities"]["prepare_order"]["steps"][0]["args"]["request_key"] = {"source": "literal", "value": secret}
    gen = Generator()

    async def reply(spec, docs):
        return json.dumps(plan), None

    gen.live.complete = reply
    record = await gen.generate(specification("B"), "test", "B", "live")
    assert record["plan"] is None and record["errors"]
    assert record["rejected_candidate"]["capabilities"]["prepare_order"]["steps"][0]["operation"] == "calculate_estimate"
    assert secret not in json.dumps(record) and "private-cookie" not in json.dumps(record)
    assert "Authorization" not in json.dumps(record) and "Cookie" not in json.dumps(record)
    assert gen.count == 1


@pytest.mark.parametrize("raw,expected", [
    ('{"capabilities":{"get_order":{},"get_order":{}}}', "duplicate JSON key: get_order"),
    ('{"capabilities":{"allocate_order":{},"allocate_order":{}}}', "duplicate JSON key: allocate_order"),
    ('{"Authorization":1,"Authorization":2}', "duplicate JSON key: [redacted-name]"),
])
def test_duplicate_json_key_diagnosed(raw, expected):
    with pytest.raises(InvalidPlan) as error:
        parse_json(raw)
    assert str(error.value) == expected


@pytest.mark.parametrize("raw", ['{"get_order":1,"get_order":2}', "invalid Authorization: private-value"])
async def test_parse_rejection_retains_safe_evidence(raw):
    gen = Generator()

    async def reply(spec, docs):
        return raw, None

    gen.live.complete = reply
    record = await gen.generate(specification("B"), "test", "B", "live")
    assert record["plan"] is None and record["errors"] and record["rejected_candidate"]
    assert "private-value" not in json.dumps(record)


def test_http_controlled_provider_failure_report_quota_and_activation(monkeypatch):
    """ASGI HTTP with a controlled provider; executor.spec seam returns the frozen API."""
    monkeypatch.delenv("PUBLIC_ORIGIN", raising=False)
    monkeypatch.setenv("INTEGRATOR_API_KEY", "runtime-operator-sentinel")
    monkeypatch.setenv("LLM_API_KEY", "runtime-model-sentinel")

    async def spec(executor, variant):
        return specification(variant)

    monkeypatch.setattr("app.Executor.spec", spec)
    app = create_app()
    broken = candidate()
    del broken["capabilities"]["get_order"]
    broken["unsupported"].extend(["allocate_order", "allocate_order"])
    broken["headers"] = {"Authorization": "Bearer runtime-model-sentinel", "Set-Cookie": "private-cookie"}
    broken["warnings"].append("runtime-operator-sentinel")

    async def response(spec, docs):
        # Do not echo a known credential in the first response: exercise coverage diagnostics.
        plan = broken if docs == "echo" else {k: v for k, v in broken.items() if k != "headers"}
        if docs != "echo":
            plan = deepcopy(plan)
            plan["warnings"] = []
        return json.dumps(plan), None

    app.state.generator.live.complete = response
    with TestClient(app) as operator, closing(TestClient(app)) as buyer:
        headers = {"X-Demo-Action": "1"}
        for client in (operator, buyer):
            assert client.post("/sessions/buyer").status_code == 200
        assert operator.post("/sessions/integrator", headers=headers | {"Authorization": "Bearer runtime-operator-sentinel"}).status_code == 200
        first = operator.post("/integrations/generate", json={"variant": "A"}, headers=headers).json()
        confirmation = {"plan_digest": first["plan_digest"], "openapi_hash": first["openapi_hash"]}
        assert operator.post(f"/integrations/{first['id']}/confirm", json=confirmation, headers=headers).status_code == 200
        rejected = operator.post("/integrations/generate", json={"variant": "B", "mode": "live", "documentation": "missing"}, headers=headers)
        assert rejected.status_code == 422
        assert rejected.json()["generation"]["errors"] == [
            "coverage: missing=['get_order']; duplicates=['allocate_order']; overlap=[]; unknown=['allocate_order']"
        ]
        assert operator.get("/status").json()["active_version"] == first["id"]
        assert operator.get("/status").json()["generation_count"] == 2
        assert operator.get("/exports/configuration").json()["configuration"] == first["configuration"]
        assert operator.post("/integrations/generate", json={"variant": "B", "mode": "live", "documentation": "echo"}, headers=headers).status_code == 422
        status = operator.get("/status").json()
        assert status["generation_count"] == status["generation_limit"] == 3
        assert status["active_version"] == first["id"]
        assert operator.post("/integrations/generate", json={"variant": "B"}, headers=headers).status_code == 409
        report = operator.get("/exports/report")
        assert report.status_code == 200
        generations = report.json()["generations"]
        assert len(generations) == 3 and generations[1]["rejected_candidate"]["unsupported"] == ["allocate_order", "allocate_order"]
        assert report.json()["versions"] == [operator.get(f"/integrations/{first['id']}").json()]
        for private in ("runtime-model-sentinel", "runtime-operator-sentinel", "private-cookie", "Authorization", "Set-Cookie"):
            assert private not in report.text
        for path in ("/exports/report", f"/integrations/{first['id']}", "/exports/configuration"):
            assert buyer.get(path).status_code == 403
        # Identical failed input remains cached, including at the quota limit.
        assert operator.post("/integrations/generate", json={"variant": "B", "mode": "live", "documentation": "missing"}, headers=headers).json() == rejected.json()
        assert operator.get("/status").json()["generation_count"] == 3
