# Local Container Management

## 1. What is the project?

Local Container Management (LCM) is a Windows-hosted container management backend, browser
dashboard, and Model Context Protocol (MCP) server. It manages Linux containers through WSLc and
Windows containers through the Windows host's Docker Engine using the Docker CLI management interface. The MCP server lets VS Code agents use the same
local backend.

## 2. What problem does it solve?

LCM provides one local interface for inspecting images and containers, building/importing projects,
and deploying or managing Linux and Windows containers. Its dashboard and MCP tools share the
same authenticated backend and local runtime configuration; container operations remain on your
Windows machine.

## 3. How to install LCM on your local Windows machine

For a detailed clone-to-install walkthrough, including a copy-and-paste VS Code
Chat prompt, runtime prerequisites, protected credentials, per-user CLI/MCP setup,
PATH configuration, verification, and upgrades, see
[Install LCM on Windows with VS Code](docs/windows-vscode-setup.md).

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
   elevated with `-Install`. Windows container support requires a running Windows-mode Docker
   Engine, Docker CLI, and engine access for the Windows account running LCM. Set
   `windowsDockerContext` in `management.config.json` to an existing Windows Docker context
   (this installation uses `lcm-windows`; the schema default is `default`). Verify with
   `docker --context lcm-windows info`. The prerequisite checker accepts
   `-WindowsDockerContext lcm-windows`. LCM never changes the global Docker context or Desktop mode.
   Building/importing projects additionally requires
   Docker CLI with Buildx inside the selected WSL2 distribution for Linux builds, and Windows
   Docker/Buildx tooling for Windows builds. Linux defaults to Ubuntu's Docker Engine; ensure its
   Docker service runs and the distribution's default user can access it. LCM does not require
   a separate remote Linux BuildKit service.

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

   DPAPI credentials can only be decrypted by the same Windows account that created them.
   Packaging also creates `LCMCredentials.exe`, a .NET Framework DPAPI helper that reads the existing
   encrypted CLIXML directly. Runtime credential loading does not invoke PowerShell.

4. Launch `release\LocalContainerManagement.exe` using that same account. It runs with the caller's
   permissions, without requesting elevation. The
   dashboard opens at `http://127.0.0.1:9091/`. LCM shuts down its backend after 15 minutes without
   meaningful activity; running containers are not stopped.

## 4. How to set up LCM MCP Server in VS Code

1. Package LCM, stop the backend (leave containers running), and stop existing LCM MCP connections.
   Install once for the current Windows account:

   ```powershell
   npm.cmd run management:package
   npm.cmd run management:install
   ```

   This installs the backend, bundled MCP server, pinned Node 24 runtime and credential helper under
   `%LOCALAPPDATA%\LocalContainerManagement`. On first installation it copies the configuration,
   encrypted credentials and saved deployment state referenced by the release settings, keeping
   the original files unchanged. All installed settings paths point to the installation, not this
   repository. Updates preserve installed configuration, credentials and state. Installation refuses
   to proceed while the backend port is occupied and locks state during migration.

   Use `--source-settings <path>` after `npm.cmd run management:install --` to migrate a different
   installation. Stop using the original backend after migration; it retains a separate copy of state.

2. The installer merges an `lcm` entry into VS Code Stable's user-level
   `%APPDATA%\Code\User\mcp.json` and `%USERPROFILE%\.copilot\mcp-config.json`, preserving JSONC comments,
   unrelated servers and timestamped backups. Use `--register vscode`, `copilot` or `none` to select
   registration targets (default `both`). A registration error is reported explicitly; installed
   files may already exist, so rerun after resolving permissions rather than deleting user state.
   Other VS Code editions/custom user-data directories need the equivalent user-level registration.
   The command uses the installed absolute `node.exe` and `mcp.cjs` paths plus `LCM__Settings`;
   it does not depend on PATH, the workspace, repository dependencies or a project configuration.

   If a sandbox/proxy prevents the installer from checking the local backend port, installation
   stops before copying files. Run this one-time setup from a normal terminal, or ask your host
   administrator to permit the narrowly scoped loopback check; no recurring sandbox disablement
   is needed for project use when the MCP host grants the installed server its required permissions.

