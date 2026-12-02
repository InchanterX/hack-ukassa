"""Independent HTTP-only shop boundary; no integration module imports its state."""
from copy import deepcopy
from decimal import Decimal
from threading import RLock
from uuid import uuid4

from fastapi import HTTPException, Request
from jsonschema import validate as validate_json, ValidationError


def obj(properties, required=None):
    return {"type": "object", "properties": properties,
            "required": list(properties) if required is None else required,
            "additionalProperties": False}


STR = {"type": "string", "minLength": 1, "maxLength": 200}
INT = {"type": "integer", "minimum": 0}
LINES = {"type": "array", "minItems": 1, "maxItems": 10,
         "items": obj({"product_id": STR, "variant": STR,
                       "quantity": {"type": "integer", "minimum": 1, "maximum": 20}})}

# Trusted safety policy for the allowlisted store, not model-declared semantics.
# Every POST, including the expiring-quote write, receives the original replay key.
REPLAY_PARAMETERS = {"hold_ticket": "nonce", "release_ticket": "nonce",
                     "calculate_estimate": "request_key", "allocate_estimate": "request_key",
                     "void_receipt": "request_key"}


def specification(variant):
    """Two intentionally different HTTP contracts, with inline schemas only."""
    a = variant == "A"
    money = {"type": "string", "pattern": r"^\d+\.\d{2}$"} if a else INT
    product = obj(dict(zip(
        ["code", "label", "rubles", "ccy", "remaining", "options", "page"] if a else
        ["article", "caption", "kopecks", "iso", "stock", "choices", "link"],
        [STR, STR, money, STR, INT, {"type": "array", "items": STR}, STR])))
    order = obj(dict(zip(
        ["ticket", "sum_rub", "ccy", "phase", "held"] if a else
        ["receipt", "sum_kop", "iso", "stage", "allocation"],
        [STR, money, STR, STR, LINES])))
    paths = {}

    def add(path, method, operation, description, inputs, output, path_params=()):
        op = {"operationId": operation, "description": description,
              "responses": {"200": {"description": "Business response",
                                     "content": {"application/json": {"schema": output}}}}}
        if method == "get":
            op["parameters"] = [{"name": k, "in": "path" if k in path_params else "query",
                                 "required": True, "schema": v} for k, v in inputs.items()]
        else:
            op["requestBody"] = {"required": True, "content": {"application/json": {
                "schema": obj(inputs)}}}
        paths[f"/shop/{variant}{path}"] = {method: op}

    if a:
        add("/wares", "get", "browse_wares", "Search merchandise by text.", {"term": STR}, obj({"wares": {"type": "array", "items": product}}))
        add("/ware/{code}", "get", "inspect_ware", "Get merchandise, current price and stock.", {"code": STR}, product, ["code"])
        add("/tickets", "post", "hold_ticket", "Prepare order; reserve stock at authoritative current price. Replay nonce is idempotent.", {"basket": LINES, "nonce": STR}, order)
        add("/ticket/{ticket}", "get", "inspect_ticket", "Read own order.", {"ticket": STR}, order, ["ticket"])
        add("/release", "post", "release_ticket", "Cancel own unpaid order; release reservation once.", {"ticket": STR, "nonce": STR}, order)
    else:
        add("/inventory", "get", "lookup_inventory", "Search merchandise by text.", {"phrase": STR}, obj({"matches": {"type": "array", "items": product}}))
        add("/article/{article}", "get", "article_details", "Get merchandise, price and stock.", {"article": STR}, product, ["article"])
        add("/estimates", "post", "calculate_estimate", "First calculate an expiring estimate for desired items. Does not reserve. Replay request_key is idempotent. Pass estimate_key to allocate_estimate.", {"positions": LINES, "request_key": STR}, obj({"estimate_key": STR, "sum_kop": INT}))
        add("/allocations", "post", "allocate_estimate", "Prepare order by reserving the estimate. Requires estimate_key returned by calculate_estimate; stale price fails. Replay request_key is idempotent.", {"estimate_key": STR, "request_key": STR}, order)
        add("/receipt/{receipt}", "get", "receipt_status", "Read own order.", {"receipt": STR}, order, ["receipt"])
        add("/void", "post", "void_receipt", "Cancel own unpaid order; release reservation once.", {"receipt": STR, "request_key": STR}, order)
    return {"openapi": "3.1.0", "info": {"title": f"Synthetic independent shop {variant}", "version": "1.0"},
            "paths": paths}


