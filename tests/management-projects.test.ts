import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { buildProject, configuration, ManagementError } from "../src/management/models.ts";
import { BuildKitProjects, inspectLocalProject } from "../src/management/projects.ts";
import type { BuildDiagnostic, Configuration } from "../src/management/models.ts";
import { BuildCommandError } from "../src/management/build-diagnostics.ts";
import type { Command, Runner } from "../src/management/runtime.ts";

async function project(t: TestContext, files: Record<string, string> = {
  "package.json": JSON.stringify({ devDependencies: { typescript: "*" } }),
  "Cargo.toml": '[package]\nname = "sample"\nversion = "1.0.0"\n',
  "Dockerfile.linux": "FROM scratch\n",
  [join("containers", "Dockerfile.windows")]: "FROM scratch\n"
}) {
  const directory = await mkdtemp(join(tmpdir(), "project-build-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(directory, file)), { recursive: true });
    await writeFile(join(directory, file), text);
  }
  return directory;
}

function captureBuilds(config: Configuration, inventory = "", failBuild = false) {
  const commands: Command[] = [];
  const files: { path: string; text: string; ignore?: string }[] = [];
  const builder = new BuildKitProjects(config, async (command) => {
    commands.push(command);
    if (command.executable === "docker" && command.args[0] !== "--context") {
      if (command.args[1] === "ls") return { stdout: inventory, stderr: "" };
      if (command.args[1] === "build") {
        const path = command.args[command.args.indexOf("--file") + 1]!;
        const ignore = await stat(`${path}.dockerignore`).then(() => readFile(`${path}.dockerignore`, "utf8"), (error: unknown) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
          throw error;
        });
        files.push({ path, text: await readFile(path, "utf8"), ignore });
        if (failBuild) throw new ManagementError(502, "runtime_command_failed", "Build failed.");
      }
      return { stdout: "", stderr: "" };
    }
    if (command.args.includes("info")) return { stdout: '{"OSType":"windows","Architecture":"amd64"}', stderr: "" };
    return { stdout: command.args.includes("inspect")
      ? JSON.stringify([{ Id: `sha256:${"a".repeat(64)}`, Os: command.executable === "wslc" ? "linux" : "windows", Architecture: "amd64" }])
      : "", stderr: "" };
  });
  return { builder, commands, files };
}

test("project inspection detects TypeScript and Rust without changing source files and rejects invalid roots", async (t) => {
  const directory = await project(t);
  const result = await inspectLocalProject(directory);
  assert.deepEqual(result.languages, ["TypeScript", "Rust"]);
  assert.equal(result.dockerfiles.linux, "Dockerfile.linux");
  assert.equal(result.dockerfiles.windows, join("containers", "Dockerfile.windows"));
  assert.equal(await readFile(join(directory, "Dockerfile.linux"), "utf8"), "FROM scratch\n");
  await assert.rejects(inspectLocalProject("."), { code: "invalid_project" });
  await assert.rejects(inspectLocalProject(join(directory, "missing")), { code: "project_unavailable" });
  await writeFile(join(directory, "package.json"), "invalid json");
  await assert.rejects(inspectLocalProject(directory), { code: "invalid_project" });
});

function captureWslDocker(config = configuration.parse({}), engine = { os: "linux", architecture: "x86_64", kernel: "6.18-microsoft-standard-WSL2" }) {
  const commands: Command[] = [];
  const paths = new Map<string, string>();
  const recipes: string[] = [];
  const diagnostics: BuildDiagnostic[] = [];
  const builder = new BuildKitProjects(config, async (command) => {
    commands.push(command);
    if (command.executable === "wsl") {
      if (command.args[3] === "wslpath") {
        const path = `/mnt/c/mapped path ${paths.size}`;
        paths.set(path, command.args.at(-1)!);
        return { stdout: `${path}\n`, stderr: "" };
      }
      const args = command.args.slice(6);
      if (args[0] === "info") return { stdout: JSON.stringify(engine), stderr: "" };
      if (args[1] === "ls") return {
        stdout: JSON.stringify({ Name: "default", Driver: "docker", Nodes: [{ Status: "running", Platforms: ["linux/amd64"] }] }), stderr: ""
      };
      if (args[1] === "build") {
        const recipe = paths.get(args[args.indexOf("--file") + 1]!)!;
        recipes.push(await readFile(recipe, "utf8"));
        assert.ok(paths.has(args.at(-1)!));
      }
      return { stdout: "", stderr: "" };
    }
    if (command.executable === "wslc") return {
      stdout: command.args.includes("inspect") ? JSON.stringify([{ Id: `sha256:${"a".repeat(64)}`, Os: "linux", Architecture: "amd64" }]) : "", stderr: ""
    };
    assert.fail("Default Linux builds must not call Windows Docker or the remote BuildKit endpoint.");
  });
  return { builder, commands, paths, recipes, diagnostics };
}

test("Linux build import and immutable validation use the automatically resolved WSLc default session", async (t) => {
  const directory = await project(t);
  const { builder, commands } = captureWslDocker();
  await builder.build(buildProject.parse({ id: "default-session", projectDirectory: directory, target: "linux" }),
    "linux", async () => undefined);
  const runtimeCommands = commands.filter((command) => command.executable === "wslc");
  assert.ok(runtimeCommands.some((command) => command.args[0] === "load"));
  assert.ok(runtimeCommands.some((command) => command.args.includes("inspect")));
  assert.ok(runtimeCommands.every((command) => !command.args.includes("--session")));
});

