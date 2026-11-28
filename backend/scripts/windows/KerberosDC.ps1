#requires -RunAsAdministrator
<#
Run after the Backend launches this script on the Windows Domain Controller:
.\kerberos-dc-setup.ps1 -BackendConfigEndpoint "https://backend.example/api/kerberos/config" `
  -BackendReadyEndpoint "https://backend.example/api/kerberos/worker-ready" `
  -ApiToken $env:KERBEROS_API_TOKEN

Expected config API response (JSON):
{
  "domain_fqdn": "lab.example.com",
  "netbios_name": "LAB",
  "domain_admin_username": "LAB\\Administrator",
  "domain_admin_password": "...",
  "dsrm_password": "...",
  "workers": [
    {"ip":"192.168.1.100","os":"linux","username":"cloudhedge","ssh_port":22,
     "destination":"/opt/sf-installation/kerberos-automation/config/worker-config.enc"}
  ]
}

The Backend must return a ready-to-transfer configuration package in `config_package`.
This starter expects `config_package` to be an opaque encrypted file represented as Base64.
The DC does not decrypt or inspect it. The Worker-side decryption contract must be agreed
with the Backend before production use.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$BackendConfigEndpoint,
  [Parameter(Mandatory=$true)][string]$BackendReadyEndpoint,
  [Parameter(Mandatory=$true)][string]$ApiToken,
  [string]$StateRoot = "$env:ProgramData\KubeForge\kerberos",
  [switch]$SkipAdPromotion
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
New-Item -ItemType Directory -Force -Path "$StateRoot\config","$StateRoot\status","$StateRoot\logs" | Out-Null
$Log = Join-Path $StateRoot "logs\dc-setup.log"
Start-Transcript -Path $Log -Append | Out-Null

