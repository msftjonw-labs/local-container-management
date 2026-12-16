import { access } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { adoptDeployment, buildProject, createDeployment, deleteImage, deployment, identifier, inspectProject, operation, platform, projectBuild, target, updateDeployment } from "../management/models.ts";
import { lcmVersion } from "../management/capabilities.ts";
import { LcmClient, LcmClientError } from "../mcp/client.ts";
import type { JobKind } from "../mcp/client.ts";
import { createAutoStartHandler, loadMcpSettings } from "../mcp/settings.ts";
import type { LoadedMcpSettings } from "../mcp/settings.ts";
import { registerMcp } from "./registration.ts";

export const help = `LCM ${lcmVersion} - local Linux and Windows container management

Usage: lcm <resource> <action> [name/path] [options]

  frontend launch              Open dashboard only; backend must already be running
  dashboard open               Alias for frontend launch
  backend status|start|restart|stop
  doctor                       Check builders and runtime readiness (--target)
  setup                        Register installed MCP for this user (--register)
  project inspect [path]       Plan a trusted project (default: current directory)
  project build [path]         Build/import images (--id, --target)
  project launch [path]        Build/import then create deployment (--id, --target)
  image list                   Linux and Windows images; optional --platform linux|windows
  image delete <tag/digest>    Unregister and remove image; --platform linux|windows
  deployment list|show <id>
  deployment create <id>       --image <approved-id> --target linux|windows|both
  deployment update <id>       --image <approved-id> and/or --linux-host-port <port>
  deployment start|stop|restart|delete <id> --target linux|windows|both
  container list               --id <deployment> --target linux|windows|both
  container inspect <id/name>  --platform linux|windows (normalized runtime snapshot)
  container start|stop|restart <id/name> --platform linux|windows (managed only)
  container adopt <id/name>    --platform linux|windows --id <new-deployment>
  container logs <deployment>  --platform linux|windows --tail <1-1000>
  job list|show|wait [uuid]     --kind deployment|build (required)
  completion powershell       Print optional PowerShell completion registration

Global options:
  --json                      One versioned JSON result on stdout
  --non-interactive           Never prompt (commands never prompt by default)
  --settings <path>           Override LCM settings file; no secrets on command line
  --dashboard auto|never      Launch policy for deployment operations (default auto)
  --no-wait                   Submit a build/deployment and return its job ID
  --timeout <seconds>         Job/lifecycle wait timeout (default 300, max 7200)
  --help, --version

Project options: --linux-builder, --windows-builder, --linux-dockerfile,
  --windows-dockerfile, --linux-dockerfile-mode auto|existing|generated,
  --windows-dockerfile-mode auto|existing|generated, --linux-port, --windows-port
Setup: --register both|vscode|copilot (default both); run installer first.
Image options: --no-trunc shows full tag/digest values (human output defaults to 48 characters).
JSON always retains full values. Deletion requires a full reference, never a truncated display value.

Mutations require explicit targets. Container IDs/names match exactly, not by prefix.
Adoption registers an existing container without replacing or stopping it.
Container restart uses LCM recreation semantics; writable-layer changes may be lost.
Stop/delete never remove volumes.
Image deletion unregisters the selected platform and removes its unused runtime image without force.
Backend restart reconnects open dashboards; stop requests that their tabs close
(a stopped page remains if blocked by the browser). Containers are unchanged;
accepted backend work is drained. Ctrl+C only stops CLI waiting.
Exit codes: 0 success/accepted, 1 failure, 2 invalid input/configuration,
3 partial success, 4 wait timeout (job continues), 130 cancelled.
`;

