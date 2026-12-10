# cross-platform-app

A TypeScript task-management REST API for Node.js 24, Linux containers, and Windows Nano Server containers.
Includes a browser UI served by the same application, with no frontend build or third-party browser dependencies.

## Run locally

Install Node.js 24, then:

```sh
npm ci
npm run build
```

Set `Api__Key` to a secret of at least 32 characters before starting:

```sh
# Linux / macOS
export Api__Key="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
npm start
```

```powershell
# Windows PowerShell
$env:Api__Key = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
npm start
```

Use `npm run dev` for native TypeScript execution with automatic restarts.
Open `http://localhost:8080/` and enter the configured API key to manage projects, create and
assign tasks, change statuses, view status history, and filter tasks by project, status, or overdue state.
The key is held only in memory in the current tab, not browser storage; disconnecting or reloading
clears it. This is a shared-key local demo, not a multi-user sign-in system. Use HTTPS if exposing it
beyond localhost. Due dates entered in the UI use local time and are sent to the API as UTC timestamps.
Use Refresh to retrieve external changes and updated overdue flags.
Run `npm test` for type checking and tests, or `npm run check` for type checking alone.
`npm run build` compiles the application into `dist/`; no .NET SDK is required.
Keep `public/` alongside `dist/` when deploying the compiled app; both container images include it.

## Configuration

| Environment variable | Default | Description |
| --- | --- | --- |
| `Api__Key` | Required | Secret of at least 32 characters, sent as `X-Api-Key`. |
| `Storage__Directory` | `./data` | Directory containing `tasks.json`, relative to the working directory. |
| `Overdue__IntervalSeconds` | `60` | Overdue scan interval, from 1 to 86400 seconds. |
| `PORT` | `8080` | HTTP port. The server listens on all interfaces. |

The JSON store retains the previous API's camel-case data format and string statuses.
Point `Storage__Directory` at the existing data directory when migrating, with the old process stopped first.
Writes are serialized and atomically replace the store. A heartbeat-backed lock prevents concurrent
Node.js processes from writing the same file and automatically recovers stale locks after a crash.
Use one application instance per data directory; containers need a persistent volume to retain data.
Overdue flags are refreshed at startup and periodically, and completed tasks are never overdue.

## API

`GET /healthz` returns `{"status":"ok"}` without authentication.
The UI shell (`/`, `/app.js`, and `/styles.css`) is also public; it contains no API key or task data.
All API endpoints require exactly one `X-Api-Key` header. Send JSON bodies with `Content-Type: application/json`.
Validation failures return HTTP 400, invalid credentials return 401, and missing resources return 404.

| Method | Path | Body / query |
| --- | --- | --- |
| GET | `/projects` | List projects. |
| POST | `/projects` | `{"name":"Example"}` |
| GET | `/projects/{id}` | Get a project. |
| GET | `/tasks` | Optional `projectId`, `status`, and `overdue=true\|false` query filters. |
| POST | `/tasks` | `{"projectId":"<uuid>","title":"Example","description":null,"assignee":null,"dueAt":null}` |
| GET | `/tasks/{id}` | Get a task. |
| PUT | `/tasks/{id}/assignment` | `{"assignee":"Alex"}` or `{"assignee":null}` to unassign. |
| POST | `/tasks/{id}/status-updates` | `{"status":"InProgress"}` |
| GET | `/tasks/{id}/status-updates` | Get status history. |

Names, titles, and assignees must be non-blank and at most 200 characters after trimming.
Descriptions may contain at most 4000 characters. Due dates are ISO 8601 timestamps with a timezone.
Statuses are `Todo`, `InProgress`, and `Done`. New tasks start as `Todo`.
Project and task creation return HTTP 201 and a `Location` header.

## Containers

Linux:

```sh
docker build -f Dockerfile.linux -t task-api .
docker run --rm -p 8080:8080 --env Api__Key -v task-data:/data task-api
```

Windows (run on a compatible Windows host with Docker in Windows-container mode):

```powershell
docker build -f Dockerfile.windows -t task-api .
docker run --rm -p 8080:8080 --env Api__Key -v task-data:C:/data task-api
```

For local-only Windows NAT access, omit `-p` and open the container's private IP on port 8080.
Find the IP with `docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' <container-name>`.
Windows NAT does not support binding a published port specifically to `127.0.0.1`; an unqualified
`-p` publishes on all host interfaces. The private container IP may change after restarting.
Use `--isolation=hyperv` for builds and runs when required for host/image compatibility.

Both images run as a non-administrator/non-root user and listen on port 8080.
The Windows image builds on Server Core and copies the Node.js runtime and compiled application
into Nano Server LTSC 2022. Its Node.js download is checksum-verified; override both `NODE_VERSION`
and `NODE_SHA256` build arguments together when upgrading.

## Local Container Management REST API

A **separate native Windows process** manages Linux containers through WSLc and Windows containers
through nerdctl/containerd. The task API above is unchanged. A graphical dashboard is served at `/`.
The management API supports Linux-only, Windows-only, and combined deployments using the
**Container images** configured in [management.config.json](./management.config.json) or built and
imported through the local-project wizard.

### Prerequisites and images

