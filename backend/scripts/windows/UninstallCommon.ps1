#requires -Version 5.1
# Shared helpers for KubeForge software uninstallers on Windows.
# Dot-source this from a <Software>Uninstall.ps1 wrapper.
$ErrorActionPreference = 'Stop'

$script:KfSoftware = ''
$script:KfConfigPath = ''
$script:KfLog = $null
$script:KfPurgeData = $false
$script:KfRemoveSymlinks = $true
$script:KfRemoveLogs = $true

function Write-KfLog([string]$Message) {
  $line = '[{0}] {1}' -f (Get-Date -Format o), $Message
  Write-Host $line
  if ($script:KfLog) { Add-Content -LiteralPath $script:KfLog -Value $line }
}

function Initialize-KfUninstall {
  param(
    [Parameter(Mandatory=$true)][string]$Software,
    [Parameter(Mandatory=$true)][string]$DefaultConfig,
    [switch]$PurgeData,
    [switch]$KeepSymlinks,
    [switch]$KeepLogs,
    [switch]$Yes
  )
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run PowerShell as Administrator.'
  }
  $script:KfSoftware = $Software
  $script:KfConfigPath = $DefaultConfig
  $script:KfPurgeData = [bool]$PurgeData
  $script:KfRemoveSymlinks = -not [bool]$KeepSymlinks
  $script:KfRemoveLogs = -not [bool]$KeepLogs

  $logDir = Join-Path $env:ProgramData 'KubeForge\UninstallLogs'
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  $script:KfLog = Join-Path $logDir ("{0}-uninstall-{1}.log" -f $Software, (Get-Date -Format 'yyyyMMdd-HHmmss'))
  New-Item -ItemType File -Force -Path $script:KfLog | Out-Null
  Write-KfLog "Starting $Software uninstall. Config: $script:KfConfigPath"

  if (-not (Test-Path -LiteralPath $script:KfConfigPath)) {
    Write-KfLog "Config file not found; using standard paths only."
    $script:KfConfigPath = ''
  }
  Write-Host "About to uninstall: $Software"
  Write-Host ("  data:      {0}" -f $(if ($script:KfPurgeData) { 'WILL BE DELETED' } else { 'preserved (use -PurgeData)' }))
  Write-Host ("  symlinks:  {0}" -f $(if ($script:KfRemoveSymlinks) { 'matching links removed' } else { 'preserved' }))
  Write-Host ("  logs:      {0}" -f $(if ($script:KfRemoveLogs) { 'removed' } else { 'preserved' }))
  if (-not $Yes) {
    $answer = Read-Host 'Continue? [y/N]'
    if ($answer -notmatch '^[Yy]$') { Write-KfLog 'Cancelled by user.'; return $false }
  }
  return $true
}

function Get-KfConfig {
  if (-not $script:KfConfigPath) { return $null }
  try { return (Get-Content -LiteralPath $script:KfConfigPath -Raw | ConvertFrom-Json) }
  catch { Write-KfLog "Could not read config JSON: $($_.Exception.Message)"; return $null }
}

function Get-KfValue($Object, [string]$Path, $Default = '') {
  if ($null -eq $Object) { return $Default }
  $current = $Object
  foreach ($part in ($Path -split '\.')) {
    if ($null -eq $current) { return $Default }
    $current = $current.$part
  }
  if ($null -eq $current -or $current -eq '') { return $Default }
  return $current
}

function Remove-KfServicesByPrefix([string]$Prefix) {
  $services = @(Get-Service | Where-Object { $_.Name -like "$Prefix*" -or $_.DisplayName -like "$Prefix*" })
  foreach ($service in $services) {
    try { Stop-Service -Name $service.Name -Force -ErrorAction SilentlyContinue } catch { }
    & sc.exe delete $service.Name | Out-Null
    Write-KfLog ("Removed service {0}" -f $service.Name)
  }
}

function Remove-KfService([string]$Name) {
  if (-not $Name) { return }
  Stop-Service -Name $Name -Force -ErrorAction SilentlyContinue
  $existing = Get-Service -Name $Name -ErrorAction SilentlyContinue
  if ($existing) { & sc.exe delete $Name | Out-Null; Write-KfLog "Removed service $Name" }
}

function Remove-KfPaths([string[]]$Paths) {
  $protected = @(
    'C:\', 'C:\Windows', 'C:\Program Files', 'C:\Program Files (x86)',
    (Join-Path $env:SystemDrive '\'), $env:SystemDrive, $env:ProgramData
  )
  foreach ($item in $Paths) {
    if (-not $item) { continue }
    $resolved = [Environment]::ExpandEnvironmentVariables($item).TrimEnd('\')
    if ($protected -contains $resolved -or $resolved -eq $env:SystemDrive) {
      throw "Refusing to delete protected path: $item"
    }
    if (Test-Path -LiteralPath $resolved) {
      Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction SilentlyContinue
      if (Test-Path -LiteralPath $resolved) { Write-KfLog "Could not remove $resolved (still present)" }
      else { Write-KfLog "Removed $resolved" }
    }
  }
}

function Remove-KfSymlinks($Objects) {
  if (-not $script:KfRemoveSymlinks -or $null -eq $Objects) { return }
  foreach ($obj in @($Objects)) {
    $source = [string](Get-KfValue $obj 'source_path')
    $link = [string](Get-KfValue $obj 'link_path')
    if (-not $source -or -not $link -or -not (Test-Path -LiteralPath $link)) { continue }
    $entry = Get-Item -LiteralPath $link -Force
    if ($entry.LinkType -eq 'SymbolicLink' -and @($entry.Target) -contains $source) {
      Remove-Item -LiteralPath $link -Force
      Write-KfLog "Removed symlink $link -> $source"
    } else {
      Write-KfLog "Preserved ${link}: it is not the configured symlink."
    }
  }
}

function Remove-KfFirewallRules([string]$DisplayNamePrefix) {
  $rules = @(Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like "$DisplayNamePrefix*" })
  foreach ($rule in $rules) {
    Remove-NetFirewallRule -DisplayName $rule.DisplayName -ErrorAction SilentlyContinue
    Write-KfLog ("Removed firewall rule {0}" -f $rule.DisplayName)
  }
}

function Complete-KfUninstall() {
  Write-KfLog "$($script:KfSoftware) uninstallation completed."
  Write-Host "Uninstalled $($script:KfSoftware). Log: $script:KfLog"
}
