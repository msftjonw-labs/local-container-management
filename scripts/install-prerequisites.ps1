<#
.SYNOPSIS
  Checks, and optionally installs, the Windows prerequisites for Local Container Management (LCM).

.DESCRIPTION
  Default mode only reports status and exits non-zero when a required prerequisite is missing.
  -Install performs the idempotent steps that need no version decisions: it installs or updates
  WSL (which ships wslc.exe) and enables the Containers and Hyper-V optional features.
  Containerd, nerdctl and the Windows CNI plugins are installed only through a containers-toolkit
  module you point to with -ContainersToolkitPath and -ContainerdVersion, because those versions are
  an operator decision. BuildKit builders are operator-specific and are never created here.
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
  [string]$Namespace = 'cross-platform-api'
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

# Windows containers: containerd, nerdctl and the nat network.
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
  Write-Host '[SKIP]    containerd, nerdctl and BuildKit - pass -ContainersToolkitPath to install them.'
}

$containerd = Get-Service -Name containerd -ErrorAction SilentlyContinue
Write-Check 'containerd service (Windows containers)' ($null -ne $containerd -and $containerd.Status -eq 'Running') `
  'Install with containers-toolkit, register with containerd --register-service, then Start-Service containerd.'

$nerdctl = Get-Command nerdctl.exe -ErrorAction SilentlyContinue
Write-Check 'nerdctl.exe (Windows containers)' ($null -ne $nerdctl) 'Install with containers-toolkit and add it to PATH.'
if ($nerdctl) {
  nerdctl.exe --namespace $Namespace version *> $null
  Write-Check "nerdctl can reach containerd (namespace $Namespace)" ($LASTEXITCODE -eq 0) `
    'Check the containerd service and its named pipe.'
}

$buildkitd = Get-Service -Name buildkitd -ErrorAction SilentlyContinue
Write-Check 'buildkitd service (build_project, Windows images)' ($null -ne $buildkitd -and $buildkitd.Status -eq 'Running') `
  'Install with -BuildkitVersion, which registers and starts buildkitd. Then wire it to a buildx builder.'

if (Get-Command Get-HnsNetwork -ErrorAction SilentlyContinue) {
  $nat = Get-HnsNetwork | Where-Object { $_.Name -eq 'nat' }
  Write-Check 'HNS nat network (Windows containers)' ($null -ne $nat) 'Windows containers need the nat network.'
} else {
  Write-Host '[INFO]    HNS module not available; verify the nat network manually.'
}

# Docker CLI with Buildx is needed only for build_project; builders are configured by the operator.
$docker = Get-Command docker.exe -ErrorAction SilentlyContinue
if ($docker) {
  docker.exe buildx version *> $null
  $buildx = $LASTEXITCODE -eq 0
  Write-Check 'Docker Buildx (build_project)' $buildx 'Install Docker CLI with the buildx plugin.'
  if ($buildx) { Write-Host '[INFO]    Builders:'; docker.exe buildx ls | Out-Host }
} else {
  Write-Host '[INFO]    docker.exe not found; needed only for build_project (Docker Buildx builders).'
}

Write-Host ''
if ($script:RebootNeeded) { Write-Host 'A Windows restart is required. Restart, then run this script again.' }
if ($script:Missing -gt 0) {
  Write-Host "$($script:Missing) required prerequisite(s) missing."
  exit 1
}
Write-Host 'All required prerequisites are present.'
