#requires -RunAsAdministrator
<#
MySQL Windows MSI Setup Assistant (idempotent, automatable)
Every step checks first and is skipped if already done. Never deletes data. Passwords are never printed.
#>
[CmdletBinding()]
param(
    [string]$Version,                      # e.g. 8.4 / 9.7 (skips the menu)
    [string]$MsiPath,                      # path to mysql-*-winx64.msi (needed only if not installed)
    [int]$Port,                            # port for a NEW instance
    [SecureString]$RootPassword,
    [SecureString]$AppPassword,
    [ValidatePattern('^[A-Za-z0-9_]{1,32}$')][string]$Database = "sampledb",
    [ValidatePattern('^[A-Za-z0-9_]{1,32}$')][string]$AppUser  = "cloudhedge",
    [switch]$AllowOldVersion,              # needed for EOL/SUPERSEDED series in -NonInteractive
    [switch]$NonInteractive,               # never prompt; fail if something is missing
    [string]$ConfigPath = "$env:ProgramData\SoftwareInstallation\MySQL\config\worker-config.json",
    [string]$BackendStatusEndpoint,
    [string]$ApiToken
)

$ErrorActionPreference = "Stop"
$RequestedPort = $Port

# Automation bootstrap: values and secret names come from decrypted worker JSON.
$script:AutomationConfig = $null
$script:RunLogRoot = Join-Path $env:ProgramData 'SoftwareInstallation\MySQL\logs'
$script:RunAuditRoot = Join-Path $env:ProgramData 'SoftwareInstallation\MySQL\audit'
$script:RunStatusRoot = Join-Path $env:ProgramData 'SoftwareInstallation\MySQL\status'
$script:StartedAt = (Get-Date).ToUniversalTime()
foreach ($d in @($script:RunLogRoot,$script:RunAuditRoot,$script:RunStatusRoot)) {
    New-Item -ItemType Directory -Path $d -Force | Out-Null
}
$script:RunId = [guid]::NewGuid().ToString('N')
$script:TranscriptPath = Join-Path $script:RunLogRoot ("mysql-{0}.log" -f $script:RunId)
$script:AuditPath = Join-Path $script:RunAuditRoot ("mysql-{0}.json" -f $script:RunId)
$script:BackendEndpoint = $BackendStatusEndpoint
$script:BackendToken = $ApiToken
$script:AuditEvents = [System.Collections.Generic.List[object]]::new()

