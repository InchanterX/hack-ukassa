import asyncio
from copy import deepcopy
import json
from uuid import uuid4

import httpx
import pytest
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport
from conftest import OPERATOR_KEY

NAMES = {"search_products", "get_product", "prepare_order", "get_order", "cancel_order"}
ITEMS = [{"product_id": "p01", "variant": "regular", "quantity": 1},
         {"product_id": "p04", "variant": "regular", "quantity": 1}]


def http(origin):
    return httpx.AsyncClient(base_url=origin, timeout=15, trust_env=False, headers={"X-Demo-Action": "1"})


async def session(client, integrator=False):
    if integrator:
        assert (await client.post("/sessions/integrator", headers={"Authorization": f"Bearer {OPERATOR_KEY}"})).status_code == 200
    response = await client.post("/sessions/buyer")
    assert response.status_code == 200
    return response.json()["mcp_bearer"]


def mcp(origin, token):
    return Client(StreamableHttpTransport(origin + "/mcp/", headers={"Authorization": f"Bearer {token}"}), timeout=15)


async def generate(client, variant):
    response = await client.post("/integrations/generate", json={"variant": variant, "mode": "fake"})
    assert response.status_code == 200, response.text
    plan = response.json()
    assert plan["generation"]["mode"] == "fake" and plan["generation"]["model"] == "fixture-v1"
    assert not plan["confirmed"]
    return plan


async def confirm(client, plan):
    response = await client.post(f"/integrations/{plan['id']}/confirm", json={"plan_digest": plan["plan_digest"], "openapi_hash": plan["openapi_hash"]})
    assert response.status_code == 200, response.text


async def call(client, name, args):
    result = await client.call_tool(name, args, raise_on_error=False)
    assert not result.is_error, result.content
    assert isinstance(result.data, dict)
    return result.data


async def fails(client, name, args):
    result = await client.call_tool(name, args, raise_on_error=False)
    assert result.is_error, "a forbidden operation unexpectedly succeeded"