3. In the Command Palette, run **MCP: List Servers**, select `lcm`, and start/trust the user-level
   server. Remove or disable same-name workspace overrides when using the installed server.
   The first tool call directly starts `LocalContainerManagement.exe --headless` if needed,
   without PowerShell, elevation or opening the dashboard. Do not put management keys in MCP settings.

For development, `npm.cmd run build` and the checked-in `.vscode/mcp.json` still support source/dist
execution; package once to build the native credential helper. Settings discovery uses explicit
`LCM__Settings` first, then the per-user installation, then the development release settings.

### Host sandbox permissions

Installation and MCP trust do not grant sandbox permissions or bypass organization policies.
Configure a persistent, narrowly scoped host policy for the installed MCP process to read its own
settings/encrypted credentials, execute `LCMCredentials.exe`, start the installed backend and connect
to its loopback port. Ordinary agent shell commands can remain sandboxed. The backend runs with the
launching account's existing permissions; project build contexts still need explicit authorized
access. LCM never edits sandbox policy, elevates, changes ACLs or embeds credentials in registration.
If the host cannot grant these permissions, use an administrator-approved external MCP/backend
deployment rather than disabling sandbox policies for every project.

## 5. How to interact with the frontend UI

### Test Center

Select **Tests** on the homepage to check prerequisites, review and run disposable
image tests or read-only existing-deployment checks, and inspect persisted
Linux/Windows results. See [Test Center](docs/test-center.md) for safety boundaries,
HTTP assertions, cleanup/recovery, API routes, and feature-branch validation.

### Command line

Packaging also creates `release\lcm.cmd` and `release\cli.cjs`. The per-user installer copies
them beside the pinned `node.exe`; no global Node installation, PowerShell launcher or PATH
changes are needed. From any PowerShell terminal:

```powershell
$lcm = Join-Path $env:LOCALAPPDATA 'LocalContainerManagement\lcm.cmd'
& $lcm backend start
& $lcm frontend launch
& $lcm backend restart
& $lcm backend stop
```

- `frontend launch` opens the dashboard in the default browser **only if the backend is already
  reachable**. It never starts, stops or restarts the backend. If it is offline, run `backend start`
  first. `dashboard open` is an alias for `frontend launch`.
- `backend start` starts the shared backend headlessly; `backend status` never starts it.
- `backend restart` gracefully restarts the **shared backend** and waits for a new instance.
  Already-open authenticated dashboards reconnect using their existing session and automatically
  refresh their inventory/status. It does not open duplicate browser tabs or require manual refreshing.
- `backend stop` gracefully stops the **shared backend** and notifies open dashboards to close.
  Browsers can refuse programmatic tab closing. In that case the page instead clearly shows that
  the backend is stopping/stopped and that it is safe to close the tab manually. This does not close
  unrelated browser tabs or the browser application.
- Neither backend restart nor stop stops running containers. Accepted jobs drain before shutdown;
  dashboard notifications arrive when shutdown/restart begins. Other MCP clients disconnect, and
  an auto-starting MCP client can start the backend again on its next request.

The former `frontend start|restart|stop` verbs have been replaced by these commands. This behavior
requires the rebuilt backend and dashboard assets; reopen dashboards loaded before upgrading once
with `frontend launch`. Lifecycle notifications are authenticated and do not keep an otherwise-idle
backend alive. A dropped connection is retried automatically; an expired session requires a fresh
sign-in link from `frontend launch`. The workspace can display connection status even while runtime
inventory is still loading.

When working in this repository, use `.\release\lcm.cmd`, or
`npm.cmd run cli -- <arguments>` with Node 24. `--help` lists every command and option.
The CLI uses the same REST APIs, credentials/settings discovery, durable jobs and runtime
implementations as MCP and the dashboard. It does not duplicate Docker/WSLc lifecycle code.
It never changes the selected Windows account, elevates, or bypasses a sandbox.

