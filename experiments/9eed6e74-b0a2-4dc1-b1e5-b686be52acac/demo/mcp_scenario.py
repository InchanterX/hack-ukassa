"""Bounded operator-run public MCP scenario; never prints bearer credentials."""
import asyncio
import json
import os
from urllib.parse import urlsplit
import uuid

import httpx
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport
from jsonschema import validate


async def main():
    origin = os.environ["PUBLIC_ORIGIN"]
    parsed = urlsplit(origin)
    if (parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username
            or parsed.password or parsed.path or parsed.query or parsed.fragment):
        raise ValueError("PUBLIC_ORIGIN must be an HTTP(S) origin without path or credentials")
    async with httpx.AsyncClient(base_url=origin, timeout=15, trust_env=False, follow_redirects=False) as http:
        response = await http.post("/sessions/buyer", headers={"Origin": origin, "X-Demo-Action": "1"})
        response.raise_for_status()
        token = response.json()["mcp_bearer"]
    transport = StreamableHttpTransport(origin + "/mcp/", headers={"Authorization": "Bearer " + token})
    async with Client(transport, timeout=15) as client:
        tools = await client.list_tools()
        by_name = {tool.name: tool for tool in tools}
        required = {"prepare_order", "get_order", "cancel_order"}
        if not required <= by_name.keys():
            raise RuntimeError("Required tools not advertised; confirm a plan first")
        evidence = {"transport": "mcp_http", "generation_mode": "not_observed_by_buyer_client",
                    "advertised_schemas": {name: by_name[name].inputSchema for name in sorted(required)},
                    "calls": []}

        async def call(name, args):
            # Validate against tools/list from this endpoint, not a local substitute schema.
            validate(args, by_name[name].inputSchema)
            result = await client.call_tool(by_name[name].name, args, raise_on_error=False)
            if result.is_error:
                raise RuntimeError(f"{name} failed (details suppressed)")
            evidence["calls"].append(name)
            return result.data

        args = {"items": [{"product_id": "p01", "variant": "regular", "quantity": 1}],
                "idempotency_key": str(uuid.uuid4())}
        order = await call("prepare_order", args)
        try:
            if order["status"] != "reserved" or order["reserved"] != args["items"]:
                raise RuntimeError("Preparation did not reserve the requested item")
            if await call("prepare_order", args) != order:
                raise RuntimeError("Preparation replay changed the order")
            if await call("get_order", {"order_id": order["id"]}) != order:
                raise RuntimeError("Order read differs from preparation")
        finally:
            cancel = {"order_id": order["id"], "idempotency_key": str(uuid.uuid4())}
            cancelled = await call("cancel_order", cancel)
            if cancelled["id"] != order["id"] or cancelled["status"] != "cancelled":
                raise RuntimeError("Cancellation did not cancel the prepared order")
            if await call("cancel_order", cancel) != cancelled:
                raise RuntimeError("Cancellation replay changed the order")
        evidence["outcome"] = "passed"
        print(json.dumps(evidence, ensure_ascii=False))


async def bounded_main():
    async with asyncio.timeout(90):
        await main()


if __name__ == "__main__":
    asyncio.run(bounded_main())
