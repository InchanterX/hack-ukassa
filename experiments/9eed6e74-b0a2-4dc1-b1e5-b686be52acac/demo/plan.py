"""Small typed DSL: references, HTTP steps and field projection, never code."""
import hashlib
import json
from decimal import Decimal, InvalidOperation
from typing import Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, model_validator
from shop import obj, STR, INT, LINES, REPLAY_PARAMETERS
from diagnostics import diagnostic_name

TOOLS = {
    "search_products": obj({"query": STR}),
    "get_product": obj({"product_id": STR}),
    "prepare_order": obj({"items": LINES, "idempotency_key": STR}),
    "get_order": obj({"order_id": STR}),
    "cancel_order": obj({"order_id": STR, "idempotency_key": STR}),
}
PRODUCT = obj({"id": STR, "title": STR, "price_minor": INT, "currency": STR,
               "available": INT, "variants": {"type": "array", "items": STR}, "url": STR})
ORDER = obj({"id": STR, "total_minor": INT, "currency": STR, "status": STR, "reserved": LINES})
OUTPUTS = {"search_products": obj({"products": {"type": "array", "items": PRODUCT}}),
           "get_product": PRODUCT, "prepare_order": ORDER, "get_order": ORDER, "cancel_order": ORDER}


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


class InvalidPlan(ValueError):
    pass


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Binding(Strict):
    source: Literal["input", "step", "literal"]
    step: str | None = None
    path: list[str] = Field(default_factory=list, max_length=8)
    value: str | int | bool | None = None

    @model_validator(mode="after")
    def shape(self):
        if self.source == "step" and not self.step:
            raise ValueError("step reference needs id")
        if self.source != "step" and self.step is not None:
            raise ValueError("unexpected step id")
        if self.source == "literal" and self.path:
            raise ValueError("literal cannot have a path")
        if self.source != "literal" and self.value is not None:
            raise ValueError("unexpected literal")
        return self


class Step(Strict):
    id: str = Field(pattern=r"^[a-z][a-z0-9_]{0,31}$")
    operation: str = Field(min_length=1, max_length=100)
    args: dict[str, Binding]


class FieldMap(Strict):
    path: list[str] = Field(max_length=8)
    convert: Literal["identity", "decimal_to_minor"] = "identity"


class Projection(Strict):
    step: str
    path: list[str] = Field(default_factory=list, max_length=8)
    many: bool = False
    fields: dict[str, FieldMap]


class Capability(Strict):
    steps: list[Step] = Field(min_length=1, max_length=8)
    output: Projection
    mutates: list[str]
    conditions: list[Literal["server_session", "store_authoritative_price", "idempotency_key"]]


ToolName = Literal["search_products", "get_product", "prepare_order", "get_order", "cancel_order"]


class Plan(Strict):
    capabilities: dict[ToolName, Capability]
    unsupported: list[ToolName] = Field(json_schema_extra={"uniqueItems": True})
    warnings: list[str]


def walk_untrusted(value):
    if isinstance(value, dict):
        if "$ref" in value:
            raise InvalidPlan("references are outside the inline-schema experiment")
        for v in value.values():
            walk_untrusted(v)
    elif isinstance(value, list):
        for v in value:
            walk_untrusted(v)


def operations(spec, variant):
    if len(json.dumps(spec).encode()) > 100_000:
        raise InvalidPlan("specification too large")
    walk_untrusted(spec)
    if spec.get("servers"):
        raise InvalidPlan("server destinations are trusted configuration only")
    found = {}
    for path, methods in spec.get("paths", {}).items():
        url = urlsplit(path)
        if (url.scheme or url.netloc or url.query or url.fragment or ".." in path or
                not path.startswith(f"/shop/{variant}/") or "%" in path or "\\" in path):
            raise InvalidPlan("forbidden store path")
        for method, operation in methods.items():
            if method not in ("get", "post"):
                raise InvalidPlan("unsupported HTTP method")
            name = operation.get("operationId")
            if not isinstance(name, str) or name in found:
                raise InvalidPlan("missing or ambiguous operationId")
            if method == "get":
                inputs = obj({p["name"]: p["schema"] for p in operation.get("parameters", [])},
                             [p["name"] for p in operation.get("parameters", []) if p.get("required")])
                if any(p["in"] not in ("path", "query") for p in operation.get("parameters", [])):
                    raise InvalidPlan("unsupported parameter location")
                declared = {p["name"] for p in operation.get("parameters", []) if p["in"] == "path"}
                import re
                if declared != set(re.findall(r"\{([^}]+)\}", path)):
                    raise InvalidPlan("path parameters mismatch")
            else:
                inputs = operation["requestBody"]["content"]["application/json"]["schema"]
            output = operation["responses"]["200"]["content"]["application/json"]["schema"]
            found[name] = {"path": path, "method": method, "input": inputs, "output": output, "spec": operation}
    if not found:
        raise InvalidPlan("no operations")
    return found


def at_schema(schema, path):
    for part in path:
        if schema.get("type") != "object" or part not in schema.get("properties", {}):
            raise InvalidPlan("missing or non-object field")
        schema = schema["properties"][part]
    return schema


