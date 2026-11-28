#requires -Version 5.1
# Removes Tomcat instances, services and symlinks created by TomcatInstallation.ps1.
[CmdletBinding()]
param(
  [string]$ConfigPath = 'C:\ProgramData\KubeForge\tomcat\config\worker-config.json',
  [switch]$PurgeData, [switch]$KeepSymlinks, [switch]$KeepLogs, [switch]$Yes
)
. (Join-Path $PSScriptRoot 'UninstallCommon.ps1')
if (-not (Initialize-KfUninstall -Software tomcat -DefaultConfig $ConfigPath -PurgeData:$PurgeData -KeepSymlinks:$KeepSymlinks -KeepLogs:$KeepLogs -Yes:$Yes)) { exit 0 }
$cfg = Get-KfConfig

Remove-KfServicesByPrefix 'tomcat-'
Remove-KfFirewallRules 'Tomcat-'
Remove-KfSymlinks (Get-KfValue $cfg 'tomcat.symlink' $null)
$installRoot = [string](Get-KfValue $cfg 'tomcat.install_root' 'C:\Apache')
if ($PurgeData) {
  foreach ($instance in @(Get-KfValue $cfg 'tomcat.instances' @())) {
    $base = [string](Get-KfValue $instance 'base_dir' '')
    if ($base) { Remove-KfPaths @($base) }
  }
  Remove-KfPaths @("$installRoot\tomcat-instances")
}
Remove-KfPaths @('C:\ProgramData\KubeForge\tomcat')
Complete-KfUninstall
