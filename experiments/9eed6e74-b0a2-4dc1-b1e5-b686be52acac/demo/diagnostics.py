"""Conservative operator evidence; model text and HTTP headers are untrusted."""
import os
import re


def sensitive(value):
    runtime_secrets = [os.environ.get(name) for name in
                       ("LLM_API_KEY", "DEEPSEEK_API_KEY", "INTEGRATOR_API_KEY")]
    return (any(secret and secret in value for secret in runtime_secrets)
            or bool(re.search(r"authorization|cookie|bearer|api.?key|secret|token|password", value, re.I)))


def diagnostic_name(value):
    # Tool identifiers are useful diagnostics; arbitrary text, headers and credentials are not.
    if re.fullmatch(r"[A-Za-z][A-Za-z0-9_.-]{0,63}", value) and not sensitive(value):
        return value
    return "[redacted-name]"


def safe_candidate(value, spec, tools, outputs):
    """Keep the DSL and declared API vocabulary, redact arbitrary literals and prose."""
    vocabulary = set(tools) | {
        "capabilities", "unsupported", "warnings", "steps", "id", "operation", "args",
        "source", "step", "path", "value", "output", "many", "fields", "convert",
        "mutates", "conditions", "input", "literal", "identity", "decimal_to_minor",
        "server_session", "store_authoritative_price", "idempotency_key",
    }

    def collect(node):
        if isinstance(node, dict):
            vocabulary.update(node)
            for key, child in node.items():
                if key == "operationId" and isinstance(child, str):
                    vocabulary.add(child)
                collect(child)
        elif isinstance(node, list):
            for child in node:
                collect(child)

    collect(spec)
    for schema in (tools | {"normalized_outputs": outputs}).values():
        collect(schema)
    # Normalized output field names are trusted contract, supplied separately by caller.
    step_ids = set()
    if isinstance(value, dict) and isinstance(value.get("capabilities"), dict):
        for capability in value["capabilities"].values():
            if isinstance(capability, dict) and isinstance(capability.get("steps"), list):
                for step in capability["steps"]:
                    if (isinstance(step, dict) and isinstance(step.get("id"), str)
                            and re.fullmatch(r"[a-z][a-z0-9_]{0,31}", step["id"])):
                        step_ids.add(step["id"])

    def keep_string(item):
        return item if item in vocabulary | step_ids and not sensitive(item) else "[redacted]"

    def walk(node, context=None):
        if isinstance(node, dict):
            result = {}
            for i, (key, child) in enumerate(node.items()):
                safe_key = diagnostic_name(key) if context == "capabilities" else keep_string(key)
                if safe_key.startswith("[redacted"):
                    safe_key = f"[redacted-key-{i}]"
                # Literal values and prose never become safe just by matching a schema word.
                if key in ("value", "warnings") or sensitive(key):
                    result[safe_key] = "[redacted]"
                else:
                    result[safe_key] = walk(child, key)
            return result
        if isinstance(node, list):
            return [diagnostic_name(child) if context == "unsupported" and isinstance(child, str)
                    else walk(child, context) for child in node]
        if isinstance(node, str):
            return keep_string(node)
        return node if type(node) is bool or node is None else "[redacted]"

    return walk(value)
