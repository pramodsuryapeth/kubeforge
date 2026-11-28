#requires -Version 5.1
# Removes KubeForge Docker state. The Docker Engine package and its data are
# left alone; remove them with the OS installer deliberately if needed.
[CmdletBinding()]
param(
  [string]$ConfigPath = 'C:\ProgramData\KubeForge\docker\config\worker-config.json',
  [switch]$PurgeData, [switch]$KeepSymlinks, [switch]$KeepLogs, [switch]$Yes
)
. (Join-Path $PSScriptRoot 'UninstallCommon.ps1')
if ($PurgeData) { throw '-PurgeData is not supported for Docker; remove Docker Engine with its own uninstaller.' }
if (-not (Initialize-KfUninstall -Software docker -DefaultConfig $ConfigPath -KeepSymlinks:$KeepSymlinks -KeepLogs:$KeepLogs -Yes:$Yes)) { exit 0 }
$cfg = Get-KfConfig
Remove-KfSymlinks (Get-KfValue $cfg 'docker.symlink' $null)
Remove-KfPaths @('C:\ProgramData\KubeForge\docker')
Complete-KfUninstall