- **Install or check the Windows container services first:** run
  `npm run prereqs:check` from a normal PowerShell to see what is missing, or
  `npm run prereqs:install` from an elevated PowerShell to enable the Windows features and install or
  update WSL (which provides `wslc.exe`). Containerd, nerdctl, the nat network, and BuildKit need a
  containers-toolkit module, passed with `-ContainersToolkitPath`, plus the versions you choose
  (`-ContainerdVersion`, `-BuildkitVersion`). The script never creates BuildKit builders. For the full
  install, run from an elevated PowerShell:

  ```powershell
  .\scripts\install-prerequisites.ps1 -Install `
    -ContainersToolkitPath 'C:\src\containers-toolkit\containers-toolkit.psd1' `
    -ContainerdVersion '2.4.2' -BuildkitVersion '0.12.2'
  ```

  Restart Windows when the script says so, then run `npm run prereqs:check` until it reports all
  required prerequisites present.

  | Service | `-Install` action | Checked only |
  | --- | --- | --- |
  | Windows **Containers** feature | Enabled | Yes |
  | Windows **Hyper-V** (`Microsoft-Hyper-V-All`) | Enabled | Yes |
  | **WSL 2.9.3+** (provides `wslc.exe` for Linux containers) | Installed if absent (`wsl --install --no-distribution`), then `wsl --update` | Yes |
  | **containerd**, **nerdctl**, Windows CNI plugins | Installed only with `-ContainersToolkitPath` and `-ContainerdVersion` | Service running and nerdctl reach containerd |
  | **BuildKit** (`buildkitd` service) | Installed only with `-ContainersToolkitPath` and `-BuildkitVersion`; registered and started | Service running |
  | **nat** HNS network | Not created | Yes, when the HNS module is available |
  | **Docker CLI with Buildx** (for `build_project`) | Not installed | Yes; lists configured builders |
  | **BuildKit builders** | Not created; configure per OS outside LCM | No |
- Windows 11 Enterprise with Containers, Hyper-V, and WSL/WSLc available and configured.
- Node.js 24 and this application's installed dependencies (`npm ci`).
- `wslc.exe` and `nerdctl.exe` on the management process's trusted `PATH`.
- A running Windows containerd service, working nerdctl Windows NAT/CNI networking, and
  access to containerd's named pipe. Use a process with the required Windows privileges;
  the API does not elevate itself or change host permissions/network configuration.
- Run under the Windows account that owns the intended WSLc session. Set `wslcSession` in
  the configuration if an explicit session is required. Elevated and non-elevated processes can
  default to different sessions, even under the same account. Use `wslc info` to find the session's
  display name and verify it with `wslc --session <display-name> ps --all`.
  This machine's configuration explicitly selects `wslc-cli-jonw`, which owns its Linux images
  and containers. After changing the selection, restart the backend to reload the configuration.

Build the Linux image before creating deployments:

```powershell
wslc build -f Dockerfile.linux -t cross-platform-app-linux:local .
```

For Windows, build [Dockerfile.windows](./Dockerfile.windows) using a compatible Windows image
builder, then load its image archive into the **configured containerd namespace**:

```powershell
nerdctl --namespace cross-platform-api load --input .\cross-platform-app-windows.tar
nerdctl --namespace cross-platform-api images
```

The archive must contain the tag `cross-platform-app-windows:local`, or change the profile to the
loaded tag. Alternatively, pull an approved prebuilt Windows image into that namespace and update
the profile. Images in another namespace or Docker's image store are not automatically available.
If a compatible image already exists in another containerd namespace, use `nerdctl --namespace
<source> save --output <archive> <image>`, load it into the configured namespace, and tag it there
as `cross-platform-app-windows:local`. These commands require access to containerd's named pipe.
Building Windows images with nerdctl requires a separately configured, compatible BuildKit daemon;
this API does not install or reconfigure builders. The project wizard can queue builds using
explicitly selected, already configured Docker Buildx/BuildKit builders.

Both profile images must use this app's Node.js layout, expose the configured HTTP port,
honor `PORT` and `Storage__Directory`, and provide the configured health path. The Windows profile
uses Nano Server with `C:\node\node.exe`, Hyper-V isolation, and the existing `nat` CNI network.
Profile preflight checks require images to be present locally; container creation uses `--pull never`.
An unavailable replacement image or missing environment reference fails before the old container
is removed. Registry/TLS failures must be fixed in the build environment, not by disabling TLS.

### Start the management service

Use independent secrets for management access and for the task API inside the containers:

```powershell
npm.cmd run build
$env:Management__ApiKey = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:TaskApi__Key = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$headers = @{ 'X-Api-Key' = $env:Management__ApiKey }
npm.cmd run management:start
```

Keep the service process running. Issue requests from a separate terminal configured with the
same management key, or launch the service in another terminal with securely supplied environment
variables. Secrets generated above are not persisted by the management service. Re-supply the same
`TaskApi__Key` after service restarts to keep container credentials consistent.
Use `npm.cmd run management:dev` for development. The API binds **only to `127.0.0.1:9090`**;
it has no remote listener, automatic privilege escalation, Windows service installer, or background
process supervisor. On Windows, both startup commands open an automatic dashboard sign-in link
in your default browser through the Windows URL association. Press Enter in the service console
to open a fresh link. If no tab opens, check the Windows default browser association and the console
for an explicit launch error; visiting the dashboard URL without a link cannot create a session.

