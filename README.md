# Local Container Management

## 1. What is the project?

Local Container Management (LCM) is a Windows-hosted container management backend, browser
dashboard, and Model Context Protocol (MCP) server. It manages Linux containers through WSLc and
Windows containers through containerd/nerdctl. The MCP server lets VS Code agents use the same
local backend.

## 2. What problem does it solve?

LCM provides one local interface for inspecting images and containers, building/importing projects,
and deploying or managing Linux and Windows containers. Its dashboard and MCP tools share the
same authenticated backend and local runtime configuration; container operations remain on your
Windows machine.

## 3. How to install LCM on your local Windows machine

1. Use a supported Windows machine and install Node.js 24. From the repository folder, install
   dependencies:

   ```powershell
   npm.cmd ci
   ```

2. Check Windows prerequisites:

   ```powershell
   .\scripts\install-prerequisites.ps1
   ```

   To enable the Windows Containers/Hyper-V features and install or update WSL, run the script
   elevated with `-Install`. Windows container support also requires containerd, nerdctl, Windows
   CNI networking, and access to containerd's named pipe. Install those with your approved
   containers toolkit and chosen versions. Building/importing projects additionally requires
   Docker Buildx with configured Linux and/or Windows BuildKit builders.

3. Package the Windows executable:

   ```powershell
   npm.cmd run management:package
   ```

   This creates `release\LocalContainerManagement.exe` and its settings file. From the repository root,
   provision the DPAPI-protected management key if you do not already have a credentials file:

   ```powershell
   $credentialPath = Join-Path (Get-Location) 'data\local-container-management\credentials.clixml'
   if (Test-Path -LiteralPath $credentialPath) {
     throw 'Credentials already exist. Preserve the file and update it deliberately if needed.'
   }
   New-Item -ItemType Directory -Force -Path (Split-Path -Parent $credentialPath) | Out-Null
   $bytes = New-Object byte[] 32
   $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
   $rng.GetBytes($bytes)
   $key = [Convert]::ToBase64String($bytes)
   $credential = [System.Management.Automation.PSCredential]::new(
     'Management__ApiKey', (ConvertTo-SecureString $key -AsPlainText -Force))
   @($credential) | Export-Clixml -LiteralPath $credentialPath
   $rng.Dispose()
   Remove-Variable key, bytes, credential, rng
   ```

   DPAPI credentials can only be decrypted by the same Windows account that created them. Keep
   the repository folder in place unless you update `release\LocalContainerManagement.settings.json`.

4. Launch `release\LocalContainerManagement.exe` and approve its UAC prompt using that same account. The
   dashboard opens at `http://127.0.0.1:9091/`. LCM shuts down its backend after 15 minutes without
   meaningful activity; running containers are not stopped.

## 4. How to set up LCM MCP Server in VS Code

1. Build the MCP server:

   ```powershell
   npm.cmd run build
   ```

2. Open this repository in desktop VS Code on the same Windows machine and account. The checked-in
   `.vscode/mcp.json` launches `dist/mcp/main.js`; ensure Node.js 24 is on VS Code's PATH.
3. In the Command Palette, run **MCP: List Servers**, select `lcm`, and start/trust the server.
   The first tool call starts `LocalContainerManagement.exe` if needed and may show a UAC prompt. MCP reads
   the port and DPAPI credentials from `release\LocalContainerManagement.settings.json`; do not put the
   management key in the MCP configuration.

To use LCM from other workspaces, add an `lcm` stdio server to
`%USERPROFILE%\.copilot\mcp-config.json`, using the absolute paths to `dist\mcp\main.js` and
`release\LocalContainerManagement.settings.json`.

## 5. How to interact with the frontend UI

The browser dashboard shows runtime availability, containers, deployments, operation
history, and logs. Use MCP tools to inspect and build/import a local project, then choose
a configured or imported image in the dashboard to create a Linux, Windows, or combined deployment. Manage deployment lifecycle
and open the application URLs from the dashboard or successful MCP results.

The executable dashboard uses port `9091`; source-mode backend uses `9090` by default. Dashboard
input, authenticated MCP/API requests, and active operations keep the backend available. Passive
dashboard polling does not reset the idle timer. If there is no meaningful activity for 15 minutes,
LCM gracefully closes the backend after accepted work finishes. Open containers continue running;
the next MCP request can start the backend again. Set `Management__IdleTimeoutMs` in the process
environment to override the default (valid range: 1,000-86,400,000 milliseconds).

## 6. End-to-end user experience walkthrough

1. Install the Windows runtime prerequisites, build the executable, and create the DPAPI credentials
   file as described above.
2. Launch `LocalContainerManagement.exe`, approve UAC, and use the automatically opened dashboard to confirm
   that the local runtime is available.
3. In VS Code, start the `lcm` MCP server. Ask the agent to inspect a local project and build/import
   it; ensure the appropriate BuildKit builder is configured for the target OS.
4. Create a deployment from the imported image in the dashboard or with MCP tools. Follow operation
   status, review logs if needed, and open the returned application URL.
5. Continue managing containers through either interface. After 15 minutes without activity, the
   backend exits gracefully while containers keep running; a later MCP request starts it again.