test("Linux builds default to WSL2 Docker and map generated recipes, context and archive paths before WSLc import", async (t) => {
  const directory = await project(t, {
    "Cargo.toml": '[package]\nname = "sample"\nversion = "1.0.0"\n',
    [join("src", "main.rs")]: 'fn main() { println!("hello"); }\n'
  });
  const { builder, commands, recipes, paths, diagnostics } = captureWslDocker(configuration.parse({ linuxDockerDistribution: "Ubuntu-24.04", wslcSession: "my-session" }));
  const environment = await builder.environment({ target: "linux" });
  assert.equal(environment.selections[0]?.execution, "linux-wsl-docker");
  assert.equal(environment.selections[0]?.distribution, "Ubuntu-24.04");
  assert.equal(environment.selections[0]?.available, true);
  const stages: string[] = [];
  const result = await builder.build(buildProject.parse({ id: "wsl-default", projectDirectory: directory, target: "linux" }),
    "linux", async (stage) => { stages.push(stage); }, async (entry) => { diagnostics.push(entry); });
  assert.equal(result.resolvedImage, `sha256:${"a".repeat(64)}`);
  assert.deepEqual(stages, ["building", "loading", "validating"]);
  assert.match(recipes[0]!, /FROM rust:1-bookworm/);
  const build = commands.find((command) => command.executable === "wsl" && command.args[7] === "build")!;
  assert.deepEqual(build.args.slice(0, 6), ["--distribution", "Ubuntu-24.04", "--exec", "docker", "--context", "default"]);
  assert.ok(build.args.includes("linux/amd64"));
  assert.equal(paths.get(build.args.at(-1)!), directory);
  const load = commands.find((command) => command.executable === "wslc" && command.args.includes("load"))!;
  const archive = load.args.at(-1)!;
  const save = commands.find((command) => command.executable === "wsl" && command.args[7] === "save")!;
  assert.ok(build.args.includes("--load"));
  assert.equal(paths.get(save.args[save.args.indexOf("--output") + 1]!), archive);
  assert.ok(commands.every((command) => !command.args.includes("lcm-linux-wsl")));
  assert.ok(diagnostics.some((entry) => entry.command === "wsl docker buildx build" && entry.phase === "build-export"));
  assert.doesNotMatch(JSON.stringify(diagnostics), /mapped path/);
  await assert.rejects(stat(dirname(archive)), { code: "ENOENT" });
});

test("WSL Docker defaults reject the wrong engine OS, architecture or WSL version before building or importing", async (t) => {
  const directory = await project(t);
  for (const engine of [
    { os: "windows", architecture: "amd64", kernel: "WSL2" },
    { os: "linux", architecture: "arm64", kernel: "WSL2" },
    { os: "linux", architecture: "amd64", kernel: "4.4-microsoft" }
  ]) {
    const { builder, commands } = captureWslDocker(configuration.parse({}), engine);
    assert.equal((await builder.environment({ target: "linux" })).selections[0]?.available, false);
    await assert.rejects(builder.build(buildProject.parse({ id: "wrong-engine", projectDirectory: directory, target: "linux" }), "linux", async () => {}), { code: "incompatible_builder" });
    assert.ok(commands.every((command) => command.executable === "wsl" && command.args[6] === "info"));
  }
});

test("WSL Docker failures retain build diagnostics and never silently fall back to another builder", async (t) => {
  const directory = await project(t);
  for (const fail of ["info", "build", "save"] as const) {
    const commands: Command[] = [];
    const diagnostics: BuildDiagnostic[] = [];
    const builder = new BuildKitProjects(configuration.parse({}), async (command) => {
      commands.push(command);
      if (command.args.includes(fail)) throw new BuildCommandError("runtime_command_failed", "error: deliberate WSL Docker failure PASSWORD=secret-value", 17, false, false);
      if (command.args[6] === "info") return { stdout: '{"os":"linux","architecture":"amd64","kernel":"WSL2"}', stderr: "" };
      if (command.args[7] === "ls") return { stdout: '{"Name":"default","Driver":"docker","Nodes":[{"Status":"running","Platforms":["linux/amd64"]}]}', stderr: "" };
      if (command.args[3] === "wslpath") return { stdout: "/mnt/c/build-path", stderr: "" };
      if (command.executable === "wsl" && command.args[7] === "build") return { stdout: "", stderr: "" };
      assert.fail("Unexpected fallback or runtime import.");
    });
    await assert.rejects(builder.build(buildProject.parse({ id: "wsl-failure", projectDirectory: directory, target: "linux" }), "linux",
      async () => {}, async (entry) => { diagnostics.push(entry); }), { code: fail === "info" ? "builder_unavailable" : "build_failed" });
    assert.equal(diagnostics.at(-1)?.phase, fail === "info" ? "builder" : "build-export");
    assert.equal(diagnostics.at(-1)?.exitCode, 17);
    assert.match(diagnostics.at(-1)!.output, /deliberate WSL Docker failure/);
    assert.doesNotMatch(JSON.stringify(diagnostics), /secret-value/);
    assert.ok(commands.every((command) => command.executable === "wsl"));
  }
});

