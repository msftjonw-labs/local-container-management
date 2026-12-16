import assert from "node:assert/strict";
import { test } from "node:test";
import { configuration, ManagementError } from "../src/management/models.ts";
import { CliRuntime, containerName } from "../src/management/runtime.ts";
import type { Command, Runner } from "../src/management/runtime.ts";

const manager = "12345678-1234-4234-8234-123456789012";
const secret = "application-secret-not-for-api-responses";
const config = configuration.parse({
  namespace: "owned",
  windowsDockerContext: "owned",
  profiles: {
    demo: {
      linux: { image: "app-linux:local", environment: { Api__Key: "APP_KEY" } },
      windows: { image: "app-windows:local", environment: { Api__Key: "APP_KEY" } }
    }
  }
});

test("configuration supports an empty profile catalog", () => {
  assert.deepEqual(configuration.parse({}).profiles, {});
});

test("disposable image validation rejects implicit volumes and enforces platform/architecture without pulling", async () => {
  for (const [metadata, expected] of [
    [{ Os: "linux", Architecture: "amd64", Config: { Volumes: { "/data": {} } } }, "test_image_volumes"],
    [{ Os: "linux", Architecture: "amd64" }, "test_image_volumes"],
    [{ Os: "windows", Architecture: "amd64", Config: {} }, "incompatible_image"],
    [{ Os: "linux", Architecture: "arm64", Config: {} }, "incompatible_image"],
    [{ Os: "linux", Architecture: "amd64", Config: {} }, undefined]
  ] as const) {
    const commands: Command[] = [];
    const id = `sha256:${"a".repeat(64)}`;
    const runtime = new CliRuntime(configuration.parse({}), async (command) => {
      commands.push(command);
      return { stdout: JSON.stringify([{ Id: id, ...metadata }]), stderr: "" };
    });
    const validating = runtime.validate("linux", { custom: { image: "demo:test", resolvedImage: id, pull: false, environment: {} } }, true);
    if (expected) await assert.rejects(validating, { code: expected });
    else assert.equal(await validating, id);
    assert.deepEqual(commands.map((entry) => entry.args), [["image", "inspect", id]]);
  }
});

test("image deletion resolves exact aliases and targets only immutable IDs without force on each runtime", async () => {
  const id = `sha256:${"b".repeat(64)}`;
  for (const platform of ["linux", "windows"] as const) {
    const commands: Command[] = [];
    const settings = configuration.parse({ windowsDockerContext: "owned", wslcSession: "selected" });
    const runtime = new CliRuntime(settings, async (command) => {
      commands.push(command);
      const args = command.args.slice(2);
      return { stdout: args[0] === "info" ? '{"OSType":"windows","Architecture":"amd64"}'
        : args[0] === "image" && args[1] === "inspect"
          ? JSON.stringify([{ Id: id, RepoTags: ["docker.io/library/app:local", "alias:local"], RepoDigests: ["app@sha256:digest"] }])
          : "", stderr: "" };
    });
    assert.deepEqual(await runtime.imageIdentity(platform, "app:local"), {
      id, references: ["docker.io/library/app:local", "alias:local", "app@sha256:digest"]
    });
    await assert.rejects(runtime.imageIdentity(platform, "app"), { code: "image_changed" });
    await runtime.removeImage(platform, id);
    assert.deepEqual(commands.at(-1), {
      executable: platform === "linux" ? "wslc" : "docker",
      args: [platform === "linux" ? "--session" : "--context", platform === "linux" ? "selected" : "owned", "image", "rm", id],
      env: undefined
    });
    assert.ok(commands.every((command) => !command.args.includes("--force")));
  }
});