def compatible(source, target):
    if source.get("type") != target.get("type"):
        raise InvalidPlan("incompatible field types")
    if target.get("type") == "object":
        for k in target.get("required", []):
            compatible(at_schema(source, [k]), target["properties"][k])
    if target.get("type") == "array":
        compatible(source["items"], target["items"])


def validate_plan(spec, raw, variant):
    try:
        if len(json.dumps(raw).encode()) > 64_000:
            raise InvalidPlan("plan too large")
        # Check the coverage separately so the operator gets actionable diagnostics.
        if isinstance(raw, dict) and isinstance(raw.get("capabilities"), dict) and isinstance(raw.get("unsupported"), list) and all(isinstance(x, str) for x in raw["unsupported"]):
            names, items = set(raw["capabilities"]), raw["unsupported"]
            unsupported = set(items)
            missing = sorted(set(TOOLS) - names - unsupported)
            overlap = sorted(diagnostic_name(x) for x in names & unsupported)
            duplicates = sorted(diagnostic_name(x) for x in set(items) if items.count(x) > 1)
            unknown = (names | unsupported) - set(TOOLS)
            if missing or overlap or duplicates or unknown:
                raise InvalidPlan(f"coverage: missing={missing}; duplicates={duplicates}; overlap={overlap}; unknown={sorted(diagnostic_name(x) for x in unknown)}")
        plan = Plan.model_validate(raw)
        ops = operations(spec, variant)
        names, unsupported = set(plan.capabilities), set(plan.unsupported)
        if names & unsupported or names | unsupported != set(TOOLS) or len(unsupported) != len(plan.unsupported):
            raise InvalidPlan("missing, unknown or ambiguous capability")
        for name, capability in plan.capabilities.items():
            seen, mutates = {}, []
            for step in capability.steps:
                if step.id in seen or step.operation not in ops:
                    raise InvalidPlan("duplicate step or nonexistent operation")
                operation = ops[step.operation]
                if set(step.args) != set(operation["input"]["properties"]):
                    raise InvalidPlan("missing or extra HTTP arguments")
                for key, binding in step.args.items():
                    if binding.source == "literal":
                        from jsonschema import validate
                        validate(binding.value, operation["input"]["properties"][key])
                    else:
                        if binding.source == "input":
                            schema = TOOLS[name]
                        elif binding.step in seen:
                            schema = seen[binding.step]
                        else:
                            raise InvalidPlan("unresolved, forward or cyclic reference")
                        compatible(at_schema(schema, binding.path), operation["input"]["properties"][key])
                seen[step.id] = operation["output"]
                if operation["method"] != "get":
                    mutates.append(step.operation)
                    replay_parameter = REPLAY_PARAMETERS.get(step.operation)
                    if replay_parameter is None:
                        raise InvalidPlan("unknown mutation replay contract")
                    binding = step.args.get(replay_parameter)
                    if binding is None or binding.source != "input" or binding.path != ["idempotency_key"]:
                        raise InvalidPlan("mutation replay parameter must bind the original input idempotency_key")
            if capability.mutates != mutates:
                raise InvalidPlan("state-changing operation inventory mismatch")
            # Read-only tools cannot smuggle a mutation; order writes require a caller replay key.
            if name in ("search_products", "get_product", "get_order") and mutates:
                raise InvalidPlan("read tool contains mutation")
            required = {"server_session"}
            if name in ("prepare_order", "cancel_order"):
                required.add("idempotency_key")
                if not mutates:
                    raise InvalidPlan("mutation requires replay key binding")
            if name == "prepare_order":
                required.add("store_authoritative_price")
            if set(capability.conditions) != required:
                raise InvalidPlan("missing or unexpected preconditions")
            projection = capability.output
            if projection.step not in seen:
                raise InvalidPlan("unresolved output step")
            root = at_schema(seen[projection.step], projection.path)
            expected = OUTPUTS[name]
            if projection.many:
                if name != "search_products" or root.get("type") != "array":
                    raise InvalidPlan("invalid collection projection")
                root, expected = root["items"], PRODUCT
            elif name == "search_products":
                raise InvalidPlan("search must project a product collection")
            if set(projection.fields) != set(expected["properties"]):
                raise InvalidPlan("normalized fields missing or extra")
            for key, field in projection.fields.items():
                schema = at_schema(root, field.path)
                if field.convert == "decimal_to_minor":
                    if schema.get("type") != "string":
                        raise InvalidPlan("money conversion expects decimal string")
                    schema = INT
                compatible(schema, expected["properties"][key])
        return plan
    except InvalidPlan:
        raise
    except Exception:
        raise InvalidPlan("invalid typed plan or unsupported OpenAPI schema") from None


def at_value(value, path):
    for part in path:
        value = value[part]
    return value


def convert(value, conversion):
    if conversion == "identity":
        return value
    try:
        amount = Decimal(value) * 100
        if not amount.is_finite() or amount < 0 or amount != amount.to_integral_value():
            raise InvalidPlan("invalid exact money")
        return int(amount)
    except (InvalidOperation, TypeError, ValueError):
        raise InvalidPlan("invalid exact money") from None
