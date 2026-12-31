"""
Faults the lab reproduces, each with the knowledge entry it has to prove.

LINUX: one throwaway container per case, so `inject` never has to be undone.
`trigger` must work before the fault, fail with it, and work after the fix.
Fixes never delete: a file taken out of use is moved to /var/backups/kubeforge.

Risk: the backend applies low AND medium risk by itself. A fix that could undo
something deliberate (repository, proxy, pin, mask) is high: a person approves.

WINDOWS: these errors need a real Windows host, so their fixes are NOT proven.
They are marked "syntax-only" and are always high risk.
"""

BACKUP = "mkdir -p /var/backups/kubeforge"
INSTALL = "apt-get install -y tree"


def _entry(entry_id, title, keywords, cause, action, description, command, risk, evidence, rollback=None, **extra):
    return {
        "id": entry_id, "title": title, "keywords": keywords, "root_cause": cause,
        "remediation": [{"action": action, "description": description, "command": command, "rollback": rollback}],
        "risk_level": risk, "os": "linux", "evidence_commands": evidence, **extra,
    }


LINUX = [
    {
        "trigger": INSTALL,
        "inject": "echo 'oldsvc root 755 /opt/oldsvc' >> /var/lib/dpkg/statoverride",
        "entry": _entry(
            "lnx-dpkg-statoverride-unknown-user", "dpkg stops: statoverride names a user or group that no longer exists",
            ["in statoverride file", "unknown system user '<word>' in statoverride", "unknown system group '<word>' in statoverride"],
            "A package's user or group was removed but its line is still in /var/lib/dpkg/statoverride, so dpkg refuses every install.",
            "remove_stale_statoverride", "Back up statoverride and drop only the lines whose user or group does not exist.",
            BACKUP + " && cp -a /var/lib/dpkg/statoverride /var/backups/kubeforge/statoverride.bak && "
            "while read -r u g m p; do case \"$u\" in '#'*) ;; *) getent passwd \"$u\" >/dev/null || continue;; esac; "
            "case \"$g\" in '#'*) ;; *) getent group \"$g\" >/dev/null || continue;; esac; echo \"$u $g $m $p\"; "
            "done < /var/backups/kubeforge/statoverride.bak > /var/lib/dpkg/statoverride",
            "medium", ["cat /var/lib/dpkg/statoverride"],
            rollback="cp -a /var/backups/kubeforge/statoverride.bak /var/lib/dpkg/statoverride"),
    },
    {
        "trigger": "apt-get update",
        "inject": "chmod 700 /tmp",
        "entry": _entry(
            "lnx-tmp-permissions-wrong", "/tmp is not writable for other users",
            ["couldn't create temporary file /tmp/", "couldn't create temporary file <path> for passing config to apt-key"],
            "/tmp lost its normal 1777 mode, so programs that drop root privileges (such as apt's _apt user) cannot create temporary files.",
            "restore_tmp_mode", "Restore the standard owner and mode of /tmp.",
            "chown root:root /tmp && chmod 1777 /tmp", "low", ["stat -c '%a %U:%G' /tmp"]),
    },
    {
        "trigger": "apt-get update",
        "inject": "echo 'deb http//deb.example.invalid/debian stable' > /etc/apt/sources.list.d/broken.list",
        "entry": _entry(
            "lnx-apt-source-malformed", "apt source file is malformed",
            ["malformed entry", "malformed entry <n> in list file", "malformed line <n> in source list", "malformed stanza <n> in source list"],
            "A file in /etc/apt/sources.list.d has a line apt cannot parse, which blocks every apt command.",
            "disable_malformed_source", "Move only the extra source file named in apt's own error to the backup folder. The main sources.list is never touched.",
            BACKUP + " && F=$(LC_ALL=C apt-get indextargets 2>&1 | grep -i malformed | grep -oE '/etc/apt/sources\\.list\\.d/[A-Za-z0-9._-]+' | sort -u) "
            "&& [ -n \"$F\" ] && mv -t /var/backups/kubeforge -- $F",
            "high", ["grep -rn . /etc/apt/sources.list.d/ | head -30"]),
    },
    {
        "trigger": "apt-get update",
        "inject": ". /etc/os-release; U=http://deb.debian.org/debian; [ \"$ID\" = ubuntu ] && U=http://archive.ubuntu.com/ubuntu; "
                  "echo \"deb [signed-by=/etc/apt/keyrings/a.gpg] $U $VERSION_CODENAME main\" > /etc/apt/sources.list.d/dup.list",
        "entry": _entry(
            "lnx-apt-signed-by-conflict", "Same apt repository is configured twice with different keys",
            ["conflicting values set for option signed-by"],
            "Two source files describe the same repository with different Signed-By keys, often after adding a vendor repository twice, so apt cannot read any source.",
            "disable_duplicate_source", "Find the extra .list file whose removal makes the sources readable again and move only that file to the backup folder.",
            BACKUP + " && for f in $(ls -t /etc/apt/sources.list.d/*.list 2>/dev/null); do mv -- \"$f\" /var/backups/kubeforge/; "
            "if ! LC_ALL=C apt-get indextargets 2>&1 | grep -qi 'conflicting values set for option signed-by'; then exit 0; fi; "
            "mv -- \"/var/backups/kubeforge/$(basename \"$f\")\" \"$f\"; done; exit 1",
            "high", ["grep -rniE 'signed-by|^deb|^uris' /etc/apt/sources.list /etc/apt/sources.list.d/ | head -30"]),
    },
    {
        "trigger": INSTALL,
        "inject": "echo 'Acquire::http::Proxy \"http://127.0.0.1:9\";' > /etc/apt/apt.conf.d/95proxy",
        "entry": _entry(
            "lnx-apt-proxy-unreachable", "apt is configured to use a proxy that does not answer",
            ["could not connect to <ip>:<port> (<ip>). - connect (111: connection refused)", "unable to connect to <ip>:<port>:", "acquire::http::proxy"],
            "A leftover Acquire proxy setting points to a proxy that is not running, so every package download is refused.",
            "disable_dead_apt_proxy", "Test the configured proxy; only when it does not answer, comment out the proxy lines (with a backup).",
            BACKUP + " && P=$(apt-config dump | sed -nE 's/^Acquire::https?::Proxy \"https?:\\/\\/([^\"\\/]+)\\/?\";$/\\1/Ip' | head -1) && [ -n \"$P\" ] "
            "&& ! timeout 5 bash -c \"exec 3<>/dev/tcp/${P%:*}/${P##*:}\" 2>/dev/null "
            "&& for f in $(grep -rliE '^[^/#]*Acquire::https?::Proxy' /etc/apt/apt.conf /etc/apt/apt.conf.d 2>/dev/null); do "
            "cp -a \"$f\" /var/backups/kubeforge/ && sed -i -E 's|^([^/#]*Acquire::https?::Proxy)|// \\1|I' \"$f\"; done",
            "high", ["apt-config dump | grep -i proxy"]),
    },
    {
        "trigger": INSTALL,
        # apt prints the same text for an outdated package list, which is far more
        # common and has a safe fix. This entry must not take its place.
        "ambiguous_with": "inst-apt-stale-index",
        "inject": "printf 'Package: tree\\nPin: release *\\nPin-Priority: -1\\n' > /etc/apt/preferences.d/99-block",
        "entry": _entry(
            "lnx-apt-package-pinned-out", "Package is blocked by an apt pin",
            ["has no installation candidate", "is not available, but is referred to by another package"],
            "A file in /etc/apt/preferences.d gives the package a negative priority, so apt acts as if it does not exist.",
            "disable_negative_pin", "Move only the preference files with a negative priority to the backup folder. Stops when there are none, because then the cause is different.",
            BACKUP + " && F=$(grep -lE '^Pin-Priority:[[:space:]]*-' /etc/apt/preferences.d/* 2>/dev/null) && [ -n \"$F\" ] && mv -t /var/backups/kubeforge -- $F",
            "high", ["grep -rn . /etc/apt/preferences.d/ | head -20"]),
    },
    {
        "trigger": INSTALL,
        "run_args": ["--tmpfs", "/var/cache/apt/archives:size=2m"],
        "inject": "head -c 2088960 /dev/zero > /var/cache/apt/archives/old_1_all.deb",
        "entry": _entry(
            "lnx-apt-cache-full", "No space left for apt's package cache",
            ["you don't have enough free space in /var/cache/apt/archives", "don't have enough free space in <path>"],
            "The filesystem holding /var/cache/apt/archives is full, often with old downloaded packages.",
            "clean_apt_cache", "Remove downloaded package files that apt can fetch again.",
            "apt-get clean", "low", ["df -h /var/cache/apt/archives"]),
    },
    {
        "trigger": "curl -sS -o /dev/null https://deb.debian.org/",
        "inject": ": > /etc/ssl/certs/ca-certificates.crt",
        "entry": _entry(
            "lnx-ca-bundle-broken", "System CA certificate bundle is empty or damaged",
            ["error setting certificate file: /etc/ssl/certs/ca-certificates.crt", "error setting certificate verify locations",
             "curl: (77)", "error adding trust anchors from file"],
            "/etc/ssl/certs/ca-certificates.crt is empty, missing or damaged, so no HTTPS certificate can be checked.",
            "rebuild_ca_bundle", "Rebuild the CA bundle from the installed ca-certificates package.",
            "update-ca-certificates --fresh", "low", ["ls -l /etc/ssl/certs/ca-certificates.crt"]),
    },
    {
        "trigger": INSTALL,
        "inject": "mkdir -p /root/p/DEBIAN && printf 'Package: labapp\\nVersion: 1\\nArchitecture: all\\nMaintainer: lab\\nDepends: bc\\nDescription: lab\\n' "
                  "> /root/p/DEBIAN/control && dpkg-deb -b /root/p /root/labapp.deb && { dpkg --force-depends -i /root/labapp.deb || true; }",
        "entry": _entry(
            "lnx-apt-unmet-dependencies", "A half-installed package blocks apt (unmet dependencies)",
            ["unmet dependencies. try 'apt --fix-broken install'", "try 'apt --fix-broken install' with no packages",
             "you might want to run 'apt --fix-broken install'"],
            "A package was installed with dpkg while its dependencies were missing, and apt refuses new installs until that is repaired.",
            "fix_broken_install", "Install the missing dependencies. Stops if apt would have to remove any package.",
            "DEBIAN_FRONTEND=noninteractive apt-get --fix-broken --no-remove install -y",
            "medium", ["apt-get check 2>&1 | tail -10"]),
    },
    {
        "needs_systemd": True,
        "setup": "printf '[Service]\\nExecStart=/bin/sleep infinity\\n' > /usr/lib/systemd/system/nginx.service && systemctl daemon-reload",
        "trigger": "systemctl restart nginx",
        "inject": "systemctl mask nginx",
        "entry": _entry(
            "lnx-systemd-unit-masked", "Service cannot start because its systemd unit is masked",
            ["unit <word> is masked", "loaded: masked"],
            "The unit is masked (linked to /dev/null), so systemd refuses to start it.",
            "unmask_known_service", "Unmask only services KubeForge works with. A mask can be deliberate, so a person confirms.",
            "M=$(systemctl list-unit-files --state=masked --no-legend | awk '{print $1}' | "
            "grep -E '^(nginx|redis-server|postgresql|mysql|docker|containerd|kubelet|grafana-server|prometheus)\\.service$'); "
            "[ -n \"$M\" ] && systemctl unmask $M",
            "high", ["systemctl list-unit-files --state=masked --no-legend"]),
    },
]

