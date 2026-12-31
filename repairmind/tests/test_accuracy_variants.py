"""Varied accuracy checks that go beyond the issue-key-anchored golden set.

The golden set measures the pipeline end to end, but most of its cases supply
the backend's canonical ``issue_key``. These tests probe different failure
modes of the same engine:

  * recall      - can every playbook be found from its own symptoms?
  * paraphrase  - does natural, differently-worded failure text still match?
  * context     - does the same symptom pick the right software / method / CNI?
  * noise       - does unrelated log output leave a strong match alone?
  * calibration - are clear matches confident and unknowns abstained?
  * isolation   - are Windows-only playbooks kept off Linux, and vice versa?
  * determinism - does the same input always produce the same result?

The expected ids are real playbooks from the bundled knowledge base.
"""
import os
import tempfile
import unittest

_TMP_DIR = tempfile.mkdtemp(prefix="kubeforge-ai-variants-")
os.environ["OUTCOMES_PATH"] = os.path.join(_TMP_DIR, "outcomes.json")
os.environ["CASES_ENABLED"] = "false"
os.environ["LOCAL_MODEL_ENABLED"] = "false"
os.environ["LOCAL_EMBEDDINGS_ENABLED"] = "false"
os.environ["DYNAMIC_KB_ENABLED"] = "false"

from repairmind.diagnose import diagnose  # noqa: E402
from repairmind.knowledge_base import KNOWLEDGE_BASE  # noqa: E402
from repairmind.retriever import retrieve  # noqa: E402


def ev(command, stdout="", stderr="", code=1):
    return {"command": command, "stdout": stdout, "stderr": stderr, "exit_code": code}


def first(value):
    if isinstance(value, (list, tuple)):
        return value[0] if value else None
    return value


def matched_ids(result):
    return list(result.get("matched_ids") or [])


# What a real log has where a keyword has a placeholder.
PLACEHOLDER_EXAMPLES = {"<n>": "42", "<port>": "8443", "<ip>": "10.0.0.8", "<path>": "/srv/data/x", "<word>": "example"}


class KnowledgeBaseRecallTests(unittest.TestCase):
    def test_every_playbook_is_retrievable_from_its_own_symptoms(self):
        """Recall@5 over the whole bundled KB, using only each entry's own
        title, keywords and declared context. No issue_key shortcut.

        Four keywords are used because a two-keyword sample undersells
        playbooks whose first keywords are generic ("memory", "ram"). The
        point is still to recover every playbook from its own symptoms."""
        top1 = 0
        missing = []
        for entry in KNOWLEDGE_BASE:
            query = " ".join([entry.get("title", ""), *list(entry.get("keywords") or [])[:4]])
            for token, example in PLACEHOLDER_EXAMPLES.items():
                query = query.replace(token, example)
            context = {}
            for field in ("method", "cni", "software", "stage", "distro"):
                value = first(entry.get(field))
                if value:
                    context[field] = value
            os_name = first(entry.get("os")) or "linux"
            hits = retrieve(query, top_k=5, os=os_name, **context)
            ids = [hit.entry.get("id") for hit in hits]
            if ids and ids[0] == entry["id"]:
                top1 += 1
            if entry["id"] not in ids:
                missing.append((entry["id"], ids[:3]))

        total = len(KNOWLEDGE_BASE)
        self.assertEqual(missing, [], f"playbooks not found in top 5: {missing[:10]}")
        self.assertGreaterEqual(
            top1 / total,
            0.75,
            f"self-retrieval top-1 accuracy dropped to {top1}/{total}",
        )