@pytest.mark.parametrize("variant", ["A", "B"])
async def test_real_mcp_lifecycle_and_business_invariants(server, variant):
    async with http(server) as admin, http(server) as other:
        token, token2 = await session(admin, True), await session(other)
        async with mcp(server, token) as agent, mcp(server, token2) as stranger:
            assert await agent.list_tools() == []
            plan = await generate(admin, variant)
            assert (await admin.get("/status")).json()["active_version"] is None
            assert await agent.list_tools() == []
            await fails(agent, "prepare_order", {"items": ITEMS, "idempotency_key": "unconfirmed"})
            await confirm(admin, plan)
            assert {t.name for t in await agent.list_tools()} == NAMES
            assert all("session" not in t.inputSchema.get("properties", {}) for t in await agent.list_tools())
            async with mcp(server, "forged-token") as intruder:
                await fails(intruder, "get_product", {"product_id":"p01"})
            found = await call(agent, "search_products", {"query": "пицца"})
            assert len(found["products"]) == 3
            assert {p["title"] for p in found["products"]} == {"Пицца Маргарита", "Пицца Пепперони", "Пицца Грибная"}
            assert len((await call(agent, "search_products", {"query": "квас"}))["products"]) == 2
            p = await call(agent, "get_product", {"product_id": "p01"})
            assert p["price_minor"] == 45000 and p["available"] == 20 and p["currency"] == "RUB"
            args = {"items": ITEMS, "idempotency_key": "pizza-kvass"}
            order = await call(agent, "prepare_order", args)
            assert order["total_minor"] == 57000 and order["reserved"] == ITEMS and order["status"] == "reserved"
            assert await call(agent, "prepare_order", args) == order
            assert (await call(agent, "get_product", {"product_id": "p01"}))["available"] == 19
            # Distinct operation identifiers must produce distinct reservations for the same basket.
            distinct_args = args | {"idempotency_key": "pizza-kvass-distinct"}
            distinct = await call(agent, "prepare_order", distinct_args)
            assert distinct["id"] != order["id"] and distinct["total_minor"] == 57000
            assert await call(agent, "prepare_order", distinct_args) == distinct
            await fails(agent, "prepare_order", distinct_args | {"items": ITEMS[:1]})
            assert (await call(agent, "get_product", {"product_id": "p01"}))["available"] == 18
            await call(agent, "cancel_order", {"order_id": distinct["id"], "idempotency_key": "cancel-distinct"})
            assert (await call(agent, "get_product", {"product_id": "p01"}))["available"] == 19
            assert await call(agent, "get_order", {"order_id": order["id"]}) == order
            await fails(stranger, "get_order", {"order_id": order["id"]})
            await fails(stranger, "cancel_order", {"order_id": order["id"], "idempotency_key": "steal"})
            await fails(agent, "prepare_order", {"items": ITEMS[:1], "idempotency_key": "pizza-kvass"})
            cancel = {"order_id": order["id"], "idempotency_key": "cancel-1"}
            cancelled = await call(agent, "cancel_order", cancel)
            assert cancelled["status"] == "cancelled" and cancelled["total_minor"] == 57000
            assert await call(agent, "cancel_order", cancel) == cancelled
            # A different cancellation id also cannot release the same reservation twice.
            assert (await call(agent, "cancel_order", cancel | {"idempotency_key": "cancel-2"}))["status"] == "cancelled"
            assert (await call(agent, "get_product", {"product_id": "p01"}))["available"] == 20
            # A second buyer gets an independent order, even with the same replay identifier.
            second = await call(stranger, "prepare_order", args)
            assert second["id"] != order["id"]
            await fails(agent, "get_order", {"order_id": second["id"]})
            await call(stranger, "cancel_order", {"order_id": second["id"], "idempotency_key": "finish"})
            conflict = await call(agent, "prepare_order", {"items":ITEMS[:1], "idempotency_key":"cancel-conflict-order"})
            await fails(agent, "cancel_order", {"order_id":conflict["id"], "idempotency_key":"cancel-1"})
            assert (await call(agent, "get_order", {"order_id":conflict["id"]}))["status"] == "reserved"
            await call(agent, "cancel_order", {"order_id":conflict["id"], "idempotency_key":"cancel-conflict-cleanup"})
            # Synthetic events are an integrator-only action, not an MCP tool.
            paid = await call(agent, "prepare_order", args | {"idempotency_key": "paid"})
            event = {"order_id": paid["id"], "event_id": "synthetic-event"}
            response = await admin.post("/integrator/test-payment", json=event)
            assert response.json() == {"test_only": True, "status": "paid", "id": paid["id"]}
            assert (await admin.post("/integrator/test-payment", json=event)).json() == response.json()
            assert (await admin.post("/integrator/test-payment", json=event | {"order_id": order["id"]})).status_code == 409
            assert (await other.post("/integrator/test-payment", json=event)).status_code == 403
            await fails(agent, "cancel_order", {"order_id": paid["id"], "idempotency_key": "no-refund"})
            assert (await call(agent, "get_product", {"product_id": "p01"}))["available"] == 19
            report = (await admin.get("/exports/report")).json()
            assert report["generations"][0]["mode"] == "fake" and not report["generations"][0]["live_executed"]
            prepare = next(c for c in report["tool_calls"] if c["tool"] == "prepare_order" and c["result"])
            expected = ["hold_ticket"] if variant == "A" else ["calculate_estimate", "allocate_estimate"]
            assert [s["operation"] for s in prepare["steps"]] == expected
            assert all(any(c["operation"] == op for c in report["store_http_calls"]) for op in expected)
            assert prepare["version_id"] == plan["id"] and prepare["plan_digest"] == plan["plan_digest"]
            assert prepare["transport"] == "mcp_http"
            assert any(event["method"] == "tools/list" and set(event["tools"]) == NAMES for event in report["mcp_protocol"])
            assert any(event["method"] == "tools/call" and event["tool"] == "prepare_order" and event["ok"] for event in report["mcp_protocol"])
            assert report["runtime_versions"]["fastmcp"] == "2.13.3"
            assert "publication" in report["evidence"]["not_executed_by_this_report"]
            exported = (await admin.get("/exports/configuration")).json()
            assert exported["configuration"] == plan["configuration"] and exported["confirmed"]
            assert "mcp_bearer" not in json.dumps(report) and token not in json.dumps(report)
            # Operator access still does not expose a different buyer's tool results.
            await session(other, True)
            stranger_report = (await other.get("/exports/report")).json()
            assert all(not c["result"] or c["result"].get("id") != paid["id"] for c in stranger_report["tool_calls"])
            assert "_buyer_session" not in json.dumps(report)