test("detailed image inventory retains full tags/digests, deduplicates images and includes untagged and in-use images", async () => {
  const first = `sha256:${"a".repeat(64)}`;
  const second = `sha256:${"b".repeat(64)}`;
  const digest = `sha256:${"d".repeat(64)}`;
  for (const array of [false, true]) {
    const commands: Command[] = [];
    const runtime = new CliRuntime(configuration.parse({}), async (command) => {
      commands.push(command);
      const args = command.args;
      let output: unknown;
      if (args[0] === "images") {
        const rows = [{ ID: first }, { ID: first }, { ID: second }];
        return { stdout: array ? JSON.stringify(rows) : rows.map((row) => JSON.stringify(row)).join("\n"), stderr: "" };
      }
      if (args[0] === "ps") output = [{ ID: "external", Names: "external" }];
      else if (args[0] === "inspect") output = [{ Image: first }];
      else output = [{ Id: args[2], RepoTags: args[2] === first ? ["app:test", "app:alias"] : null,
        RepoDigests: args[2] === first ? [`app@${digest}`] : null }];
      return { stdout: JSON.stringify(output), stderr: "" };
    });
    assert.deepEqual(await runtime.imageInventory("linux"), [
      { id: first, references: ["app:test", "app:alias", `app@${digest}`], inUse: true },
      { id: second, references: [], inUse: false }
    ]);
    assert.deepEqual(commands[0]?.args, ["images", "--no-trunc", "--format", "json"]);
    assert.equal(commands.filter((command) => command.args[0] === "image").length, 2);
  }
});

test("image deletion rejects running/stopped users, malformed metadata and native failures without other mutations", async () => {
  const id = `sha256:${"a".repeat(64)}`;
  for (const mode of ["running", "stopped", "malformed", "native-failure"]) {
    const commands: Command[] = [];
    const runtime = new CliRuntime(configuration.parse({}), async (command) => {
      commands.push(command);
      if (command.args[0] === "ps") return {
        stdout: mode === "native-failure" ? "" : JSON.stringify([{ ID: "container", Names: "external" }]), stderr: ""
      };
      if (command.args[0] === "inspect") return {
        stdout: JSON.stringify([{ Image: mode === "malformed" ? "bad" : id, State: { Running: mode === "running" } }]), stderr: ""
      };
      throw new ManagementError(502, "runtime_command_failed", "Deletion refused.");
    });
    await assert.rejects(runtime.removeImage("linux", id), {
      code: mode === "malformed" ? "runtime_output_invalid" : mode === "native-failure" ? "runtime_command_failed" : "image_in_use"
    });
    assert.equal(commands.filter((command) => command.args[0] === "image").length, mode === "native-failure" ? 1 : 0);
    assert.ok(commands.every((command) => !command.args.includes("stop") && !command.args.includes("--force")));
  }
});

test("Linux operations use WSLc automatic persistent default session resolution after cold starts", async () => {
  const { runtime, commands } = fixture();
  await runtime.probe("linux");
  await runtime.load("linux", "C:\\images\\linux.tar");
  await runtime.create("linux", manager, "demo", { profile: "demo", hostPort: 18080 });
  const reconnected = new CliRuntime(config, async (command) => {
    commands.push(command);
    return { stdout: "", stderr: "" };
  });
  await reconnected.probe("linux");
  const linux = commands.filter((command) => command.executable === "wslc");
  assert.ok(linux.some((command) => command.args[0] === "load"));
  assert.ok(linux.some((command) => command.args[0] === "run"));
  assert.ok(linux.every((command) => !command.args.includes("--session")));
});

test("Windows commands reject non-Windows engines before touching their containers", async () => {
  for (const metadata of [
    { OSType: "linux", Architecture: "x86_64" },
    { OSType: "windows", Architecture: "arm64" }
  ]) {
    const commands: Command[] = [];
    const runtime = new CliRuntime(config, async (command) => {
      commands.push(command);
      return { stdout: JSON.stringify(metadata), stderr: "" };
    });
    await assert.rejects(runtime.create("windows", manager, "demo", { profile: "demo" }), { code: "incompatible_runtime" });
    assert.deepEqual(commands.map((command) => command.args), [["--context", "owned", "info", "--format", "json"]]);
  }
});

test("Windows verifies the selected context again if its engine changes between requests", async () => {
  let os = "windows";
  const commands: Command[] = [];
  const runtime = new CliRuntime(config, async (command) => {
    commands.push(command);
    return { stdout: command.args.includes("info") ? JSON.stringify({ OSType: os, Architecture: "amd64" }) : "", stderr: "" };
  });
  await runtime.probe("windows");
  os = "linux";
  await assert.rejects(runtime.create("windows", manager, "demo", { profile: "demo" }), { code: "incompatible_runtime" });
  assert.ok(commands.every((command) => !command.args.includes("run")));
});

