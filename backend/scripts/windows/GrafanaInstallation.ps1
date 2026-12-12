#requires -RunAsAdministrator
# Grafana OSS for Windows: the official MSI from dl.grafana.com (sha256-verified
# against the published .sha256 file), Windows service "Grafana", port and bind
# address in conf\custom.ini, admin password set through the HTTP API (never on
# a command line), optional Prometheus data source provisioned from a file.
# Same conventions as WindowsExporterInstallation.ps1.
[CmdletBinding()]
param([string]$ConfigPath = "$env:ProgramData\KubeForge\grafana\config\worker-config.json")
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$Root = "$env:ProgramData\KubeForge\grafana"
$LogDir="$Root\logs"; $AuditDir="$Root\audit"; $StatusDir="$Root\status"
$GrafanaDir = "$env:ProgramFiles\GrafanaLabs\grafana"
$ServiceName = 'Grafana'
New-Item -ItemType Directory -Force -Path $LogDir,$AuditDir,$StatusDir | Out-Null
$Stamp = Get-Date -Format yyyyMMdd-HHmmss
$Log="$LogDir\install-$Stamp.log"
$Audit="$AuditDir\audit-$Stamp.jsonl"
$OwnedMarker = Join-Path $StatusDir 'kubeforge-installed'
Start-Transcript -Path $Log -Append | Out-Null
function Audit($Step,$Result,$Detail=""){ @{time=(Get-Date).ToUniversalTime().ToString("o");step=$Step;result=$Result;detail=$Detail} | ConvertTo-Json -Compress | Add-Content $Audit }
function Fail($Message){
  $ErrorActionPreference = "Continue"
  Write-Host "ERROR: $Message"
  Audit "execution" "failed" $Message
  @{status="failed";message=$Message;updated_at=(Get-Date).ToUniversalTime().ToString("o")} | ConvertTo-Json -Depth 6 | Set-Content "$StatusDir\status.json" -Encoding UTF8
  try { Stop-Transcript | Out-Null } catch {}
  exit 1
}
# HTTP status of a Grafana API call with basic auth built in memory (no
# credentials on any command line). PowerShell 5.1 and 7 differ in how they
# report HTTP errors, so both are handled.
function Invoke-GrafanaApi([int]$Port, [string]$User, [string]$Password, [string]$Method, [string]$Path, [string]$Body = $null) {
  $pair = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("${User}:${Password}"))
  $params = @{ Uri = "http://127.0.0.1:$Port$Path"; Method = $Method; Headers = @{ Authorization = "Basic $pair" }; UseBasicParsing = $true; TimeoutSec = 10 }
  if ($Body) { $params.Body = $Body; $params.ContentType = 'application/json' }
  try { return [int](Invoke-WebRequest @params).StatusCode }
  catch {
    $resp = $_.Exception.Response
    if ($resp -and $resp.StatusCode) { return [int]$resp.StatusCode }
    return 0
  }
}
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  if (!(Test-Path -LiteralPath $ConfigPath)) { throw "Configuration not found: $ConfigPath" }
  $cfg = (Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json).grafana
  if (!$cfg) { throw "grafana section is missing from the configuration." }
  $version = [string]$cfg.version
  if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "grafana.version must look like 13.4.0." }
  $port = [int]$cfg.port
  if ($port -lt 1 -or $port -gt 65535) { throw "grafana.port must be between 1 and 65535." }
  $promUrl = [string]$cfg.prometheus_url
  if ($promUrl -and $promUrl -notmatch '^https?://[A-Za-z0-9._\[\]:-]+(/[A-Za-z0-9._~/-]*)?$') { throw "grafana.prometheus_url must be empty or http(s)://host:port." }
  $pwEnv = [string]$cfg.admin_password_env
  if ($pwEnv -notmatch '^[A-Z_][A-Z0-9_]{0,63}$') { throw "grafana.admin_password_env must name an environment variable." }
  $password = [Environment]::GetEnvironmentVariable($pwEnv)
  if (-not $password -or $password.Length -lt 8) { throw "The Grafana admin password (environment variable $pwEnv) must be at least 8 characters." }
  if ($password -match '["\\\r\n]') { throw "The Grafana admin password must not contain double quotes, backslashes or line breaks." }
  if ($password -eq 'admin') { throw "Choose an admin password other than the Grafana default." }
  Audit "config" "success" "version=$version;port=$port;prometheus_url=$promUrl"

  $required = [int64]$cfg.storage_required_bytes
  $free = (Get-PSDrive -Name ($env:SystemDrive.TrimEnd(':'))).Free
  if ($required -gt 0 -and $free -lt ($required + [math]::Ceiling($required * .2))) { throw "Insufficient free storage on $env:SystemDrive (required estimate plus 20% headroom)." }

  $existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if ($existing -and -not (Test-Path -LiteralPath $OwnedMarker)) {
    throw "KF_ALREADY_INSTALLED: Grafana is already installed on this VM (service $ServiceName). KubeForge stopped before changing it. Use the existing Grafana, or uninstall it first and re-run."
  }
  $listener = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    $owner = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
    $ours = $owner -and $owner.Path -and $owner.Path.StartsWith($GrafanaDir, [StringComparison]::OrdinalIgnoreCase)
    if (-not $ours) { throw "KF_PORT_IN_USE: Port $port is already in use by $($owner.ProcessName) (PID $($listener.OwningProcess)). Choose a different port; nothing was installed." }
  }

  if (-not [Environment]::Is64BitOperatingSystem) { throw "Grafana requires 64-bit Windows." }
  $installed = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -like 'Grafana*' -and [string]$_.DisplayVersion -like "$version*" } | Select-Object -First 1
  if ($existing -and $installed) {
    Write-Host "Grafana $version already installed by KubeForge; reusing it."
    Audit "msi_install" "skipped" "Grafana $version present"
  } else {
    $msiName = "grafana-$version.windows-amd64.msi"
    $base = "https://dl.grafana.com/oss/release"
    $msi = Join-Path $env:TEMP $msiName
    try { Invoke-WebRequest -Uri "$base/$msiName" -OutFile $msi -UseBasicParsing }
    catch { throw "Download failed: $base/$msiName. Check the version exists and outbound HTTPS to dl.grafana.com. $($_.Exception.Message)" }
    try { $sha = [string](Invoke-WebRequest -Uri "$base/$msiName.sha256" -UseBasicParsing -TimeoutSec 60).Content }
    catch { throw "Checksum download failed: $base/$msiName.sha256" }
    $expected = ($sha.Trim() -split '\s+')[0].ToLower()
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $msi).Hash.ToLower()
    if ($expected -ne $actual) { Remove-Item -LiteralPath $msi -Force; throw "Checksum mismatch for $msiName; nothing was installed." }
    Audit "checksum" "success" $actual
    $p = Start-Process -FilePath msiexec.exe -ArgumentList @('/i', "`"$msi`"", '/qn', '/norestart', "/l*v", "`"$LogDir\msi-$Stamp.log`"") -Wait -PassThru
    Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue
    if ($p.ExitCode -notin 0,3010) { throw "Grafana msiexec failed with exit code $($p.ExitCode) (1618 = another installation is in progress; retry after it finishes). MSI log: $LogDir\msi-$Stamp.log" }
    Audit "msi_install" "success" "exit=$($p.ExitCode)"
  }
  New-Item -ItemType File -Force -Path $OwnedMarker | Out-Null
  if (-not (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) { throw "The Grafana MSI did not register the $ServiceName service." }

  $bind = if ([bool]$cfg.remote_access) { '0.0.0.0' } else { '127.0.0.1' }
  $utf8 = New-Object Text.UTF8Encoding($false)
  $ini = @"
; Managed by KubeForge (GrafanaInstallation.ps1)
[server]
http_port = $port
http_addr = $bind
[analytics]
check_for_updates = false
"@
  [IO.File]::WriteAllText((Join-Path $GrafanaDir 'conf\custom.ini'), $ini, $utf8)
  $dsFile = Join-Path $GrafanaDir 'conf\provisioning\datasources\kubeforge-prometheus.yaml'
  if ($promUrl) {
    New-Item -ItemType Directory -Force -Path (Split-Path $dsFile) | Out-Null
    $ds = @"
# Managed by KubeForge (GrafanaInstallation.ps1)
apiVersion: 1
datasources:
  - name: Prometheus
    uid: kubeforge-prometheus
    type: prometheus
    access: proxy
    url: $promUrl
    isDefault: true
    editable: true
"@
    [IO.File]::WriteAllText($dsFile, $ds, $utf8)
    Audit "datasource" "success" $promUrl
  } elseif (Test-Path -LiteralPath $dsFile) { Remove-Item -LiteralPath $dsFile -Force; Audit "datasource" "removed" $dsFile }
  Audit "config_written" "success" "port=$port;bind=$bind"

  Set-Service -Name $ServiceName -StartupType Automatic
  Restart-Service -Name $ServiceName -Force
  $ok = $false
  for ($n = 0; $n -lt 90; $n++) {
    try {
      $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 3
      if ($health.database -eq 'ok') { $ok = $true; break }
    } catch {}
    Start-Sleep -Seconds 1
  }
  if (!$ok) { throw "Grafana did not become healthy on port $port. Check: Get-Service Grafana; Get-Content `"$GrafanaDir\data\log\grafana.log`" -Tail 30" }

  if ((Invoke-GrafanaApi $port 'admin' $password 'GET' '/api/user') -eq 200) {
    Write-Host "Admin password already set."
    Audit "admin_password" "verified" "admin"
  } else {
    $body = @{ oldPassword = 'admin'; newPassword = $password; confirmNew = $password } | ConvertTo-Json -Compress
    $code = Invoke-GrafanaApi $port 'admin' 'admin' 'PUT' '/api/user/password' $body
    if ($code -ne 200) { throw "Could not set the Grafana admin password (HTTP $code). If this Grafana already had another admin password, reset it with: grafana-cli.exe admin reset-admin-password" }
    if ((Invoke-GrafanaApi $port 'admin' $password 'GET' '/api/user') -ne 200) { throw "The new Grafana admin password was not accepted." }
    Audit "admin_password" "set" "admin"
  }
  $password = $null; $body = $null

  if ([bool]$cfg.remote_access) {
    $rule = Get-NetFirewallRule -DisplayName "Grafana-TCP-$port" -ErrorAction SilentlyContinue
    if (!$rule) { New-NetFirewallRule -DisplayName "Grafana-TCP-$port" -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Any | Out-Null }
    Audit "firewall" "success" "port=$port"
  } else { Audit "firewall" "skipped" "remote access disabled" }

  @{status="success";message="Grafana installation completed";version=$version;port=$port;updated_at=(Get-Date).ToUniversalTime().ToString("o")} | ConvertTo-Json -Depth 6 | Set-Content "$StatusDir\status.json" -Encoding UTF8
  # Optional callback: runs only when a URL is given; sends a summary, never logs or credentials.
  $endpoint=[Environment]::GetEnvironmentVariable('BACKEND_STATUS_ENDPOINT'); $token=[Environment]::GetEnvironmentVariable('API_TOKEN')
  if($endpoint){
    $headers=@{}; if($token){$headers.Authorization="Bearer $token"}
    try { Invoke-RestMethod -Method Post -Uri $endpoint -Headers $headers -ContentType "application/json" -Body (@{status="completed";software="grafana";version=$version;port=$port} | ConvertTo-Json) -TimeoutSec 15 | Out-Null } catch { Write-Warning "Backend callback failed; local status retained." }
  }
  Write-Host "Grafana $version is ready at http://<vm>:$port/ (service $ServiceName, bind $bind). Sign in as admin."
  Audit "execution" "success" "grafana $version"
} catch { Fail $_.Exception.Message }
finally { try { Stop-Transcript | Out-Null } catch {} }