async def test_immutable_confirmation_and_partial_capability(server):
    async with http(server) as admin, http(server) as buyer:
        token = await session(admin, True)
        await session(buyer)
        first = await generate(admin, "A")
        assert (await buyer.post(f"/integrations/{first['id']}/confirm", json={"plan_digest":first["plan_digest"], "openapi_hash":first["openapi_hash"]})).status_code == 403
        assert (await admin.post(f"/integrations/{first['id']}/confirm", json={"plan_digest":"wrong", "openapi_hash":first["openapi_hash"]})).status_code == 409
        await confirm(admin, first)
        assert (await admin.post("/integrations/generate", json={"variant":"A"})).json()["id"] == first["id"]
        second = await generate(admin, "B")
        assert (await admin.get("/status")).json()["active_version"] == first["id"]
        modified = deepcopy(second["configuration"])
        modified["warnings"].append("Human-edited candidate, requires separate approval")
        modified["capabilities"].pop("prepare_order")
        modified["unsupported"].append("prepare_order")
        revision = (await admin.post(f"/integrations/{second['id']}/revise", json={"plan":modified})).json()
        assert revision["id"] != second["id"] and revision["plan_digest"] != second["plan_digest"] and not revision["confirmed"]
        assert (await admin.get("/status")).json()["active_version"] == first["id"]
        await confirm(admin, revision)
        async with mcp(server, token) as agent:
            assert {t.name for t in await agent.list_tools()} == NAMES - {"prepare_order"}
            await fails(agent, "prepare_order", {"items":ITEMS,"idempotency_key":"absent"})
            assert (await call(agent, "search_products", {"query":"квас"}))["products"][0]["price_minor"] == 12000
        unchanged = (await admin.get(f"/integrations/{second['id']}")).json()
        assert unchanged["configuration"] == second["configuration"] and not unchanged["confirmed"]