test("runtime reachability uses the dedicated probe runner without enumerating containers", async () => {
  const commands: Command[] = [];
  const runtime = new CliRuntime(configuration.parse({ windowsDockerContext: "owned", wslcSession: "my-linux-session" }),
    async () => { throw new Error("The unbounded runtime runner must not handle probes."); },
    {},
    async (command) => {
      commands.push(command);
      return { stdout: command.args.includes("info") ? '{"OSType":"windows","Architecture":"x86_64"}' : "", stderr: "" };
    });
  await runtime.probe("linux");
  await runtime.probe("windows");
  assert.deepEqual(commands.map(({ executable, args }) => ({ executable, args })), [
    { executable: "wslc", args: ["--session", "my-linux-session", "images", "--format", "json"] },
    { executable: "docker", args: ["--context", "owned", "info", "--format", "json"] },
    { executable: "docker", args: ["--context", "owned", "images", "--format", "json"] }
  ]);
});

test("runtime errors give safe platform/account/session guidance while retaining the actual failure code", async () => {
  for (const code of ["runtime_not_found", "runtime_access_denied", "runtime_timeout", "runtime_command_failed", "runtime_session_not_found"]) {
    const runtime = new CliRuntime(configuration.parse({ wslcSession: "my-linux-session" }), async () => {
      throw new ManagementError(502, code, `raw endpoint diagnostic ${secret}`);
    });
    await assert.rejects(runtime.list("linux", manager), (error: unknown) =>
      error instanceof ManagementError && error.code === code &&
      error.message.includes("my-linux-session") && error.message.includes("omit wslcSession") &&
      error.message.includes("backend") && !error.message.includes(secret));
    await assert.rejects(runtime.list("windows", manager), (error: unknown) =>
      error instanceof ManagementError && error.code === code &&
      error.message.includes("Docker Engine") && error.message.includes("permissions") && !error.message.includes(secret));
  }
});

function fixture(owned = true, settings = config, containerId = "abc123") {
  const commands: Command[] = [];
  let exists = false;
  let running = true;
  const run: Runner = async (command) => {
    commands.push(command);
    const windows = command.executable === "docker";
    const platform = windows ? "windows" : "linux";
    const args = windows ? command.args.slice(2) : command.args;
    const name = containerName(manager, "demo", platform);
    let stdout = "";
    let stderr = "";
    switch (args[0]) {
      case "info": stdout = '{"OSType":"windows","Architecture":"x86_64"}'; break;
      case "ps":
        stdout = exists ? `${JSON.stringify({ ID: containerId, Names: name })}\n` : "";
        break;
      case "inspect":
        stdout = JSON.stringify([{
          Id: containerId, Name: `/${name}`,
          Config: { Image: "app:local", Env: [`Api__Key=${secret}`], Labels: {
            "io.cross-platform.management": owned ? manager : "someone-else",
            "io.cross-platform.deployment": "demo"
          } },
          State: { Running: running, Status: running ? "running" : "exited" },
          NetworkSettings: { Networks: { nat: { IPAddress: "172.20.1.23" } } }
        }]);
        break;
      case "run": exists = true; break;
      case "stop": running = false; break;
      case "start": running = true; break;
      case "rm": exists = false; break;
      case "exec": stdout = JSON.stringify(["172.20.1.23"]); break;
      case "logs": stdout = `Api__Key=${secret}`; stderr = `warning ${secret}`; break;
    }
    return { stdout, stderr };
  };
  return {
    commands,
    setExists: (value: boolean) => { exists = value; },
    runtime: new CliRuntime(settings, run, { APP_KEY: secret })
  };
}