test("BuildKit uses explicit OS builders, exports archives, loads the selected stores and validates immutable image IDs", async (t) => {
  const directory = await project(t);
  const commands: Command[] = [];
  const archives: string[] = [];
  const runner: Runner = async (command) => {
    commands.push(command);
    if (command.args.includes("info")) return { stdout: '{"OSType":"windows","Architecture":"amd64"}', stderr: "" };
    if (command.executable === "docker" && command.args[1] === "ls") return {
      stdout: JSON.stringify({ Name: "windows-remote", Driver: "remote", Nodes: [{ Status: "running", Platforms: ["windows/amd64"] }] }), stderr: ""
    };
    if (command.executable === "docker" && command.args.includes("--output")) {
      archives.push(command.args[command.args.indexOf("--output") + 1]!.slice("type=docker,dest=".length));
    }
    return { stdout: command.args.includes("inspect") && (command.executable !== "docker" || command.args[0] === "--context")
      ? JSON.stringify([{ Id: `sha256:${"a".repeat(64)}`, Os: command.executable === "wslc" ? "linux" : "windows", Architecture: "amd64" }]) : "", stderr: "" };
  };
  const builder = new BuildKitProjects(configuration.parse({
    namespace: "test-images", wslcSession: "test-session", profiles: { demo: { linux: { image: "demo:local" } } },
    builders: { linux: "ignored-linux-default", windows: "ignored-windows-default" }
  }), runner);
  const input = buildProject.parse({
    id: "my-app", target: "both", projectDirectory: directory,
    linux: { builder: "linux-remote", dockerfile: "Dockerfile.linux", containerPort: 80 },
    windows: { builder: "windows-remote", dockerfile: join("containers", "Dockerfile.windows") }
  });
  const stages: string[] = [];
  for (const platform of ["linux", "windows"] as const) {
    const result = await builder.build(input, platform, async (stage) => { stages.push(stage); });
    assert.equal(result.resolvedImage, `sha256:${"a".repeat(64)}`);
    assert.equal(result.pull, false);
    assert.deepEqual(result.environment, {});
    assert.ok(commands.some((command) => command.executable === "docker" &&
      command.args.includes(`${platform}/amd64`) && command.args.includes(`${platform}-remote`)));
  }
  assert.deepEqual(stages, ["building", "loading", "validating", "building", "loading", "validating"]);
  assert.ok(commands.some((command) => command.executable === "wslc" &&
    command.args.slice(0, 4).join(" ") === "--session test-session load --input"));
  assert.ok(commands.some((command) => command.executable === "docker" &&
    command.args.slice(0, 4).join(" ") === "--context default load --input"));
  assert.equal(archives.length, 2);
  assert.ok(!commands.some((command) => command.args[2] === "build"));
  for (const archive of archives) await assert.rejects(stat(dirname(archive)), { code: "ENOENT" });
});

test("builds reject Dockerfiles outside the project and report unavailable builders without loading images", async (t) => {
  const directory = await project(t);
  const commands: Command[] = [];
  const builder = new BuildKitProjects(configuration.parse({ profiles: { demo: { linux: { image: "demo" } } } }), async (command) => {
    commands.push(command);
    throw new ManagementError(502, "runtime_command_failed", "Unavailable");
  });
  const input = buildProject.parse({
    id: "my-app", target: "linux", projectDirectory: directory,
    linux: { builder: "missing-builder", dockerfile: join("..", "outside", "Dockerfile") }
  });
  await assert.rejects(builder.build(input, "linux", async () => {}), { code: "invalid_dockerfile" });
  assert.equal(commands.length, 0);
  input.linux!.dockerfile = "Dockerfile.linux";
  await assert.rejects(builder.build(input, "linux", async () => {}), { code: "builder_unavailable" });
  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.executable, "docker");
  assert.equal(buildProject.safeParse({ ...input, windows: { builder: "wrong", dockerfile: "Dockerfile.windows" } }).success, false);
});

