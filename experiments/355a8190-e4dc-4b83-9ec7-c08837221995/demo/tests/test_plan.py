from copy import deepcopy
import json
from pathlib import Path

import pytest
from fastapi import HTTPException
from jsonschema import validate as validate_json

from generator import parse_json
from plan import InvalidPlan, validate_plan, convert, Plan
from shop import Shop, specification

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"


def fixture(variant):
    return json.loads((FIXTURES / f"{variant}.json").read_text())


@pytest.mark.parametrize("variant", ["A", "B"])
def test_inline_contracts_and_composite_references(variant):
    spec, raw = specification(variant), fixture(variant)
    plan = validate_plan(spec, raw, variant)
    validate_json(raw, Plan.model_json_schema())
    steps = plan.capabilities["prepare_order"].steps
    assert len(steps) == (1 if variant == "A" else 2)
    if variant == "B":
        assert steps[1].args["estimate_key"].step == steps[0].id
        assert steps[1].args["estimate_key"].path == ["estimate_key"]
    assert convert("450.01", "decimal_to_minor") == 45001
    for invalid in ("1.005", "NaN", "Infinity", "-1.00"):
        with pytest.raises(InvalidPlan):
            convert(invalid, "decimal_to_minor")


@pytest.mark.parametrize("fault", ["route", "lost_input", "lost_output", "wrong_type", "cycle", "forward",
                                  "too_many", "extra_code", "extra_url", "extra_expression", "ambiguous",
                                  "missing_inventory", "missing_condition", "write_as_read", "extra_capability"])
def test_invalid_declarative_plans_are_expected_successful_rejections(fault):
    spec, raw = specification("B"), fixture("B")
    prep = raw["capabilities"]["prepare_order"]
    if fault == "route": prep["steps"][0]["operation"] = "invented_route"
    if fault == "lost_input": prep["steps"][0]["args"]["positions"]["path"] = ["missing"]
    if fault == "lost_output": prep["output"]["fields"]["total_minor"]["path"] = ["missing"]
    if fault == "wrong_type": prep["steps"][1]["args"]["estimate_key"] = {"source":"input", "path":["items"]}
    if fault == "cycle": prep["steps"][0]["args"]["positions"] = {"source":"step", "step":"estimate", "path":["estimate_key"]}
    if fault == "forward": prep["steps"] = list(reversed(prep["steps"]))
    if fault == "too_many": prep["steps"] *= 5
    if fault in ("extra_code","extra_url","extra_expression"):
        prep["steps"][0][fault] = "untrusted content must not execute"
    if fault == "ambiguous": raw["unsupported"].append("prepare_order")
    if fault == "missing_inventory": prep["mutates"] = []
    if fault == "missing_condition": prep["conditions"] = []
    if fault == "write_as_read":
        raw["capabilities"]["get_order"] = deepcopy(prep)
    if fault == "extra_capability": raw["capabilities"]["pay"] = deepcopy(prep)
    with pytest.raises(InvalidPlan):
        validate_plan(spec, raw, "B")


@pytest.mark.parametrize("fault", ["absolute", "scheme_relative", "traversal", "encoded", "backslash", "server", "external_ref", "duplicate_operation", "lost_response_field"])
def test_untrusted_specification_boundaries(fault):
    spec, raw = specification("A"), fixture("A")
    op = spec["paths"]["/shop/A/wares"]
    if fault in ("absolute","scheme_relative","traversal","encoded","backslash"):
        target = {"absolute":"https://evil.invalid/x", "scheme_relative":"//evil.invalid/x",
                  "traversal":"/shop/A/../private", "encoded":"/shop/A/%2e%2e/private", "backslash":"/shop/A/\\evil"}[fault]
        spec["paths"][target] = spec["paths"].pop("/shop/A/wares")
    if fault == "server": spec["servers"] = [{"url":"http://169.254.169.254"}]
    if fault == "external_ref": op["get"]["responses"]["200"]["content"]["application/json"]["schema"] = {"$ref":"http://evil.invalid/schema"}
    if fault == "duplicate_operation": spec["paths"]["/shop/A/ambiguous"] = deepcopy(op)
    if fault == "lost_response_field":
        spec["paths"]["/shop/A/ware/{code}"]["get"]["responses"]["200"]["content"]["application/json"]["schema"]["properties"].pop("rubles")
    with pytest.raises(InvalidPlan):
        validate_plan(spec, raw, "A")