class ParaphraseTests(unittest.TestCase):
    # Deliberately no issue_key / suggested_issue_key: the text and evidence
    # alone must carry the match.
    PARAPHRASES = [
        ("swap still enabled", "Swap space is still enabled on the node",
         [ev("free -h", "Swap: 2.0Gi 0 2.0Gi")], "linux", {"stage": "preflight"}, "swap-enabled"),
        ("br_netfilter missing", "The br_netfilter kernel module is not loaded",
         [ev("lsmod | grep br_netfilter", "")], "linux", {"stage": "preflight"}, "missing-br-netfilter"),
        ("overlay missing", "OverlayFS module is missing from the kernel",
         [ev("lsmod | grep overlay", "")], "linux", {"stage": "preflight"}, "missing-overlay-module"),
        ("disk low", "Not enough free disk space on the root filesystem",
         [ev("df -h /", "/dev/sda1 40G 39G 1G 97% /")], "linux", {"stage": "preflight"}, "disk-space-low"),
        ("python3 missing", "python3 is not installed on the target host",
         [ev("python3 --version", stderr="bash: python3: command not found")], "linux",
         {"stage": "install"}, "inst-prereq-python3"),
        ("dpkg lock", "Another process is holding the dpkg lock",
         [ev("apt-get install -y x", stderr="E: Could not get lock /var/lib/dpkg/lock-frontend")],
         "linux", {"stage": "install"}, "inst-apt-dpkg-lock"),
        ("apt stale index", "apt cannot locate package nginx",
         [ev("apt-get install -y nginx", stderr="E: Unable to locate package nginx")],
         "linux", {"stage": "install"}, "inst-apt-stale-index"),
        ("apt stale cdrom source", "apt-get update cannot find the Release file on the installer CD-ROM",
         [ev("apt-get update", stderr="E: Failed to fetch cdrom://Ubuntu/dists/jammy/Release "
             "File not found - /cdrom/dists/jammy/Release (2: No such file or directory)")],
         "linux", {"stage": "install"}, "inst-apt-cdrom-source"),
        ("kubespray python", "Ansible failed because the target host is missing python",
         [ev("ansible -m ping all", stderr="/usr/bin/python3: not found")], "linux",
         {"stage": "install", "method": "kubespray"}, "kubespray-python-missing"),
        ("node not ready", "The worker node is NotReady",
         [ev("kubectl get nodes", "worker-1 NotReady")], "linux",
         {"stage": "validation"}, "cluster-node-not-ready"),
        ("rke2 service", "The RKE2 server service failed to start",
         [ev("systemctl status rke2-server", "rke2-server.service failed")], "linux",
         {"stage": "install", "method": "rke2"}, "rke2-service-not-running"),
        ("windows execution policy", "running scripts is disabled on this system",
         [ev("powershell -File x.ps1",
             stderr="File cannot be loaded because running scripts is disabled on this system.")],
         "windows", {"stage": "install"}, "win-execution-policy-blocked"),
        ("windows scheduled task", "The detached install task could not start",
         [ev("Register-ScheduledTask", stderr="ERROR: task XML is incorrectly formatted")],
         "windows", {"stage": "install"}, "win-scheduled-task-failed"),
        ("kerberos AD module", "The ADDSDeployment module was not found",
         [ev("KerberosDC.ps1", stderr="Import-Module ADDSDeployment: module was not loaded")],
         "windows", {"stage": "install", "method": "kerberos"}, "kerberos-dc-ad-module-missing"),
    ]

    def test_paraphrased_failures_still_match(self):
        hits = 0
        misses = []
        for label, failure, evidence, os_name, context, expected in self.PARAPHRASES:
            result = diagnose(failure, evidence, os=os_name, context=context)
            if result.get("matched_id") == expected:
                hits += 1
            else:
                misses.append({
                    "case": label,
                    "expected": expected,
                    "actual": result.get("matched_id"),
                    "confidence": result.get("confidence"),
                })
        accuracy = hits / len(self.PARAPHRASES)
        self.assertGreaterEqual(accuracy, 0.8, f"paraphrase misses: {misses}")


class ContextDisambiguationTests(unittest.TestCase):
    def test_same_port_symptom_keeps_each_software_playbook_in_top_three(self):
        for software in ("tomcat", "nginx", "mysql", "postgres", "wildfly"):
            with self.subTest(software=software):
                result = diagnose(
                    "Install failed: port is already in use",
                    [ev("install.sh", stderr="ERROR: Address already in use")],
                    os="linux",
                    context={"stage": "install", "software": software},
                )
                self.assertIn(f"{software}-port-conflict", matched_ids(result))
                self.assertIsNotNone(result.get("matched_id"))

    def test_same_cni_symptom_prefers_the_selected_method_and_cni(self):
        # Where the engine can separate them, the contextual playbook wins.
        top1_cases = [
            ("CNI installation failed", {"method": "rke2", "cni": "cilium", "stage": "install"},
             "rke2-cilium-install-failed"),
            ("CNI installation failed", {"method": "kubespray", "cni": "weave", "stage": "install"},
             "kubespray-weave-install-failed"),
            ("CNI pod CIDR mismatch", {"method": "rke2", "cni": "flannel", "stage": "validation"},
             "rke2-flannel-cidr-mismatch"),
            ("CNI is unhealthy", {"method": "rke2", "cni": "canal", "stage": "validation"},
             "rke2-canal-health-failed"),
        ]
        for failure, context, expected in top1_cases:
            with self.subTest(expected=expected):
                result = diagnose(failure, [ev("kubectl -n kube-system get pods", "not ready")],
                                  os="linux", context=context)
                self.assertEqual(result.get("matched_id"), expected)

        # A broader playbook may win on wording, but the contextual variant
        # must still be in the shortlist so a re-probe can reach it.
        top3_cases = [
            ("CNI installation failed", {"method": "kubeadm", "cni": "calico", "stage": "install"},
             "kubeadm-calico-install-failed"),
            ("CNI pod CIDR mismatch", {"method": "kubeadm", "cni": "calico", "stage": "validation"},
             "kubeadm-calico-cidr-mismatch"),
        ]
        for failure, context, expected in top3_cases:
            with self.subTest(expected=expected):
                result = diagnose(failure, [ev("kubectl apply -f cni.yaml", stderr="error")],
                                  os="linux", context=context)
                self.assertIn(expected, matched_ids(result))


