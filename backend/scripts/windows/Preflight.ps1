# KubeForge Windows preflight. Runs BEFORE the real install script, as an
# Administrator, read-only: it changes nothing on the host. Fixes are applied
# separately by KubeForge AI (or chosen by the user) after this report.
#
# Why: an install script that fails late (for example on a busy port) has
# already downloaded/installed the software. Re-running it with a new port then
# stops with "already installed" and the port is never configured. Everything a
# script would fail on and that needs a user decision or a host repair is
# checked here first, before anything is installed.
#
# Input: -SpecB64, base64 of a UTF-8 JSON object:
#   { software, waitSeconds,
#     ports:   [ { port, ownService (regex or ""), ownPath (prefix or ""), ownHttpSys (bool) } ],
#     storage: [ { path, bytes } ],
#     nginxRoot }
# Output: one "KF_PF <json>" line per finding, then "KF_PF_DONE".
[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$SpecB64)
$ErrorActionPreference = 'Stop'
$spec = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($SpecB64)) | ConvertFrom-Json
function Emit($o) { Write-Output ('KF_PF ' + ($o | ConvertTo-Json -Compress -Depth 4)) }

# ------------------------------------------------------------------ ports
$services = @{}
try { Get-CimInstance Win32_Service -ErrorAction Stop | Where-Object { $_.ProcessId } | ForEach-Object { $services[[int]$_.ProcessId] += @([string]$_.Name) } } catch { }
$w3svc = [bool](Get-Service -Name 'W3SVC' -ErrorAction SilentlyContinue)

foreach ($p in @($spec.ports)) {
  $port = [int]$p.port
  $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
  if ($listeners.Count -eq 0) { Emit ([ordered]@{ check = 'port'; port = $port; status = 'free' }); continue }
  foreach ($procId in $listeners) {
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    $name = if ($proc) { $proc.ProcessName } else { 'unknown' }
    $exe = ''
    try { if ($proc -and $proc.Path) { $exe = [string]$proc.Path } } catch { }
    $svc = @($services[[int]$procId]) -join ','
    $owned = $false
    if ($p.ownService) { foreach ($s in @($services[[int]$procId])) { if ($s -match ('^(' + [string]$p.ownService + ')$')) { $owned = $true } } }
    if (-not $owned -and $p.ownPath -and $exe -and $exe.StartsWith([string]$p.ownPath, [StringComparison]::OrdinalIgnoreCase)) { $owned = $true }
    # IIS listens through http.sys (PID 4, "System"): an existing IIS binding on
    # this port is the IIS script's own business (it reuses/updates sites).
    if (-not $owned -and $p.ownHttpSys -and [int]$procId -eq 4 -and $w3svc) { $owned = $true }
    Emit ([ordered]@{ check = 'port'; port = $port; status = 'busy'; pid = [int]$procId; process = $name; unit = $svc; path = $exe; owned = $owned })
  }
}

# ---------------------------------------------------------------- storage
foreach ($s in @($spec.storage)) {
  $path = [Environment]::ExpandEnvironmentVariables([string]$s.path)
  $root = [IO.Path]::GetPathRoot($path)
  $drive = $null
  try { $drive = Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='{0}'" -f $root.TrimEnd('\')) -ErrorAction Stop } catch { }
  if (-not $drive) { Emit ([ordered]@{ check = 'storage'; path = $path; status = 'unknown' }); continue }
  $free = [int64]$drive.FreeSpace; $need = [int64]$s.bytes
  Emit ([ordered]@{ check = 'storage'; path = $path; probe = $root; required = $need; free = $free; status = $(if ($free -ge $need) { 'ok' } else { 'low' }) })
}

# ------------------------------------------------------- pending reboot
# Windows Update / component servicing waiting for a reboot makes feature
# installs (IIS), MSI installers (PostgreSQL) and Docker setup fail or hang.
$reboot = @()
if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') { $reboot += 'Component Based Servicing' }
if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') { $reboot += 'Windows Update' }
if ($reboot.Count) { Emit ([ordered]@{ check = 'reboot_pending'; status = 'bad'; detail = ($reboot -join ', ') }) }

# ----------------------------------------------- Windows Installer busy
# Another MSI install holds the global _MSIExecute mutex; a second install then
# fails with 1618. A fresh VM often runs updates right after first boot: wait.
function Test-MsiBusy {
  $m = $null
  try { if ([Threading.Mutex]::TryOpenExisting('Global\_MSIExecute', [ref]$m)) { $m.Dispose(); return $true } } catch [UnauthorizedAccessException] { return $true } catch { }
  return $false
}
$wait = [int]$spec.waitSeconds; $waited = 0
while ((Test-MsiBusy) -and $waited -lt $wait) { Start-Sleep -Seconds 5; $waited += 5 }
if (Test-MsiBusy) {
  $msi = @(Get-Process -Name msiexec, TiWorker, TrustedInstaller -ErrorAction SilentlyContinue | ForEach-Object { "$($_.ProcessName) PID $($_.Id)" }) -join ', '
  Emit ([ordered]@{ check = 'msi_busy'; status = 'bad'; detail = $msi; waited = $waited })
} elseif ($waited -gt 0) {
  Emit ([ordered]@{ check = 'msi_busy'; status = 'ok'; waited = $waited })
}

# ------------------------------------------------- software already present
if ($spec.software -eq 'nginx') {
  $root = [string]$spec.nginxRoot
  $prefix = $root.TrimEnd('\') + '\'
  $logDir = Join-Path $env:ProgramData 'KubeForge\nginx\logs'
  $owned = (Test-Path -LiteralPath (Join-Path $root 'kubeforge-installed')) -or [bool](Get-ChildItem -LiteralPath $logDir -Filter 'audit-*.jsonl' -ErrorAction SilentlyContinue | Select-String -SimpleMatch '"event":"nginx_downloaded"' -List -ErrorAction SilentlyContinue)
  $found = @()
  $cmd = Get-Command -Name 'nginx.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd -and -not $cmd.Source.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { $found += $cmd.Source }
  $found += @(Get-Service -Name 'nginx*' -ErrorAction SilentlyContinue | ForEach-Object { "service:$($_.Name)" })
  $found += @(Get-Process -Name 'nginx' -ErrorAction SilentlyContinue | Where-Object { -not ($_.Path -and $_.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) } | ForEach-Object { "process:$($_.Id)" })
  $common = Join-Path $env:SystemDrive 'nginx\nginx.exe'
  if (Test-Path -LiteralPath $common) { $found += $common }
  if ($found.Count) { Emit ([ordered]@{ check = 'present'; software = 'nginx'; status = 'present'; path = ($found -join '; '); owned = $false }) }
  elseif ((Test-Path -LiteralPath $root) -and (Get-ChildItem -LiteralPath $root -Filter 'nginx-*' -Directory -ErrorAction SilentlyContinue)) {
    Emit ([ordered]@{ check = 'present'; software = 'nginx'; status = 'present'; path = $root; owned = [bool]$owned })
  }
}

Write-Output 'KF_PF_DONE'
