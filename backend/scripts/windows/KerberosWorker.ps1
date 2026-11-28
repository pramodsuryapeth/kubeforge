# Worker-side precheck/entry script.
# Backend triggers this script remotely after the DC sends the Worker IP signal.
[CmdletBinding()]
param(
    [string]$Base = "$env:ProgramData\KubeForge\kerberos"
)

$ErrorActionPreference = "Stop"

# ------------------------------------------------------------
# 1. Create required directories and start logging
# ------------------------------------------------------------
$dirs = @("config", "status", "logs", "audit")
foreach ($dir in $dirs) {
    New-Item -ItemType Directory -Force -Path (Join-Path $Base $dir) | Out-Null
}

$log = Join-Path $Base "logs\worker-setup.log"
$transcriptStarted = $false

try {
    Start-Transcript -Path $log -Append | Out-Null
    $transcriptStarted = $true

    $statusFile = Join-Path $Base "status\worker-setup-status.json"
    $configFile = Join-Path $Base "config\worker-config.enc"

    # --------------------------------------------------------
    # 2. Read existing status and skip already completed setup
    # --------------------------------------------------------
    $existingStatus = $null
    if (Test-Path -LiteralPath $statusFile) {
        try {
            $existingStatus = Get-Content -LiteralPath $statusFile -Raw |
                ConvertFrom-Json -ErrorAction Stop
        }
        catch {
            Write-Warning "Existing status JSON is invalid. Rechecking all steps."
        }
    }

    if ($existingStatus -and $existingStatus.status -eq "COMPLETED") {
        Write-Output "Worker setup is already COMPLETED. Skipping execution."
        return
    }

    function Test-StepCompleted {
        param([Parameter(Mandatory=$true)][string]$StepName)

        if (-not $existingStatus -or -not $existingStatus.steps) {
            return $false
        }

        $property = $existingStatus.steps.PSObject.Properties[$StepName]
        return ($property -and $property.Value -eq "COMPLETED")
    }

    function Save-WorkerStatus {
        param(
            [Parameter(Mandatory=$true)][string]$State,
            [Parameter(Mandatory=$true)][string]$Message,
            [string]$StepName
        )

        $steps = @{}
        if ($existingStatus -and $existingStatus.steps) {
            foreach ($property in $existingStatus.steps.PSObject.Properties) {
                $steps[$property.Name] = $property.Value
            }
        }
        if ($StepName) {
            $steps[$StepName] = $State
        }

        $ips = @(
            Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object {
                $_.IPAddress -notlike "169.254.*" -and
                $_.IPAddress -ne "127.0.0.1"
            } |
            Select-Object -ExpandProperty IPAddress -Unique
        )

        $status = [ordered]@{
            setup       = "KERBEROS_WORKER"
            hostname    = $env:COMPUTERNAME
            host_ip     = $ips
            os          = (Get-CimInstance Win32_OperatingSystem).Caption
            status      = $State
            message     = $Message
            timestamp   = (Get-Date).ToUniversalTime().ToString("o")
            steps       = $steps
        }

        $temporaryFile = "$statusFile.tmp"
        $status | ConvertTo-Json -Depth 10 |
            Set-Content -LiteralPath $temporaryFile -Encoding UTF8
        Move-Item -LiteralPath $temporaryFile -Destination $statusFile -Force

        # Refresh in-memory state so subsequent step checks see updates.
        $script:existingStatus = $status | ConvertTo-Json -Depth 10 | ConvertFrom-Json
    }

    # --------------------------------------------------------
    # 3. Verify encrypted configuration exists
    # --------------------------------------------------------
    if (Test-StepCompleted -StepName "configuration_check") {
        Write-Output "Configuration check already completed. Skipping."
    }
    else {
        if (-not (Test-Path -LiteralPath $configFile) -or
            (Get-Item -LiteralPath $configFile).Length -le 0) {
            throw "Encrypted worker configuration is missing or empty: $configFile"
        }

        Save-WorkerStatus -State "COMPLETED" `
            -Message "Encrypted configuration file exists." `
            -StepName "configuration_check"
    }

    # --------------------------------------------------------
    # 4. Dynamic storage check
    #    No arbitrary 20 GB threshold. Estimate from the actual
    #    encrypted config file plus log/status/audit overhead.
    # --------------------------------------------------------
    if (Test-StepCompleted -StepName "storage_check") {
        Write-Output "Storage check already completed. Skipping."
    }
    else {
        if (-not (Test-Path -LiteralPath $configFile)) {
            throw "Cannot calculate storage requirement: encrypted config is missing."
        }

        $configBytes = (Get-Item -LiteralPath $configFile).Length

        # Config may be read/decrypted to a temporary file during setup.
        # Add 20% overhead plus a small 1 MiB allowance for status/log/audit files.
        $requiredBytes = [math]::Ceiling(($configBytes * 2) * 1.20) + 1MB

        $baseRoot = [System.IO.Path]::GetPathRoot(
            [System.IO.Path]::GetFullPath($Base)
        )
        $systemRoot = [System.IO.Path]::GetPathRoot($env:SystemRoot)

        $checkedRoots = @($baseRoot, $systemRoot) | Where-Object { $_ } | Select-Object -Unique

        foreach ($root in $checkedRoots) {
            $driveLetter = $root.TrimEnd('\').TrimEnd(':')
            $volume = Get-Volume -DriveLetter $driveLetter -ErrorAction Stop
            $freeBytes = [int64]$volume.SizeRemaining

            Write-Output ("Drive {0}: free {1:N2} MB; estimated required {2:N2} MB" -f
                $driveLetter,
                ($freeBytes / 1MB),
                ($requiredBytes / 1MB)
            )

            if ($freeBytes -lt $requiredBytes) {
                throw ("Insufficient storage on drive {0}: Available {1:N2} MB; required approximately {2:N2} MB." -f
                    $driveLetter,
                    ($freeBytes / 1MB),
                    ($requiredBytes / 1MB)
                )
            }
        }

        Save-WorkerStatus -State "COMPLETED" `
            -Message "Dynamic storage check passed. Requirement was calculated from configuration size and setup working-space overhead." `
            -StepName "storage_check"
    }

    # --------------------------------------------------------
    # 5. Check built-in Windows prerequisites
    # --------------------------------------------------------
    if (Test-StepCompleted -StepName "prerequisites_check") {
        Write-Output "Prerequisite check already completed. Skipping."
    }
    else {
        $requiredCommands = @(
            "Get-NetIPAddress",
            "Get-CimInstance",
            "Add-Computer",
            "Test-ComputerSecureChannel"
        )

        foreach ($commandName in $requiredCommands) {
            if (-not (Get-Command $commandName -ErrorAction SilentlyContinue)) {
                throw "Required Windows command is unavailable: $commandName"
            }
        }

        Save-WorkerStatus -State "COMPLETED" `
            -Message "Required Windows commands and prerequisites are available." `
            -StepName "prerequisites_check"
    }

    # --------------------------------------------------------
    # 6. Worker ready for Backend-triggered setup
    # --------------------------------------------------------
    Save-WorkerStatus -State "READY_FOR_BACKEND_EXECUTION" `
        -Message "Configuration, dynamic storage and prerequisite checks passed. Backend may trigger the actual Kerberos setup script." `
        -StepName "worker_precheck"

    Write-Output "Worker precheck completed successfully."
    Write-Output "Status: READY_FOR_BACKEND_EXECUTION"
    Write-Output "Backend may now trigger the actual Kerberos setup script."
}
catch {
    try {
        $statusFile = Join-Path $Base "status\worker-setup-status.json"
        $failure = [ordered]@{
            setup     = "KERBEROS_WORKER"
            hostname  = $env:COMPUTERNAME
            status    = "FAILED"
            message   = $_.Exception.Message
            timestamp = (Get-Date).ToUniversalTime().ToString("o")
        }
        $failure | ConvertTo-Json -Depth 8 |
            Set-Content -LiteralPath $statusFile -Encoding UTF8
    }
    catch {
        Write-Warning "Could not write failure status: $($_.Exception.Message)"
    }
    throw
}
finally {
    if ($transcriptStarted) {
        Stop-Transcript | Out-Null
    }
}