test("runtime commands use approved images, loopback-only Linux ports and Hyper-V Windows isolation", async () => {
  const { runtime, commands } = fixture();
  await runtime.validate("linux", { profile: "demo", hostPort: 18080 });
  await runtime.create("linux", manager, "demo", { profile: "demo", hostPort: 18080 });
  const linux = commands.find((command) => command.args[0] === "run");
  assert.ok(linux);
  assert.equal(linux.executable, "wslc");
  assert.ok(linux.args.includes("127.0.0.1:18080:8080"));
  assert.ok(linux.args.includes(`${containerName(manager, "demo", "linux")}-data:/data`));
  assert.equal(linux.args.at(-1), "app-linux:local");
  assert.ok(!linux.args.join(" ").includes(secret));
  assert.equal(linux.env?.Api__Key, secret);
  const windowsFixture = fixture();
  await windowsFixture.runtime.create("windows", manager, "demo", { profile: "demo" });
  const windows = windowsFixture.commands.find((command) => command.args.includes("run"));
  assert.ok(windows);
  assert.deepEqual(windows.args.slice(0, 2), ["--context", "owned"]);
  assert.equal(windows.args[windows.args.indexOf("--isolation") + 1], "hyperv");
  assert.ok(!windows.args.includes("--publish"));
  assert.ok(windows.args.includes(`${containerName(manager, "demo", "windows")}-data:C:\\data`));
});

test("inventory normalizes NDJSON and array output without returning environment variables", async () => {
  const { runtime, setExists } = fixture();
  setExists(true);
  const [container] = await runtime.list("linux", manager);
  assert.equal(container?.managed, true);
  assert.equal(container?.deploymentId, "demo");
  assert.ok(!JSON.stringify(container).includes(secret));
  const arrayRuntime = new CliRuntime(config, async (command) => {
    if (command.args.includes("info")) return { stdout: '{"OSType":"windows","Architecture":"amd64"}', stderr: "" };
    assert.ok(command.args.includes("ps"));
    return { stdout: "[]", stderr: "" };
  });
  assert.deepEqual(await arrayRuntime.list("windows", manager), []);
  const malformed = new CliRuntime(config, async () => ({ stdout: "not-json", stderr: "" }));
  await assert.rejects(malformed.list("linux", manager), { code: "runtime_output_invalid" });
});

test("mutation rejects unowned containers and delete never requests volume removal", async () => {
  const unowned = fixture(false);
  unowned.setExists(true);
  for (const action of ["remove", "start", "stop"] as const) {
    await assert.rejects(unowned.runtime[action]("linux", manager, "demo"), { code: "ownership_conflict" });
  }
  assert.ok(!unowned.commands.some((command) => ["rm", "stop", "start"].includes(command.args[0] ?? "")));
  const owned = fixture();
  owned.setExists(true);
  await owned.runtime.remove("windows", manager, "demo");
  const mutations = owned.commands.filter((command) => command.args.includes("rm") || command.args.includes("stop"));
  assert.equal(mutations.length, 2);
  assert.ok(mutations.every((command) => !command.args.includes("--volumes") && !command.args.includes("-v")));
});

test("identity-guarded lifecycle operations use immutable IDs and reject replacements or missing containers", async () => {
  const selected = "a".repeat(64);
  for (const os of ["linux", "windows"] as const) {
    const f = fixture(true, config, selected);
    f.setExists(true);
    await f.runtime.stop(os, manager, "demo", undefined, selected);
    await f.runtime.start(os, manager, "demo", undefined, selected);
    await f.runtime.remove(os, manager, "demo", undefined, selected);
    const mutations = f.commands.map((command) => os === "windows" ? command.args.slice(2) : command.args)
      .filter((args) => ["start", "stop", "rm"].includes(args[0]!));
    assert.deepEqual(mutations, [["stop", selected], ["start", selected], ["stop", selected], ["rm", selected]]);
    for (const exists of [true, false]) {
      const changed = fixture(true, config, selected);
      changed.setExists(exists);
      for (const action of ["start", "stop", "remove"] as const) {
        await assert.rejects(changed.runtime[action](os, manager, "demo", undefined, "b".repeat(64)), { code: "container_changed" });
      }
      assert.ok(changed.commands.every((command) => !command.args.some((arg) => ["start", "stop", "rm"].includes(arg))));
    }
  }
});