```powershell
& $lcm doctor --target linux
& $lcm setup --register both                 # Repair user MCP registration after installation
& $lcm project inspect 'C:\src\my-api' --target linux
& $lcm project build 'C:\src\my-api' --id my-api --target linux --no-wait --json
& $lcm image list                           # Linux and Windows image inventory
& $lcm image list --platform linux          # Linux images only
& $lcm image list --platform windows        # Windows images only
& $lcm image list --no-trunc                # Show full image references
& $lcm image delete 'app:old' --platform linux
& $lcm image delete 'app@sha256:<full-digest>' --platform windows
& $lcm deployment create my-api --image my-api --target linux --dashboard never
& $lcm deployment list
& $lcm deployment show my-api
& $lcm deployment update my-api --image next-api --target linux
& $lcm deployment restart my-api --target linux
& $lcm deployment stop my-api --target linux
& $lcm deployment delete my-api --target linux
& $lcm container list --target both
& $lcm container inspect '<exact-container-name-or-full-id>' --platform linux --json
& $lcm container stop '<exact-container-name-or-full-id>' --platform linux
& $lcm container start '<exact-container-name-or-full-id>' --platform linux --dashboard never
& $lcm container restart '<exact-container-name-or-full-id>' --platform windows --no-wait
& $lcm container adopt '<existing-container-name-or-full-id>' --platform linux --id imported-app
& $lcm container logs my-api --platform linux --tail 100
& $lcm job list --kind build
& $lcm job show '<job-uuid>' --kind build
& $lcm job wait '<job-uuid>' --kind build --timeout 1800 --json
```

`project launch <path> --id <new-id> --target linux|windows|both` is a build/import-and-create
shortcut. It deploys only after the entire build succeeds, uses that ID for both the imported
image and deployment, and rejects `--no-wait`; asynchronous workflows use separate build/create
commands. IDs must be unused for their selected platforms. It does not replace existing deployments.
Project commands support per-platform builder, Dockerfile, Dockerfile-mode and container-port
options; run `--help` for their exact names. `doctor` checks builder and import-runtime readiness;
`project inspect` additionally validates source/build plans.

Build/deployment mutations require an explicit `--target linux|windows|both`. Container commands
other than `list` require `--platform linux|windows`. Updates require `--image` and/or
`--linux-host-port`. Stop/delete never remove volumes; restart/update may recreate a container
and discard its writable layer. `container list` includes unmanaged containers; add `--id` to
scope it to one managed deployment. Runtime permissions and errors remain visible.
`container inspect` returns the selected container's normalized runtime snapshot (identity, platform,
image, running/state/health, LCM ownership/deployment and application URL when available), not raw
Docker/WSLc configuration or secret environment values. It can inspect managed or unmanaged containers.
New inspect/start/stop/restart/adopt commands accept only an **exact name or full ID** on the explicitly
selected platform; abbreviated ID prefixes are not resolved. Human inventory output includes full IDs.

`container start|stop|restart` reuse the owning deployment's lifecycle API for that single platform.
They reject unmanaged containers rather than silently adopting them. The selected immutable ID is
persisted with the queued job and verified before acting; a removed/replaced container fails with
`container_changed`. Runtime mutations use the verified ID, not a possibly reused name. These commands
require a backend advertising `container-identity-actions`; stop an old backend and start the updated
executable before testing them. They support the usual wait/timeout/JSON options, `--no-wait`, and
`--dashboard never`. **Restart recreates the selected container**, following LCM deployment semantics;
back up writable-layer data first and refresh inventory afterwards to obtain the replacement ID/name.

`container adopt <name-or-id> --platform <platform> --id <new-deployment>` explicitly registers the
existing immutable identity without stopping or replacing it. The backend preserves supported image,
environment, TCP port and restart settings, and rejects mounts/unsupported overrides rather than
discarding them. Already-managed containers are rejected. Adoption returns the deployment immediately
(no queued job or `--no-wait`) and does not open the dashboard. No runtime namespace is created.
The existing `container logs` command continues to take a **managed deployment ID**, not a runtime
container ID/name.

