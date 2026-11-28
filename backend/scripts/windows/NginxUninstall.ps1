#requires -Version 5.1
# Stops NGINX instances, removes their runtime copies, symlinks and firewall
# rules created by NginxInstallation.ps1.
[CmdletBinding()]
param(
  [string]$ConfigPath = 'C:\ProgramData\KubeForge\nginx\config\worker-config.json',
  [switch]$PurgeData, [switch]$KeepSymlinks, [switch]$KeepLogs, [switch]$Yes
)
. (Join-Path $PSScriptRoot 'UninstallCommon.ps1')
if (-not (Initialize-KfUninstall -Software nginx -DefaultConfig $ConfigPath -PurgeData:$PurgeData -KeepSymlinks:$KeepSymlinks -KeepLogs:$KeepLogs -Yes:$Yes)) { exit 0 }
$cfg = Get-KfConfig

Get-Process -Name nginx -ErrorAction SilentlyContinue | Where-Object {
  $_.Path -like '*KubeForge\nginx*'
} | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue; Write-KfLog "Stopped nginx process $($_.Id)" }

Remove-KfFirewallRules 'NGINX-'
foreach ($instance in @(Get-KfValue $cfg 'instances' @())) {
  Remove-KfSymlinks (Get-KfValue $instance 'windows_symlink' (Get-KfValue $instance 'symlink' $null))
  $root = [string](Get-KfValue $instance 'windows_web_root' (Get-KfValue $instance 'web_root' ''))
  if ($PurgeData -and $root) { Remove-KfPaths @($root) }
}
Remove-KfPaths @('C:\ProgramData\KubeForge\nginx')
Complete-KfUninstall
