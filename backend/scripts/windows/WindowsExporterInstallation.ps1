#requires -RunAsAdministrator
# Prometheus windows_exporter: the official MSI from
# github.com/prometheus-community/windows_exporter (sha256-verified when the
# release publishes a checksum), Windows service "windows_exporter", metrics on
# http://<vm>:<port>/metrics. Same conventions as TomcatInstallation.ps1.
[CmdletBinding()]
param([string]$ConfigPath = "$env:ProgramData\KubeForge\windows-exporter\config\worker-config.json")
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$Root = "$env:ProgramData\KubeForge\windows-exporter"
$LogDir="$Root\logs"; $AuditDir="$Root\audit"; $StatusDir="$Root\status"
New-Item -ItemType Directory -Force -Path $LogDir,$AuditDir,$StatusDir | Out-Null
$Log="$LogDir\install-$(Get-Date -Format yyyyMMdd-HHmmss).log"
$Audit="$AuditDir\audit-$(Get-Date -Format yyyyMMdd-HHmmss).jsonl"
$OwnedMarker = Join-Path $StatusDir 'kubeforge-installed'
Start-Transcript -Path $Log -Append | Out-Null
function Audit($Step,$Result,$Detail=""){ @{time=(Get-Date).ToUniversalTime().ToString("o");step=$Step;result=$Result;detail=$Detail} | ConvertTo-Json -Compress | Add-Content $Audit }
function Fail($Message){
  # Do not use Write-Error here: $ErrorActionPreference is "Stop", so it would
  # throw before the failed status and audit record can be written.
  $ErrorActionPreference = "Continue"
  Write-Host "ERROR: $Message"
  Audit "execution" "failed" $Message
  @{status="failed";message=$Message;updated_at=(Get-Date).ToUniversalTime().ToString("o")} | ConvertTo-Json -Depth 6 | Set-Content "$StatusDir\status.json" -Encoding UTF8
  try { Stop-Transcript | Out-Null } catch {}
  exit 1
}
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  if (!(Test-Path -LiteralPath $ConfigPath)) { throw "Configuration not found: $ConfigPath" }
  $cfg=(Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json).windows_exporter
  if (!$cfg) { throw "windows_exporter section is missing from the configuration." }
  $version=[string]$cfg.version
  if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "windows_exporter.version must look like 0.31.3." }
  $port=[int]$cfg.port
  if ($port -lt 1 -or $port -gt 65535) { throw "windows_exporter.port must be between 1 and 65535." }
  $collectors=[string]$cfg.collectors
  if ($collectors -and $collectors -notmatch '^[a-z_]+(,[a-z_]+)*$') { throw "windows_exporter.collectors must be a comma-separated list such as cpu,memory,logical_disk,net,os,service,system." }
  Audit "config" "success" "version=$version;port=$port;collectors=$collectors"

  $required=[int64]$cfg.storage_required_bytes
  $free=(Get-PSDrive -Name ($env:SystemDrive.TrimEnd(':'))).Free
  if($required -gt 0 -and $free -lt ($required+[math]::Ceiling($required*.2))){ throw "Insufficient free storage on $env:SystemDrive (required estimate plus 20% headroom)." }

  $existing = Get-Service -Name 'windows_exporter' -ErrorAction SilentlyContinue
  if ($existing -and -not (Test-Path -LiteralPath $OwnedMarker)) {
    throw "KF_ALREADY_INSTALLED: windows_exporter is already installed on this VM (service windows_exporter). KubeForge stopped before changing it. Use the existing exporter, or uninstall it first and re-run."
  }
  $listener = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    $owner = (Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue).ProcessName
    if ($owner -ne 'windows_exporter') { throw "KF_PORT_IN_USE: Port $port is already in use by $owner. Choose a different port; nothing was installed." }
  }

  $arch = if ([Environment]::Is64BitOperatingSystem) { 'amd64' } else { throw "windows_exporter requires 64-bit Windows." }
  $msiName = "windows_exporter-$version-$arch.msi"
  $base = "https://github.com/prometheus-community/windows_exporter/releases/download/v$version"
  $msi = Join-Path $env:TEMP $msiName
  Invoke-WebRequest -Uri "$base/$msiName" -OutFile $msi -UseBasicParsing
  Audit "download" "success" $msiName
  try {
    $sums = (Invoke-WebRequest -Uri "$base/sha256sums.txt" -UseBasicParsing).Content
    $line = ($sums -split "`n" | Where-Object { $_ -match [regex]::Escape($msiName) } | Select-Object -First 1)
    if ($line) {
      $expected = ($line -split '\s+')[0].ToLower()
      $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $msi).Hash.ToLower()
      if ($expected -ne $actual) { throw "Checksum mismatch for $msiName; nothing was installed." }
      Audit "checksum" "success" $actual
    } else { Audit "checksum" "skipped" "no entry for $msiName in sha256sums.txt" }
  } catch [System.Net.WebException] { Audit "checksum" "skipped" "release has no sha256sums.txt" }

  $msiArgs = @('/i', "`"$msi`"", '/qn', '/norestart', "LISTEN_PORT=$port", 'ADDLOCAL=FirewallException')
  if ($collectors) { $msiArgs += "ENABLED_COLLECTORS=$collectors" }
  if (-not [bool]$cfg.remote_access) { $msiArgs = $msiArgs | Where-Object { $_ -ne 'ADDLOCAL=FirewallException' } }
  $p = Start-Process -FilePath msiexec.exe -ArgumentList $msiArgs -Wait -PassThru
  Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue
  if ($p.ExitCode -notin 0,3010) { throw "msiexec failed with exit code $($p.ExitCode) (1618 = another installation is in progress; retry after it finishes)." }
  Audit "msi_install" "success" "exit=$($p.ExitCode)"
  New-Item -ItemType File -Force -Path $OwnedMarker | Out-Null

  if ([bool]$cfg.remote_access) {
    $rule = Get-NetFirewallRule -DisplayName "WindowsExporter-TCP-$port" -ErrorAction SilentlyContinue
    if (!$rule) { New-NetFirewallRule -DisplayName "WindowsExporter-TCP-$port" -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Domain,Private | Out-Null }
    Audit "firewall" "success" "port=$port"
  } else { Audit "firewall" "skipped" "remote access disabled" }

  Start-Service -Name windows_exporter -ErrorAction SilentlyContinue
  $ok = $false
  for ($n = 0; $n -lt 20; $n++) {
    try {
      $body = (Invoke-WebRequest -Uri "http://127.0.0.1:$port/metrics" -UseBasicParsing -TimeoutSec 3).Content
      if ($body -match 'windows_exporter_build_info') { $ok = $true; break }
    } catch {}
    Start-Sleep -Seconds 1
  }
  if (!$ok) { throw "windows_exporter did not serve metrics on port $port. Check: Get-Service windows_exporter; Get-WinEvent -LogName Application -MaxEvents 20" }

  @{status="success";message="windows_exporter installation completed";version=$version;port=$port;updated_at=(Get-Date).ToUniversalTime().ToString("o")} | ConvertTo-Json -Depth 6 | Set-Content "$StatusDir\status.json" -Encoding UTF8
  # Optional callback: runs only when a URL is given; sends a summary, never logs or credentials.
  $endpoint=[Environment]::GetEnvironmentVariable('BACKEND_STATUS_ENDPOINT'); $token=[Environment]::GetEnvironmentVariable('API_TOKEN')
  if($endpoint){
    $headers=@{}; if($token){$headers.Authorization="Bearer $token"}
    try { Invoke-RestMethod -Method Post -Uri $endpoint -Headers $headers -ContentType "application/json" -Body (@{status="completed";software="windows-exporter";version=$version;port=$port} | ConvertTo-Json) -TimeoutSec 15 | Out-Null } catch { Write-Warning "Backend callback failed; local status retained." }
  }
  Write-Host "windows_exporter $version is serving http://<vm>:$port/metrics"
  Audit "execution" "success" "windows_exporter $version"
} catch { Fail $_.Exception.Message }
finally { try { Stop-Transcript | Out-Null } catch {} }
