[CmdletBinding()]
param(
    [string]$ConfigPath = "C:\ProgramData\KubeForge\iis\config\worker-config.json",
    [string]$BackendStatusEndpoint = "",
    [string]$ApiToken = ""
)

$ErrorActionPreference = "Stop"
$SoftwareName = "IIS"
$Root = "C:\ProgramData\KubeForge\iis"
$StatusDir = Join-Path $Root "status"
$LogDir = Join-Path $Root "logs"
$AuditDir = Join-Path $Root "audit"
$StatusFile = Join-Path $StatusDir "status.json"
$LogFile = Join-Path $LogDir "installation.log"
$AuditFile = Join-Path $AuditDir "audit.json"

$script:Audit = New-Object System.Collections.ArrayList
$script:Completed = New-Object System.Collections.ArrayList
$script:Skipped = New-Object System.Collections.ArrayList
$script:Failed = New-Object System.Collections.ArrayList
$script:ErrorMessage = $null
$script:StartedAt = (Get-Date).ToUniversalTime().ToString("o")

function Write-Log {
    param([string]$Message, [string]$Level = "INFO")
    $line = "{0} [{1}] {2}" -f (Get-Date).ToUniversalTime().ToString("o"), $Level, $Message
    Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
    Write-Host $line
}
function Add-StepAudit {
    param([string]$Step,[string]$Command,[string]$Status,[string]$Details = "",[string]$ErrorText = "",[double]$Duration = 0)
    $null = $script:Audit.Add([pscustomobject]@{
        timestamp_utc = (Get-Date).ToUniversalTime().ToString("o")
        step = $Step; command = $Command; status = $Status
        duration_seconds = [math]::Round($Duration,3)
        details = $Details; error = $ErrorText
    })
    $script:Audit | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $AuditFile -Encoding UTF8
}
function Set-StepResult {
    param([string]$Step,[ValidateSet("COMPLETED","SKIPPED","FAILED")][string]$State,[string]$Reason = "")
    switch ($State) {
        "COMPLETED" { $null = $script:Completed.Add($Step) }
        "SKIPPED"   { $null = $script:Skipped.Add($Step) }
        "FAILED"    { $null = $script:Failed.Add($Step) }
    }
    Add-StepAudit -Step $Step -Command $Step -Status $State -Details $Reason
    Write-Log "$Step : $State$(if($Reason){' - '+$Reason})"
}
function Invoke-Tracked {
    param([string]$Step,[string]$Command,[scriptblock]$Action)
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try {
        $result = & $Action
        $sw.Stop()
        $details = ""
        if ($null -ne $result) {
            $details = (($result | Out-String).Trim())
            if ($details.Length -gt 1200) { $details = $details.Substring(0,1200) }
        }
        Add-StepAudit -Step $Step -Command $Command -Status "COMPLETED" -Details $details -Duration $sw.Elapsed.TotalSeconds
        $null = $script:Completed.Add($Step)
        Write-Log "$Step completed."
        return $result
    } catch {
        $sw.Stop()
        Add-StepAudit -Step $Step -Command $Command -Status "FAILED" -ErrorText $_.Exception.Message -Duration $sw.Elapsed.TotalSeconds
        $null = $script:Failed.Add($Step)
        throw
    }
}
function Get-ConfigValue {
    param($Object,[string]$Path,$Default = $null)
    $current = $Object
    foreach ($part in $Path.Split(".")) {
        if ($null -eq $current) { return $Default }
        $property = $current.PSObject.Properties[$part]
        if ($null -eq $property) { return $Default }
        $current = $property.Value
    }
    if ($null -eq $current) { return $Default }
    return $current
}
function Test-Administrator {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($id)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
function Test-IISInstalled {
    try {
        if (Get-Command Get-WindowsFeature -ErrorAction SilentlyContinue) {
            return [bool](Get-WindowsFeature -Name Web-Server -ErrorAction Stop).Installed
        }
        return ((Get-WindowsOptionalFeature -Online -FeatureName IIS-WebServerRole -ErrorAction Stop).State -eq "Enabled")
    } catch { return $false }
}
function Get-IPv4 {
    return @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
        Select-Object -ExpandProperty IPAddress -Unique)
}
function Save-Status {
    param([string]$Status)
    [ordered]@{
        software = $SoftwareName
        overall_status = $Status
        host_name = $env:COMPUTERNAME
        host_ip = @(Get-IPv4)
        started_at_utc = $script:StartedAt
        finished_at_utc = (Get-Date).ToUniversalTime().ToString("o")
        completed_steps = @($script:Completed)
        skipped_steps = @($script:Skipped)
        failed_steps = @($script:Failed)
        error = $script:ErrorMessage
    } | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $StatusFile -Encoding UTF8
}
function Send-BackendSummary {
    param([string]$Status)
    if ([string]::IsNullOrWhiteSpace($BackendStatusEndpoint)) {
        Write-Log "BackendStatusEndpoint not supplied; summary remains local." "WARN"
        return
    }
    try {
        $body = @{
            software = $SoftwareName
            status = $Status
            host_name = $env:COMPUTERNAME
            host_ip = @(Get-IPv4)
            completed_steps = @($script:Completed)
            skipped_steps = @($script:Skipped)
            failed_steps = @($script:Failed)
            error = $script:ErrorMessage
            started_at_utc = $script:StartedAt
            completed_at_utc = (Get-Date).ToUniversalTime().ToString("o")
        } | ConvertTo-Json -Depth 10
        $headers = @{}
        if ($ApiToken) { $headers["Authorization"] = "Bearer $ApiToken" }
        Invoke-RestMethod -Uri $BackendStatusEndpoint -Method Post -Headers $headers `
            -ContentType "application/json" -Body $body -TimeoutSec 20 | Out-Null
        Add-StepAudit -Step "backend_callback" -Command "POST completion summary" -Status "COMPLETED"
    } catch {
        Add-StepAudit -Step "backend_callback" -Command "POST completion summary" -Status "FAILED" -ErrorText $_.Exception.Message
        Write-Log "Backend callback failed: $($_.Exception.Message)" "WARN"
    }
}
function Ensure-Symlink {
    param([bool]$Enabled,[string]$SourcePath,[string]$LinkPath)
    if (-not $Enabled) { Set-StepResult "symlink" "SKIPPED" "Disabled in JSON configuration."; return }
    if ([string]::IsNullOrWhiteSpace($SourcePath) -or [string]::IsNullOrWhiteSpace($LinkPath)) {
        throw "When symlink.enabled=true, both symlink.source_path and symlink.link_path are required."
    }
    if (-not (Test-Path -LiteralPath $SourcePath)) { throw "Symlink source_path does not exist: $SourcePath" }
    if (Test-Path -LiteralPath $LinkPath) {
        $item = Get-Item -LiteralPath $LinkPath -Force
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -and $item.Target -contains $SourcePath) {
            Set-StepResult "symlink" "SKIPPED" "Correct symlink already exists."
            return
        }
        throw "link_path already exists and is not the requested symlink: $LinkPath"
    }
    Invoke-Tracked -Step "symlink" -Command "New-Item -ItemType SymbolicLink using JSON source_path/link_path" -Action {
        New-Item -ItemType SymbolicLink -Path $LinkPath -Target $SourcePath -ErrorAction Stop | Out-Null
    } | Out-Null
}

# Prepare local state directories.
New-Item -ItemType Directory -Path $StatusDir,$LogDir,$AuditDir,(Split-Path -Parent $ConfigPath) -Force | Out-Null
Write-Log "Starting IIS setup. Windows-only workflow."

$overall = "FAILED"
try {
    if ($env:OS -ne "Windows_NT") { throw "IIS setup is supported only on Windows." }
    if (-not (Test-Administrator)) { throw "Run this script from an elevated PowerShell session." }
    if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) { throw "Configuration file not found: $ConfigPath" }

    $cfg = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $iis = Get-ConfigValue $cfg "iis" $null
    if ($null -eq $iis) { throw "Missing 'iis' object in JSON configuration." }

    $multiEnabled = [bool](Get-ConfigValue $iis "multiple_instances.enabled" $false)
    $instanceCount = [int](Get-ConfigValue $iis "multiple_instances.count" 1)
    if ($instanceCount -lt 1) { throw "iis.multiple_instances.count must be at least 1." }
    if (-not $multiEnabled) { $instanceCount = 1 }

    $defaultSitePath = [string](Get-ConfigValue $iis "site_path" "C:\inetpub\wwwroot")
    $defaultPort = [int](Get-ConfigValue $iis "default_port" 80)
    $firewallEnabled = [bool](Get-ConfigValue $iis "firewall.allow_http" $true)
    $firewallProfiles = @(Get-ConfigValue $iis "firewall.profiles" @("Domain","Private"))
    $firewallRulePrefix = [string](Get-ConfigValue $iis "firewall.rule_name" "IIS HTTP")
    $storageBytes = [long](Get-ConfigValue $iis "storage_required_bytes" 0)

    # Storage check uses backend-provided per-installation estimate, not a fixed GB threshold.
    if (-not (Test-IISInstalled)) {
        if ($storageBytes -le 0) { throw "iis.storage_required_bytes must contain the estimated IIS installation requirement from Backend." }
        $systemDrive = $env:SystemDrive
        $disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$systemDrive'" -ErrorAction Stop
        $required = [long][math]::Ceiling($storageBytes * 1.2)
        if ([long]$disk.FreeSpace -lt $required) {
            throw "Insufficient free space on $systemDrive. Required with 20% headroom: $required bytes; available: $($disk.FreeSpace) bytes."
        }
        Set-StepResult "storage_precheck" "COMPLETED" "drive=$systemDrive; required_bytes=$storageBytes; with_headroom=$required; free_bytes=$($disk.FreeSpace)"
    } else {
        Set-StepResult "storage_precheck" "SKIPPED" "IIS feature already installed; no feature installation space needed."
    }

    $isServer = [bool](Get-Command Get-WindowsFeature -ErrorAction SilentlyContinue)
    Set-StepResult "os_detection" "COMPLETED" $(if($isServer){"Windows Server"}else{"Windows Client"})

    if (Test-IISInstalled) {
        Set-StepResult "iis_feature_install" "SKIPPED" "IIS is already installed."
    } else {
        if ($isServer) {
            Invoke-Tracked "iis_feature_install" "Install-WindowsFeature Web-Server -IncludeManagementTools" {
                Install-WindowsFeature -Name Web-Server -IncludeManagementTools -ErrorAction Stop | Out-Null
            } | Out-Null
        } else {
            Invoke-Tracked "iis_feature_install" "Enable-WindowsOptionalFeature IIS-WebServerRole" {
                Enable-WindowsOptionalFeature -Online -FeatureName IIS-WebServerRole -All -NoRestart -ErrorAction Stop | Out-Null
                Enable-WindowsOptionalFeature -Online -FeatureName IIS-WebServer -All -NoRestart -ErrorAction Stop | Out-Null
                Enable-WindowsOptionalFeature -Online -FeatureName IIS-ManagementConsole -All -NoRestart -ErrorAction SilentlyContinue | Out-Null
            } | Out-Null
        }
        if (-not (Test-IISInstalled)) { throw "IIS feature installation could not be verified." }
    }

    Invoke-Tracked "webadministration_module" "Import-Module WebAdministration" {
        Import-Module WebAdministration -ErrorAction Stop
    } | Out-Null

    Invoke-Tracked "w3svc_service" "Set W3SVC Automatic and ensure Running" {
        Set-Service -Name W3SVC -StartupType Automatic -ErrorAction Stop
        $svc = Get-Service -Name W3SVC -ErrorAction Stop
        if ($svc.Status -ne "Running") { Start-Service -Name W3SVC -ErrorAction Stop }
        (Get-Service -Name W3SVC).WaitForStatus("Running",[TimeSpan]::FromSeconds(30))
    } | Out-Null

    # Optional symlink: both locations come from JSON. IIS site physical paths remain separately configurable.
    $symEnabled = [bool](Get-ConfigValue $iis "symlink.enabled" $false)
    $symSource = [string](Get-ConfigValue $iis "symlink.source_path" "")
    $symLink = [string](Get-ConfigValue $iis "symlink.link_path" "")
    Ensure-Symlink -Enabled $symEnabled -SourcePath $symSource -LinkPath $symLink

    $instances = @(Get-ConfigValue $iis "instances" @())
    if ($instances.Count -lt $instanceCount) {
        # For one instance, preserve the original Default Web Site defaults.
        if ($instanceCount -eq 1 -and $instances.Count -eq 0) {
            $instances = @([pscustomobject]@{ name="Default Web Site"; site_path=$defaultSitePath; port=$defaultPort; host_header="" })
        } else {
            throw "iis.instances must contain at least $instanceCount instance entries when multiple instances are enabled."
        }
    }
    if ($instances.Count -gt $instanceCount) { $instances = @($instances | Select-Object -First $instanceCount) }

    $seenBindings = @{}
    foreach ($instance in $instances) {
        $siteName = [string](Get-ConfigValue $instance "name" "")
        if ([string]::IsNullOrWhiteSpace($siteName)) { throw "Each IIS instance requires a non-empty 'name'." }
        $sitePath = [string](Get-ConfigValue $instance "site_path" $defaultSitePath)
        $portValue = Get-ConfigValue $instance "port" $null
        if ($null -eq $portValue -or [string]::IsNullOrWhiteSpace([string]$portValue)) { $port = $defaultPort }
        else { $port = [int]$portValue }
        if ($port -lt 1 -or $port -gt 65535) { throw "Invalid port $port for IIS instance '$siteName'." }
        $hostHeader = [string](Get-ConfigValue $instance "host_header" "")
        $bindingKey = "$port|$hostHeader"
        if ($seenBindings.ContainsKey($bindingKey)) { throw "Duplicate configured IIS binding for port $port and host_header '$hostHeader'." }
        $seenBindings[$bindingKey] = $siteName

        # Check site directory on its own volume. Create it only when absent.
        $siteDrive = [IO.Path]::GetPathRoot($sitePath).TrimEnd('\')
        if (-not (Test-Path -LiteralPath $sitePath -PathType Container)) {
            Invoke-Tracked "site_directory_$siteName" "Create IIS site directory $sitePath" {
                New-Item -Path $sitePath -ItemType Directory -Force -ErrorAction Stop | Out-Null
            } | Out-Null
        } else {
            Set-StepResult "site_directory_$siteName" "SKIPPED" "Directory already exists; existing files preserved."
        }

        $index = Join-Path $sitePath "index.html"
        if (-not (Test-Path -LiteralPath $index -PathType Leaf)) {
            Invoke-Tracked "default_page_$siteName" "Create index.html only if absent" {
                @'
<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>IIS Server</title></head>
<body><h1>IIS is running successfully.</h1></body></html>
'@ | Set-Content -LiteralPath $index -Encoding UTF8
            } | Out-Null
        } else {
            Set-StepResult "default_page_$siteName" "SKIPPED" "Existing index.html preserved."
        }

        $site = Get-Website -Name $siteName -ErrorAction SilentlyContinue
        if ($null -eq $site) {
            Invoke-Tracked "website_$siteName" "Create IIS website $siteName" {
                New-Website -Name $siteName -PhysicalPath $sitePath -Port $port -IPAddress "*" -HostHeader $hostHeader -ErrorAction Stop | Out-Null
            } | Out-Null
        } else {
            Set-StepResult "website_$siteName" "SKIPPED" "Website already exists."
            if ($site.PhysicalPath -ne $sitePath) {
                Invoke-Tracked "website_path_$siteName" "Align IIS website physical path" {
                    Set-ItemProperty "IIS:\Sites\$siteName" -Name physicalPath -Value $sitePath -ErrorAction Stop
                } | Out-Null
            } else {
                Set-StepResult "website_path_$siteName" "SKIPPED" "Physical path already matches configuration."
            }
        }

        $expectedBinding = "*:${port}:$hostHeader"
        $binding = Get-WebBinding -Name $siteName -Protocol "http" -ErrorAction SilentlyContinue |
            Where-Object { $_.bindingInformation -eq $expectedBinding }
        if ($binding) {
            Set-StepResult "http_binding_$siteName" "SKIPPED" "HTTP binding $expectedBinding already exists."
        } else {
            Invoke-Tracked "http_binding_$siteName" "Create HTTP binding $expectedBinding" {
                New-WebBinding -Name $siteName -Protocol "http" -Port $port -IPAddress "*" -HostHeader $hostHeader -ErrorAction Stop | Out-Null
            } | Out-Null
        }

        if ((Get-Website -Name $siteName -ErrorAction Stop).State -eq "Started") {
            Set-StepResult "start_website_$siteName" "SKIPPED" "Website already started."
        } else {
            Invoke-Tracked "start_website_$siteName" "Start-Website $siteName" {
                Start-Website -Name $siteName -ErrorAction Stop
            } | Out-Null
        }

        if ($firewallEnabled) {
            $activeProfiles = @(Get-NetFirewallProfile -ErrorAction Stop | Where-Object { $_.Enabled })
            if ($activeProfiles.Count -eq 0) {
                Set-StepResult "firewall_$siteName" "SKIPPED" "Windows Firewall is inactive; no rule added."
            } else {
                $ruleName = "$firewallRulePrefix $siteName TCP $port"
                $matching = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue |
                    Where-Object { $_.Enabled -eq "True" -and $_.Direction -eq "Inbound" -and $_.Action -eq "Allow" }
                $ruleOK = $false
                foreach ($rule in @($matching)) {
                    $pf = $rule | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue
                    if ($pf -and $pf.Protocol -eq "TCP" -and [string]$pf.LocalPort -eq [string]$port) { $ruleOK = $true; break }
                }
                if ($ruleOK) {
                    Set-StepResult "firewall_$siteName" "SKIPPED" "Matching enabled inbound TCP rule already exists."
                } else {
                    Invoke-Tracked "firewall_$siteName" "Create inbound TCP $port firewall rule for enabled profiles" {
                        New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $port `
                            -Action Allow -Profile $firewallProfiles -ErrorAction Stop | Out-Null
                    } | Out-Null
                }
            }
        } else {
            Set-StepResult "firewall_$siteName" "SKIPPED" "Firewall rule disabled in JSON."
        }

        try {
            Invoke-Tracked "local_http_test_$siteName" "HTTP localhost test for port $port" {
                $r = Invoke-WebRequest -Uri "http://localhost:$port" -UseBasicParsing -TimeoutSec 10 -ErrorAction Stop
                "HTTP status=$($r.StatusCode)"
            } | Out-Null
        } catch {
            Write-Log "Local HTTP test warning for '$siteName': $($_.Exception.Message)" "WARN"
        }
    }

    # Final verification for every requested site.
    foreach ($instance in $instances) {
        $name = [string]$instance.name
        $port = [int](Get-ConfigValue $instance "port" $defaultPort)
        if (-not (Get-Website -Name $name -ErrorAction SilentlyContinue)) { throw "Final verification failed: site '$name' missing." }
        if ((Get-Website -Name $name).State -ne "Started") { throw "Final verification failed: site '$name' is not started." }
        if (-not (Get-WebBinding -Name $name -Protocol "http" -ErrorAction SilentlyContinue |
            Where-Object { $_.bindingInformation -like "*:${port}:*" })) {
            throw "Final verification failed: HTTP binding for '$name' on port $port missing."
        }
    }
    Set-StepResult "final_verification" "COMPLETED" "$instanceCount IIS site(s) verified."

    $overall = "COMPLETED"
    Write-Log "IIS setup completed. Instances configured: $instanceCount."
} catch {
    $script:ErrorMessage = $_.Exception.Message
    $overall = "FAILED"
    Write-Log $script:ErrorMessage "ERROR"
    Add-StepAudit -Step "workflow" -Command "IIS installation workflow" -Status "FAILED" -ErrorText $script:ErrorMessage
} finally {
    Save-Status -Status $overall
    Send-BackendSummary -Status $overall
}

Write-Host ""
Write-Host "IIS workflow: $overall"
Write-Host "Status: $StatusFile"
Write-Host "Logs:   $LogFile"
Write-Host "Audit:  $AuditFile"
if ($overall -ne "COMPLETED") { exit 1 }
foreach ($ip in (Get-IPv4)) { Write-Host "Server: http://$ip" }
