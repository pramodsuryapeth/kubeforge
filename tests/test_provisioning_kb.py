"""Provisioning failures from real kubeadm / Kubespray runs map to the right fix."""
import os
import unittest

os.environ.setdefault("LOCAL_MODEL_ENABLED", "false")

from repairmind import local_model  # noqa: E402
from repairmind.diagnose import diagnose  # noqa: E402

CASES = [
    # (method, failure output, expected entry)
    ("kubeadm", "E: Unable to locate package kubelet\nE: Unable to locate package kubeadm\nE: Unable to locate package kubectl",
     "kubernetes-apt-repo-missing"),
    ("kubeadm", "[ERROR Port-6443]: Port 6443 is in use\n[ERROR FileAvailable--etc-kubernetes-manifests-kube-apiserver.yaml]: "
                "/etc/kubernetes/manifests/kube-apiserver.yaml already exists", "kubeadm-already-initialized"),
    ("kubeadm", "[kubelet-check] It seems like the kubelet isn't running or healthy.\nerror execution phase wait-control-plane: "
                "timed out waiting for the condition", "kubeadm-kubelet-not-healthy"),
    ("kubespray", "fatal: [worker-01]: FAILED! => {\"msg\": \"Missing sudo password\"}", "kubespray-become-password-missing"),
    ("kubespray", "TASK [download : Download_file | Download item] fatal: [master-01]: FAILED! => {\"attempts\": 4, "
                  "\"msg\": \"Request failed: <urlopen error [Errno -3] Temporary failure in name resolution>\"}",
     "kubespray-download-failed"),
    ("kubespray", "TASK [etcd : Configure | Wait for etcd cluster to be healthy] fatal: [master-01]: FAILED! => "
                  "etcd cluster is unavailable or misconfigured", "kubespray-etcd-unhealthy"),
    ("kubespray", "TASK [kubernetes/preinstall : Install packages requirements] fatal: [worker-01]: FAILED! => "
                  "{\"msg\": \"E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1234 (unattended-upgr)\"}",
     "kubespray-apt-lock-held"),
    ("kubespray", "TASK [kubernetes/preinstall : Stop if memory is too small for masters] fatal: [master-01]: FAILED! => "
                  "{\"assertion\": \"ansible_memtotal_mb >= minimal_master_memory_mb\", \"msg\": \"Assertion failed\"}",
     "kubespray-insufficient-resources"),
]


class ProvisioningKnowledgeTests(unittest.TestCase):
    def setUp(self):
        self._model = local_model.ENABLED
        local_model.ENABLED = False

    def tearDown(self):
        local_model.ENABLED = self._model

    def test_real_failures_select_the_matching_fix(self):
        for method, output, expected in CASES:
            with self.subTest(expected=expected):
                result = diagnose(
                    f"{method} provisioning command failed: {output}",
                    [{"command": "provisioning step", "stdout": "", "stderr": output, "exit_code": 1}],
                    os="linux", issue_key="provisioning-command-failed",
                    context={"method": method, "cni": "Calico", "stage": "provisioning"},
                )
                self.assertEqual(result["matched_id"], expected)

    def test_reset_of_an_old_kubeadm_cluster_is_never_low_risk(self):
        result = diagnose(
            "[ERROR Port-6443]: Port 6443 is in use", [], os="linux", issue_key="kubeadm-already-initialized",
            context={"method": "kubeadm", "stage": "provisioning"},
        )
        self.assertEqual(result["risk_level"], "high")


if __name__ == "__main__":
    unittest.main()
