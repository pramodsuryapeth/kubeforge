#requires -RunAsAdministrator
<#
Docker Installation - Windows
The Backend supplies this script's parameters at launch.
Expected decrypted worker-config.json:
{
  "docker": {
    "install": true,
    "storage_required_bytes": 2147483648
  }
}
storage_required_bytes must be the estimated space required by the Docker installation
for this Windows version. Script adds a 20% working-space margin.
#>
[CmdletBinding()]
param(
    [string]$Base = "$env:ProgramData\KubeForge\docker",
    [string]$ConfigPath = (Join-Path $Base 'config.json'),
    [string]$BackendStatusEndpoint = '',
    [string]$ApiToken = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$dirs = @('config', 'status', 'logs', 'audit', 'tmp')
foreach ($dir in $dirs) {
    New-Item -ItemType Directory -Force -Path (Join-Path $Base $dir) | Out-Null
}
$logPath = Join-Path $Base 'logs\docker-install.log'
$auditPath = Join-Path $Base 'audit\docker-install-audit.json'
$statusPath = Join-Path $Base 'status\docker-install-status.json'
$transcriptStarted = $false
$events = [System.Collections.Generic.List[object]]::new()
$startTime = (Get-Date).ToUniversalTime().ToString('o')
$finalState = 'FAILED'
$errorMessage = $null
$dockerVersion = $null
$firewallSummary = @()

# Older prepares only wrote config\worker-config.json. Accept it as a fallback
# so this script works with both old and new VM state.
if (-not (Test-Path -LiteralPath $ConfigPath)) {
    $fallbackConfig = Join-Path $Base 'config\worker-config.json'
    if (Test-Path -LiteralPath $fallbackConfig) { $ConfigPath = $fallbackConfig }
}

function Add-AuditEvent {
    param(
        [string]$Command,
        [string]$State,
        [Nullable[int]]$ExitCode = $null,
        [string]$Output = '',
        [string]$ErrorText = '',
        [string]$StartedAt = '',
        [string]$EndedAt = ''
    )
    $events.Add([ordered]@{
        command = $Command
        started_at = $StartedAt
        ended_at = $EndedAt
        status = $State
        exit_code = $ExitCode
        output = if ($Output.Length -gt 3000) { $Output.Substring(0, 3000) } else { $Output }
        error = $ErrorText
    })
    $tmp = "$auditPath.tmp"
    @($events) | ConvertTo-Json -Depth 8 |
        Set-Content -LiteralPath $tmp -Encoding UTF8
    Move-Item -LiteralPath $tmp -Destination $auditPath -Force
}

function Invoke-TrackedScript {
    param([string]$Name, [scriptblock]$Action)
    $started = (Get-Date).ToUniversalTime().ToString('o')
    try {
        $output = & $Action 2>&1 | Out-String
        Add-AuditEvent -Command $Name -State 'COMPLETED' -ExitCode 0 `
            -Output $output -StartedAt $started `
            -EndedAt (Get-Date).ToUniversalTime().ToString('o')
        return $output
    }
    catch {
        Add-AuditEvent -Command $Name -State 'FAILED' -ExitCode 1 `
            -ErrorText $_.Exception.Message -StartedAt $started `
            -EndedAt (Get-Date).ToUniversalTime().ToString('o')
        throw
    }
}

function Repair-DockerBootstrap {
    param([string]$Path)

    # KubeForge runs installers as the SYSTEM scheduled task. Microsoft's
    # install-docker-ce.ps1 registers its reboot bootstrap with
    # `New-ScheduledTaskTrigger -AtLogOn` and no explicit principal. Under
    # SYSTEM that trigger has no interactive logon SID, so
    # Register-ScheduledTask fails with 0x80070534 ("No mapping between account
    # names and security IDs was done"). Patch the downloaded copy to:
    #   1. use an AtStartup trigger;
    #   2. register an explicit SYSTEM principal;
    #   3. defer the reboot (reboot_host is always risky in our safety gate).
    $content = [IO.File]::ReadAllText($Path)
    $notes = [System.Collections.Generic.List[string]]::new()

    $oldTrigger = 'New-ScheduledTaskTrigger -AtLogOn'
    $newTrigger = 'New-ScheduledTaskTrigger -AtStartup'
    if ($content.Contains($oldTrigger)) {
        $content = $content.Replace($oldTrigger, $newTrigger)
        $notes.Add('AtLogOn trigger changed to AtStartup')
    }

    $oldRegister = 'Register-ScheduledTask -TaskName $global:BootstrapTask -Action $action -Trigger $trigger -RunLevel Highest | Out-Null'
    $newRegister = '$principal = New-ScheduledTaskPrincipal -UserId ''SYSTEM'' -LogonType ServiceAccount -RunLevel Highest; Register-ScheduledTask -TaskName $global:BootstrapTask -Action $action -Trigger $trigger -Principal $principal -RunLevel Highest -Force | Out-Null'
    if ($content.Contains($oldRegister)) {
        $content = $content.Replace($oldRegister, $newRegister)
        $notes.Add('explicit SYSTEM principal added to bootstrap task')
    }
    elseif ($notes.Count -gt 0) {
        throw 'Microsoft Docker installer layout changed; cannot safely patch its bootstrap task. Install stopped instead of guessing.'
    }

    $rebootNote = 'Write-Output ''KubeForge: reboot deferred by safety gate; continuing Docker installation without restarting.''; return'
    foreach ($oldReboot in @('Restart-Computer -Force', 'Restart-Computer')) {
        if ($content.Contains($oldReboot)) {
            $content = $content.Replace($oldReboot, $rebootNote)
            $notes.Add('automatic restart replaced with deferred reboot')
        }
    }

    [IO.File]::WriteAllText($Path, $content)
    if ($notes.Count -eq 0) { return 'Microsoft installer bootstrap already compatible' }
    return 'Microsoft installer bootstrap patched: ' + ($notes -join '; ')
}

function Save-Status {
    param([string]$State, [string]$Message)
    $obj = [ordered]@{
        component = 'DOCKER'
        hostname = $env:COMPUTERNAME
        host_ip = @(
            Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -notlike '169.254.*' -and $_.IPAddress -ne '127.0.0.1' } |
            Select-Object -ExpandProperty IPAddress -Unique
        )
        os = (Get-CimInstance Win32_OperatingSystem).Caption
        status = $State
        message = $Message
        docker_version = $dockerVersion
        firewall = $firewallSummary
        started_at = $startTime
        completed_at = (Get-Date).ToUniversalTime().ToString('o')
        commands_executed = @($events)
    }
    $tmp = "$statusPath.tmp"
    $obj | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $tmp -Encoding UTF8
    Move-Item -LiteralPath $tmp -Destination $statusPath -Force
}

