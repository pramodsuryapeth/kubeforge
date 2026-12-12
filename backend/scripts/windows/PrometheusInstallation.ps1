#requires -RunAsAdministrator
# Prometheus for Windows: the official zip from github.com/prometheus/prometheus
# (sha256-verified), run at boot by the SYSTEM scheduled task
# "KubeForge-Prometheus" (prometheus.exe is not a Windows service and needs no
# third-party wrapper this way), web UI and API on http://<vm>:<port>/.
# Scrape targets live in a file_sd file (config\targets\kubeforge.json) so they
# can be changed without touching prometheus.yml.
# Same conventions as WindowsExporterInstallation.ps1.
[CmdletBinding()]
param([string]$ConfigPath = "$env:ProgramData\KubeForge\prometheus\config\worker-config.json")
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$Root = "$env:ProgramData\KubeForge\prometheus"
$LogDir="$Root\logs"; $AuditDir="$Root\audit"; $StatusDir="$Root\status"
$RuntimeDir = "$Root\runtime"; $ConfDir = "$Root\config"; $TargetsDir = "$ConfDir\targets"
$TaskName = 'KubeForge-Prometheus'
New-Item -ItemType Directory -Force -Path $LogDir,$AuditDir,$StatusDir | Out-Null
$Stamp = Get-Date -Format yyyyMMdd-HHmmss
$Log="$LogDir\install-$Stamp.log"
$Audit="$AuditDir\audit-$Stamp.jsonl"
$ServiceLog = "$LogDir\prometheus-service.log"
$OwnedMarker = Join-Path $StatusDir 'kubeforge-installed'
Start-Transcript -Path $Log -Append | Out-Null
function Audit($Step,$Result,$Detail=""){ @{time=(Get-Date).ToUniversalTime().ToString("o");step=$Step;result=$Result;detail=$Detail} | ConvertTo-Json -Compress | Add-Content $Audit }
function Fail($Message){
  # Not Write-Error: with $ErrorActionPreference = "Stop" it would throw before
  # the failed status and audit record are written.
  $ErrorActionPreference = "Continue"
  Write-Host "ERROR: $Message"
  Audit "execution" "failed" $Message
  @{status="failed";message=$Message;updated_at=(Get-Date).ToUniversalTime().ToString("o")} | ConvertTo-Json -Depth 6 | Set-Content "$StatusDir\status.json" -Encoding UTF8
  try { Stop-Transcript | Out-Null } catch {}
  exit 1
}
function Get-Http([string]$Uri, [int]$Timeout = 5) {
  # Windows PowerShell 5.1 and PowerShell 7 throw different exception types on
  # HTTP errors; callers only need "worked or not".
  try { return (Invoke-WebRequest -Uri $Uri -UseBasicParsing -TimeoutSec $Timeout) } catch { return $null }
}
function Stop-OurPrometheus {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  # Stopping the task ends cmd.exe; make sure its prometheus.exe child goes too.
  Get-Process -Name prometheus -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -and $_.Path.StartsWith($RuntimeDir, [StringComparison]::OrdinalIgnoreCase) } |
    Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
}
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  if (!(Test-Path -LiteralPath $ConfigPath)) { throw "Configuration not found: $ConfigPath" }
  $cfg = (Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json).prometheus
  if (!$cfg) { throw "prometheus section is missing from the configuration." }
  $version = [string]$cfg.version
  if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "prometheus.version must look like 3.13.7." }
  $port = [int]$cfg.port
  if ($port -lt 1 -or $port -gt 65535) { throw "prometheus.port must be between 1 and 65535." }
  $dataDir = if ($cfg.data_dir) { [string]$cfg.data_dir } else { "$Root\data" }
  if ($dataDir -notmatch '^[A-Za-z]:\\') { throw "prometheus.data_dir must be an absolute Windows path such as C:\ProgramData\KubeForge\prometheus\data." }
  $retention = if ($cfg.retention) { [string]$cfg.retention } else { '15d' }
  if ($retention -notmatch '^\d{1,5}(h|d|w|y)$') { throw "prometheus.retention must look like 15d." }
  $interval = if ($cfg.scrape_interval) { [string]$cfg.scrape_interval } else { '15s' }
  if ($interval -notmatch '^\d{1,4}(s|m)$') { throw "prometheus.scrape_interval must look like 15s." }
  $jobs = @()
  foreach ($t in @($cfg.targets)) {
    if ($null -eq $t) { continue }
    $job = [string]$t.job
    if ($job -notmatch '^[A-Za-z0-9_-]{1,40}$' -or $job -eq 'prometheus') { throw "Scrape job name '$job' is invalid (letters, digits, _ and -, not 'prometheus')." }
    if ($jobs.job -contains $job) { throw "Scrape job '$job' is listed twice." }
    $hosts = @($t.targets | ForEach-Object { [string]$_ })
    if ($hosts.Count -eq 0) { throw "Scrape job '$job' has no targets." }
    foreach ($h in $hosts) { if ($h -notmatch '^([A-Za-z0-9._-]{1,253}|\[[0-9A-Fa-f:]{2,45}\]):\d{1,5}$') { throw "Scrape target '$h' must look like host:port." } }
    $jobs += [pscustomobject]@{ job = $job; targets = $hosts }
  }
  Audit "config" "success" "version=$version;port=$port;jobs=$(($jobs.job) -join ',')"

  $required = [int64]$cfg.storage_required_bytes
  $drive = Get-PSDrive -Name $dataDir.Substring(0,1)
  if ($required -gt 0 -and $drive.Free -lt ($required + [math]::Ceiling($required * .2))) { throw "Insufficient free storage on $($dataDir.Substring(0,2)) (required estimate plus 20% headroom)." }

  # A Prometheus KubeForge did not install is not ours: stop before changing anything.
  $foreign = @()
  $foreign += @(Get-Service -Name 'prometheus*' -ErrorAction SilentlyContinue | ForEach-Object { "service:$($_.Name)" })
  $foreign += @(Get-Process -Name prometheus -ErrorAction SilentlyContinue |
    Where-Object { -not ($_.Path -and $_.Path.StartsWith($RuntimeDir, [StringComparison]::OrdinalIgnoreCase)) } | ForEach-Object { "process:$($_.Id)" })
  if ($foreign.Count) {
    throw "KF_ALREADY_INSTALLED: Prometheus is already installed/present on this VM ($($foreign -join '; ')). KubeForge stopped before changing it. Use the existing Prometheus, or uninstall it first and re-run."
  }
  $listener = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    $owner = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
    $ours = $owner -and $owner.Path -and $owner.Path.StartsWith($RuntimeDir, [StringComparison]::OrdinalIgnoreCase)
    if (-not $ours) { throw "KF_PORT_IN_USE: Port $port is already in use by $($owner.ProcessName) (PID $($listener.OwningProcess)). Choose a different port; nothing was installed." }
  }

  if (-not [Environment]::Is64BitOperatingSystem) { throw "Prometheus requires 64-bit Windows." }
  $name = "prometheus-$version.windows-amd64"
  $promHome = Join-Path $RuntimeDir $name
  $exe = Join-Path $promHome 'prometheus.exe'; $promtool = Join-Path $promHome 'promtool.exe'
  if ((Test-Path -LiteralPath $exe) -and (Test-Path -LiteralPath $promtool)) {
    Write-Host "Prometheus $version already installed by KubeForge; reusing it."
    Audit "download" "skipped" "reusing $promHome"
  } else {
    $base = "https://github.com/prometheus/prometheus/releases/download/v$version"
    $tmp = Join-Path $env:TEMP "kf-prometheus-$Stamp"
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    $zip = Join-Path $tmp "$name.zip"
    try { Invoke-WebRequest -Uri "$base/$name.zip" -OutFile $zip -UseBasicParsing }
    catch { throw "Download failed: $base/$name.zip. Check the version exists and outbound HTTPS to github.com. $($_.Exception.Message)" }
    $sums = Get-Http "$base/sha256sums.txt" 60
    if (-not $sums) { throw "Checksum list download failed: $base/sha256sums.txt" }
    $line = ([string]$sums.Content -split "`n" | Where-Object { $_ -match (" " + [regex]::Escape("$name.zip") + '\s*$') } | Select-Object -First 1)
    if (-not $line) { throw "sha256sums.txt has no entry for $name.zip." }
    $expected = ($line.Trim() -split '\s+')[0].ToLower()
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLower()
    if ($expected -ne $actual) { throw "Checksum mismatch for $name.zip; nothing was installed." }
    Audit "checksum" "success" $actual
    New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
    Expand-Archive -LiteralPath $zip -DestinationPath $RuntimeDir -Force
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    if (-not (Test-Path -LiteralPath $exe)) { throw "The Prometheus archive did not contain $name\prometheus.exe." }
    Audit "install" "success" $promHome
  }
  New-Item -ItemType File -Force -Path $OwnedMarker | Out-Null

  New-Item -ItemType Directory -Force -Path $dataDir,$TargetsDir | Out-Null
  $sd = @($jobs | ForEach-Object { [ordered]@{ targets = @($_.targets); labels = [ordered]@{ job = $_.job } } })
  $sdJson = if ($sd.Count) { ConvertTo-Json -InputObject $sd -Depth 5 } else { '[]' }
  $targetsGlob = ($TargetsDir -replace '\\','/') + '/*.json'
  $yaml = @"
