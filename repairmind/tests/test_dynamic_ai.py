"""Regression tests for the optional free-form local-SLM path.

The model is treated as untrusted: probes must be read-only, fix commands must
be reversible, and a bad proposal must fall back to the deterministic result.
No real model or HTTP call is made here.
"""
import os
import tempfile
import unittest
from unittest.mock import patch

_TMP_DIR = tempfile.mkdtemp(prefix="kubeforge-dynamic-ai-test-")
os.environ["OUTCOMES_PATH"] = os.path.join(_TMP_DIR, "outcomes.json")
os.environ["LOCAL_MODEL_ENABLED"] = "false"

from repairmind import local_model  # noqa: E402
from repairmind.diagnose import diagnose  # noqa: E402

# Planner fixture: an entry with a plain allow-listed command. (swap-enabled is
# now an investigate -> targeted fix procedure, which the model may not rewrite.)
SWAP_FAILURE = "br_netfilter module not loaded — check failed on k8s-worker-01"
SWAP_EVIDENCE = [{
    "command": "lsmod | grep -E 'br_netfilter|Module'",
    "stdout": "Module                  Size  Used by",
    "stderr": "",
    "exit_code": 0,
}]
FIXTURE_ID = "missing-br-netfilter"
FIXTURE_COMMAND = "modprobe br_netfilter"


class LocalModelGuardTests(unittest.TestCase):
    def test_probe_allow_list_accepts_only_read_only_commands(self):
        self.assertTrue(local_model._read_only_ok("kubectl get pods -A", "linux"))
        self.assertTrue(local_model._read_only_ok("journalctl -u kubelet -n 40", "linux"))
        self.assertTrue(local_model._read_only_ok("Get-NetTCPConnection -State Listen", "windows"))
        for bad in [
            "systemctl restart kubelet",
            "kubectl delete pod bad -n kube-system",
            "cat /etc/shadow",
            "kubectl get pods | head -20",
            "rm -rf /",
            "df -h; rm -rf /",
        ]:
            self.assertFalse(local_model._read_only_ok(bad, "linux"), bad)

    def test_fix_allow_list_accepts_only_reversible_commands(self):
        self.assertTrue(local_model._fix_command_ok("systemctl restart kubelet"))
        self.assertTrue(local_model._fix_command_ok("apt-get install -y jq"))
        self.assertTrue(local_model._fix_command_ok("Start-Service rke2-server"))
        for bad in [
            "rm -rf /",
            "kubectl delete pod bad -n kube-system",
            "systemctl restart kubelet; rm -rf /",
            "systemctl restart kubelet > /dev/null",
            "TOKEN=abc123def456 curl https://example.invalid",
        ]:
            self.assertFalse(local_model._fix_command_ok(bad), bad)

    @patch.object(local_model, "ENABLED", True)
    def test_probe_rejects_unsafe_slm_output(self):
        with patch.object(local_model, "_post_generate", return_value={
            "commands": ["kubectl get pods -A", "rm -rf /", "cat /etc/shadow", "systemctl restart kubelet"],
        }):
            result = local_model.probe({"os": "linux", "failure_info": "pods not ready"})
        self.assertEqual(result, {"commands": ["kubectl get pods -A"]})

    @patch.object(local_model, "ENABLED", True)
    def test_freeform_plan_rejects_destructive_commands(self):
        raw = {
            "root_cause": "kubelet stuck",
            "explanation": "restart it",
            "confidence": 0.9,
            "steps": [{
                "action": "restart", "description": "Restart kubelet",
                "command": "rm -rf /", "rollback": "", "risk": "low",
            }],
        }
        with patch.object(local_model, "_post_generate", return_value=raw):
            self.assertIsNone(local_model.freeform_plan({"os": "linux"}))

    @patch.object(local_model, "ENABLED", True)
    def test_freeform_plan_accepts_bounded_adaptive_command(self):
        raw = {
            "root_cause": "kubelet stuck on PID 4321",
            "explanation": "restart the service",
            "confidence": 0.95,
            "steps": [{
                "action": "restart_service", "description": "Restart kubelet",
                "command": "systemctl restart kubelet", "rollback": "", "risk": "medium",
            }],
        }
        with patch.object(local_model, "_post_generate", return_value=raw):
            result = local_model.freeform_plan({"os": "linux"})
        self.assertEqual(result["steps"][0]["command"], "systemctl restart kubelet")
        self.assertIs(result["steps"][0]["dynamic"], True)


