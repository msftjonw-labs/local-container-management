import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { ManagementError } from "./models.ts";
import type { Configuration, Instance, Platform, RuntimeProfile } from "./models.ts";

export interface Command {
  executable: "wslc" | "nerdctl" | "docker";
  args: string[];
  env?: NodeJS.ProcessEnv;
}
export type Runner = (command: Command) => Promise<{ stdout: string; stderr: string }>;

function commandFailureMessage(command: Command, code: string): string {
  const reason = code === "runtime_not_found" ? `${command.executable} was not found on the backend account's PATH.`
    : code === "runtime_access_denied" ? `${command.executable} access was denied; check the backend account and required Windows/container permissions.`
    : code === "runtime_timeout" ? `${command.executable} exceeded the configured command timeout.`
    : code === "runtime_output_limit" ? `${command.executable} exceeded the bounded diagnostic output limit.`
    : `${command.executable} could not complete the runtime request.`;
  if (command.executable === "wslc") {
    const index = command.args.indexOf("--session");
    const session = index >= 0 ? command.args[index + 1] : undefined;
    const selection = session && /^[a-z][a-z0-9-]{0,39}$/.test(session) ? ` The configured WSLc session is '${session}'; verify it exists and is reachable under the backend's Windows account.` : "";
    return `${reason} Check WSL 2.9.3 or later (wsl --version), wslc installation/help (wslc --help), and WSL service/session connectivity.${selection} Re-run the same inventory under that account. BuildKit compilation is separate from WSLc image import and container execution.`;
  }
  if (command.executable === "nerdctl") return `${reason} Check nerdctl installation, the containerd service/named pipe, configured namespace and backend account permissions. A reachable container runtime does not establish BuildKit builder availability.`;
  return `${reason} Check Docker CLI with Buildx, docker buildx ls, and connectivity to the configured builder endpoints. Builder endpoints and raw CLI output are not included because they may contain credentials.`;
}

