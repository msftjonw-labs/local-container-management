import { cp, lstat, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import ignore from "@balena/dockerignore";
import { ManagementError, platforms, publicError } from "./models.ts";
import type { BuildDiagnostic, BuildProject, Configuration, ImportedImage, InspectProject, Platform, ProjectBuild } from "./models.ts";
import { CliRuntime } from "./runtime.ts";
import type { Runner } from "./runtime.ts";
import { generateDockerfile, generatedIgnoreRules, nodeEntrypoints, pythonEntrypoints, readNodePackage } from "./dockerfiles.ts";
import { inspectDockerfileInputs, readDockerfileIgnoreRules } from "./build-inputs.ts";
import { BuildCommandError, diagnosticOutputLimit, redactBuildOutput } from "./build-diagnostics.ts";
import type { Command } from "./runtime.ts";

async function exists(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function projectDirectory(path: string): Promise<string> {
  if (!isAbsolute(path) || (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(path))) {
    throw new ManagementError(400, "invalid_project", "Enter an absolute local project folder path; network/device paths are not supported.");
  }
  let directory: string;
  try { directory = await realpath(path); }
  catch { throw new ManagementError(400, "project_unavailable", "The project folder is missing or inaccessible to the backend account."); }
  if (!(await stat(directory)).isDirectory() || dirname(directory) === directory ||
      directory.toLowerCase() === homedir().toLowerCase()) {
    throw new ManagementError(400, "invalid_project", "Choose a project folder, not a drive root, home folder, or file.");
  }
  return directory;
}

export async function inspectLocalProject(path: string) {
  const directory = await projectDirectory(path);
  const languages: string[] = [];
  const files = await readdir(directory);
  if (await exists(join(directory, "package.json"))) {
    const info = await readNodePackage(directory);
    languages.push(await exists(join(directory, "tsconfig.json")) ||
      info.devDependencies?.typescript !== undefined || info.dependencies?.typescript !== undefined ? "TypeScript" : "JavaScript / Node.js");
  } else if ((await Promise.all(nodeEntrypoints.map((name) => exists(join(directory, name))))).some(Boolean)) languages.push("JavaScript / Node.js");
  if (await exists(join(directory, "Cargo.toml"))) languages.push("Rust");
  if (await exists(join(directory, "build.gradle.kts")) || await exists(join(directory, "build.gradle"))) languages.push("Kotlin");
  if (await exists(join(directory, "pubspec.yaml")) || await exists(join(directory, "main.dart"))) languages.push("Dart");
  if ((await Promise.all(["pyproject.toml", "requirements.txt", "setup.py", ...pythonEntrypoints]
    .map((name) => exists(join(directory, name))))).some(Boolean)) languages.push("Python");
  if (await exists(join(directory, "go.mod"))) languages.push("Go");
  if ((await Promise.all(files.filter((name) => name.endsWith(".csproj")).map((name) => exists(join(directory, name))))).some(Boolean)) languages.push("C#");
  const dockerfiles: Partial<Record<Platform, string>> = {};
  for (const platform of ["linux", "windows"] as const) {
    for (const name of [`Dockerfile.${platform}`, `containers${sep}Dockerfile.${platform}`, "Dockerfile"]) {
      if (await exists(join(directory, name))) { dockerfiles[platform] = name; break; }
    }
  }
  if (!languages.length) languages.push("Other / Dockerfile-based project");
  return { directory, languages, dockerfiles };
}

export interface ProjectBuilder {
  build(input: BuildProject, platform: Platform,
    progress: (stage: ProjectBuild["results"][number]["stage"]) => Promise<void>,
    diagnostic?: (entry: BuildDiagnostic) => Promise<void>): Promise<NonNullable<ImportedImage["linux"]>>;
  environment?(input: Pick<InspectProject, "target" | "linux" | "windows">): Promise<BuilderEnvironment>;
  plan?(input: InspectProject, platform: Platform): Promise<BuildPlan>;
}

const builderSchema = z.object({
  Name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  Driver: z.string().optional(),
  Current: z.boolean().optional(), Err: z.string().optional(),
  Nodes: z.array(z.object({
    Status: z.string().optional(), Err: z.string().optional(), Platforms: z.array(z.string()).optional()
  }))
});
type Builder = z.infer<typeof builderSchema>;
type Problem = ReturnType<typeof publicError>;
export interface BuilderSelection {
  platform: Platform;
  name?: string;
  source: "request" | "configured" | "discovered";
  available: boolean;
  driver?: string;
  execution?: "buildkit" | "windows-docker-legacy" | "linux-wsl-docker";
  distribution?: string;
  error?: Problem;
}
export interface BuilderEnvironment {
  builders: { name: string; current: boolean; platforms: string[]; available: boolean; error?: Problem }[];
  selections: BuilderSelection[];
  error?: Problem;
}
export interface BuildPlan {
  platform: Platform;
  strategy: "existing" | "generated";
  dockerfile?: string;
  generatedDockerfile?: string;
  ignorePatterns?: string;
  inputs: Awaited<ReturnType<typeof inspectDockerfileInputs>>;
  notes: string[];
}

export class BuildKitProjects implements ProjectBuilder {
  private readonly run: Runner;
  private readonly config: Configuration;
  private readonly probe: Runner;
  private readonly wslProbe: Runner;

  constructor(config: Configuration, run: Runner, probeRun: Runner = run, wslProbeRun: Runner = probeRun) {
    this.run = run;
    this.probe = probeRun;
    this.config = config;
    this.wslProbe = wslProbeRun;
  }

  private usesWslDocker(platform: Platform, requested?: string): boolean {
    return platform === "linux" && !requested && !this.config.builders.linux;
  }

  private wslDocker(args: string[]): Command {
    return { executable: "wsl", args: ["--distribution", this.config.linuxDockerDistribution, "--exec", "docker", "--context", "default", ...args] };
  }

  private async checkWslDocker(run: Runner): Promise<void> {
    const { stdout } = await run(this.wslDocker(["info", "--format",
      '{"os":"{{.OSType}}","architecture":"{{.Architecture}}","kernel":"{{.KernelVersion}}"}']));
    let metadata: unknown;
    try { metadata = JSON.parse(stdout); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new ManagementError(502, "invalid_builder_output", "WSL Docker returned invalid engine metadata.");
    }
    const engine = z.object({ os: z.literal("linux"), architecture: z.enum(["amd64", "x86_64"]), kernel: z.string() }).safeParse(metadata);
    if (!engine.success || !engine.data.kernel.toLowerCase().includes("wsl2")) {
      throw new ManagementError(503, "incompatible_builder", "The configured WSL distribution must connect to a Linux amd64 Docker Engine running on WSL2.");
    }
    const inventory = await run(this.wslDocker(["buildx", "ls", "--format", "json"]));
    let builders: Builder[];
    try { builders = inventory.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => builderSchema.parse(JSON.parse(line))); }
    catch (error) {
      if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
      throw new ManagementError(502, "invalid_builder_inventory", "WSL Docker Buildx returned an invalid builder list.");
    }
    const builder = builders.find((entry) => entry.Name === "default");
    if (!builder || builder.Driver !== "docker" || builder.Err ||
        !builder.Nodes.some((node) => !node.Err && node.Status === "running" && node.Platforms?.includes("linux/amd64"))) {
      throw new ManagementError(503, "incompatible_builder", "The WSL default Buildx builder must use its running Linux amd64 Docker Engine driver.");
    }
  }

  async build(input: BuildProject, platform: Platform,
    progress: (stage: ProjectBuild["results"][number]["stage"]) => Promise<void>,
    diagnostic: (entry: BuildDiagnostic) => Promise<void> = async () => {}) {
    const settings = input[platform] ?? {};
    const plan = await this.plan(input, platform);
    if (plan.inputs.missing.length) throw new ManagementError(400, "missing_build_input",
      `Missing or excluded Dockerfile inputs: ${plan.inputs.missing.slice(0, 20).join(", ")}. ${plan.inputs.guidance}`);
    const directory = await projectDirectory(input.projectDirectory);
    let file = plan.dockerfile ? resolve(directory, plan.dockerfile) : undefined;
    await progress("building");
    const wslDocker = this.usesWslDocker(platform, settings.builder);
    const builder = wslDocker ? "default" : settings.builder ?? this.config.builders[platform] ?? await this.defaultBuilder(platform);
    const selected = platform === "windows" ? (await this.builders()).find((entry) => entry.Name === builder) : undefined;
    const legacy = selected?.Driver === "docker";
    let phase: BuildDiagnostic["phase"] = "builder";
    const paths = [directory];
    const observedRun: Runner = async (command: Command) => {
      const started = Date.now();
      let result: Awaited<ReturnType<Runner>> | undefined;
      let failure: unknown;
      try { result = await this.run(command); }
      catch (error) { failure = error; }
      const details = failure instanceof BuildCommandError ? failure : undefined;
      const output = command.executable === "wsl" && command.args[3] === "wslpath"
        ? result ? "WSL path mapping succeeded." : publicError(failure).message
        : redactBuildOutput(details?.output ?? (result ? `${result.stdout}\n${result.stderr}` : publicError(failure).message),
          command.env ?? process.env, paths);
      await diagnostic({
        phase, builder, command: command.executable === "wsl"
          ? command.args[3] === "wslpath" ? "wsl wslpath"
            : `wsl docker ${command.args.slice(6, ["image", "buildx"].includes(command.args[6]!) ? 8 : 7).join(" ")}`
          : command.executable === "docker"
          ? command.args[0] === "--context" ? `docker ${command.args.slice(2, command.args[2] === "image" ? 4 : 3).join(" ")}`
            : "docker buildx " + command.args[1]
          : phase === "import" ? `${command.executable} load` : `${command.executable} image inspect`,
        timestamp: new Date(started).toISOString(), durationMs: Date.now() - started,
        outcome: result ? "succeeded" : details?.timedOut ? "timed-out" : "failed",
        exitCode: result ? 0 : details?.exitCode ?? null,
        output: output.slice(-diagnosticOutputLimit),
        truncated: !!(details?.truncated || result?.truncated || output.length > diagnosticOutputLimit)
      });
      if (!result) throw failure;
      return result;
    };
    try {
      if (wslDocker) await this.checkWslDocker(observedRun);
      else if (legacy) {
        const result = await observedRun({ executable: "docker", args: ["--context", builder, "info", "--format",
          '{"os":"{{.OSType}}","architecture":"{{.Architecture}}"}'] });
        let metadata: unknown;
        try { metadata = JSON.parse(result.stdout); }
        catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          throw new ManagementError(502, "invalid_builder_output", "Docker returned invalid engine metadata for the selected context.");
        }
        const engine = z.object({ os: z.literal("windows"), architecture: z.enum(["amd64", "x86_64"]) }).safeParse(metadata);
        if (!engine.success) throw new ManagementError(503, "incompatible_builder", "The selected Docker context must connect to a Windows amd64 engine.");
      } else await observedRun({ executable: "docker", args: ["buildx", "inspect", builder, "--bootstrap"] });
    }
    catch (error) {
      if (!(error instanceof ManagementError)) throw error;
      if (error.code === "incompatible_builder" || error.code === "invalid_builder_output") throw error;
      throw new ManagementError(503, "builder_unavailable", wslDocker
        ? "The configured WSL2 Docker Engine or its default Buildx builder is unavailable. Check Docker and Buildx in that distribution and inspect the per-platform diagnostics."
        : `BuildKit builder '${builder}' is unavailable. Inspect its per-platform diagnostics, configure/start a compatible endpoint, then retry.`);
    }
    const temporary = await mkdtemp(join(tmpdir(), "local-container-build-"));
    try {
      paths.push(temporary);
      if (!file) {
        file = join(temporary, `Dockerfile.${platform}`);
        const ignore = join(directory, ".dockerignore");
        if (!plan.generatedDockerfile || !plan.ignorePatterns) throw new Error("Generated Dockerfile or ignore rules are missing from the build plan.");
        await writeFile(file, plan.generatedDockerfile);
        await writeFile(`${file}.dockerignore`, `${await exists(ignore) ? await readFile(ignore, "utf8") : ""}\n${plan.ignorePatterns}\n`);
      }
      const archive = join(temporary, "image.tar");
      const image = `local-container-management/${input.id}-${platform}:local`;
      phase = "build-export";
      try {
        if (legacy) {
          const context = join(temporary, "context");
          const rules = await readDockerfileIgnoreRules(directory, file);
          const matcher = ignore.default().add(rules);
          await cp(directory, context, { recursive: true, filter: async (source) => {
            const path = relative(directory, source);
            if (path === ".dockerignore") return false;
            return !path || (await lstat(source)).isDirectory() || !matcher.ignores(path.replaceAll("\\", "/"));
          } });
          const recipe = join(temporary, "Dockerfile.legacy");
          await writeFile(recipe, await readFile(file, "utf8"));
          await writeFile(join(context, ".dockerignore"), rules);
          const environment = { ...process.env, DOCKER_BUILDKIT: "0" };
          await observedRun({ executable: "docker", env: environment, args: [
            "--context", builder, "build", "--isolation", "hyperv", "--memory", "4g", "--file", recipe, "--tag", image, context
          ] });
          await observedRun({ executable: "docker", args: [
            "--context", builder, "image", "save", "--output", archive, image
          ] });
        } else {
          const mapPath = async (path: string): Promise<string> => {
            const mapped = await observedRun({ executable: "wsl", args: [
              "--distribution", this.config.linuxDockerDistribution, "--exec", "wslpath", "-a", "-u", path
            ] });
            const value = mapped.stdout.trim();
            if (!value.startsWith("/") || /[\r\n\0]/.test(value)) throw new ManagementError(502, "invalid_builder_output", "WSL could not map the build path to an absolute Linux path.");
            paths.push(value);
            return value;
          };
          const recipe = wslDocker ? await mapPath(file) : file;
          const context = wslDocker ? await mapPath(directory) : directory;
          const destination = wslDocker ? await mapPath(archive) : archive;
          const args = [
            "buildx", "build", "--builder", builder, "--platform", `${platform}/amd64`,
            "--file", recipe, "--tag", image,
            ...(wslDocker ? ["--load"] : ["--output", `type=docker,dest=${destination}`]),
            "--progress", "plain", context
          ];
          await observedRun(wslDocker ? this.wslDocker(args) : { executable: "docker", args });
          if (wslDocker) await observedRun(this.wslDocker(["image", "save", "--output", destination, image]));
        }
      } catch (error) {
        if (!(error instanceof ManagementError)) throw error;
        throw new ManagementError(502, error.code === "runtime_timeout" ? "build_timeout" : "build_failed",
          `${platform} ${legacy ? "Docker legacy build or image save" : "BuildKit build or Docker archive export"} failed. Inspect this platform's redacted build-export diagnostics for compiler, dependency, and exporter errors.`);
      }
      await progress("loading");
      phase = "import";
      const runtime = new CliRuntime(this.config, observedRun);
      await runtime.load(platform, archive);
      await progress("validating");
      phase = "validation";
      const custom = { image, pull: false, environment: {}, ...(settings.containerPort ? { containerPort: settings.containerPort } : {}) };
      const resolvedImage = await runtime.validate(platform, { custom });
      if (!resolvedImage) throw new ManagementError(502, "image_identity_missing", "Imported image did not return an immutable image ID.");
      return { ...custom, resolvedImage };
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  async plan(input: InspectProject, platform: Platform): Promise<BuildPlan> {
    const settings = input[platform] ?? {};
    const inspected = await inspectLocalProject(input.projectDirectory);
    const directory = inspected.directory;
    const mode = settings.dockerfileMode ?? "auto";
    if (mode === "generated" && settings.dockerfile) throw new ManagementError(400, "invalid_dockerfile", "Generated mode cannot also specify a Dockerfile path.");
    const dockerfile = mode === "generated" ? undefined : settings.dockerfile ?? inspected.dockerfiles[platform];
    if (!dockerfile && mode === "existing") throw new ManagementError(400, "dockerfile_required", `No existing ${platform} Dockerfile was found. Choose auto or generated mode to generate one.`);
    const file = dockerfile ? resolve(directory, dockerfile) : undefined;
    const within = (value: string) => {
      const path = relative(directory, value);
      return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
    };
    if (dockerfile && file && (isAbsolute(dockerfile) || !within(file) || !await exists(file) || !within(await realpath(file)))) {
      throw new ManagementError(400, "invalid_dockerfile", `The selected ${platform} Dockerfile must be an existing file inside the project folder. Omit dockerfile to detect or generate one automatically.`);
    }
    return {
      platform, strategy: file ? "existing" : "generated",
      ...(dockerfile ? { dockerfile } : {
        generatedDockerfile: await generateDockerfile(directory, platform, inspected.languages, exists, settings.containerPort),
        ignorePatterns: generatedIgnoreRules(inspected.languages)
      }),
      inputs: file ? await inspectDockerfileInputs(directory, file) : {
        missing: [], unresolved: [], guidance: "Generated recipes build the selected OS directly from source; host-built artifacts are not assumed."
      },
      notes: [
        "Inspection does not run compilers, download SDKs or prove that a build will succeed.",
        "Image-builder availability is independent of the runtime used to import and run images.",
        ...(platform === "windows" && inspected.languages.includes("Rust")
          ? ["The generated Windows Rust recipe uses native MSVC compilation; Linux cross-compilation is not required.",
            "Generated Windows Rust images use a .NET Framework/Server Core build stage and a Nano Server LTSC 2022 final stage with static CRT linking. Additional DLLs, runtime assets or unsupported Nano Server APIs require a custom Dockerfile; generation is not a runtime compatibility test."] : [])
      ]
    };
  }

  private async builders(): Promise<Builder[]> {
    let stdout: string;
    try { ({ stdout } = await this.probe({ executable: "docker", args: ["buildx", "ls", "--format", "json", "--timeout", "5s"] })); }
    catch {
      throw new ManagementError(503, "builder_unavailable", "Cannot list BuildKit builders. Install Docker CLI with Buildx and configure a reachable OS/amd64 builder, then retry.");
    }
    try {
      const text = stdout.replace(/^\uFEFF/, "").trim();
      return text ? text.split(/\r?\n/).map((line) => builderSchema.parse(JSON.parse(line))) : [];
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
      throw new ManagementError(502, "invalid_builder_inventory", "Docker Buildx returned an invalid builder list. Check docker buildx ls --format json and update Buildx.");
    }
  }

  async environment(input: Pick<InspectProject, "target" | "linux" | "windows"> = {}): Promise<BuilderEnvironment> {
    let builders: Builder[] = [];
    let error: Problem | undefined;
    const selectedPlatforms = platforms(input.target ?? "both");
    try { if (selectedPlatforms.some((platform) => !this.usesWslDocker(platform, input[platform]?.builder))) builders = await this.builders(); }
    catch (failure) {
      if (!(failure instanceof ManagementError)) throw failure;
      error = publicError(failure);
      console.error(`Build environment discovery failed (${error.code}).`);
    }
    const supported = (builder: Builder) => builder.Err ? [] : [...new Set(builder.Nodes
      .filter((node) => !node.Err && node.Status === "running").flatMap((node) => node.Platforms ?? []))];
    const compatible = (builder: Builder, platform: Platform) => supported(builder).some(
      (value) => value.replace(/^windows\([^)]+\)\//, "windows/") === `${platform}/amd64`);
    const selections = await Promise.all(selectedPlatforms.map(async (platform): Promise<BuilderSelection> => {
      const requested = input[platform]?.builder;
      if (this.usesWslDocker(platform, requested)) {
        try {
          await this.checkWslDocker(this.wslProbe);
          return { platform, name: "default", distribution: this.config.linuxDockerDistribution, driver: "docker", execution: "linux-wsl-docker", source: "configured", available: true };
        } catch (failure) {
          if (!(failure instanceof ManagementError)) throw failure;
          return { platform, name: "default", distribution: this.config.linuxDockerDistribution, driver: "docker", execution: "linux-wsl-docker", source: "configured", available: false, error: publicError(failure) };
        }
      }
      const pinned = requested ?? this.config.builders[platform];
      const candidates = builders.filter((builder) => compatible(builder, platform));
      candidates.sort((a, b) => Number(!!b.Current) - Number(!!a.Current) || a.Name.localeCompare(b.Name));
      const selected = pinned ? builders.find((builder) => builder.Name === pinned) : candidates[0];
      const available = !!selected && compatible(selected, platform);
      return {
        platform, name: pinned ?? selected?.Name,
        ...(selected?.Driver ? { driver: selected.Driver, execution: platform === "windows" && selected.Driver === "docker"
          ? "windows-docker-legacy" as const : "buildkit" as const } : {}),
        source: requested ? "request" : pinned ? "configured" : "discovered", available,
        ...(!available ? { error: error ?? {
          code: "builder_unavailable",
          message: `${pinned ? `Selected builder '${pinned}' is not currently advertising` : "No running builder advertises"} ${platform}/amd64. An operator must configure/start a compatible BuildKit endpoint; check docker buildx ls and docker buildx inspect <name> --bootstrap. No per-project builder name is required.`
        } } : {})
      };
    }));
    return {
      builders: builders.map((builder) => ({
        name: builder.Name, current: !!builder.Current, platforms: supported(builder), available: supported(builder).length > 0,
        ...(builder.Err || builder.Nodes.some((node) => node.Err)
          ? { error: { code: "builder_unavailable", message: "One or more builder nodes could not be contacted. Check docker buildx ls locally; raw endpoint diagnostics are not exposed." } } : {})
      })),
      selections, ...(error ? { error } : {})
    };
  }

  private async defaultBuilder(platform: Platform): Promise<string> {
    const environment = await this.environment({ target: platform });
    const selected = environment.selections[0]!;
    if (!selected.available || !selected.name) throw new ManagementError(503,
      selected.error?.code ?? "builder_unavailable", selected.error?.message ?? "No compatible builder is available.");
    return selected.name;
  }
}