@pytest.mark.parametrize("variant", ["A", "B"])
async def test_prices_concurrency_and_api_drift(server, variant):
    async with http(server) as admin:
        token = await session(admin, True)
        plan = await generate(admin, variant)
        await confirm(admin, plan)
        async with mcp(server, token) as agent:
            assert (await admin.post("/__test/fault",json={"price_minor":61000,"available":1})).status_code == 200
            assert (await call(agent,"get_product",{"product_id":"p01"}))["price_minor"] == 61000
            # Two real MCP HTTP requests compete for one unit. Exactly one reserves it.
            async def reserve(key):
                async with mcp(server, token) as competitor:
                    return await competitor.call_tool("prepare_order",{"items":ITEMS[:1],"idempotency_key":key},raise_on_error=False)
            results = await asyncio.gather(reserve("race-a"),reserve("race-b"))
            assert sorted(r.is_error for r in results) == [False, True]
            winner = next(r.data for r in results if not r.is_error)
            key = "race-a" if not results[0].is_error else "race-b"
            assert winner["total_minor"] == 61000
            assert (await call(agent,"get_product",{"product_id":"p01"}))["available"] == 0
            await admin.post("/__test/fault",json={"price_minor":62000})
            assert await call(agent,"prepare_order",{"items":ITEMS[:1],"idempotency_key":key}) == winner
            await call(agent,"cancel_order",{"order_id":winner["id"],"idempotency_key":"release-race"})
            for quantity in (0,-1,21,True):
                await fails(agent,"prepare_order",{"items":[ITEMS[0]|{"quantity":quantity}],"idempotency_key":str(quantity)})
            for product_id in ("..", "../private", "https://evil.invalid", "p01?secret=x"):
                await fails(agent,"get_product",{"product_id":product_id})
            before = (await admin.get("/exports/report")).json()
            count = len(before["store_http_calls"])
            await admin.post("/__test/fault",json={"variant":variant,"remove_prepare_field":True})
            await fails(agent,"prepare_order",{"items":ITEMS,"idempotency_key":"drift"})
            report = (await admin.get("/exports/report")).json()
            assert len(report["store_http_calls"]) == count, "drifted operation must stop before any business HTTP call"
            assert "incompatible API change" in report["tool_calls"][-1]["error"]
            assert len((await call(agent,"search_products",{"query":"пицца"}))["products"]) == 3


async def test_http_boundaries_and_budget(server):
    async with http(server) as admin, http(server) as anonymous:
        assert (await anonymous.get("/exports/report")).status_code == 403
        assert (await anonymous.post("/integrations/generate",json={"variant":"A"})).status_code == 403
        assert (await anonymous.post("/sessions/integrator",headers={"Origin":"https://evil.invalid"})).status_code == 403
        assert (await anonymous.post("/sessions/integrator",headers={"X-Demo-Action":"0"})).status_code == 403
        assert (await anonymous.get("/shop/A/wares",params={"term":"пицца"})).status_code == 403
        token = await session(admin,True)
        for path in ("/", "/static/app.js", "/static/style.css", "/health", "/stores/A", "/stores/B/openapi.json"):
            response = await admin.get(path)
            assert response.status_code == 200 and "nosniff" in response.headers["x-content-type-options"]
        assert (await admin.post("/integrations/generate",content=b"x"*128001)).status_code == 413
        for i in range(3):
            body={"variant":"A","documentation":f"doc {i}"}
            response = await admin.post("/integrations/generate",json=body)
            assert response.status_code == 200
            assert (await admin.post("/integrations/generate",json=body)).json()["id"] == response.json()["id"]
        assert (await admin.get("/status")).json()["generation_count"] == 3
        response=await admin.post("/integrations/generate",json={"variant":"B"})
        assert response.status_code == 409 and "limit" in response.json()["detail"]
        async with mcp(server, "forged-token") as intruder:
            # No active plan; hidden tools cannot affect store state.
            await fails(intruder,"get_order",{"order_id":"someone-else"})
        assert (await admin.get("/exports/report")).json()["tool_calls"] == []


async def test_live_without_key_is_an_asserted_expected_failure(server):
    async with http(server) as admin:
        await session(admin,True)
        response=await admin.post("/integrations/generate",json={"variant":"A","mode":"live"})
        assert response.status_code == 422
        result=response.json()["generation"]
        assert result["mode"] == "live" and not result["live_executed"] and result["plan"] is None
        assert result["errors"] == ["live generation unavailable: backend model key is not configured"]
        again=await admin.post("/integrations/generate",json={"variant":"A","mode":"live"})
        assert again.json() == response.json()
        assert (await admin.get("/status")).json()["generation_count"] == 1


