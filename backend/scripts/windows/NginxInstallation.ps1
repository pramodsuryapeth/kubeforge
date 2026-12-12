#requires -Version 5.1
# NGINX + EdgeCraft native Windows installer. Uses built-in PowerShell JSON support.
[CmdletBinding()]
param(
  [string]$ConfigPath = (Join-Path $PSScriptRoot '..\config\nginx-config.example.json'),
  [string]$WebsitePath = ''
)
$ErrorActionPreference = 'Stop'
$script:LogFile = $null; $script:AuditFile = $null; $script:StatusFile = $null
$script:Started = (Get-Date).ToUniversalTime().ToString('o')
function Write-Log([string]$Message) {
  $line = "[{0}] {1}" -f (Get-Date -Format o), $Message
  Write-Host $line
  if ($script:LogFile) { Add-Content -LiteralPath $script:LogFile -Value $line }
}
function Write-Audit([string]$Event, [string]$Detail='') {
  $row = [ordered]@{timestamp=(Get-Date).ToUniversalTime().ToString('o');event=$Event;detail=$Detail}
  if ($script:AuditFile) { Add-Content -LiteralPath $script:AuditFile -Value ($row | ConvertTo-Json -Compress) }
}
function Write-Status([string]$State,[string]$Message) {
  if ($script:StatusFile) {
    [ordered]@{status=$State;message=$Message;started_at=$script:Started;updated_at=(Get-Date).ToUniversalTime().ToString('o')} |
      ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $script:StatusFile -Encoding UTF8
  }
}
function Assert-Admin {
  $id=[Security.Principal.WindowsIdentity]::GetCurrent()
  $p=New-Object Security.Principal.WindowsPrincipal($id)
  if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run PowerShell as Administrator.' }
}
function Get-FreeBytes([string]$Path) {
  $resolved=[IO.Path]::GetPathRoot([Environment]::ExpandEnvironmentVariables($Path))
  $drive=Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='{0}'" -f $resolved.TrimEnd('\'))
  if (-not $drive) { throw "Cannot determine free storage for $Path" }
  return [int64]$drive.FreeSpace
}
function Test-PortAvailable([int]$Port,[string]$InstanceName) {
  $listener=Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    $pidFile=Join-Path $script:Root "instances\$InstanceName\logs\nginx.pid"
    if (Test-Path $pidFile) {
      $pidText=(Get-Content $pidFile -Raw).Trim()
      if ($pidText -match '^\d+$' -and [int]$pidText -eq $listener.OwningProcess) { return }
    }
    throw "TCP port $Port is already in use by PID $($listener.OwningProcess). Change the Listen port for '$InstanceName' in the KubeForge install form to a free port, then re-run."
  }
}
function Deploy-Website([string]$Source,[string]$Destination,[bool]$Overwrite) {
  if ((Test-Path (Join-Path $Destination 'index.html')) -and -not $Overwrite) {
    Write-Log "Website already exists at $Destination; preserving it."
    Write-Audit 'website_deploy_skipped' $Destination
    return
  }
  $existing=@(Get-ChildItem -LiteralPath $Destination -Force -ErrorAction SilentlyContinue)
  if ($existing.Count -gt 0 -and -not $Overwrite) {
    throw "Web root $Destination is non-empty but has no index.html. Review/backup it and set overwrite_website=true only if replacement is intended."
  }
  New-Item -ItemType Directory -Force -Path $Destination | Out-Null
  $robocopyArgs=@($Source,$Destination,'/E')
  if ($Overwrite) { $robocopyArgs += '/IS'; $robocopyArgs += '/IT' } else { $robocopyArgs += '/XC'; $robocopyArgs += '/XN'; $robocopyArgs += '/XO' }
  & robocopy @robocopyArgs | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Website copy failed with robocopy exit code $LASTEXITCODE." }
  Write-Audit 'website_deployed' $Destination
}
function Set-SafeSymlink($Instance) {
  $linkConfig=$Instance.windows_symlink
  if (-not $linkConfig) { $linkConfig=$Instance.symlink }
  if (-not $linkConfig -or -not $linkConfig.enabled) { return }
  $src=[Environment]::ExpandEnvironmentVariables([string]$linkConfig.source_path)
  $dst=[Environment]::ExpandEnvironmentVariables([string]$linkConfig.link_path)
  if (-not $src -or -not $dst -or -not (Test-Path $src)) { throw "Symlink source/destination invalid for $($Instance.name)." }
  if (Test-Path -LiteralPath $dst) {
    $item=Get-Item -LiteralPath $dst -Force
    if ($item.LinkType -eq 'SymbolicLink' -and $item.Target -eq $src) { Write-Log "Correct symlink exists; skipping $dst"; return }
    throw "Symlink destination already exists and is not the requested link: $dst"
  }
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
  New-Item -ItemType SymbolicLink -Path $dst -Target $src | Out-Null
  Write-Audit 'symlink_created' "$dst -> $src"
}
function Set-WindowsFirewall([int]$Port,[bool]$Remote,[string]$Name) {
  if (-not $Remote) { Write-Audit 'firewall_skipped' 'remote_access=false'; return }
  $active=@(Get-NetFirewallProfile | Where-Object Enabled)
  if ($active.Count -eq 0) { Write-Log 'No active Windows Firewall profile; no rule added.'; Write-Audit 'firewall_skipped' 'inactive'; return }
  $display="NGINX-$Name-TCP-$Port"
  $existing=Get-NetFirewallRule -DisplayName $display -ErrorAction SilentlyContinue
  if ($existing) { Write-Audit 'firewall_rule_skipped' $display; return }
  $profiles=@($active | ForEach-Object { $_.Name })
  New-NetFirewallRule -DisplayName $display -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -Profile $profiles | Out-Null
  Write-Audit 'firewall_rule_added' $display
}
function Invoke-HealthCheck([int]$Port) {
  try {
    $r=Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 8
    if ($r.StatusCode -ne 200 -or $r.Content.Trim() -ne 'ok') { throw 'Unexpected health response.' }
  } catch { throw "NGINX health check failed on port $Port. $($_.Exception.Message)" }
}
try {
  Assert-Admin
  if (-not (Test-Path -LiteralPath $ConfigPath)) { throw "Config file not found: $ConfigPath" }
  $cfg=Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
  if (-not $cfg.instances -or $cfg.instances.Count -lt 1) { throw 'Config must contain at least one instance.' }
  $names=@($cfg.instances | ForEach-Object { [string]$_.name })
  $ports=@($cfg.instances | ForEach-Object { [int]$_.listen_port })
  if (($names | Select-Object -Unique).Count -ne $names.Count) { throw 'Instance names must be unique.' }
  if (($ports | Select-Object -Unique).Count -ne $ports.Count) { throw 'Instance ports must be unique.' }
  foreach ($i in $cfg.instances) {
    if ($i.name -notmatch '^[A-Za-z0-9_-]{1,32}$') { throw "Invalid instance name: $($i.name)" }
    if ([int]$i.listen_port -lt 1 -or [int]$i.listen_port -gt 65535) { throw "Invalid port for $($i.name)" }
    if ($i.server_name -and [string]$i.server_name -notmatch '^[A-Za-z0-9._*-]+$') { throw "Invalid server_name for $($i.name)" }
    $candidateRoot=if ($i.windows_web_root) { [string]$i.windows_web_root } else { [string]$i.web_root }
    if (-not [IO.Path]::IsPathRooted($candidateRoot)) { throw "windows_web_root must be an absolute Windows path for $($i.name)" }
  }
  $required=[int64]($cfg.storage_required_bytes)+[int64]($cfg.data_storage_required_bytes)
  if ($required -lt 0) { throw 'Storage estimates must be non-negative.' }
  $need=[int64][Math]::Ceiling($required*1.20)
  $storagePath=if ($cfg.storage_check_path) { [string]$cfg.storage_check_path } else { $env:SystemDrive+'\'} 
  $free=Get-FreeBytes $storagePath
  Write-Host "Backend/planning storage estimate: $required bytes; with 20% headroom: $need; available: $free."
  if ($free -lt $need) { throw 'Insufficient storage: planning estimate plus 20% headroom is required.' }

  $script:Root=if ($cfg.windows_install_root) { [Environment]::ExpandEnvironmentVariables([string]$cfg.windows_install_root) } else { Join-Path $env:ProgramData 'KubeForge\nginx\runtime' }
  New-Item -ItemType Directory -Force -Path $script:Root | Out-Null
  $logDir=Join-Path $env:ProgramData 'KubeForge\nginx\logs'
  $stateDir=Join-Path $env:ProgramData 'KubeForge\nginx\status'
  New-Item -ItemType Directory -Force -Path $logDir,$stateDir | Out-Null
  $stamp=Get-Date -Format 'yyyyMMdd-HHmmss'
  $script:LogFile=Join-Path $logDir "install-$stamp.log"
  $script:AuditFile=Join-Path $logDir "audit-$stamp.jsonl"
  $script:StatusFile=Join-Path $stateDir 'status.json'
  New-Item -ItemType File -Force -Path $script:LogFile,$script:AuditFile | Out-Null
  Write-Status running 'Prechecks started.'
  Write-Audit run_started "config=$ConfigPath"
  Write-Log "Starting native Windows NGINX installation."

  # Check every requested port BEFORE downloading anything. A port failure after
  # the download left nginx.exe behind, so the retry with a new port stopped as
  # "already installed" and the new port was never configured.
  foreach ($i in $cfg.instances) { Test-PortAvailable ([int]$i.listen_port) ([string]$i.name) }

  # NGINX downloaded by an earlier KubeForge run (marker, or the audit event of
  # an older script version) is ours: reuse it and (re)configure the sites.
  $ownedMarker=Join-Path $script:Root 'kubeforge-installed'
  $ownedByKubeForge=(Test-Path -LiteralPath $ownedMarker) -or [bool](Get-ChildItem -LiteralPath $logDir -Filter 'audit-*.jsonl' -ErrorAction SilentlyContinue | Select-String -SimpleMatch '"event":"nginx_downloaded"' -List -ErrorAction SilentlyContinue)
  $rootPrefix=$script:Root.TrimEnd('\')+'\'

  # Stop on a host that already has NGINX instead of adding another instance on
  # top of it. Earlier versions only skipped a repeat download and then failed
  # later on a port bind, so KubeForge AI mistook an existing install for a
  # port conflict and proposed changing the port or taking over the host.
  $installedNginx=@()
  $nginxCommand=Get-Command -Name 'nginx.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($nginxCommand -and -not $nginxCommand.Source.StartsWith($rootPrefix,[StringComparison]::OrdinalIgnoreCase)) { $installedNginx += $nginxCommand.Source }
  $nginxServices=@(Get-Service -Name 'nginx*' -ErrorAction SilentlyContinue)
  if ($nginxServices.Count -gt 0) { $installedNginx += @($nginxServices | ForEach-Object { "service:$($_.Name)" }) }
  $nginxProcesses=@(Get-Process -Name 'nginx' -ErrorAction SilentlyContinue)
  # Instances started by KubeForge run from under $script:Root; they are not a foreign install.
  $nginxProcesses=@($nginxProcesses | Where-Object { -not ($_.Path -and $_.Path.StartsWith($rootPrefix,[StringComparison]::OrdinalIgnoreCase)) })
  if ($nginxProcesses.Count -gt 0) { $installedNginx += @($nginxProcesses | ForEach-Object { "process:$($_.Id)" }) }
  $commonNginx=Join-Path $env:SystemDrive 'nginx\nginx.exe'
  if (Test-Path -LiteralPath $commonNginx) { $installedNginx += $commonNginx }
  if ($installedNginx.Count -gt 0) {
    $message="KF_ALREADY_INSTALLED: NGINX is already installed/present on this VM ($($installedNginx -join '; ')). KubeForge stopped before changing ports, sites, services or firewall rules. Use the existing NGINX installation, or uninstall it first and re-run."
    Write-Log $message
    Write-Audit 'nginx_already_installed' ($installedNginx -join '; ')
    throw $message
  }

  $site=if ($WebsitePath) { $WebsitePath } elseif ($cfg.website_source_dir) { [Environment]::ExpandEnvironmentVariables([string]$cfg.website_source_dir) } else { Join-Path $PSScriptRoot '..\website' }
  if (-not [IO.Path]::IsPathRooted($site)) { $site=Join-Path $PSScriptRoot (Join-Path '..' $site) }
  if (-not (Test-Path -LiteralPath $site -PathType Container) -or -not (Test-Path (Join-Path $site 'index.html'))) { throw "Website folder must exist and contain index.html: $site" }
  $site=(Resolve-Path -LiteralPath $site).Path

  $version=if ($cfg.nginx_windows_version) { [string]$cfg.nginx_windows_version } else { '1.30.6' }
  if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'nginx_windows_version must look like 1.28.0.' }
  $archive=Join-Path $script:Root "nginx-$version.zip"
  $install=Join-Path $script:Root "nginx-$version"
  $exe=Join-Path $install 'nginx.exe'
  if (-not (Test-Path $exe)) {
    $url="https://nginx.org/download/nginx-$version.zip"
    # Older Windows Server builds default .NET to TLS 1.0; nginx.org requires TLS 1.2.
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Write-Log "Downloading official NGINX archive: $url"
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive
    Expand-Archive -LiteralPath $archive -DestinationPath $script:Root -Force
    Remove-Item -LiteralPath $archive -Force
    if (-not (Test-Path $exe)) { throw "Expected nginx.exe was not found after extracting $archive." }
    Write-Audit nginx_downloaded $version
    Set-Content -LiteralPath $ownedMarker -Value $version -Encoding ASCII
  } elseif ($ownedByKubeForge) {
    Write-Log "NGINX $version at $exe was downloaded by an earlier KubeForge run; reusing it."
    Write-Audit nginx_reused $exe
    Set-Content -LiteralPath $ownedMarker -Value $version -Encoding ASCII
  } else {
    $message="KF_ALREADY_INSTALLED: NGINX $version is already installed/present on this VM at $exe. KubeForge stopped before changing ports, sites, services or firewall rules. Use the existing NGINX installation, or uninstall it first and re-run."
    Write-Log $message
    Write-Audit 'nginx_already_installed' $exe
    throw $message
  }

  foreach ($i in $cfg.instances) {
    $name=[string]$i.name; $port=[int]$i.listen_port
    $prefix=Join-Path $script:Root "instances\$name"
    if (-not (Test-Path (Join-Path $prefix 'nginx.exe'))) {
      New-Item -ItemType Directory -Force -Path $prefix | Out-Null
      Copy-Item -Path (Join-Path $install '*') -Destination $prefix -Recurse -Force
    }
    $instanceExe=Join-Path $prefix 'nginx.exe'
    $webrootValue=if ($i.windows_web_root) { [string]$i.windows_web_root } else { [string]$i.web_root }
    $webroot=[Environment]::ExpandEnvironmentVariables($webrootValue)
    if ($webroot.Contains('"') -or $webroot.Contains(';')) { throw "web root contains unsafe NGINX configuration characters: $webroot" }
    New-Item -ItemType Directory -Force -Path $webroot | Out-Null
    Test-PortAvailable $port $name
    Deploy-Website $site $webroot ([bool]$i.overwrite_website)
    Set-SafeSymlink $i
    $conf=Join-Path $prefix 'conf\nginx.conf'
    if (-not (Test-Path $conf)) {
      $rootEscaped=$webroot.Replace('\','/')
      $configText=@"
worker_processes 1;
error_log logs/error.log warn;
pid logs/nginx.pid;
events { worker_connections 512; }
http {
  include mime.types;
  default_type application/octet-stream;
  sendfile on;
  access_log logs/access.log;
  server {
    listen $port;
    server_name $($i.server_name);
    root "$rootEscaped";
    index index.html;
    location / { try_files `$uri `$uri/ =404; }
    location = /health { default_type text/plain; return 200 "ok`n"; }
  }
}
"@
      Set-Content -LiteralPath $conf -Value $configText -Encoding ASCII
      Write-Audit nginx_config_created "instance=$name;port=$port"
    } else { Write-Log "Existing NGINX config preserved: $conf"; Write-Audit nginx_config_preserved $conf }
    # nginx -t writes its success report to stderr; under
    # $ErrorActionPreference=Stop PS 5.1 turns that into a terminating error.
    $previousPreference=$ErrorActionPreference; $ErrorActionPreference='Continue'
    try { & $instanceExe -t -p ($prefix.Replace('\','/')+'/') -c $conf.Replace('\','/') }
    finally { $ErrorActionPreference=$previousPreference }
    if ($LASTEXITCODE -ne 0) { throw "NGINX configuration validation failed for $name." }
    $pidFile=Join-Path $prefix 'logs\nginx.pid'
    $running=$false
    if (Test-Path $pidFile) {
      $pidText=(Get-Content $pidFile -Raw).Trim()
      if ($pidText -match '^\d+$' -and (Get-Process -Id ([int]$pidText) -ErrorAction SilentlyContinue)) { $running=$true }
    }
    if (-not $running) {
      Start-Process -FilePath $instanceExe -ArgumentList @('-p',($prefix.Replace('\','/')+'/'),'-c',$conf.Replace('\','/')) -WorkingDirectory $prefix -WindowStyle Hidden
      $started=$false
      for ($attempt=0; $attempt -lt 10; $attempt++) {
        Start-Sleep -Milliseconds 700
        try { Invoke-HealthCheck $port; $started=$true; break } catch { }
      }
      if (-not $started) { throw "NGINX process did not become healthy for $name." }
      Write-Audit nginx_process_started $name
    } else { Write-Log "NGINX instance $name already running; skipping duplicate start."; Write-Audit nginx_process_skipped $name }
    Set-WindowsFirewall $port ([bool]$i.remote_access) $name
    Invoke-HealthCheck $port
    Write-Log "Instance $name is serving the website at http://localhost:$port"
    Write-Audit instance_ready "name=$name;port=$port"
  }
  # Optional callback: runs only when a URL is given; sends a summary, never logs or credentials.
  $callback=[string]$env:NGINX_BACKEND_CALLBACK_URL
  if ($callback) {
    $summary=[ordered]@{software='nginx';status='completed';platform='Windows';instance_count=$cfg.instances.Count;completed_at=(Get-Date).ToUniversalTime().ToString('o')}
    $headers=@{'Content-Type'='application/json'}
    if ($env:NGINX_BACKEND_CALLBACK_TOKEN) { $headers.Authorization="Bearer $env:NGINX_BACKEND_CALLBACK_TOKEN" }
    try { Invoke-RestMethod -Method Post -Uri $callback -Headers $headers -Body ($summary|ConvertTo-Json -Compress) -TimeoutSec 15 | Out-Null; Write-Audit backend_callback_completed 'summary sent' }
    catch { Write-Log "Backend callback failed; local status retained: $($_.Exception.Message)" }
  }
  Write-Status completed 'NGINX and website installation completed.'
  Write-Audit run_completed success
  Write-Host "`nSUCCESS"
  foreach ($i in $cfg.instances) { Write-Host ("  {0}: http://localhost:{1}" -f $i.name,$i.listen_port) }
  Write-Host "Logs: $script:LogFile`nAudit: $script:AuditFile`nStatus: $script:StatusFile"
} catch {
  if ($script:StatusFile) { Write-Status failed $_.Exception.Message; Write-Audit run_failed $_.Exception.Message }
  Write-Error $_
  exit 1
}