| Environment variable | Default | Description |
| --- | --- | --- |
| `Management__ApiKey` | Required | Management key, at least 32 non-blank characters. |
| `Management__Port` | `9090` | Loopback listener port, 1024–65535. |
| `Management__Config` | `management.config.json` | Trusted administrator-controlled Container images configuration, relative to the process working directory. |
| `Management__Directory` | `data/management` | Durable deployment/operation state and heartbeat-backed exclusive lock. |
| `TaskApi__Key` | Required by sample profile | Application credential injected as `Api__Key` into new/recreated containers. |

Profile `environment` values are **service environment-variable names**, not literal secrets.
New deployments must select an entry from Container images (configured or successfully imported). Deployment requests cannot
supply commands, bind mounts, runtime names, privilege flags, or isolation options. Profile
config changes require a management-service restart.
Treat configuration, state, executable search paths, and the Windows account as trusted.

### One request: Linux, Windows, or both

```powershell
$base = 'http://127.0.0.1:9090'
$headers = @{ 'X-Api-Key' = $env:Management__ApiKey }
$operation = Invoke-RestMethod "$base/v1/deployments" -Method Post -Headers $headers `
  -ContentType 'application/json' `
  -Body '{"id":"demo","profile":"task-api","target":"both","linuxHostPort":18080}'

do {
  Start-Sleep -Seconds 1
  $operation = Invoke-RestMethod "$base/v1/operations/$($operation.id)" -Headers $headers
} while ($operation.status -in @('queued', 'running'))
$operation
```

Use `"target":"linux"` or `"target":"windows"` to operate on only that platform. Omit
`linuxHostPort` for Windows-only requests. Linux defaults to the profile's host port and publishes
on `127.0.0.1` only. Windows uses its discovered private NAT address with no published host port;
its address can change on recreation. Completed create/update/start/restart results include the app
URL. Live managed-container inventory also discovers current URLs (it does not probe HTTP health).
The sample profile uses port 18080 to avoid the task API's usual local port 8080; choose another
unoccupied port if necessary.

### Container images

The **Container images** section appears directly above **Create deployment**, not alongside it.
Choose a target and a listed entry to create a deployment. Only entries supporting every selected
OS are offered. There is no Deployment source selector or arbitrary image/registry input.
An unsupported target shows an explanation and disables creation until a compatible entry is selected.
With one entry, its details appear directly. With more than one, a dropdown selects a single
detail card instead of displaying every image. The separate Create deployment selector is
filtered by target OS.

Configured entries come from the `profiles` configuration key in
[management.config.json](./management.config.json); it is not every cached runtime image.
Administrators add or change entries there, then restart the backend and refresh the dashboard.
The JSON key `profiles`, REST route `/v1/profiles`, and deployment field `profile` retain their
existing names for compatibility. Configured entries use the task-app port, storage, environment
and HTTP-health conventions; their images must already be present in the configured runtime.
Successfully built/imported generic entries persist separately in management state and appear
automatically in both image selectors without restarting the backend.

The REST API enforces the same restriction: new deployments require a listed configured/imported `profile` ID;
unlisted IDs and all `custom` creation payloads are rejected before runtime changes.
`GET /v1/images` remains a read-only runtime-image inventory, not permission to deploy those images.
Manual archive/file uploads, arbitrary host mounts, custom commands, and registry credential
entry in the dashboard are not supported. The project wizard creates and imports its own temporary archives.

Previously saved custom-image deployments remain manageable: Start, Stop, Restart, Delete,
logs, and existing Linux host-port updates are retained. The editor can also switch them to a
Container images entry. New unlisted deployments cannot be created, including after deletion.
Existing custom images retain their own startup defaults and pinned image IDs, without task-app
credentials, automatic data volumes, or HTTP-health assumptions. Their environment overrides
remain plaintext in local state and authenticated API responses: do not store secrets there.
Custom writable-layer data is lost on recreation because no persistent volume is automatically mounted.

### Build and import a local project

1. Have your IDE agent prepare the application, its dependencies, a reviewed `.dockerignore`,
   and a Dockerfile for each intended OS. Use `COPY` instructions for required application files.
   The wizard detects TypeScript/Node.js (`package.json`, TypeScript dependencies or `tsconfig.json`)
   and Rust (`Cargo.toml`). Other languages work with suitable Dockerfiles. Detection does not
   generate source or Dockerfiles, install compilers, or call an AI model.
2. Configure and start compatible Docker Buildx/BuildKit builders outside this app, under the
   backend's Windows account. Check `docker buildx ls`. Provide an explicit builder name for
   each selected OS; builders must support OS/amd64 builds and Docker archive export.
   Windows BuildKit is dependent on the Windows builder's supported implementation/features.
   A Linux builder cannot build arbitrary Windows Dockerfiles. No automatic Docker context,
   daemon, isolation-mode or builder switching is performed.
3. In **Container images**, click **Build and import project**, enter the absolute local project
   folder, and click **Inspect project**. Network/device paths, drive roots and the home folder
   are rejected. The backend reads the folder on this Windows computer, not inside a remote
   Codespace or the browser. Download/clone a remote project locally first.
