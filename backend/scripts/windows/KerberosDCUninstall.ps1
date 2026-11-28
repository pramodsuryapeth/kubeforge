#requires -Version 5.1
# Removes KubeForge Kerberos domain-controller state. Active Directory domain
# data and the domain itself are never deleted by this script.
[CmdletBinding()]
param(
  [string]$ConfigPath = 'C:\ProgramData\KubeForge\kerberos\config\worker-config.json',
  [switch]$PurgeData, [switch]$KeepSymlinks, [switch]$KeepLogs, [switch]$Yes
)
. (Join-Path $PSScriptRoot 'UninstallCommon.ps1')
if (-not (Initialize-KfUninstall -Software kerberos-dc -DefaultConfig $ConfigPath -PurgeData:$PurgeData -KeepSymlinks:$KeepSymlinks -KeepLogs:$KeepLogs -Yes:$Yes)) { exit 0 }
$cfg = Get-KfConfig
Remove-KfSymlinks (Get-KfValue $cfg 'kerberos.symlink' $null)
Remove-KfFirewallRules 'Kerberos'
Remove-KfPaths @('C:\ProgramData\KubeForge\kerberos')
Complete-KfUninstall
