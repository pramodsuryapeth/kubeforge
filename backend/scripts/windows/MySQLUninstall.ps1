#requires -Version 5.1
# Removes KubeForge MySQL state and symlinks. MySQL data is removed only with -PurgeData.
[CmdletBinding()]
param(
  [string]$ConfigPath = 'C:\ProgramData\SoftwareInstallation\MySQL\config\worker-config.json',
  [switch]$PurgeData, [switch]$KeepSymlinks, [switch]$KeepLogs, [switch]$Yes
)
. (Join-Path $PSScriptRoot 'UninstallCommon.ps1')
if (-not (Initialize-KfUninstall -Software mysql -DefaultConfig $ConfigPath -PurgeData:$PurgeData -KeepSymlinks:$KeepSymlinks -KeepLogs:$KeepLogs -Yes:$Yes)) { exit 0 }
$cfg = Get-KfConfig

# MySQLInstallation.ps1 derives the service name from the selected version
# (MySQL80, MySQL84, MySQL97, ...), so discover it instead of guessing two names.
$serviceNames = @('MySQL', 'MySQL80')
$version = [string](Get-KfValue $cfg 'mysql.version' '')
if ($version) { $serviceNames += ('MySQL' + $version.Replace('.', '')) }
$dataDir = [string](Get-KfValue $cfg 'mysql.data_directory' '')
$discovered = @(Get-CimInstance Win32_Service -ErrorAction SilentlyContinue | Where-Object {
    $_.PathName -match 'mysqld\.exe' -and (
      ($dataDir -and $_.PathName -like "*$dataDir*") -or
      $_.PathName -like '*ProgramData\MySQL*'
    )
  } | Select-Object -ExpandProperty Name)
foreach ($name in @($serviceNames + $discovered | Select-Object -Unique)) { Remove-KfService $name }
Remove-KfSymlinks (Get-KfValue $cfg 'mysql.symlink' $null)
if ($PurgeData) {
  $data = [string](Get-KfValue $cfg 'mysql.data_directory' '')
  if ($data) { Remove-KfPaths @($data) }
}
Remove-KfPaths @('C:\ProgramData\SoftwareInstallation\MySQL', 'C:\ProgramData\KubeForge\mysql')
Complete-KfUninstall