def test_absent_capability_is_unsupported_never_invented():
    spec, raw = specification("A"), fixture("A")
    spec["paths"].pop("/shop/A/tickets")
    with pytest.raises(InvalidPlan):
        validate_plan(spec, raw, "A")
    raw["capabilities"].pop("prepare_order")
    raw["unsupported"] = ["prepare_order"]
    assert "prepare_order" not in validate_plan(spec, raw, "A").capabilities
    raw["unsupported"] = []
    with pytest.raises(InvalidPlan):
        validate_plan(spec, raw, "A")


def test_ambiguous_json_and_malformed_model_output():
    for value in ('{"capabilities":{},"capabilities":{}}', 'not json', '{}', '[]'):
        with pytest.raises(InvalidPlan):
            validate_plan(specification("A"), parse_json(value), "A")
    with pytest.raises(InvalidPlan):
        parse_json(" " * 64001)


def test_store_stale_estimate_session_and_duplicate_lines():
    shop = Shop()
    items = [{"product_id":"p01","variant":"regular","quantity":1}]
    quote_args = {"positions": items, "request_key": "quote-1"}
    estimate = shop.execute("B", "calculate_estimate", quote_args, "session-1")
    assert shop.execute("B", "calculate_estimate", quote_args, "session-1") == estimate
    assert len(shop.estimates) == 1 and shop.products["p01"]["available"] == 20
    with pytest.raises(HTTPException) as error:
        shop.execute("B", "calculate_estimate", quote_args | {"positions": [items[0] | {"quantity": 2}]}, "session-1")
    assert error.value.status_code == 409 and len(shop.estimates) == 1
    shop.products["p01"]["price_minor"] = 61000
    with pytest.raises(HTTPException) as error:
        shop.execute("B", "allocate_estimate", {"estimate_key":estimate["estimate_key"], "request_key":"stale"}, "session-1")
    assert error.value.status_code == 409 and shop.products["p01"]["available"] == 20
    with pytest.raises(HTTPException) as error:
        shop.execute("B", "allocate_estimate", {"estimate_key":estimate["estimate_key"], "request_key":"steal"}, "session-2")
    assert error.value.status_code == 404
    with pytest.raises(HTTPException) as error:
        shop.execute("A", "hold_ticket", {"basket":[items[0]|{"quantity":11}]*2, "nonce":"overbook"}, "session-1")
    assert error.value.status_code == 409 and shop.products["p01"]["available"] == 20


@pytest.mark.parametrize("variant", ["A", "B"])
@pytest.mark.parametrize("tool", ["prepare_order", "cancel_order"])
@pytest.mark.parametrize("fault", ["literal", "key_on_get", "later_mutation"])
def test_each_mutation_requires_original_key_in_its_actual_replay_parameter(variant, tool, fault):
    raw = fixture(variant)
    capability = raw["capabilities"][tool]
    write = capability["steps"][-1]
    replay_parameter = "nonce" if variant == "A" else "request_key"
    if fault == "later_mutation":
        # A valid earlier write must not authorize a later write with a different key.
        write = deepcopy(write)
        write["id"] = "extra_write"
        capability["steps"].append(write)
        capability["mutates"].append(write["operation"])
    write["args"][replay_parameter] = {"source": "literal", "value": "fixed-or-random-nonce"}
    if fault == "key_on_get":
        # Reviewer's bypass: carry the key on an unrelated GET, use a literal on POST.
        capability["steps"].insert(0, {"id": "decoy", "operation": "browse_wares" if variant == "A" else "lookup_inventory",
            "args": {"term" if variant == "A" else "phrase": {"source": "input", "path": ["idempotency_key"]}}})
    with pytest.raises(InvalidPlan, match="mutation replay parameter"):
        validate_plan(specification(variant), raw, variant)


def test_composite_first_post_also_requires_original_replay_key():
    raw = fixture("B")
    raw["capabilities"]["prepare_order"]["steps"][0]["args"]["request_key"] = {"source": "literal", "value": "quote-nonce"}
    with pytest.raises(InvalidPlan, match="mutation replay parameter"):
        validate_plan(specification("B"), raw, "B")
