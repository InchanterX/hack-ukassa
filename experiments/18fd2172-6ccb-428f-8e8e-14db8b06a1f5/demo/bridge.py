"""Exactly five normalized FastMCP tools; raw store/payment APIs are never imported."""
from typing import Annotated

from fastmcp import FastMCP
from fastmcp.server.dependencies import get_http_headers
from pydantic import BaseModel, ConfigDict, Field


class Line(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    product_id: str = Field(min_length=1, max_length=200)
    variant: str = Field(min_length=1, max_length=200)
    quantity: int = Field(ge=1, le=20)


def create_mcp(invoke):
    mcp = FastMCP("Confirmed synthetic shop", mask_error_details=True)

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
