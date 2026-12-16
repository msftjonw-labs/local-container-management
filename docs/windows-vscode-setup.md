# Install LCM on Windows with VS Code

This guide installs the LCM backend, browser dashboard, CLI, and MCP server for your
current Windows account. You can ask VS Code Chat to perform the local setup, but
you must approve system changes, authenticate your AI client, and trust the MCP
server yourself.

The current installer explicitly supports VS Code Stable and GitHub Copilot CLI
registration. This guide uses VS Code Stable. It is an installation procedure,
not a claim that every Windows configuration has passed clean-machine testing.

## What you are installing

| Component | Purpose | Where it runs |
| --- | --- | --- |
| Backend | Authenticated API, jobs, runtime management, dashboard hosting | Windows, as your account |
| Frontend | Browser dashboard served by the backend | Default browser; no separate frontend service |
| CLI | Commands such as `lcm backend start` and `lcm image list` | Windows terminal |
| MCP server | Standard stdio tools for an AI client to call the backend | Launched by VS Code |

LCM installs a pinned Node runtime with the application. Node.js 24 and npm are
needed initially to build/package from the cloned repository. LCM is a per-user
background application, not an automatically registered Windows Service or
boot-time service.

None of these LCM components calls an AI model. Using VS Code Chat for setup or
management uses your AI client's allowance/billing. LCM's local management key is
not an AI provider API key.

## 1. Prepare the Windows device

Use a Windows x64 device whose edition/build supports your intended container
workloads. For both Linux and Windows containers, plan for:

- Git and VS Code Stable.
- Node.js 24.x with npm. Other Node major versions are outside this repository's
  supported development range.
- Hardware virtualization enabled and sufficient memory/disk for both runtimes,
  Windows base images, SDK downloads, and build caches.
- WSL 2.9.3 or later with `wslc.exe` for Linux container execution.
- A WSL2 distribution, normally Ubuntu, with Docker Engine, Docker CLI, and Buildx
  for the default Linux build path. Its default user must have engine access.
- Windows Docker CLI with Buildx and a running Windows-mode Docker Engine/context
  accessible to the account running LCM. LCM uses Hyper-V isolation and NAT.
- Network access to npm, GitHub dependency-license downloads during packaging,
  and the registries/package sources required by your projects.
- The Windows .NET Framework C# compiler used to package the native credential
  helper. Packaging reports an error if that tool is unavailable.

Install Git, Node.js 24, VS Code, and your AI chat integration through sources
approved by your organization. Docker installation/licensing, engine selection,
proxy configuration, and endpoint permissions are operator decisions; LCM does
not provision all of them automatically.

Configure VS Code Chat before requesting installation. With a supported
tool-capable model, use the agent mode/session that can inspect files and run
terminal commands. Sign in through your chosen integration. If using a provider
API key, configure it through **Chat: Manage Language Models** or that
integration's own setup, not an LCM configuration file.

Some system prerequisites require administrator approval or a Windows restart.
Run VS Code and ordinary LCM operations as your normal account; do not make an
elevated VS Code session the default installation method.

## 2. Clone and open the repository locally

In PowerShell, in a parent folder of your choice:

```powershell
git clone https://github.com/msftjonw-labs/local-container-management.git
Set-Location .\local-container-management
code .
```

Alternatively, open VS Code and use **File > Open Folder** on the cloned folder.
Review the repository before granting Workspace Trust. Use a local Windows VS
Code window, not a Codespace, Dev Container, Remote SSH window, or WSL remote
window for this procedure. Those environments have different processes,
filesystems, and loopback addresses.

You do not need LCM MCP working to bootstrap it: the VS Code agent can use its
normal file/terminal tools to install and register the server.

## 3. Ask VS Code Chat to install LCM

Paste this into an agent-enabled VS Code Chat session:

