"""KB v1 schema and extension-point tests.

These ensure curated KB entries remain loadable, validated, and safe by
contract. They act as "plugin/extension" tests for adding new KB files/entries.
"""
import glob
import json
import os
import unittest

from repairmind.kb_loader import KBValidationError, load_knowledge_base, validate_entry
from repairmind.knowledge_base import KNOWLEDGE_BASE


class KbSchemaTests(unittest.TestCase):
    def test_bundled_kb_loads_and_has_unique_ids(self):
        self.assertGreater(len(KNOWLEDGE_BASE), 0)
        ids = [e['id'] for e in KNOWLEDGE_BASE]
        self.assertEqual(len(ids), len(set(ids)))

    def test_all_bundled_entries_validate(self):
        base = os.path.join(os.path.dirname(__file__), '..', 'kb', 'v1')
        for path in sorted(glob.glob(os.path.join(base, '*.json'))):
            data = json.load(open(path))
            entries = data.get('entries', data) if isinstance(data, dict) else data
            for entry in entries:
                normalized = validate_entry(entry, os.path.basename(path))
                self.assertEqual(normalized['id'], entry['id'])
                self.assertIn(normalized['risk_level'], {'low', 'medium', 'high'})
                self.assertTrue(normalized['remediation'])

    def test_destructive_low_risk_rejected(self):
        bad = {
            'id': 'bad-destructive-low',
            'title': 'Bad',
            'keywords': ['bad'],
            'root_cause': 'bad',
            'risk_level': 'low',
            'remediation': [{'action': 'wipe', 'description': 'wipe', 'command': 'rm -rf /'}],
        }
        with self.assertRaises(KBValidationError):
            validate_entry(bad, 'test.json')

    def test_loader_rejects_duplicate_ids(self):
        with tempfile_dir() as root:
            path = os.path.join(root, 'a.json')
            entry = {
                'id': 'dup-entry',
                'title': 'Dup',
                'keywords': ['dup'],
                'root_cause': 'dup',
                'risk_level': 'low',
                'remediation': [{'action': 'x', 'description': 'x', 'command': 'echo ok'}],
            }
            json.dump({'version': 1, 'entries': [entry, dict(entry)]}, open(path, 'w'))
            with self.assertRaises(KBValidationError):
                load_knowledge_base(root=root)


class tempfile_dir:
    def __enter__(self):
        import tempfile
        self.path = tempfile.mkdtemp(prefix='kf-kb-')
        return self.path

    def __exit__(self, exc_type, exc, tb):
        import shutil
        shutil.rmtree(self.path, ignore_errors=True)


if __name__ == '__main__':
    unittest.main()


class ProcedureSchemaTests(unittest.TestCase):
    """investigate -> targeted fix -> verify entries are validated at load time."""

    def _entry(self, **overrides):
        entry = {
            "id": "proc-test", "title": "t", "root_cause": "r", "keywords": ["stale cdrom"],
            "investigate": [{"id": "lines", "command": "grep -Hn cdrom /etc/apt/sources.list || true", "require": True}],
            "target_paths": ["^/etc/apt/sources\\.list$"],
            "remediation": [{"action": "a", "description": "d", "for_each": "lines",
                             "command": "sed -i '{{line}}s|^|# |' {{file}}"}],
            "verify": [{"command": "grep -Hn cdrom /etc/apt/sources.list", "expect": "no_output"}],
        }
        entry.update(overrides)
        return entry

    def test_valid_procedure_keeps_its_fields(self):
        from repairmind.kb_loader import validate_entry
        entry = validate_entry(self._entry(), "test")
        self.assertEqual(entry["investigate"][0]["id"], "lines")
        self.assertEqual(entry["remediation"][0]["for_each"], "lines")
        self.assertEqual(entry["verify"][0]["expect"], "no_output")

    def test_mutating_probe_is_rejected(self):
        from repairmind.kb_loader import KBValidationError, validate_entry
        with self.assertRaises(KBValidationError):
            validate_entry(self._entry(investigate=[{"id": "lines", "command": "sed -i 's/a/b/' /etc/apt/sources.list"}]), "test")

    def test_unknown_probe_reference_is_rejected(self):
        from repairmind.kb_loader import KBValidationError, validate_entry
        with self.assertRaises(KBValidationError):
            validate_entry(self._entry(remediation=[{"action": "a", "description": "d", "for_each": "nope", "command": "true"}]), "test")

    def test_path_placeholder_needs_an_allow_list(self):
        from repairmind.kb_loader import KBValidationError, validate_entry
        with self.assertRaises(KBValidationError):
            validate_entry(self._entry(target_paths=[]), "test")

    def test_cdrom_diagnosis_returns_the_procedure_unchanged_by_the_model(self):
        from repairmind.diagnose import diagnose
        message = "E: The repository 'file:/cdrom jammy Release' does not have a Release file"
        result = diagnose(message, [{"command": "apt-get update", "stdout": "", "stderr": message, "exit_code": 100}],
                          os="linux", suggested_issue_key="inst-apt-cdrom-source", context={"stage": "install:tomcat"})
        self.assertEqual(result["matched_id"], "inst-apt-cdrom-source")
        self.assertEqual({p["id"] for p in result["investigate"]}, {"cdrom_list_entries", "cdrom_deb822_uris"})
        self.assertTrue(any(step.get("for_each") for step in result["remediation_plan"]))
        self.assertTrue(result["verify"])


class ProcedureOverlayTests(unittest.TestCase):
    def test_overlays_turn_static_entries_into_investigated_procedures(self):
        from repairmind.kb_loader import load_knowledge_base
        kb = {entry["id"]: entry for entry in load_knowledge_base()}
        for entry_id in ("swap-enabled", "sysctl-ip-forward", "sysctl-bridge-nf-call-iptables",
                         "time-sync-drift", "containerd-cgroup-driver-mismatch", "win-service-start-failed"):
            self.assertTrue(kb[entry_id].get("investigate"), entry_id)
            self.assertTrue(kb[entry_id].get("verify"), entry_id)
        self.assertNotIn("swapoff -a", [s["command"] for s in kb["swap-enabled"]["remediation"]])

    def test_value_injection_requires_a_value_pattern(self):
        from repairmind.kb_loader import KBValidationError, validate_entry
        entry = {
            "id": "x", "title": "x", "keywords": ["x"], "root_cause": "x", "os": ["linux"], "risk_level": "low",
            "investigate": [{"id": "svc", "description": "d", "command": "echo a", "parse": "lines", "require": True}],
            "remediation": [{"action": "a", "description": "d", "command": "systemctl restart {{value}}", "for_each": "svc"}],
        }
        with self.assertRaises(KBValidationError):
            validate_entry(entry, "test")

    def test_model_planner_cannot_lift_a_step_out_of_a_procedure(self):
        from unittest.mock import patch
        from repairmind.diagnose import diagnose
        plan = {"root_cause": "swap", "steps": [{"source_id": "swap-enabled", "step_index": 0}],
                "confidence": 0.9, "manual_review": False}
        with patch("repairmind.diagnose.local_model.plan", return_value=plan):
            result = diagnose("Swap enabled — check failed",
                              [{"command": "free -h", "stdout": "Swap: 1 0 1", "stderr": "", "exit_code": 0}],
                              issue_key="swap-enabled")
        self.assertEqual(result["matched_id"], "swap-enabled")
        self.assertTrue(result["investigate"])
        self.assertNotEqual(result.get("planner"), "local-model")