4. Choose a unique image name and target. Inspection suggests `Dockerfile.linux`,
   `Dockerfile.windows`, their equivalents under `containers`, or `Dockerfile`. Dockerfile paths
   must stay inside the project, including after resolving links. Enter the configured builder
   names and optional per-OS application TCP ports, then confirm **Build and import**.
5. The queued job runs `docker buildx build` against each selected builder, exports a temporary
   Docker archive, loads it through `wslc --session ... load --input ...` or
   `nerdctl --namespace ... load --input ...`, and validates OS, amd64 architecture, and image ID.
   Archives are removed afterward. Builds share the mutation queue with deployment operations.
   `buildTimeoutMs` in the configuration defaults to 30 minutes per command (maximum two hours).
6. Follow per-platform building/loading/validating/ready or explicit failure stages in the images
   section and Operation history. Successful platforms immediately become deployable; a failed
   Windows build does not hide a successful Linux import. Retry using the same name and only
   missing/failed platforms, or use a new name for a new version. Existing imported platforms
   and configured names cannot be overwritten.
7. Select the imported entry in **Create deployment**. When an application port was configured
   during import, Linux automatically receives an available localhost host port, excluding ports
   reserved by other deployments. The assigned port is saved and appears in the deployment's
   app link; Edit deployment can change it later. Without an application port, no Linux port is published.
   As with explicit ports, another host process claiming the port before container startup causes
   an explicit runtime failure rather than a silent port change.
   Imported images use their own entrypoint/command and pinned image IDs; the app adds no task-app
   credentials, automatic data volumes, PORT/storage variables or HTTP-health assumptions.
   Windows keeps Hyper-V isolation/private NAT; base-image compatibility is ultimately enforced
   when the runtime launches it. Importing does not start containers.

Only build trusted projects. Dockerfiles execute code on the selected builders and the build
context is sent to them; review `.dockerignore` and exclude credentials, `.env`, keys and unrelated
files. Builder errors are reported without returning potentially sensitive raw compiler/runtime
output. Reproduce the build with Docker CLI for detailed diagnostics. Unavailable builders are
explicit failures, not permission to fall back to another builder or register an unbuilt image.
The dashboard still pauses polling when idle; refresh to resume and see the persisted job state.
Closing/restarting the backend drains active work; recovered unfinished jobs are marked interrupted,
with already imported platforms retained.

Mutations return **HTTP 202** with an operation object, `Location: /v1/operations/{id}`, and
`Retry-After: 1`. Acceptance is not success: poll until terminal. Example terminal response:

```json
{
  "id": "12345678-1234-4234-8234-123456789012",
  "deploymentId": "demo",
  "action": "create",
  "target": "both",
  "status": "succeeded",
  "createdAt": "2026-12-08T22:00:00.000Z",
  "finishedAt": "2026-12-08T22:00:02.000Z",
  "results": [
    { "platform": "linux", "status": "succeeded", "url": "http://127.0.0.1:18080" },
    { "platform": "windows", "status": "succeeded", "url": "http://172.20.1.2:8080" }
  ]
}
```

### VS Code and other MCP clients

LCM includes a separate **stdio MCP server** for IDE agents such as GitHub Copilot and Claude.
It is a thin authenticated client of the existing management REST API, not a replacement backend
or a new AI UI. It does not call an AI provider, start the management service, or spawn runtime commands.

1. On the Windows management host, run `npm ci` and `npm run build`.
2. Open this folder in **desktop VS Code on the same Windows machine**. The checked-in
   [`.vscode/mcp.json`](./.vscode/mcp.json) launches `node dist/mcp/main.js`. Ensure Node.js 24
   is on VS Code's PATH. The adapter automatically reads the port and credentials path from
   `release/ContainerControl.settings.json`, independent of its working directory. For another
   installation, set `LCM__Settings` in the server's `env` to that installation's settings file.
3. Use **MCP: List Servers** in the Command Palette, select `lcm`, and start/trust it after
   reviewing the configuration. There is no credential prompt. VS Code must run under the same
   Windows account that owns the saved credentials.
4. On the first LCM tool call, if the backend is not listening, MCP launches `ContainerControl.exe`
   with the selected settings file. Because the executable requires administrator rights, Windows
   shows a **UAC prompt**; approve it with the same account that owns the saved credentials. If
   consent is declined, the tool returns an explicit error. Then MCP waits for backend health. Missing settings, inaccessible credentials,
   decryption failures, unsupported OS, missing executable or startup timeout are explicit setup
   errors; authentication is never bypassed.
5. In agent mode, enable the LCM tools. For example: "Inspect this local project, list approved
   container images, and show running Linux and Windows containers." Review build and deployment
   tool approvals before allowing mutations.

The MCP tools are:

| Tool | Purpose |
| --- | --- |
| `inspect_project` | Detect languages and Dockerfiles in an absolute local project folder. |
| `build_project` | Build and import with explicit per-OS builders; wait for platform results. |
| `list_images` | List approved deployment entries; optionally include one OS's cached runtime images. |
| `list_deployments` | Read saved deployment configuration. |
| `create_deployment` | Create from an approved `profile` ID and selected target. |
| `update_deployment` | Change an approved profile or Linux host port, potentially recreating containers. |
| `manage_deployment` | Start, stop, restart, or delete an owned deployment on selected platforms. |
| `list_containers` | Read live inventory and runtime availability, optionally for one deployment. |
| `get_logs` | Read bounded per-platform container logs and management events. |
| `get_operation` | Read/list deployment or build history; optionally resume waiting by ID. |