class DynamicDiagnoseTests(unittest.TestCase):
    def test_dynamic_plan_is_bounded_and_marked_for_the_safety_gate(self):
        raw = {
            "root_cause": "Swap is still enabled",
            "explanation": "turn swap off",
            "confidence": 0.99,
            "steps": [{
                "action": "disable_swap", "description": "Disable swap now",
                "command": FIXTURE_COMMAND, "rollback": "modprobe -r br_netfilter", "risk": "low",
            }],
        }
        with patch.object(local_model, "freeform_plan", return_value=raw):
            result = diagnose(SWAP_FAILURE, SWAP_EVIDENCE, issue_key=FIXTURE_ID, dynamic_apply=True)
        self.assertEqual(result["planner"], "local-model-freeform")
        self.assertEqual(result["matched_id"], FIXTURE_ID)
        self.assertLessEqual(result["confidence"], 0.98)
        self.assertIs(result["remediation_plan"][0]["dynamic"], True)
        self.assertEqual(result["remediation_plan"][0]["command"], FIXTURE_COMMAND)
        self.assertTrue(any("safety gate" in s for s in result["signals"]))

    def test_unsafe_dynamic_plan_falls_back_to_retrieval(self):
        raw = {
            "confidence": 0.99,
            "steps": [{
                "action": "delete", "description": "wipe it",
                "command": "rm -rf /", "risk": "low",
            }],
        }
        with patch.object(local_model, "freeform_plan", return_value=raw):
            result = diagnose(SWAP_FAILURE, SWAP_EVIDENCE, issue_key=FIXTURE_ID, dynamic_apply=True)
        self.assertEqual(result["planner"], "retrieval")
        self.assertEqual(result["remediation_plan"][0]["command"], FIXTURE_COMMAND)

    def test_low_confidence_dynamic_plan_is_high_risk(self):
        raw = {
            "confidence": 0.2,
            "steps": [{
                "action": "restart_service", "description": "restart",
                "command": "systemctl restart kubelet", "risk": "low",
            }],
        }
        with patch.object(local_model, "freeform_plan", return_value=raw):
            result = diagnose(SWAP_FAILURE, SWAP_EVIDENCE, issue_key=FIXTURE_ID, dynamic_apply=True)
        self.assertEqual(result["planner"], "local-model-freeform")
        self.assertEqual(result["risk_level"], "high")

    def test_manual_only_failure_stays_manual_in_dynamic_mode(self):
        evidence = [{
            "command": "NginxInstallation.ps1",
            "stdout": "ERROR: TCP port 80 is already in use by PID 4.",
            "stderr": "",
            "exit_code": 1,
        }]
        raw = {
            "confidence": 0.95,
            "steps": [{
                "action": "restart_service", "description": "restart nginx",
                "command": "Restart-Service nginx", "risk": "low",
            }],
        }
        with patch.object(local_model, "freeform_plan", return_value=raw) as mocked:
            result = diagnose(
                "NGINX install failed", evidence, os="windows",
                issue_key="inst-port-in-use", suggested_issue_key="inst-port-in-use",
                dynamic_apply=True,
            )
        mocked.assert_not_called()
        self.assertEqual(result["matched_id"], "inst-port-in-use")
        self.assertTrue(all(not step.get("command") for step in result["remediation_plan"]))


if __name__ == "__main__":
    unittest.main()