test("Windows endpoint discovery uses Docker network inspection and logs redact profile secrets", async () => {
  const { runtime, setExists, commands } = fixture();
  setExists(true);
  assert.equal(await runtime.address("windows", manager, "demo", { profile: "demo" }), "http://172.20.1.23:8080");
  assert.ok(!commands.some((command) => command.args.includes("exec")));
  const logs = await runtime.logs("windows", manager, "demo", 25);
  assert.ok(!logs.includes(secret));
  assert.equal(logs.split("[REDACTED]").length, 3);
  assert.ok(commands.some((command) => command.args.includes("--tail") && command.args.includes("25")));
});

test("preflight rejects missing environment values and missing images without starting a container", async () => {
  const commands: Command[] = [];
  const runtime = new CliRuntime(config, async (command) => {
    commands.push(command);
    throw new Error("image unavailable");
  }, {});
  await assert.rejects(runtime.validate("linux", { profile: "demo" }), { code: "missing_environment" });
  assert.equal(commands.length, 0);
  const imageRuntime = new CliRuntime(config, async (command) => {
    if (command.args.includes("info")) return { stdout: '{"OSType":"windows","Architecture":"amd64"}', stderr: "" };
    commands.push(command);
    throw new Error("image unavailable");
  }, { APP_KEY: secret });
  await assert.rejects(imageRuntime.validate("windows", { profile: "demo" }), /image unavailable/);
  assert.deepEqual(commands[0]?.args.slice(2), ["image", "inspect", "app-windows:local"]);
  assert.ok(!commands.some((command) => command.args.includes("run")));
});

test("local image listing handles runtime formats and removes untagged and duplicate entries", async () => {
  const rows = [
    { Repository: "registry.example.com/app", Tag: "v1" },
    { Repository: "<none>", Tag: "<none>" },
    { Repository: "registry.example.com/app", Tag: "v1" },
    { Repository: "app", Tag: "latest" }
  ];
  for (const platform of ["linux", "windows"] as const) {
    const runtime = new CliRuntime(config, async (command) => {
      if (command.args.includes("info")) return { stdout: '{"OSType":"windows","Architecture":"amd64"}', stderr: "" };
      assert.deepEqual(command.args.slice(platform === "windows" ? 2 : 0), ["images", "--format", "json"]);
      return { stdout: platform === "linux" ? rows.map((row) => JSON.stringify(row)).join("\n") : JSON.stringify(rows), stderr: "" };
    });
    assert.deepEqual(await runtime.images(platform), ["app:latest", "registry.example.com/app:v1"]);
  }
});

test("generic images are pulled and validated before creation, pinned, and run without profile assumptions", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const commands: Command[] = [];
  const settings = configuration.parse({ ...config, wslcSession: "selected-session" });
  const runtime = new CliRuntime(settings, async (command) => {
    commands.push(command);
    if (command.args.includes("inspect")) return { stdout: JSON.stringify([{ Id: digest, Os: "linux", Architecture: "amd64" }]), stderr: "" };
    return { stdout: "", stderr: "" };
  });
  const instance = {
    custom: { image: "nginx:stable", pull: true, containerPort: 80, environment: { MODE: "demo", PATH: "/custom" } }, hostPort: 18100
  };
  assert.equal(await runtime.validate("linux", instance), digest);
  assert.deepEqual(commands[0]?.args, ["--session", "selected-session", "pull", "--quiet", "nginx:stable"]);
  await runtime.create("linux", manager, "demo", { ...instance, custom: { ...instance.custom, resolvedImage: digest } });
  const run = commands.find((command) => command.args.includes("run"))!;
  assert.equal(run.args.at(-1), digest);
  assert.ok(run.args.includes("127.0.0.1:18100:80"));
  assert.ok(run.args.includes("MODE=demo"));
  assert.ok(run.args.includes("PATH=/custom"));
  assert.equal(run.env, undefined, "Container environment must not override the host CLI environment.");
  assert.ok(!run.args.some((arg) => /Storage__Directory|PORT=|Api__Key|dist\/main|restart/.test(arg)));
  assert.ok(!run.args.includes("--volume"));
  commands.length = 0;
  await runtime.validate("linux", { ...instance, custom: { ...instance.custom, resolvedImage: digest } });
  assert.ok(!commands.some((command) => command.args.includes("pull")));
});