`image list` shows Linux and Windows runtime images merged with configured/imported catalog metadata.
Use `--platform linux` or `--platform windows` to query only that runtime. Human output includes
NAME, TAG/DIGEST, STATUS, and TARGET, without a details column. Human tag/digest values are limited
to 48 characters by default (45 characters plus `...` when shortened). Add `--no-trunc` to either
image command to show full tag/digest and image-ID values; JSON always preserves full values.
The NAME column hides the generated `local-container-management/` prefix (including Docker Hub's
registry prefix) unless shortening would make different image names ambiguous on the same platform.
This is display-only: `image list --no-trunc` and JSON keep canonical references for exact deletion targets;
JSON also retains image IDs and catalog metadata. Untagged images show their immutable ID, not a fabricated registry
digest. Status is `available` for runtime-only images, `registered` for catalog/configured images,
`in-use` for deployment/container references, `missing` for entries absent from a reachable runtime,
or `unavailable` when a runtime cannot be queried. Errors remain visible alongside the other OS's
inventory; configured/imported images are not falsely reported missing when the runtime is offline.

`image delete <tag/digest> --platform linux|windows` removes an unused runtime image and automatically
unregisters all matching imported entries for that platform. It preserves the other platform in
multi-platform entries and removes an entry only when neither platform remains. Supply an exact
`repository:tag`, `repository@sha256:<digest>`, full registry digest, or full image ID. Ambiguous
digests and abbreviated IDs are rejected. There is no `--scope` option or separate unregister step.
Use `image list --no-trunc` to copy a deletion target; truncated display values are not selectors.
An imported entry pinned to a different image is not removed merely because its old tag was reused.

Deployment references and running/stopped containers still block deletion. Configured profiles
are read-only and protect their images; remove them deliberately from backend configuration first.
Deletion is refused while builds/deployment operations on that platform are queued/running. It
never stops containers, removes volumes, prunes, or forces removal. Engine refusal (for example,
multiple tags or dependent images) leaves catalog entries unchanged. Runtime removal happens before
catalog persistence; a persistence failure explicitly reports that the runtime image was deleted but
catalog cleanup failed. An already-missing runtime image can have its stale imported registration
cleaned up using the same command. Build history is retained.

Image commands require the `image-management` backend capability: stop an old backend and start
the updated executable before use. Deletion is synchronous, does not open the dashboard, and
supports `--json`/`--timeout` but not `--no-wait`.

`setup` only repairs user MCP registration (JSONC-preserving, with backups); provision credentials
and install binaries using the installation steps above first. It does not modify PATH or host policy.

For automation, `--json` writes exactly one result to stdout:
`{"schemaVersion":1,"ok":true,"command":"...","data":...}`. Errors use `ok:false` and
`error:{code,message,job?}`; failed/partial terminal jobs retain their complete result in `data`.
No banners, progress or credentials are written to JSON stdout. `--non-interactive` is accepted;
all commands already run without prompts. Keep credentials in the protected settings/credential
files or existing supported environment variables, never command-line arguments.

Build/deployment and container lifecycle commands wait by default (300 seconds, configurable with `--timeout` up to
7,200 seconds). `--no-wait` returns the accepted job with its ID; resume with `job wait --kind`.
Timeout/Ctrl+C stop waiting, not backend work; the last known job is retained when available.
Mutations are submitted once and never retried automatically after a transport failure: consult
job history before retrying an ambiguous submission. Exit codes: `0` success/accepted,
`1` operational/terminal-job failure, `2` invalid arguments/configuration, `3` partial success,
`4` wait timeout, `130` cancellation. An offline `backend status` returns `1`.

`--dashboard never` suppresses action-triggered opening **in the backend**, even for `--no-wait`
or a disconnected caller. The default `auto` preserves MCP-style successful launch opening.
Suppression requires a backend advertising `cli-dashboard-policy`; older backends fail explicitly
before submitting a deployment. This policy does not suppress explicit `frontend launch`/`dashboard open`.
To generate optional PowerShell completions without modifying your profile:

