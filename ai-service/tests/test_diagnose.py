import os
import tempfile
import unittest
from unittest.mock import patch

# Keep outcome feedback isolated from the running service's real store.
_TMP_DIR = tempfile.mkdtemp(prefix="kubeforge-ai-test-")
os.environ["OUTCOMES_PATH"] = os.path.join(_TMP_DIR, "outcomes.json")
# Tests exercise the planner by patching it; never call a real local model.
os.environ["LOCAL_MODEL_ENABLED"] = "false"

from app import outcomes
from app.diagnose import MIN_AUTO_CONFIDENCE, diagnose
from app.retriever import retrieve


TRANSIENT_EVIDENCE = [{
    "command": "TestInstall.sh",
    "stdout": "",
    "stderr": "ERROR: WildFly download failed. curl: (28) Connection timed out",
    "exit_code": 1,
}]


class DiagnoseTests(unittest.TestCase):
    def setUp(self):
        if os.path.exists(outcomes._STORE_PATH):
            os.remove(outcomes._STORE_PATH)

    def test_canonical_issue_key_selects_the_exact_knowledge_entry(self):
        result = diagnose(
            "Swap disabled — check failed on k8s-worker-01",
            [{"command": "free -h", "stdout": "Swap: 2097148 0 2097148", "stderr": "", "exit_code": 0}],
            issue_key="swap-enabled",
            issue_label="Swap disabled",
        )
        self.assertEqual(result["matched_id"], "swap-enabled")
        self.assertGreaterEqual(result["confidence"], MIN_AUTO_CONFIDENCE)
        self.assertEqual(result["risk_level"], "low")
        self.assertTrue(any("exact issue-key" in s for s in result["signals"]))
        self.assertTrue(any(s["action"] == "disable_swap" for s in result["remediation_plan"]))

    def test_os_filter_never_suggests_a_linux_fix_on_windows(self):
        result = diagnose(
            "check failed",
            [{"command": "free -h", "stdout": "Swap: 1 0 1", "stderr": "", "exit_code": 0}],
            os="windows",
            issue_key="swap-enabled",
        )
        self.assertNotEqual(result["matched_id"], "swap-enabled")

    def test_unknown_failure_falls_back_to_manual_review(self):
        result = diagnose(
            "purple flux capacitor meltdown",
            [{"command": "echo ok", "stdout": "ok", "stderr": "", "exit_code": 0}],
        )
        self.assertIsNone(result["matched_id"])
        self.assertEqual(result["risk_level"], "medium")
        self.assertEqual(result["remediation_plan"][0]["action"], "manual_review")
        self.assertIsNone(result["remediation_plan"][0]["command"])

    def test_distinctive_error_signature_matches_the_right_entry(self):
        result = diagnose(
            "Test software install failed with exit code 1",
            [{"command": "TestInstall.sh", "stdout": "", "stderr": "ERROR: Port 8085 is already in use by another process.", "exit_code": 1}],
        )
        self.assertEqual(result["matched_id"], "inst-port-in-use")
        self.assertEqual(result["risk_level"], "high")

    def test_windows_port_conflict_stays_manual_and_never_unblocks_scripts(self):
        """A port held by another service must ask for a new port, not run a fix."""
        evidence = [{
            "command": "NginxInstallation.ps1",
            "stdout": "ERROR: TCP port 80 is already in use by PID 4.",
            "stderr": "",
            "exit_code": 1,
        }]
        result = diagnose(
            "NGINX install script failed with exit code 1",
            evidence,
            os="windows",
            issue_key="inst-port-in-use",
            signatures=["TCP port 80 is already in use by PID 4."],
            suggested_issue_key="inst-port-in-use",
            context={"os": "windows", "software": "nginx", "stage": "install:nginx"},
        )
        self.assertEqual(result["matched_id"], "inst-port-in-use")
        self.assertTrue(result["remediation_plan"])
        self.assertTrue(all(not step.get("command") for step in result["remediation_plan"]))
        self.assertIn("port", result["remediation_plan"][0]["description"].lower())

        # Even a dishonest local-model plan may not bolt an executable step from
        # another playbook onto a manual-only port-conflict match.
        with patch(
            "app.diagnose.local_model.plan",
            return_value={
                "confidence": 0.9,
                "steps": [
                    {"source_id": "inst-port-in-use", "step_index": 0},
                    {"source_id": "win-script-downloaded-not-executed", "step_index": 0},
                ],
            },
        ):
            result = diagnose(
                "NGINX install failed", evidence, os="windows",
                issue_key="inst-port-in-use", suggested_issue_key="inst-port-in-use",
                context={"os": "windows", "software": "nginx"},
            )
        self.assertEqual(result["matched_id"], "inst-port-in-use")
        self.assertTrue(all(not step.get("command") for step in result["remediation_plan"]))

    def test_existing_software_stays_manual_instead_of_becoming_a_port_fix(self):
        """'Already installed' is a stop decision, not a failure to repair."""
        evidence = [{
            "command": "NginxInstallation.sh",
            "stdout": "",
            "stderr": "ERROR: KF_ALREADY_INSTALLED: NGINX is already installed/present on this VM. KubeForge stopped.",
            "exit_code": 1,
        }]
        result = diagnose(
            "NGINX install stopped: KF_ALREADY_INSTALLED: NGINX is already installed/present on this VM",
            evidence,
            os="linux",
            issue_key="inst-software-already-installed",
            signatures=["KF_ALREADY_INSTALLED: NGINX is already installed/present on this VM"],
            suggested_issue_key="inst-software-already-installed",
            context={"software": "nginx", "stage": "install:nginx"},
        )
        self.assertEqual(result["matched_id"], "inst-software-already-installed")
        self.assertTrue(all(not step.get("command") for step in result["remediation_plan"]))
        self.assertIn("uninstall", result["remediation_plan"][0]["description"].lower())
        self.assertNotEqual(result["matched_id"], "nginx-port-conflict")

        # A local model may not turn an existing installation into a takeover.
        with patch(
            "app.diagnose.local_model.plan",
            return_value={
                "confidence": 0.9,
                "steps": [
                    {"source_id": "inst-software-already-installed", "step_index": 0},
                    {"source_id": "nginx-service-not-started", "step_index": 0},
                ],
            },
        ):
            planned = diagnose(
                "KF_ALREADY_INSTALLED: NGINX is already installed/present",
                evidence,
                os="linux",
                issue_key="inst-software-already-installed",
                suggested_issue_key="inst-software-already-installed",
            )
        self.assertEqual(planned["matched_id"], "inst-software-already-installed")
        self.assertTrue(all(not step.get("command") for step in planned["remediation_plan"]))

    def test_verified_failures_demote_a_repeatedly_failing_fix(self):
        before = diagnose("Install failed: WildFly download failed", TRANSIENT_EVIDENCE)
        self.assertIn(before["matched_id"], {"inst-download-failed", "wildfly-artifact-download-failed"})
        demoted_id = before["matched_id"]

        for _ in range(6):
            outcomes.record_outcome(demoted_id, False)

        after = diagnose("Install failed: WildFly download failed", TRANSIENT_EVIDENCE)
        self.assertNotEqual(after["matched_id"], demoted_id)
        self.assertLess(outcomes.success_rate(demoted_id), 0.25)

    def test_investigator_signature_selects_a_windows_kerberos_playbook(self):
        result = diagnose(
            "Domain controller script failed",
            [{"command": "KerberosDC.ps1", "stdout": "", "stderr": "Import-Module ADDSDeployment: the specified module was not loaded", "exit_code": 1}],
            os="windows",
            signatures=["Import-Module ADDSDeployment: the specified module was not loaded"],
            suggested_issue_key="kerberos-dc-ad-module-missing",
        )
        self.assertEqual(result["matched_id"], "kerberos-dc-ad-module-missing")
        self.assertTrue(any("investigator supplied" in s for s in result["signals"]))
        self.assertTrue(any(s["action"] == "install_ad_tools" for s in result["remediation_plan"]))

    def test_rke2_and_kubespray_keys_resolve_to_distribution_playbooks(self):
        rke2 = diagnose(
            "RKE2 server failed to start",
            [{"command": "systemctl status rke2-server", "stdout": "rke2-server.service failed", "stderr": "", "exit_code": 3}],
            issue_key="rke2-service-not-running",
            suggested_issue_key="rke2-service-not-running",
        )
        self.assertEqual(rke2["matched_id"], "rke2-service-not-running")
        self.assertEqual(rke2["risk_level"], "high")

        kubespray = diagnose(
            "Kubespray CNI deployment failed",
            [{"command": "kubectl -n kube-system get pods", "stdout": "calico-node CrashLoopBackOff", "stderr": "", "exit_code": 1}],
            issue_key="kubespray-cni-deploy-failed",
            suggested_issue_key="kubespray-cni-deploy-failed",
        )
        self.assertEqual(kubespray["matched_id"], "kubespray-cni-deploy-failed")
        self.assertEqual(kubespray["risk_level"], "high")

    def test_kubeadm_cni_and_cidr_keys_resolve_to_explicit_playbooks(self):
        cni = diagnose(
            "kubeadm Canal installation failed",
            [{"command": "kubectl create -f custom-resources.yaml", "stdout": "", "stderr": "tigera-operator not ready", "exit_code": 1}],
            issue_key="kubeadm-cni-install-failed",
            suggested_issue_key="kubeadm-cni-install-failed",
        )
        self.assertEqual(cni["matched_id"], "kubeadm-cni-install-failed")
        self.assertEqual(cni["risk_level"], "high")

        cidr = diagnose(
            "CNI pod CIDR mismatch after Kubespray install",
            [{"command": "cat /etc/cni/net.d/10-calico.conflist", "stdout": "ipam 192.168.0.0/16", "stderr": "", "exit_code": 0}],
            issue_key="cni-cidr-mismatch",
            suggested_issue_key="cni-cidr-mismatch",
        )
        self.assertEqual(cidr["matched_id"], "cni-cidr-mismatch")
        self.assertEqual(cidr["risk_level"], "high")

    def test_post_install_validation_keys_resolve_to_explicit_playbooks(self):
        keys = (
            "cluster-control-plane-unreachable",
            "cluster-kubeconfig-missing",
            "cluster-service-not-running",
            "cluster-node-not-ready",
            "cluster-coredns-not-ready",
            "cluster-cni-not-ready",
            "cluster-pod-not-healthy",
            "cluster-service-networking-failed",
            "cluster-validation-failed",
        )
        for key in keys:
            with self.subTest(key=key):
                result = diagnose(
                    f"Cluster validation failed: {key}",
                    [{"command": "kubectl get nodes", "stdout": "NotReady", "stderr": "", "exit_code": 1}],
                    issue_key=key,
                    suggested_issue_key=key,
                )
                self.assertEqual(result["matched_id"], key)
                self.assertEqual(result["risk_level"], "high")
                self.assertIsNone(result["remediation_plan"][0]["command"])

    def test_retriever_exposes_scores_and_signals(self):
        hits = retrieve(
            "linux swap-enabled free -h Swap: 2097148",
            top_k=3,
            os="linux",
            preferred_id="swap-enabled",
        )
        self.assertTrue(hits)
        self.assertEqual(hits[0].entry["id"], "swap-enabled")
        self.assertGreater(hits[0].score, 0)
        self.assertTrue(hits[0].exact_key)

    def test_local_model_can_only_compose_retrieved_steps(self):
        plan = {
            "root_cause": "swap and forwarding are both misconfigured",
            "explanation": "both playbooks are needed",
            "steps": [
                {"source_id": "swap-enabled", "step_index": 0},
                {"source_id": "sysctl-ip-forward", "step_index": 0},
            ],
            "confidence": 0.95,
            "manual_review": False,
        }
        with patch("app.diagnose.local_model.plan", return_value=plan):
            result = diagnose(
                "swap enabled and net.ipv4.ip_forward is 0",
                [{"command": "sysctl net.ipv4.ip_forward", "stdout": "net.ipv4.ip_forward = 0", "stderr": "", "exit_code": 0}],
                issue_key="swap-enabled",
            )
        self.assertEqual(result["planner"], "local-model")
        commands = [step["command"] for step in result["remediation_plan"]]
        self.assertEqual(commands[0], "swapoff -a")
        self.assertTrue(commands[1].startswith("bash -c 'echo net.ipv4.ip_forward=1"))
        self.assertEqual(result["matched_ids"][:2], ["swap-enabled", "sysctl-ip-forward"])

    def test_local_model_cannot_invent_a_source_or_command(self):
        plan = {
            "root_cause": "made up",
            "explanation": "made up",
            "steps": [{"source_id": "delete-everything", "step_index": 0}],
            "confidence": 0.99,
            "manual_review": False,
        }
        with patch("app.diagnose.local_model.plan", return_value=plan):
            result = diagnose(
                "Swap enabled — check failed",
                [{"command": "free -h", "stdout": "Swap: 1 0 1", "stderr": "", "exit_code": 0}],
                issue_key="swap-enabled",
            )
        self.assertEqual(result["planner"], "retrieval")
        self.assertEqual(result["remediation_plan"][0]["command"], "swapoff -a")

    def test_local_model_never_lowers_risk_or_breaks_confidence_ceiling(self):
        evidence = [{
            "command": "TestInstall.sh",
            "stdout": "",
            "stderr": "ERROR: Port 8085 is already in use by another process.",
            "exit_code": 1,
        }]
        with patch("app.diagnose.local_model.plan", return_value=None):
            base = diagnose("Install failed", evidence, suggested_issue_key="inst-port-in-use")
        plan = {
            "root_cause": "port conflict",
            "explanation": "port conflict",
            "steps": [{"source_id": "inst-port-in-use", "step_index": 0}],
            "confidence": 1.0,
            "manual_review": False,
        }
        with patch("app.diagnose.local_model.plan", return_value=plan):
            result = diagnose("Install failed", evidence, suggested_issue_key="inst-port-in-use")
        self.assertEqual(result["risk_level"], "high")
        self.assertLessEqual(result["confidence"], round(min(1.0, base["confidence"] + 0.15), 2))

    def test_local_model_manual_review_is_respected(self):
        plan = {"manual_review": True, "steps": [], "confidence": 0.9}
        with patch("app.diagnose.local_model.plan", return_value=plan):
            result = diagnose(
                "Swap enabled — check failed",
                [{"command": "free -h", "stdout": "Swap: 1 0 1", "stderr": "", "exit_code": 0}],
                issue_key="swap-enabled",
            )
        self.assertEqual(result["planner"], "local-model")
        self.assertEqual(result["remediation_plan"][0]["action"], "manual_review")
        self.assertIsNone(result["remediation_plan"][0]["command"])


if __name__ == "__main__":
    unittest.main()
