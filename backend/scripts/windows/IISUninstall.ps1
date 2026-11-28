#requires -Version 5.1
# Removes IIS sites, symlinks and firewall rules created by IISInstallation.ps1.
# The IIS Windows feature itself is left installed.
[CmdletBinding()]
param(
  [string]$ConfigPath = 'C:\ProgramData\KubeForge\iis\config\worker-config.json',
  [switch]$PurgeData, [switch]$KeepSymlinks, [switch]$KeepLogs, [switch]$Yes
)
. (Join-Path $PSScriptRoot 'UninstallCommon.ps1')
if (-not (Initialize-KfUninstall -Software iis -DefaultConfig $ConfigPath -PurgeData:$PurgeData -KeepSymlinks:$KeepSymlinks -KeepLogs:$KeepLogs -Yes:$Yes)) { exit 0 }
$cfg = Get-KfConfig
Import-Module WebAdministration -ErrorAction SilentlyContinue

Remove-KfFirewallRules 'IIS'
Remove-KfSymlinks (Get-KfValue $cfg 'iis.symlink' $null)
foreach ($instance in @(Get-KfValue $cfg 'iis.instances' @())) {
  $name = [string](Get-KfValue $instance 'name' '')
  if ($name) {
    Remove-Website -Name $name -ErrorAction SilentlyContinue
    Write-KfLog "Removed IIS site $name"
  }
  if ($PurgeData) {
    $path = [string](Get-KfValue $instance 'site_path' '')
    if ($path) { Remove-KfPaths @($path) }
  }
}
Remove-KfPaths @('C:\ProgramData\KubeForge\iis')
Complete-KfUninstall