test("per-platform diagnostics retain compiler failures and import failures without leaking raw secrets or losing phase", async (t) => {
  const directory = await project(t);
  for (const failingPhase of ["build-export", "import", "validation"] as const) {
    const diagnostics: BuildDiagnostic[] = [];
    const builder = new BuildKitProjects(configuration.parse({}), async (command) => {
      const phase = command.executable === "docker" ? command.args[1] === "build" ? "build-export" : "builder"
        : command.args.includes("load") ? "import" : "validation";
      if (phase === failingPhase) throw new BuildCommandError("runtime_command_failed",
        `${"x".repeat(40000)}\n${directory}\\src\\main.rs:10 error E0308: mismatched types\nPASSWORD=secret-value\nhttps://user:secret@example.invalid`,
        23, false, false);
      return { stdout: "", stderr: "warning: retained" };
    });
    await assert.rejects(builder.build(buildProject.parse({
      id: "diagnostic-test", projectDirectory: directory, target: "linux", linux: { builder: "linux", dockerfile: "Dockerfile.linux" }
    }), "linux", async () => {}, async (entry) => { diagnostics.push(entry); }), {
      code: failingPhase === "build-export" ? "build_failed" : "runtime_command_failed"
    });
    const last = diagnostics.at(-1)!;
    assert.equal(last.phase, failingPhase);
    assert.equal(last.exitCode, 23);
    assert.equal(last.outcome, "failed");
    assert.equal(last.output.length, 32768);
    assert.equal(last.truncated, true);
    assert.match(last.output, /error E0308: mismatched types/);
    assert.doesNotMatch(JSON.stringify(diagnostics), /secret-value|example\.invalid/);
    assert.ok(!last.output.includes(directory));
    assert.ok(diagnostics.slice(0, -1).every((entry) => entry.outcome === "succeeded"));
  }
});

  test("Windows Docker-driver builds use explicit context legacy build and image save with preserved ignore rules", async (t) => {
    const directory = await project(t, {
      "Cargo.toml": "[package]\n",
      "Dockerfile.windows": "FROM mcr.microsoft.com/windows/nanoserver:ltsc2022\n",
      ".dockerignore": "kept.txt\n",
      "Dockerfile.windows.dockerignore": "private.txt\n",
      "private.txt": "synthetic secret",
      "kept.txt": "context content"
    });
    const commands: Command[] = [];
    const diagnostics: BuildDiagnostic[] = [];
    let buildContext = "";
    const builder = new BuildKitProjects(configuration.parse({}), async (command) => {
      commands.push(command);
      if (command.args[0] === "buildx" && command.args[1] === "ls") return {
        stdout: JSON.stringify({ Name: "windows-context", Driver: "docker", Nodes: [{ Status: "running", Platforms: ["windows(10.0.26310)/amd64"] }] }), stderr: ""
      };
      if (command.args[2] === "info") return { stdout: JSON.stringify(command.args.at(-1) === "json"
        ? { OSType: "windows", Architecture: "x86_64" } : { os: "windows", architecture: "x86_64" }), stderr: "" };
      if (command.args[2] === "build") {
        assert.equal(command.env?.DOCKER_BUILDKIT, "0");
        assert.deepEqual(command.args.slice(0, 5), ["--context", "windows-context", "build", "--isolation", "hyperv"]);
        assert.equal(command.args[command.args.indexOf("--memory") + 1], "4g");
        buildContext = command.args.at(-1)!;
        assert.equal(await readFile(join(buildContext, "kept.txt"), "utf8"), "context content");
        await assert.rejects(stat(join(buildContext, "private.txt")), { code: "ENOENT" });
        assert.equal(await readFile(join(buildContext, ".dockerignore"), "utf8"), "private.txt\n");
      }
      if (command.args[2] === "image") assert.ok(commands.some((entry) => entry.args[2] === "build"));
      if (command.args[2] === "image" && command.args[3] === "inspect") return {
        stdout: JSON.stringify([{ Id: `sha256:${"a".repeat(64)}`, Os: "windows", Architecture: "amd64" }]), stderr: ""
      };
      return { stdout: "", stderr: "" };
    });
    const input = buildProject.parse({ id: "legacy-test", projectDirectory: directory, target: "windows" });
    const result = await builder.build(input, "windows", async () => {}, async (entry) => { diagnostics.push(entry); });
    assert.equal(result.resolvedImage, `sha256:${"a".repeat(64)}`);
    assert.ok(commands.some((entry) => entry.args.slice(0, 4).join(" ") === "--context windows-context image save"));
    assert.ok(!commands.some((entry) => entry.args[0] === "buildx" && entry.args[1] === "build"));
    assert.deepEqual(diagnostics.map((entry) => entry.command), ["docker info", "docker build", "docker image save", "docker info", "docker load", "docker info", "docker image inspect"]);
    assert.equal(await readFile(join(directory, ".dockerignore"), "utf8"), "kept.txt\n");
    await assert.rejects(stat(buildContext), { code: "ENOENT" });
    assert.equal((await builder.environment({ target: "windows" })).selections[0]!.execution, "windows-docker-legacy");
  });

  test("legacy Windows build and save failures do not import or fall back to BuildKit", async (t) => {
    const directory = await project(t);
    for (const fail of ["build", "save", "engine"] as const) {
      const commands: Command[] = [];
      const diagnostics: BuildDiagnostic[] = [];
      const builder = new BuildKitProjects(configuration.parse({}), async (command) => {
        commands.push(command);
        if (command.args[1] === "ls") return {
          stdout: JSON.stringify({ Name: "windows-context", Driver: "docker", Nodes: [] }), stderr: ""
        };
        if (command.args[2] === "info") return { stdout: JSON.stringify({ os: fail === "engine" ? "linux" : "windows", architecture: "amd64" }), stderr: "" };
        if (command.args.includes(fail)) throw new BuildCommandError("runtime_command_failed", "error: deliberate command failure", 1, false, false);
        return { stdout: "", stderr: "" };
      });

      await assert.rejects(builder.build(buildProject.parse({
        id: "legacy-failed", projectDirectory: directory, target: "windows", windows: { builder: "windows-context", dockerfile: "containers\\Dockerfile.windows" }
      }), "windows", async () => {}, async (entry) => { diagnostics.push(entry); }), { code: fail === "engine" ? "incompatible_builder" : "build_failed" });
      assert.ok(!commands.some((entry) => entry.args.includes("load")));
      assert.ok(!commands.some((entry) => entry.args[0] === "buildx" && entry.args[1] === "build"));
      if (fail === "build") assert.ok(!commands.some((entry) => entry.args.includes("save")));
      if (fail !== "engine") assert.match(diagnostics.at(-1)!.output, /deliberate command failure/);
    }
  });
test("legacy Windows builds preserve generated recipes and secret exclusions without changing existing project recipes", async (t) => {
  const directory = await project(t, {
    "server.js": "console.log('hello');\n",
    "Dockerfile.windows": "FROM scratch\n",
    ".dockerignore": "excluded.txt\n",
    "excluded.txt": "excluded content",
    ".env": "APP_PASSWORD=synthetic-value"
  });
  const builder = new BuildKitProjects(configuration.parse({}), async (command) => {
    if (command.args[1] === "ls") return {
      stdout: JSON.stringify({ Name: "windows-context", Driver: "docker", Nodes: [{ Status: "running", Platforms: ["windows/amd64"] }] }), stderr: ""
    };
    if (command.args[2] === "info") return { stdout: command.args.at(-1) === "json"
      ? '{"OSType":"windows","Architecture":"amd64"}' : '{"os":"windows","architecture":"amd64"}', stderr: "" };
    if (command.args[2] === "build") {
      const context = command.args.at(-1)!;
      const recipe = command.args[command.args.indexOf("--file") + 1]!;
      assert.match(await readFile(recipe, "utf8"), /server\.js/);
      assert.equal(await readFile(join(context, "server.js"), "utf8"), "console.log('hello');\n");
      for (const file of [".env", "excluded.txt"]) await assert.rejects(stat(join(context, file)), { code: "ENOENT" });
      assert.match(await readFile(join(context, ".dockerignore"), "utf8"), /excluded\.txt/);
    }
    if (command.args[2] === "image" && command.args[3] === "inspect") return {
      stdout: JSON.stringify([{ Id: `sha256:${"a".repeat(64)}`, Os: "windows", Architecture: "amd64" }]), stderr: ""
    };
    return { stdout: "", stderr: "" };
  });
  await builder.build(buildProject.parse({
    id: "generated-legacy", projectDirectory: directory, target: "windows", windows: { dockerfileMode: "generated" }
  }), "windows", async () => {});
  assert.equal(await readFile(join(directory, "Dockerfile.windows"), "utf8"), "FROM scratch\n");
  assert.equal(await readFile(join(directory, ".dockerignore"), "utf8"), "excluded.txt\n");
});