# Failures the knowledge base does not cover: it must not name a confident fix.
UNKNOWN = [
    {"id": "unknown-segfault", "trigger": "bash -c 'echo starting labd; kill -SEGV $$'"},
    {"id": "unknown-python-app", "trigger": "python3 -c 'import json; json.loads(\"{bad\")'"},
]


def _win(entry_id, title, keywords, cause, action, description, command, evidence):
    return {**_entry(entry_id, title, keywords, cause, action, description, command, "high", evidence),
            "os": "windows", "verification": "syntax-only"}


NET = "HKLM:\\SOFTWARE\\Microsoft\\.NETFramework\\v4.0.30319"
NET32 = "HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\.NETFramework\\v4.0.30319"

# (entry, a log as it appears in a session). Logs are hand-written: they measure
# whether the error is recognised, not whether the fix works.
WINDOWS = [
    (_win("win-tls12-disabled", "PowerShell cannot make a TLS 1.2 connection",
          ["could not create ssl/tls secure channel", "they do not possess a common algorithm"],
          "Windows PowerShell 5.1 uses .NET Framework defaults that can leave out TLS 1.2, which most download sites require.",
          "enable_dotnet_strong_crypto", "Let .NET Framework use the system's TLS versions. New PowerShell processes pick it up.",
          f"foreach($k in '{NET}','{NET32}'){{ if(-not (Test-Path $k)){{ New-Item -Path $k -Force | Out-Null }}; "
          "Set-ItemProperty -Path $k -Name SchUseStrongCrypto -Value 1 -Type DWord; Set-ItemProperty -Path $k -Name SystemDefaultTlsVersions -Value 1 -Type DWord }",
          ["[Net.ServicePointManager]::SecurityProtocol"]),
     "Invoke-WebRequest : The request was aborted: Could not create SSL/TLS secure channel.\nAt C:\\setup.ps1:14 char:1\n+ Invoke-WebRequest -Uri $url -OutFile $zip"),
    (_win("win-nuget-provider-missing", "NuGet provider is missing for Install-Module",
          ["nuget provider is required to continue", "powershellget requires nuget provider version", "unable to find package provider 'nuget'"],
          "PowerShellGet needs the NuGet package provider, and an unattended session cannot answer the install prompt.",
          "install_nuget_provider", "Install the NuGet provider for all users without a prompt.",
          "[Net.ServicePointManager]::SecurityProtocol=[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; "
          "Install-PackageProvider -Name NuGet -MinimumVersion 2.8.5.201 -Force -Scope AllUsers | Out-Null",
          ["Get-PackageProvider -ListAvailable | Select-Object Name,Version | Out-String"]),
     "Install-Module : Exception calling \"ShouldContinue\"\nNuGet provider is required to continue\nPowerShellGet requires NuGet provider version '2.8.5.201' or newer to interact with NuGet-based repositories."),
    (_win("win-update-service-disabled", "Windows Update service is disabled, so features cannot install",
          ["0x80070422", "either because it is disabled or because it has no enabled devices"],
          "Feature installation needs the Windows Update service (wuauserv), but it is disabled.",
          "enable_wuauserv", "Set the Windows Update service to manual start and start it.",
          "Set-Service -Name wuauserv -StartupType Manual; Start-Service -Name wuauserv",
          ["Get-CimInstance Win32_Service -Filter \"Name='wuauserv'\" | Select-Object Name,State,StartMode | Out-String"]),
     "Install-WindowsFeature : The request to add or remove features on the specified server failed.\nError: 0x80070422"),
    (_win("win-feature-source-missing", "Windows feature source files are missing",
          ["0x800f081f", "0x800f0906", "the source files could not be found"],
          "The component store does not have the feature's files and Windows could not download them.",
          "repair_component_store", "Repair the component store from Windows Update, then run the install again. This can take a long time.",
          "Repair-WindowsImage -Online -RestoreHealth -NoRestart",
          ["Get-WindowsFeature | Where-Object InstallState -eq 'Removed' | Select-Object Name | Out-String"]),
     "Install-WindowsFeature : The request to add or remove features on the specified server failed.\nThe source files could not be found. Error: 0x800f081f"),
    (_win("win-msi-service-unavailable", "Windows Installer service cannot be accessed",
          ["the windows installer service could not be accessed", "msiexec failed with exit code 1601"],
          "The Windows Installer service (msiserver) is disabled or not registered correctly.",
          "enable_msiserver", "Set the Windows Installer service back to manual start and start it.",
          "& sc.exe config msiserver start= demand; if($LASTEXITCODE -ne 0){ throw \"sc.exe exit $LASTEXITCODE\" }; Start-Service -Name msiserver",
          ["Get-CimInstance Win32_Service -Filter \"Name='msiserver'\" | Select-Object Name,State,StartMode | Out-String"]),
     "Grafana msiexec failed with exit code 1601\nThe Windows Installer Service could not be accessed. This can occur if the Windows Installer is not correctly installed."),
    (_win("win-winrm-trustedhosts", "WinRM refuses a computer that is not in TrustedHosts",
          ["must be added to the trustedhosts configuration setting", "if the authentication scheme is different from kerberos"],
          "The two computers do not share a domain, so WinRM needs HTTPS or an explicit TrustedHosts entry.",
          "configure_winrm_trust", "Connect over WinRM HTTPS (5986), or add the exact target: Set-Item WSMan:\\localhost\\Client\\TrustedHosts -Value '<target-ip>' -Concatenate. Never use '*'.",
          None, ["Get-Item WSMan:\\localhost\\Client\\TrustedHosts | Out-String"]),
     "New-PSSession : [10.0.0.8] Connecting to remote server 10.0.0.8 failed: The WinRM client cannot process the request. If the authentication scheme is different from Kerberos, or if the client computer is not joined to a domain, then HTTPS transport must be used or the destination machine must be added to the TrustedHosts configuration setting."),
    (_win("win-domain-trust-broken", "Computer lost its trust with the domain",
          ["the trust relationship between this workstation and the primary domain failed", "computer account for this workstation trust relationship"],
          "The computer account password no longer matches the one in Active Directory, often after restoring a snapshot.",
          "repair_secure_channel", "Repair it with a domain account: Test-ComputerSecureChannel -Repair -Credential (Get-Credential).",
          None, ["Test-ComputerSecureChannel"]),
     "Get-ADUser : The trust relationship between this workstation and the primary domain failed.\n+ CategoryInfo : NotSpecified: (:) [Get-ADUser]"),
    (_win("win-file-in-use", "File is locked by another process",
          ["because it is being used by another process"],
          "Another program still has the file open, so it cannot be replaced.",
          "stop_process_holding_file", "Find the program that has the file open (Resource Monitor, CPU tab, Associated Handles), close it, and run again.",
          None, ["Get-Process | Select-Object -First 15 Name,Id,Path | Out-String"]),
     "Copy-Item : The process cannot access the file 'C:\\nginx\\nginx.exe' because it is being used by another process.\n+ CategoryInfo : NotSpecified: (:) [Copy-Item], IOException"),
]

# More Linux faults, by area. They use the helpers above, so they are loaded last.
from importlib import import_module  # noqa: E402
from importlib.util import find_spec  # noqa: E402

for _area in ("faults_packages", "faults_services"):
    if find_spec(_area):
        LINUX += import_module(_area).LINUX
