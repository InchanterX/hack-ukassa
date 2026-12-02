"""Check the submitted manifest, not a substitute for application checks."""
from pathlib import Path
import re

from jsonschema import validate
import yaml

DEMO = Path(__file__).resolve().parents[1]
EXPERIMENT = DEMO.parent
REPO = EXPERIMENT.parents[1]
IDENTIFIER = {"type":"string","pattern":r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"}
TEXT = {"type":"string","minLength":1}
PATH = {"type":"string","minLength":1,"maxLength":512,"pattern":r"^[^/\\]"}


def strict(properties, required):
    return {"type":"object","additionalProperties":False,"properties":properties,"required":required}


def test_manifest_contract_and_criterion_coverage():
    manifest=yaml.safe_load((EXPERIMENT/"prototype.yaml").read_text())
    observation=strict({"criterion_id":IDENTIFIER,"assessment":{"enum":["supported","refuted","not_measured"]},"observed":TEXT},["criterion_id","assessment","observed"])
    command={"type":"object","properties":{"name":IDENTIFIER,"cmd":TEXT,"timeout_s":{"type":"integer","exclusiveMinimum":0}},"required":["name","cmd"]}
    http_demo=strict({"kind":{"const":"http"},"dockerfile":PATH,"context":PATH,"target":{"type":["string","null"],"pattern":r"^[a-zA-Z0-9_-]+$"},"port":{"type":"integer","minimum":1024,"maximum":65535},"health_path":{"type":"string","pattern":r"^/[^\s?#]*$"}},["kind","dockerfile"])
    no_demo=strict({"kind":{"const":"not_applicable"},"reason":TEXT},["kind","reason"])
    schema=strict({"summary":TEXT,"method":TEXT,"hypothesis_outcome":{"enum":["supported","refuted","inconclusive"]},
                   "observations":{"type":"array","minItems":1,"items":observation},
                   "problems":{"type":"array","items":{"type":"string"}},"limitations":{"type":"array","items":{"type":"string"}},
                   "env":{"type":"object","properties":{"kind":{"enum":["host","compose","devcontainer"]},"file":{"anyOf":[PATH,{"type":"null"}]},"service":{"type":["string","null"]}}},
                   "commands":{"type":"array","minItems":1,"items":command},"demo":{"anyOf":[http_demo,no_demo,{"type":"null"}]}},
                   ["summary","method","hypothesis_outcome","observations","env","commands"])
    validate(manifest,schema)
    ids=[o["criterion_id"] for o in manifest["observations"]]
    assert sorted(ids) == [f"C{i:02}" for i in range(1,8)]
    assert len({c["name"] for c in manifest["commands"]}) == len(manifest["commands"])
    for key in ("dockerfile","context"):
        path=Path(manifest["demo"][key])
        assert ".." not in path.parts and (REPO/path).exists()
    check_cmd = manifest["commands"][0]["cmd"]
    assert check_cmd == (
        f"docker build --file {DEMO.relative_to(REPO)}/Dockerfile.check "
        f"--tag confirmed-shop-experiment-check {EXPERIMENT.relative_to(REPO)} && "
        "docker run --rm --init --network none confirmed-shop-experiment-check")
    assert (DEMO/"Dockerfile.check").exists()
    docker=(DEMO/"Dockerfile").read_text()
    assert "USER 10001:10001" in docker and '"0.0.0.0"' in docker and '"8080"' in docker
    assert "EXPERIMENT_TEST_CONTROLS" not in docker
    assert (DEMO/"uv.lock").exists()