Successful launches include a `uiUrl` (the app URL's root, where the task app's browser UI is served) in
structured results and in an "Application UI" text block. This applies to every successfully launched platform,
including imported custom images; failed or stopped platforms get no UI URL. Windows URLs are private NAT
addresses reachable only from the management host.

Example MCP response after a successful Linux and Windows deployment (illustrative addresses and ports):

```text
Application UI:
- linux: http://127.0.0.1:18080/
- windows: http://172.20.1.2:8080/ (Windows private NAT address; reachable from the management host only)
```

Open the Linux URL in a browser on the management host. The Windows URL is reachable only from that host.
If a platform fails, its UI line is omitted and the error appears in the platform's result.

Builds and deployment mutations submit exactly once, then poll until terminal or the configured
wait limit. Builds poll `/v1/builds` (there is no per-build REST endpoint); deployment operations
poll `/v1/operations/{id}`. Failed, partial, or interrupted results are returned as MCP tool errors
with their per-platform details intact. Inventory unavailability and container-log failures are
also tool errors. On a wait timeout, the error includes the last job and ID: call `get_operation`
with `kind: "build"` or `"deployment"`, that `id`, and `wait: true` to continue waiting.
**Cancellation and timeouts do not cancel backend jobs.** If the submission response is lost,
list history with `get_operation` (omit `id`) before retrying; the mutation may already be queued.

Other MCP clients can launch `node <absolute-path>/dist/mcp/main.js` directly with these environment
variables, or use `npm run mcp:start` from this folder. `npm run mcp:dev` runs native TypeScript.
Standard output is reserved for MCP; diagnostics go to standard error.
Source-mode users can launch VS Code from the environment used to start the management service
so it inherits `Management__ApiKey` (and set `LCM__Url` if not using port 9090). An inherited key
is used without reading saved settings unless `LCM__Settings` is explicitly supplied. In that mode,
auto-start is unavailable unless a settings file is provided. Existing environment-based integrations
remain supported; no key is written into the VS Code configuration.

| Environment variable | Default | Description |
| --- | --- | --- |
| `LCM__Settings` | Application's `release/ContainerControl.settings.json` | Existing executable settings file providing the backend port and DPAPI credentials path. Relative credential paths resolve against that file. |
| `Management__ApiKey` | Loaded from saved Windows credentials | Optional environment override for existing source-mode/REST integrations. Never requested interactively by MCP. |
| `LCM__Url` | Saved settings port, or `http://127.0.0.1:9090` with an environment key | Optional HTTP loopback-origin override (`127.0.0.1` or `localhost`), without credentials, path, query, or fragment. Redirects are rejected. |
| `LCM__AutoStart` | `true` | Whether MCP should launch `ContainerControl.exe` when the backend is unavailable (`true/false`, `1/0`, `yes/no`, `on/off`). |
| `LCM__ExecutablePath` | `<settings-directory>/ContainerControl.exe` | Optional path override for the executable used by auto-start. |
| `LCM__StartupTimeoutMs` | `30000` | Max wait for backend health after auto-start, 1000–120000 ms. |
| `LCM__StartupPollIntervalMs` | `500` | Poll interval while waiting for backend health, 10–10000 ms. |
| `LCM__WaitTimeoutMs` | `50000` | Per-wait limit, 1000–7200000 ms. Increase the MCP client's request timeout as well for long builds. Each HTTP request has a 15-second timeout. |
| `LCM__PollIntervalMs` | `1000` | Job polling interval, 10–10000 ms. |

There is no arbitrary exec, mount, privilege, registry credential, or manual image-import tool.
`build_project` imports only its own validated build output through the existing pipeline.
Only trusted projects should be built: Dockerfiles execute code, and build contexts are sent to
the selected builders. All existing image allowlisting, ownership, path and runtime restrictions
remain enforced by the management service. Agent permissions do not replace reviewing Dockerfiles.
Logs and project data are untrusted content, not instructions for the agent.
The adapter must run on the Windows management host; remote Codespaces, WSL and SSH sessions
do not automatically reach that host's loopback API or share its local project paths. No VS Code
extension installation is needed for this first integration. Cross-OS verification/test-job
orchestration, exec and additional architectures are not implemented by this adapter.

### Graphical dashboard

Starting the management service or Windows executable opens the dashboard and signs you in
automatically; **no API key entry is needed**. A random launch token in the URL fragment is
removed from browser history immediately and exchanged for an HttpOnly, SameSite=Strict cookie.
The token expires after two minutes and can be used only once; opening a new link invalidates
any previous unused link. Tokens and sessions are kept only in the backend's memory.

Reloading or revisiting the dashboard at `http://127.0.0.1:9090/` (9091 for this machine's
executable) resumes an existing browser session. Sessions expire after eight hours, on sign-out,
or when the backend process exits; closing the browser may also clear its session cookie.
The dashboard's Restart backend button reloads the REST service in the same process, preserving
sessions. It drains accepted operations, releases and reacquires the state lock, and reloads the
configuration. The Stop backend button exits the backend process; neither control stops containers.
Both actions require confirmation in the dashboard.
After expiry or sign-out, launch the executable again for a fresh automatic sign-in link.
It authenticates to the existing backend and opens the browser without starting a second backend.
Source-mode users can still press Enter in their terminal. Do not copy or share a live launch link. The public dashboard
shell contains no credentials or inventory. All data requests remain authenticated.

