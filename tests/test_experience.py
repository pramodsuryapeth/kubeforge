"""Experience memory: learning from failed and successful fix attempts."""
import os
import tempfile
import unittest

_TMP_DIR = tempfile.mkdtemp(prefix="kubeforge-ai-experience-test-")
os.environ["EXPERIENCE_PATH"] = os.path.join(_TMP_DIR, "experience.json")
os.environ.setdefault("LOCAL_MODEL_ENABLED", "false")

from repairmind import cases, experience, local_model  # noqa: E402
from repairmind.diagnose import diagnose  # noqa: E402

SWAP_FAILURE = "Swap is enabled on the node; kubelet fails swap check"
SWAP_EVIDENCE = [{
    "command": "swapon --show",
    "stdout": "NAME TYPE SIZE USED PRIO\n/swap.img file 2G 0B -2",
    "stderr": "",
    "exit_code": 0,
}]
SWAP_COMMANDS = ["swapoff -a", "sed -i '/ swap / s/^/#/' /etc/fstab"]
CONTEXT = {"os": "linux", "method": "kubeadm", "cni": "calico"}


def _diagnose(**extra):
    return diagnose(
        SWAP_FAILURE, SWAP_EVIDENCE, os="linux", suggested_issue_key="swap-enabled",
        context={"method": "kubeadm", "cni": "calico", "stage": "preflight"}, **extra,
    )


