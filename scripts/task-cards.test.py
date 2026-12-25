import concurrent.futures
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest


CLI = Path(__file__).with_name("task-cards.py")


class TaskCardsTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.workspace = Path(temporary.name)
        self.directory = self.workspace / "task-cards"
        self.card = {
            "schema_version": 1,
            "id": "research-ui.v1",
            "title": "对比三个界面方案",
            "objective": "选择适合两个项目的方案",
            "acceptance_criteria": ["附证据并说明取舍"],
            "status": "draft",
            "project_ids": ["console", "platform"],
            "depends_on": ["collect-evidence"],
            "revision": 1,
            "parent_id": None,
            "priority": "P2",
            "handoff": {"remaining": ["请负责人评审"], "extra": {"version": 2}},
        }

    def cli(self, *args, payload=None):
        if isinstance(payload, dict):
            payload = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        command = [sys.executable, str(CLI), "--directory", str(self.directory), *args]
        return subprocess.run(command, input=payload, capture_output=True, timeout=8)

    def receipt(self, process):
        self.assertEqual(process.returncode, 0, process.stderr.decode("utf-8"))
        return json.loads(process.stdout)

    def test_create_get_list_and_preserve_extensions(self):
        self.assertEqual(self.receipt(self.cli("list")), [])
        self.assertFalse(self.directory.exists())
        path = self.workspace / "source.json"
        payload = json.dumps(self.card, indent=2, ensure_ascii=False).encode("utf-8") + b"\n"
        path.write_bytes(payload)
        created = self.receipt(self.cli("create", str(path)))
        expected_etag = "sha256:" + hashlib.sha256(payload).hexdigest()
        self.assertEqual(created, {"card": self.card, "etag": expected_etag})
        self.assertEqual((self.directory / "research-ui.v1.json").read_bytes(), payload)
        self.assertEqual(self.receipt(self.cli("get", self.card["id"])), created)
        self.assertEqual(self.receipt(self.cli("list")), [self.card["id"]])
        duplicate = self.cli("create", "-", payload=dict(self.card, title="不同版本"))
        self.assertEqual(duplicate.returncode, 3, duplicate.stderr)
        self.assertEqual(self.receipt(self.cli("get", self.card["id"])), created)

    def test_replace_requires_current_etag_and_whole_document(self):
        before = self.receipt(self.cli("create", "-", payload=self.card))
        card_id = self.card["id"]
        proposed = dict(self.card, status="ready")
        del proposed["handoff"]
        bad_id = dict(proposed, id="another-task")
        mismatch = self.cli("replace", card_id, "-", "--if-match", before["etag"], payload=bad_id)
        self.assertEqual(mismatch.returncode, 1, mismatch.stderr)
        self.assertEqual(self.receipt(self.cli("get", card_id)), before)
        no_token = self.cli("replace", card_id, "-", payload=proposed)
        self.assertEqual(no_token.returncode, 2, no_token.stderr)
        after = self.receipt(self.cli("replace", card_id, "-", "--if-match", before["etag"], payload=proposed))
        self.assertEqual(after["card"], proposed)
        self.assertNotEqual(before["etag"], after["etag"])
        stale = self.cli("replace", card_id, "-", "--if-match", before["etag"], payload=self.card)
        self.assertEqual(stale.returncode, 3, stale.stderr)
        self.assertEqual(self.receipt(self.cli("get", card_id)), after)

    def test_missing_cards_are_distinct_from_invalid_existing_cards(self):
        card_id = self.card["id"]
        self.assertEqual(self.cli("get", card_id).returncode, 4)
        missing = self.cli("replace", card_id, "-", "--if-match", "sha256:" + "0" * 64, payload=self.card)
        self.assertEqual(missing.returncode, 4, missing.stderr)
        path = self.directory / f"{card_id}.json"
        original = json.dumps(dict(self.card, id="different-card"))
        path.write_text(original, encoding="utf-8")
        self.assertEqual(self.cli("get", card_id).returncode, 1)
        overwrite = self.cli("create", "-", payload=self.card)
        self.assertEqual(overwrite.returncode, 3, overwrite.stderr)
        self.assertEqual(path.read_text(encoding="utf-8"), original)

    def test_rejects_invalid_core_fields_and_unsafe_ids_without_writing(self):
        invalid_fields = {
            "schema_version": [True, 1.0, 2],
            "id": ["../escape", ".hidden", "ç", "card/child", "a" * 129],
            "title": ["\u2003", 123],
            "objective": [None, "\t"],
            "acceptance_criteria": [[], [""], [False], "done"],
            "project_ids": [None, ["../project"]],
            "depends_on": [{}, ["-unsafe"]],
            "parent_id": ["", ["parent"]],
            "status": ["done", {}],
            "priority": [None, "P5"],
        }
        for field, values in invalid_fields.items():
            for value in values:
                with self.subTest(field=field, value=value):
                    result = self.cli("create", "-", payload=dict(self.card, **{field: value}))
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn(field.encode(), result.stderr)
        self.assertEqual(self.cli("get", "../escape").returncode, 2)
        self.assertFalse(self.directory.exists())

    def test_rejects_invalid_json_and_enforces_budgets(self):
        prefix = json.dumps(self.card).encode("utf-8")[:-1]
        depth = b"[" * 32 + b"null" + b"]" * 32
        cases = [
            (prefix + b', "extension": {"x": 1, "x": 2}}', b"duplicate"),
            (prefix + b', "extension": "\\ud800"}', b"Unicode"),
            (prefix + b', "extension": NaN}', b"finite"),
            (prefix + b', "extension": 1e999}', b"finite"),
            (prefix + b', "extension": "\xff"}', b"UTF-8"),
            (prefix + b', "extension": ' + depth + b"}", b"depth"),
            (dict(self.card, extension=[None] * 16_384), b"values"),
            (b" " * (256 * 1024 + 1), b"bytes"),
        ]
        for payload, message in cases:
            with self.subTest(message=message):
                result = self.cli("create", "-", payload=payload)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn(message, result.stderr)
        self.assertFalse(self.directory.exists())
        exact_limit = prefix + b"}" + b" " * (256 * 1024 - len(prefix) - 1)
        self.assertEqual(self.receipt(self.cli("create", "-", payload=exact_limit))["card"], self.card)

    def test_competing_creates_and_replaces_cannot_clobber_each_other(self):
        def race(*args):
            contenders = 4
            start = threading.Barrier(contenders, timeout=5)

            def attempt(index):
                start.wait()
                return self.cli(*args, payload=dict(self.card, title=f"候选 {index}"))

            with concurrent.futures.ThreadPoolExecutor(max_workers=contenders) as pool:
                results = list(pool.map(attempt, range(contenders)))
            self.assertEqual(sorted(result.returncode for result in results), [0, 3, 3, 3],
                             [result.stderr for result in results])
            winner = self.receipt(next(result for result in results if result.returncode == 0))
            self.assertEqual(self.receipt(self.cli("get", self.card["id"])), winner)
            return winner

        before = race("create", "-")
        # Every proposed replacement differs from the starting document.
        self.card["status"] = "ready"
        after = race("replace", self.card["id"], "-", "--if-match", before["etag"])
        self.assertEqual(after["card"]["status"], "ready")


if __name__ == "__main__":
    unittest.main()