const optionTypes = {
  json: { type: "boolean" }, "non-interactive": { type: "boolean" },
  help: { type: "boolean", short: "h" }, version: { type: "boolean" }, "no-trunc": { type: "boolean" },
  settings: { type: "string" }, dashboard: { type: "string" }, "no-wait": { type: "boolean" },
  timeout: { type: "string" }, target: { type: "string" }, platform: { type: "string" },
  id: { type: "string" }, image: { type: "string" }, kind: { type: "string" },
  tail: { type: "string" }, register: { type: "string" }, "linux-host-port": { type: "string" },
  "linux-builder": { type: "string" }, "windows-builder": { type: "string" },
  "linux-dockerfile": { type: "string" }, "windows-dockerfile": { type: "string" },
  "linux-dockerfile-mode": { type: "string" }, "windows-dockerfile-mode": { type: "string" },
  "linux-port": { type: "string" }, "windows-port": { type: "string" }
} as const;

const globalOptions = ["json", "non-interactive", "help", "version", "settings", "dashboard", "timeout"];
const projectOptions = ["target", "linux-builder", "windows-builder", "linux-dockerfile", "windows-dockerfile",
  "linux-dockerfile-mode", "windows-dockerfile-mode", "linux-port", "windows-port"];
const backendInfo = z.object({ instanceId: z.string(), version: z.string(), features: z.array(z.string()) });
const kindSchema = z.enum(["deployment", "build"]);
const containerSelector = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/,
  "Use an exact container name or full container ID.");
const runtimeInventory = z.object({
  runtimes: z.array(z.object({
    platform, available: z.boolean(),
    error: z.object({ code: z.string(), message: z.string() }).optional(),
    containers: z.array(z.object({
      id: z.string().min(1), name: z.string().min(1), platform, image: z.string(),
      running: z.boolean(), state: z.string(), health: z.string().nullable(),
      managed: z.boolean(), deploymentId: identifier.optional(), url: z.string().url().optional()
    }))
  }))
});
const imageInventory = z.object({
  runtimes: z.array(z.object({
    platform, available: z.boolean(),
    error: z.object({ code: z.string(), message: z.string() }).optional(),
    images: z.array(z.object({
      id: z.string(), name: z.string(), tagDigest: z.string(), references: z.array(z.string()),
      status: z.enum(["available", "registered", "in-use", "missing", "unavailable"]),
      target: platform, details: z.string()
    }))
  }))
});
const terminal = new Set(["failed", "partial", "interrupted"]);

class UsageError extends Error {}

export interface CliDependencies {
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch;
  load?: typeof loadMcpSettings;
  start?: (loaded: LoadedMcpSettings) => Promise<void>;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  register?: typeof registerMcp;
}