test("custom-image preflight rejects the wrong OS or architecture", async () => {
  for (const metadata of [
    { Os: "windows", Architecture: "amd64" },
    { Os: "linux", Architecture: "arm64" }
  ]) {
    const runtime = new CliRuntime(config, async () => ({
      stdout: JSON.stringify({ ...metadata, Id: `sha256:${"a".repeat(64)}` }), stderr: ""
    }));
    await assert.rejects(runtime.validate("linux", { custom: { image: "app:v1", pull: false, environment: {} } }), { code: "incompatible_image" });
  }
});

test("generic Windows images keep Hyper-V isolation and need no Node executable or HTTP health endpoint", async () => {
  const { runtime, commands, setExists } = fixture();
  const instance = { custom: { image: "app:windows", pull: false, environment: {} } };
  await runtime.create("windows", manager, "demo", instance);
  setExists(true);
  assert.equal(await runtime.ready("windows", manager, "demo", instance), undefined);
  const run = commands.find((command) => command.args.includes("run"))!;
  assert.ok(run.args.includes("hyperv"));
  assert.ok(!run.args.includes("--volume"));
  assert.ok(!commands.some((command) => command.args.includes("exec")));
});

function adoptionFixture(hostOverrides: Record<string, unknown> = {}, platform: "linux" | "windows" = "windows") {
  const commands: Command[] = [];
  const labels: Record<string, string> = {};
  const mounts: unknown[] = [];
  const snapshot = {
    Id: "c".repeat(64), Name: "/external-app", Image: `sha256:${"a".repeat(64)}`,
    Config: { Image: "app:local", Cmd: ["app.exe"], Env: ["MODE=test"], Labels: labels, ExposedPorts: { "8080/tcp": {} } },
    State: { Running: true, Status: "running" }, Mounts: mounts,
    HostConfig: {
      NetworkMode: platform === "windows" ? "nat" : "bridge", Isolation: platform === "windows" ? "hyperv" : "", Runtime: platform === "windows" ? "io.containerd.runhcs.v1" : "runc",
      RestartPolicy: { Name: "on-failure", MaximumRetryCount: 3 },
      PortBindings: { "8080/tcp": [{ HostIp: "", HostPort: "18081" }] }, ...hostOverrides
    }
  };
  const containerConfig: Record<string, unknown> = snapshot.Config;
  const containerSnapshot: Record<string, unknown> = snapshot;
  const hostConfig: Record<string, unknown> = snapshot.HostConfig;
  const imageConfig: Record<string, unknown> = { ...snapshot.Config };
  const runtime = new CliRuntime(config, async (command) => {
    commands.push(command);
    const args = command.executable === "docker" ? command.args.slice(2) : command.args;
    if (command.args.includes("info")) return { stdout: '{"OSType":"windows","Architecture":"amd64"}', stderr: "" };
    if (args[0] === "image") return { stdout: JSON.stringify([{ Os: platform, Architecture: "amd64", Config: imageConfig }]), stderr: "" };
    if (args[0] === "ps") return { stdout: JSON.stringify([{ ID: snapshot.Id, Names: "external-app" }]), stderr: "" };
    if (args[0] === "inspect") return { stdout: JSON.stringify([snapshot]), stderr: "" };
    return { stdout: "", stderr: "" };
  });
  return { runtime, snapshot, commands, containerConfig, imageConfig, containerSnapshot, hostConfig };
}

test("Linux adoption accepts missing, null and empty default stop signals without modifying containers", async () => {
  for (const containerSignal of [undefined, null, ""]) {
    for (const imageSignal of [undefined, null, ""]) {
      const { runtime, snapshot, commands, containerConfig, imageConfig } = adoptionFixture({}, "linux");
      containerConfig.StopSignal = containerSignal;
      imageConfig.StopSignal = imageSignal;
      assert.equal((await runtime.adopt("linux", snapshot.Id)).adopted?.id, snapshot.Id);
      assert.ok(commands.every((command) => ["inspect", "image"].includes(command.args[0]!)));
    }
  }
});