```text
Install this checked-out LCM repository for my current Windows account.
Read docs/windows-vscode-setup.md, README.md, and the installation scripts first.
Use your normal file and terminal tools; LCM MCP is not installed yet.

1. Inspect prerequisites without changing system settings. Check Windows/x64,
   Node 24/npm, WSL/WSLc, the WSL2 Linux build distribution, and existing Windows
   Docker contexts. Ask which context/distribution to use if ambiguous.
2. Explain missing prerequisites. Ask before installing software, enabling
   Windows features, changing Docker configuration/permissions, or requesting
   a reboot. Do not silently switch Docker Desktop mode or global context.
3. Configure the selected existing Windows Docker context and Linux build
   distribution in the local LCM configuration. Leave wslcSession unset unless
   I explicitly request an existing custom session.
4. Run npm.cmd ci, npm.cmd run check, npm.cmd run build, and
   npm.cmd run management:package, stopping on each failed command.
5. On a fresh install, initialize the configured state directory and generate
   a random DPAPI-protected management credential using this guide. Never print
   the key or overwrite existing credentials, configuration, or deployment state.
   Read the release settings rather than guessing paths.
6. If an LCM installation/backend already exists, preserve it and ask before
   stopping it, migrating state, or replacing binaries. Stop existing MCP
   connections before upgrade. Leave running containers alone.
7. Run the per-user installer with --register vscode. Explain any same-name
   workspace MCP override and ask before changing it. Preserve unrelated MCP
   configuration. Do not start a development backend alongside the installed one.
8. Use the installed absolute lcm.cmd path to verify version, backend startup,
   backend status, per-platform doctor results, and image/container inventory.
   Ask before opening the browser. Do not create/delete images or containers.
9. Guide me through MCP: List Servers so I can trust/start the installed server.
   Verify a read-only LCM MCP call after it is available.
10. Offer to add the installed directory to my user PATH, but change PATH only
    with my approval. Tell me which checks passed, failed, or were not run.

Respect host sandbox/organization policies. If access is blocked, report the
specific resource and required permission; do not bypass restrictions or disable
security controls. Do not claim completion until the installed backend, browser
UI, CLI, and MCP connection have been verified or explicitly reported blocked.
```

Expect the agent to stop for decisions and approvals. A natural-language request
is orchestration, not authorization to change every part of your machine. It
cannot complete interactive sign-in, MCP trust, a required reboot, or a denied
organization-policy action on your behalf.

## 4. Prerequisite and runtime checks

The agent should run the equivalent of:

```powershell
node --version
npm.cmd --version
wsl --version
wsl --list --verbose
wslc --help
docker context ls
docker buildx version
```

For example, if you deliberately select an existing context named `lcm-windows`
and an existing WSL2 distribution named `Ubuntu`:

```powershell
docker --context lcm-windows info --format '{{.OSType}}/{{.Architecture}}'
wsl --distribution Ubuntu --exec docker --context default info
wsl --distribution Ubuntu --exec docker --context default buildx version
.\scripts\install-prerequisites.ps1 -WindowsDockerContext lcm-windows
```

The Windows engine must report `windows/amd64` or `windows/x86_64`. Verify the
Linux build engine is Linux amd64. Replace example names with your actual
choices; cloning does not create a context named `lcm-windows`.

The prerequisite script's default mode checks; `-Install` enables supported
Windows features and installs/updates WSL with appropriate administrator
approval. It does **not** fully install/configure the Windows Docker Engine,
Ubuntu's Docker Engine, distribution user access, or all builders. Feature
queries themselves can report missing/unknown when run without sufficient rights.
If a reboot is required, complete it before retrying verification.

Update the selected values in [management.config.json](../management.config.json):

```json
{
  "namespace": "cross-platform-api",
  "windowsDockerContext": "lcm-windows",
  "linuxDockerDistribution": "Ubuntu",
  "builders": {},
  "commandTimeoutMs": 120000,
  "healthTimeoutMs": 30000,
  "profiles": {}
}
```

Preserve any existing settings rather than replacing an established configuration
with this example. An empty `profiles` catalog is valid. Omit `wslcSession` for
WSLc's persistent default session; an explicit session must already exist and
must belong to the intended account.

Linux builds use Docker/Buildx inside the selected WSL2 distribution, export the
image, and import into WSLc. Windows builds use a compatible Windows builder;
the Docker-driver path currently uses legacy Docker build with Hyper-V isolation.
Build tooling and container execution are separate prerequisites.

## 5. Build and initialize a fresh installation

Run these commands individually from the repository root, and stop if any fails:

```powershell
npm.cmd ci
npm.cmd run check
npm.cmd run build
npm.cmd run management:package
```

Packaging creates the executable, embedded dashboard, pinned Node runtime,
credential helper, bundled MCP/CLI, and command launcher under `release`.
Existing release settings are preserved: inspect their paths before continuing.
The executable is unsigned; do not disable Windows/organization protection if it
is blocked. Follow your organization's software approval process.