test("Rust projects without Dockerfiles build both platforms with configured Linux and discovered Windows builders", async (t) => {
  const directory = await project(t, {
    "Cargo.toml": '[package]\nname = "sample"\nversion = "1.0.0"\n',
    [join("src", "main.rs")]: 'fn main() { println!("hello"); }\n',
    ".dockerignore": "private-data\n!target/\n"
  });
  const inventory = [
    { Name: "bad-current", Current: true, Err: "unreachable", Nodes: [{ Status: "running", Platforms: ["linux/amd64", "windows/amd64"] }] },
    { Name: "a-linux", Nodes: [{ Status: "running", Platforms: ["linux/amd64"] }] },
    { Name: "z-linux-current", Current: true, Nodes: [{ Status: "running", Platforms: ["linux/amd64", "linux/arm64"] }] },
    { Name: "z-windows", Nodes: [{ Status: "running", Platforms: ["windows/amd64"] }] },
    { Name: "a-windows", Nodes: [{ Status: "running", Platforms: ["linux/arm64"] }, { Status: "running", Platforms: ["windows/amd64"] }] }
  ].map((entry) => JSON.stringify(entry)).join("\n");
  const { builder, commands, files } = captureBuilds(configuration.parse({ builders: { linux: "z-linux-current" } }), inventory);
  const input = buildProject.parse({ id: "rust-app", target: "both", projectDirectory: directory });
  const original = await readdir(directory, { recursive: true });
  for (const platform of ["linux", "windows"] as const) {
    const result = await builder.build(input, platform, async () => {});
    assert.equal(result.resolvedImage, `sha256:${"a".repeat(64)}`);
    const build = commands.find((command) => command.args[1] === "build" && command.args.includes(`${platform}/amd64`))!;
    assert.equal(build.args[build.args.indexOf("--builder") + 1], platform === "linux" ? "z-linux-current" : "a-windows");
    assert.equal(build.args.at(-1), directory);
  }
  assert.match(files[0]!.text, /FROM rust:1-bookworm/);
  assert.match(files[0]!.text, /cargo build --release --bins/);
  assert.match(files[0]!.text, /test "\$\(wc -l < \/tmp\/lcm-binaries\)" -eq 1/);
  assert.match(files[1]!.text, /windowsservercore-ltsc2022/);
  const installer = Buffer.from(files[1]!.text.match(/-EncodedCommand (\S+)/)![1]!, "base64").toString("utf16le");
  assert.match(installer, /Microsoft.VisualStudio.Workload.VCTools/);
  assert.match(files[1]!.text, /x86_64-pc-windows-msvc/);
  assert.match(files[1]!.text, /vcvars64.bat && cargo build --release --bins/);
  assert.match(files[1]!.text, /\$bins.Count -ne 1/);
  assert.match(files[1]!.text, /ENV RUSTFLAGS="-C target-feature=\+crt-static"/);
  assert.match(files[1]!.text, /RUN set "PATH=C:\\cargo\\bin;%PATH%" && call/);
  assert.doesNotMatch(files[1]!.text, /ENV PATH=/);
  assert.match(files[1]!.text, /FROM mcr\.microsoft\.com\/windows\/nanoserver:ltsc2022\nWORKDIR C:\/app\nCOPY --from=build/);
  assert.match(files[1]!.text, /USER ContainerUser/);
  assert.deepEqual(JSON.parse(files[1]!.text.trim().split("\n").at(-1)!.slice(4)), ["C:\\app\\lcm-app.exe"]);
  for (const file of files) {
    assert.match(file.ignore!, /private-data\n!target\/\n/);
    assert.match(file.ignore!, /\*\*\/target/);
    assert.match(file.ignore!, /\*\*\/\.env/);
    await assert.rejects(stat(dirname(file.path)), { code: "ENOENT" });
  }
  assert.deepEqual(await readdir(directory, { recursive: true }), original);
});

test("per-OS configuration defaults discover existing Dockerfiles without requiring project settings", async (t) => {
  const directory = await project(t);
  const { builder, commands, files } = captureBuilds(configuration.parse({
    builders: { linux: "default-linux", windows: "default-windows" }
  }));
  const input = buildProject.parse({ id: "existing", target: "both", projectDirectory: directory });
  for (const platform of ["linux", "windows"] as const) {
    await builder.build(input, platform, async () => {});
    assert.ok(commands.some((command) => command.args.join(" ") === `buildx inspect default-${platform} --bootstrap`));
  }
  assert.equal(commands.filter((command) => command.args[1] === "ls").length, 1);
  assert.equal(files[0]!.path, join(directory, "Dockerfile.linux"));
  assert.equal(files[1]!.path, join(directory, "containers", "Dockerfile.windows"));
  assert.equal(files[0]!.text, "FROM scratch\n");
  assert.equal(files[1]!.text, "FROM scratch\n");
});

test("npm-based TypeScript apps generate OS-specific build and startup commands and preserve port settings", async (t) => {
  const directory = await project(t, {
    "package.json": JSON.stringify({ scripts: { start: "node dist/server.js", build: "tsc" }, devDependencies: { typescript: "*" } }),
    "package-lock.json": "{}\n"
  });
  const { builder, files } = captureBuilds(configuration.parse({ builders: { linux: "linux", windows: "windows" } }));
  const input = buildProject.parse({
    id: "node-app", target: "both", projectDirectory: directory, linux: { containerPort: 3000 }, windows: {}
  });
  for (const platform of ["linux", "windows"] as const) {
    const image = await builder.build(input, platform, async () => {});
    assert.equal(image.containerPort, platform === "linux" ? 3000 : undefined);
  }
  for (const file of files) {
    assert.match(file.text, /RUN npm ci\nRUN npm run build --if-present/);
    assert.match(file.ignore!, /\*\*\/node_modules/);
  }
  assert.match(files[0]!.text, /EXPOSE 3000\nCMD \["npm","start"\]/);
  assert.match(files[1]!.text, /Node.js archive checksum mismatch/);
  assert.deepEqual(JSON.parse(files[1]!.text.trim().split("\n").at(-1)!.slice(4)), ["cmd", "/S", "/C", "npm start"]);
});