test("Linux adoption still rejects explicit stop-signal overrides", async () => {
  for (const [containerSignal, imageSignal] of [["SIGINT", ""], [null, "SIGQUIT"], ["SIGINT", "SIGTERM"]]) {
    const { runtime, snapshot, containerConfig, imageConfig } = adoptionFixture({}, "linux");
    containerConfig.StopSignal = containerSignal;
    imageConfig.StopSignal = imageSignal;
    await assert.rejects(runtime.adopt("linux", snapshot.Id), (error: unknown) =>
      error instanceof ManagementError && error.code === "unsupported_container_configuration" && error.message.includes("Config.StopSignal"));
  }
});

test("Linux adoption preserves WSLc top-level published ports when container exposed-port metadata is omitted", async () => {
  const { runtime, snapshot, commands, containerConfig, imageConfig, containerSnapshot, hostConfig } = adoptionFixture({}, "linux");
  containerConfig.StopSignal = null;
  imageConfig.StopSignal = "";
  delete containerConfig.ExposedPorts;
  delete hostConfig.PortBindings;
  containerSnapshot.Ports = { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "18080" }] };
  const instance = await runtime.adopt("linux", snapshot.Id);
  assert.equal(instance.custom?.containerPort, 8080);
  assert.equal(instance.hostPort, 18080);
  assert.deepEqual(instance.runtimeOptions?.publish, [{ hostIp: "127.0.0.1", hostPort: 18080, containerPort: 8080 }]);
  await runtime.create("linux", manager, "adopted", { ...instance, adopted: undefined });
  assert.ok(commands.find((command) => command.args[0] === "run")?.args.includes("127.0.0.1:18080:8080"));
});

test("adoption snapshots the existing identity without mutations and preserves ports, environment and restart policy on recreation", async () => {
  const { runtime, commands, snapshot } = adoptionFixture();
  const instance = await runtime.adopt("windows", snapshot.Id);
  assert.deepEqual(instance.adopted, { id: snapshot.Id, name: "external-app" });
  assert.ok(commands.every((command) => ["info", "inspect", "image"].includes(command.args[2]!)));
  await runtime.stop("windows", manager, "adopted", instance);
  assert.ok(commands.some((command) => command.args[2] === "stop" && command.args[3] === snapshot.Id));
  await runtime.create("windows", manager, "adopted", { ...instance, adopted: undefined });
  const run = commands.find((command) => command.args[2] === "run")!;
  assert.ok(run.args.includes("18081:8080"));
  assert.ok(run.args.includes("MODE=test"));
  assert.ok(run.args.includes("on-failure:3"));
  assert.equal(run.args.at(-1), snapshot.Image);
  snapshot.Id = "d".repeat(64);
  await assert.rejects(runtime.stop("windows", manager, "adopted", instance), { code: "ownership_conflict" });
  assert.equal(commands.filter((command) => command.args[2] === "stop").length, 1);
});

test("adoption refuses existing ownership, mounts and runtime overrides instead of losing configuration", async () => {
  for (const kind of ["labels", "mounts", "privileged"] as const) {
    const { runtime, snapshot, commands } = adoptionFixture(kind === "privileged" ? { Privileged: true } : {});
    if (kind === "labels") snapshot.Config.Labels["io.cross-platform.management"] = "another-manager";
    if (kind === "mounts") snapshot.Mounts.push({ Type: "volume", Name: "existing-data" });
    await assert.rejects(runtime.adopt("windows", snapshot.Id), { code: kind === "labels" ? "ownership_conflict" : "unsupported_container_configuration" });
    assert.ok(!commands.some((command) => ["run", "stop", "rm"].includes(command.args[2]!)));
  }
});

test("readiness waits for HTTP success and reports an explicit health timeout", async (t) => {
  const { runtime, setExists } = fixture();
  setExists(true);
  let probes = 0;
  const probe = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: ++probes === 1 ? 503 : 200 }));
  assert.equal(await runtime.ready("linux", manager, "demo", { profile: "demo", hostPort: 18080 }), "http://127.0.0.1:18080");
  assert.equal(probes, 2);
  const fastFixture = fixture(true, configuration.parse({ ...config, healthTimeoutMs: 1000 }));
  fastFixture.setExists(true);
  probe.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  const start = Date.now();
  await assert.rejects(fastFixture.runtime.ready("linux", manager, "demo", { profile: "demo", hostPort: 18080 }), { code: "health_timeout" });
  assert.ok(Date.now() - start >= 1000);
});