For a **fresh install only**, run this PowerShell block as the Windows account
that will run LCM. It uses the actual paths in the release settings, never prints
the key, and refuses to replace an existing credential file:

```powershell
$releaseDirectory = Join-Path (Get-Location) 'release'
$settingsPath = Join-Path $releaseDirectory 'LocalContainerManagement.settings.json'
$settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json

function Resolve-LcmSetupPath([string]$Path) {
  if ([System.IO.Path]::IsPathRooted($Path)) { return $Path }
  return [System.IO.Path]::GetFullPath((Join-Path $releaseDirectory $Path))
}

$credentialPath = Resolve-LcmSetupPath $settings.credentialsFile
$stateDirectory = Resolve-LcmSetupPath $settings.dataDirectory
if (Test-Path -LiteralPath $credentialPath) {
  throw 'Credentials already exist. Preserve them; do not generate a replacement.'
}
New-Item -ItemType Directory -Force -Path $stateDirectory | Out-Null
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $credentialPath) | Out-Null
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try {
  $rng.GetBytes($bytes)
  $key = [Convert]::ToBase64String($bytes)
  $credential = [System.Management.Automation.PSCredential]::new(
    'Management__ApiKey', (ConvertTo-SecureString $key -AsPlainText -Force))
  @($credential) | Export-Clixml -LiteralPath $credentialPath -NoClobber
} finally {
  $rng.Dispose()
  Remove-Variable key, bytes, credential, rng -ErrorAction SilentlyContinue
}
```

The state directory must exist before installation because the installer locks
and copies it. No initial deployments are required. DPAPI credentials are tied to
the creating Windows account; do not copy another user's credentials or put keys
in chat, source control, MCP registration, screenshots, or command-line arguments.

## 6. Install and register for VS Code

Keep the backend stopped and stop existing LCM MCP connections before installing:

```powershell
npm.cmd run management:install -- --register vscode
```

Use `--register both` instead if you also want Copilot CLI registration.

The default per-user destination is:

```text
%LOCALAPPDATA%\LocalContainerManagement
```

On first installation, the installer copies the release payload and the
configuration, credential file, and state referenced by release settings.
Installed settings point to the installed copies, not the repository. Upgrades
preserve installed configuration, credentials, and state.

VS Code registration is merged into your Stable user MCP configuration:

```text
%APPDATA%\Code\User\mcp.json
```

The entry launches installed `node.exe` with `mcp.cjs` and an explicit
`LCM__Settings` path. No AI API key belongs in this entry. Existing JSONC comments
and unrelated servers are preserved, with a backup when an existing file changes.
An error during registration may happen after binaries have been installed;
resolve that error and retry rather than deleting the installation.

### Avoid the repository's development MCP override

The clone includes [.vscode/mcp.json](../.vscode/mcp.json), with a workspace server
also named `lcm` that runs development output through `node`.

For installed usage, disable/remove that workspace entry locally with your
approval, or verify from a different local folder without that override. Do not
delete unrelated servers. Do not commit machine-specific MCP configuration.
Confirm the selected server uses the absolute installed runtime and bundle,
not the workspace's development entry.

VS Code Insiders, portable editions, custom user-data locations, and other MCP
clients need registration in their own configuration locations; the Stable
installer target does not cover them automatically.

## 7. Verify CLI, backend, and frontend

Use the installed launcher explicitly first:

```powershell
$lcmDirectory = Join-Path $env:LOCALAPPDATA 'LocalContainerManagement'
$lcm = Join-Path $lcmDirectory 'lcm.cmd'
& $lcm --version --json
& $lcm backend start --json
& $lcm backend status --json
& $lcm doctor --target linux --json
& $lcm doctor --target windows --json
& $lcm image list
& $lcm container list --target both
```

Check each exit code and result separately. `backend status` must show
`available: true`; successful backend startup does not mean either runtime or
builder is ready. `doctor` checks builders/import readiness. Inventory may be
empty on a clean machine; empty is not a failure, but an unavailable runtime is.

After approving a browser launch:

```powershell
& $lcm frontend launch
```

The default browser should open an authenticated dashboard showing the same
runtime availability/inventory. A manually typed localhost URL alone is not a
substitute for the authenticated launch flow. There is no separate frontend
installation, build process, or frontend service to start.

