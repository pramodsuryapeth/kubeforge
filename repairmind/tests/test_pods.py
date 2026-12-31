"""Pod reader: names the cause from kubectl output, quotes the proof, and never starts a fix."""
import unittest

from repairmind import pods
from repairmind.diagnose import diagnose


def describe(state="", last="", events="", ready="False", restarts=0, limits=""):
    return f"""Name:             shop-web-7c9d8b6f5d-x2x9k
Namespace:        shop
Status:           Running
    Image:          registry.local/shop/web:2.4
    State:          {state}
    Last State:     {last}
    Ready:          {ready}
    Restart Count:  {restarts}
{limits}Events:
{events}"""


CRASH = "Waiting\n      Reason:       CrashLoopBackOff"
OOM = "Terminated\n      Reason:       OOMKilled\n      Exit Code:    137"
VERSIONS = "REVISION   OWNER      IMAGE                         MEMORY\n1          shop-web   {}   {}\n12         shop-web   {}   {}\n3          other      x:1   1Gi\n"
PULL = '  Warning  Failed     3m (x4 over 5m)  kubelet  Failed to pull image "registry.local/shop/web:2.4": '


def read(*outputs):
    return pods.read([{"command": "kubectl", "stdout": o, "stderr": ""} for o in outputs])


class RealDescribeFormat(unittest.TestCase):
    def check(self, expected, *outputs, value=None):
        found = read(*outputs)
        self.assertEqual(found and found["id"], expected)
        if found:
            self.assertTrue(found["proof"])
            pods.answer(found)
        if value:
            self.assertIn(value, found["values"])

    def test_missing_config_objects(self):
        for text, cause in (('configmap "web-cfg" not found', "pod-configmap-missing"), ('secret "db" not found', "pod-secret-missing"),
                            ("couldn't find key PORT in ConfigMap shop/web", "pod-configmap-key-missing"), ("couldn't find key PW in Secret shop/db", "pod-secret-key-missing")):
            self.check(cause, describe("Waiting\n      Reason:  CreateContainerConfigError", events=f"  Warning  Failed  12s (x9 over 2m)  kubelet  Error: {text}\n"))

    def test_image_problems(self):
        for text, cause in (('rpc error: code = NotFound desc = failed to resolve reference "x": registry.local/shop/web:2.4: not found', "pod-image-tag-missing"),
                            ("manifest unknown: manifest unknown", "pod-image-tag-missing"), ("pull access denied, repository does not exist or may require authorization", "pod-image-not-found"),
                            ("failed to authorize: 401 Unauthorized", "pod-image-login"), ("dial tcp: lookup registry.local: no such host", "pod-registry-unreachable"),
                            ("toomanyrequests: You have reached your pull rate limit", "pod-registry-rate-limit")):
            self.check(cause, describe("Waiting\n      Reason:  ImagePullBackOff", events=PULL + text + "\n"))

    def test_last_two_versions_make_it_exact(self):
        image = describe("Waiting\n      Reason:  ImagePullBackOff", events=PULL + "pull access denied, repository does not exist\n")
        self.check("pod-image-tag-missing", image, VERSIONS.format("reg/web:2.3", "1Gi", "reg/web:2.4", "1Gi"))
        self.check("pod-image-name-wrong", image, VERSIONS.format("reg/web:2.3", "1Gi", "reg/wbe:2.3", "1Gi"))
        self.check("pod-memory-limit-lowered", describe(CRASH, OOM), VERSIONS.format("reg/web:2.3", "1Gi", "reg/web:2.3", "64Mi"), value="1Gi")
        self.check("pod-out-of-memory", describe(CRASH, OOM), VERSIONS.format("reg/web:2.3", "64Mi", "reg/web:2.3", "1Gi"))

    def test_probes_and_scheduling(self):
        self.check("pod-startup-probe-too-short", describe(CRASH, events="  Normal  Killing  1m  kubelet  Container web failed startup probe, will be restarted\n"))
        self.check("pod-liveness-probe-kills", describe(CRASH, events="  Normal  Killing  1m  kubelet  Container web failed liveness probe, will be restarted\n"))
        self.check("pod-readiness-path-wrong", describe("Running", events='  Warning  Unhealthy  5s (x40 over 6m)  kubelet  Readiness probe failed: HTTP probe failed with statuscode: 404\n'))
        self.check("pod-unschedulable", describe("", events="  Warning  FailedScheduling  9s  default-scheduler  0/3 nodes are available: 3 Insufficient memory.\n"))

    def test_dependency_or_own_crash(self):
        endpoints = "NAME    ENDPOINTS        AGE\nredis   <none>           3d\nweb     10.0.0.4:80      3d\n"
        for log in ("ERROR dependency redis:6379 check failed: Connection refused", '{"error":"dial tcp 10.0.0.9:6379: connect: connection refused","upstream":"redis:6379"}',
                    "Error: dial tcp redis.shop.svc:6379: i/o timeout"):
            self.check("pod-dependency-down", describe(CRASH, restarts=4), log, endpoints)
        self.check("pod-app-crash", describe(CRASH, restarts=4), "panic: assignment to entry in nil map\n", endpoints)

    def test_healthy_again_but_not_after_out_of_memory(self):
        self.check("pod-recovered", describe("Running", "Terminated\n      Reason:  Error", ready="True", restarts=3))
        self.check("pod-out-of-memory", describe("Running", OOM, ready="True", restarts=3))

    def test_says_nothing_without_proof(self):
        self.check(None, describe("Running", ready="True"))
        self.check(None, describe(CRASH, restarts=2))
        self.check(None, "E: Unable to locate package kubelet")
        for odd in (None, [], [None], [{}], [{"stdout": None}]):
            self.assertIsNone(pods.read(odd))


class InDiagnosis(unittest.TestCase):
    def ask(self, text, **more):
        return diagnose("pods not healthy", [{"command": "kubectl", "stdout": text, "stderr": "", "exit_code": 0}], os="linux", **more)

    def test_advice_only(self):
        out = self.ask(describe(CRASH, OOM), issue_key="cluster-pod-not-healthy")
        self.assertEqual(out["matched_id"], "pod-out-of-memory")
        self.assertEqual(out["risk_level"], "high")
        self.assertFalse([s for s in out["remediation_plan"] if s["command"]])

    def test_container_id_in_a_log_never_reinstalls_containerd(self):
        log = "unable to retrieve container logs for containerd://a3278da7d987452836585ddb7207728e398a6c21e2189ac640164328ff5f271f"
        for text in (log, describe(CRASH, restarts=3) + log, describe(CRASH, restarts=3) + "panic: x\n" + log):
            out = self.ask(text)
            self.assertFalse([s for s in out["remediation_plan"] if s.get("command")] and out["risk_level"] != "high", out["matched_id"])

    def test_cached_image_is_not_installed_software(self):
        out = self.ask('Normal  Pulled  kubelet  Container image "web:1" already present on machine and can be accessed by the pod\n' + describe(CRASH, restarts=2))
        self.assertNotEqual(out["matched_id"], "inst-software-already-installed")

    def test_excluded_answer_is_not_repeated(self):
        self.assertNotEqual(self.ask(describe(CRASH, OOM), exclude_ids=["pod-out-of-memory"])["matched_id"], "pod-out-of-memory")


if __name__ == "__main__":
    unittest.main()