function Write-Status([string]$Status,[string]$Message,[hashtable]$Extra=@{}) {
  $obj = [ordered]@{
    setup="KERBEROS_DC"; host=$env:COMPUTERNAME; status=$Status
    message=$Message; timestamp=(Get-Date).ToUniversalTime().ToString("o")
  }
  foreach($k in $Extra.Keys){$obj[$k]=$Extra[$k]}
  $obj | ConvertTo-Json -Depth 10 | Set-Content -Encoding UTF8 "$StateRoot\status\dc-setup-status.json"
}
try {
  $headers = @{ Authorization = "Bearer $ApiToken"; Accept="application/json" }
  Write-Status "IN_PROGRESS" "Fetching DC configuration from Backend"
  $response = Invoke-RestMethod -Method Get -Uri $BackendConfigEndpoint -Headers $headers -TimeoutSec 60

  if (-not $response.domain_fqdn -or -not $response.netbios_name -or -not $response.workers) {
    throw "Backend response missing domain_fqdn, netbios_name, or workers."
  }
  if (-not $response.config_package) {
    throw "Backend response must contain config_package (Base64 encrypted configuration package)."
  }
  $response | ConvertTo-Json -Depth 20 | Set-Content -Encoding UTF8 "$StateRoot\config\backend-response.json"

  if (-not $SkipAdPromotion) {
    Install-WindowsFeature AD-Domain-Services,DNS -IncludeManagementTools | Out-Null
    Import-Module ADDSDeployment
    $domain = $response.domain_fqdn
    $existing = (Get-CimInstance Win32_ComputerSystem).PartOfDomain
    if (-not $existing) {
      $dsrm = ConvertTo-SecureString ([string]$response.dsrm_password) -AsPlainText -Force
      $safeNetbios = [string]$response.netbios_name
      Write-Status "WAITING_FOR_REBOOT" "Promoting this server as a new forest; rerun script after reboot"
      Install-ADDSForest -DomainName $domain -DomainNetbiosName $safeNetbios `
        -InstallDNS -SafeModeAdministratorPassword $dsrm -Force
      return
    }
  }

  # Transfer the encrypted package only. No script is transferred or executed by the DC.
  $packageBytes = [Convert]::FromBase64String([string]$response.config_package)
  $packagePath = Join-Path $StateRoot "config\worker-config.enc"
  [IO.File]::WriteAllBytes($packagePath,$packageBytes)

  $results = @()
  foreach($worker in $response.workers) {
    $ip = [string]$worker.ip
    if (-not $ip) { continue }
    $os = ([string]$worker.os).ToLowerInvariant()
    if ($os -eq "linux") {
      # ssh/scp write warnings (e.g. "Pseudo-terminal will not be allocated")
      # to stderr; under $ErrorActionPreference=Stop PS 5.1 would abort before
      # $LASTEXITCODE can be checked.
      $previousPreference=$ErrorActionPreference; $ErrorActionPreference='Continue'
      try {
        if (-not $worker.username) { throw "Worker $ip is missing username." }
        $dest = if($worker.destination){[string]$worker.destination}else{"/opt/sf-installation/kerberos-automation/config/worker-config.enc"}
        # Requires OpenSSH client and key-based auth configured for the account running this script.
        $remoteDir = Split-Path -Parent $dest
        ssh -o BatchMode=yes -p ([int]$(if($worker.ssh_port){$worker.ssh_port}else{22})) "$($worker.username)@$ip" "sudo mkdir -p '$remoteDir' && sudo chown '$($worker.username)' '$remoteDir'"
        if ($LASTEXITCODE -ne 0) { throw "Could not prepare destination on Linux worker $ip." }
        scp -P ([int]$(if($worker.ssh_port){$worker.ssh_port}else{22})) $packagePath "$($worker.username)@${ip}:$dest"
        if ($LASTEXITCODE -ne 0) { throw "Encrypted config transfer failed to $ip." }
        # Precheck only; the DC never runs the worker setup script.
        ssh -o BatchMode=yes -p ([int]$(if($worker.ssh_port){$worker.ssh_port}else{22})) "$($worker.username)@$ip" "test -s '$dest' && command -v bash >/dev/null"
        if ($LASTEXITCODE -ne 0) { throw "Worker precheck failed on $ip." }
      } finally { $ErrorActionPreference=$previousPreference }
    } elseif ($os -eq "windows") {
      # Requires WinRM enabled and a credential available to the DC execution identity.
      $session = New-PSSession -ComputerName $ip -ErrorAction Stop
      try {
        $dest = if($worker.destination){[string]$worker.destination}else{"C:\ProgramData\KubeForge\kerberos\config\worker-config.enc"}
        $dir = Split-Path -Parent $dest
        Invoke-Command -Session $session -ScriptBlock { param($p) New-Item -ItemType Directory -Force -Path $p | Out-Null } -ArgumentList $dir
        Copy-Item -ToSession $session -Path $packagePath -Destination $dest
        $ok = Invoke-Command -Session $session -ScriptBlock { param($p) (Test-Path $p) -and ((Get-Item $p).Length -gt 0) } -ArgumentList $dest
        if (-not $ok) { throw "Encrypted config transfer/precheck failed to Windows worker $ip." }
      } finally { Remove-PSSession $session }
    } else {
      throw "Unsupported worker OS '$os' for $ip. Use linux or windows."
    }
    $results += [pscustomobject]@{ip=$ip;status="CONFIG_TRANSFERRED_AND_PRECHECKED"}
  }

  # One signal per prepared worker. The Backend uses the IP to locate/connect to that worker
  # and execute its already-installed worker script using its own approved SSH/WinRM mechanism.
  foreach($r in $results) {
    $signal = @{ "dc info file transfer host" = $r.ip } | ConvertTo-Json
    Invoke-RestMethod -Method Post -Uri $BackendReadyEndpoint -Headers $headers `
      -ContentType "application/json" -Body $signal -TimeoutSec 60 | Out-Null
  }
  Write-Status "COMPLETED" "Encrypted config transferred; workers prechecked; Backend notified" @{workers=$results}
} catch {
  Write-Status "FAILED" $_.Exception.Message
  throw
} finally {
  Stop-Transcript | Out-Null
}