async def test_ui_http_workflow_product_page_and_exports(server):
    async with http(server) as admin:
        await session(admin, True)
        plan = await generate(admin, "B")
        viewed = (await admin.get(f"/integrations/{plan['id']}")).json()
        assert viewed["configuration"] == plan["configuration"]
        assert (await admin.get("/exports/configuration")).status_code == 409
        await confirm(admin, plan)
        async def demo(tool, arguments):
            response=await admin.post("/demo/call",json={"tool":tool,"arguments":arguments})
            assert response.status_code == 200,response.text
            return response.json()
        products=(await demo("search_products",{"query":"пицца"}))["products"]
        page=await admin.get(products[0]["url"])
        assert page.status_code == 200 and "Пицца Маргарита" in page.text and "450.00 RUB" in page.text
        order=await demo("prepare_order",{"items":ITEMS,"idempotency_key":"ui-prepare"})
        assert order["total_minor"] == 57000
        assert (await demo("get_order",{"order_id":order["id"]}))["reserved"] == ITEMS
        assert (await demo("cancel_order",{"order_id":order["id"],"idempotency_key":"ui-cancel"}))["status"] == "cancelled"
        exported=await admin.get("/exports/report")
        assert "attachment" in exported.headers["content-disposition"]
        report=exported.json()
        assert all(c["transport"] == "demo_http" for c in report["tool_calls"])
        assert not report["mcp_protocol"], "HTTP demo calls must not masquerade as MCP protocol calls"


@pytest.mark.parametrize("principal", ["guest", "buyer"])
async def test_only_authenticated_operator_can_generate_revise_and_activate(server, principal):
    async with http(server) as admin, http(server) as visitor:
        if principal == "buyer":
            buyer_bearer = await session(visitor)
        else:
            buyer_bearer = "forged-buyer"
        for credential in (None, "wrong-operator-key", buyer_bearer):
            headers = {} if credential is None else {"Authorization": f"Bearer {credential}"}
            response = await visitor.post("/sessions/integrator", headers=headers)
            assert response.status_code == 403 and "integrator" not in response.cookies
            assert "integrator" not in visitor.cookies
        visitor.cookies.set("integrator", buyer_bearer)
        for mode in ("fake", "live"):
            assert (await visitor.post("/integrations/generate", json={"variant": "B", "mode": mode})).status_code == 403
        assert (await visitor.get("/status")).json()["generation_count"] == 0
        await session(admin, True)
        first = await generate(admin, "A")
        confirmation = {"plan_digest": first["plan_digest"], "openapi_hash": first["openapi_hash"]}
        assert (await visitor.post(f"/integrations/{first['id']}/confirm", json=confirmation)).status_code == 403
        assert (await visitor.get("/status")).json()["active_version"] is None
        await confirm(admin, first)
        second = await generate(admin, "B")
        for candidate in (first, second):
            assert (await visitor.get(f"/integrations/{candidate['id']}")).status_code == 403
            assert (await visitor.post(f"/integrations/{candidate['id']}/revise", json={"plan": candidate["configuration"]})).status_code == 403
            assert (await visitor.post(f"/integrations/{candidate['id']}/confirm", json={"plan_digest": candidate["plan_digest"], "openapi_hash": candidate["openapi_hash"]})).status_code == 403
        assert (await visitor.get("/exports/configuration")).status_code == 403
        assert (await visitor.get("/exports/report")).status_code == 403
        for mode in ("fake", "live"):
            assert (await visitor.post("/integrations/generate", json={"variant": "A", "mode": mode, "documentation": "unauthorized new input"})).status_code == 403
        status = (await visitor.get("/status")).json()
        assert status["generation_count"] == 2 and status["active_version"] == first["id"]
        revised = await admin.post(f"/integrations/{second['id']}/revise", json={"plan": second["configuration"]})
        assert revised.status_code == 200 and not revised.json()["confirmed"]
        await confirm(admin, revised.json())
        assert (await admin.get("/status")).json()["active_version"] == revised.json()["id"]
        for path in ("/openapi.json", "/status", "/exports/report", "/exports/configuration"):
            response = await admin.get(path)
            assert response.status_code == 200 and OPERATOR_KEY not in response.text


