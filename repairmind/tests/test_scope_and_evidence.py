"""A fix must match the install method and be backed by the host's own output."""
import unittest

from repairmind.diagnose import _evidence_corroborates, _product_seen, diagnose
from repairmind.retriever import _context_score

SIGNALS = ["matched error signature(s): nginx, systemctl status nginx"]


class EvidenceTests(unittest.TestCase):
    def test_our_own_command_and_the_product_name_prove_nothing(self):
        evidence = [{"command": "systemctl status nginx", "stdout": "", "stderr": "nginx: [emerg] bind() failed"}]
        self.assertFalse(_evidence_corroborates(SIGNALS, evidence, ["nginx"]))

    def test_an_error_in_the_output_still_counts(self):
        signals = ["matched error signature(s): address already in use"]
        evidence = [{"command": "x", "stdout": "", "stderr": "Address already in use"}]
        self.assertTrue(_evidence_corroborates(signals, evidence, ["nginx"]))


class AutomaticFixTests(unittest.TestCase):
    def test_a_product_fix_needs_a_sign_of_the_product(self):
        entry = {"software": ["tomcat"]}
        self.assertFalse(_product_seen(entry, "/etc/sudoers.d/x: syntax error"))
        self.assertTrue(_product_seen(entry, "Tomcat: syntax error"))
        self.assertTrue(_product_seen(entry, "syntax error", "tomcat"))
        self.assertTrue(_product_seen({}, "syntax error"))

    def test_a_weak_match_is_only_a_hint(self):
        evidence = [{"command": "sensorctl status", "stdout": "", "stderr": "checksum mismatch", "exit_code": 1}]
        result = diagnose("Sensor firmware checksum mismatch", evidence, os="linux", context={"stage": "validation"})
        self.assertLess(result["confidence"], 0.62)


class MethodScopeTests(unittest.TestCase):
    ENTRY = {"id": "x", "method": ["kubespray"]}

    def test_method_fix_is_held_back_only_without_any_sign_of_the_method(self):
        self.assertLess(_context_score(self.ENTRY, {}, "permission denied")[0], 0)
        self.assertEqual(_context_score(self.ENTRY, {}, "kubespray failed")[0], 0)
        self.assertGreater(_context_score(self.ENTRY, {"method": "kubespray"}, "")[0], 0)

    def test_plain_ssh_error_is_not_blamed_on_kubespray(self):
        evidence = [{"command": "ssh a@b", "stdout": "", "stderr": "Host key verification failed.", "exit_code": 1}]
        result = diagnose("Host key verification failed", evidence, os="linux", context={"stage": "connection"})
        self.assertEqual(result["matched_id"], "host-key-verification-failed")


if __name__ == "__main__":
    unittest.main()