try {
    Start-Transcript -Path $logPath -Append | Out-Null
    $transcriptStarted = $true

    Write-Host 'Docker Installation - Windows'

    if (-not (Test-Path -LiteralPath $ConfigPath)) {
        throw "Configuration JSON not found: $ConfigPath"
    }
    $config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json -ErrorAction Stop
    if (-not $config.docker) {
        throw "Configuration JSON is missing the 'docker' section."
    }
    if ($config.docker.install -eq $false) {
        $finalState = 'SKIPPED'
        Save-Status -State $finalState -Message 'Docker installation disabled in configuration.'
        return
    }

    # Idempotency: if Docker is already present, do not reinstall it.
    $dockerCommand = Get-Command docker -ErrorAction SilentlyContinue
    if ($dockerCommand) {
        $previousPreference = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try { $dockerVersion = (& docker --version 2>&1 | Out-String).Trim() }
        finally { $ErrorActionPreference = $previousPreference }
        Add-AuditEvent -Command 'docker --version (already installed check)' `
            -State 'SKIPPED_ALREADY_INSTALLED' -ExitCode 0 -Output $dockerVersion `
            -StartedAt $startTime -EndedAt (Get-Date).ToUniversalTime().ToString('o')
        $finalState = 'COMPLETED'
        Save-Status -State $finalState -Message 'Docker is already installed; installation skipped.'
    }
    else {
        # Dynamic storage check: expected requirement comes from the JSON produced
        # by Backend/package planning. Do not guess a fixed GB threshold.
        $requiredBytesRaw = $config.docker.storage_required_bytes
        if ($null -eq $requiredBytesRaw -or [int64]$requiredBytesRaw -le 0) {
            throw "docker.storage_required_bytes is missing or invalid in configuration JSON. Cannot safely estimate Docker installation storage."
        }
        $requiredBytes = [int64][Math]::Ceiling(([int64]$requiredBytesRaw) * 1.20)

        $systemDrive = [IO.Path]::GetPathRoot($env:SystemRoot).TrimEnd('\').TrimEnd(':')
        $baseDrive = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Base)).TrimEnd('\').TrimEnd(':')
        $driveLetters = @($systemDrive, $baseDrive) | Where-Object { $_ } | Select-Object -Unique
        foreach ($drive in $driveLetters) {
            $volume = Get-Volume -DriveLetter $drive -ErrorAction Stop
            $freeBytes = [int64]$volume.SizeRemaining
            Write-Host ("Drive {0}: free {1:N2} MB; required {2:N2} MB (including 20% margin)" -f
                $drive, ($freeBytes / 1MB), ($requiredBytes / 1MB))
            if ($freeBytes -lt $requiredBytes) {
                throw ("Insufficient storage on drive {0}. Available {1:N2} MB; required {2:N2} MB." -f
                    $drive, ($freeBytes / 1MB), ($requiredBytes / 1MB))
            }
        }
        Add-AuditEvent -Command 'Dynamic storage precheck (Get-Volume)' -State 'COMPLETED' `
            -ExitCode 0 -Output "Required bytes with margin: $requiredBytes" `
            -StartedAt $startTime -EndedAt (Get-Date).ToUniversalTime().ToString('o')

        # Docker Engine local named-pipe access does not require opening an inbound
        # firewall port. Inspect firewall state and intentionally do not add rules.
        $firewallSummary = @(
            Get-NetFirewallProfile -ErrorAction SilentlyContinue |
            ForEach-Object {
                [ordered]@{ profile = $_.Name; enabled = [bool]$_.Enabled; rule_change = 'NONE_REQUIRED' }
            }
        )
        Add-AuditEvent -Command 'Get-NetFirewallProfile (inspect only; no inbound Docker rule required)' `
            -State 'COMPLETED' -ExitCode 0 -Output ($firewallSummary | ConvertTo-Json -Compress) `
            -StartedAt (Get-Date).ToUniversalTime().ToString('o') `
            -EndedAt (Get-Date).ToUniversalTime().ToString('o')

        $dockerScript = Join-Path (Join-Path $Base 'tmp') 'install-docker-ce.ps1'
        Invoke-TrackedScript -Name 'Download Microsoft Docker CE installation script' -Action {
            Invoke-WebRequest -UseBasicParsing `
                -Uri 'https://raw.githubusercontent.com/microsoft/Windows-Containers/Main/helpful_tools/Install-DockerCE/install-docker-ce.ps1' `
                -OutFile $dockerScript
            $size = (Get-Item $dockerScript).Length
            $patch = Repair-DockerBootstrap -Path $dockerScript
            "Downloaded to $dockerScript; size=$size bytes; $patch"
        } | Write-Host

        Invoke-TrackedScript -Name 'Execute Microsoft Docker CE installation script' -Action {
            & $dockerScript
            if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) {
                throw "Docker installer returned exit code $LASTEXITCODE."
            }
            'Docker CE installer script completed.'
        } | Write-Host

        # The Microsoft installer runs in a child process, so it updates the
        # machine PATH but not this process's $env:Path. Refresh it before
        # probing, otherwise a successful install looks like a failure.
        $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        if ($machinePath) { $env:Path = "$machinePath;$userPath" }
        $dockerCommand = Get-Command docker -ErrorAction SilentlyContinue
        if (-not $dockerCommand) {
            throw 'Docker installation could not be verified: docker command is not available.'
        }

        $previousPreference = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try { $dockerVersion = (& docker --version 2>&1 | Out-String).Trim() }
        finally { $ErrorActionPreference = $previousPreference }
        Add-AuditEvent -Command 'docker --version (post-install verification)' `
            -State 'COMPLETED' -ExitCode 0 -Output $dockerVersion `
            -StartedAt (Get-Date).ToUniversalTime().ToString('o') `
            -EndedAt (Get-Date).ToUniversalTime().ToString('o')

        $finalState = 'COMPLETED'
        Save-Status -State $finalState -Message 'Docker installation and verification completed.'
    }
}
catch {
    $errorMessage = $_.Exception.Message
    $finalState = 'FAILED'
    try { Save-Status -State $finalState -Message $errorMessage } catch {}
    throw
}
finally {
    if (-not (Test-Path -LiteralPath $statusPath)) {
        try {
            $fallbackMessage = 'Execution finished.'
            if ($errorMessage) { $fallbackMessage = $errorMessage }
            Save-Status -State $finalState -Message $fallbackMessage
        } catch {}
    }

    if ($transcriptStarted) {
        Stop-Transcript | Out-Null
    }

    # Send a compact completion response to Backend. Full audit remains on the VM.
    $response = [ordered]@{
        component = 'DOCKER'
        hostname = $env:COMPUTERNAME
        host_ip = @(
            Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -notlike '169.254.*' -and $_.IPAddress -ne '127.0.0.1' } |
            Select-Object -ExpandProperty IPAddress -Unique
        )
        status = $finalState
        docker_version = $dockerVersion
        error = $errorMessage
        completed_at = (Get-Date).ToUniversalTime().ToString('o')
        audit_file = $auditPath
        status_file = $statusPath
        commands_executed = @($events | ForEach-Object {
            [ordered]@{
                command = $_.command
                status = $_.status
                exit_code = $_.exit_code
                started_at = $_.started_at
                ended_at = $_.ended_at
            }
        })
    }

    if ($BackendStatusEndpoint) {
        try {
            $headers = @{}
            if ($ApiToken) { $headers.Authorization = "Bearer $ApiToken" }
            Invoke-RestMethod -Method Post -Uri $BackendStatusEndpoint -Headers $headers `
                -ContentType 'application/json' -Body ($response | ConvertTo-Json -Depth 10) `
                -TimeoutSec 30 | Out-Null
        }
        catch {
            Write-Warning "Backend completion response failed: $($_.Exception.Message). Local JSON status/audit are retained."
        }
    }
}
