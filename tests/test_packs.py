"""Pluggability: several packs side by side, each with its own knowledge,
context fields, boundary, safety policy, prompts and data files."""
import json
import os
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from repairmind import local_model, outcomes, packs
from repairmind.diagnose import diagnose
from repairmind.main import app
from repairmind.retriever import retrieve


class PackLoadingTests(unittest.TestCase):
    def test_both_bundled_packs_load_with_their_own_fields(self):
        installed = packs.load_all()
        self.assertIn("kubeforge", installed)
        self.assertIn("databases", installed)
        self.assertEqual(installed["kubeforge"].context_fields, ("distro", "cni", "method", "stage", "software"))
        self.assertEqual(installed["databases"].context_fields, ("engine", "version", "stage"))
        self.assertEqual(installed["databases"].boundary_field, "engine")

    def test_default_pack_comes_from_env(self):
        self.assertEqual(packs.default().name, os.environ["DEFAULT_PACK"])
        self.assertEqual(packs.current().name, os.environ["DEFAULT_PACK"])

    def test_unknown_pack_is_an_error(self):
        with self.assertRaises(packs.PackError):
            packs.get("no-such-pack")

    def test_invalid_pack_json_is_rejected(self):
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root) / "bad"
            folder.mkdir()
            (folder / "pack.json").write_text(json.dumps({
                "name": "bad", "context": {"fields": ["engine"], "boundary_field": "software"},
            }))
            with self.assertRaises(packs.PackError):
                packs.load_all(root)

    def test_entries_are_validated_against_the_packs_fields(self):
        db = packs.get("databases")
        redis = next(e for e in db.kb if e["id"] == "redis-protected-mode")
        self.assertEqual(redis["engine"], ["redis"])
        self.assertNotIn("software", redis)  # KubeForge fields are not forced on other packs


class IsolationTests(unittest.TestCase):
    def test_knowledge_never_crosses_packs(self):
        kubeforge_ids = packs.get("kubeforge").known_ids
        db_ids = packs.get("databases").known_ids
        self.assertFalse(kubeforge_ids & db_ids)
        failure = "systemd: postgresql.service failed to start: Address already in use"
        with packs.use("databases"):
            hits = retrieve(failure, top_k=10, os="linux")
        self.assertTrue(hits)
        self.assertTrue(all(h.entry["id"] in db_ids for h in hits))
        with packs.use("kubeforge"):
            hits = retrieve(failure, top_k=10, os="linux")
        self.assertTrue(all(h.entry["id"] in kubeforge_ids for h in hits))

    def test_boundary_field_is_a_hard_filter(self):
        with packs.use("databases"):
            hits = retrieve("Address already in use is another postmaster already running on port 5432",
                            top_k=10, os="linux", context={"engine": "redis"})
        engines = {tag for h in hits for tag in h.entry.get("engine") or []}
        self.assertNotIn("postgresql", engines)

    def test_diagnose_uses_the_selected_pack(self):
        stderr = "ERROR 2002 (HY000): Can't connect to local MySQL server through socket '/var/run/mysqld/mysqld.sock' (2)"
        ev = [{"command": "mysql", "stdout": "", "stderr": stderr, "exit_code": 1}]
        with packs.use("databases"):
            result = diagnose("mysql client error", ev, os="linux", context={"engine": "mysql"})
        self.assertEqual(result["matched_id"], "mysql-socket-missing")

    def test_unmatched_text_names_the_packs_product(self):
        with packs.use("databases"):
            result = diagnose("ORA-12541: TNS:no listener", [], os="linux", context={"engine": "oracle"})
        self.assertIn("Database Ops AI", result["root_cause"])

    def test_nested_use_restores_the_outer_pack(self):
        with packs.use("databases"):
            with packs.use("kubeforge"):
                self.assertEqual(packs.current().name, "kubeforge")
            self.assertEqual(packs.current().name, "databases")


