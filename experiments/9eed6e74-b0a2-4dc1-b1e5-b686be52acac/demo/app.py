"""One-process, ephemeral demo. Integrator console and buyer sessions are distinct."""
import asyncio
from collections import deque
from contextlib import asynccontextmanager
from copy import deepcopy
from html import escape
from importlib.metadata import version as package_version
import os
from pathlib import Path
import secrets
from typing import Literal
from uuid import uuid4
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import Field

from bridge import create_mcp
from executor import Executor
from generator import Generator
from plan import Strict, InvalidPlan, TOOLS, validate_plan, digest
from shop import Shop, install_shop

HERE = Path(__file__).parent


class GenerateBody(Strict):
    variant: Literal["A", "B"]
    mode: Literal["fake", "live"] = "fake"
    documentation: str = Field(default="Synthetic shop. All prices and inventory are authoritative. Use estimate then allocation when required; orders are owned by the server session. Payment is test-only and outside the normalized contract.", max_length=12000)


class ConfirmBody(Strict):
    plan_digest: str
    openapi_hash: str


class ReviseBody(Strict):
    plan: dict


class DemoBody(Strict):
    tool: str
    arguments: dict


class EventBody(Strict):
    order_id: str
    event_id: str = Field(min_length=1, max_length=200)


def create_app():
    public_origin = os.environ.get("PUBLIC_ORIGIN", "")
    if public_origin:
        parsed = urlsplit(public_origin)
        if (parsed.scheme not in ("http", "https") or not parsed.hostname
                or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment
                or public_origin != f"{parsed.scheme}://{parsed.netloc}"):
            raise ValueError("PUBLIC_ORIGIN must be an origin such as https://example.com")
    shop, generator = Shop(), Generator()
    internal_token = secrets.token_urlsafe(32)
    operator_key = os.environ.get("INTEGRATOR_API_KEY", "").encode()
    origin = os.environ.get("SHOP_ORIGIN", "http://127.0.0.1:8080")
    executor = Executor(origin, internal_token)
    buyers, integrators, versions = {}, set(), {}
    journal = deque(maxlen=200)
    mcp_events = deque(maxlen=200)
    generation_versions = {}
    active = None
    activation_lock = asyncio.Lock()

    def buyer_token(token):
        if token not in buyers:
            raise InvalidPlan("server-issued buyer session required")
        return buyers[token]

    async def invoke(name, args, authorization, transport="mcp_http"):
        session = buyer_token(authorization.removeprefix("Bearer "))
        snapshot = active
        if snapshot is None:
            raise InvalidPlan("no explicitly confirmed integration")
        return await executor.execute(snapshot, name, args, session, journal, transport)

    mcp = create_mcp(invoke, mcp_events)
    mcp_http = mcp.http_app(path="/", stateless_http=True, json_response=True)

    @asynccontextmanager
    async def lifespan(app):
        async with mcp_http.lifespan(app):
            yield

    app = FastAPI(title="Confirmed MCP integration experiment", lifespan=lifespan)
    app.state.shop, app.state.generator = shop, generator
    app.state.versions, app.state.journal = versions, journal
    app.state.internal_token = internal_token

    @app.middleware("http")
    async def boundaries(request: Request, call_next):
        if request.method in ("POST", "PUT", "DELETE", "PATCH"):
            if request.headers.get("origin") and request.headers["origin"] != (public_origin or str(request.base_url).rstrip("/")):
                return JSONResponse({"detail": "cross-origin mutation rejected"}, status_code=403)
            body = bytearray()
            async for chunk in request.stream():
                body.extend(chunk)
                if len(body) > 128_000:
                    return JSONResponse({"detail": "HTTP input limit exceeded"}, status_code=413)
            request._body = bytes(body)
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Content-Security-Policy"] = "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'"
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(InvalidPlan)
    async def invalid_plan(request, error):
        return JSONResponse({"detail": str(error)}, status_code=409)

    def integrator(request):
        if request.cookies.get("integrator") not in integrators:
            raise HTTPException(403, "integrator console session required")
        if request.method != "GET" and request.headers.get("x-demo-action") != "1":
            raise HTTPException(403, "explicit console action header required")

    def buyer(request):
        try:
            return buyer_token(request.cookies.get("buyer"))
        except InvalidPlan:
            raise HTTPException(403, "buyer session required") from None

    def snapshot(version):
        return {k: v for k, v in version.items() if k not in ("spec", "plan")} | {"configuration": version["plan"].model_dump()}

    def new_version(spec, raw, variant, record):
        if len(versions) >= 32:
            raise InvalidPlan("version limit reached")
        plan = validate_plan(spec, raw, variant)
        version_id = uuid4().hex
        version = {"id": version_id, "variant": variant, "spec": deepcopy(spec), "plan": plan,
                   "openapi_hash": digest(spec), "plan_digest": digest(plan.model_dump()),
                   "confirmed": False, "generation": deepcopy(record)}
        # Avoid duplicated configurations and provider payloads inside the report's generation metadata.
        version["generation"].pop("plan", None)
        versions[version_id] = version
        return version

    @app.get("/health")
    async def health():
        return {"status": "ok"}

    @app.get("/")
    async def home():
        return FileResponse(HERE / "static" / "index.html")

    @app.post("/sessions/integrator")
    async def integrator_session(request: Request):
        if request.headers.get("x-demo-action") != "1":
            raise HTTPException(403, "explicit console action required")
        if not operator_key:
            raise HTTPException(503, "operator login unavailable: configure backend INTEGRATOR_API_KEY")
        authorization = request.headers.get("authorization", "")
        if not authorization.startswith("Bearer ") or not secrets.compare_digest(
                authorization.removeprefix("Bearer ").encode(), operator_key):
            raise HTTPException(403, "operator credential required")
        token = secrets.token_urlsafe(32)
        integrators.add(token)
        response = JSONResponse({"role": "integrator"})
        response.set_cookie("integrator", token, httponly=True, samesite="strict", secure=(public_origin.startswith("https://") if public_origin else request.url.scheme == "https"))
        return response

    @app.post("/sessions/buyer")
    async def buyer_session(request: Request):
        existing = request.cookies.get("buyer")
        if existing in buyers:
            token = existing
        else:
            token = secrets.token_urlsafe(32)
            buyers[token] = uuid4().hex
        response = JSONResponse({"role": "buyer", "mcp_bearer": token})
        response.set_cookie("buyer", token, httponly=True, samesite="strict", secure=(public_origin.startswith("https://") if public_origin else request.url.scheme == "https"))
        return response

    @app.get("/stores/{variant}/openapi.json")
    async def openapi(variant: Literal["A", "B"]):
        return shop.specs[variant]

    @app.get("/stores/{variant}")
    async def describe(variant: Literal["A", "B"]):
        return {"variant": variant, "openapi": f"/stores/{variant}/openapi.json", "products": 12,
                "documentation": "A: one reservation call, decimal rubles. B: calculate estimate, then allocate by estimate_key, integer kopecks. Idempotency keys and session ownership enforced by shop. Estimates expire after 120 seconds. No real payments."}

    @app.post("/integrations/generate")
    async def generate(body: GenerateBody, request: Request):
        integrator(request)
        spec = await executor.spec(body.variant)
        record = await generator.generate(spec, body.documentation, body.variant, body.mode)
        if record["errors"]:
            return JSONResponse({"generation": record}, status_code=422)
        if record["input_hash"] not in generation_versions:
            version = new_version(spec, record["plan"], body.variant, record)
            generation_versions[record["input_hash"]] = version["id"]
        return snapshot(versions[generation_versions[record["input_hash"]]])

    @app.get("/integrations/{version_id}")
    async def view(version_id: str, request: Request):
        integrator(request)
        if version_id not in versions:
            raise HTTPException(404, "version not found")
        return snapshot(versions[version_id])

    @app.post("/integrations/{version_id}/revise")
    async def revise(version_id: str, body: ReviseBody, request: Request):
        integrator(request)
        if version_id not in versions:
            raise HTTPException(404, "version not found")
        previous = versions[version_id]
        version = new_version(previous["spec"], body.plan, previous["variant"], previous["generation"] | {"origin": "operator revision"})
        return snapshot(version)

    @app.post("/integrations/{version_id}/confirm")
    async def confirm(version_id: str, body: ConfirmBody, request: Request):
        nonlocal active
        integrator(request)
        async with activation_lock:
            if version_id not in versions:
                raise HTTPException(404, "version not found")
            candidate = versions[version_id]
            if body.plan_digest != candidate["plan_digest"] or body.openapi_hash != candidate["openapi_hash"]:
                raise InvalidPlan("confirmation does not identify this exact immutable version")
            if digest(await executor.spec(candidate["variant"])) != candidate["openapi_hash"]:
                raise InvalidPlan("OpenAPI changed; generate and confirm a new version")
            candidate["confirmed"] = True
            active = candidate
            for name in TOOLS:
                tool = await mcp.get_tool(name)
                if name in candidate["plan"].capabilities:
                    tool.enable()
                else:
                    tool.disable()
        return {"active_version": active["id"], "tools": list(active["plan"].capabilities)}

    @app.get("/status")
    async def status():
        return {"active_version": active["id"] if active else None,
                "variant": active["variant"] if active else None,
                "tools": list(active["plan"].capabilities) if active else [],
                "generation_count": generator.count, "generation_limit": 3}

    @app.post("/demo/call")
    async def demo_call(body: DemoBody, request: Request):
        buyer(request)
        return await invoke(body.tool, body.arguments, "Bearer " + request.cookies["buyer"], "demo_http")

    @app.get("/products/{product_id}")
    async def product_page(product_id: str, request: Request):
        buyer(request)
        p = await invoke("get_product", {"product_id": product_id}, "Bearer " + request.cookies["buyer"], "demo_http")
        whole, minor = divmod(p["price_minor"], 100)
        return HTMLResponse('<!doctype html><html lang="ru"><meta charset="utf-8">'
                            '<meta name="viewport" content="width=device-width, initial-scale=1">'
                            '<link rel="stylesheet" href="/static/style.css"><title>' + escape(p["title"]) + '</title><main><h1>' + escape(p["title"]) +
                            f'</h1><p>{whole}.{minor:02} ' + escape(p["currency"]) + '</p><p>Доступно: ' + str(p["available"]) +
                            '</p><p>Варианты: ' + escape(", ".join(p["variants"])) + '</p><a href="/">Вернуться</a></main></html>')

    @app.post("/integrator/test-payment")
    async def test_payment(body: EventBody, request: Request):
        integrator(request)
        session = buyer(request)
        return shop.synthetic_event(session, body.order_id, body.event_id)

    @app.get("/exports/configuration")
    async def configuration(request: Request):
        integrator(request)
        if not active:
            raise InvalidPlan("no confirmed configuration")
        return JSONResponse(snapshot(active), headers={"Content-Disposition": 'attachment; filename="confirmed-configuration.json"'})

    @app.get("/exports/report")
    async def report(request: Request):
        integrator(request)
        session = buyer(request)
        calls = [{k: v for k, v in call.items() if not k.startswith("_")}
                 for call in journal if call["_buyer_session"] == session]
        return JSONResponse({"experiment": "9eed6e74-b0a2-4dc1-b1e5-b686be52acac", "hypothesis_outcome": "inconclusive",
            "versions": [snapshot(v) for v in versions.values()], "generations": [{k: v for k, v in r.items() if k != "plan"} for r in generator.cache.values()],
            "runtime_versions": {name: package_version(name) for name in ("fastmcp", "mcp", "fastapi", "httpx", "pydantic")},
            "tool_calls": calls, "mcp_protocol": list(mcp_events), "store_http_calls": shop.trace[-200:],
            "evidence": {"fake": "manually authored response fixtures; not live inference",
                         "live": "inspect generations.mode and live_executed; never inferred from fake results",
                         "not_executed_by_this_report": ["Conductor checks", "publication", "browser visual/accessibility inspection", "real payments"]},
            "limitations": ["in-memory state lost at process/container restart", "single shared operator credential; no per-operator identities", "200-call rolling journal; results scoped to current buyer", "inline OpenAPI subset only"]},
            headers={"Content-Disposition": 'attachment; filename="experiment-report.json"'})

    # Test fault injection has no routes in the normal demo or Docker image configuration.
    if os.environ.get("EXPERIMENT_TEST_CONTROLS") == "1":
        @app.post("/__test/fault")
        async def fault(request: Request):
            integrator(request)
            body = await request.json()
            if "price_minor" in body:
                shop.products["p01"]["price_minor"] = body["price_minor"]
            if "available" in body:
                shop.products["p01"]["available"] = body["available"]
            if body.get("remove_prepare_field"):
                variant = body["variant"]
                op = "hold_ticket" if variant == "A" else "allocate_estimate"
                for methods in shop.specs[variant]["paths"].values():
                    for operation in methods.values():
                        if operation["operationId"] == op:
                            schema = operation["responses"]["200"]["content"]["application/json"]["schema"]
                            schema["properties"].pop("sum_rub" if variant == "A" else "sum_kop", None)
            return {"test_only": True}

    install_shop(app, shop, internal_token)
    app.mount("/static", StaticFiles(directory=HERE / "static"), name="static")
    app.mount("/mcp", mcp_http)
    return app


app = create_app()
