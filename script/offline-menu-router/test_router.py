import copy
from pathlib import Path
from random import Random
import tempfile
import unittest

from bootstrap import FAMILIES, TASKS, fixture
from router import update
from schema import VERSION, cost, eligible, records, validate
from scorer import choose, hashed, predict, prepared, score, words


SAMPLE = Path(__file__).with_name("sample.jsonl")


class RouterTests(unittest.TestCase):
    def setUp(self):
        self.row = next(records(SAMPLE, False))
        self.task = self.row["task"]
        self.card = self.row["candidates"][0]

    def test_hard_gates_fail_closed(self):
        self.assertTrue(eligible(self.task, self.card))
        for field, value in (("allowed", False), ("available", None), ("context_tokens", 4400),
                             ("max_output_tokens", 379), ("tools", None), ("capabilities", []),
                             ("actual", {"input": None, "output": 0}),
                             ("actual", {"input": 20, "output": 20})):
            with self.subTest(field=field, value=value):
                self.assertFalse(eligible(self.task, dict(self.card, **{field: value})))
        self.assertEqual(cost(self.task, {"input": 0, "output": 0}), 0)
        self.assertIsNone(cost(self.task, {"input": 0, "output": None}))
        self.assertTrue(eligible(dict(self.task, max_usd=None),
                                 dict(self.card, actual={"input": None, "output": None})))

    def test_schema_rejects_leakage_and_invalid_labels(self):
        for key in ("name", "provider", "rank", "target"):
            malicious = copy.deepcopy(self.row)
            malicious["candidates"][0][key] = "no"
            with self.assertRaises(ValueError):
                validate(malicious, False)
        with self.assertRaises(ValueError):
            validate(dict(self.row, label="outside_menu"), True)
        for unsupported in ("NaN", "true", "null"):
            with tempfile.TemporaryDirectory() as folder:
                f = Path(folder) / "row.jsonl"
                f.write_text(SAMPLE.read_text().replace('"input_tokens":4100',
                                                        f'"input_tokens":{unsupported}'))
                with self.assertRaisesRegex(ValueError, "line 1"):
                    list(records(f, False))
        with tempfile.TemporaryDirectory() as folder:
            f = Path(folder) / "row.jsonl"
            f.write_text('{"version":"duplicate",' + SAMPLE.read_text()[1:])
            with self.assertRaisesRegex(ValueError, "duplicate"):
                list(records(f, False))

    def test_identity_and_order_do_not_change_features_or_decision(self):
        q, before = prepared(self.row)
        after = copy.deepcopy(self.row)
        after["candidates"].reverse()
        for c in after["candidates"]:
            c["id"] = "unseen_" + c["id"]
        self.assertEqual([p[1] for p in before], [p[1] for p in reversed(prepared(after)[1])])
        model = {"vocabulary": [hashed(w) for w in q], "weights": {"strengths:overlap": 5}}
        self.assertEqual(predict(model, self.row), (self.card["id"], "selected"))
        self.assertEqual(predict(model, after), ("unseen_" + self.card["id"], "selected"))
        self.assertEqual(predict(model, dict(after, candidates=[])), (None, "no_eligible"))

    def test_abstention(self):
        self.assertEqual(choose([("a", 2), ("b", 1.8)], .35), (None, "ambiguous"))
        self.assertEqual(choose([("a", -.1)], .35), (None, "insufficient_evidence"))
        model = {"vocabulary": [], "weights": {"bias": 100}}
        self.assertEqual(predict(model, self.row), (None, "unfamiliar_task"))
        self.task["language"] = "tr"
        self.assertEqual(predict(model, self.row), (None, "unsupported_language"))

    def test_learns_directional_nonoverlap(self):
        # All structured facts identical. No word overlap, class ID pattern,
        # or recurring positive menu position.
        def example(term, index):
            first, second = [dict(self.card, id=f"x{index}_{idx}", strengths=clues,
                                  limitations=None)
                             for idx, clues in enumerate(("diagnose parser", "condense dialog"))]
            menu = [first, second]
            Random(index).shuffle(menu)
            return dict(version=VERSION, task=dict(self.task, text=term), candidates=menu,
                        label=(first if term == "repair program" else second)["id"])

        weights = {}
        for index in range(100):
            update(weights, example(("repair program", "summarize minutes")[index % 2], index), .2)
        model = {"vocabulary": [hashed(w) for w in words("repair program summarize minutes", 24)],
                 "weights": weights}
        for term in ("repair program", "summarize minutes"):
            row = example(term, 101)
            prep = prepared(row)
            self.assertTrue(all(v["strengths:overlap"] == 0 for _, v in prep[1]))
            self.assertEqual(predict(model, row)[0], row["label"])
            no_pairs = {k: v for k, v in weights.items() if ":pair:" not in k}
            # Query-independent features then cannot distinguish these candidates.
            self.assertEqual(len(set(score(no_pairs, v) for _, v in prep[1])), 1)

    def test_fixture_shapes(self):
        for a, b in (("train", "dev"), ("train", "test"), ("dev", "test")):
            self.assertFalse(set(FAMILIES[a]) & set(FAMILIES[b]))
            self.assertFalse(set(TASKS[a]) & set(TASKS[b]))
        rows = list(fixture("train", Random(25), 4))
        self.assertEqual({r["task"]["objective"] for r in rows}, {"quality", "price", "balanced"})
        self.assertTrue(all(c["actual"]["input"] == .5 for r in rows for c in r["candidates"]))
        orders = [tuple(c["id"] for c in r["candidates"]) for r in rows]
        self.assertEqual(len({frozenset(order) for order in orders}), 1)
        self.assertGreater(len(set(orders)), 1)


if __name__ == "__main__":
    unittest.main()
