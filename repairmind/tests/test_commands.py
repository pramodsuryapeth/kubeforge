"""Command knowledge: suggests, explains and checks. It must never look harmless when it is not, and never touch repairs."""
import unittest
from unittest import mock

from pydantic import ValidationError

from repairmind import commands
from repairmind.main import commands_explain, commands_search
from repairmind.schemas import CommandExplainRequest, CommandSearchRequest


class SearchTests(unittest.TestCase):
    def names(self, text, system):
        return [c["name"] for c in commands.search(text, system, 3)]

    def test_everyday_tasks(self):
        for text, system, name in (
            ("show running processes", "linux", "ps"), ("mount a drive", "linux", "mount"),
            ("restart a service", "windows", "Restart-Service"), ("list shared folders", "windows", "Get-SmbShare"),
            ("delete a pod", "kubernetes", "kubectl delete"),
        ):
            self.assertIn(name, self.names(text, system), text)

    def test_only_the_asked_system(self):
        for c in commands.search("copy a file", "windows", 10):
            self.assertTrue({"windows", "any"} & set(c["system"]), c["name"])
        for c in commands.search("show logs", "kubernetes", 10):
            self.assertIn("kubernetes", c["system"])

    def test_works_without_the_trained_vectors(self):
        index = commands.index()
        with mock.patch.object(index, "vectors", None):
            self.assertIn("Restart-Service", self.names("restart a service", "windows"))

    def test_nonsense_and_empty_text_do_not_fail(self):
        for text in ("???", "the of", "\x00", "🙂🙂"):
            self.assertIsInstance(commands.search(text, "linux"), list)

    def test_every_answer_names_its_source(self):
        for c in commands.search("open a firewall port", "windows"):
            self.assertTrue(c["source"]["url"].startswith("https://") and c["source"]["licence"])


class EffectTests(unittest.TestCase):
    def test_never_calls_a_change_harmless(self):
        for line in (
            "rm -rf /tmp/x", "find / -name '*.log' -delete", "find . -exec rm {} \\;", "cat a > /etc/hosts", "echo 1 | tee /proc/sys/vm/drop_caches",
            "ip addr add 10.0.0.1/24 dev eth0", "ip link set eth0 down", "hostname web01", "date 093023592021.59", "history -c", "dmesg -C",
            "journalctl --vacuum-time=2d", "cat x | sh", "ps aux | xargs kill", "ls $(rm x)", "ls; reboot", "ls && mkfs.ext4 /dev/sdb1", "sudo -u root rm -r /data",
            "sysctl -w vm.swappiness=0", "kubectl delete pod x", "kubectl drain node1", "docker rm x", "systemctl restart sshd", "sed -i s/a/b/ f",
            "Get-Service | Stop-Service", "Get-ChildItem | Remove-Item", "Get-Process | Where-Object { $_.Kill() }", "Get-Disk | Clear-Disk",
            "Get-Process | ForEach-Object { $_.Kill() }", "Get-Content a | Out-File b", "Format-Volume -DriveLetter D", "Set-ExecutionPolicy Bypass",
            "Format-SecureBootUEFI -Name KEK -Delete | Set-SecureBootUEFI", "ipconfig /release", "sc stop w3svc", "reg delete HKLM\\Software\\X",
            "Get-Content x | iex", "PATH=/x rm file", "env rm file", "timeout 5 rm file", "ls & kill 1", "ls & mv a b", "kubectl auth reconcile -f x.yaml", "sort -o /etc/hosts x", "sort --output=/etc/hosts x", "sort -uo f f", "dd if=/dev/zero of=/dev/sda",
        ):
            self.assertNotEqual(commands.effect(line), "read", line)

    def test_destroying_commands_are_marked(self):
        for line in ("rm -rf /data", "mkfs.xfs /dev/sdb", "dd if=/dev/zero of=/dev/sda", "kubeadm reset", "Clear-Disk -Number 1", "Remove-Item C:\\x -Recurse", "vgremove data"):
            self.assertEqual(commands.effect(line), "danger", line)

    def test_reading_commands(self):
        for line in ("df -h", "ss -tlnp | grep 8080", "journalctl -u kubelet -n 50", "kubectl get pods -A", "systemctl status sshd", "Get-Service spooler",
                     "Get-NetTCPConnection -LocalPort 80 | Format-Table", "ip addr", "cat /etc/hosts 2>/dev/null", "ls 2>&1", "sort -u x", "kubectl auth can-i get pods"):
            self.assertEqual(commands.effect(line), "read", line)


class ExplainTests(unittest.TestCase):
    def test_each_step_and_a_wrong_parameter(self):
        out = commands.explain("Get-Service -Nme spooler | Restart-Service -Force")
        self.assertEqual([s["name"] for s in out["steps"]], ["Get-Service", "Restart-Service"])
        self.assertEqual([p["parameter"] for p in out["problems"]], ["Nme"])
        self.assertEqual(out["effect"], "change")

    def test_short_parameters_operators_and_quotes_are_not_mistakes(self):
        for line in ("Get-Service -Na x -ea 0", "Get-Process | Where-Object { $_.CPU -gt 5 }", "Get-Content 'a -wrong b'", "Get-ChildItem C:\\x -Recurse -File"):
            self.assertEqual(commands.explain(line)["problems"], [], line)

    def test_unknown_command_is_said_to_be_unknown(self):
        step = commands.explain("notarealcommand --x")["steps"][0]
        self.assertFalse(step["known"])
        self.assertEqual(step["effect"], "unknown")

    def test_broken_input_does_not_fail(self):
        for line in ("'", "((((", "|||", "$(", "a" * 4000, "-" * 4000, "( " * 2000):
            commands.explain(line)


class ApiTests(unittest.TestCase):
    def test_endpoints(self):
        self.assertTrue(commands_search(CommandSearchRequest(query="free disk space", system="linux"))["commands"])
        self.assertEqual(commands_explain(CommandExplainRequest(command="df -h"))["effect"], "read")

    def test_limits(self):
        for bad in ({"query": "x"}, {"query": "y" * 301}, {"query": "disk", "system": "mac"}, {"query": "disk", "limit": 99}):
            with self.assertRaises(ValidationError):
                CommandSearchRequest(**bad)

    def test_repairs_do_not_use_it(self):
        from repairmind import diagnose, retriever
        for module in (diagnose, retriever):
            self.assertFalse(hasattr(module, "commands"), module.__name__)


if __name__ == "__main__":
    unittest.main()