# Managed by KubeForge (PrometheusInstallation.ps1). Re-running the installer
# rewrites this file; add scrape targets in $TargetsDir\*.json instead.
global:
  scrape_interval: $interval
  evaluation_interval: $interval
scrape_configs:
  - job_name: prometheus
    static_configs:
      - targets: ['127.0.0.1:$port']
  - job_name: kubeforge-targets
    file_sd_configs:
      - files: ['$targetsGlob']
"@
  $conf = Join-Path $ConfDir 'prometheus.yml'
  $newConf = Join-Path $ConfDir 'prometheus.yml.new'
  # UTF-8 without BOM: Prometheus rejects a BOM at the start of YAML/JSON.
  $utf8 = New-Object Text.UTF8Encoding($false)
  [IO.File]::WriteAllText($newConf, $yaml, $utf8)
  [IO.File]::WriteAllText((Join-Path $TargetsDir 'kubeforge.json'), $sdJson, $utf8)
  $check = & $promtool check config $newConf 2>&1
  if ($LASTEXITCODE -ne 0) { Remove-Item -LiteralPath $newConf -Force; throw "promtool rejected the generated configuration: $($check -join ' ')" }
  if ((Test-Path -LiteralPath $conf) -and ((Get-FileHash $conf).Hash -ne (Get-FileHash $newConf).Hash)) { Copy-Item -LiteralPath $conf -Destination "$conf.bak-$Stamp" -Force }
  Move-Item -LiteralPath $newConf -Destination $conf -Force
  Audit "config_written" "success" $conf

  $listen = if ([bool]$cfg.remote_access) { ":$port" } else { "127.0.0.1:$port" }
  $promArgs = "--config.file=`"$conf`" --storage.tsdb.path=`"$dataDir`" --storage.tsdb.retention.time=$retention --web.listen-address=$listen"
  Stop-OurPrometheus
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument "/d /c `"`"$exe`" $promArgs >> `"$ServiceLog`" 2>&1`"" -WorkingDirectory $promHome
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Prometheus (KubeForge)' | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  Audit "scheduled_task" "success" "$TaskName;listen=$listen;retention=$retention"

  $ok = $false
  for ($n = 0; $n -lt 60; $n++) {
    $r = Get-Http "http://127.0.0.1:$port/-/ready" 3
    if ($r -and [string]$r.Content -match 'Ready') { $ok = $true; break }
    Start-Sleep -Seconds 1
  }
  if (!$ok) {
    $state = (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue).State
    if ($state -ne 'Running') { throw "Prometheus scheduled task $TaskName did not start (state: $state). See $ServiceLog" }
    throw "Prometheus did not become ready on port $port. Check: Get-ScheduledTask $TaskName; Get-Content $ServiceLog -Tail 30"
  }

  if ([bool]$cfg.remote_access) {
    $rule = Get-NetFirewallRule -DisplayName "Prometheus-TCP-$port" -ErrorAction SilentlyContinue
    if (!$rule) { New-NetFirewallRule -DisplayName "Prometheus-TCP-$port" -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Any | Out-Null }
    Audit "firewall" "success" "port=$port"
  } else { Audit "firewall" "skipped" "remote access disabled" }

  @{status="success";message="Prometheus installation completed";version=$version;port=$port;updated_at=(Get-Date).ToUniversalTime().ToString("o")} | ConvertTo-Json -Depth 6 | Set-Content "$StatusDir\status.json" -Encoding UTF8
  # Optional callback: runs only when a URL is given; sends a summary, never logs or credentials.
  $endpoint=[Environment]::GetEnvironmentVariable('BACKEND_STATUS_ENDPOINT'); $token=[Environment]::GetEnvironmentVariable('API_TOKEN')
  if($endpoint){
    $headers=@{}; if($token){$headers.Authorization="Bearer $token"}
    try { Invoke-RestMethod -Method Post -Uri $endpoint -Headers $headers -ContentType "application/json" -Body (@{status="completed";software="prometheus";version=$version;port=$port} | ConvertTo-Json) -TimeoutSec 15 | Out-Null } catch { Write-Warning "Backend callback failed; local status retained." }
  }
  Write-Host "Prometheus $version is ready at http://<vm>:$port/ (task $TaskName, listen $listen, retention $retention)"
  Audit "execution" "success" "prometheus $version"
} catch { Fail $_.Exception.Message }
finally { try { Stop-Transcript | Out-Null } catch {} }