export function commandRunner(timeout: number): Runner {
  return (command) => new Promise((resolve, reject) => {
    execFile(command.executable, command.args, {
      shell: false, windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024,
      env: command.env ?? process.env, encoding: "utf8"
    }, (error, stdout, stderr) => {
      if (error) {
        // Arguments and CLI output can contain application secrets; do not log the child-process error.
        const denied = error.code === "EACCES" || error.code === "EPERM" ||
          /E_ACCESSDENIED|access is denied|permission denied/i.test(stderr);
        const code = error.killed ? "runtime_timeout"
          : denied ? "runtime_access_denied"
          : error.code === "ENOENT" ? "runtime_not_found"
          : error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "runtime_output_limit"
          : "runtime_command_failed";
        console.error(`${command.executable} ${command.args.includes("run") ? "run" : "command"} failed (${code}).`);
        reject(new ManagementError(502, code, commandFailureMessage(command, code)));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

const row = z.object({ ID: z.string().min(1), Names: z.string().min(1) });
const inspected = z.object({
  Id: z.string().min(1),
  Name: z.string(),
  Config: z.object({ Image: z.string(), Labels: z.record(z.string(), z.string()).nullish() }),
  State: z.object({
    Running: z.boolean(),
    Status: z.string().optional(),
    Health: z.object({ Status: z.string() }).nullish()
  }),
  NetworkSettings: z.object({
    Networks: z.record(z.string(), z.object({ IPAddress: z.string().optional() })).nullish()
  }).optional()
});
export interface ContainerView {
  id: string;
  name: string;
  platform: Platform;
  image: string;
  running: boolean;
  state: string;
  health: string | null;
  managed: boolean;
  deploymentId?: string;
  url?: string;
}
export interface Runtime {
  probe?(platform: Platform): Promise<void>;
  images(platform: Platform): Promise<string[]>;
  validate(platform: Platform, instance: Instance): Promise<string | void>;
  list(platform: Platform, managerId: string): Promise<ContainerView[]>;
  inspect(platform: Platform, name: string, managerId: string): Promise<ContainerView | undefined>;
  create(platform: Platform, managerId: string, deploymentId: string, instance: Instance): Promise<void>;
  remove(platform: Platform, managerId: string, deploymentId: string): Promise<void>;
  start(platform: Platform, managerId: string, deploymentId: string): Promise<void>;
  stop(platform: Platform, managerId: string, deploymentId: string): Promise<void>;
  ready(platform: Platform, managerId: string, deploymentId: string, instance: Instance): Promise<string | undefined>;
  address(platform: Platform, managerId: string, deploymentId: string, instance: Instance): Promise<string | undefined>;
  logs(platform: Platform, managerId: string, deploymentId: string, tail: number, instance?: Instance): Promise<string>;
}
const ownerLabel = "io.cross-platform.management";
const deploymentLabel = "io.cross-platform.deployment";
export function containerName(managerId: string, deploymentId: string, platform: Platform): string {
  return `cpa-${managerId}-${deploymentId}-${platform}`;
}

export class CliRuntime implements Runtime {
  private readonly config: Configuration;
  private readonly run: Runner;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly probeRun: Runner;

  constructor(
    config: Configuration,
    run: Runner,
    environment: NodeJS.ProcessEnv = process.env,
    probeRun: Runner = run
  ) {
    this.config = config;
    this.run = run;
    this.environment = environment;
    this.probeRun = probeRun;
  }

  private async command(platform: Platform, args: string[], env?: NodeJS.ProcessEnv, run = this.run) {
    const prefix = platform === "windows"
      ? ["--namespace", this.config.namespace]
      : this.config.wslcSession ? ["--session", this.config.wslcSession] : [];
    const command: Command = { executable: platform === "linux" ? "wslc" : "nerdctl", args: [...prefix, ...args], env };
    try { return await run(command); }
    catch (error) {
      if (!(error instanceof ManagementError && error.code.startsWith("runtime_"))) throw error;
      throw new ManagementError(error.status, error.code, commandFailureMessage(command, error.code));
    }
  }

  async probe(platform: Platform): Promise<void> {
    await this.command(platform, ["images", "--format", "json"], undefined, this.probeRun);
  }

  profile(platform: Platform, instance: Instance): RuntimeProfile {
    const profile = instance.profile ? this.config.profiles[instance.profile]?.[platform] : undefined;
    if (!profile) throw new ManagementError(400, "unsupported_profile", `Container images entry '${instance.profile}' is unavailable for ${platform}.`);
    return profile;
  }

  async images(platform: Platform): Promise<string[]> {
    const { stdout } = await this.command(platform, ["images", "--format", "json"]);
    const schema = z.object({ Repository: z.string(), Tag: z.string() });
    const text = stdout.replace(/^\uFEFF/, "").trim();
    const rows = !text ? [] : text.startsWith("[") ? this.parse(text, z.array(schema))
      : text.split(/\r?\n/).map((line) => this.parse(line, schema));
    return [...new Set(rows.filter((item) => item.Repository !== "<none>" && item.Tag !== "<none>")
      .map((item) => `${item.Repository}:${item.Tag}`))].sort();
  }

  async load(platform: Platform, archive: string): Promise<void> {
    await this.command(platform, ["load", "--input", archive]);
  }

  async validate(platform: Platform, instance: Instance): Promise<string | void> {
    if (instance.custom) {
      const custom = instance.custom;
      if (!custom.resolvedImage && custom.pull) await this.command(platform, ["pull", "--quiet", custom.image]);
      const { stdout } = await this.command(platform, ["image", "inspect", custom.resolvedImage ?? custom.image]);
      const schema = z.object({ Id: z.string().regex(/^sha256:[a-f0-9]{64}$/), Os: z.string(), Architecture: z.string() });
      const result = this.parse(stdout, z.union([schema, z.array(schema).length(1)]));
      const metadata = Array.isArray(result) ? result[0]! : result;
      if (metadata.Os !== platform || metadata.Architecture !== "amd64") {
        throw new ManagementError(400, "incompatible_image", `Select a ${platform}/amd64 image for ${platform}.`);
      }
      return metadata.Id;
    }
    const profile = this.profile(platform, instance);
    for (const [key, reference] of Object.entries(profile.environment)) {
      if (!this.environment[reference]?.trim()) {
        throw new ManagementError(503, "missing_environment", `Required service environment variable '${reference}' is not set.`);
      }
      if (key === "PORT" || key === "Storage__Directory") {
        throw new ManagementError(400, "reserved_environment", `${key} is controlled by the management service.`);
      }
    }
    // Updates must not remove a working container before checking its replacement image.
    await this.command(platform, ["image", "inspect", profile.image]);
  }

  private parse<T>(output: string, schema: z.ZodType<T>): T {
    try {
      return schema.parse(JSON.parse(output));
    } catch {
      throw new ManagementError(502, "runtime_output_invalid", "The runtime returned an unsupported JSON response.");
    }
  }

  private async names(platform: Platform): Promise<z.infer<typeof row>[]> {
    const { stdout } = await this.command(platform, ["ps", "--all", "--no-trunc", "--format", "json"]);
    const text = stdout.replace(/^\uFEFF/, "").trim();
    if (!text) return [];
    if (text.startsWith("[")) return this.parse(text, z.array(row));
    return text.split(/\r?\n/).map((line) => this.parse(line, row));
  }

  private async details(platform: Platform, name: string, managerId: string): Promise<ContainerView> {
    const { stdout } = await this.command(platform, ["inspect", "--type", "container", name]);
    const [value] = this.parse(stdout, z.array(inspected).length(1));
    if (!value) throw new ManagementError(502, "runtime_output_invalid", "Container inspection was empty.");
    const labels = value.Config.Labels;
    const managed = labels?.[ownerLabel] === managerId;
    return {
      id: value.Id, name: value.Name.replace(/^\//, ""), platform, image: value.Config.Image,
      running: value.State.Running,
      state: value.State.Status || (value.State.Running ? "running" : "stopped"),
      health: value.State.Health?.Status ?? null, managed,
      ...(managed && labels?.[deploymentLabel] ? { deploymentId: labels[deploymentLabel] } : {})
    };
  }

  async list(platform: Platform, managerId: string): Promise<ContainerView[]> {
    const containers = await this.names(platform);
    const result: ContainerView[] = [];
    for (const item of containers) result.push(await this.details(platform, item.ID, managerId));
    return result;
  }

  async inspect(platform: Platform, name: string, managerId: string): Promise<ContainerView | undefined> {
    const containers = await this.names(platform);
    if (!containers.some((item) => item.Names.replace(/^\//, "") === name)) return undefined;
    return this.details(platform, name, managerId);
  }

  private async owned(platform: Platform, managerId: string, deploymentId: string): Promise<ContainerView | undefined> {
    const name = containerName(managerId, deploymentId, platform);
    const existing = await this.inspect(platform, name, managerId);
    if (existing && (!existing.managed || existing.deploymentId !== deploymentId)) {
      throw new ManagementError(409, "ownership_conflict", `Container '${name}' is not owned by this deployment.`);
    }
    return existing;
  }

  async create(platform: Platform, managerId: string, deploymentId: string, instance: Instance): Promise<void> {
    if (await this.owned(platform, managerId, deploymentId)) {
      throw new ManagementError(409, "container_exists", "Container already exists; use update or restart to recreate it.");
    }
    const name = containerName(managerId, deploymentId, platform);
    if (instance.custom) {
      const custom = instance.custom;
      const args = ["run", "--detach", "--pull", "never", "--name", name,
        "--label", `${ownerLabel}=${managerId}`, "--label", `${deploymentLabel}=${deploymentId}`];
      for (const [key, value] of Object.entries(custom.environment)) {
        args.push("--env", `${key}=${value}`);
      }
      if (platform === "windows") args.push("--isolation", "hyperv", "--network", "nat");
      else if (instance.hostPort && custom.containerPort) {
        args.push("--publish", `127.0.0.1:${instance.hostPort}:${custom.containerPort}`);
      }
      args.push(custom.resolvedImage ?? custom.image);
      await this.command(platform, args);
      return;
    }
    const profile = this.profile(platform, instance);
    const dataPath = platform === "linux" ? "/data" : "C:\\data";
    const args = ["run", "--detach", "--pull", "never", "--name", name,
      "--label", `${ownerLabel}=${managerId}`, "--label", `${deploymentLabel}=${deploymentId}`,
      "--restart", "always", "--volume", `${name}-data:${dataPath}`,
      "--env", `PORT=${profile.containerPort}`, "--env", `Storage__Directory=${dataPath}`];
    const env = { ...this.environment };
    for (const [key, reference] of Object.entries(profile.environment)) {
      const value = this.environment[reference];
      if (!value?.trim()) throw new ManagementError(503, "missing_environment", `Required service environment variable '${reference}' is not set.`);
      if (key === "PORT" || key === "Storage__Directory") {
        throw new ManagementError(400, "reserved_environment", `${key} is controlled by the management service.`);
      }
      env[key] = value;
      args.push("--env", key);
    }
    if (platform === "linux") {
      if (!instance.hostPort) throw new ManagementError(400, "missing_port", "A Linux host port is required.");
      args.push("--publish", `127.0.0.1:${instance.hostPort}:${profile.containerPort}`);
    } else {
      args.push("--isolation", "hyperv", "--network", "nat");
    }
    args.push(profile.image);
    await this.command(platform, args, env);
  }

  async remove(platform: Platform, managerId: string, deploymentId: string): Promise<void> {
    const existing = await this.owned(platform, managerId, deploymentId);
    if (!existing) return;
    if (existing.running) await this.command(platform, ["stop", existing.name]);
    await this.command(platform, ["rm", existing.name]);
  }

  async start(platform: Platform, managerId: string, deploymentId: string): Promise<void> {
    const existing = await this.owned(platform, managerId, deploymentId);
    if (!existing) throw new ManagementError(404, "container_missing", "Container is missing; use restart to recreate it.");
    if (!existing.running) await this.command(platform, ["start", existing.name]);
  }

  async stop(platform: Platform, managerId: string, deploymentId: string): Promise<void> {
    const existing = await this.owned(platform, managerId, deploymentId);
    if (existing?.running) await this.command(platform, ["stop", existing.name]);
  }

  async ready(platform: Platform, managerId: string, deploymentId: string, instance: Instance): Promise<string | undefined> {
    if (instance.custom) return this.address(platform, managerId, deploymentId, instance);
    const profile = this.profile(platform, instance);
    const url = await this.address(platform, managerId, deploymentId, instance);
    const deadline = Date.now() + this.config.healthTimeoutMs;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${url}${profile.healthPath}`, {
          signal: AbortSignal.timeout(Math.max(1, Math.min(2000, deadline - Date.now()))), redirect: "error"
        });
        await response.body?.cancel();
        if (response.ok) return url;
      } catch (error) {
        if (!(error instanceof TypeError || (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)))) throw error;
      }
      await delay(Math.max(0, Math.min(250, deadline - Date.now())));
    }
    throw new ManagementError(504, "health_timeout", "Container did not become healthy before the readiness deadline.");
  }

  async address(platform: Platform, managerId: string, deploymentId: string, instance: Instance): Promise<string | undefined> {
    const existing = await this.owned(platform, managerId, deploymentId);
    if (!existing?.running) throw new ManagementError(502, "container_not_running", "Container is not running.");
    if (instance.custom) {
      if (!instance.custom.containerPort) return undefined;
      if (platform === "linux") return instance.hostPort ? `http://127.0.0.1:${instance.hostPort}` : undefined;
      const { stdout } = await this.command(platform, ["inspect", "--type", "container", existing.name]);
      const [details] = this.parse(stdout, z.array(inspected).length(1));
      const ip = Object.values(details?.NetworkSettings?.Networks ?? {}).map((network) => network.IPAddress)
        .find((value) => value && isIP(value) === 4 && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(value));
      return ip ? `http://${ip}:${instance.custom.containerPort}` : undefined;
    }
    const profile = this.profile(platform, instance);
    let address = "127.0.0.1";
    if (platform === "windows") {
      // nerdctl Windows may omit NetworkSettings; query the Node.js container's actual interfaces.
      const script = "console.log(JSON.stringify(Object.values(require('node:os').networkInterfaces()).flat().filter(x=>x.family==='IPv4'&&!x.internal).map(x=>x.address)))";
      const { stdout } = await this.command(platform, ["exec", existing.name, "C:\\node\\node.exe", "-e", script]);
      const addresses = this.parse(stdout, z.array(z.string()));
      const selected = addresses.find((ip) => isIP(ip) === 4 && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip));
      if (!selected) throw new ManagementError(502, "container_address_missing", "No private Windows container IPv4 address was found.");
      address = selected;
    }
    return `http://${address}:${platform === "linux" ? instance.hostPort : profile.containerPort}`;
  }

  async logs(platform: Platform, managerId: string, deploymentId: string, tail: number, instance?: Instance): Promise<string> {
    const existing = await this.owned(platform, managerId, deploymentId);
    if (!existing) throw new ManagementError(404, "container_missing", "Container does not exist.");
    const { stdout, stderr } = await this.command(platform, ["logs", "--tail", String(tail), existing.name]);
    let text = stdout + stderr;
    for (const value of Object.values(instance?.custom?.environment ?? {})) {
      if (value) text = text.replaceAll(value, "[REDACTED]");
    }
    for (const profile of Object.values(this.config.profiles)) {
      for (const settings of [profile.linux, profile.windows]) {
        for (const reference of Object.values(settings?.environment ?? {})) {
          const value = this.environment[reference];
          if (value) text = text.replaceAll(value, "[REDACTED]");
        }
      }
    }
    return text;
  }
}