class Shop:
    def __init__(self):
        names = ["Пицца Маргарита", "Пицца Пепперони", "Пицца Грибная", "Квас хлебный", "Квас мятный",
                 "Салат", "Лимонад", "Сок яблочный", "Вода", "Хлеб", "Сыр", "Печенье"]
        prices = [45000, 59000, 52000, 12000, 14000, 21000, 16000, 15000, 8000, 9000, 24000, 17000]
        self.products = {f"p{i:02}": {"id": f"p{i:02}", "title": n, "price_minor": p,
                         "currency": "RUB", "available": 20, "variants": ["regular", "large"],
                         "url": f"/products/p{i:02}"} for i, (n, p) in enumerate(zip(names, prices), 1)}
        self.orders, self.estimates, self.replays = {}, {}, {}
        self.lock = RLock()
        self.trace = []
        self.specs = {v: specification(v) for v in ("A", "B")}

    def product_wire(self, product, variant):
        p = deepcopy(product)
        if variant == "A":
            p["price_minor"] = format(Decimal(p["price_minor"]) / 100, ".2f")
        keys = ["code", "label", "rubles", "ccy", "remaining", "options", "page"] if variant == "A" else ["article", "caption", "kopecks", "iso", "stock", "choices", "link"]
        return dict(zip(keys, p.values()))

    def order_wire(self, order, variant):
        keys = ["ticket", "sum_rub", "ccy", "phase", "held"] if variant == "A" else ["receipt", "sum_kop", "iso", "stage", "allocation"]
        amount = format(Decimal(order["total_minor"]) / 100, ".2f") if variant == "A" else order["total_minor"]
        return dict(zip(keys, [order["id"], amount, "RUB", order["status"], deepcopy(order["items"])]))

    def own(self, order_id, session):
        order = self.orders.get(order_id)
        if not order or order["session"] != session:
            raise HTTPException(404, "order not found")
        return order

    def total(self, items, check_stock=True):
        quantities = {}
        for item in items:
            p = self.products.get(item["product_id"])
            if not p or item["variant"] not in p["variants"]:
                raise HTTPException(422, "unknown product or variant")
            quantities[p["id"]] = quantities.get(p["id"], 0) + item["quantity"]
        if check_stock and any(self.products[k]["available"] < q for k, q in quantities.items()):
            raise HTTPException(409, "insufficient stock")
        return sum(self.products[k]["price_minor"] * q for k, q in quantities.items())

    def replay(self, session, action, key, payload, mutate):
        replay_key = (session, action, key)
        if replay_key in self.replays:
            old_payload, result = self.replays[replay_key]
            if old_payload != payload:
                raise HTTPException(409, "idempotency key conflict")
            return deepcopy(result)
        result = mutate()
        self.replays[replay_key] = (deepcopy(payload), deepcopy(result))
        return result

    def reserve(self, items, session):
        total = self.total(items)
        for item in items:
            self.products[item["product_id"]]["available"] -= item["quantity"]
        order = {"id": uuid4().hex, "total_minor": total, "status": "reserved", "items": deepcopy(items), "session": session}
        self.orders[order["id"]] = order
        return deepcopy(order)

    def execute(self, variant, operation, args, session):
        with self.lock:
            self.trace.append({"variant": variant, "operation": operation})
            del self.trace[:-200]
            if operation in ("browse_wares", "lookup_inventory"):
                term = args.get("term", args.get("phrase", "")).casefold()
                return {"wares" if variant == "A" else "matches": [self.product_wire(p, variant) for p in self.products.values() if term in p["title"].casefold()]}
            if operation in ("inspect_ware", "article_details"):
                p = self.products.get(args.get("code", args.get("article")))
                if not p:
                    raise HTTPException(404, "product not found")
                return self.product_wire(p, variant)
            if operation == "calculate_estimate":
                items = args["positions"]
                def calculate():
                    import time
                    total = self.total(items, check_stock=False)
                    key = uuid4().hex
                    self.estimates[key] = {"items": deepcopy(items), "session": session, "total": total, "expires": time.monotonic() + 120}
                    return {"estimate_key": key, "sum_kop": total}
                return self.replay(session, "estimate", args["request_key"], items, calculate)
            if operation in ("hold_ticket", "allocate_estimate"):
                key = args.get("nonce", args.get("request_key"))
                if variant == "A":
                    items = args["basket"]
                else:
                    import time
                    estimate = self.estimates.get(args["estimate_key"])
                    if not estimate or estimate["session"] != session:
                        raise HTTPException(404, "estimate not found")
                    items = estimate["items"]
                    # Replay is checked before current price, expiry or stock.
                    if (session, "prepare", key) not in self.replays:
                        if estimate["expires"] < time.monotonic() or self.total(items) != estimate["total"]:
                            raise HTTPException(409, "estimate expired or price changed")
                order = self.replay(session, "prepare", key, items, lambda: self.reserve(items, session))
                return self.order_wire(order, variant)
            if operation in ("inspect_ticket", "receipt_status"):
                return self.order_wire(self.own(args.get("ticket", args.get("receipt")), session), variant)
            if operation in ("release_ticket", "void_receipt"):
                order_id, key = args.get("ticket", args.get("receipt")), args.get("nonce", args.get("request_key"))
                def cancel():
                    order = self.own(order_id, session)
                    if order["status"] == "paid":
                        raise HTTPException(409, "paid orders cannot be cancelled")
                    if order["status"] == "reserved":
                        for line in order["items"]:
                            self.products[line["product_id"]]["available"] += line["quantity"]
                        order["status"] = "cancelled"
                    return deepcopy(order)
                return self.order_wire(self.replay(session, "cancel", key, order_id, cancel), variant)
            raise HTTPException(404, "unknown operation")

    def synthetic_event(self, session, order_id, event_id):
        with self.lock:
            def apply():
                order = self.own(order_id, session)
                if order["status"] != "reserved":
                    raise HTTPException(409, "only reserved orders can receive test payment")
                # Reservation already deducted stock; payment never deducts again.
                order["status"] = "paid"
                return {"test_only": True, "status": "paid", "id": order_id}
            return self.replay(session, "event", event_id, order_id, apply)


def install_shop(app, shop, internal_token):
    for variant, spec in shop.specs.items():
        for path, methods in spec["paths"].items():
            method, operation = next(iter(methods.items()))
            def factory(v, op, http_method):
                async def endpoint(request: Request):
                    if request.headers.get("x-internal-store") != internal_token:
                        raise HTTPException(403, "internal HTTP store only")
                    session = request.headers.get("x-shop-session")
                    if not session:
                        raise HTTPException(403, "server session required")
                    if http_method == "get":
                        args = dict(request.query_params) | request.path_params
                        schema = obj({p["name"]: p["schema"] for p in op["parameters"]})
                    else:
                        if len(await request.body()) > 16384:
                            raise HTTPException(413, "shop input too large")
                        args = await request.json()
                        schema = op["requestBody"]["content"]["application/json"]["schema"]
                    try:
                        validate_json(args, schema)
                    except ValidationError:
                        raise HTTPException(422, "shop schema mismatch") from None
                    return shop.execute(v, op["operationId"], args, session)
                return endpoint
            app.add_api_route(path, factory(variant, operation, method), methods=[method.upper()], include_in_schema=False)
