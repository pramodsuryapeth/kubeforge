"""Error-finding behaviour: long logs keep their final error line, and keywords
with placeholders match the same error for any port / instance / path."""
import unittest

from repairmind import diagnose as dg
from repairmind import retriever

NOISE = "\n".join(
    f"[2026-12-11T09:{i:02d}:00] Processing triggers for package-{i} (1.{i}) ... done, nothing to report here"
    for i in range(60)
)


class SalientClipTest(unittest.TestCase):
    def test_short_text_unchanged(self):
        self.assertEqual(dg._salient("plain short text", 100), "plain short text")

    def test_long_log_keeps_final_error_line(self):
        text = NOISE + "\nERROR: open /var/lib/prometheus/queries.active: permission denied"
        clipped = dg._salient(text, 1500)
        self.assertLessEqual(len(clipped), 1500)
        self.assertIn("queries.active: permission denied", clipped)
        # The old head clip lost it: this is the regression being guarded.
        self.assertNotIn("queries.active", dg._clip(text, 1500))

    def test_long_log_without_errors_keeps_tail(self):
        clipped = dg._salient(NOISE, 300)
        self.assertTrue(NOISE.endswith(clipped[-50:]))


class PlaceholderKeywordTest(unittest.TestCase):
    def test_placeholders_match_any_value(self):
        phrase = "listen tcp <ip>:<port>: bind: address already in use"
        self.assertTrue(retriever.phrase_in(phrase, "listen tcp 0.0.0.0:9091: bind: address already in use"))
        self.assertTrue(retriever.phrase_in(phrase, "listen tcp 127.0.0.1:3000: bind: address already in use"))
        self.assertFalse(retriever.phrase_in(phrase, "listen tcp: bind: address already in use"))

    def test_plain_keyword_is_still_literal(self):
        self.assertTrue(retriever.phrase_in("opening storage failed", "x opening storage failed y"))
        self.assertFalse(retriever.phrase_in("a.b", "axb"))  # no regex semantics leak in

    def test_unknown_angle_text_stays_literal(self):
        self.assertTrue(retriever.phrase_in("<none>", "image <none> found"))


class MonitoringDiagnosisTest(unittest.TestCase):
    def _diag(self, failure, stdout, software):
        evidence = [{"command": "journalctl", "stdout": stdout, "stderr": "", "exit_code": 0}] if stdout else []
        return dg.diagnose(failure, evidence, os="linux", context={"software": software, "stage": "install"})

    def test_prometheus_permission_found_in_long_journal(self):
        result = self._diag(
            NOISE + "\nERROR: Prometheus did not become ready on port 9090",
            NOISE + '\nlevel=ERROR err="open /var/lib/prometheus/queries.active: permission denied"',
            "prometheus",
        )
        self.assertEqual(result["matched_id"], "prometheus-tsdb-permission-denied")
        self.assertGreaterEqual(result["confidence"], dg.MIN_AUTO_CONFIDENCE)

    def test_redis_config_for_any_instance(self):
        result = self._diag(
            "ERROR: Redis instance cache did not answer PING on port 6390",
            "# Fatal error, can't open config file '/etc/redis-instances/cache/redis.conf': Permission denied",
            "redis",
        )
        self.assertEqual(result["matched_id"], "redis-instance-config-unreadable")

    def test_grafana_readonly_database(self):
        result = self._diag(
            "ERROR: Grafana did not become healthy on port 3000",
            "logger=sqlstore error=attempt to write a readonly database",
            "grafana",
        )
        self.assertEqual(result["matched_id"], "grafana-db-permission-denied")

    def test_software_specific_fix_wins_a_tie_with_generic(self):
        evidence = [{"command": "TestInstall.sh", "stdout": "", "exit_code": 1,
                     "stderr": "ERROR: WildFly download failed. curl: (28) Connection timed out"}]
        result = dg.diagnose("Install failed: WildFly download failed", evidence, os="linux",
                             context={"stage": "install", "software": "wildfly"})
        self.assertEqual(result["matched_id"], "wildfly-artifact-download-failed")

    def test_generic_fix_kept_without_software_context(self):
        ranked = [{"hit": retriever.RetrieveHit({"id": "generic"}, 0.5, [], 0.5, False), "lexical": 0.5},
                  {"hit": retriever.RetrieveHit({"id": "x", "software": ["x"]}, 0.49, [], 0.5, False), "lexical": 0.49}]
        self.assertIs(retriever._prefer_software_specific(ranked, ""), ranked)
        self.assertEqual(retriever._prefer_software_specific(ranked, "x")[0]["hit"].entry["id"], "x")
        self.assertEqual(retriever._prefer_software_specific(ranked, "y")[0]["hit"].entry["id"], "generic")

    def test_grafana_password_stays_manual(self):
        result = self._diag("ERROR: Could not set the Grafana admin password (HTTP 401).", "", "grafana")
        self.assertEqual(result["matched_id"], "grafana-admin-password-not-set")
        self.assertFalse(any(step.get("command") for step in result["remediation_plan"]))


if __name__ == "__main__":
    unittest.main()
