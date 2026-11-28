#requires -Version 5.1
# Removes KubeForge Kerberos worker state. Domain membership is left intact:
# run the domain leave procedure separately if this VM must leave the domain.
[CmdletBinding()]
param(
  [string]$ConfigPath = 'C:\ProgramData\KubeForge\kerberos\config\worker-config.json',
  [switch]$PurgeData, [switch]$KeepSymlinks, [switch]$KeepLogs, [switch]$Yes
)
. (Join-Path $PSScriptRoot 'UninstallCommon.ps1')
if (-not (Initialize-KfUninstall -Software kerberos-worker -DefaultConfig $ConfigPath -PurgeData:$PurgeData -KeepSymlinks:$KeepSymlinks -KeepLogs:$KeepLogs -Yes:$Yes)) { exit 0 }
$cfg = Get-KfConfig
Remove-KfSymlinks (Get-KfValue $cfg 'kerberos.symlink' $null)
if ($PurgeData) {
  Remove-Item -LiteralPath 'C:\Windows\KRB5\krb5.keytab' -Force -ErrorAction SilentlyContinue
  Write-KfLog 'Removed KRB5 keytab if present.'
}
Remove-KfPaths @('C:\ProgramData\KubeForge\kerberos')
Complete-KfUninstall
