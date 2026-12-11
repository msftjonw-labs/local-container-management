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
   Docker Buildx with at least one reachable, running BuildKit builder for each target OS/amd64.
   LCM automatically selects compatible builders; developers do not need to supply builder names.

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
   it. Builder names and Dockerfiles are optional; see the build defaults below.
4. Create a deployment from the imported image in the dashboard or with MCP tools. Follow operation
   status, review logs if needed, and open the returned application URL.
5. Continue managing containers through either interface. After 15 minutes without activity, the
   backend exits gracefully while containers keep running; a later MCP request starts it again.

### Project build defaults

Start with MCP `get_build_environment`, optionally with `"target": "linux"` or `"target": "windows"`.
It reports the backend version/build API capabilities, discovered builder names and advertised
platforms, actual selected builder and selection source, the active configuration path, and
separate build/import readiness for each selected OS. No builder is created or bootstrapped by
inspection. Builder probes and runtime connectivity checks are bounded. Builder endpoint URLs,
credentials, environment values and raw CLI output are not returned.

Next call `inspect_project` with the absolute `projectDirectory` and optional `target`/per-OS
settings. Its `plans` show the existing or generated recipe, confirmed missing inputs, unresolved
checks, selected builder and import readiness. Inspection never executes compilers or SDK
installers. `ready: true` means the checked prerequisites are present, **not** that compilation or
image import succeeded. Missing prerequisites are reported per OS; an unavailable Linux runtime
does not block a Windows-only request. `get_operation` remains the source of terminal build results.

The MCP `build_project` tool accepts just the image name, absolute project folder, and target:

```json
{
  "id": "my-rust-app",
  "projectDirectory": "C:\\Projects\\my-rust-app",
  "target": "both"
}
```

For each selected platform, LCM:

- Uses an explicit `linux.builder` / `windows.builder` override first, then the optional
  `builders.linux` / `builders.windows` defaults in `management.config.json`. Otherwise it discovers
  running builders advertising the requested `linux/amd64` or `windows/amd64` platform, including
  OS-version-qualified Windows platforms such as `windows(10.0.26310)/amd64`. The current
  compatible Buildx builder wins; other compatible builders are chosen in name order. Explicit or
  configured builders are bootstrapped; unavailable overrides fail rather than silently switching.
- In the default `dockerfileMode: "auto"`, uses an explicit `dockerfile` path first, then detects `Dockerfile.linux` / `Dockerfile.windows`,
  the corresponding file under `containers`, or a shared `Dockerfile`. Explicit paths must exist
  inside the project; invalid paths are errors, not a request for generation.
- If no Dockerfile exists, generates a temporary, OS-specific Dockerfile for a conventional Rust,
  JavaScript/TypeScript, Kotlin, Dart, Python, Go, or C# CLI/server application on Linux or Windows.
  The original project is not modified. Generated files and the export archive are removed after
  success or failure. Mobile, desktop GUI, and browser application packaging is not inferred.

Per-OS `dockerfileMode` can also be `"existing"` (require a project Dockerfile, never generate) or
`"generated"` (explicitly use a temporary source-build recipe even when project Dockerfiles exist).
Generated mode cannot also specify a `dockerfile` path and never overwrites the original file.
For example, to bypass a Windows recipe that expects a prebuilt `artifacts/server.exe`:

```json
{
  "id": "my-rust-server",
  "projectDirectory": "C:\\Projects\\my-rust-server",
  "target": "windows",
  "windows": { "dockerfileMode": "generated" }
}
```

Existing recipes receive local `COPY`/`ADD` input checks before any compiler or builder bootstrap
runs. Checks understand JSON paths, wildcards, Dockerfile-specific ignore files and the normal
`.dockerignore`. Copies from build stages/images and inline COPY heredocs are not mistaken for
missing host artifacts. Variables, remote sources and bounded checks that cannot be resolved are
reported as unresolved rather than claimed valid. This is a prerequisite check, not complete
Dockerfile semantic validation or a secret scanner.

If a required local artifact is missing or excluded, LCM reports `missing_build_input` instead of
guessing how to cross-compile it. Supply the artifact, use an explicit self-contained multi-stage
Dockerfile, or request generated mode for a supported source project. Generated Windows Rust
recipes compile natively with MSVC and do not require Linux cross-compilation.

Rust defaults compile with `cargo build --release --bins` and require exactly one binary in the
standard `target/release` folder. Linux uses the official Rust Bookworm image; Windows uses Server
Core LTSC 2022 with Visual Studio C++ Build Tools, the Windows SDK, and stable Rust's MSVC toolchain.
The images retain their build tools. Windows toolchain downloads can make the first build large
and slow. A project's Rust toolchain files still apply.

JavaScript and TypeScript defaults use Node.js 24 (the official Linux Bookworm image or
checksum-verified Windows binaries on Server Core LTSC 2022). Projects with `package.json` use
`npm ci` when a lockfile exists, otherwise `npm install`, and `npm run build --if-present`.
Startup uses the npm `start` script, a JavaScript `main`, or an existing `server.js` / `index.js`
(also `.mjs` / `.cjs`). Standalone scripts with those names need no package manifest or npm install.
TypeScript applications should define their build/start scripts.