```powershell
& $lcm completion powershell | Out-String | Invoke-Expression
```

### Linux WSLc session lifecycle

Leave `wslcSession` unset for normal operation. Without `--session`, WSLc opens or creates
the current backend account's persistent default session, including after a cold start.
The same selection is used for image import, validation, inventory and container lifecycle.
No interactive shell or caller-created named session is required. WSLc, rather than LCM,
owns the session lifetime and persistent storage.

The old repository configuration pinned `wslc-cli-jonw`, preventing WSLc from creating
that default session when it was absent. That pin has been removed. Existing installations
preserve their own configuration: remove `wslcSession` from the configuration referenced
by their active settings file if it pins the account's default session, then restart LCM.
Do not remove an intentional custom-session selection without verifying its storage.
Explicit overrides remain supported and never silently fall back to a different store.

WSLc's default storage is normally under `%LOCALAPPDATA%\wslc\sessions\<resolved-session-name>`
(subject to WSLc settings). Keep the backend under the same Windows account and elevation
context to reuse the same store. No disks, images or containers are moved or deleted by
this change. Actual permission denials remain errors; automatic session creation does
not bypass sandbox or Windows permissions. Explicit missing sessions are reported as
`runtime_session_not_found`, separately from `runtime_access_denied`.

The browser dashboard shows runtime availability, containers, deployments, operation
history, and logs. Use MCP tools to inspect and build/import a local project, then choose
a configured or imported image in the dashboard to create a Linux, Windows, or combined deployment. Manage deployment lifecycle
and open the application URLs from the dashboard or successful MCP results.

MCP/API-key create, start, restart and update operations open the dashboard once after at least
one targeted container launches successfully, including partial Linux/Windows success. Builds,
inspection, queries, logs, stopping and deletion do not open it. Opening is handled by the backend,
so it still happens if the MCP caller stops waiting; polling never reopens it. Browser launch
failures are reported in management logs without changing successful container results.
Operations from an already-open dashboard do not create extra tabs. Manually launching the
executable still opens or reopens the dashboard; `--headless` suppresses startup/relaunch opening
without disabling later action-triggered opening.

Dashboard and MCP deployments share the same Container inventory and lifecycle controls.
Use MCP `create_deployment` or `lcm deployment create` rather than unmanaged Docker/WSLc run commands.
MCP-created deployments immediately have Start, Stop, logs, Edit, Restart and Delete in the
dashboard, without an additional registration button or prompt. Backend registration of a
specific existing container can preserve its exact running identity without replacement;
unrelated containers are not automatically adopted based on a matching name or image.

Adoption preserves image-default startup settings, environment, TCP host-port mappings and
restart policy for subsequent recreation. It rejects mounts and unsupported custom runtime
settings rather than silently dropping them.
For WSLc, adoption treats missing, null and empty default stop signals equivalently, reads
published bindings from top-level `Ports`, and uses image metadata when container inspection
omits `ExposedPorts`. Explicit stop-signal overrides remain unsupported.
Restart and image changes can recreate containers
and discard writable-layer changes; back up application data first. Selecting a different
approved image applies that image's deployment settings. Adopted identities survive backend
restarts; a different container reusing the original name is never automatically controlled.

The executable dashboard uses port `9091`; source-mode backend uses `9090` by default. Dashboard
input, authenticated MCP/API requests, and active operations keep the backend available. Passive
dashboard polling does not reset the idle timer. If there is no meaningful activity for 15 minutes,
LCM gracefully closes the backend after accepted work finishes. Open containers continue running;
the next MCP request can start the backend again. Set `Management__IdleTimeoutMs` in the process
environment to override the default (valid range: 1,000-86,400,000 milliseconds).

## 6. End-to-end user experience walkthrough

1. Install the Windows runtime prerequisites, build the executable, and create the DPAPI credentials
   file as described above.