class SafetyPolicyTests(unittest.TestCase):
    def test_fix_allow_list_is_per_pack(self):
        with packs.use("kubeforge"):
            self.assertTrue(local_model.valid_fix_command("systemctl restart kubelet", "linux"))
            self.assertFalse(local_model.valid_fix_command("systemctl restart postgresql", "linux"))
            self.assertTrue(local_model.valid_fix_command("docker pull nginx:1.27", "linux"))
        with packs.use("databases"):
            self.assertFalse(local_model.valid_fix_command("systemctl restart kubelet", "linux"))
            self.assertTrue(local_model.valid_fix_command("systemctl restart postgresql", "linux"))
            self.assertTrue(local_model.valid_fix_command("sysctl -w vm.overcommit_memory=1", "linux"))
            self.assertFalse(local_model.valid_fix_command("sysctl -w net.ipv4.ip_forward=1", "linux"))
            self.assertFalse(local_model.valid_fix_command("docker pull nginx:1.27", "linux"))

    def test_probe_patterns_and_paths_are_per_pack(self):
        with packs.use("kubeforge"):
            self.assertTrue(local_model.valid_probe_command("kubectl get pods -A", "linux"))
            self.assertFalse(local_model.valid_probe_command("redis-cli ping", "linux"))
            self.assertTrue(local_model.valid_probe_command("cat /etc/kubernetes/kubelet.conf", "linux"))
            self.assertFalse(local_model.valid_probe_command("cat /etc/redis/redis.conf", "linux"))
        with packs.use("databases"):
            self.assertFalse(local_model.valid_probe_command("kubectl get pods -A", "linux"))
            self.assertTrue(local_model.valid_probe_command("redis-cli ping", "linux"))
            self.assertTrue(local_model.valid_probe_command("cat /etc/redis/redis.conf", "linux"))
            self.assertFalse(local_model.valid_probe_command("cat /etc/kubernetes/kubelet.conf", "linux"))
            # generic safety still applies to every pack
            self.assertFalse(local_model.valid_probe_command("cat /etc/redis/redis.conf; rm -rf /", "linux"))

    def test_prompts_use_the_packs_persona(self):
        with packs.use("databases"):
            prompt = local_model.build_probe_prompt({"os": "linux", "failure_info": "x"})
        self.assertIn("database operations investigator", prompt)
        self.assertIn("systemctl status postgresql", prompt)
        self.assertNotIn("KubeForge", prompt)


class StoreTests(unittest.TestCase):
    def test_learning_data_is_kept_per_pack(self):
        with tempfile.TemporaryDirectory() as root:
            old = outcomes._STORE_PATH
            outcomes._STORE_PATH = os.path.join(root, "outcomes.json")
            try:
                with packs.use("databases"):
                    outcomes.record_outcome("redis-protected-mode", True)
                with packs.use("kubeforge"):
                    outcomes.record_outcome("swap-enabled", False)
                files = sorted(os.listdir(root))
                # KubeForge keeps its original file name; other packs are prefixed.
                self.assertEqual(files, ["outcomes.json", "pack-databases-outcomes.json"])
                with packs.use("databases"):
                    self.assertEqual(set(outcomes.all_stats()), {"redis-protected-mode"})
            finally:
                outcomes._STORE_PATH = old


class ApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = TestClient(app)

    def test_packs_endpoint(self):
        body = self.client.get("/packs").json()
        self.assertEqual(body["default"], os.environ["DEFAULT_PACK"])
        self.assertEqual({p["name"] for p in body["packs"]} >= {"kubeforge", "databases"}, True)

    def test_diagnose_with_pack_field(self):
        res = self.client.post("/diagnose", json={
            "pack": "databases", "vm_name": "db-1", "os": "linux",
            "failure_info": "redis bgsave failing",
            "evidence": [{"command": "journalctl", "stderr": "WARNING overcommit_memory is set to 0! Background save may fail under low memory condition."}],
            "context": {"engine": "redis"},
        })
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["matched_id"], "redis-overcommit-warning")

    def test_unknown_pack_is_400(self):
        res = self.client.post("/diagnose", json={"pack": "nope", "vm_name": "x", "failure_info": "y"})
        self.assertEqual(res.status_code, 400)
        self.assertIn("unknown pack", res.json()["detail"])

    def test_knowledge_and_health_per_pack(self):
        rows = self.client.get("/knowledge", params={"pack": "databases"}).json()
        self.assertTrue(rows and all("engine" in r and "software" not in r for r in rows))
        health = self.client.get("/health", params={"pack": "databases"}).json()
        self.assertEqual(health["pack"], "databases")
        self.assertEqual(health["knowledge_entries"], len(rows))

    def test_old_clients_still_work(self):
        """KubeForge's backend sends no pack and the old kubernetes_requirements field."""
        res = self.client.post("/diagnose", json={
            "vm_name": "k8s-worker-01", "os": "linux", "failure_info": "Swap disabled on k8s-worker-01",
            "evidence": [{"command": "free -h", "stdout": "Swap: 2097148 0 2097148"}],
            "issue_key": "swap-enabled", "context": {"stage": "preflight", "distro": "ubuntu"},
            "kubernetes_requirements": {"swap": "off"},
        })
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["matched_id"], "swap-enabled")


if __name__ == "__main__":
    unittest.main()
