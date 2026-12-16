import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { instance as instanceSchema, ManagementError, runtimeImageId } from "./models.ts";
import type { Configuration, Instance, Platform, RuntimeProfile } from "./models.ts";

export interface Command {
  executable: "wslc" | "docker" | "wsl";
  args: string[];
  env?: NodeJS.ProcessEnv;
}
export type Runner = (command: Command) => Promise<{ stdout: string; stderr: string; truncated?: boolean }>;

function commandFailureMessage(command: Command, code: string): string {
  const reason = code === "runtime_not_found" ? `${command.executable} was not found on the backend account's PATH.`
    : code === "runtime_access_denied" ? `${command.executable} access was denied; check the backend account and required Windows/container permissions.`
    : code === "runtime_timeout" ? `${command.executable} exceeded the configured command timeout.`
    : code === "runtime_output_limit" ? `${command.executable} exceeded the bounded diagnostic output limit.`
    : `${command.executable} could not complete the runtime request.`;
  if (command.executable === "wsl") return `${reason} Check the configured WSL2 distribution, its Docker Engine service and Docker CLI with Buildx. LCM uses that distribution's default Docker context, not a Windows TCP BuildKit endpoint.`;
  if (command.executable === "wslc") {
    const index = command.args.indexOf("--session");
    const session = index >= 0 ? command.args[index + 1] : undefined;
    const selection = session && /^[a-z][a-z0-9-]{0,39}$/.test(session)
      ? ` The configured WSLc session is '${session}'; explicit sessions must already exist under the backend's account. For the per-user default store, omit wslcSession so WSLc can open or create its persistent default session. Do not remove a custom session override without checking its storage.`
      : " WSLc opens or creates the backend account's persistent default session. Its identity and storage depend on the account and elevation context.";
    if (code === "runtime_session_not_found") return `The explicitly selected WSLc session does not exist.${selection}`;
    return `${reason} Check WSL 2.9.3 or later (wsl --version), wslc installation/help (wslc --help), and WSL service/session connectivity.${selection} Re-run the same inventory under that account. BuildKit compilation is separate from WSLc image import and container execution.`;
  }
  if (command.args[0] === "--context") return `${reason} Check the configured Windows Docker context, its Docker Engine service, Windows-container mode, and named-pipe permissions for the backend account. Use docker --context <configured-context> info under the same account. Docker access is privileged; VS Code and LCM do not need elevation when that account has engine access.`;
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
          : command.executable === "wslc" && /WSLC_E_SESSION_NOT_FOUND/.test(stderr + stdout) ? "runtime_session_not_found"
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
  Image: runtimeImageId.optional(),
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
  imageId?: string;
  running: boolean;
  state: string;
  health: string | null;
  managed: boolean;
  deploymentId?: string;
  url?: string;
}
export interface RuntimeImage {
  id: string;
  references: string[];
  inUse: boolean;
}
export interface Runtime {
  readonly windowsDockerContext?: string;
  probe?(platform: Platform): Promise<void>;
  images(platform: Platform): Promise<string[]>;
  imageInventory(platform: Platform): Promise<RuntimeImage[]>;
  imageIdentity(platform: Platform, reference: string): Promise<{ id: string; references: string[] }>;
  removeImage(platform: Platform, id: string): Promise<void>;
  adopt?(platform: Platform, containerId: string): Promise<Instance>;
  validate(platform: Platform, instance: Instance, disposable?: boolean): Promise<string | void>;
  list(platform: Platform, managerId: string): Promise<ContainerView[]>;
  inspect(platform: Platform, name: string, managerId: string): Promise<ContainerView | undefined>;
  create(platform: Platform, managerId: string, deploymentId: string, instance: Instance): Promise<void>;
  remove(platform: Platform, managerId: string, deploymentId: string, instance?: Instance, expectedContainerId?: string): Promise<void>;
  start(platform: Platform, managerId: string, deploymentId: string, instance?: Instance, expectedContainerId?: string): Promise<void>;
  stop(platform: Platform, managerId: string, deploymentId: string, instance?: Instance, expectedContainerId?: string): Promise<void>;
  ready(platform: Platform, managerId: string, deploymentId: string, instance: Instance): Promise<string | undefined>;
  address(platform: Platform, managerId: string, deploymentId: string, instance: Instance): Promise<string | undefined>;
  logs(platform: Platform, managerId: string, deploymentId: string, tail: number, instance?: Instance): Promise<string>;
}
const ownerLabel = "io.cross-platform.management";
const deploymentLabel = "io.cross-platform.deployment";
export function containerName(managerId: string, deploymentId: string, platform: Platform, instance?: Instance): string {
  return instance?.adopted?.name ?? `cpa-${managerId}-${deploymentId}-${platform}`;
}