Additional CLI/server defaults:

| Language | Detection and supported layout | Build and startup |
| --- | --- | --- |
| Kotlin/JVM | Root `build.gradle.kts` or `build.gradle`, with Gradle's application plugin and one root application distribution | Java 21; use the OS-specific Gradle wrapper if present, otherwise installed Gradle (Linux) or a checksum-verified current Gradle download (Windows). Run `installDist` and launch its generated script with the JVM and libraries retained. |
| Dart | `pubspec.yaml` or root `main.dart`; exactly one root `main.dart` or executable file under `bin` | Stable Dart SDK; `dart pub get` for packages, then `dart compile exe`. Windows downloads and verifies the SDK checksum. Flutter/mobile/web apps are not supported by this default. |
| Python | `requirements.txt`, `pyproject.toml`, `setup.py`, or a conventional entry script; exactly one root `main.py`, `app.py`, or `__main__.py` | Official Python 3.13 images; pip installs `requirements.txt` if present, otherwise the local package if configured. Run the entry script unbuffered, or `python -u .` for `__main__.py`. Scripts must actually start the CLI/server; framework-specific launch commands are not inferred. |
| Go | Root `go.mod`; one `main.go` at the root, under `cmd`, or under a single `cmd/<app>` directory | Official current Go 1.x images; compile the selected package for the builder's OS and launch the resulting executable. Multiple candidate commands require a custom Dockerfile. |
| C# | Exactly one root `.csproj` for an executable console or ASP.NET Core app (an accompanying solution is allowed) | .NET 10 SDK; publish the selected project as self-contained `linux-x64` / `win-x64` with an apphost. Require one published runtime configuration and launch its apphost alongside its original assemblies and content. |

These are convention-based defaults, not arbitrary build-system interpreters. Toolchains remain in
the resulting images. SDK versions must support the project's target versions. Yarn/pnpm projects,
Kotlin Maven or multi-project distributions, Python module-only layouts and custom environment
managers, multiple Rust binaries, mixed-language projects, custom native dependencies, custom Cargo
output directories, and other application types need a project-specific Dockerfile.
Generated Windows images require a builder/host compatible with LTSC 2022.

Optional per-platform settings still work, for example `"linux": { "containerPort": 8080 }`, or
`"windows": { "builder": "custom-windows", "dockerfile": "Dockerfile.custom" }`. A configured
container port is exposed in generated Dockerfiles and retained in the imported image metadata;
LCM does not guess application ports or change the app's listening address.

Generated builds use the project's `.dockerignore` plus exclusions for Git metadata, host
`node_modules`/`target` directories, `.env` files, and PEM/key files. Language-specific exclusions
also remove Python virtual environments/caches, Gradle and Dart build caches, and C# `bin`/`obj`
outputs. Dart's source `bin` directory is retained. These exclusions are not a complete secret
scanner: review your build context before building. Builds execute project scripts
and send context to the selected builder, which may be remote. Existing Dockerfiles and their
ignore behavior are left unchanged.

LCM does not install or provision builders. If discovery reports `builder_unavailable`, an operator
must install Docker CLI with Buildx, configure a BuildKit endpoint for the required OS, and check:

```powershell
docker buildx ls
docker buildx inspect <builder-name> --bootstrap
```

For an already provisioned BuildKit daemon, an operator can register it with
`docker buildx create --name <builder-name> --driver remote <buildkit-endpoint>`.
Linux and Windows require compatible endpoints; a Linux builder cannot build Windows images.
Once a compatible builder is running, developers can retry the same build without supplying its
name. Operators can pin defaults once in `management.config.json`, for example
`"builders": { "linux": "team-linux", "windows": "team-windows" }`.

### Runtime diagnostics and updating existing MCP clients

WSLc/nerdctl availability describes image import/container execution, not BuildKit compilation.
Runtime failures preserve their error codes and distinguish missing executables, denied access,
timeouts and command failures. Linux guidance includes `wsl --version` (WSL 2.9.3+), `wslc --help`,
the configured session, backend account permissions and WSL service/session connectivity. Run
these checks under the same Windows account as LCM. Windows guidance covers the containerd
service/named pipe, namespace and backend permissions. No raw stderr or secrets are exposed.

After updating an existing LCM checkout:

1. Stop its backend from the dashboard after active work finishes.
2. With Node.js 24 and updated dependencies installed, run `npm.cmd run build` and
   `npm.cmd run management:package`.
3. Relaunch the packaged executable, preserving its settings and local DPAPI credential file.
4. In each connected IDE, restart the `lcm` MCP server to refresh its tool schema
   (**MCP: List Servers** in VS Code). Existing stdio processes keep their loaded code until restarted.
   Other workspaces must point to this updated installation's absolute MCP entry point/settings paths.

LCM 1.1.0 advertises build API version 1 and its feature list through the authenticated
`/v1/backend` and `/v1/build-environment` endpoints. New MCP build/inspection tools check compatibility
before submitting work. When connected to an older backend, MCP returns `backend_upgrade_required` with restart guidance,
not requests for invented builder names. Updating source files alone does not replace a running
executable or refresh another IDE's MCP connection.
