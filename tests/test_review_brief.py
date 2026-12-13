import unittest

from scripts.review_brief import render


class ReviewBriefTests(unittest.TestCase):
    def test_evidence_is_bounded_and_private_fields_are_ignored(self):
        task = {
            "title": "SENSITIVE",
            "checks": {"status":"failed","failed":1,"passed":0,"skipped":2,"evidence":{
                "checks":[{"id":"layout","ok":False,"summary":"offset 10px","command":"SENSITIVE"}],
                "artifacts":["evidence/layout.json","../SENSITIVE"],
            }},
            "usage":{"codex":{"available":True,"input":0,"cached":100,"output":8,"calls":1}},
            "warnings":["a"*200]*20,
        }
        report = render("T-TEST", {"tasks":{"T-TEST":task}})
        self.assertIn("offset 10px", report)
        self.assertIn("evidence/layout.json", report)
        self.assertIn("未缓存输入 0", report)
        self.assertIn("dsh · 暂无可归属用量", report)
        self.assertNotIn("SENSITIVE", report)
        self.assertLess(len(report), 800)

    def test_missing_task_does_not_imply_a_pass(self):
        with self.assertRaises(ValueError):
            render("T-TEST", {"tasks":{}})
        result = render("T-TEST", {"tasks":{"T-TEST":{"status":"done"}}})
        self.assertIn("通过 —", result)
        self.assertNotIn("passed", result)