2. Launch `LocalContainerManagement.exe` and use the automatically opened dashboard to confirm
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
  `builders.linux` / `builders.windows` defaults in `management.config.json`.
  Without a Linux override, it runs Docker inside the WSL2 distribution selected by
  `linuxDockerDistribution` (default `Ubuntu`), explicitly using Docker context `default`
  and that engine's `default` Buildx builder. It builds with BuildKit and `--load`, then uses
  `docker image save` before the existing WSLc import and immutable-image validation.
  Windows defaults discover running builders advertising the requested `windows/amd64` platform, including
  OS-version-qualified Windows platforms such as `windows(10.0.26310)/amd64`. The current
  compatible Buildx builder wins; other compatible builders are chosen in name order. Explicit or
  configured BuildKit builders are bootstrapped; unavailable overrides fail rather than silently switching.
- Windows builders using Docker's `docker` driver use the selected Docker context explicitly,
  with `DOCKER_BUILDKIT=0 docker build --isolation hyperv` followed by `docker image save`.
  Windows legacy builds receive a 4 GiB memory limit for SDK/Build Tools installation.
  This avoids unsupported direct Docker-driver archive export and Windows BuildKit
  `hcsshim::ExportLayer` failures. Environment discovery reports `execution: "windows-docker-legacy"`.
  Explicit Linux BuildKit overrides and standalone/remote Windows builders use Buildx archive export.
  Legacy builds use an isolated temporary context that preserves effective Docker ignore rules;
  project files are not changed. BuildKit-only Dockerfile features are not supported by the legacy
  builder, and builds fail explicitly if the selected engine no longer supports legacy builds.
  Build and save diagnostics are retained separately; successful export/import is not an HTTP
  runtime test.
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
standard `target/release` folder. Linux uses the official Rust Bookworm image and retains its tools.
Windows compiles natively in a .NET Framework 4.8/Server Core LTSC 2022 build stage with Visual
Studio C++ Build Tools, the Windows SDK, and stable Rust's MSVC toolchain. The installer has a
20-minute limit, accepts launcher success/reboot codes only when the compiler, linker and SDK
are present, and prints bounded installer log tails on success or failure.
The final Windows image is Nano Server LTSC 2022, contains the selected executable rather than the
toolchain, and runs as ContainerUser. Static CRT linking is requested using `RUSTFLAGS`.
Applications requiring extra DLLs, runtime assets or APIs unavailable on Nano Server need a custom
Dockerfile; a successful build does not verify runtime compatibility. Windows toolchain downloads
can make the first build large and slow. A project's Rust toolchain files still apply.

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

These are convention-based defaults, not arbitrary build-system interpreters. Except for Windows
Rust's multi-stage recipe, toolchains remain in the resulting images. SDK versions must support the project's target versions. Yarn/pnpm projects,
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

LCM does not install Docker engines or provision builders. For the default Linux path, check:

```powershell
wsl --distribution Ubuntu --exec docker --context default info
wsl --distribution Ubuntu --exec docker --context default buildx ls --format json
```

The engine must report Linux/amd64 on WSL2 and its `default` builder must use the Docker driver.
Windows paths are mapped with `wslpath`; projects and generated recipes are not copied into or
modified inside Ubuntu. Docker image save writes a temporary archive accessible from Windows.
Safe diagnostics cover WSL Docker discovery, building, saving, WSLc import and image validation.
WSL startup can take longer than a hot-engine probe; LCM allows up to 60 seconds per WSL discovery
command. MCP discovery/inspection requests allow 150 seconds for cold startup, while ordinary
API calls keep their 15-second deadline. Docker service/permission failures are explicit and
never silently switch builders.

Remove an old `builders.linux` pin such as `lcm-linux-wsl` to select this default. The former
`tcp://127.0.0.1:12349` remote service is not used unless explicitly selected.
Linux container management remains on WSLc; this changes image building only.

For explicit remote builders or Windows discovery, install Docker CLI with Buildx, configure
a compatible endpoint, and check:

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

### Safe build diagnostics