test("Node.js apps without a start script can use a JavaScript entry point", async (t) => {
  const directory = await project(t, { "package.json": JSON.stringify({ main: "server.js" }), "server.js": "" });
  const { builder, files } = captureBuilds(configuration.parse({ builders: { linux: "linux" } }));
  await builder.build(buildProject.parse({ id: "node-app", target: "linux", projectDirectory: directory }), "linux", async () => {});
  assert.match(files[0]!.text, /RUN npm install/);
  assert.match(files[0]!.text, /CMD \["node","server.js"\]/);
});

test("unsupported, mixed, and ambiguous Node.js projects require an explicit Dockerfile rather than guessing", async (t) => {
  const cases: Record<string, string>[] = [
    { "main.rb": "" },
    { "Cargo.toml": "[package]\n", "package.json": "{}" },
    { "package.json": "{}" },
    { "package.json": JSON.stringify({ scripts: { start: "node app.js" }, packageManager: "pnpm@10.0.0" }) }
  ];
  for (const files of cases) {
    const directory = await project(t, files);
    const { builder, commands } = captureBuilds(configuration.parse({ builders: { linux: "linux" } }));
    await assert.rejects(builder.build(buildProject.parse({
      id: "unsupported", target: "linux", projectDirectory: directory
    }), "linux", async () => {}), { code: "dockerfile_required" });
    assert.equal(commands.some((command) => command.args[1] === "build"), false);
  }
});

test("builder discovery reports missing platforms and malformed inventory without building or importing", async (t) => {
  const directory = await project(t);
  for (const [inventory, code] of [
    ["", "builder_unavailable"],
    [JSON.stringify({ Name: "linux", Nodes: [{ Status: "running", Platforms: ["linux/arm64"] }] }), "builder_unavailable"],
    [JSON.stringify({ Name: "linux", Nodes: [{ Status: "running", Err: "denied", Platforms: ["linux/amd64"] }] }), "builder_unavailable"],
    [JSON.stringify({ Name: "linux", Nodes: [{ Status: "stopped", Platforms: ["linux/amd64"] }] }), "builder_unavailable"],
    ["not-json", "invalid_builder_inventory"],
    ['{"Name":"missing-nodes"}', "invalid_builder_inventory"]
  ]) {
    const { builder, commands } = captureBuilds(configuration.parse({}), inventory);
    await assert.rejects(builder.build(buildProject.parse({
      id: "no-builder", target: "windows", projectDirectory: directory
    }), "windows", async () => {}), { code });
    assert.equal(commands.length, 1);
    assert.equal(commands[0]!.args.join(" "), "buildx ls --format json --timeout 5s");
  }
});

test("environment discovery returns real selected names and platforms without leaking endpoint diagnostics or bootstrapping", async () => {
  const { builder, commands } = captureBuilds(configuration.parse({ builders: { linux: "linux-team", windows: "windows-team" } }), [
    { Name: "linux-team", Current: true, Nodes: [{ Status: "running", Platforms: ["linux/amd64"] }] },
    { Name: "windows-team", Nodes: [{ Status: "running", Platforms: ["windows/amd64"] }] },
    { Name: "broken", Err: "https://user:secret@example.invalid", Nodes: [] }
  ].map((entry) => JSON.stringify(entry)).join("\n"));
  const environment = await builder.environment();
  assert.deepEqual(environment.selections.map(({ platform, name, source, available }) => ({ platform, name, source, available })), [
    { platform: "linux", name: "linux-team", source: "configured", available: true },
    { platform: "windows", name: "windows-team", source: "configured", available: true }
  ]);
  assert.ok(environment.builders.find((entry) => entry.name === "broken")?.error);
  assert.doesNotMatch(JSON.stringify(environment), /user:secret|example.invalid/);
  assert.deepEqual(commands.map((command) => command.args), [["buildx", "ls", "--format", "json", "--timeout", "5s"]]);
  const override = await builder.environment({ target: "windows", windows: { builder: "missing" } });
  assert.equal(override.selections[0]!.name, "missing");
  assert.equal(override.selections[0]!.source, "request");
  assert.equal(override.selections[0]!.available, false);
});

test("Windows builder selection accepts OS-version-qualified amd64 platforms without accepting incompatible nodes", async () => {
  const inventory = [
    { Name: "arm-current", Current: true, Nodes: [{ Status: "running", Platforms: ["windows(10.0.26310)/arm64"] }] },
    { Name: "stopped", Nodes: [{ Status: "stopped", Platforms: ["windows(10.0.26310)/amd64"] }] },
    { Name: "windows", Nodes: [{ Status: "running", Platforms: ["windows(10.0.26310)/amd64"] }] }
  ].map((entry) => JSON.stringify(entry)).join("\n");
  for (const settings of [{}, { builders: { windows: "windows" } }]) {
    const { builder } = captureBuilds(configuration.parse(settings), inventory);
    const environment = await builder.environment({ target: "windows" });
    assert.equal(environment.selections[0]!.name, "windows");
    assert.equal(environment.selections[0]!.available, true);
    assert.deepEqual(environment.builders.find((entry) => entry.name === "windows")!.platforms, ["windows(10.0.26310)/amd64"]);
    const incompatible = await builder.environment({ target: "windows", windows: { builder: "arm-current" } });
    assert.equal(incompatible.selections[0]!.available, false);
    const stopped = await builder.environment({ target: "windows", windows: { builder: "stopped" } });
    assert.equal(stopped.selections[0]!.available, false);
    const linux = await builder.environment({ target: "linux", linux: { builder: "windows" } });
    assert.equal(linux.selections[0]!.available, false);
    const requested = await builder.environment({ target: "windows", windows: { builder: "windows" } });
    assert.equal(requested.selections[0]!.available, true);
  }
});

