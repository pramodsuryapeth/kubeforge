import os
import shlex
import re
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

# Keep outcome feedback isolated from the running service's real store.
_TMP_DIR = tempfile.mkdtemp(prefix="kubeforge-ai-test-")
os.environ["OUTCOMES_PATH"] = os.path.join(_TMP_DIR, "outcomes.json")
# Tests exercise the planner by patching it; never call a real local model.
os.environ["LOCAL_MODEL_ENABLED"] = "false"

from repairmind import outcomes
from repairmind.diagnose import MIN_AUTO_CONFIDENCE, diagnose
from repairmind.retriever import retrieve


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
        self.assertTrue(any(s["action"] == "swapoff_device" for s in result["remediation_plan"]))
        # swap is fixed by investigate -> targeted fix: the probe finds the real device first
        self.assertTrue(any(p["id"] == "active_swap" for p in result["investigate"]))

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
            "repairmind.diagnose.local_model.plan",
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
            "repairmind.diagnose.local_model.plan",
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
        self.assertEqual(before["matched_id"], "inst-download-failed")

        for _ in range(6):
            outcomes.record_outcome("inst-download-failed", False)

        after = diagnose("Install failed: WildFly download failed", TRANSIENT_EVIDENCE)
        self.assertNotEqual(after["matched_id"], before["matched_id"])
        self.assertLess(
            outcomes.success_rate("inst-download-failed"),
            0.25,
        )

    def test_stale_cdrom_source_is_fixed_at_the_repository_not_the_index(self):
        """Regression: an apt `deb cdrom:` entry used to be diagnosed as clock
        skew because both failures mention a Release file. The fix must disable
        the dead repository (after a backup) instead of refreshing the index or
        touching the clock, neither of which can make it mount."""
        failure = (
            "apt-get update failed: File not found - /cdrom/dists/jammy/Release "
            "(2: No such file or directory)"
        )
        evidence = [
            {"command": "apt-get update", "stdout": "", "stderr": failure, "exit_code": 100},
            {
                "command": "grep -RInE '^[[:space:]]*deb[[:space:]]+cdrom:' /etc/apt/sources.list",
                "stdout": "/etc/apt/sources.list:1:deb cdrom:[Ubuntu 22.04.4 LTS _Jammy Jellyfish_ - Release amd64]/ jammy main restricted",
                "stderr": "",
                "exit_code": 0,
            },
        ]
        result = diagnose(
            failure,
            evidence,
            os="linux",
            context={"stage": "install", "software": "containerd"},
            suggested_issue_key="inst-apt-cdrom-source",
        )
        self.assertEqual(result["matched_id"], "inst-apt-cdrom-source")
        self.assertNotEqual(result["matched_id"], "inst-release-not-valid-yet")
        self.assertIn("deb cdrom:", result["root_cause"])
        self.assertGreaterEqual(result["confidence"], MIN_AUTO_CONFIDENCE)

        # Investigate -> targeted fix -> verify: the plan is a procedure that
        # first locates the dead source on THIS VM, in either format.
        self.assertEqual(
            {probe["id"] for probe in result["investigate"]}, {"cdrom_list_entries", "cdrom_deb822_uris"})
        plan = result["remediation_plan"]
        actions = [step["action"] for step in plan]
        self.assertIn("backup_source_file", actions)
        self.assertLess(actions.index("backup_source_file"), actions.index("disable_cdrom_line"))
        self.assertIn("disable_cdrom_stanza", actions)
        self.assertEqual(actions[-1], "refresh_package_index")
        self.assertTrue(any("/var/backups/kubeforge/apt" in (step["command"] or "") for step in plan))
        self.assertTrue(result["verify"])

    @unittest.skipUnless(shutil.which("bash") and shutil.which("sed") and shutil.which("awk"),
                         "requires a POSIX shell toolchain")
    def test_cdrom_patch_command_rewrites_list_and_deb822_sources(self):
        """Regression for the second failure on the same VM: `deb cdrom:` was
        commented, then apt still fetched `file:/cdrom` from a deb822
        `.sources` stanza. The patch must rewrite both formats and restore
        them from backup."""
        with tempfile.TemporaryDirectory(prefix="kubeforge-apt-") as root:
            apt = os.path.join(root, "etc", "apt")
            os.makedirs(os.path.join(apt, "sources.list.d"))
            backups = os.path.join(root, "backups")
            sources_list = os.path.join(apt, "sources.list")
            deb822 = os.path.join(apt, "sources.list.d", "ubuntu.sources")
            with open(sources_list, "w", encoding="utf-8") as fh:
                fh.write(
                    "deb cdrom:[Ubuntu 22.04 _Jammy_]/ jammy main restricted\n"
                    "deb http://archive.ubuntu.com/ubuntu/ jammy main restricted\n"
                )
            with open(deb822, "w", encoding="utf-8") as fh:
                fh.write(
                    "Types: deb\nURIs: http://archive.ubuntu.com/ubuntu/\n"
                    "Suites: jammy\nComponents: main\n\n"
                    "Types: deb\nURIs: file:/cdrom\n"
                    "Suites: jammy\nComponents: main\n"
                )

            failure = (
                "E: The repository 'file:/cdrom jammy Release' no longer has a "
                "Release file.\nFile not found - /cdrom/dists/jammy/Release "
                "(2: No such file or directory)"
            )
            result = diagnose(
                failure,
                [{"command": "apt-get update", "stdout": "", "stderr": failure, "exit_code": 100}],
                os="linux",
                context={"stage": "install"},
                suggested_issue_key="inst-apt-cdrom-source",
            )
            sim = lambda cmd: (cmd or "").replace("/var/backups/kubeforge/apt", backups) \
                .replace("/etc/apt", apt).replace("DEBIAN_FRONTEND=noninteractive apt-get update", "true")  # noqa: E731
            sh = lambda cmd: subprocess.run(["bash", "-c", sim(cmd)], capture_output=True, text=True)  # noqa: E731

            # 1. investigate: locate the dead source in each format
            facts = {}
            for probe in result["investigate"]:
                out = sh(probe["command"]).stdout.replace(apt, "/etc/apt")
                facts[probe["id"]] = [
                    (m.group(1), int(m.group(2)))
                    for m in (re.match(r"^([^:]+):(\d+):", line) for line in out.splitlines()) if m
                ]
            self.assertEqual(facts["cdrom_list_entries"], [("/etc/apt/sources.list", 1)])
            self.assertEqual(facts["cdrom_deb822_uris"], [("/etc/apt/sources.list.d/ubuntu.sources", 7)])

            # 2. targeted fix: render each step for what was found (as targetedFix.ts does)
            stamp = "20261210120000"
            for step in result["remediation_plan"]:
                source = step.get("for_each") or step.get("for_each_file")
                targets = sorted(facts.get(source, []), key=lambda t: -t[1]) if source else [(None, None)]
                for path, line in targets:
                    command = step["command"].replace("{{stamp}}", stamp)
                    if path:
                        command = command.replace("{{file}}", shlex.quote(path)) \
                            .replace("{{basename}}", shlex.quote(os.path.basename(path))) \
                            .replace("{{line}}", str(line))
                    self.assertEqual(sh(command).returncode, 0, command)

            with open(sources_list, encoding="utf-8") as fh:
                patched_list = fh.read()
            self.assertIn("# disabled by KubeForge (stale cdrom source): deb cdrom:", patched_list)
            self.assertIn("\ndeb http://archive.ubuntu.com/ubuntu/", patched_list)
            with open(deb822, encoding="utf-8") as fh:
                patched_deb822 = fh.read()
            # deb822: the stanza is disabled, not left without URIs.
            self.assertIn("Enabled: no\n# disabled by KubeForge (stale cdrom source): URIs: file:/cdrom", patched_deb822)
            self.assertIn("URIs: http://archive.ubuntu.com/ubuntu/", patched_deb822)
            self.assertTrue(any(name.startswith("sources.list.") for name in os.listdir(backups)))

            # 3. verify: the success criteria hold
            for check in result["verify"]:
                out = sh(check["command"]).stdout.strip()
                ok = not out if check["expect"] == "no_output" else bool(out)
                self.assertTrue(ok, check["description"])

            # rollback restores the original deb822 file from its backup
            stanza = next(s for s in result["remediation_plan"] if s["action"] == "disable_cdrom_stanza")
            rollback = stanza["rollback"].replace("{{stamp}}", stamp) \
                .replace("{{file}}", shlex.quote("/etc/apt/sources.list.d/ubuntu.sources")) \
                .replace("{{basename}}", "ubuntu.sources")
            self.assertEqual(sh(rollback).returncode, 0)
            with open(deb822, encoding="utf-8") as fh:
                self.assertNotIn("Enabled: no", fh.read())

    def test_sigpipe_exit_141_is_not_diagnosed_as_a_download_blip(self):
        """Regression: PostgreSQL's `apt-cache policy | awk '{print $2;exit}'`
        died with exit 141 under pipefail and the AI chose the curl/get.rke2.io
        transient-download playbook (only because the description said
        "install script"), proposing `sleep 3`."""
        error = (
            "2026-12-09T04:00:35Z [ERROR] Command failed: candidate=\"$(apt-cache policy "
            "\"$package\" | awk '/Candidate:/ {print $2;exit}')\" (exit 141)"
        )
        failure = f"PostgreSQL install script failed with exit code 141: {error}"
        evidence = [
            {"command": "bash PostgreSQLInstallation.sh", "stdout": "", "stderr": error, "exit_code": 141},
            {
                "command": "bash -c 'set -o pipefail; yes | head -n1 >/dev/null; echo pipefail_sigpipe_rc=$?'",
                "stdout": "pipefail_sigpipe_rc=141",
                "stderr": "",
                "exit_code": 0,
            },
        ]
        for suggested in ("inst-script-sigpipe-exit-141", None):
            with self.subTest(suggested_issue_key=suggested):
                result = diagnose(
                    failure,
                    evidence,
                    os="linux",
                    context={"stage": "install", "software": "postgresql"},
                    suggested_issue_key=suggested,
                )
                self.assertEqual(result["matched_id"], "inst-script-sigpipe-exit-141")
                self.assertNotEqual(result["matched_id"], "install-script-download-transient-failure")
                self.assertIn("SIGPIPE", result["root_cause"])
                self.assertEqual(result["remediation_plan"][0]["action"], "rerun_with_sigpipe_safe_script")
        self.assertGreaterEqual(result["confidence"], MIN_AUTO_CONFIDENCE)

    # Checks a KubeForge install script, so it needs the KubeForge repo:
    # KUBEFORGE_DIR=/path/to/kubeforge (skipped when it is not available).
    _KUBEFORGE_PG = os.path.join(
        # default: the KubeForge repo that contains this repairmind/ folder
        os.environ.get("KUBEFORGE_DIR", os.path.join(os.path.dirname(__file__), "..", "..")),
        "backend", "scripts", "linux", "PostgreSQLInstallation.sh",
    )

    @unittest.skipUnless(shutil.which("bash") and shutil.which("awk"), "requires bash and awk")
    @unittest.skipUnless(os.path.isfile(_KUBEFORGE_PG), "needs the KubeForge repo (set KUBEFORGE_DIR)")
    def test_postgresql_candidate_lookup_survives_pipefail(self):
        """The patched candidate lookup must read the whole pipe, so a producer
        writing more after the Candidate line is never killed by SIGPIPE."""
        script_path = self._KUBEFORGE_PG
        with open(script_path, encoding="utf-8") as fh:
            line = next(l.strip() for l in fh if l.strip().startswith('candidate="$(apt-cache policy'))
        self.assertNotRegex(line, r"\bexit\b|\bhead\b|grep -m")
        awk_program = line.split("| awk ", 1)[1].rsplit(")\"", 1)[0]
        # A producer that keeps writing well past the pipe buffer after the
        # Candidate line: an early-exit reader gets this killed with SIGPIPE.
        script = (
            "set -Eeuo pipefail; "
            "produce(){ printf '  Installed: (none)\\n  Candidate: 16.6-1.pgdg22.04+1\\n'; "
            "for i in $(seq 1 20000); do echo \"     500 http://apt.postgresql.org jammy-pgdg/main $i\"; done; }; "
            f"candidate=\"$(produce | awk {awk_program})\"; echo \"$candidate\""
        )
        out = subprocess.run(["bash", "-c", script], capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(out.stdout.strip(), "16.6-1.pgdg22.04+1")
        old = script.replace(f"awk {awk_program}", "awk '/Candidate:/ {print $2;exit}'")
        self.assertEqual(subprocess.run(["bash", "-c", old], capture_output=True).returncode, 141)

    def test_tomcat_manager_401_is_not_an_apt_cdrom_problem(self):
        error = "[ERROR] Tomcat Manager rejected the configured username/password on port 8081."
        result = diagnose(
            f"Apache Tomcat install script failed with exit code 1: {error}",
            [{"command": "bash TomcatInstallation.sh", "stdout": "", "stderr": error, "exit_code": 1}],
            os="linux",
            context={"stage": "install", "software": "tomcat"},
            suggested_issue_key="inst-tomcat-manager-access",
        )
        self.assertEqual(result["matched_id"], "inst-tomcat-manager-access")
        self.assertNotEqual(result["matched_id"], "inst-apt-cdrom-source")
        self.assertEqual(result["remediation_plan"][0]["action"], "rerun_tomcat_installer")

    def test_generic_case_signatures_are_neither_learned_nor_retrieved(self):
        from repairmind import cases
        original_path, original_enabled = cases._STORE_PATH, cases._ENABLED
        self.addCleanup(lambda: setattr(cases, "_STORE_PATH", original_path) or setattr(cases, "_ENABLED", original_enabled))
        with tempfile.TemporaryDirectory() as tmp:
            cases.reset_for_tests(os.path.join(tmp, "cases.json"))
            generic = {
                "signature": "Apache Tomcat installation fix", "failure": "Apache Tomcat installation fix",
                "root_cause": "stale cdrom", "kb_id": "inst-apt-cdrom-source",
                "context": {"os": "linux", "software": "tomcat", "stage": "install:tomcat"},
                "commands": ["apt-get update"],
            }
            self.assertIsNone(cases.record_case(generic, success=True))
            # A generic case already on disk (written by an older version) is ignored.
            import json as _json
            with open(os.path.join(tmp, "cases.json"), "w", encoding="utf-8") as fh:
                _json.dump([{**generic, "id": "old", "success": 3, "failures": 0, "verified": True}], fh)
            found = cases.retrieve_cases("Apache Tomcat install script failed: Tomcat Manager rejected the configured username/password",
                                         {"os": "linux", "software": "tomcat", "stage": "install:tomcat"})
            self.assertEqual(found, [])
            real = {**generic, "signature": "E: Failed to fetch cdrom://Ubuntu/dists/jammy/Release"}
            self.assertIsNotNone(cases.record_case(real, success=True))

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
                {"source_id": "missing-br-netfilter", "step_index": 0},
                {"source_id": "missing-overlay-module", "step_index": 0},
            ],
            "confidence": 0.95,
            "manual_review": False,
        }
        with patch("repairmind.diagnose.local_model.plan", return_value=plan):
            result = diagnose(
                "br_netfilter and overlay kernel modules are not loaded",
                [{"command": "lsmod", "stdout": "Module Size Used by", "stderr": "", "exit_code": 0}],
                issue_key="missing-br-netfilter",
            )
        self.assertEqual(result["planner"], "local-model")
        commands = [step["command"] for step in result["remediation_plan"]]
        self.assertEqual(commands[:2], ["modprobe br_netfilter", "modprobe overlay"])
        self.assertEqual(result["matched_ids"][:2], ["missing-br-netfilter", "missing-overlay-module"])

    def test_local_model_cannot_invent_a_source_or_command(self):
        plan = {
            "root_cause": "made up",
            "explanation": "made up",
            "steps": [{"source_id": "delete-everything", "step_index": 0}],
            "confidence": 0.99,
            "manual_review": False,
        }
        with patch("repairmind.diagnose.local_model.plan", return_value=plan):
            result = diagnose(
                "br_netfilter module not loaded — check failed",
                [{"command": "lsmod", "stdout": "Module Size Used by", "stderr": "", "exit_code": 0}],
                issue_key="missing-br-netfilter",
            )
        self.assertEqual(result["planner"], "retrieval")
        self.assertEqual(result["remediation_plan"][0]["command"], "modprobe br_netfilter")

    def test_local_model_never_lowers_risk_or_breaks_confidence_ceiling(self):
        evidence = [{
            "command": "TestInstall.sh",
            "stdout": "",
            "stderr": "ERROR: Port 8085 is already in use by another process.",
            "exit_code": 1,
        }]
        with patch("repairmind.diagnose.local_model.plan", return_value=None):
            base = diagnose("Install failed", evidence, suggested_issue_key="inst-port-in-use")
        plan = {
            "root_cause": "port conflict",
            "explanation": "port conflict",
            "steps": [{"source_id": "inst-port-in-use", "step_index": 0}],
            "confidence": 1.0,
            "manual_review": False,
        }
        with patch("repairmind.diagnose.local_model.plan", return_value=plan):
            result = diagnose("Install failed", evidence, suggested_issue_key="inst-port-in-use")
        self.assertEqual(result["risk_level"], "high")
        self.assertLessEqual(result["confidence"], round(min(1.0, base["confidence"] + 0.15), 2))

    def test_local_model_manual_review_is_respected(self):
        plan = {"manual_review": True, "steps": [], "confidence": 0.9}
        with patch("repairmind.diagnose.local_model.plan", return_value=plan):
            result = diagnose(
                "br_netfilter module not loaded — check failed",
                [{"command": "lsmod", "stdout": "Module Size Used by", "stderr": "", "exit_code": 0}],
                issue_key="missing-br-netfilter",
            )
        self.assertEqual(result["planner"], "local-model")
        self.assertEqual(result["remediation_plan"][0]["action"], "manual_review")
        self.assertIsNone(result["remediation_plan"][0]["command"])


if __name__ == "__main__":
    unittest.main()