if (Test-Path -LiteralPath $ConfigPath) {
    $script:AutomationConfig = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
    $mc = $script:AutomationConfig.mysql
    if (-not $Version) { $Version = [string]$mc.version }
    if (-not $MsiPath) { $MsiPath = [string]$mc.msi_path }
    if (-not $Port -and $mc.port) { $Port = [int]$mc.port; $RequestedPort = $Port }
    if ($mc.database) { $Database = [string]$mc.database }
    if ($mc.app_user) { $AppUser = [string]$mc.app_user }
    if (-not $BackendStatusEndpoint) { $script:BackendEndpoint = [string]$script:AutomationConfig.backend.status_endpoint }
    if (-not $ApiToken -and $script:AutomationConfig.backend.api_token_env) { $script:BackendToken = [Environment]::GetEnvironmentVariable([string]$script:AutomationConfig.backend.api_token_env) }
    if ($mc.root_password_env) {
        $v = [Environment]::GetEnvironmentVariable([string]$mc.root_password_env)
        if ($v) { $RootPassword = ConvertTo-SecureString $v -AsPlainText -Force }
    }
    if ($mc.app_password_env) {
        $v = [Environment]::GetEnvironmentVariable([string]$mc.app_password_env)
        if ($v) { $AppPassword = ConvertTo-SecureString $v -AsPlainText -Force }
    }
    if ($mc.instances -and @($mc.instances).Count -gt 1) { throw 'This uploaded Windows MSI script manages one MySQL instance per run. Multiple Windows instances require a separate instance orchestration layer.' }
    if ($mc.firewall.allow_remote -eq $true) { throw 'Remote MySQL access is not implemented by this source script; it binds new instances to 127.0.0.1. Set mysql.firewall.allow_remote=false.' }
    $required = [int64]$mc.storage_required_bytes
    if ($required -gt 0) {
        $drive = [IO.Path]::GetPathRoot($env:ProgramData)
        $disk = Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DeviceID -eq $drive.TrimEnd('\') }
        $needed = [int64][math]::Ceiling($required * 1.2)
        if (-not $disk -or [int64]$disk.FreeSpace -lt $needed) { throw "Insufficient free storage on $drive. Required estimate plus 20% headroom: $needed bytes." }
    }
    $script:AuditEvents.Add([pscustomobject]@{ time=(Get-Date).ToUniversalTime().ToString('o'); event='configuration_loaded'; config_path=$ConfigPath; mysql_version=$Version; database=$Database; app_user=$AppUser; requested_port=$Port })
}
if ($BackendStatusEndpoint) { $script:BackendEndpoint = $BackendStatusEndpoint }
if ($ApiToken) { $script:BackendToken = $ApiToken }
try { Start-Transcript -LiteralPath $script:TranscriptPath -Force | Out-Null } catch {}

function Save-RunAudit([string]$Status, [string]$Message) {
    $script:AuditEvents.Add([pscustomobject]@{ time=(Get-Date).ToUniversalTime().ToString('o'); event='completion'; status=$Status; message=$Message })
    [pscustomobject]@{ run_id=$script:RunId; started_at=$script:StartedAt.ToString('o'); completed_at=(Get-Date).ToUniversalTime().ToString('o'); status=$Status; events=@($script:AuditEvents) } |
        ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $script:AuditPath -Encoding UTF8
    if ($script:BackendEndpoint) {
        $body = @{ product='mysql'; run_id=$script:RunId; status=$Status; message=$Message; completed_at=(Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Depth 4
        try {
            $headers = @{}
            if ($script:BackendToken) { $headers.Authorization = "Bearer $($script:BackendToken)" }
            Invoke-RestMethod -Uri $script:BackendEndpoint -Method Post -Headers $headers -ContentType 'application/json' -Body $body -TimeoutSec 20 | Out-Null
        } catch { Write-Warn "Backend completion callback failed: $($_.Exception.Message)" }
    }
    try { Stop-Transcript | Out-Null } catch {}
}

# Always persist a failed audit/status before exiting. Bare `exit 1` would
# leave the Backend with no vendor status or callback for a failed install.
function Fail-Run([string]$Message) {
    Write-Fail $Message
    Save-RunAudit 'failed' $Message
    exit 1
}

function Write-Info([string]$m) { Write-Host "[INFO] $m" -ForegroundColor Cyan }
function Write-Ok([string]$m)   { Write-Host "[PASS] $m" -ForegroundColor Green }
function Write-Skip([string]$m) { Write-Host "[SKIP] $m" -ForegroundColor DarkGray }
function Write-Warn([string]$m) { Write-Host "[WARN] $m" -ForegroundColor Yellow }
function Write-Fail([string]$m) { Write-Host "[ERROR] $m" -ForegroundColor Red }

# ---------------- version catalogue ----------------
$UrlCurrent = "https://dev.mysql.com/downloads/mysql/"
$Url84      = "https://dev.mysql.com/downloads/mysql/8.4.html"
$Url80      = "https://dev.mysql.com/downloads/mysql/8.0.html"
$UrlArchive = "https://downloads.mysql.com/archives/community/"

$VersionList = @(
  @{ Label="26.10"; Track="Innovation"; Tag="NEWEST";     Url=$UrlCurrent; Use="Newest features. Dev/test, or teams that can upgrade quarterly. Check it is on the download page yet; if not, use 26.7." },
  @{ Label="26.7";  Track="Innovation"; Tag="CURRENT GA"; Url=$UrlCurrent; Use="Latest GA Innovation (calendar versioning). Good for new features with quarterly upgrades." },
  @{ Label="9.7";   Track="LTS";        Tag="RECOMMENDED";Url=$UrlCurrent; Use="Best default for NEW production systems: long support, stable behaviour." },
  @{ Label="8.4";   Track="LTS";        Tag="STABLE";     Url=$Url84;      Use="Conservative production / apps tested on 8.x. mysql_native_password is disabled by default." },
  @{ Label="9.6";   Track="Innovation"; Tag="SUPERSEDED"; Url=$UrlArchive; Use="Old Innovation. Only for reproducing issues; not for new installs." },
  @{ Label="9.5";   Track="Innovation"; Tag="SUPERSEDED"; Url=$UrlArchive; Use="Old Innovation. Only for reproducing issues." },
  @{ Label="9.4";   Track="Innovation"; Tag="SUPERSEDED"; Url=$UrlArchive; Use="Old Innovation. Only for reproducing issues." },
  @{ Label="9.3";   Track="Innovation"; Tag="SUPERSEDED"; Url=$UrlArchive; Use="Old Innovation. Only for reproducing issues." },
  @{ Label="9.2";   Track="Innovation"; Tag="SUPERSEDED"; Url=$UrlArchive; Use="Old Innovation. Only for reproducing issues." },
  @{ Label="9.1";   Track="Innovation"; Tag="SUPERSEDED"; Url=$UrlArchive; Use="Old Innovation. Only for reproducing issues." },
  @{ Label="9.0";   Track="Innovation"; Tag="SUPERSEDED"; Url=$UrlArchive; Use="Old Innovation. mysql_native_password removed." },
  @{ Label="8.0";   Track="Legacy";     Tag="END OF LIFE";Url=$Url80;      Use="EOL since April 2026, no security fixes. Only for legacy compatibility testing." }
)

# ---------------- helpers ----------------
function Read-Choice([string]$Prompt, [string[]]$Allowed) {
    if ($NonInteractive) { throw "Input required in -NonInteractive mode: $Prompt" }
    while ($true) {
        $value = (Read-Host $Prompt).Trim()
        if ($Allowed -contains $value) { return $value }
        Write-Warn ("Please enter one of: " + (($Allowed | Where-Object { $_ }) -join ", "))
    }
}

# Detects the Windows version and returns a MySQL recommendation.
function Get-OsRecommendation {
    $os    = Get-CimInstance Win32_OperatingSystem
    $build = [int]$os.BuildNumber
    $is64  = $os.OSArchitecture -match '64'
    $isSrv = $os.ProductType -ne 1

    $name = if ($isSrv) {
        switch ($build) { 14393 {"Windows Server 2016"} 17763 {"Windows Server 2019"} 20348 {"Windows Server 2022"} 26100 {"Windows Server 2025"} default {$os.Caption} }
    } elseif ($build -ge 22000) { "Windows 11" }
    elseif ($build -ge 10240)   { "Windows 10" }
    else                        { $os.Caption }

    $vc = Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64" -ErrorAction SilentlyContinue
    $vcOk = [bool]($vc -and $vc.Installed -eq 1)

    Write-Host "Detected OS: $name (build $build, $($os.OSArchitecture))" -ForegroundColor Cyan

    $rec = $null
    if (-not $is64) {
        Write-Fail "32-bit Windows detected. Current MySQL releases require 64-bit Windows."
    } elseif ($build -lt 14393) {
        Write-Warn "$name is older than Windows 10 / Server 2016. Current MySQL releases do not support it. Upgrade Windows first."
    } else {
        $rec = "9.7"
        Write-Ok "Recommended for this OS: MySQL 9.7 LTS (use 8.4 LTS if your apps are only tested on 8.x)."
        Write-Info "Confirm your exact OS is listed at dev.mysql.com/doc/refman/en/supported-platforms.html"
    }
    if (-not $vcOk) { Write-Warn "Visual C++ 2015-2022 x64 Redistributable not found. Install it before MySQL or the service may not start." }
    return $rec
}

function Select-Version {
    if ($Version) {
        $m = $VersionList | Where-Object { $_.Label -eq $Version } | Select-Object -First 1
        if (-not $m) { throw "Unknown -Version '$Version'. Valid: $(($VersionList | ForEach-Object { $_.Label }) -join ', ')" }
        return $m
    }
    $rec = $script:OsRec
    if ($NonInteractive) {
        if (-not $rec) { throw "No MySQL version is recommended for this OS. Pass -Version explicitly." }
        Write-Info "Using OS-recommended version $rec."
        return $VersionList | Where-Object { $_.Label -eq $rec } | Select-Object -First 1
    }
    Write-Host "Choose a MySQL release series:" -ForegroundColor Cyan
    for ($i = 0; $i -lt $VersionList.Count; $i++) {
        $v = $VersionList[$i]
        $color = switch ($v.Tag) { "RECOMMENDED" {"Green"} "END OF LIFE" {"Red"} "SUPERSEDED" {"DarkYellow"} default {"White"} }
        $mark = if ($v.Label -eq $rec) { "  <-- recommended for your OS" } else { "" }
        Write-Host ("  {0,2}. MySQL {1,-6} {2,-10} [{3}]{4}" -f ($i+1), $v.Label, $v.Track, $v.Tag, $mark) -ForegroundColor $color
        Write-Host ("        {0}" -f $v.Use) -ForegroundColor DarkGray
    }
    $allowed = @(1..$VersionList.Count | ForEach-Object { "$_" })
    $prompt  = "Enter choice (1-$($VersionList.Count))"
    if ($rec) { $allowed += ""; $prompt += " [Enter = $rec]" }
    $c = Read-Choice $prompt $allowed
    if ($c -eq "") { return $VersionList | Where-Object { $_.Label -eq $rec } | Select-Object -First 1 }
    return $VersionList[[int]$c - 1]
}

function Convert-SecureStringToPlainText([Security.SecureString]$s) {
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

function Test-StrongPassword([string]$p) {
    return ($p.Length -ge 12 -and $p -cmatch '[A-Z]' -and $p -cmatch '[a-z]' -and
            $p -match '\d' -and $p -match '^[A-Za-z0-9_.!@#-]+$')
}

function Get-Secret([Security.SecureString]$Given, [string]$Prompt, [switch]$Strong) {
    if ($Given) {
        $p = Convert-SecureStringToPlainText $Given
        if ($Strong -and -not (Test-StrongPassword $p)) {
            throw "Supplied password fails policy (12+ chars, upper+lower+digit, symbols _ . ! @ # - only)."
        }
        return $p
    }
    if ($NonInteractive) { throw "Missing required password ($Prompt) in -NonInteractive mode." }
    if ($Strong) {
        while ($true) {
            $p = Convert-SecureStringToPlainText (Read-Host $Prompt -AsSecureString)
            if (Test-StrongPassword $p) { return $p }
            Write-Warn "12+ chars, upper + lower + digit; allowed symbols: _ . ! @ # -"
        }
    }
    return Convert-SecureStringToPlainText (Read-Host $Prompt -AsSecureString)
}

function Get-MySQLServices {
    return @(Get-CimInstance Win32_Service |
        Where-Object { $_.PathName -match 'mysqld\.exe' -and $_.PathName -notmatch 'MariaDB' } |
        Sort-Object Name)
}

function Get-ServiceExecutablePath([string]$PathName) {
    if ($PathName -match '^\s*"([^"]+mysqld\.exe)"') { return $Matches[1] }
    if ($PathName -match '^\s*(\S+mysqld\.exe)')     { return $Matches[1].Trim('"') }
    return $null
}

function Get-ServiceConfigPath([string]$PathName) {
    if ($PathName -match '(?i)--defaults-file\s*=\s*"([^"]+)"')   { return $Matches[1] }
    if ($PathName -match '(?i)--defaults-file\s*=\s*([^\s"]+)')   { return $Matches[1] }
    return $null
}

function Get-ConfiguredPort([string]$ConfigPath) {
    if ($ConfigPath -and (Test-Path -LiteralPath $ConfigPath)) {
        $in = $false
        foreach ($line in Get-Content -LiteralPath $ConfigPath) {
            $t = $line.Trim()
            if ($t -match '^\[([^\]]+)\]') { $in = ($Matches[1] -ieq "mysqld"); continue }
            if ($in -and $t -match '^port\s*=\s*(\d+)') { return [int]$Matches[1] }
        }
    }
    return 3306
}

function Get-MysqldVersion([string]$MysqldPath) {
    $ErrorActionPreference = "Continue"
    $out = (& $MysqldPath --version 2>&1 | Out-String)
    if ($out -match 'Ver\s+(\d+\.\d+\.\d+)') { return $Matches[1] }
    return $null
}

function Find-MysqldBySeries([string]$Label) {
    $roots = @("$env:ProgramFiles\MySQL", "${env:ProgramFiles(x86)}\MySQL") | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
    $cands = @()
    foreach ($r in $roots) {
        $cands += Get-ChildItem -LiteralPath $r -Recurse -Depth 4 -File -Filter "mysqld.exe" -ErrorAction SilentlyContinue |
                  Select-Object -ExpandProperty FullName
    }
    foreach ($svc in Get-MySQLServices) {
        $p = Get-ServiceExecutablePath $svc.PathName
        if ($p -and (Test-Path -LiteralPath $p)) { $cands += $p }
    }
    foreach ($c in ($cands | Select-Object -Unique)) {
        $ver = Get-MysqldVersion $c
        if ($ver -and ("$ver." -like "$Label.*")) { return @{ Path = $c; Version = $ver } }
    }
    return $null
}

function Test-PortFree([int]$p) { -not (Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue) }

function Wait-ForPort([int]$p, [int]$TimeoutSec = 90) {
    $end = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $end) {
        if (-not (Test-PortFree $p)) { return $true }
        Start-Sleep -Seconds 2
    }
    return $false
}

# Temp client option file: credentials never appear on a command line.
function New-ClientCnf([string]$User, [string]$Password) {
    $ErrorActionPreference = "Continue"
    $f = Join-Path $env:TEMP ("mysql-" + [guid]::NewGuid().ToString("N") + ".cnf")
    New-Item -ItemType File -Path $f -Force | Out-Null
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls.exe $f /inheritance:r /grant:r "${me}:F" 2>&1 | Out-Null
    $lines = @("[client]", "user=$User", "host=127.0.0.1", "port=$($script:Port)", "protocol=TCP")
    if ($Password) { $lines += ('password="' + (($Password -replace '\\','\\') -replace '"','\"') + '"') }
    Set-Content -LiteralPath $f -Value $lines -Encoding ASCII
    return $f
}

function Invoke-MySQL([string]$Sql, [string]$User = "root", [string]$Password, [switch]$Scalar) {
    $ErrorActionPreference = "Continue"   # native stderr must not throw in PS 5.1
    $cnf = New-ClientCnf $User $Password
    try {
        $a = @("--defaults-extra-file=$cnf", "--batch")   # must be the first argument
        if ($Scalar) { $a += "--skip-column-names" } else { $a += "--table" }
        $raw  = $Sql | & $script:MysqlExe @a 2>&1
        $code = $LASTEXITCODE
        $out  = @($raw | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] } | ForEach-Object { "$_" })
        $err  = @($raw | Where-Object { $_ -is    [Management.Automation.ErrorRecord] } | ForEach-Object { "$_" })
        return @{ Output = $out; Error = $err; ExitCode = $code }
    } finally { Remove-Item -LiteralPath $cnf -Force -ErrorAction SilentlyContinue }
}

function Get-Scalar([string]$Sql, [string]$Password) {
    $r = Invoke-MySQL -Sql $Sql -Password $Password -Scalar
    if ($r.ExitCode -ne 0) { throw "Query failed: $Sql`n$(($r.Error + $r.Output) -join "`n")" }
    $lines = @($r.Output | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    return $lines[-1]
}

function Invoke-Step([string]$Sql, [string]$Password, [string]$What) {
    $r = Invoke-MySQL -Sql $Sql -Password $Password
    if ($r.ExitCode -ne 0) { ($r.Error + $r.Output) | ForEach-Object { Write-Host $_ }; Fail-Run "$What failed." }
    Write-Ok $What
}

# ---------------- main ----------------
if (-not $NonInteractive) { Clear-Host }
Write-Host "====================================================" -ForegroundColor Cyan
Write-Host "       MySQL Windows MSI Setup Assistant" -ForegroundColor Cyan
Write-Host "====================================================" -ForegroundColor Cyan
Write-Host "Idempotent: finished steps are skipped. No data is deleted.`n"

# STEP 0: detect Windows version and recommend a MySQL version
$script:OsRec = Get-OsRecommendation
Write-Host ""

$services = Get-MySQLServices
$mode = "Fresh"
if (-not $Version -and $services.Count -gt 0) {
    if ($NonInteractive) { throw "MySQL service(s) already exist; pass -Version to target a series." }
    Write-Warn "Existing MySQL service(s) detected:"
    $services | ForEach-Object { Write-Host ("  {0} | {1}" -f $_.Name, $_.State) }
    Write-Host "  1. Use an existing MySQL instance"
    Write-Host "  2. Set up / install another MySQL version"
    if ((Read-Choice "Choose (1-2)" @("1","2")) -eq "1") { $mode = "Existing" }
}

$installLog = $null
$script:MysqlExe = $null; $script:Port = 3306
$targetService = $null

if ($mode -eq "Existing") {
    for ($i = 0; $i -lt $services.Count; $i++) {
        Write-Host ("  {0}. {1} | {2}" -f ($i+1), $services[$i].Name, $services[$i].State)
    }
    $allowed = 1..$services.Count | ForEach-Object { "$_" }
    $targetService = $services[[int](Read-Choice "Service number" $allowed) - 1]
    $mysqldPath = Get-ServiceExecutablePath $targetService.PathName
    if (-not $mysqldPath -or -not (Test-Path -LiteralPath $mysqldPath)) { throw "Cannot resolve mysqld.exe from: $($targetService.PathName)" }
    $script:MysqlExe = Join-Path (Split-Path $mysqldPath -Parent) "mysql.exe"
    if (-not (Test-Path -LiteralPath $script:MysqlExe)) { throw "mysql.exe not found: $($script:MysqlExe)" }
    $script:Port = Get-ConfiguredPort (Get-ServiceConfigPath $targetService.PathName)
}
else {
    $sel   = Select-Version
    $label = $sel.Label
    if ($sel.Tag -in @("END OF LIFE","SUPERSEDED")) {
        Write-Warn "MySQL $label is $($sel.Tag). Not recommended for new installs."
        if ($NonInteractive) {
            if (-not $AllowOldVersion) { throw "MySQL $label is $($sel.Tag). Pass -AllowOldVersion to proceed." }
        } elseif ((Read-Choice "Continue anyway? (Y/N)" @("Y","N","y","n")) -notin @("Y","y")) { Fail-Run 'Installation cancelled for an end-of-life MySQL version.' }
    }
    $svcName   = "MySQL" + $label.Replace('.','')
    $serverDir = Join-Path $env:ProgramData "MySQL\MySQL Server $label"
    $cfg       = Join-Path $serverDir "my.ini"
    $dataDir   = Join-Path $serverDir "Data"
    if ($script:AutomationConfig -and $script:AutomationConfig.mysql.data_directory) {
        $dataDir = [string]$script:AutomationConfig.mysql.data_directory
    }
    if ($script:AutomationConfig -and [int64]$script:AutomationConfig.mysql.data_storage_required_bytes -gt 0) {
        $dataDrive = [IO.Path]::GetPathRoot($dataDir)
        $dataDisk = Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DeviceID -eq $dataDrive.TrimEnd('\') }
        $dataNeeded = [int64][math]::Ceiling([int64]$script:AutomationConfig.mysql.data_storage_required_bytes * 1.2)
        if (-not $dataDisk -or [int64]$dataDisk.FreeSpace -lt $dataNeeded) { throw "Insufficient free storage for MySQL data directory on $dataDrive. Required estimate plus 20% headroom: $dataNeeded bytes." }
    }

    # STEP 1: binaries present?
    $found = Find-MysqldBySeries $label
    if ($found) {
        Write-Skip "MySQL $($found.Version) binaries already installed: $($found.Path)"
    } else {
        if ($MsiPath) { $MsiPath = $MsiPath.Trim('"') }
        elseif ($NonInteractive) { throw "MySQL $label is not installed; supply -MsiPath." }
        else {
            Write-Info "Opening download page for MySQL $label. Choose Windows x64 MSI."
            Start-Process $sel.Url
            $MsiPath = (Read-Host "Enter full path to the downloaded MySQL Windows x64 MSI").Trim('"')
        }
        if (-not (Test-Path -LiteralPath $MsiPath -PathType Leaf)) { throw "MSI not found: $MsiPath" }
        $fileName = [IO.Path]::GetFileName($MsiPath)
        if ($fileName -notmatch '(?i)^mysql-.*winx64.*\.msi$') { throw "Expected a MySQL Windows x64 MSI; got '$fileName'." }
        if ($fileName -notmatch ("(?i)^mysql-" + [regex]::Escape($label) + "\.\d+")) {
            if ($NonInteractive) { throw "MSI '$fileName' does not match series $label." }
            Write-Warn "Filename does not clearly match series $label."
            if ((Read-Choice "Is this the correct MSI for MySQL $label? (Y/N)" @("Y","N","y","n")) -notin @("Y","y")) { Fail-Run 'Installation cancelled: MSI did not match the selected MySQL version.' }
        }
        $installLog = Join-Path $env:TEMP ("mysql-msi-install-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".log")
        Write-Info "Installing MSI silently. Log: $installLog"
        $p = Start-Process msiexec.exe -ArgumentList @("/i","`"$MsiPath`"","/qn","/norestart","/lv","`"$installLog`"") -Wait -PassThru
        if ($p.ExitCode -notin @(0,3010,1641)) { Fail-Run "MSI failed, exit $($p.ExitCode). Log: $installLog" }
        if ($p.ExitCode -ne 0) { Write-Warn "A Windows restart may be required." }
        $found = Find-MysqldBySeries $label
        if (-not $found) { Fail-Run "mysqld.exe for $label not found after install. Log: $installLog" }
        Write-Ok "Installed MySQL $($found.Version)."
    }
    $mysqldPath = $found.Path
    $script:MysqlExe = Join-Path (Split-Path $mysqldPath -Parent) "mysql.exe"
    if (-not (Test-Path -LiteralPath $script:MysqlExe)) { throw "mysql.exe not found beside mysqld.exe" }

    # STEP 2: service already registered for this binary?
    $services = Get-MySQLServices
    $targetService = $services | Where-Object { $_.Name -eq $svcName } | Select-Object -First 1
    if (-not $targetService) {
        $targetService = $services | Where-Object {
            (Get-ServiceExecutablePath $_.PathName) -ieq $mysqldPath } | Select-Object -First 1
    }

    if ($targetService) {
        Write-Skip "Service $($targetService.Name) already exists (config/init/service steps skipped)."
        $script:Port = Get-ConfiguredPort (Get-ServiceConfigPath $targetService.PathName)
    } else {
        $initialized = Test-Path -LiteralPath (Join-Path $dataDir "mysql.ibd")

        # config file
        if (Test-Path -LiteralPath $cfg) {
            Write-Skip "Config exists: $cfg"
            $script:Port = Get-ConfiguredPort $cfg
        } else {
            $default = 3306
            while (-not (Test-PortFree $default)) { $default++ }
            if ($RequestedPort) {
                if ($RequestedPort -lt 1024 -or $RequestedPort -gt 65535 -or -not (Test-PortFree $RequestedPort)) {
                    throw "Port $RequestedPort is invalid or already in use."
                }
                $script:Port = $RequestedPort
            } elseif ($NonInteractive) {
                $script:Port = $default
            } else {
                while ($true) {
                    $in = (Read-Host "Port for new instance [$default]").Trim()
                    if (-not $in) { $in = "$default" }
                    if ($in -match '^\d+$' -and [int]$in -ge 1024 -and [int]$in -le 65535 -and (Test-PortFree ([int]$in))) { $script:Port = [int]$in; break }
                    Write-Warn "Port invalid or already in use."
                }
            }
            New-Item -ItemType Directory -Path $serverDir -Force | Out-Null
            $base = (Split-Path (Split-Path $mysqldPath -Parent) -Parent) -replace '\\','/'
            $ini = "[mysqld]`r`nport=$($script:Port)`r`nbind-address=127.0.0.1`r`nmysqlx=OFF`r`nbasedir=$base`r`ndatadir=$($dataDir -replace '\\','/')`r`n"
            Set-Content -LiteralPath $cfg -Value $ini -Encoding ASCII
            Write-Ok "Wrote $cfg (port $($script:Port), localhost only, X Protocol off)."
        }

        # data directory (root is created with an empty password; it is secured right after the server starts)
        if ($initialized) {
            Write-Skip "Data directory already initialized: $dataDir"
        } else {
            if ((Test-Path -LiteralPath $dataDir) -and (Get-ChildItem -LiteralPath $dataDir -Force | Measure-Object).Count -gt 0) {
                throw "Data dir '$dataDir' is not empty but not a valid MySQL datadir. Refusing to touch it."
            }
            Write-Info "Initializing data directory (this can take a minute)."
            $ErrorActionPreference = "Continue"
            $o = & $mysqldPath "--defaults-file=$cfg" --initialize-insecure --console 2>&1
            $code = $LASTEXITCODE
            $ErrorActionPreference = "Stop"
            if ($code -ne 0) { $o | ForEach-Object { Write-Host "$_" }; Fail-Run "Initialization failed (exit $code)." }
            Write-Ok "Data directory initialized."
        }

        # Windows service (binPath rewritten so a config path with spaces is always quoted)
        $ErrorActionPreference = "Continue"
        $o = & $mysqldPath --install $svcName "--defaults-file=$cfg" 2>&1
        $code = $LASTEXITCODE
        if ($code -eq 0) {
            $bin = "`"$mysqldPath`" --defaults-file=`"$cfg`" $svcName"
            $o = & sc.exe config $svcName binPath= $bin 2>&1
            $code = $LASTEXITCODE
        }
        $ErrorActionPreference = "Stop"
        if ($code -ne 0) { $o | ForEach-Object { Write-Host "$_" }; Fail-Run "Service install failed (exit $code)." }
        Write-Ok "Service $svcName installed."
        $targetService = Get-CimInstance Win32_Service -Filter "Name='$svcName'"
        if (-not $targetService) { Fail-Run "Service $svcName not found after install." }
    }
}

# STEP: service running?
if ($targetService.State -eq "Running") {
    Write-Skip "Service $($targetService.Name) already running."
} else {
    Write-Info "Starting service $($targetService.Name)."
    Start-Service -Name $targetService.Name
}
if (-not (Wait-ForPort $script:Port)) { Fail-Run "Nothing is listening on port $($script:Port)." }
Write-Ok "Service $($targetService.Name) is up on port $($script:Port)."

$rootPassword = $null; $appPassword = $null
try {
    # STEP: root password (blank root => secure it now; otherwise use the existing password)
    $blank = Invoke-MySQL -Sql "SELECT 1;" -Password ""
    if ($blank.ExitCode -eq 0) {
        Write-Warn "Root currently has an EMPTY password. Setting one now."
        $rootPassword = Get-Secret $RootPassword "Set the MySQL root password" -Strong
        Invoke-Step "ALTER USER 'root'@'localhost' IDENTIFIED BY '$rootPassword';" "" "Root password set"
    } else {
        $rootPassword = Get-Secret $RootPassword "Enter existing MySQL root password"
    }

    $v = Invoke-MySQL -Sql "SELECT VERSION();" -Password $rootPassword -Scalar
    if ($v.ExitCode -ne 0) {
        ($v.Error + $v.Output) | ForEach-Object { Write-Host $_ }; Fail-Run "Root login failed on 127.0.0.1:$($script:Port)."
    }
    $serverVersion = @($v.Output | Where-Object { $_.Trim() })[-1].Trim()
    Write-Ok "Root login OK. Server version: $serverVersion"

    # STEP: database
    if ((Get-Scalar "SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='$Database';" $rootPassword) -eq "1") {
        Write-Skip "Database $Database exists."
    } else { Invoke-Step "CREATE DATABASE ``$Database``;" $rootPassword "Database $Database created" }

    # STEP: app user
    $userExists = (Get-Scalar "SELECT COUNT(*) FROM mysql.user WHERE User='$AppUser' AND Host='localhost';" $rootPassword) -eq "1"
    if ($userExists) {
        Write-Skip "User $AppUser@localhost exists."
        $reset = $false
        if ($AppPassword) { $reset = $true }
        elseif (-not $NonInteractive) { $reset = ((Read-Choice "Reset its password? (Y/N)" @("Y","N","y","n")) -in @("Y","y")) }
        if ($reset) {
            $appPassword = Get-Secret $AppPassword "New password for $AppUser" -Strong
            Invoke-Step "ALTER USER '$AppUser'@'localhost' IDENTIFIED BY '$appPassword';" $rootPassword "Password set"
        } else { Write-Warn "Password unchanged; app-user login will not be verified." }
    } else {
        $appPassword = Get-Secret $AppPassword "Set password for application user $AppUser" -Strong
        Invoke-Step "CREATE USER '$AppUser'@'localhost' IDENTIFIED BY '$appPassword';" $rootPassword "User $AppUser created"
    }

    # STEP: grants
    $g = Get-Scalar ("SELECT COUNT(*) FROM mysql.db WHERE User='$AppUser' AND Host='localhost' AND Db='$Database' " +
                     "AND Select_priv='Y' AND Insert_priv='Y' AND Update_priv='Y' AND Delete_priv='Y';") $rootPassword
    if ($g -eq "1") { Write-Skip "Grants already present." }
    else { Invoke-Step "GRANT SELECT, INSERT, UPDATE, DELETE ON ``$Database``.* TO '$AppUser'@'localhost';" $rootPassword "Privileges granted" }

    # STEP: table
    if ((Get-Scalar "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='$Database' AND TABLE_NAME='employee';" $rootPassword) -eq "1") {
        Write-Skip "Table $Database.employee exists."
    } else {
        Invoke-Step "CREATE TABLE ``$Database``.employee (id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(100) NOT NULL, department VARCHAR(100));" $rootPassword "Table employee created"
    }

    # STEP: sample row
    if ([int](Get-Scalar "SELECT COUNT(*) FROM ``$Database``.employee WHERE name='Setup Test' AND department='IT';" $rootPassword) -ge 1) {
        Write-Skip "Sample row exists."
    } else { Invoke-Step "INSERT INTO ``$Database``.employee (name, department) VALUES ('Setup Test','IT');" $rootPassword "Sample row inserted" }

    # STEP: verify app user (only if password known this run)
    if ($appPassword) {
        $a = Invoke-MySQL -Sql "SELECT COUNT(*) AS employee_rows FROM ``$Database``.employee;" -User $AppUser -Password $appPassword
        if ($a.ExitCode -ne 0) { ($a.Error + $a.Output) | ForEach-Object { Write-Host $_ }; Fail-Run "$AppUser login/query failed." }
        $a.Output | ForEach-Object { Write-Host $_ }
        Write-Ok "Application user verified."
    }
} finally {
    $rootPassword = $null; $appPassword = $null
}

Write-Host "`n====================================================" -ForegroundColor Green
Write-Host " SETUP COMPLETE - YOU CAN USE MYSQL NOW " -ForegroundColor Green
Write-Host "====================================================" -ForegroundColor Green
Write-Host "Service         : $($targetService.Name)"
Write-Host "Server version  : $serverVersion"
Write-Host "Port            : $($script:Port)"
Write-Host "Database / user : $Database / $AppUser@localhost"
if ($installLog) { Write-Host "MSI log         : $installLog" }
Write-Host "Connect as root : `"$($script:MysqlExe)`" -u root -p --port=$($script:Port)"
Write-Host "Connect as app  : `"$($script:MysqlExe)`" -u $AppUser -p --port=$($script:Port) $Database"
Write-Warn "Remote access is not enabled (bind-address=127.0.0.1 for new instances)."
if ($script:AutomationConfig -and $script:AutomationConfig.mysql.symlink) {
    $src = [string]$script:AutomationConfig.mysql.symlink.source_path
    $dst = [string]$script:AutomationConfig.mysql.symlink.link_path
    if ($src -and $dst) {
        if (-not (Test-Path -LiteralPath $src)) { throw "Symlink source does not exist: $src" }
        if (Test-Path -LiteralPath $dst) {
            $item = Get-Item -LiteralPath $dst -Force
            if ($item.LinkType -eq 'SymbolicLink' -and $item.Target -contains $src) { Write-Skip "Symlink already exists: $dst" }
            else { throw "Symlink destination already exists and is not the requested link: $dst" }
        } else {
            New-Item -ItemType SymbolicLink -Path $dst -Target $src | Out-Null
            Write-Ok "Created symlink $dst -> $src"
        }
    }
}
Save-RunAudit 'success' 'MySQL setup completed successfully.'
exit 0
