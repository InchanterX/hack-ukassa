"""Operator-run public MCP smoke scenario; never prints bearer credentials."""
import asyncio
import os
import uuid
import httpx
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport

async def main():
    origin = os.environ['PUBLIC_ORIGIN'].rstrip('/')
    async with httpx.AsyncClient(base_url=origin, timeout=15, trust_env=False) as http:
        response = await http.post('/sessions/buyer', headers={'Origin': origin, 'X-Demo-Action': '1'})
        response.raise_for_status()
        token = response.json()['mcp_bearer']
    async with Client(StreamableHttpTransport(origin + '/mcp/', headers={'Authorization': 'Bearer ' + token}), timeout=15) as client:
        tools = await client.list_tools()
        by_name = {t.name: t for t in tools}
        required = {'prepare_order', 'get_order', 'cancel_order'}
        assert required <= by_name.keys(), 'Required tools not advertised; confirm a plan first'
        for name in sorted(required):
            print(name, by_name[name].inputSchema)
        async def call(name, args):
            result = await client.call_tool(name, args, raise_on_error=False)
            if result.is_error:
                raise RuntimeError(f'{name} failed (details suppressed)')
            return result.data
        key = str(uuid.uuid4())
        args = {'items': [{'product_id': 'p01', 'variant': 'regular', 'quantity': 1}], 'idempotency_key': key}
        order = await call('prepare_order', args)
        try:
            assert await call('prepare_order', args) == order
            assert await call('get_order', {'order_id': order['id']}) == order
        finally:
            cancel = {'order_id': order['id'], 'idempotency_key': str(uuid.uuid4())}
            cancelled = await call('cancel_order', cancel)
            assert cancelled['status'] == 'cancelled'
            assert await call('cancel_order', cancel) == cancelled
        print('MCP prepare/repeat/read/cancel/repeat: PASS')

if __name__ == '__main__':
    asyncio.run(main())
