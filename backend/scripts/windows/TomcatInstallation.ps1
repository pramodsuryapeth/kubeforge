#requires -RunAsAdministrator
[CmdletBinding()]
param([string]$ConfigPath = "$env:ProgramData\KubeForge\tomcat\config\worker-config.json")
$ErrorActionPreference = "Stop"
$Root = "$env:ProgramData\KubeForge\tomcat"
$LogDir="$Root\logs"; $AuditDir="$Root\audit"; $StatusDir="$Root\status"
New-Item -ItemType Directory -Force -Path $LogDir,$AuditDir,$StatusDir | Out-Null
$Log="$LogDir\install-$(Get-Date -Format yyyyMMdd-HHmmss).log"
$Audit="$AuditDir\audit-$(Get-Date -Format yyyyMMdd-HHmmss).jsonl"
Start-Transcript -Path $Log -Append | Out-Null
function Audit($Step,$Result,$Detail=""){ @{time=(Get-Date).ToUniversalTime().ToString("o");step=$Step;result=$Result;detail=$Detail} | ConvertTo-Json -Compress | Add-Content $Audit }
function Fail($Message){
  # Do not use Write-Error here: $ErrorActionPreference is "Stop", so it would
  # throw before the failed status and audit record can be written.
  $ErrorActionPreference = "Continue"
  Write-Host "ERROR: $Message"
  Audit "execution" "failed" $Message
  @{status="failed";message=$Message;updated_at=(Get-Date).ToUniversalTime().ToString("o")} | ConvertTo-Json -Depth 6 | Set-Content "$StatusDir\status.json" -Encoding UTF8
  exit 1
}
try {
  if (!(Test-Path -LiteralPath $ConfigPath)) { throw "Configuration not found: $ConfigPath" }
  $cfg=Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json
  $t=$cfg.tomcat
  if (!$t.version -or !$t.install_root) { throw "tomcat.version and tomcat.install_root are required." }
  $instances=@($t.instances)
  if ($instances.Count -lt 1) { throw "tomcat.instances must contain at least one instance." }
  $names=@{}; $ports=@{}
  foreach($i in $instances){
    if (!$i.name -or [int]$i.port -lt 1024 -or [int]$i.port -gt 65535) { throw "Each instance requires a name and valid port." }
    if ($names.ContainsKey($i.name) -or $ports.ContainsKey([string]$i.port)) { throw "Instance names and ports must be unique." }
    $names[$i.name]=$true; $ports[[string]$i.port]=$true
  }
  $installRoot=[string]$t.install_root
  New-Item -ItemType Directory -Force -Path $installRoot | Out-Null
  $required=[int64]$t.storage_required_bytes
  $drive=[IO.Path]::GetPathRoot((Resolve-Path $installRoot).Path)
  $free=(Get-PSDrive -Name $drive.TrimEnd(':\') ).Free
  if($required -gt 0 -and $free -lt ($required+[math]::Ceiling($required*.2))){ throw "Insufficient free storage (required estimate plus 20% headroom)." }
  $java=Get-Command java.exe -ErrorAction SilentlyContinue
  if(!$java){ throw "Java is not installed. Install a compatible JDK and rerun." }
  # java writes its version banner to stderr; under $ErrorActionPreference=Stop
  # Windows PowerShell 5.1 turns that into a terminating NativeCommandError.
  $previousPreference=$ErrorActionPreference
  $ErrorActionPreference="Continue"
  try { $javaOut=(& java -version 2>&1 | Out-String) } finally { $ErrorActionPreference=$previousPreference }
  $javaMajor=0
  if($javaOut -match 'version "(\d+)'){ $javaMajor=[int]$Matches[1] }
  $requiredJava=[int]$t.java_required_major
  if($javaMajor -lt $requiredJava){ throw "Java $javaMajor is below required Java $requiredJava." }
  $sharedHome=Join-Path $installRoot "apache-tomcat-$($t.version)"
  if(!(Test-Path (Join-Path $sharedHome "bin\service.bat"))){
    $archive="apache-tomcat-$($t.version)-windows-x64.zip"
    $url="https://archive.apache.org/dist/tomcat/tomcat-11/v$($t.version)/bin/$archive"
    if($t.version -notlike "11.*"){ throw "Windows archive URL mapping for this Tomcat branch must be configured/validated before install." }
    $tmp=Join-Path $env:TEMP $archive
    Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing
    Expand-Archive -LiteralPath $tmp -DestinationPath $installRoot -Force
    Remove-Item $tmp -Force
  } else { Write-Host "Tomcat binaries already exist; skipping download." }
  foreach($i in $instances){
    $baseDir=[string]$i.base_dir
    if(!$baseDir){ $baseDir=Join-Path $installRoot "tomcat-instances\$($i.name)" }
    New-Item -ItemType Directory -Force -Path $baseDir,(Join-Path $baseDir "conf"),(Join-Path $baseDir "logs"),(Join-Path $baseDir "temp"),(Join-Path $baseDir "webapps"),(Join-Path $baseDir "work") | Out-Null
    $server=Join-Path $baseDir "conf\server.xml"
    if(!(Test-Path $server)){
      Copy-Item (Join-Path $sharedHome "conf\*") (Join-Path $baseDir "conf") -Recurse -Force
      [xml]$xml=Get-Content -Raw $server
      $connector=$xml.SelectSingleNode("//Connector[@port]")
      if($connector){ $connector.SetAttribute("port",[string]$i.port) }
      $shutdown=$xml.SelectSingleNode("//Server[@port]")
      if($shutdown){ $shutdown.SetAttribute("port",[string]([int]$i.port+1)) }
      $xml.Save($server)
    } else { Write-Host "Preserving existing server.xml for $($i.name)." }
    $users=Join-Path $baseDir "conf\tomcat-users.xml"
    if(!(Test-Path $users)){ Copy-Item (Join-Path $sharedHome "conf\tomcat-users.xml") $users }
    $mgrEnv=[string]$t.manager.password_env
    $mgrPass=[Environment]::GetEnvironmentVariable($mgrEnv)
    if($mgrPass -and $t.manager.username){
      [xml]$ux=Get-Content -Raw $users
      if(!$ux.SelectSingleNode("//user[@username='$($t.manager.username)']")){
        $u=$ux.CreateElement("user"); $u.SetAttribute("username",[string]$t.manager.username); $u.SetAttribute("password",$mgrPass); $u.SetAttribute("roles","manager-gui,manager-script,manager-status"); $ux.DocumentElement.AppendChild($u) | Out-Null; $ux.Save($users)
      }
    }
    $serviceName="Tomcat-$($i.name)"
    $serviceBat=Join-Path $sharedHome "bin\service.bat"
    if(!(Get-Service -Name $serviceName -ErrorAction SilentlyContinue)){
      $env:CATALINA_HOME=$sharedHome; $env:CATALINA_BASE=$baseDir
      Push-Location (Join-Path $sharedHome "bin")
      try {
        # service.bat can write diagnostics to stderr; do not let PS 5.1 turn
        # them into terminating errors before the exit code is checked.
        $previousPreference=$ErrorActionPreference; $ErrorActionPreference="Continue"
        try { & .\service.bat install $serviceName; if($LASTEXITCODE -ne 0){ throw "service.bat failed for $serviceName" } }
        finally { $ErrorActionPreference=$previousPreference }
      } finally { Pop-Location }
      Audit "service_$($i.name)" "created" $serviceName
    } else { Audit "service_$($i.name)" "skipped" "already exists" }
    $svc=Get-Service -Name $serviceName
    if($svc.Status -ne "Running"){ Start-Service $serviceName } else { Restart-Service $serviceName }
    $deadline=(Get-Date).AddSeconds(90)
    do { Start-Sleep 2; $listening=Get-NetTCPConnection -State Listen -LocalPort ([int]$i.port) -ErrorAction SilentlyContinue } until ($listening -or (Get-Date) -gt $deadline)
    if(!$listening){ throw "Tomcat instance $($i.name) did not listen on port $($i.port)." }
    Audit "instance_$($i.name)" "success" "port=$($i.port);base=$baseDir"
  }
  $src=[string]$cfg.symlink.source_path; $dst=[string]$cfg.symlink.link_path
  if($src -or $dst){
    if(!$src -or !$dst){ throw "Both symlink.source_path and symlink.link_path are required." }
    if(!(Test-Path -LiteralPath $src)){ throw "Symlink source does not exist: $src" }
    if(Test-Path -LiteralPath $dst){
      $item=Get-Item -Force -LiteralPath $dst
      if($item.LinkType -eq "SymbolicLink" -and $item.Target -contains $src){ Audit "symlink" "skipped" "already correct" }
      else { throw "Symlink destination already exists and is not the requested link: $dst" }
    } else { New-Item -ItemType SymbolicLink -Path $dst -Target $src | Out-Null; Audit "symlink" "success" "$dst -> $src" }
  }
  if($t.firewall.allow_remote -eq $true){
    foreach($i in $instances){
      $existing=Get-NetFirewallRule -Enabled True -Direction Inbound -Action Allow -ErrorAction SilentlyContinue | Where-Object { (Get-NetFirewallPortFilter -AssociatedNetFirewallRule $_ -ErrorAction SilentlyContinue).LocalPort -contains [string]$i.port }
      if(!$existing){ New-NetFirewallRule -DisplayName "Tomcat-$($i.name)-TCP-$($i.port)" -Direction Inbound -Protocol TCP -LocalPort ([int]$i.port) -Action Allow -Profile Domain,Private | Out-Null }
      Audit "firewall_$($i.name)" "success" "remote access requested"
    }
  } else { Audit "firewall" "skipped" "remote access disabled" }
  @{status="success";message="Tomcat installation completed";version=$t.version;updated_at=(Get-Date).ToUniversalTime().ToString("o")} | ConvertTo-Json -Depth 6 | Set-Content "$StatusDir\status.json"
  $endpointEnv=[string]$cfg.backend.endpoint_env; $tokenEnv=[string]$cfg.backend.token_env
  $endpoint=[Environment]::GetEnvironmentVariable($endpointEnv); $token=[Environment]::GetEnvironmentVariable($tokenEnv)
  if($endpoint){
    $body=@{status="completed";software="Tomcat";version=$t.version;instances=@($instances | ForEach-Object {@{name=$_.name;port=$_.port}})} | ConvertTo-Json -Depth 6
    $headers=@{}; if($token){$headers.Authorization="Bearer $token"}
    try { Invoke-RestMethod -Method Post -Uri $endpoint -Headers $headers -ContentType "application/json" -Body $body | Out-Null } catch { Write-Warning "Backend callback failed; local status retained." }
  }
  Write-Host "Tomcat installation completed successfully."
  Audit "execution" "success" "Tomcat $($t.version)"
} catch { Fail $_.Exception.Message }
finally { Stop-Transcript | Out-Null }