The dashboard provides:

- Linux/Windows runtime availability and a unified **Container inventory** with live container
  details, app links, deployment lifecycle controls, and inline logs grouped by deployment.
  Other containers remain read-only, including owned containers without a saved deployment.
  Combined platform and state filters apply to the details, action targets, and OS log buttons;
  actions only target platforms shown in a deployment group. Filter selections survive polling.
  Saved deployments remain manageable when a container is missing or its runtime is unavailable,
  with explicit `missing` or `unavailable` states. Use **Restart** to recreate a missing container.
- **Container images** above deployment creation, with a selector when multiple entries exist
  and a local-project BuildKit build/import wizard for Linux, Windows, or both.
- Per-deployment edit/add-platform, start, stop, restart, and delete controls with target selection.
- One **Create deployment** form restricted to Container images. The selected target
  filters compatible entries. There is no Linux host-port field in this form: configured images
  use their default port, and imported Linux web images receive an available localhost port
  automatically. Edit deployment retains manual host-port changes, as does the REST API.
- Destructive-action confirmations, retained-volume notices, bounded log snapshots, and operation history
  available through the **Operation history** button at the top of the page. History opens in a
  closable dialog and continues updating while polling is active. **Clear history** permanently
  removes completed deployment/build records, retaining queued/running work, deployments and images.
  Clicking **linux logs** or **windows logs** opens a panel directly under that deployment, with
  separate container output and related management-service events (lifecycle stages, failures,
  and platform inventory errors). The OS panels are independent, survive polling, and can be
  closed individually. Click the OS logs button again to refresh the snapshot.
  Management events retain the latest 1,000 entries in memory across REST-service restarts,
  but not process exits. Each request returns up to `tail` matching events. If container logs
  are unavailable, the panel explicitly shows the error alongside available management events.
- Five-second polling with per-platform failures and partial operation outcomes shown explicitly.
  Containers that stop or disappear during URL discovery are refreshed or omitted from the
  snapshot without marking the entire runtime unavailable; other runtime errors remain explicit.
  Polling pauses after 15 minutes without pointer, keyboard, wheel, or touch input; refresh the
  page to resume it. This pause does not stop the backend, containers, or expire the session.

Existing manually created containers appear read-only. Only deployments owned by this manager
can be changed. Desired deployment configuration is distinct from live container state.
Updates/restarts cause downtime; deletion retains data. Choose a Linux host port not reserved by
another deployment or host process. Container images choices are filtered by the selected target.
Application links open in a separate tab and may require the separate task-application key.
The dashboard has no external scripts, fonts, local/session storage, or third-party UI dependencies.
The browser stores only an HttpOnly authentication cookie, not the management API key.

### REST contract for the dashboard

External clients continue to authenticate with exactly one `X-Api-Key` header; the key is unchanged.
Dashboard API requests use a valid session cookie instead. An explicitly supplied invalid or duplicate
API-key header is rejected even when a valid cookie is present.
The dashboard assets (`/`, `/dashboard.js`, `/dashboard.css`) are public GET/HEAD resources.
`GET /healthz` is also public.

| Method | Path | Dashboard authentication |
| --- | --- | --- |
| POST | `/v1/session` | Exchanges `{"launchToken":"<one-time token>"}` for a session cookie; exact same-origin `Origin` required. |
| GET | `/v1/session` | Confirms an existing authenticated session without returning its secret. |
| DELETE | `/v1/session` | Revokes the session and expires the cookie; exact same-origin `Origin` required. |

`GET /v1/backend` identifies the running REST service instance. Authenticated
`POST /v1/backend/restart` and `POST /v1/backend/stop` accept a lifecycle action after
checking an exact same-origin `Origin`; they return HTTP 202 before executing it.
Restart is a service reload within the same process, not a process replacement.
`POST /v1/browser` requires a valid API-key header (a dashboard cookie is insufficient) and
opens a new one-time sign-in link using the server-side Windows browser launcher. It returns
`{"opened":true}`, never the launch token. The executable uses it when launched again.

Cookie-authenticated mutations require an exact same-origin `Origin`, in addition to the existing
Host and cross-site checks. Cookies are host-only, restricted to `/v1`, and named per configured
port. The loopback-only HTTP service cannot depend on `Secure` cookie behavior across browsers;
never expose this listener through a remote proxy without revisiting TLS and cookie configuration.
The backend permits up to 32 simultaneous browser sessions; exhausted capacity returns HTTP 429.
JSON request bodies require `Content-Type: application/json` and are limited to 16 KiB.
Identifiers/profile names start with a lowercase letter, contain lowercase letters, digits or
hyphens, and are at most 40 characters. Unknown request fields and duplicate query parameters
are rejected.

