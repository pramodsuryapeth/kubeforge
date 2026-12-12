"""Windows software failures: diagnosis, software scoping and fix allow-list."""
import os
import tempfile
import unittest

os.environ.setdefault("EXPERIENCE_PATH", os.path.join(tempfile.mkdtemp(prefix="kf-win-"), "experience.json"))

from repairmind import cases, local_model  # noqa: E402
from repairmind.diagnose import diagnose  # noqa: E402

CASES = [
    ("tomcat", "Java is not installed. Install a compatible JDK and rerun.", "win-tomcat-java-missing"),
    ("tomcat", "Java 8 is below required Java 11.", "win-tomcat-java-missing"),
    ("tomcat", "service.bat failed for Tomcat-web1", "win-tomcat-service-install-failed"),
    ("nginx", "TCP port 80 is already in use by PID 4. Change the Listen port", "win-http-sys-port-in-use"),
    ("nginx", "NGINX health check failed on port 80. Unable to connect to the remote server", "win-nginx-not-healthy"),
    ("nginx", "NGINX configuration validation failed for web1.", "win-nginx-config-invalid"),
    ("iis", "IIS feature installation could not be verified.", "win-iis-feature-missing"),
    ("iis", "Required Windows command is unavailable: Install-WindowsFeature", "win-iis-feature-missing"),
    ("iis", "Final verification failed: site 'web1' is not started.", "win-iis-site-not-started"),
    ("iis", "Cannot create a file when that file already exists. (Exception from HRESULT: 0x800700B7)", "win-iis-duplicate-site"),
    ("postgresql", "EDB installer exit code: 1638", "win-pg-installer-failed"),
    ("postgresql", "initdb failed with exit code 1.", "win-pg-initdb-failed"),
    ("postgresql", "PostgreSQL admin connection failed for instance 'pg1'.", "win-pg-connection-failed"),
    ("mysql", "MySQL service(s) already exist; pass -Version to target a series.", "win-mysql-service-exists"),
    ("mysql", "msiexec exit code 1603: Fatal error during installation. VCRUNTIME140.dll was not found", "win-vcredist-missing"),
    ("mysql", "Insufficient free storage on C:. Required estimate plus 20% headroom: 1073741824 bytes.", "win-disk-space-low"),
    ("docker", "Docker installer returned exit code 3010.", "win-reboot-pending"),
    ("docker", "error during connect: open //./pipe/docker_engine: The system cannot find the file specified.", "win-docker-engine-not-running"),
    ("iis", "Run PowerShell as Administrator.", "win-not-elevated"),
    ("nginx", "Website copy failed with robocopy exit code 16.", "win-robocopy-failed"),
]


def _run(software, message, suggested=None):
    return diagnose(
        f"{software} install script failed: {message}",
        [{"command": f"{software}Installation.ps1", "stdout": "", "stderr": message, "exit_code": 1}],
        os="windows", signatures=[message], suggested_issue_key=suggested,
        context={"software": software, "stage": f"install:{software}"},
    )


class WindowsKnowledgeTests(unittest.TestCase):
    def setUp(self):
        self._model = local_model.ENABLED
        local_model.ENABLED = False
        cases.reset_for_tests(os.path.join(tempfile.mkdtemp(), "cases.json"), enabled=False)

    def tearDown(self):
        local_model.ENABLED = self._model

    def test_windows_install_failures_match_their_own_pattern(self):
        for software, message, expected in CASES:
            with self.subTest(message=message):
                self.assertEqual(_run(software, message)["matched_id"], expected)

    def test_investigator_key_from_the_backend_is_honoured(self):
        for software, message, expected in CASES:
            with self.subTest(message=message):
                self.assertEqual(_run(software, message, suggested=expected)["matched_id"], expected)

    def test_kerberos_fixes_never_reach_a_software_install(self):
        for software, message, _ in CASES:
            result = _run(software, message)
            self.assertFalse(any(str(i).startswith("kerberos-") for i in result["matched_ids"]), message)

    def test_kerberos_flow_still_finds_kerberos_fixes(self):
        result = diagnose(
            "Domain controller script failed",
            [{"command": "KerberosDC.ps1", "stdout": "", "exit_code": 1,
              "stderr": "Import-Module ADDSDeployment: the specified module was not loaded"}],
            os="windows", context={"method": "kerberos", "stage": "kerberos-dc"},
        )
        self.assertEqual(result["matched_id"], "kerberos-dc-ad-module-missing")

    def test_windows_fix_allow_list(self):
        allowed = [
            "Start-Service W3SVC", "Restart-Service -Name Tomcat-web1",
            "Set-Service -Name postgresql-x64-16 -StartupType Automatic",
            "Install-WindowsFeature -Name Web-Server -IncludeManagementTools",
            "Enable-WindowsOptionalFeature -Online -FeatureName IIS-WebServerRole -All -NoRestart",
        ]
        refused = [
            "Stop-Service W3SVC", "Start-Service WinDefend",
            "Set-Service -Name W3SVC -StartupType Disabled", "Install-WindowsFeature Hyper-V",
            "Start-Service W3SVC; Stop-Computer",
            "Enable-WindowsOptionalFeature -Online -FeatureName Containers -Source x",
        ]
        for command in allowed:
            self.assertTrue(local_model.valid_fix_command(command, "windows"), command)
        for command in refused:
            self.assertFalse(local_model.valid_fix_command(command, "windows"), command)


if __name__ == "__main__":
    unittest.main()
