"""KB v1 schema and extension-point tests.

These ensure curated KB entries remain loadable, validated, and safe by
contract. They act as "plugin/extension" tests for adding new KB files/entries.
"""
import glob
import json
import os
import unittest

from app.kb_loader import KBValidationError, load_knowledge_base, validate_entry
from app.knowledge_base import KNOWLEDGE_BASE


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
