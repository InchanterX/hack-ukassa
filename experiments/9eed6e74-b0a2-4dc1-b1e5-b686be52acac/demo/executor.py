"""Execute only a validated, confirmed snapshot against one trusted origin."""
import time
from urllib.parse import quote, urlsplit

import httpx
from jsonschema import validate, ValidationError
from plan import TOOLS, OUTPUTS, InvalidPlan, operations, at_value, convert, digest


class Executor:
    def __init__(self, origin, internal_token):
        url = urlsplit(origin)
        if url.scheme != "http" or url.hostname != "127.0.0.1" or url.path or url.query or url.fragment or url.username:
            raise ValueError("store origin must be an explicit loopback HTTP address")
        self.origin, self.internal_token = origin, internal_token

    async def fetch(self, client, method, path, **kwargs):
        async with client.stream(method, self.origin + path, **kwargs) as response:
            if response.status_code != 200:
                # Error strings never include response bodies, headers, tokens or URLs.
                raise InvalidPlan(f"store HTTP {response.status_code}; operation stopped")
            data = bytearray()
            async for chunk in response.aiter_bytes():
                data.extend(chunk)
                if len(data) > 100_000:
                    raise InvalidPlan("store response too large")
            import json
            return json.loads(data)

    async def spec(self, variant):
        async with httpx.AsyncClient(timeout=5, follow_redirects=False, trust_env=False) as client:
            return await self.fetch(client, "GET", f"/stores/{variant}/openapi.json")

    async def execute(self, version, name, args, session, journal, transport="mcp_http"):
        started = time.monotonic()
        audit = {"_buyer_session": session, "tool": name, "transport": transport, "version_id": version["id"], "plan_digest": version["plan_digest"], "steps": [], "result": None, "error": None}
        try:
            if name not in version["plan"].capabilities:
                raise InvalidPlan("unsupported capability")
            validate(args, TOOLS[name])
            capability = version["plan"].capabilities[name]
            original = operations(version["spec"], version["variant"])
            current = operations(await self.spec(version["variant"]), version["variant"])
            # Detect drift for affected operations only; don't fabricate results or auto-reconfirm.
            for step in capability.steps:
                if step.operation not in current or digest(current[step.operation]) != digest(original[step.operation]):
                    raise InvalidPlan("incompatible API change: affected operation stopped")
            results = {}
            async with httpx.AsyncClient(timeout=5, follow_redirects=False, trust_env=False,
                    headers={"x-internal-store": self.internal_token, "x-shop-session": session}) as client:
                for step in capability.steps:
                    op = original[step.operation]
                    arguments = {}
                    for key, binding in step.args.items():
                        arguments[key] = binding.value if binding.source == "literal" else at_value(args if binding.source == "input" else results[binding.step], binding.path)
                    validate(arguments, op["input"])
                    path, query = op["path"], {}
                    if op["method"] == "get":
                        for parameter in op["spec"].get("parameters", []):
                            key = parameter["name"]
                            if parameter["in"] == "path":
                                # Reject dot segments as well as quoting path separators.
                                import re
                                if not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", str(arguments[key])):
                                    raise InvalidPlan("path identifier outside supported alphabet")
                                path = path.replace("{" + key + "}", quote(str(arguments[key]), safe=""))
                            else:
                                query[key] = arguments[key]
                        result = await self.fetch(client, "GET", path, params=query)
                    else:
                        result = await self.fetch(client, "POST", path, json=arguments)
                    validate(result, op["output"])
                    results[step.id] = result
                    audit["steps"].append({"id": step.id, "operation": step.operation, "method": op["method"], "status": "ok"})
            projection = capability.output
            root = at_value(results[projection.step], projection.path)
            def project(value):
                return {k: convert(at_value(value, field.path), field.convert) for k, field in projection.fields.items()}
            output = {"products": [project(value) for value in root]} if projection.many else project(root)
            validate(output, OUTPUTS[name])
            audit["result"] = output
            return output
        except (ValidationError, KeyError, TypeError, ValueError, httpx.HTTPError) as error:
            audit["error"] = str(error) if isinstance(error, InvalidPlan) else "schema or transport failure; operation stopped"
            raise InvalidPlan(audit["error"]) from None
        finally:
            audit["duration_ms"] = round((time.monotonic() - started) * 1000)
            journal.append(audit)