class NoiseTests(unittest.TestCase):
    def test_unrelated_log_output_does_not_flip_a_strong_match(self):
        cases = [
            ("python3 is not installed on the target host",
             [ev("python3 --version", stderr="bash: python3: command not found")],
             "linux", {"stage": "install"}),
            ("Another process is holding the dpkg lock",
             [ev("apt-get install -y x", stderr="E: Could not get lock /var/lib/dpkg/lock-frontend")],
             "linux", {"stage": "install"}),
            ("running scripts is disabled on this system",
             [ev("powershell -File x.ps1",
                 stderr="File cannot be loaded because running scripts is disabled on this system.")],
             "windows", {"stage": "install"}),
        ]
        noise = [
            ev("uname -a", "Linux host 6.8.0 x86_64 GNU/Linux"),
            ev("uptime", " 14:02:01 up 9 days,  load average: 0.12, 0.09, 0.08"),
            ev("kubectl get pods -A", "kube-system coredns-abc 1/1 Running"),
        ]
        for failure, evidence, os_name, context in cases:
            with self.subTest(failure=failure[:40]):
                clean = diagnose(failure, evidence, os=os_name, context=context)
                noisy = diagnose(failure, evidence + noise, os=os_name, context=context)
                self.assertEqual(noisy.get("matched_id"), clean.get("matched_id"))
                self.assertEqual(noisy.get("risk_level"), clean.get("risk_level"))
                self.assertLessEqual(
                    abs((noisy.get("confidence") or 0) - (clean.get("confidence") or 0)),
                    0.1,
                    "unrelated logs must not materially move confidence",
                )


class CalibrationTests(unittest.TestCase):
    def test_known_failures_are_confident_and_unknowns_abstain(self):
        known = diagnose(
            "python3 is not installed on the target host",
            [ev("python3 --version", stderr="bash: python3: command not found")],
            os="linux",
            context={"stage": "install"},
        )
        unknown = diagnose(
            "the flux capacitor in rack 7 is emitting purple smoke",
            [ev("echo ok", "ok", code=0)],
            os="linux",
            context={"stage": "validation"},
        )
        self.assertEqual(known.get("matched_id"), "inst-prereq-python3")
        self.assertGreaterEqual(known.get("confidence") or 0, 0.62)
        self.assertIsNone(unknown.get("matched_id"))
        self.assertTrue(unknown.get("abstained"))
        self.assertLess(unknown.get("confidence") or 0, known.get("confidence") or 0)


class PlatformIsolationTests(unittest.TestCase):
    def test_windows_only_playbooks_are_not_returned_for_linux(self):
        failure = "running scripts is disabled on this system"
        evidence = [ev("powershell -File x.ps1",
                        stderr="File cannot be loaded because running scripts is disabled on this system.")]
        linux = diagnose(failure, evidence, os="linux", context={"stage": "install"})
        windows = diagnose(failure, evidence, os="windows", context={"stage": "install"})
        self.assertNotIn("win-execution-policy-blocked", matched_ids(linux))
        self.assertEqual(windows.get("matched_id"), "win-execution-policy-blocked")


class DeterminismTests(unittest.TestCase):
    def test_repeated_runs_are_identical(self):
        results = [
            diagnose(
                "Kubespray CNI deployment failed",
                [ev("kubectl -n kube-system get pods", "calico-node CrashLoopBackOff")],
                os="linux",
                context={"stage": "install", "method": "kubespray", "cni": "calico"},
            )
            for _ in range(5)
        ]
        signatures = {(item.get("matched_id"), item.get("confidence")) for item in results}
        self.assertEqual(len(signatures), 1, signatures)


if __name__ == "__main__":
    unittest.main()
