"""Exactly five normalized FastMCP tools; raw store/payment APIs are never imported."""
from typing import Annotated

from fastmcp import FastMCP
from fastmcp.server.dependencies import get_http_headers
from fastmcp.server.middleware import Middleware
from pydantic import BaseModel, ConfigDict, Field


class Line(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    product_id: str = Field(min_length=1, max_length=200)
    variant: str = Field(min_length=1, max_length=200)
    quantity: int = Field(ge=1, le=20)


def create_mcp(invoke, events):
    mcp = FastMCP("Confirmed synthetic shop", mask_error_details=True)

    class ProtocolAudit(Middleware):
        async def on_list_tools(self, context, call_next):
            tools = await call_next(context)
            events.append({"method": "tools/list", "tools": [tool.name for tool in tools]})
            return tools

        async def on_call_tool(self, context, call_next):
            event = {"method": "tools/call", "tool": context.message.name, "ok": False}
            try:
                result = await call_next(context)
                event["ok"] = True
                return result
            finally:
                events.append(event)

    mcp.add_middleware(ProtocolAudit())

    async def call(name, args):
        return await invoke(name, args, get_http_headers().get("authorization", ""))

    @mcp.tool(enabled=False)
    async def search_products(query: str) -> dict:
        """Find products and authoritative prices in the confirmed shop."""
        return await call("search_products", {"query": query})

    @mcp.tool(enabled=False)
    async def get_product(product_id: str) -> dict:
        """Read a product's current price, options and available stock."""
        return await call("get_product", {"product_id": product_id})

    @mcp.tool(enabled=False)
    async def prepare_order(items: Annotated[list[Line], Field(min_length=1, max_length=10)], idempotency_key: str) -> dict:
        """Reserve items at store prices for the server-owned buyer session."""
        return await call("prepare_order", {"items": [line.model_dump() for line in items], "idempotency_key": idempotency_key})

    @mcp.tool(enabled=False)
    async def get_order(order_id: str) -> dict:
        """Read an order owned by the server's buyer session."""
        return await call("get_order", {"order_id": order_id})

    @mcp.tool(enabled=False)
    async def cancel_order(order_id: str, idempotency_key: str) -> dict:
        """Cancel an unpaid own order and release its reservation once."""
        return await call("cancel_order", {"order_id": order_id, "idempotency_key": idempotency_key})

    return mcp