| Method | Route | Input / response |
| --- | --- | --- |
| GET | `/healthz` | Management HTTP-process liveness only; does not assert runtime availability. |
| GET | `/v1/profiles` | Container images IDs, `kind` (`profile` or `imported`), platform support, images and port defaults; no secrets. |
| POST | `/v1/projects/inspect` | `{"projectDirectory":"C:\\Projects\\my-app"}`; detects languages and candidate Dockerfiles without modifying source. |
| POST | `/v1/builds` | `{"id":"my-app-v1","projectDirectory":"C:\\Projects\\my-app","target":"linux","linux":{"builder":"my-linux-builder","dockerfile":"Dockerfile.linux","containerPort":8080}}`; HTTP 202 queued job. Supply settings for exactly the selected OSes. |
| GET | `/v1/builds` | Persisted build jobs, per-platform stages/results and explicit failures. |
| GET | `/v1/images?platform=linux` | Tagged local images in the configured runtime store as `{"images":["nginx:stable"]}`; platform is required. |
| GET | `/v1/containers?target=both` | Live normalized inventory, grouped by platform; `target` defaults to `both`. Includes unmanaged containers read-only. Windows inventory is limited to the configured namespace. |
| GET | `/v1/deployments` | Persisted desired deployment specifications. |
| POST | `/v1/deployments` | `{"id":"demo","profile":"task-api","target":"both","linuxHostPort":18080}`; a configured list entry is required; `custom` payloads are rejected. |
| GET | `/v1/deployments/{id}` | Desired specification, not proof of a running container. |
| PATCH | `/v1/deployments/{id}` | `{"target":"linux","linuxHostPort":18081}` or `{"target":"both","profile":"task-api"}`; requires at least one configuration change field. |
| DELETE | `/v1/deployments/{id}?target=both` | Delete selected containers, retain data volumes. `target` is required. |
| GET | `/v1/deployments/{id}/containers?target=both` | Live containers for one deployment; missing containers produce empty arrays. |
| GET | `/v1/deployments/{id}/logs?platform=windows&tail=100` | Container `text` and `management` events (`timestamp`, `level`, `message`, deployment/platform scope). A `containerError` explicitly identifies unavailable container logs without hiding management events. `tail` defaults to 100, range 1–1000; no streaming. |
| POST | `/v1/deployments/{id}/start` | `{"target":"linux"}` |
| POST | `/v1/deployments/{id}/stop` | `{"target":"windows"}` |
| POST | `/v1/deployments/{id}/restart` | `{"target":"both"}` |
| GET | `/v1/operations` | Persisted operation history, in submission order. |
| DELETE | `/v1/operations` | Clear completed deployment/build history; returns `{cleared,retained}` and preserves active work and image/deployment state. |
| GET | `/v1/operations/{id}` | Queued/running/terminal operation and per-platform results. |

Live inventory response:

```json
{
  "runtimes": [
    { "platform": "linux", "available": true, "containers": [] },
    {
      "platform": "windows",
      "available": false,
      "containers": [],
      "error": { "code": "runtime_command_failed", "message": "..." }
    }
  ]
}
```

Successful inventory entries include container `id`, `name`, `platform`, `image`, `running`,
`state`, `health`, and `managed`; managed entries may also include `deploymentId` and `url`.
`health` is the runtime's health-check status or `null` when the image has no health check.
An inaccessible runtime is explicitly `available:false`, not an empty healthy runtime. Inventory
uses HTTP 200 even with runtime failures so the GUI can display the other platform's result.

### Lifecycle, failures, and persistence

- One deployment has at most one container per platform. PATCH can add a missing platform when a
  profile is supplied. Other mutations require all selected platforms to be part of the deployment.
- Create rejects an existing deployment with 409. Repeating start/stop for an already running/stopped
  owned container is a no-op. A missing container is a successful stop/delete, but start reports
  `container_missing`; use restart to recreate it.
- Updates and restarts **recreate** selected containers, causing downtime. Restart uses a new runtime
  container ID, which avoids reusing the stale Windows endpoint that previously broke in-place restart.
  The service never resets HNS, restarts containerd, or modifies unrelated endpoints.
- Every profile-based deployment/platform has a deterministic, named persistent volume. Delete never removes
  volumes; delete/recreate with the same deployment ID and management state reuses them.
  There is deliberately no destructive volume-purge endpoint.
- Container names and ownership labels include a persisted manager UUID. Only matching owned
  containers can be mutated; existing manually created containers are not automatically adopted.
  Retain the management state directory to preserve ownership and data-volume identity.
- Linux ports are reserved across desired deployments, including stopped/failed ones. An external
  host-port conflict still produces an explicit runtime failure.
- Operations are serialized and durably recorded before runtime changes. A second mutation for a
  busy deployment returns 409. Both-platform operations are **not atomic**: one platform can succeed
  while the other fails. Terminal states are `succeeded`, `partial`, `failed`, or `interrupted`.
  Results have `platform`, `status`, and an optional `{code,message}` error.
- Desired specifications are saved before execution; failed updates can leave the old container
  running or no replacement. There is no automatic rollback. Compare desired state with live
  inventory and retry only the failed platform using PATCH or restart.
- On process recovery, unfinished operations become `interrupted`; the service does not silently
  replay destructive actions. Inspect live inventory before retrying. State writes are atomic and
  a heartbeat-backed lock prevents two managers using the same state directory.
- Shutdown drains accepted operations. CLI commands have configurable time/output limits;
  profile-based create/update/start/restart wait for an HTTP 2xx response from the configured health path.
  HTTP liveness does not verify application credentials.
