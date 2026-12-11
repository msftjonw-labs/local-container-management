import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { ManagementError, platforms, publicError } from "./models.ts";
import type { BuildProject, Configuration, ImportedImage, InspectProject, Platform, ProjectBuild } from "./models.ts";
import { CliRuntime } from "./runtime.ts";
import type { Runner } from "./runtime.ts";
import { generateDockerfile, generatedIgnoreRules, nodeEntrypoints, pythonEntrypoints, readNodePackage } from "./dockerfiles.ts";
import { inspectDockerfileInputs } from "./build-inputs.ts";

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
    progress: (stage: ProjectBuild["results"][number]["stage"]) => Promise<void>): Promise<NonNullable<ImportedImage["linux"]>>;
  environment?(input: Pick<InspectProject, "target" | "linux" | "windows">): Promise<BuilderEnvironment>;
  plan?(input: InspectProject, platform: Platform): Promise<BuildPlan>;
}

const builderSchema = z.object({
  Name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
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
  private readonly runtime: CliRuntime;
  private readonly run: Runner;
  private readonly config: Configuration;
  private readonly probe: Runner;

  constructor(config: Configuration, run: Runner, probeRun: Runner = run) {
    this.run = run;
    this.probe = probeRun;
    this.config = config;
    this.runtime = new CliRuntime(config, run);
  }

  async build(input: BuildProject, platform: Platform,
    progress: (stage: ProjectBuild["results"][number]["stage"]) => Promise<void>) {
    const settings = input[platform] ?? {};
    const plan = await this.plan(input, platform);
    if (plan.inputs.missing.length) throw new ManagementError(400, "missing_build_input",
      `Missing or excluded Dockerfile inputs: ${plan.inputs.missing.slice(0, 20).join(", ")}. ${plan.inputs.guidance}`);
    const directory = await projectDirectory(input.projectDirectory);
    let file = plan.dockerfile ? resolve(directory, plan.dockerfile) : undefined;
    await progress("building");
    const builder = settings.builder ?? this.config.builders[platform] ?? await this.defaultBuilder(platform);
    try { await this.run({ executable: "docker", args: ["buildx", "inspect", builder, "--bootstrap"] }); }
    catch { throw new ManagementError(503, "builder_unavailable", `BuildKit builder '${builder}' is unavailable. Configure and start a ${platform}/amd64 builder outside this app, then retry.`); }
    const temporary = await mkdtemp(join(tmpdir(), "local-container-build-"));
    try {
      if (!file) {
        file = join(temporary, `Dockerfile.${platform}`);
        const ignore = join(directory, ".dockerignore");
        if (!plan.generatedDockerfile || !plan.ignorePatterns) throw new Error("Generated Dockerfile or ignore rules are missing from the build plan.");
        await writeFile(file, plan.generatedDockerfile);
        await writeFile(`${file}.dockerignore`, `${await exists(ignore) ? await readFile(ignore, "utf8") : ""}\n${plan.ignorePatterns}\n`);
      }
      const archive = join(temporary, "image.tar");
      const image = `local-container-management/${input.id}-${platform}:local`;
      try {
        await this.run({ executable: "docker", args: [
          "buildx", "build", "--builder", builder, "--platform", `${platform}/amd64`,
          "--file", file, "--tag", image, "--output", `type=docker,dest=${archive}`, "--quiet", directory
        ] });
      } catch {
        throw new ManagementError(502, "build_failed", `${platform} BuildKit build or Docker archive export failed. Check dependencies, compiler output and builder platform/export support. Inspect the project build plan; use an explicit Dockerfile for custom build steps.`);
      }
      await progress("loading");
      await this.runtime.load(platform, archive);
      await progress("validating");
      const custom = { image, pull: false, environment: {}, ...(settings.containerPort ? { containerPort: settings.containerPort } : {}) };
      const resolvedImage = await this.runtime.validate(platform, { custom });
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
        "BuildKit availability is independent of the runtime used to import and run images.",
        ...(platform === "windows" && inspected.languages.includes("Rust")
          ? ["The generated Windows Rust recipe uses native MSVC compilation; Linux cross-compilation is not required."] : [])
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
    try { builders = await this.builders(); }
    catch (failure) {
      if (!(failure instanceof ManagementError)) throw failure;
      error = publicError(failure);
      console.error(`Build environment discovery failed (${error.code}).`);
    }
    const supported = (builder: Builder) => builder.Err ? [] : [...new Set(builder.Nodes
      .filter((node) => !node.Err && node.Status === "running").flatMap((node) => node.Platforms ?? []))];
    const compatible = (builder: Builder, platform: Platform) => supported(builder).some(
      (value) => value.replace(/^windows\([^)]+\)\//, "windows/") === `${platform}/amd64`);
    const selections = platforms(input.target ?? "both").map((platform): BuilderSelection => {
      const requested = input[platform]?.builder;
      const pinned = requested ?? this.config.builders[platform];
      const candidates = builders.filter((builder) => compatible(builder, platform));
      candidates.sort((a, b) => Number(!!b.Current) - Number(!!a.Current) || a.Name.localeCompare(b.Name));
      const selected = pinned ? builders.find((builder) => builder.Name === pinned) : candidates[0];
      const available = !!selected && compatible(selected, platform);
      return {
        platform, name: pinned ?? selected?.Name,
        source: requested ? "request" : pinned ? "configured" : "discovered", available,
        ...(!available ? { error: error ?? {
          code: "builder_unavailable",
          message: `${pinned ? `Selected builder '${pinned}' is not currently advertising` : "No running builder advertises"} ${platform}/amd64. An operator must configure/start a compatible BuildKit endpoint; check docker buildx ls and docker buildx inspect <name> --bootstrap. No per-project builder name is required.`
        } } : {})
      };
    });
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
