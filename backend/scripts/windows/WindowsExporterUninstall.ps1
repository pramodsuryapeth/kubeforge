#requires -Version 5.1
# Removes windows_exporter installed by WindowsExporterInstallation.ps1: the MSI
# product (service + firewall exception), the KubeForge firewall rule and state.
[CmdletBinding()]
param(
  [string]$ConfigPath = 'C:\ProgramData\KubeForge\windows-exporter\config\worker-config.json',
  [switch]$PurgeData, [switch]$KeepSymlinks, [switch]$KeepLogs, [switch]$Yes
)
. (Join-Path $PSScriptRoot 'UninstallCommon.ps1')
if (-not (Initialize-KfUninstall -Software windows-exporter -DefaultConfig $ConfigPath -PurgeData:$PurgeData -KeepSymlinks:$KeepSymlinks -KeepLogs:$KeepLogs -Yes:$Yes)) { exit 0 }

# The MSI registers itself under the uninstall keys; removing the product removes its service.
$keys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
$products = @(Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'windows_exporter*' })
foreach ($product in $products) {
  $code = [string]$product.PSChildName
  if ($code -match '^\{[0-9A-Fa-f-]+\}$') {
    Write-KfLog "Removing MSI product $($product.DisplayName) $code"
    $p = Start-Process -FilePath msiexec.exe -ArgumentList @('/x', $code, '/qn', '/norestart') -Wait -PassThru
    if ($p.ExitCode -notin 0,1605,3010) { Write-KfLog "WARN: msiexec /x returned $($p.ExitCode)" }
  }
}
# A service left behind by a failed MSI removal.
Remove-KfService 'windows_exporter'
Remove-KfFirewallRules 'WindowsExporter-'
Remove-KfPaths @('C:\ProgramData\KubeForge\windows-exporter')
if (Get-Service -Name 'windows_exporter' -ErrorAction SilentlyContinue) { throw 'windows_exporter service is still present after uninstall.' }
Complete-KfUninstall