export interface CliResult {
  schemaVersion: 1;
  ok: boolean;
  command: string;
  data?: unknown;
  error?: { code: string; message: string; job?: unknown };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resultCode(value: unknown): number {
  if (!isRecord(value)) return 0;
  if (value.status === "partial") return 3;
  if (typeof value.status === "string" && terminal.has(value.status)) return 1;
  if (value.ready === false || value.available === false || value.containerError) return 1;
  if (Array.isArray(value.runtimes) && value.runtimes.some((entry) => isRecord(entry) && entry.available === false)) return 1;
  return 0;
}

export async function executeCli(
  args: string[], signal: AbortSignal, dependencies: CliDependencies = {}
): Promise<{ result: CliResult; exitCode: number }> {
  let command = "lcm";
  let deadline: AbortSignal | undefined;
  let inputValidated = false;
  const finish = (data: unknown, exitCode = resultCode(data)) => ({
    result: { schemaVersion: 1 as const, ok: exitCode === 0, command, data }, exitCode
  });
  try {
    signal.throwIfAborted();
    let parsed: ReturnType<typeof parseArgs<{ options: typeof optionTypes; allowPositionals: true; tokens: true }>>;
    try { parsed = parseArgs({ args, options: optionTypes, allowPositionals: true, tokens: true }); }
    catch { throw new UsageError("Invalid arguments. Run lcm --help for supported commands and options."); }
    const { values, positionals } = parsed;
    const seen = new Set<string>();
    for (const token of parsed.tokens) {
      if (token.kind !== "option") continue;
      if (seen.has(token.name)) throw new UsageError(`Option --${token.name} must not be repeated.`);
      seen.add(token.name);
    }
    const [resource, action, operand, ...extra] = positionals;
    if (values.version) return finish({ version: lcmVersion });
    if (values.help || !resource) return finish({ help });
    command = [resource, action].filter(Boolean).join(" ");
    const dashboard = z.enum(["auto", "never"]).parse(values.dashboard ?? "auto");
    const seconds = z.coerce.number().int().min(1).max(7200).parse(values.timeout ?? "300");
    const waiting = AbortSignal.any([signal, AbortSignal.timeout(seconds * 1000)]);
    deadline = waiting;
    const sleep = dependencies.sleep ?? ((ms, waiting) => delay(ms, undefined, { signal: waiting }));
    let allowed: string[] = [];
    let operands = 1;
    if (resource === "doctor") { allowed = ["target"]; operands = -1; }
    else if (resource === "setup") { allowed = ["register"]; operands = -1; }
    else if (resource === "project" && ["inspect", "build", "launch"].includes(action ?? "")) {
      allowed = [...projectOptions, ...(action === "inspect" ? [] : ["id", "no-wait"])];
      if (action === "launch" && values["no-wait"]) throw new UsageError("project launch must wait for the build; use project build --no-wait then deployment create for asynchronous workflows.");
    } else if (resource === "frontend" && action === "launch") operands = 0;
    else if (resource === "backend" && ["start", "restart", "stop", "status"].includes(action ?? "")) operands = 0;
    else if (resource === "dashboard" && action === "open") operands = 0;
    else if (resource === "image" && action === "list") { allowed = ["platform", "no-trunc"]; operands = 0; }
    else if (resource === "image" && action === "delete") allowed = ["platform", "no-trunc"];
    else if (resource === "container" && action === "list") { allowed = ["id", "target"]; operands = 0; }
    else if (resource === "container" && action === "logs") allowed = ["platform", "tail"];
    else if (resource === "container" && action === "inspect") allowed = ["platform"];
    else if (resource === "container" && action === "adopt") allowed = ["platform", "id"];
    else if (resource === "container" && ["start", "stop", "restart"].includes(action ?? "")) allowed = ["platform", "no-wait"];
    else if (resource === "deployment" && action === "list") operands = 0;
    else if (resource === "deployment" && action === "show") allowed = [];
    else if (resource === "deployment" && ["create", "update", "start", "stop", "restart", "delete"].includes(action ?? "")) {
      allowed = ["target", "no-wait", ...(["create", "update"].includes(action!) ? ["image", "linux-host-port"] : [])];
    } else if (resource === "job" && ["list", "show", "wait"].includes(action ?? "")) {
      allowed = ["kind"]; operands = action === "list" ? 0 : 1;
    } else if (resource === "completion" && action === "powershell") operands = 0;
    else throw new UsageError("Unknown command. Run lcm --help.");
    const accepted = new Set([...globalOptions, ...allowed]);
    if (Object.keys(values).some((key) => !accepted.has(key))) throw new UsageError(`Unsupported option for ${command}. Run lcm --help.`);
    if (extra.length || (operands === -1 ? positionals.length !== 1 : operands === 0 ? operand !== undefined :
      resource !== "project" && operand === undefined)) throw new UsageError(`Wrong number of arguments for ${command}. Run lcm --help.`);
    if (resource === "completion") {
      return finish({ script: `Register-ArgumentCompleter -Native -CommandName lcm,lcm.cmd -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $words = @('frontend','backend','doctor','setup','project','image','deployment','container','job','dashboard','completion',
    'start','stop','restart','status','inspect','build','launch','list','show','wait','create','update','delete','logs','open','adopt',
    '--json','--non-interactive','--settings','--dashboard','--no-wait','--no-trunc','--timeout','--target','--platform','--image','--id','--kind')
  $words | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
  }
}` });
    }

    // Validate all mutation inputs before loading credentials, starting the backend or sending a request.
    const registration = resource === "setup" ? z.enum(["both", "vscode", "copilot"]).parse(values.register ?? "both") : undefined;
    const id = (resource === "deployment" && action !== "list") || (resource === "container" && action === "logs")
      ? identifier.parse(operand) : undefined;
    const selected = values.target === undefined ? undefined : target.parse(values.target);
    const os = values.platform === undefined ? undefined : platform.parse(values.platform);
    const jobKind = resource === "job" ? kindSchema.parse(values.kind) : undefined;
    const jobId = resource === "job" && action !== "list" ? z.uuid().parse(operand) : undefined;
    const filterId = values.id && resource === "container" && action === "list" ? identifier.parse(values.id) : undefined;
    const adoptionId = resource === "container" && action === "adopt" ? identifier.parse(values.id) : undefined;
    const selector = resource === "container" && action !== "list" && action !== "logs"
      ? containerSelector.parse(operand) : undefined;
    const count = resource === "container" && action === "logs"
      ? z.coerce.number().int().min(1).max(1000).parse(values.tail ?? "100") : undefined;
    if (resource === "container" && action !== "list" && !os) throw new UsageError(`container ${action} requires --platform linux|windows.`);
    const buildInput: Record<string, unknown> = {
      projectDirectory: resolve(operand ?? "."), target: selected ?? "both"
    };
    for (const name of ["linux", "windows"] as const) {
      const options = {
        builder: values[`${name}-builder`], dockerfile: values[`${name}-dockerfile`],
        dockerfileMode: values[`${name}-dockerfile-mode`],
        containerPort: values[`${name}-port`] === undefined ? undefined : Number(values[`${name}-port`])
      };
      if (Object.values(options).some((value) => value !== undefined)) buildInput[name] = options;
    }
    let input: unknown;
    if (resource === "image" && action === "delete") {
      input = deleteImage.parse({ image: operand, platform: os });
    }
    if (resource === "project") {
      if (action !== "inspect" && !selected) throw new UsageError("Builds and launches require --target linux|windows|both.");
      input = action === "inspect" ? inspectProject.parse(buildInput)
        : buildProject.parse({ ...buildInput, id: values.id });
    }
    if (resource === "deployment" && !["list", "show"].includes(action!)) {
      if (!selected) throw new UsageError("Deployment mutations require --target linux|windows|both.");
      if (action === "create" || action === "update") {
        const settings = { target: selected, profile: values.image,
          linuxHostPort: values["linux-host-port"] === undefined ? undefined : Number(values["linux-host-port"]) };
        input = action === "create" ? createDeployment.parse({ ...settings, id }) : updateDeployment.parse(settings);
      } else input = { target: selected };
    }
    inputValidated = true;
    const env: NodeJS.ProcessEnv = { ...(dependencies.env ?? process.env),
      ...(values.settings ? { LCM__Settings: resolve(values.settings) } : {}) };
    const saved = await (dependencies.load ?? loadMcpSettings)(env).catch((error: unknown) => {
      throw new LcmClientError("invalid_configuration", error instanceof Error ? error.message : "Cannot load LCM settings.");
    });
    const loaded = { ...saved, config: { ...saved.config, waitTimeoutMs: seconds * 1000 } };
    const fetcher = dependencies.fetcher ?? fetch;
    const start = async () => {
      waiting.throwIfAborted();
      let bootstrap: () => Promise<void>;
      try {
        const overrideStart = dependencies.start;
        bootstrap = overrideStart ? () => overrideStart(loaded)
          : createAutoStartHandler(loaded, env, undefined, waiting);
      } catch {
        throw new UsageError("Invalid backend auto-start configuration. Check LCM__AutoStart, StartupTimeoutMs, StartupPollIntervalMs and ExecutablePath.");
      }
      try { await bootstrap(); }
      catch (error) {
        if (waiting.aborted) throw error;
        throw new LcmClientError("backend_start_failed", error instanceof Error ? error.message : "The backend could not be started.");
      }
    };
    // CLI deliberately uses no request retry/bootstrap: an ambiguous mutation must never be resubmitted.
    const client = new LcmClient(loaded.config, fetcher, undefined, {
      Origin: loaded.config.baseUrl, "X-LCM-Dashboard": dashboard
    });
    const request = (path: string, method = "GET", data?: unknown) => client.request(path, waiting, method, data);
    const probe = async () => {
      let response: Response;
      try {
        response = await fetcher(`${loaded.config.baseUrl}/v1/backend`, {
          headers: { "X-Api-Key": loaded.config.apiKey }, redirect: "error",
          signal: AbortSignal.any([waiting, AbortSignal.timeout(5000)])
        });
      } catch (error) {
        if (error instanceof TypeError && isRecord(error.cause) && error.cause.code === "ECONNREFUSED") return undefined;
        throw new LcmClientError("backend_unreachable", "Cannot reach LCM. Check the URL, loopback/proxy policy and backend availability.");
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new LcmClientError("backend_unavailable", `Backend returned HTTP ${response.status}; check credentials and listener.`);
      }
      return backendInfo.parse(await response.json());
    };
    const waitForBackend = async (previous?: string, stopped = false) => {
      while (true) {
        waiting.throwIfAborted();
        const current = await probe();
        if (stopped ? !current : current && current.instanceId !== previous) return current;
        await sleep(250, waiting);
      }
    };
    if (resource === "setup") {
      if (!loaded.settingsPath) throw new UsageError("Setup needs an installed settings file. Run management:install first.");
      const directory = dirname(resolve(loaded.settingsPath));
      for (const name of ["node.exe", "mcp.cjs", "LCMCredentials.exe", "LocalContainerManagement.exe"]) {
        await access(join(directory, name));
      }
      const registrations: string[] = [];
      const register = dependencies.register ?? registerMcp;
      if (registration !== "copilot") {
        if (!env.APPDATA) throw new UsageError("APPDATA is required for VS Code user registration.");
        await register(join(env.APPDATA, "Code", "User", "mcp.json"), "vscode", directory);
        registrations.push("vscode");
      }
      if (registration !== "vscode") {
        if (!env.USERPROFILE) throw new UsageError("USERPROFILE is required for Copilot user registration.");
        await register(join(env.USERPROFILE, ".copilot", "mcp-config.json"), "copilot", directory);
        registrations.push("copilot");
      }
      return finish({ directory, registrations, message: "Restart/trust the user-level LCM server. Host sandbox permissions still apply." });
    }
    if (["backend", "frontend", "dashboard"].includes(resource)) {
      const current = await probe();
      if (resource !== "backend") {
        if (!current) throw new LcmClientError("backend_not_running", "The backend is not running. Run lcm backend start before lcm frontend launch.");
        await request("/v1/browser", "POST");
        return finish({ status: "running", version: current.version, dashboardOpened: true, backendUnchanged: true, containersUnchanged: true });
      }
      const verb = action;
      if (verb === "status") return finish({ available: !!current, ...(current ?? {}) });
      if (verb === "stop") {
        if (!current) return finish({ status: "stopped", containersUnchanged: true });
        await request("/v1/backend/stop", "POST");
        await waitForBackend(undefined, true);
        return finish({ status: "stopped", containersUnchanged: true });
      }
      if (!current) await start();
      else if (verb === "restart") {
        await request("/v1/backend/restart", "POST");
        await waitForBackend(current.instanceId);
      }
      const running = await waitForBackend();
      return finish({ status: "running", version: running?.version,
        dashboardOpened: false, containersUnchanged: true });
    }
    await start();
    if (resource === "doctor") return finish(await request(`/v1/build-environment?target=${selected ?? "both"}`));
    if (resource === "image") {
      const backend = backendInfo.parse(await request("/v1/backend"));
      if (!backend.features.includes("image-management")) throw new LcmClientError("backend_upgrade_required",
        "This backend does not support the simplified image commands. Stop the old backend and start the updated executable.");
      return finish(action === "delete" ? await request("/v1/images", "DELETE", input)
        : imageInventory.parse(await request(`/v1/image-inventory?target=${os ?? "both"}`)));
    }
    const waitForJob = async (kind: JobKind, job: unknown) => {
      const initial = kind === "deployment" ? operation.parse(job) : projectBuild.parse(job);
      return values["no-wait"] ? initial : client.wait(kind, initial, signal);
    };
    if (resource === "container") {
      if (action === "list") return finish(await request(
        `${filterId ? `/v1/deployments/${filterId}/containers` : "/v1/containers"}?target=${selected ?? "both"}`));
      if (action === "logs") return finish(await request(`/v1/deployments/${id}/logs?platform=${os}&tail=${count}`));
      const inventory = runtimeInventory.parse(await request(`/v1/containers?target=${os}`));
      const runtime = inventory.runtimes.find((entry) => entry.platform === os);
      if (!runtime) throw new LcmClientError("runtime_output_invalid", "The backend did not return the selected platform's inventory.");
      if (!runtime.available) throw new LcmClientError(runtime.error?.code ?? "runtime_unavailable",
        runtime.error?.message ?? "The selected container runtime is unavailable; check backend runtime diagnostics.");
      const matches = runtime.containers.filter((entry) => entry.platform === os && (entry.id === selector || entry.name === selector));
      if (!matches.length) throw new LcmClientError("container_not_found", "No container exactly matches that ID/name on the selected platform. Use lcm container list to find its full ID or exact name.");
      if (matches.length !== 1) throw new LcmClientError("container_ambiguous", "That value matches more than one container ID/name. Use an unambiguous exact name or full ID.");
      const container = matches[0]!;
      if (action === "inspect") return finish(container);
      if (action === "adopt") {
        if (container.managed) throw new LcmClientError("container_already_managed", "This container is already managed by LCM; adoption is unnecessary.");
        const adoption = adoptDeployment.parse({ id: adoptionId, platform: os, containerId: container.id });
        return finish(deployment.parse(await request("/v1/deployments/adopt", "POST", adoption)));
      }
      if (!container.managed || !container.deploymentId) throw new LcmClientError("container_not_managed",
        "LCM will not change this unmanaged container. Explicitly adopt it with lcm container adopt <id/name> --platform <platform> --id <new-deployment> first.");
      const backend = backendInfo.parse(await request("/v1/backend"));
      if (!backend.features.includes("container-identity-actions")) throw new LcmClientError("backend_upgrade_required",
        "This backend cannot safely target an exact container identity. Stop the old backend and start the updated executable before using container lifecycle commands.");
      await requireDashboardPolicy(backend);
      return finish(await waitForJob("deployment", await request(
        `/v1/deployments/${container.deploymentId}/${action}`, "POST", { target: os, expectedContainerId: container.id })));
    }
    if (resource === "job") {
      if (action === "list") return finish(await request(jobKind === "build" ? "/v1/builds" : "/v1/operations"));
      const job = await client.getJob(jobKind!, jobId!, waiting);
      return finish(action === "wait" ? await client.wait(jobKind!, job, signal) : job);
    }
    if (resource === "project") {
      if (action === "launch") await requireDashboardPolicy();
      await client.requireBuildCapabilities(waiting);
      if (action === "inspect") return finish(await request("/v1/projects/inspect", "POST", input));
      const build = await waitForJob("build", await request("/v1/builds", "POST", input));
      if (action !== "launch" || build.status !== "succeeded") return finish(build);
      return finish(await waitForJob("deployment", await request("/v1/deployments", "POST",
        createDeployment.parse({ id: values.id, profile: values.id, target: selected }))));
    }
    if (action === "list") return finish(await request("/v1/deployments"));
    if (action === "show") return finish(await request(`/v1/deployments/${id}`));
    await requireDashboardPolicy();
    const path = `/v1/deployments/${id}`;
    const job = action === "create" ? await request("/v1/deployments", "POST", input)
      : action === "update" ? await request(path, "PATCH", input)
      : action === "delete" ? await request(`${path}?target=${selected}`, "DELETE")
      : await request(`${path}/${action}`, "POST", input);
    return finish(await waitForJob("deployment", job));

    async function requireDashboardPolicy(backend?: z.infer<typeof backendInfo>) {
      if (dashboard !== "never") return;
      const info = backend ?? backendInfo.parse(await request("/v1/backend"));
      if (!info.features.includes("cli-dashboard-policy")) throw new LcmClientError(
        "backend_upgrade_required", "This backend cannot suppress action-triggered dashboards. Update/relaunch LCM before using --dashboard never.");
    }
  } catch (error) {
    const cancelled = signal.aborted;
    const invalid = error instanceof UsageError || (error instanceof z.ZodError && !inputValidated);
    const code = cancelled ? "cancelled" : deadline?.aborted ? "wait_timeout" : error instanceof LcmClientError ? error.code
      : invalid ? "invalid_input" : error instanceof z.ZodError ? "invalid_response"
      : error instanceof DOMException && error.name === "TimeoutError" ? "wait_timeout" : "cli_failed";
    const job = error instanceof LcmClientError ? error.job : undefined;
    const resume = job ? ` Resume with lcm job wait ${job.id} --kind ${"imageId" in job ? "build" : "deployment"}.` : "";
    const message = cancelled ? `Stopped waiting. Backend work is not cancelled; inspect job history before retrying.${resume}`
      : code === "wait_timeout" ? `Stopped waiting. Backend work is not cancelled; inspect job history/backend status before retrying.${resume}`
      : error instanceof z.ZodError ? error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")
      : error instanceof UsageError || error instanceof LcmClientError ? error.message
      : error instanceof Error && "code" in error && ["EACCES", "EPERM", "ENOENT"].includes(String(error.code))
        ? `Cannot access ${"path" in error ? String(error.path) : "an installation file"} (${String(error.code)}). Check installation and host sandbox permissions.`
      : "LCM could not complete the command. Check installation/settings permissions and backend diagnostics.";
    return {
      result: { schemaVersion: 1, ok: false, command, error: {
        code, message, ...(error instanceof LcmClientError && error.job ? { job: error.job } : {})
      } },
      exitCode: cancelled || code === "cancelled" ? 130 : code === "wait_timeout" ? 4 : invalid || code === "invalid_configuration" ? 2 : 1
    };
  }
}

export function formatCli(result: CliResult, options: { noTrunc?: boolean } = {}): string {
  if (result.error) {
    const job = result.error.job;
    return `${result.error.code}: ${result.error.message}${isRecord(job) ? `\nJob ID: ${job.id}` : ""}`;
  }
  const data = result.data;
  const imageReference = (value: unknown) => typeof value === "string" && !options.noTrunc && value.length > 48
    ? `${value.slice(0, 45)}...` : value;
  if (isRecord(data) && typeof data.help === "string") return data.help;
  if (isRecord(data) && typeof data.script === "string") return data.script;
  if (isRecord(data) && typeof data.version === "string" && result.command === "lcm") return data.version;
  if (isRecord(data) && typeof data.text === "string") {
    const management = Array.isArray(data.management) ? data.management.filter(isRecord)
      .map((entry) => `[${entry.timestamp ?? ""} ${entry.level ?? ""}] ${entry.message ?? ""}`).join("\n") : "";
    return [management, data.text, data.containerError ? `Container logs unavailable: ${JSON.stringify(data.containerError)}` : ""]
      .filter(Boolean).join("\n");
  }
  if (result.command === "image list" && isRecord(data) && Array.isArray(data.runtimes)) {
    const runtimes = data.runtimes.filter(isRecord);
    const images = runtimes.flatMap((runtime) => Array.isArray(runtime.images) ? runtime.images.filter(isRecord) : [])
      .map((image) => ({
        name: image.name, tagDigest: image.tagDigest, status: image.status, target: image.target,
        displayName: typeof image.name === "string"
          ? image.name.replace(/^(?:(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\/)?local-container-management\//, "")
          : image.name
      }));
    const rows = images.map((image) => ({
      name: images.some((other) => other.target === image.target && other.name !== image.name && other.displayName === image.displayName)
        ? image.name : image.displayName,
      "tag/digest": imageReference(image.tagDigest), status: image.status, target: image.target
    }));
    return [table(rows, ["name", "tag/digest", "status", "target"]),
      ...runtimes.filter((runtime) => !runtime.available).map((runtime) => `${runtime.platform}: unavailable ${JSON.stringify(runtime.error)}`)].join("\n");
  }
  if (result.command === "image delete" && isRecord(data)) {
    return JSON.stringify({ ...data, image: imageReference(data.image), imageId: imageReference(data.imageId) }, null, 2);
  }
  if (isRecord(data) && Array.isArray(data.runtimes)) {
    return data.runtimes.filter(isRecord).map((runtime) => {
      const heading = `${runtime.platform}: ${runtime.available ? "available" : "unavailable"}`;
      if (!runtime.available) return `${heading}\n${JSON.stringify(runtime.error)}`;
      const rows = Array.isArray(runtime.containers) ? runtime.containers.filter(isRecord).map((container) => ({
        id: container.id, name: container.name, status: container.state, image: container.image, url: container.url ?? "",
        deployment: container.deploymentId ?? ""
      })) : [];
      return `${heading}\n${table(rows, ["id", "name", "status", "image", "url", "deployment"])}`;
    }).join("\n\n");
  }
  if (isRecord(data) && Array.isArray(data.approved)) {
    return `Approved images\n${formatCli({ ...result, data: data.approved })}${isRecord(data.runtime) && Array.isArray(data.runtime.images)
      ? `\n\nRuntime images\n${data.runtime.images.join("\n") || "No results."}` : ""}`;
  }
  if (isRecord(data) && data.containersUnchanged === true) {
    if (data.backendUnchanged) return "Dashboard opened. Backend and containers unchanged.";
    return `Backend ${data.status}.${data.dashboardOpened ? " Dashboard opened." : ""} Containers unchanged.`;
  }
  if (isRecord(data) && result.command === "backend status") {
    return data.available ? `Backend running (${data.version}, instance ${data.instanceId}).` : "Backend stopped.";
  }
  if (Array.isArray(data)) {
    const rows = data.filter(isRecord).map((entry) => ({
      id: entry.id ?? entry.name ?? "",
      status: entry.status ?? (isRecord(entry.instances) ? Object.keys(entry.instances).join(", ") : ""),
      target: entry.target ?? (Array.isArray(entry.platforms) ? entry.platforms.join(", ") : ""),
      detail: entry.imageId ?? entry.deploymentId ?? entry.description ?? ""
    }));
    return table(rows, ["id", "status", "target", "detail"]);
  }
  return JSON.stringify(data, null, 2);
}

function table(rows: Record<string, unknown>[], keys: string[]): string {
  if (!rows.length) return "No results.";
  const widths = keys.map((key) => Math.min(64, Math.max(key.length, ...rows.map((row) => String(row[key] ?? "").length))));
  return [keys.map((key, index) => key.toUpperCase().padEnd(widths[index]!)).join("  "),
    ...rows.map((row) => keys.map((key, index) => String(row[key] ?? "").padEnd(widths[index]!)).join("  "))].join("\n");
}
