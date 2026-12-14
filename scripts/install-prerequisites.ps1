<#
.SYNOPSIS
  Checks, and optionally installs, the Windows prerequisites for Local Container Management (LCM).

.DESCRIPTION
  Default mode only reports status and exits non-zero when a required prerequisite is missing.
  -Install performs the idempotent steps that need no version decisions: it installs or updates
  WSL (which ships wslc.exe) and enables the Containers and Hyper-V optional features.
  Windows management uses an existing Windows Docker Engine context selected with -WindowsDockerContext.
  Docker Engine installation, endpoint permissions and builders are operator decisions and are never
  configured here. Optional legacy containers-toolkit installation parameters remain available.
  Run -Install from an elevated PowerShell. Restart Windows if the script reports a reboot is needed.

.EXAMPLE
  .\scripts\install-prerequisites.ps1
.EXAMPLE
  .\scripts\install-prerequisites.ps1 -Install -ContainersToolkitPath 'C:\src\containers-toolkit\containers-toolkit.psd1' -ContainerdVersion '2.4.2'
#>
[CmdletBinding()]
param(
  [switch]$Install,
  [string]$ContainersToolkitPath,
  [string]$ContainerdVersion,
  [string]$ContainerdInstallPath = 'C:\Program Files\containerd',
  [string]$BuildkitVersion,
  [string]$BuildkitInstallPath = 'C:\Program Files\buildkit',
  [string]$WindowsDockerContext = 'default'
)

$ErrorActionPreference = 'Stop'
$script:Missing = 0
$script:RebootNeeded = $false
$minimumWslVersion = [version]'2.9.3'

if ($env:OS -ne 'Windows_NT') { throw 'This script runs on Windows only.' }

function Test-Administrator {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  return ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Write-Check([string]$Name, [bool]$Ok, [string]$Detail) {
  $tag = if ($Ok) { '[OK]     ' } else { '[MISSING]' }
  Write-Host "$tag $Name - $Detail"
  if (-not $Ok) { $script:Missing++ }
}

function Get-WslVersion {
  try {
    $line = wsl.exe --version 2>$null | Where-Object { $_ -match 'WSL version' } | Select-Object -First 1
    if ($line -match '(\d+\.\d+\.\d+)') { return [version]$Matches[1] }
  } catch { }
  return $null
}

if ($Install -and -not (Test-Administrator)) {
  throw 'Run -Install from an elevated (Administrator) PowerShell.'
}

Write-Host 'LCM prerequisites'
Write-Host '-----------------'

# Optional features required for Windows containers and Hyper-V isolation.
foreach ($feature in @('Containers', 'Microsoft-Hyper-V-All')) {
  try {
    $state = (Get-WindowsOptionalFeature -Online -FeatureName $feature).State
    if ($Install -and $state -ne 'Enabled') {
      $result = Enable-WindowsOptionalFeature -Online -FeatureName $feature -All -NoRestart
      if ($result.RestartNeeded) { $script:RebootNeeded = $true }
      $state = (Get-WindowsOptionalFeature -Online -FeatureName $feature).State
    }
    Write-Check "Windows feature $feature" ($state -eq 'Enabled') "State: $state"
  } catch {
    Write-Check "Windows feature $feature" $false 'Cannot query. Run elevated, or enable it in Windows Features.'
  }
}

# WSL provides wslc.exe for Linux containers; WSLc requires WSL 2.9.3 or later.
$wslVersion = Get-WslVersion
if ($Install -and ($null -eq $wslVersion -or $wslVersion -lt $minimumWslVersion)) {
  if ($null -eq $wslVersion) { wsl.exe --install --no-distribution | Out-Host; $script:RebootNeeded = $true }
  wsl.exe --update | Out-Host
  $wslVersion = Get-WslVersion
}
Write-Check "WSL $minimumWslVersion or later" ($null -ne $wslVersion -and $wslVersion -ge $minimumWslVersion) `
  "Detected: $wslVersion. Run 'wsl --update' if older."

$wslc = Get-Command wslc.exe -ErrorAction SilentlyContinue
Write-Check 'wslc.exe (Linux containers)' ($null -ne $wslc) 'Included with WSL 2.9.3 or later.'

# Optional legacy/standalone tooling, not the Windows management runtime.
if ($Install -and $ContainersToolkitPath) {
  if (-not (Test-Path -LiteralPath $ContainersToolkitPath -PathType Leaf)) {
    throw "containers-toolkit module not found: $ContainersToolkitPath"
  }
  Import-Module -Name $ContainersToolkitPath -Force
  if ($ContainerdVersion) {
    Install-Containerd -Version $ContainerdVersion -InstallPath $ContainerdInstallPath | Out-Host
  } else {
    Write-Host '[SKIP]    containerd/nerdctl - pass -ContainerdVersion to install them.'
  }
  if ($BuildkitVersion) {
    # -RegisterService registers and starts the buildkitd service.
    Install-Buildkit -Version $BuildkitVersion -InstallPath $BuildkitInstallPath -RegisterService | Out-Host
  } else {
    Write-Host '[SKIP]    BuildKit - pass -BuildkitVersion to install it.'
  }
}
elseif ($Install) {
  Write-Host '[INFO]    Docker Engine and builders must already be configured by the operator.'
}

if (Get-Command Get-HnsNetwork -ErrorAction SilentlyContinue) {
  $nat = Get-HnsNetwork | Where-Object { $_.Name -eq 'nat' }
  Write-Check 'HNS nat network (Windows containers)' ($null -ne $nat) 'Windows containers need the nat network.'
} else {
  Write-Host '[INFO]    HNS module not available; verify the nat network manually.'
}

$docker = Get-Command docker.exe -ErrorAction SilentlyContinue
Write-Check 'Docker CLI (Windows containers)' ($null -ne $docker) 'Install Docker CLI and configure a Windows Docker Engine context.'
if ($docker) {
  $engine = docker.exe --context $WindowsDockerContext info --format '{{.OSType}}/{{.Architecture}}' 2>$null
  Write-Check "Windows Docker Engine (context $WindowsDockerContext)" `
    ($LASTEXITCODE -eq 0 -and $engine -match '^windows/(amd64|x86_64)$') `
    'Requires Windows-container mode and endpoint access for the account running LCM; VS Code need not be elevated.'
  docker.exe buildx version *> $null
  $buildx = $LASTEXITCODE -eq 0
  Write-Check 'Docker Buildx (build_project)' $buildx 'Install Docker CLI with the buildx plugin.'
  if ($buildx) { Write-Host '[INFO]    Builders:'; docker.exe buildx ls | Out-Host }
}

Write-Host ''
if ($script:RebootNeeded) { Write-Host 'A Windows restart is required. Restart, then run this script again.' }
if ($script:Missing -gt 0) {
  Write-Host "$($script:Missing) required prerequisite(s) missing."
  exit 1
}
Write-Host 'All required prerequisites are present.'