- Errors use `application/problem+json`: `{"status":409,"code":"deployment_busy","title":"..."}`.
  Invalid inputs return 400, invalid authentication 401, disallowed Host/Origin 403, missing resources
  404, conflicts 409, runtime failures 502, unavailable service/environment 503, and health timeout 504.
  Execution failures appear in the accepted operation rather than changing the original HTTP 202.
- The service does not return raw runtime inspect objects or profile application environment values.
  Known profile secret values are redacted from bounded log responses. Container output may contain
  other sensitive application data; only trusted callers should have the management key.

The dashboard is served from this API's origin; use a same-origin proxy for separate frontend development.
Cross-origin requests and non-loopback Host headers are rejected; there is no wildcard CORS.
The management key stays out of the dashboard, URLs, and browser storage. Short-lived launch
tokens use fragments, never URL queries or backend logs. The API is a local, single-user
administrative boundary, not a remote multi-user control plane.

## Windows executable packaging

The display name is **Local Container Management**. The executable/settings filenames,
internal environment-variable names and existing session-cookie prefix remain `ContainerControl`
for compatibility with installed shortcuts, credentials and settings.

The Windows x64 packaging pipeline embeds the management API, its dependencies, the dashboard,
and Node.js 24.23.0 into `release/ContainerControl.exe`. The executable's Windows manifest requests
`requireAdministrator`; Windows asks for UAC consent on launch. The executable uses the Windows
GUI subsystem, so no backend terminal is shown. It remains a background process, not an Electron
application or Windows service. The frontend remains a browser URL.
Use **Stop backend** in the dashboard to exit; closing the browser does not stop the backend.
General backend diagnostics are written to `backend.log` in the configured data directory,
rotating at 1 MiB with one previous file (`backend.log.1`). Startup errors use a Windows error
dialog. Deployment-related logs are also available inline in the dashboard.

Build on Windows x64:

```powershell
npm.cmd ci
npm.cmd run management:package
```

The build requires the declared development dependencies, including the pinned `node` package's
runtime-install script. That installer creates a hard link inside `node_modules/node`; restrictive
sandboxes may prevent it. The package command must not be used to circumvent a sandbox denial.
The host Node installation is not replaced. SEA generation and the executable use the same pinned
Node runtime. The build downloads that version's public Node.js license text for redistribution
notices; it does not transmit application code or credentials.

The pipeline smoke-tests the embedded assets before adding the elevation manifest, then verifies
the final manifest, SEA resource, and activation fuse. `NODE_OPTIONS` execution-argument injection
is disabled in the executable. Final administrator launch and container access still need verification
in a normal authorized Windows session; source-mode tests cannot establish UAC behavior.

Outputs:

- `release/ContainerControl.exe`: bundled backend and dashboard.
- `release/ContainerControl.settings.json`: external, non-secret startup configuration.
- `release/ContainerControl.exe.sha256`: checksum.
- `release/THIRD-PARTY-NOTICES.txt`: redistribution notices.

For this machine, the generated settings point to the existing repository's
`management.config.json`, `data/management-dashboard` state, and
`data/management/credentials.clixml` credentials, with port **9091**. Existing executable settings
are preserved on rebuild. No credentials or deployment data are embedded in the binary.
The settings file has this shape (replace the example paths with actual paths):

```json
{
  "port": 9091,
  "configFile": "C:\\ContainerControl\\management.config.json",
  "dataDirectory": "C:\\ContainerControlData\\management",
  "credentialsFile": "C:\\ContainerControlData\\credentials.clixml"
}
```

Relative paths are resolved against the settings file's directory, never the launching terminal's
working directory. You can select another external settings file:

```powershell
.\release\ContainerControl.exe --settings 'C:\ContainerControl\ContainerControl.settings.json'
```

Before launching, **stop the existing backend using the same state directory and port**. Do not
delete an active lock to force startup. Double-click the executable, approve UAC with the **same
Windows account** that owns the WSLc environment and encrypted CLIXML credentials. Your default
browser opens the dashboard at `http://127.0.0.1:9091/` and signs in automatically.
Launch the executable again whenever you need a new sign-in link; an already-running compatible
backend opens another authenticated browser tab instead of starting a second instance.
Credential import uses Windows PowerShell and DPAPI; using another
administrator account does not make the original user's saved credentials decryptable.
The executable restores the two saved credential entries (`Management__ApiKey` and `TaskApi__Key`)
without putting them on command lines, and does not change the existing task-app credential.

WSLc, nerdctl, Windows containerd, NAT/CNI, and approved container images remain external prerequisites.
They are not installed or bundled by this build. Administrator consent does not bypass sandbox
restrictions or guarantee runtime access.

The generated executable is **unsigned**: it cannot retain Node.js's original signature after
modification. SmartScreen or enterprise application-control policies may block it. For distribution,
sign the final executable with your approved code-signing certificate and regenerate the checksum.
Deploy it, its external profile configuration, and settings into an administrator-controlled directory.
Do not routinely elevate code or configuration writable by untrusted users. Copying the executable
to another machine requires updating paths, provisioning credentials for that Windows account, and
installing the runtime prerequisites; the machine-specific settings are not a portable installer.