`frontend launch` requires an already-running backend. Backend idle shutdown
defaults to 15 minutes and leaves containers running; a later MCP operation can
start the backend headlessly again. Stopping LCM is not deleting containers.

### Optional: make `lcm` available by its short name

The installer does **not** add itself to PATH. For only the current terminal:

```powershell
$env:Path += ";$lcmDirectory"
lcm --version
```

For a persistent change, with your approval, add
`%LOCALAPPDATA%\LocalContainerManagement` as a new entry in your **user** Path
through Windows Environment Variables. Preserve existing entries. Restart VS
Code/new terminals so they inherit the updated environment.

Verify with `Get-Command lcm -All` that you are not invoking an older launcher.
You can always use the absolute installed launcher instead of changing PATH.

## 8. Trust and verify MCP in VS Code

1. Run **MCP: List Servers** from the Command Palette.
2. Select the installed user-level `lcm` entry; review its launch command.
3. Start it and accept trust/permission prompts only after reviewing them.
4. Confirm LCM tools are available to the chat agent. Reload/restart the server
   if registration was added while VS Code was already open.
5. Ask:

   ```text
   Use the LCM MCP tools to list my Linux and Windows containers.
   Report runtime errors explicitly. Do not create, adopt, restart, stop,
   or delete any containers or images.
   ```

Verify the agent actually invokes an LCM MCP tool rather than just answering
from memory or substituting a terminal command. Compare its results with the
installed CLI/dashboard. An empty inventory is acceptable on a fresh machine.
Starting the MCP process alone is not a complete connectivity test.

## 9. Installation acceptance checklist

- [ ] Installed launcher reports its version from outside the repository.
- [ ] Backend starts headlessly and remains reachable.
- [ ] Each required runtime and builder passes its own checks.
- [ ] Dashboard opens through `frontend launch` and shows runtime status.
- [ ] CLI image/container inventory agrees with the dashboard.
- [ ] VS Code trusts/starts the installed MCP server, not a workspace override.
- [ ] A real read-only MCP call succeeds.
- [ ] Credentials are protected and no keys appeared in output or committed files.
- [ ] Short `lcm` resolves correctly if you opted into PATH setup.
- [ ] Failed/blocked/skipped checks are recorded, not represented as passing.

These checks do not prove an application can build/run on either OS. With your
explicit approval, follow up with a small disposable project build/launch test
on each intended platform and verify actual application behavior.

## 10. Troubleshooting and upgrades

| Symptom | Action |
| --- | --- |
| `lcm` is unrecognized | Use the absolute installed launcher; optionally configure user PATH and restart the terminal |
| Backend starts but no containers appear | Check per-OS runtime errors, Windows context, WSLc account/session, and compare CLI/dashboard inventory |
| Linux builds fail but WSLc works | Check Docker/Buildx inside the selected WSL2 distribution; WSLc execution is separate from compilation |
| Windows engine is incompatible | Select an existing Windows amd64 context; do not silently change the global context or Desktop mode |
| Credential decryption fails | Confirm the creating account, settings path, and helper access; do not print or regenerate the key automatically |
| Installer says the port is occupied | Stop the intended backend gracefully; do not terminate an unrelated port owner |
| Packaging cannot replace an executable | Check for a running release backend or credential helper; stop only approved LCM processes/connections, then retry |
| Agent reports a sandbox denial | Have the user/administrator allow the specific resource; trust and installation do not override sandbox policy |
| MCP entry works only in the clone | Check whether the development workspace override is selected instead of the absolute installed entry |
| Registration fails after files install | Preserve installed state; fix the specific configuration access/validation problem and retry |

Host permissions may need to allow reading installed settings/DPAPI credentials,
executing the credential helper/backend, loopback access, runtime tools/endpoints,
and approved project directories. Never broadly disable security controls to
make onboarding succeed.

For upgrades, stop existing LCM MCP connections and gracefully stop the backend
using the installed launcher. Preserve application state and credentials. Pull
the intended source update, run the checks/build/package steps, and rerun the
installer. If the release executable is also running, stop that copy before
packaging. Do not run installed and development backends against separate copies
of migrated state unintentionally.

An in-process `backend restart` does not load a newly replaced executable: use
backend stop/start for an upgrade, restart the MCP connection, and reopen old
dashboard tabs to load updated browser assets. The installer does not overwrite
existing installed configuration with later repository edits; review intentional
configuration changes in the installed copy separately.
