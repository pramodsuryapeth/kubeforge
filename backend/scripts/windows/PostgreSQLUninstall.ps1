#requires -Version 5.1
# Removes PostgreSQL instances and symlinks created by PostgreSQLInstallation.ps1.
[CmdletBinding()]
param(
  [string]$ConfigPath = 'C:\ProgramData\KubeForge\postgresql\config\worker-config.json',
  [switch]$PurgeData, [switch]$KeepSymlinks, [switch]$KeepLogs, [switch]$Yes
)
. (Join-Path $PSScriptRoot 'UninstallCommon.ps1')
if (-not (Initialize-KfUninstall -Software postgresql -DefaultConfig $ConfigPath -PurgeData:$PurgeData -KeepSymlinks:$KeepSymlinks -KeepLogs:$KeepLogs -Yes:$Yes)) { exit 0 }
$cfg = Get-KfConfig

Remove-KfServicesByPrefix 'postgresql-'
Remove-KfFirewallRules 'PostgreSQL '
Remove-KfSymlinks (Get-KfValue $cfg 'postgresql.symlink' $null)
if ($PurgeData) {
  foreach ($instance in @(Get-KfValue $cfg 'postgresql.instances' @())) {
    $dir = [string](Get-KfValue $instance 'data_directory' '')
    if ($dir) { Remove-KfPaths @($dir) }
  }
}
Remove-KfPaths @('C:\ProgramData\KubeForge\postgresql')
Complete-KfUninstall