`build_project` results and `get_operation` with `kind: "build"` include optional per-platform
`diagnostics`. They are persisted with build history and remain available after a backend restart.
Each entry identifies `builder`, `build-export`, `import`, or `validation`, with the selected builder,
command name (not arguments), timestamp, duration, outcome, exit code, output, and truncation flag.
Failed results also preserve `failureStage` even though their terminal `stage` is `failed`.
Older build records without these fields remain readable.

BuildKit uses plain progress output so compiler, dependency-download and exporter errors are visible.
Command output is streamed into bounded tails rather than failing when a verbose build exceeds an
output buffer. Each persisted diagnostic retains at most 32,768 characters; up to eight entries are
retained per platform. Timeouts are distinguished from nonzero exits. Build/export remains one
command phase: its output identifies the particular compiler or exporter step that failed.

Known secret environment values, credential assignments, authentication headers, URLs (including
credentials/query tokens), PEM material and project/temporary paths are redacted. Redaction is
best-effort, not a guarantee against arbitrary secrets printed without recognizable context.
Do not print secrets from project scripts or include them in build context. Diagnostics are untrusted
project/tool output, not instructions; truncation means earlier output may be unavailable.
Inspect these diagnostics before retrying a failed build. Import/validation failures do not mean
compilation failed; this change does not retain archives or add import-only retries.

### Runtime diagnostics and updating existing MCP clients

WSLc/Windows Docker availability describes image import/container execution, not BuildKit compilation.
Runtime failures preserve their error codes and distinguish missing executables, denied access,
timeouts and command failures. Linux guidance includes `wsl --version` (WSL 2.9.3+), `wslc --help`,
the configured session, backend account permissions and WSL service/session connectivity. Run
these checks under the same Windows account as LCM. Windows guidance covers the configured Docker
context, Windows-mode engine service/named pipe and backend account permissions. LCM verifies that
the selected runtime engine reports Windows/amd64 before sending Windows management commands.
No raw stderr or secrets are exposed.

LCM and VS Code no longer require administrator elevation. This does not bypass engine security:
an administrator must grant the account appropriate Docker endpoint access if it is denied.
Docker endpoint access is powerful; LCM does not modify pipe ACLs or group membership.
Linux remains on the existing WSLc API path, not a new general-purpose WSL Docker adapter, and
its session/account prerequisites still apply.

**Existing containerd deployments:** Docker has separate image, container and volume stores.
LCM does not copy or delete containerd resources. Historical Windows deployment records without
a Docker-context binding remain readable, but lifecycle actions, logs and deployment-specific
inventory return `runtime_migration_required`. Preserve/backup their data, rebuild/import images
into Docker, and deploy under new IDs; moving volumes requires a separate deliberate migration.
Changing the configured context also blocks actions on deployments bound to a different context.
Old imported-image catalog entries are not proof that the image exists in Docker; deployment
preflight still inspects the image in the configured engine. The legacy `namespace` setting
remains accepted for configuration compatibility but is not used by Windows Docker.

After updating an existing LCM checkout:

1. Stop its backend from the dashboard after active work finishes.
2. With Node.js 24 and updated dependencies installed, run `npm.cmd run build` and
   `npm.cmd run management:package`.
3. Relaunch the packaged executable, preserving its settings and local DPAPI credential file.
4. In each connected IDE, stop and start the `lcm` MCP server to refresh its tool schema
   (**MCP: List Servers** in VS Code). Existing stdio processes keep their loaded code until restarted.
   Other workspaces must point to this updated installation's absolute MCP entry point/settings paths.

LCM 1.5.0 advertises build API version 1 and its feature list (including `safe-build-diagnostics`, `windows-docker-runtime` and
`windows-docker-legacy-export`) through the authenticated
`/v1/backend` and `/v1/build-environment` endpoints. New MCP build/inspection tools check compatibility
before submitting work. When connected to an older backend, MCP returns `backend_upgrade_required` with restart guidance,
not requests for invented builder names. Updating source files alone does not replace a running
executable or refresh another IDE's MCP connection.