test("Dockerfile modes expose missing host artifacts and allow explicit native source generation without overwriting existing recipes", async (t) => {
  const original = 'FROM mcr.microsoft.com/windows/servercore:ltsc2022\nCOPY ["artifacts/server app.exe", "C:/app/server.exe"]\n';
  const directory = await project(t, { "Cargo.toml": "[package]\n", "Dockerfile.windows": original });
  const { builder, commands, files } = captureBuilds(configuration.parse({ builders: { windows: "windows" } }));
  const input = buildProject.parse({ id: "rust-server", projectDirectory: directory, target: "windows" });
  const existing = await builder.plan(input, "windows");
  assert.equal(existing.strategy, "existing");
  assert.deepEqual(existing.inputs.missing, ["artifacts/server app.exe"]);
  await assert.rejects(builder.build(input, "windows", async () => {}), { code: "missing_build_input" });
  assert.equal(commands.length, 0);
  input.windows = { dockerfileMode: "generated" };
  const generated = await builder.plan(input, "windows");
  assert.equal(generated.strategy, "generated");
  assert.match(generated.generatedDockerfile!, /vcvars64.bat && cargo build --release --bins/);
  assert.ok(generated.notes.some((note) => note.includes("Linux cross-compilation is not required")));
  await builder.build(input, "windows", async () => {});
  assert.doesNotMatch(files[0]!.text, /artifacts\/server app.exe/);
  assert.equal(await readFile(join(directory, "Dockerfile.windows"), "utf8"), original);
  assert.equal(buildProject.safeParse({ ...input, windows: { dockerfileMode: "generated", dockerfile: "Dockerfile.windows" } }).success, false);
  await assert.rejects(builder.plan({ ...input, linux: { dockerfileMode: "existing" } }, "linux"), { code: "dockerfile_required" });
});

test("COPY preflight handles stages, JSON paths, wildcards, Dockerfile-specific ignore rules and unresolved dependencies", async (t) => {
  const directory = await project(t, {
    "Dockerfile": 'FROM scratch AS build\nCOPY --from=build /out/server.exe /app/\nCOPY ["artifacts/a b.exe", "/app/"]\nCOPY artifacts/*.txt /app/\nCOPY $SOURCE /app/\nADD https://example.invalid/archive.tar /app/\n',
    [join("artifacts", "a b.exe")]: "", [join("artifacts", "config.txt")]: "",
    ".dockerignore": "artifacts\n",
    "Dockerfile.dockerignore": "artifacts/*\n!artifacts/a b.exe\n!artifacts/config.txt\n"
  });
  const { builder } = captureBuilds(configuration.parse({}));
  const input = { projectDirectory: directory };
  const plan = await builder.plan(input, "linux");
  assert.deepEqual(plan.inputs.missing, []);
  assert.equal(plan.inputs.unresolved.length, 2);
  await writeFile(join(directory, "Dockerfile.dockerignore"), "artifacts/*\n");
  const excluded = await builder.plan(input, "linux");
  assert.deepEqual(excluded.inputs.missing, ["artifacts/a b.exe", "artifacts/*.txt"]);
});

test("failed builds clean up generated Dockerfiles and never import an image", async (t) => {
  const directory = await project(t, { "Cargo.toml": "[package]\n" });
  const { builder, commands, files } = captureBuilds(configuration.parse({ builders: { linux: "linux" } }), "", true);
  await assert.rejects(builder.build(buildProject.parse({
    id: "failed", target: "linux", projectDirectory: directory
  }), "linux", async () => {}), { code: "build_failed" });
  assert.equal(files.length, 1);
  await assert.rejects(stat(dirname(files[0]!.path)), { code: "ENOENT" });
  assert.equal(commands.some((command) => command.args.includes("load")), false);
});

