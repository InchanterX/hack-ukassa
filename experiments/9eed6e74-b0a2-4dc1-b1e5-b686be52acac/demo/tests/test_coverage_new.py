import json
from pathlib import Path
import pytest
from generator import Generator, parse_json
from plan import InvalidPlan, validate_plan
from shop import specification

FIXTURE = Path(__file__).resolve().parents[1] / 'fixtures' / 'B.json'

def candidate(): return json.loads(FIXTURE.read_text())

@pytest.mark.parametrize('fault,expected', [('missing','missing='), ('duplicate','duplicates='), ('overlap','overlap='), ('unknown','unknown_count=1')])
def test_coverage_diagnostics(fault, expected):
    plan = candidate()
    if fault == 'missing': del plan['capabilities']['get_order']
    if fault == 'duplicate':
        del plan['capabilities']['get_order']; plan['unsupported'] += ['get_order', 'get_order']
    if fault == 'overlap': plan['unsupported'].append('get_order')
    if fault == 'unknown': plan['unsupported'].append('sensitive-unknown')
    with pytest.raises(InvalidPlan, match=expected): validate_plan(specification('B'), plan, 'B')

async def test_controlled_model_rejection_sanitized():
    plan = candidate(); del plan['capabilities']['get_order']
    plan['warnings'].append('Authorization: Bearer private-sentinel')
    gen = Generator()
    async def reply(spec, docs): return json.dumps(plan), None
    gen.live.complete = reply
    record = await gen.generate(specification('B'), 'test', 'B', 'live')
    assert record['plan'] is None and 'get_order' in record['errors'][0]
    assert 'rejected_candidate' in record and 'private-sentinel' not in json.dumps(record)
    assert gen.count == 1


def test_duplicate_tool_json_key_diagnosed():
    with pytest.raises(InvalidPlan, match="duplicate JSON key: get_order"):
        parse_json('{"capabilities":{"get_order":{},"get_order":{}}}')
