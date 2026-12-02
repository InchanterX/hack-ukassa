import unittest
from plan import InvalidPlan, validate


class PlanProbe(unittest.TestCase):
    def setUp(self):
        self.spec = {"paths": {"/items": {"get": {"operationId": "find"}},
                               "/price": {"get": {"operationId": "price"}}}}
        self.first = {"id": "product", "operation": "find", "depends_on": []}
        self.second = {"id": "pricing", "operation": "price", "depends_on": ["product"]}

    def test_composite_dependency(self):
        self.assertTrue(validate(self.spec, {"steps": [self.first, self.second]}))

    def test_invalid_operation_and_dependencies(self):
        cases = [
            [{"id": "x", "operation": "missing", "depends_on": []}],
            [{"id": "x", "operation": "find", "depends_on": ["x"]}],
            [self.second, self.first],
            [self.first, {"id": "product", "operation": "price", "depends_on": []}],
            [self.first] * 9,
        ]
        for steps in cases:
            with self.subTest(steps=steps), self.assertRaises(InvalidPlan):
                validate(self.spec, {"steps": steps})

    def test_external_path_and_ambiguity(self):
        for paths in [
            {"https://evil.example/": {"get": {"operationId": "find"}}},
            {"//evil.example/": {"get": {"operationId": "find"}}},
            {"/a": {"get": {"operationId": "find"}}, "/b": {"get": {"operationId": "find"}}},
        ]:
            with self.subTest(paths=paths), self.assertRaises(InvalidPlan):
                validate({"paths": paths}, {"steps": [self.first]})

    def test_extra_executable_fields_rejected(self):
        for field in ("python", "url", "template"):
            step = dict(self.first, **{field: "untrusted"})
            with self.subTest(field=field), self.assertRaises(InvalidPlan):
                validate(self.spec, {"steps": [step]})


if __name__ == "__main__":
    unittest.main(verbosity=2)
