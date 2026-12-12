[CmdletBinding()]
param(
    [string]$ConfigPath = "C:\ProgramData\KubeForge\postgresql\config\worker-config.json",
    [string]$BackendStatusEndpoint = "",
    [string]$ApiToken = ""
)
$ErrorActionPreference = "Stop"
$Root = "C:\ProgramData\KubeForge\postgresql"
$StatusDir = Join-Path $Root "status"; $LogDir = Join-Path $Root "logs"; $AuditDir = Join-Path $Root "audit"
$StatusFile = Join-Path $StatusDir "status.json"; $LogFile = Join-Path $LogDir "installation.log"; $AuditFile = Join-Path $AuditDir "audit.json"
$script:Audit = New-Object System.Collections.ArrayList
$script:Completed = New-Object System.Collections.ArrayList
$script:Skipped = New-Object System.Collections.ArrayList
$script:Failed = New-Object System.Collections.ArrayList
$script:ErrorMessage = $null
$script:StartedAt = (Get-Date).ToUniversalTime().ToString("o")
function Log([string]$m,[string]$level="INFO") {
    $line="{0} [{1}] {2}" -f (Get-Date).ToUniversalTime().ToString("o"),$level,$m
    Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8; Write-Host $line
}
function Audit([string]$step,[string]$command,[string]$status,[string]$details="",[string]$errorText="") {
    $null=$script:Audit.Add([pscustomobject]@{timestamp_utc=(Get-Date).ToUniversalTime().ToString("o");step=$step;command=$command;status=$status;details=$details;error=$errorText})
    $script:Audit | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $AuditFile -Encoding UTF8
}
function Result([string]$step,[string]$state,[string]$reason="") {
    if($state -eq "COMPLETED"){$null=$script:Completed.Add($step)}
    elseif($state -eq "SKIPPED"){$null=$script:Skipped.Add($step)}
    else{$null=$script:Failed.Add($step)}
    Audit $step $step $state $reason ""
    Log "$step : $state $reason"
}
function RunStep([string]$step,[string]$command,[scriptblock]$action) {
    try { $r=& $action; Audit $step $command "COMPLETED" (($r|Out-String).Trim()) ""; $null=$script:Completed.Add($step); Log "$step completed."; return $r }
    catch { Audit $step $command "FAILED" "" $_.Exception.Message; $null=$script:Failed.Add($step); throw }
}
function Cfg($o,[string]$path,$default=$null) {
    $v=$o
    foreach($part in $path.Split(".")){ if($null -eq $v){return $default}; $p=$v.PSObject.Properties[$part]; if($null -eq $p){return $default}; $v=$p.Value }
    if($null -eq $v){return $default}; return $v
}
function IsAdmin {
    $id=[Security.Principal.WindowsIdentity]::GetCurrent()
    $p=New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
function FindPsql([int]$major=0) {
    $patterns=@()
    if($major -gt 0){$patterns+= "C:\Program Files\PostgreSQL\$major\bin\psql.exe";$patterns+="C:\Program Files (x86)\PostgreSQL\$major\bin\psql.exe"}
    $patterns+="C:\Program Files\PostgreSQL\*\bin\psql.exe";$patterns+="C:\Program Files (x86)\PostgreSQL\*\bin\psql.exe"
    foreach($pat in $patterns){$x=Get-ChildItem $pat -File -ErrorAction SilentlyContinue|Select-Object -First 1;if($x){return $x.FullName}}
    $c=Get-Command psql.exe -ErrorAction SilentlyContinue;if($c){return $c.Source};return $null
}
function GetServices {
    @(Get-Service -ErrorAction SilentlyContinue | Where-Object {$_.Name -match '^postgresql' -or $_.DisplayName -match 'PostgreSQL'})
}
function GetIPv4 {
    @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue|Where-Object {$_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*"}|Select-Object -ExpandProperty IPAddress -Unique)
}
function SaveStatus([string]$state) {
    [ordered]@{software="PostgreSQL";status=$state;host_name=$env:COMPUTERNAME;host_ip=@(GetIPv4);started_at_utc=$script:StartedAt;finished_at_utc=(Get-Date).ToUniversalTime().ToString("o");completed_steps=@($script:Completed);skipped_steps=@($script:Skipped);failed_steps=@($script:Failed);error=$script:ErrorMessage} |
        ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $StatusFile -Encoding UTF8
}
function Callback([string]$state) {
    if([string]::IsNullOrWhiteSpace($BackendStatusEndpoint)){Log "No backend endpoint given; result kept on this VM only." "INFO";return}
    try {
        $body=@{software="PostgreSQL";status=$state;host_name=$env:COMPUTERNAME;host_ip=@(GetIPv4);completed_steps=@($script:Completed);skipped_steps=@($script:Skipped);failed_steps=@($script:Failed);error=$script:ErrorMessage;started_at_utc=$script:StartedAt;completed_at_utc=(Get-Date).ToUniversalTime().ToString("o")}|ConvertTo-Json -Depth 10
        $h=@{};if($ApiToken){$h.Authorization="Bearer $ApiToken"}
        Invoke-RestMethod -Uri $BackendStatusEndpoint -Method Post -Headers $h -ContentType "application/json" -Body $body -TimeoutSec 20|Out-Null
        Audit "backend_callback" "POST completion summary" "COMPLETED"
    } catch {Audit "backend_callback" "POST completion summary" "FAILED" "" $_.Exception.Message;Log "Backend callback failed: $($_.Exception.Message)" "WARN"}
}
function EnsureLink([bool]$enabled,[string]$source,[string]$link) {
    if(-not $enabled){Result "symlink" "SKIPPED" "Disabled in JSON.";return}
    if(-not $source -or -not $link){throw "symlink.source_path and symlink.link_path are required when enabled."}
    if(-not(Test-Path -LiteralPath $source)){throw "Symlink source does not exist: $source"}
    if(Test-Path -LiteralPath $link){$i=Get-Item -LiteralPath $link -Force;if(($i.Attributes -band [IO.FileAttributes]::ReparsePoint)-ne 0 -and ($i.Target -contains $source)){Result "symlink" "SKIPPED" "Correct symlink already exists.";return};throw "Symlink destination exists and is not the requested link: $link"}
    RunStep "symlink" "Create symbolic link from JSON source_path to link_path" {New-Item -ItemType SymbolicLink -Path $link -Target $source -ErrorAction Stop|Out-Null}
}
function Psql([string]$exe,[int]$port,[string]$db,[string]$sql,[string]$password,[string]$user="postgres") {
    $env:PGPASSWORD=$password
    # psql writes notices/errors to stderr; under $ErrorActionPreference=Stop
    # Windows PowerShell 5.1 turns those into terminating errors before the
    # exit code can be inspected.
    $previousPreference=$ErrorActionPreference
    $ErrorActionPreference="Continue"
    try {
        $out=@(& $exe -h localhost -p $port -U $user -d $db -tAc $sql 2>&1)
        if($LASTEXITCODE -ne 0){throw (($out|Out-String).Trim())}
        return @($out|ForEach-Object{([string]$_).Trim()}|Where-Object{$_})
    }
    finally {$ErrorActionPreference=$previousPreference;Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue}
}
function GetEnvSecret([string]$envName,[string]$field) {
    if($envName){$v=[Environment]::GetEnvironmentVariable($envName);if($v){return $v}}
    throw "Secret is missing. Set environment variable '$envName' for config field $field."
}

New-Item -ItemType Directory -Path $StatusDir,$LogDir,$AuditDir,(Split-Path -Parent $ConfigPath) -Force|Out-Null
$state="FAILED"
try {
    if($env:OS -ne "Windows_NT"){throw "This script is Windows-only."}
    if(-not(IsAdmin)){throw "Run PowerShell as Administrator."}
    if(-not(Test-Path -LiteralPath $ConfigPath -PathType Leaf)){throw "Config file not found: $ConfigPath"}
    $cfg=Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8|ConvertFrom-Json
    $pg=Cfg $cfg "postgresql" $null;if($null -eq $pg){throw "Missing postgresql object in JSON."}
    $major=[int](Cfg $pg "version" 0);$supported=@(14,15,16,17,18)
    if($major -notin $supported){throw "postgresql.version must be one of 14,15,16,17,18."}
    $dbName=[string](Cfg $pg "database.name" "cloudhedge");$dbUser=[string](Cfg $pg "database.user" "cloudhedge")
    if($dbName -notmatch '^[A-Za-z_][A-Za-z0-9_]*$' -or $dbUser -notmatch '^[A-Za-z_][A-Za-z0-9_]*$'){throw "database.name and database.user must be simple PostgreSQL identifiers."}
    $dbPassEnv=[string](Cfg $pg "database.password_env" "PG_APP_PASSWORD");$adminPassEnv=[string](Cfg $pg "admin_password_env" "PG_ADMIN_PASSWORD")
    $dbPassword=GetEnvSecret $dbPassEnv "database.password_env";$adminPassword=GetEnvSecret $adminPassEnv "admin_password_env"
    $defaultPort=[int](Cfg $pg "default_port" 5432)
    $multi=[bool](Cfg $pg "multiple_instances.enabled" $false);$count=[int](Cfg $pg "multiple_instances.count" 1)
    if(-not $multi){$count=1};if($count -lt 1){throw "multiple_instances.count must be >= 1."}
    $instances=@(Cfg $pg "instances" @())
    if($instances.Count -lt $count){if($count -eq 1 -and $instances.Count -eq 0){$instances=@([pscustomobject]@{name="main";port=$defaultPort;data_directory="C:\Program Files\PostgreSQL\$major\data"})}else{throw "instances array must contain $count entries."}}
    $instances=@($instances|Select-Object -First $count)
    $ports=@();foreach($i in $instances){$p=Cfg $i "port" $defaultPort;$ports+= [int]$p};if(($ports|Select-Object -Unique).Count -ne $ports.Count){throw "Multiple PostgreSQL instances cannot listen on the same port. Supply unique ports; omitted ports use default $defaultPort."}
    $storage=[long](Cfg $pg "storage_required_bytes" 0)
    $services=GetServices
    $psql=FindPsql $major
    $installed=($null -ne $psql -or $services.Count -gt 0)
    if(-not $installed){
        if($storage -le 0){throw "postgresql.storage_required_bytes must be supplied by Backend planning before installation."}
        $drive=$env:SystemDrive;$disk=Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$drive'" -ErrorAction Stop
        $need=[long][math]::Ceiling($storage*1.2);if([long]$disk.FreeSpace -lt $need){throw "Insufficient free space on $drive. Required incl. 20% headroom: $need; available: $($disk.FreeSpace)."}
        Result "storage_precheck" "COMPLETED" "drive=$drive; estimate=$storage; with_headroom=$need; free=$($disk.FreeSpace)"
        $map=@{14="14.24-1";15="15.19-1";16="16.15-1";17="17.11-1";18="18.6-1"}
        $pkg=$map[$major];$installer=Join-Path $env:TEMP "postgresql-$pkg-windows-x64.exe"
        RunStep "postgresql_installation" "Download and run PostgreSQL $major EDB installer" {
            Invoke-WebRequest "https://get.enterprisedb.com/postgresql/postgresql-$pkg-windows-x64.exe" -OutFile $installer -UseBasicParsing
            $first=$instances[0];$svcName=[string](Cfg $first "service_name" "postgresql-x64-$major")
            $data=[string](Cfg $first "data_directory" "C:\Program Files\PostgreSQL\$major\data")
            # Quote password values: Start-Process joins arguments with spaces, so
            # an unquoted password containing spaces would be split into extra args.
            $args=@("--mode","unattended","--superpassword=`"$adminPassword`"","--servicepassword=`"$adminPassword`"","--serverport",[string]$ports[0],"--servicename",$svcName,"--datadir",$data,"--disable-components","stackbuilder")
            $proc=Start-Process -FilePath $installer -ArgumentList $args -Wait -PassThru
            if($proc.ExitCode -ne 0){throw "EDB installer exit code: $($proc.ExitCode)"}
            Remove-Item $installer -Force -ErrorAction SilentlyContinue
        }|Out-Null
        $psql=FindPsql $major;if(-not $psql){throw "PostgreSQL installed but psql.exe not found."}
    } else {Result "postgresql_installation" "SKIPPED" "PostgreSQL binaries/service already detected; no reinstall."}
    if(-not $psql){throw "PostgreSQL service was detected, but psql.exe could not be located. Repair PATH/binary discovery before continuing."}
    $bin=Split-Path -Parent $psql;$initdb=Join-Path $bin "initdb.exe";$pgctl=Join-Path $bin "pg_ctl.exe"
    if(-not(Test-Path $initdb) -or -not(Test-Path $pgctl)){throw "initdb.exe or pg_ctl.exe missing beside psql.exe."}
    EnsureLink ([bool](Cfg $pg "symlink.enabled" $false)) ([string](Cfg $pg "symlink.source_path" "")) ([string](Cfg $pg "symlink.link_path" ""))
    foreach($i in $instances){
        $name=[string](Cfg $i "name" "");if(-not $name){throw "Each PostgreSQL instance requires name."}
        $port=[int](Cfg $i "port" $defaultPort);$data=[string](Cfg $i "data_directory" "")
        if(-not $data){throw "Instance '$name' requires data_directory in JSON."}
        $svcName=[string](Cfg $i "service_name" "postgresql-$major-$name")
        if($svcName -notmatch '^[A-Za-z0-9_.-]+$'){throw "Invalid Windows service_name '$svcName'."}
        $dataStorage=[long](Cfg $pg "data_storage_required_bytes" 0)
        if($dataStorage -gt 0 -and -not(Test-Path (Join-Path $data "PG_VERSION"))){
            $dataRoot=[IO.Path]::GetPathRoot($data)
            $dataDrive=$dataRoot.TrimEnd("\").TrimEnd(":")
            $dataDisk=Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$($dataDrive):'" -ErrorAction Stop
            $dataNeed=[long][math]::Ceiling($dataStorage*1.2)
            if([long]$dataDisk.FreeSpace -lt $dataNeed){throw "Insufficient free space for PostgreSQL data directory $data. Required with 20% headroom: $dataNeed bytes; available: $($dataDisk.FreeSpace) bytes."}
            Result "data_storage_precheck_$name" "COMPLETED" "drive=$dataRoot; estimate=$dataStorage; with_headroom=$dataNeed; free=$($dataDisk.FreeSpace)"
        }
        if(-not(Test-Path -LiteralPath $data)){
            RunStep "initdb_$name" "Initialize PostgreSQL data directory $data" {
                New-Item -ItemType Directory -Path $data -Force|Out-Null
                $pwfile=Join-Path $env:TEMP ("pg-initdb-" + [guid]::NewGuid().ToString("N") + ".txt")
                try {
                    Set-Content -LiteralPath $pwfile -Value $adminPassword -Encoding ASCII
                    $previousPreference=$ErrorActionPreference; $ErrorActionPreference="Continue"
                    try { & $initdb -D $data -U postgres "--pwfile=$pwfile" --encoding=UTF8 --auth-host=scram-sha-256 }
                    finally { $ErrorActionPreference=$previousPreference }
                    if($LASTEXITCODE -ne 0){throw "initdb failed with exit code $LASTEXITCODE."}
                } finally {
                    if(Test-Path $pwfile){Remove-Item $pwfile -Force -ErrorAction SilentlyContinue}
                }
            }|Out-Null
        } elseif(Test-Path (Join-Path $data "PG_VERSION")) {Result "initdb_$name" "SKIPPED" "Existing initialized data directory preserved."}
        else {throw "Data directory exists but is not an initialized PostgreSQL cluster: $data"}
        $conf=Join-Path $data "postgresql.conf"
        $cfgText=Get-Content -LiteralPath $conf -Raw
        if($cfgText -match '(?m)^\s*port\s*='){
            $cfgText=[regex]::Replace($cfgText,'(?m)^\s*port\s*=.*$',"port = $port")
        } else {$cfgText += "`r`nport = $port`r`n"}
        Set-Content -LiteralPath $conf -Value $cfgText -Encoding ASCII
        $existing=Get-Service -Name $svcName -ErrorAction SilentlyContinue
        if(-not $existing){
            RunStep "register_service_$name" "Register PostgreSQL service $svcName using pg_ctl" {
                $previousPreference=$ErrorActionPreference; $ErrorActionPreference="Continue"
                try { $r=& $pgctl register -N $svcName -D $data -o "-p $port" 2>&1 }
                finally { $ErrorActionPreference=$previousPreference }
                if($LASTEXITCODE -ne 0){throw (($r|Out-String).Trim())}
            }|Out-Null
        } else {Result "register_service_$name" "SKIPPED" "Service already registered."}
        $svc=Get-Service -Name $svcName -ErrorAction SilentlyContinue
        if($svc.Status -ne "Running"){RunStep "start_service_$name" "Start PostgreSQL service $svcName" {Start-Service -Name $svcName; (Get-Service $svcName).WaitForStatus("Running",[TimeSpan]::FromSeconds(45))}|Out-Null}
        else {Result "start_service_$name" "SKIPPED" "Service already running."}
        $check=Psql $psql $port "postgres" "SELECT 1;" $adminPassword
        if($check -notcontains "1"){throw "PostgreSQL admin connection failed for instance '$name'."}
        $userExists=Psql $psql $port "postgres" "SELECT 1 FROM pg_roles WHERE rolname='$dbUser';" $adminPassword
        $roleAlreadyExists=($userExists -contains "1")
        if($roleAlreadyExists){Result "db_user_$name" "SKIPPED" "User exists; password preserved."}
        else {
            $escaped=$dbPassword.Replace("'","''")
            RunStep "db_user_$name" "Create database role $dbUser" {Psql $psql $port "postgres" "CREATE ROLE `"$dbUser`" LOGIN PASSWORD '$escaped';" $adminPassword|Out-Null}|Out-Null
        }
        $dbExists=Psql $psql $port "postgres" "SELECT 1 FROM pg_database WHERE datname='$dbName';" $adminPassword
        if($dbExists -contains "1"){Result "database_$name" "SKIPPED" "Database exists; preserving it."}
        else {RunStep "database_$name" "Create database $dbName owned by $dbUser" {Psql $psql $port "postgres" "CREATE DATABASE `"$dbName`" OWNER `"$dbUser`";" $adminPassword|Out-Null}|Out-Null}
        if(-not $roleAlreadyExists){
            $final=Psql $psql $port $dbName "SELECT current_database();" $dbPassword $dbUser
            if($final -notcontains $dbName){throw "Final application-user test failed for newly-created role on instance '$name'."}
        } else {
            $final=Psql $psql $port "postgres" "SELECT 1;" $adminPassword
            if($final -notcontains "1"){throw "Final admin connection test failed for instance '$name'."}
        }
        Result "verify_$name" "COMPLETED" "service=$svcName; port=$port; database=$dbName"
        if([bool](Cfg $pg "firewall.allow_remote" $false)){
            $active=@(Get-NetFirewallProfile -ErrorAction Stop|Where-Object{$_.Enabled})
            if($active.Count -eq 0){Result "firewall_$name" "SKIPPED" "Windows Firewall inactive; no rule added."}
            else {
                $ruleName="PostgreSQL $name TCP $port"
                $found=Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue|Where-Object{$_.Enabled -eq "True" -and $_.Direction -eq "Inbound" -and $_.Action -eq "Allow"}
                $ok=$false;foreach($r in @($found)){$pf=$r|Get-NetFirewallPortFilter;if($pf -and $pf.Protocol -eq "TCP" -and [string]$pf.LocalPort -eq [string]$port){$ok=$true}}
                if($ok){Result "firewall_$name" "SKIPPED" "Matching rule already exists."}
                else {
                    $activeNames=@($active|ForEach-Object{$_.Name})
                    RunStep "firewall_$name" "Create inbound PostgreSQL TCP $port rule for active profiles" {New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile $activeNames -ErrorAction Stop|Out-Null}|Out-Null
                }
            }
        } else {Result "firewall_$name" "SKIPPED" "Remote access not requested; no inbound rule needed."}
    }
    $state="COMPLETED";Log "PostgreSQL setup completed for $count instance(s)."
} catch {$script:ErrorMessage=$_.Exception.Message;$state="FAILED";Log $script:ErrorMessage "ERROR";Audit "workflow" "PostgreSQL installation workflow" "FAILED" "" $script:ErrorMessage}
finally {SaveStatus $state;Callback $state}
Write-Host "`nPostgreSQL workflow: $state";Write-Host "Status: $StatusFile";Write-Host "Log: $LogFile";Write-Host "Audit: $AuditFile"
if($state -ne "COMPLETED"){exit 1}