class ExperienceTests(unittest.TestCase):
    def setUp(self):
        self._model = local_model.ENABLED
        local_model.ENABLED = False
        experience.reset_for_tests(os.path.join(_TMP_DIR, "experience.json"))
        cases.reset_for_tests(os.path.join(_TMP_DIR, "cases.json"), enabled=True)

    def tearDown(self):
        local_model.ENABLED = self._model
        experience.reset_for_tests(os.path.join(_TMP_DIR, "experience.json"))
        cases.reset_for_tests(os.path.join(_TMP_DIR, "empty.json"), enabled=False)

    def test_volatile_detail_does_not_split_the_same_error(self):
        first = experience.normalize_signature(
            "pod coredns-5d78c9869d-x7k2p failed: dial tcp 10.96.0.10:53: i/o timeout after 30s")
        second = experience.normalize_signature(
            "pod coredns-7f9c544f75-q8w2z failed: dial tcp 10.43.0.10:53: i/o timeout after 5s")
        self.assertEqual(first, second)
        self.assertIn("kube-proxy", experience.normalize_signature("kube-proxy not ready"))

    def test_failures_are_remembered_per_error_and_context(self):
        for _ in range(2):
            experience.record(SWAP_FAILURE, CONTEXT, kb_id="swap-enabled", commands=SWAP_COMMANDS, success=False)
        record = experience.lookup(SWAP_FAILURE, CONTEXT, kb_id="swap-enabled", commands=SWAP_COMMANDS)
        self.assertTrue(record["failed_out"])
        self.assertFalse(record["proven"])
        # The same fix is untouched for a different deployment context.
        self.assertIsNone(experience.lookup(SWAP_FAILURE, {**CONTEXT, "method": "rke2"},
                                            kb_id="swap-enabled", commands=SWAP_COMMANDS))

    def test_a_fix_that_failed_out_is_not_offered_again(self):
        baseline = _diagnose()
        self.assertEqual(baseline["matched_id"], "swap-enabled")
        commands = [s["command"] for s in baseline["remediation_plan"] if s.get("command")]
        signature = baseline["experience"]["signature"]
        for _ in range(2):
            experience.record(signature, CONTEXT, kb_id="swap-enabled", commands=commands, success=False)

        retried = _diagnose()
        self.assertNotEqual(retried["matched_id"], "swap-enabled")
        self.assertTrue(any("skipped swap-enabled" in s for s in retried["signals"]))

    def test_ids_and_commands_tried_in_this_run_are_skipped(self):
        excluded = _diagnose(exclude_ids=["swap-enabled"])
        self.assertNotEqual(excluded["matched_id"], "swap-enabled")
        baseline = _diagnose()
        commands = [s["command"] for s in baseline["remediation_plan"] if s.get("command")]
        failed = _diagnose(failed_commands=commands)
        self.assertNotEqual(failed["matched_id"], "swap-enabled")

    def test_skipped_exact_fix_does_not_fall_through_to_an_unrelated_entry(self):
        # RKE2 run 2026-12-12: the sysctl check's own playbook was already tried,
        # and a stray "kubectl: command not found" line made the AI offer
        # "apt-get install kubectl" for a kernel setting.
        failure = "net.bridge.bridge-nf-call-iptables = 1 — check failed on master-01 (192.168.1.59)"
        evidence = [
            {"command": "cat /proc/sys/net/bridge/bridge-nf-call-iptables", "stdout": "0", "stderr": "", "exit_code": 0},
            {"command": "kubectl version --client", "stdout": "", "stderr": "bash: kubectl: command not found", "exit_code": 127},
        ]
        kwargs = dict(os="linux", suggested_issue_key="sysctl-bridge-nf-call-iptables",
                      context={"method": "RKE2", "cni": "Calico", "stage": "preflight"})
        self.assertEqual(diagnose(failure, evidence, **kwargs)["matched_id"], "sysctl-bridge-nf-call-iptables")
        retried = diagnose(failure, evidence, exclude_ids=["sysctl-bridge-nf-call-iptables"], **kwargs)
        self.assertTrue(retried["abstained"])
        self.assertIsNone(retried["matched_id"])
        commands = [s.get("command") for s in retried["remediation_plan"] if s.get("command")]
        self.assertEqual(commands, [])
        self.assertTrue(any("already tried" in s for s in retried["signals"]))

    def test_success_on_several_hosts_makes_a_fix_proven(self):
        baseline = _diagnose()
        commands = [s["command"] for s in baseline["remediation_plan"] if s.get("command")]
        signature = baseline["experience"]["signature"]
        experience.record(signature, CONTEXT, kb_id="swap-enabled", commands=commands, success=True, host="h1")
        self.assertFalse(_diagnose().get("proven"))  # one host is not enough
        experience.record(signature, CONTEXT, kb_id="swap-enabled", commands=commands, success=True, host="h2")

        proven = _diagnose()
        self.assertTrue(proven["proven"])
        self.assertGreaterEqual(proven["confidence"], 0.85)
        self.assertEqual(proven["experience"]["track_record"]["hosts"], 2)

    def test_one_recent_failure_withdraws_proven_status(self):
        for host in ("h1", "h2"):
            experience.record(SWAP_FAILURE, CONTEXT, commands=SWAP_COMMANDS, success=True, host=host)
        experience.record(SWAP_FAILURE, CONTEXT, commands=SWAP_COMMANDS, success=False)
        self.assertFalse(experience.lookup(SWAP_FAILURE, CONTEXT, commands=SWAP_COMMANDS)["proven"])

    def test_approval_counts_only_when_the_approved_fix_worked(self):
        experience.record(SWAP_FAILURE, CONTEXT, commands=SWAP_COMMANDS, success=False, human_approved=True)
        self.assertFalse(experience.lookup(SWAP_FAILURE, CONTEXT, commands=SWAP_COMMANDS)["human_approved"])
        experience.record(SWAP_FAILURE, CONTEXT, commands=SWAP_COMMANDS, success=True, human_approved=True, host="h1")
        self.assertTrue(experience.lookup(SWAP_FAILURE, CONTEXT, commands=SWAP_COMMANDS)["human_approved"])

    def test_human_approved_proven_case_no_longer_needs_approval(self):
        signature = "E: The repository 'file:/cdrom jammy Release' does not have a Release file"
        commands = ["sed -i '\\|file:///cdrom|s|^|# disabled by KubeForge: |' /etc/apt/sources.list"]
        cases.record_case({
            "signature": signature, "failure": signature,
            "root_cause": "An install-media apt source is active",
            "risk_level": "medium", "context": {"os": "linux", "software": "tomcat"},
            "commands": commands,
        }, success=True)
        evidence = [{"command": "apt-get update", "stdout": "", "stderr": signature, "exit_code": 100}]
        run = lambda: diagnose(signature, evidence, os="linux", signatures=[signature],  # noqa: E731
                               context={"software": "tomcat", "stage": "install:tomcat"})

        first = run()
        self.assertTrue(first["matched_id"].startswith("case-"), first["matched_id"])
        step = next(s for s in first["remediation_plan"] if s.get("command"))
        self.assertTrue(step["dynamic"])  # untrusted until proven: backend asks a human

        ctx = {"os": "linux", "software": "tomcat"}
        for host in ("h1", "h2"):
            experience.record(first["experience"]["signature"], ctx, kb_id=first["matched_id"],
                              commands=commands, success=True, host=host, human_approved=True)
        learned = run()
        self.assertTrue(learned["proven"])
        step = next(s for s in learned["remediation_plan"] if s.get("command"))
        self.assertFalse(step["dynamic"])
        self.assertTrue(step["learned"])


if __name__ == "__main__":
    unittest.main()
