"""Bounded feasibility probe, not a production OpenAPI validator or executor."""
from urllib.parse import urlsplit


class InvalidPlan(ValueError):
    pass


def validate(spec, plan):
    """Accept only known operations and backwards references; fail closed.

    This deliberately narrow subset does not validate JSON schemas or perform HTTP.
    """
    if not isinstance(spec, dict) or not isinstance(plan, dict):
        raise InvalidPlan("expected objects")
    if set(plan) != {"steps"} or not isinstance(plan["steps"], list):
        raise InvalidPlan("expected steps only")
    if not 1 <= len(plan["steps"]) <= 8:
        raise InvalidPlan("step limit")
    paths = spec.get("paths", {})
    if not isinstance(paths, dict):
        raise InvalidPlan("invalid paths")
    known = set()
    for path, methods in paths.items():
        if not isinstance(path, str) or not isinstance(methods, dict):
            raise InvalidPlan("invalid path")
        parts = urlsplit(path)
        if parts.scheme or parts.netloc or not path.startswith('/') or path.startswith('//'):
            raise InvalidPlan("external path")
        for method, operation in methods.items():
            if method in {"get", "post", "delete"} and isinstance(operation, dict):
                identifier = operation.get("operationId")
                if isinstance(identifier, str):
                    if identifier in known:
                        raise InvalidPlan("ambiguous operationId")
                    known.add(identifier)
    seen = set()
    for step in plan["steps"]:
        if not isinstance(step, dict) or set(step) != {"id", "operation", "depends_on"}:
            raise InvalidPlan("invalid step")
        name, op, deps = step["id"], step["operation"], step["depends_on"]
        if not isinstance(name, str) or not name or name in seen:
            raise InvalidPlan("invalid step id")
        if not isinstance(op, str) or op not in known:
            raise InvalidPlan("unknown operation")
        if not isinstance(deps, list) or any(not isinstance(d, str) or d not in seen for d in deps):
            raise InvalidPlan("unresolved or cyclic dependency")
        seen.add(name)
    return True