@pytest.mark.parametrize("server", ["unconfigured"], indirect=True)
async def test_operator_access_fails_closed_without_server_key(server):
    async with http(server) as visitor:
        assert (await visitor.get("/health")).status_code == 200
        await session(visitor)
        response = await visitor.post("/sessions/integrator", headers={"Authorization": f"Bearer {OPERATOR_KEY}"})
        assert response.status_code == 503 and "integrator" not in response.cookies
        assert (await visitor.post("/integrations/generate", json={"variant": "A"})).status_code == 403
        assert (await visitor.get("/status")).json()["generation_count"] == 0

async def test_failed_live_generation_preserves_confirmed_plan(server):
    async with http(server) as admin, http(server) as other:
        await session(admin, True)
        plan = await generate(admin, 'A')
        await confirm(admin, plan)
        failure = await admin.post('/integrations/generate', json={'variant':'B', 'mode':'live'})
        assert failure.status_code == 422
        assert failure.json()['generation']['errors']
        status = (await admin.get('/status')).json()
        assert status['active_version'] == plan['id'] and status['generation_count'] == 2
        assert (await other.get('/exports/report')).status_code == 403
        report = (await admin.get('/exports/report')).json()
        assert any(r['errors'] for r in report['generations'])

async def test_public_client_stops_before_confirmation(server, monkeypatch, capsys):
    # Full successful CLI lifecycle is covered below for both A and B. Here the
    # same client must refuse to mutate an unconfirmed integration.
    from mcp_scenario import main
    async with http(server) as admin:
        await session(admin, True)
        plan = await generate(admin, "B")
        assert not plan["confirmed"]
        monkeypatch.setenv("PUBLIC_ORIGIN", server)
        with pytest.raises(RuntimeError, match="Required tools not advertised"):
            await main()
        assert capsys.readouterr().out == ""
        assert (await admin.get("/status")).json()["active_version"] is None
        report = (await admin.get("/exports/report")).json()
        assert report["mcp_protocol"] == [{"method": "tools/list", "tools": []}]
        assert report["tool_calls"] == [] and report["store_http_calls"] == []


@pytest.mark.parametrize("variant", ["A", "B"])
async def test_prepared_public_client_against_loopback_mcp(server, variant):
    """The shipped client really runs; loopback Fake is not public Live evidence."""
    import os
    from pathlib import Path
    import subprocess
    import sys

    async with http(server) as admin:
        token = await session(admin, True)
        plan = await generate(admin, variant)
        await confirm(admin, plan)
        async with mcp(server, token) as agent:
            stock = (await call(agent, "get_product", {"product_id": "p01"}))["available"]
        result = await asyncio.to_thread(
            subprocess.run, [sys.executable, str(Path(__file__).resolve().parents[1] / "mcp_scenario.py")],
            env={**os.environ, "PUBLIC_ORIGIN": server}, capture_output=True, text=True, timeout=100,
        )
        assert result.returncode == 0, result.stderr
        evidence = json.loads(result.stdout)
        assert evidence["transport"] == "mcp_http" and evidence["outcome"] == "passed"
        assert evidence["generation_mode"] == "not_observed_by_buyer_client"
        assert evidence["calls"] == ["prepare_order", "prepare_order", "get_order", "cancel_order", "cancel_order"]
        assert set(evidence["advertised_schemas"]) == {"prepare_order", "get_order", "cancel_order"}
        assert token not in result.stdout and "Bearer" not in result.stdout
        async with mcp(server, token) as agent:
            assert (await call(agent, "get_product", {"product_id": "p01"}))["available"] == stock
        report = (await admin.get("/exports/report")).json()
        # Protocol evidence is shared; buyer result data remains scoped to its session.
        assert all(event["ok"] for event in report["mcp_protocol"] if event["method"] == "tools/call")
        assert report["generations"][0]["mode"] == "fake"
        assert not any(c["tool"] == "prepare_order" for c in report["tool_calls"])