test("additional CLI/server languages generate buildable context and OS-specific startup commands without project changes", async (t) => {
  const cases: {
    name: string; language: string; sources: Record<string, string>;
    build: RegExp; commands: { linux: string[]; windows: string[] }; ignores?: string[];
  }[] = [
    {
      name: "standalone JavaScript", language: "JavaScript / Node.js",
      sources: { "server.mjs": 'console.log("hello");\n' },
      build: /COPY \. \./,
      commands: { linux: ["node", "server.mjs"], windows: ["node", "server.mjs"] }
    },
    {
      name: "Kotlin Gradle application", language: "Kotlin",
      sources: { "build.gradle.kts": 'plugins { kotlin("jvm") version "2.2.0"; application }\n' },
      build: /RUN gradle --no-daemon installDist/,
      commands: { linux: ["sh", "/lcm-dist/bin/lcm-start"], windows: ["cmd", "/S", "/C", "C:\\lcm-dist\\bin\\lcm-start.bat"] },
      ignores: ["**/.gradle", "**/build"]
    },
    {
      name: "Dart console app", language: "Dart",
      sources: { "pubspec.yaml": "name: example\n", [join("bin", "server.dart")]: "void main() {}\n" },
      build: /RUN dart pub get\nRUN dart compile exe "bin\/server.dart" -o/,
      commands: { linux: ["/lcm-app"], windows: ["C:\\lcm-app.exe"] },
      ignores: ["**/.dart_tool", "**/build"]
    },
    {
      name: "Python script with requirements", language: "Python",
      sources: { "requirements.txt": "", "main.py": 'print("hello")\n' },
      build: /RUN python -m pip install --no-cache-dir -r requirements.txt/,
      commands: { linux: ["python", "-u", "main.py"], windows: ["python", "-u", "main.py"] },
      ignores: ["**/.venv", "**/__pycache__"]
    },
    {
      name: "Go cmd application", language: "Go",
      sources: { "go.mod": "module example.com/app\n\ngo 1.24\n", [join("cmd", "service", "main.go")]: "package main\nfunc main() {}\n" },
      build: /RUN go build -o (\/lcm-app|C:\/lcm-app.exe) "\.\/cmd\/service"/,
      commands: { linux: ["/lcm-app"], windows: ["C:\\lcm-app.exe"] }
    },
    {
      name: "C# executable alongside solution", language: "C#",
      sources: {
        "Application.csproj": '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType></PropertyGroup></Project>',
        "Application.sln": "", "Program.cs": 'System.Console.WriteLine("hello");\n'
      },
      build: /RUN dotnet publish "\.\/Application.csproj" --configuration Release/,
      commands: { linux: ["/lcm-out/lcm-app"], windows: ["C:\\lcm-out\\lcm-app.exe"] },
      ignores: ["**/bin", "**/obj"]
    }
  ];
  for (const entry of cases) await t.test(entry.name, async (t) => {
    const directory = await project(t, entry.sources);
    const original = await readdir(directory, { recursive: true });
    assert.deepEqual((await inspectLocalProject(directory)).languages, [entry.language]);
    const { builder, commands, files } = captureBuilds(configuration.parse({
      builders: { linux: "linux", windows: "windows" }
    }));
    const input = buildProject.parse({
      id: "extra-language", projectDirectory: directory, target: "both",
      linux: { containerPort: 8080 }, windows: { containerPort: 8080 }
    });
    for (const [index, platform] of (["linux", "windows"] as const).entries()) {
      const image = await builder.build(input, platform, async () => {});
      assert.equal(image.containerPort, 8080);
      const file = files[index]!;
      assert.match(file.text, entry.build);
      assert.match(file.text, /EXPOSE 8080\nCMD /);
      assert.deepEqual(JSON.parse(file.text.trim().split("\n").at(-1)!.slice(4)), entry.commands[platform]);
      for (const ignore of entry.ignores ?? []) assert.ok(file.ignore!.split("\n").includes(ignore));
      if (entry.language === "Dart") assert.equal(file.ignore!.split("\n").includes("**/bin"), false);
      if (entry.name === "standalone JavaScript") assert.doesNotMatch(file.text, /RUN npm/);
      if (entry.language === "Go") assert.ok(file.text.includes(platform === "linux" ? "/lcm-app" : "C:/lcm-app.exe"));
      if (entry.language === "C#") assert.ok(file.text.includes(`--runtime ${platform === "linux" ? "linux-x64" : "win-x64"} --self-contained true`));
      await assert.rejects(stat(dirname(file.path)), { code: "ENOENT" });
    }
    assert.equal(commands.filter((command) => command.args.includes("load")).length, 2);
    assert.deepEqual(await readdir(directory, { recursive: true }), original);
  });
});

test("Kotlin prefers each platform's Gradle wrapper over installing or selecting another Gradle version", async (t) => {
  const directory = await project(t, {
    "build.gradle": "apply plugin: 'application'\n", "gradlew": "#!/bin/sh\n", "gradlew.bat": "@echo off\n"
  });
  const { builder, files } = captureBuilds(configuration.parse({ builders: { linux: "linux", windows: "windows" } }));
  const input = buildProject.parse({ id: "kotlin-wrapped", target: "both", projectDirectory: directory });
  await builder.build(input, "linux", async () => {});
  await builder.build(input, "windows", async () => {});
  assert.match(files[0]!.text, /RUN sh \.\/gradlew --no-daemon installDist/);
  assert.match(files[1]!.text, /RUN gradlew.bat --no-daemon installDist/);
  assert.doesNotMatch(files[1]!.text, /services.gradle.org/);
});

test("Python packages can install a pyproject and run a root __main__, and Go can build root or cmd/main.go apps", async (t) => {
  const cases: { sources: Record<string, string>; build: RegExp; command: string[] }[] = [
    { sources: { "pyproject.toml": "[project]\nname = 'example'\n", "__main__.py": "" },
      build: /RUN python -m pip install --no-cache-dir \./, command: ["python", "-u", "."] },
    { sources: { "go.mod": "module example\n", "main.go": "" },
      build: /RUN go build -o \/lcm-app "\."/ , command: ["/lcm-app"] },
    { sources: { "go.mod": "module example\n", [join("cmd", "main.go")]: "", [join("cmd", "README.md")]: "" },
      build: /RUN go build -o \/lcm-app "\.\/cmd"/, command: ["/lcm-app"] }
  ];
  for (const entry of cases) {
    const directory = await project(t, entry.sources);
    const { builder, files } = captureBuilds(configuration.parse({ builders: { linux: "linux" } }));
    await builder.build(buildProject.parse({ id: "entry-layout", target: "linux", projectDirectory: directory }), "linux", async () => {});
    assert.match(files[0]!.text, entry.build);
    assert.deepEqual(JSON.parse(files[0]!.text.trim().split("\n").at(-1)!.slice(4)), entry.command);
  }
});

test("ambiguous or missing entrypoints fail explicitly instead of producing an arbitrary application image", async (t) => {
  const cases: Record<string, string>[] = [
    { "requirements.txt": "" },
    { "main.py": "", "app.py": "" },
    { "go.mod": "module example\n", [join("cmd", "one", "main.go")]: "", [join("cmd", "two", "main.go")]: "" },
    { "pubspec.yaml": "name: example\n", [join("bin", "one.dart")]: "", [join("bin", "two.dart")]: "" },
    { "pubspec.yaml": "name: example\n", [join("bin", "bad&name.dart")]: "" },
    { "One.csproj": "", "Two.csproj": "" },
    { "go.mod": "module example\n", "main.go": "", "main.py": "" }
  ];
  for (const sources of cases) {
    const directory = await project(t, sources);
    const { builder, commands } = captureBuilds(configuration.parse({ builders: { linux: "linux" } }));
    await assert.rejects(builder.build(buildProject.parse({
      id: "ambiguous", target: "linux", projectDirectory: directory
    }), "linux", async () => {}), { code: "dockerfile_required" });
    assert.equal(commands.some((command) => command.args[1] === "build"), false);
  }
});
