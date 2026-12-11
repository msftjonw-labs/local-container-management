import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { buildProject, configuration, ManagementError } from "../src/management/models.ts";
import { BuildKitProjects, inspectLocalProject } from "../src/management/projects.ts";
import type { Configuration } from "../src/management/models.ts";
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
    if (command.executable === "docker") {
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

test("BuildKit uses explicit OS builders, exports archives, loads the selected stores and validates immutable image IDs", async (t) => {
  const directory = await project(t);
  const commands: Command[] = [];
  const archives: string[] = [];
  const runner: Runner = async (command) => {
    commands.push(command);
    if (command.executable === "docker" && command.args.includes("--output")) {
      archives.push(command.args[command.args.indexOf("--output") + 1]!.slice("type=docker,dest=".length));
    }
    return { stdout: command.args.includes("inspect") && command.executable !== "docker"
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
  assert.ok(commands.some((command) => command.executable === "nerdctl" &&
    command.args.slice(0, 4).join(" ") === "--namespace test-images load --input"));
  assert.equal(archives.length, 2);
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

test("Rust projects without Dockerfiles or settings build both platforms with automatically selected compatible builders", async (t) => {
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
  const { builder, commands, files } = captureBuilds(configuration.parse({}), inventory);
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
  assert.match(files[1]!.text, /Microsoft.VisualStudio.Workload.VCTools/);
  assert.match(files[1]!.text, /x86_64-pc-windows-msvc/);
  assert.match(files[1]!.text, /vcvars64.bat && cargo build --release --bins/);
  assert.match(files[1]!.text, /\$bins.Count -ne 1/);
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
  assert.equal(commands.some((command) => command.args[1] === "ls"), false);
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
      id: "no-builder", target: "linux", projectDirectory: directory
    }), "linux", async () => {}), { code });
    assert.equal(commands.length, 1);
    assert.equal(commands[0]!.args.join(" "), "buildx ls --format json --timeout 5s");
  }
});

test("environment discovery returns real selected names and platforms without leaking endpoint diagnostics or bootstrapping", async () => {
  const { builder, commands } = captureBuilds(configuration.parse({ builders: { windows: "windows-team" } }), [
    { Name: "linux-team", Current: true, Nodes: [{ Status: "running", Platforms: ["linux/amd64"] }] },
    { Name: "windows-team", Nodes: [{ Status: "running", Platforms: ["windows/amd64"] }] },
    { Name: "broken", Err: "https://user:secret@example.invalid", Nodes: [] }
  ].map((entry) => JSON.stringify(entry)).join("\n"));
  const environment = await builder.environment();
  assert.deepEqual(environment.selections.map(({ platform, name, source, available }) => ({ platform, name, source, available })), [
    { platform: "linux", name: "linux-team", source: "discovered", available: true },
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