export function imageReferenceKey(reference: string): string {
  if (/^(?:sha256:)?[a-f0-9]{64}$/.test(reference)) return reference.startsWith("sha256:") ? reference : `sha256:${reference}`;
  const parts = reference.split("/");
  if (!reference.includes("@") && !parts.at(-1)!.includes(":")) parts[parts.length - 1] += ":latest";
  if (parts.length === 1 || !(/[.:]/.test(parts[0]!) || parts[0] === "localhost")) parts.unshift("docker.io");
  if (["index.docker.io", "registry-1.docker.io"].includes(parts[0]!)) parts[0] = "docker.io";
  if (parts[0] === "docker.io" && parts.length === 2) parts.splice(1, 0, "library");
  return parts.join("/");
}

export class CliRuntime implements Runtime {
  readonly windowsDockerContext: string;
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
    this.windowsDockerContext = config.windowsDockerContext;
    this.run = run;
    this.environment = environment;
    this.probeRun = probeRun;
  }

  private async command(platform: Platform, args: string[], env?: NodeJS.ProcessEnv, run = this.run) {
    const prefix = platform === "windows"
      ? ["--context", this.windowsDockerContext]
      : this.config.wslcSession ? ["--session", this.config.wslcSession] : [];
    const command: Command = { executable: platform === "linux" ? "wslc" : "docker", args: [...prefix, ...args], env };
    try {
      if (platform === "windows") {
        const info = await run({ ...command, args: [...prefix, "info", "--format", "json"] });
        const engine = this.parse(info.stdout, z.object({ OSType: z.string(), Architecture: z.string() }));
        if (engine.OSType !== "windows" || !["amd64", "x86_64"].includes(engine.Architecture)) {
          throw new ManagementError(503, "incompatible_runtime", "The configured Docker context must connect to a Windows amd64 engine. LCM will not switch Docker Desktop modes or use the ambient context.");
        }
      }
      return await run(command);
    }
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

  async imageInventory(platform: Platform): Promise<RuntimeImage[]> {
    const { stdout } = await this.command(platform, ["images", "--no-trunc", "--format", "json"]);
    const schema = z.object({ ID: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/) });
    const text = stdout.replace(/^\uFEFF/, "").trim();
    const rows = !text ? [] : text.startsWith("[") ? this.parse(text, z.array(schema))
      : text.split(/\r?\n/).map((line) => this.parse(line, schema));
    const users = await this.imageUsers(platform);
    const result: RuntimeImage[] = [];
    for (const id of new Set(rows.map((entry) => imageReferenceKey(entry.ID)))) {
      result.push({ ...await this.imageIdentity(platform, id), inUse: users.includes(id) });
    }
    return result;
  }

  async imageIdentity(platform: Platform, reference: string): Promise<{ id: string; references: string[] }> {
    const { stdout } = await this.command(platform, ["image", "inspect", reference]);
    const [image] = this.parse(stdout, z.array(z.object({
      Id: runtimeImageId, RepoTags: z.array(z.string()).nullish(), RepoDigests: z.array(z.string()).nullish()
    })).length(1));
    const references = [...(image!.RepoTags ?? []), ...(image!.RepoDigests ?? [])];
    const key = imageReferenceKey(reference);
    if (image!.Id !== key && !references.some((entry) => imageReferenceKey(entry) === key)) {
      throw new ManagementError(409, "image_changed", "The image did not exactly match the selected reference. Use its full ID or exact tag/digest.");
    }
    return { id: image!.Id, references };
  }

  async removeImage(platform: Platform, id: string): Promise<void> {
    runtimeImageId.parse(id);
    if ((await this.imageUsers(platform)).includes(id)) {
      throw new ManagementError(409, "image_in_use", "A running or stopped container uses this image. Remove that container before deleting the image.");
    }
    await this.command(platform, ["image", "rm", id]);
  }

  private async imageUsers(platform: Platform): Promise<string[]> {
    const users: string[] = [];
    for (const container of await this.names(platform)) {
      const { stdout } = await this.command(platform, ["inspect", "--type", "container", container.ID]);
      const [details] = this.parse(stdout, z.array(z.object({ Image: runtimeImageId })).length(1));
      users.push(details!.Image);
    }
    return users;
  }

  async validate(platform: Platform, instance: Instance, disposable = false): Promise<string | void> {
    if (instance.custom) {
      const custom = instance.custom;
      if (!custom.resolvedImage && custom.pull) await this.command(platform, ["pull", "--quiet", custom.image]);
      const { stdout } = await this.command(platform, ["image", "inspect", custom.resolvedImage ?? custom.image]);
      const schema = z.object({
        Id: runtimeImageId, Os: z.string(), Architecture: z.string(),
        Config: z.object({ Volumes: z.record(z.string(), z.unknown()).nullish() }).nullish()
      });
      const result = this.parse(stdout, z.union([schema, z.array(schema).length(1)]));
      const metadata = Array.isArray(result) ? result[0]! : result;
      if (metadata.Os !== platform || metadata.Architecture !== "amd64") {
        throw new ManagementError(400, "incompatible_image", `Select a ${platform}/amd64 image for ${platform}.`);
      }
      if (disposable && (!metadata.Config || Object.keys(metadata.Config.Volumes ?? {}).length)) {
        throw new ManagementError(400, "test_image_volumes", "Disposable tests require image metadata with no declared VOLUME mounts. LCM will not create untracked anonymous volumes.");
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

  async adopt(platform: Platform, containerId: string): Promise<Instance> {
    const portBindings = z.record(z.string(), z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable()).nullish();
    const snapshot = inspected.extend({
      Image: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      Ports: portBindings,
      Config: inspected.shape.Config.extend({
        Env: z.array(z.string()).nullish()
      }).passthrough(),
      HostConfig: z.object({
        NetworkMode: z.string(), Isolation: z.string().optional(),
        PortBindings: portBindings,
        RestartPolicy: z.object({
          Name: z.enum(["no", "always", "unless-stopped", "on-failure"]), MaximumRetryCount: z.number().int().min(0)
        })
      }).passthrough(),
      NetworkSettings: z.object({
        Networks: z.record(z.string(), z.record(z.string(), z.unknown())).nullish()
      }).optional(),
      Mounts: z.array(z.unknown())
    });
    const { stdout } = await this.command(platform, ["inspect", "--type", "container", containerId]);
    const [value] = this.parse(stdout, z.array(snapshot).length(1));
    if (!value || value.Id !== containerId) throw new ManagementError(409, "container_changed", "The selected container identity changed. Refresh inventory.");
    if (value.Config.Labels?.[ownerLabel] || value.Config.Labels?.[deploymentLabel]) {
      throw new ManagementError(409, "ownership_conflict", "This container already has LCM ownership labels. Use its original deployment.");
    }
    const incompatible = (setting = "runtime configuration") => new ManagementError(409, "unsupported_container_configuration",
      `LCM cannot safely recreate this container's ${setting}. Adoption supports image-default startup settings, environment, TCP port mappings and restart policy, but not mounts or advanced runtime overrides. The existing container was not changed.`);
    const image = await this.command(platform, ["image", "inspect", value.Image]);
    const [metadata] = this.parse(image.stdout, z.array(z.object({
      Os: z.string(), Architecture: z.string(), Config: z.record(z.string(), z.unknown())
    })).length(1));
    if (!metadata || metadata.Os !== platform || metadata.Architecture !== "amd64") throw incompatible();
    for (const key of ["Cmd", "Entrypoint", "User", "WorkingDir", "Healthcheck", "Shell", "StopSignal", "StopTimeout", "ArgsEscaped", "Labels", "ExposedPorts"]) {
      // WSLc omits ExposedPorts and reports published bindings as top-level Ports.
      if (platform === "linux" && key === "ExposedPorts" && value.Config[key] === undefined) continue;
      const normalize = (entry: unknown) => entry === undefined || entry === null || (key === "StopSignal" && entry === "") ||
        (typeof entry === "object" && !Array.isArray(entry) && !Object.keys(entry).length) ? null : entry;
      if (JSON.stringify(normalize(value.Config[key])) !== JSON.stringify(normalize(metadata.Config[key]))) throw incompatible(`Config.${key}`);
    }
    const defaults = (entry: unknown): boolean => entry === null || entry === false || entry === 0 || entry === "" ||
      (Array.isArray(entry) ? entry.every(defaults) : typeof entry === "object" && entry !== null && Object.values(entry).every(defaults));
    if (["Tty", "OpenStdin", "StdinOnce", "Domainname", "MacAddress"].some((key) => value.Config[key] && !defaults(value.Config[key])) ||
        (typeof value.Config.Hostname === "string" && value.Config.Hostname && !value.Id.startsWith(value.Config.Hostname))) throw incompatible("interactive or hostname settings");
    const host = value.HostConfig;
    const supported = new Set(["NetworkMode", "Isolation", "PortBindings", "RestartPolicy"]);
    for (const [key, entry] of Object.entries(host)) {
      if (supported.has(key) || defaults(entry)) continue;
      if (platform === "windows" && key === "Runtime" && entry === "io.containerd.runhcs.v1") continue;
      if (key === "LogConfig" && JSON.stringify(entry) === '{"Type":"json-file","Config":{}}') continue;
      if (platform === "linux" && ((key === "ShmSize" && entry === 67108864) ||
          (key === "IpcMode" && entry === "private") || (key === "CgroupnsMode" && entry === "private") ||
          (key === "Runtime" && entry === "runc"))) continue;
      throw incompatible(/^[A-Za-z0-9]{1,60}$/.test(key) ? `HostConfig.${key}` : "advanced host settings");
    }
    if (value.Mounts.length || ![platform === "windows" ? "nat" : "default", ...(platform === "linux" ? ["bridge"] : [])].includes(host.NetworkMode) ||
        (platform === "windows" && host.Isolation !== "hyperv")) throw incompatible();
    const networks = Object.values(value.NetworkSettings?.Networks ?? {});
    if (networks.length > 1) throw incompatible();
    for (const network of networks) {
      if (["IPAMConfig", "Links", "DriverOpts"].some((key) => network[key] && !defaults(network[key])) ||
          (Array.isArray(network.Aliases) && network.Aliases.some((alias) =>
            alias !== value.Name.replace(/^\//, "") && alias !== value.Id && alias !== value.Id.slice(0, 12)))) throw incompatible("custom networking");
    }
    const publish: NonNullable<Instance["runtimeOptions"]>["publish"] = [];
    for (const [key, bindings] of Object.entries(host.PortBindings ?? (platform === "linux" ? value.Ports : undefined) ?? {})) {
      if (!/^\d+\/tcp$/.test(key)) throw incompatible();
      for (const binding of bindings ?? []) publish.push({
        hostIp: binding.HostIp, hostPort: Number(binding.HostPort), containerPort: Number(key.split("/")[0])
      });
    }
    const env: Record<string, string> = {};
    for (const variable of value.Config.Env ?? []) {
      const separator = variable.indexOf("=");
      if (separator <= 0 || Object.hasOwn(env, variable.slice(0, separator))) throw incompatible();
      env[variable.slice(0, separator)] = variable.slice(separator + 1);
    }
    const exposed = metadata.Config.ExposedPorts;
    const ports = Object.keys(exposed && typeof exposed === "object" ? exposed : {});
    const containerPort = publish.length === 1 ? publish[0]?.containerPort :
      ports.length === 1 && /^\d+\/tcp$/.test(ports[0]!) ? Number(ports[0]!.split("/")[0]) : undefined;
    const parsed = instanceSchema.safeParse({
      adopted: { id: value.Id, name: value.Name.replace(/^\//, "") },
      ...(platform === "windows" ? { windowsDockerContext: this.windowsDockerContext } : {}),
      ...(platform === "linux" && publish.length === 1 ? { hostPort: publish[0]?.hostPort } : {}),
      custom: { image: value.Config.Image, resolvedImage: value.Image, pull: false, environment: env, containerPort },
      runtimeOptions: { publish, restart: host.RestartPolicy.Name, maximumRetryCount: host.RestartPolicy.MaximumRetryCount }
    });
    if (!parsed.success) throw incompatible();
    return parsed.data;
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
      ...(value.Image ? { imageId: value.Image } : {}),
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

  private async owned(platform: Platform, managerId: string, deploymentId: string, instance?: Instance, expectedContainerId?: string): Promise<ContainerView | undefined> {
    const name = containerName(managerId, deploymentId, platform, instance);
    const existing = await this.inspect(platform, name, managerId);
    if (expectedContainerId && existing?.id !== expectedContainerId) {
      throw new ManagementError(409, "container_changed", "The selected container was removed or replaced. Refresh inventory before retrying.");
    }
    if (instance?.adopted) {
      if (existing && existing.id !== instance.adopted.id) throw new ManagementError(409, "ownership_conflict", "The adopted container was replaced outside LCM. Refresh inventory; LCM will not control the replacement.");
      return existing;
    }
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
      if (instance.runtimeOptions) {
        const options = instance.runtimeOptions;
        if (options.restart !== "no") args.push("--restart", options.restart === "on-failure" && options.maximumRetryCount
          ? `on-failure:${options.maximumRetryCount}` : options.restart);
        for (const binding of options.publish) args.push("--publish",
          `${binding.hostIp ? `${binding.hostIp}:` : ""}${binding.hostPort}:${binding.containerPort}`);
      } else if (platform === "linux" && instance.hostPort && custom.containerPort) {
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

  async remove(platform: Platform, managerId: string, deploymentId: string, instance?: Instance, expectedContainerId?: string): Promise<void> {
    const existing = await this.owned(platform, managerId, deploymentId, instance, expectedContainerId);
    if (!existing) return;
    const target = instance?.adopted || expectedContainerId ? existing.id : existing.name;
    if (existing.running) await this.command(platform, ["stop", target]);
    await this.command(platform, ["rm", target]);
  }

  async start(platform: Platform, managerId: string, deploymentId: string, instance?: Instance, expectedContainerId?: string): Promise<void> {
    const existing = await this.owned(platform, managerId, deploymentId, instance, expectedContainerId);
    if (!existing) throw new ManagementError(404, "container_missing", "Container is missing; use restart to recreate it.");
    if (!existing.running) await this.command(platform, ["start", instance?.adopted || expectedContainerId ? existing.id : existing.name]);
  }

  async stop(platform: Platform, managerId: string, deploymentId: string, instance?: Instance, expectedContainerId?: string): Promise<void> {
    const existing = await this.owned(platform, managerId, deploymentId, instance, expectedContainerId);
    if (existing?.running) await this.command(platform, ["stop", instance?.adopted || expectedContainerId ? existing.id : existing.name]);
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

  private async windowsAddress(name: string): Promise<string | undefined> {
    const { stdout } = await this.command("windows", ["inspect", "--type", "container", name]);
    const [details] = this.parse(stdout, z.array(inspected).length(1));
    return Object.values(details?.NetworkSettings?.Networks ?? {}).map((network) => network.IPAddress)
      .find((value) => value && isIP(value) === 4 && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(value));
  }

  async address(platform: Platform, managerId: string, deploymentId: string, instance: Instance): Promise<string | undefined> {
    const existing = await this.owned(platform, managerId, deploymentId, instance);
    if (!existing?.running) throw new ManagementError(502, "container_not_running", "Container is not running.");
    if (instance.custom) {
      if (!instance.custom.containerPort) return undefined;
      if (platform === "linux") return instance.hostPort ? `http://127.0.0.1:${instance.hostPort}` : undefined;
      const ip = await this.windowsAddress(instance.adopted ? existing.id : existing.name);
      return ip ? `http://${ip}:${instance.custom.containerPort}` : undefined;
    }
    const profile = this.profile(platform, instance);
    let address = "127.0.0.1";
    if (platform === "windows") {
      const selected = await this.windowsAddress(instance.adopted ? existing.id : existing.name);
      if (!selected) throw new ManagementError(502, "container_address_missing", "No private Windows container IPv4 address was found.");
      address = selected;
    }
    return `http://${address}:${platform === "linux" ? instance.hostPort : profile.containerPort}`;
  }

  async logs(platform: Platform, managerId: string, deploymentId: string, tail: number, instance?: Instance): Promise<string> {
    const existing = await this.owned(platform, managerId, deploymentId, instance);
    if (!existing) throw new ManagementError(404, "container_missing", "Container does not exist.");
    const { stdout, stderr } = await this.command(platform, ["logs", "--tail", String(tail), instance?.adopted ? existing.id : existing.name]);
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
