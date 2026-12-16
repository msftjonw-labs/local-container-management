import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeCli, formatCli } from "../src/cli/commands.ts";
import type { CliDependencies } from "../src/cli/commands.ts";
import { readMcpSettings } from "../src/mcp/client.ts";
import type { Operation, ProjectBuild } from "../src/management/models.ts";

const apiKey = "cli-test-key-never-printed-01234567890123456789";
const jobId = "8c2f80ea-3d88-4e8d-a189-d3d380e90334";
const job: Operation = {
  id: jobId, deploymentId: "demo", action: "create", target: "linux", status: "queued",
  createdAt: "2026-12-15T00:00:00.000Z", results: [{ platform: "linux", status: "pending" }]
};
const backend = { instanceId: "instance-one", version: "1.5.0", buildApiVersion: 1, features: ["cli-dashboard-policy", "container-identity-actions", "image-management"] };
const container = {
  id: "a".repeat(64), name: "existing-app", platform: "linux", image: "app:local",
  running: true, state: "running", health: null, managed: true, deploymentId: "demo"
};
const inventory = (entry = container) => ({
  runtimes: [{ platform: entry.platform, available: true, containers: [entry] }]
});
const signal = () => new AbortController().signal;
type Handler = (path: string, init: RequestInit) => Response | Promise<Response>;

function fixture(handler: Handler = () => Response.json([])) {
  const requests: { path: string; init: RequestInit }[] = [];
  let starts = 0;
  const dependencies: CliDependencies = {
    load: async () => ({ config: readMcpSettings({
      Management__ApiKey: apiKey, LCM__Url: "http://127.0.0.1:9091", LCM__PollIntervalMs: "10"
    }) }),
    start: async () => { starts++; },
    fetcher: async (url, init) => {
      const path = new URL(String(url)).pathname + new URL(String(url)).search;
      requests.push({ path, init: init ?? {} });
      return handler(path, init ?? {});
    },
    sleep: async () => {}
  };
  return { dependencies, requests, starts: () => starts,
    run: (args: string[], abort = signal()) => executeCli(args, abort, dependencies) };
}

test("CLI help and completion need neither credentials nor a running backend", async () => {
  const f = fixture();
  f.dependencies.load = async () => { throw new Error("must not load"); };
  assert.match(formatCli((await f.run(["--help"])).result), /frontend launch/);
  assert.match(formatCli((await f.run(["completion", "powershell"])).result), /Register-ArgumentCompleter/);
  assert.equal((await f.run(["--version", "--json"])).exitCode, 0);
  assert.equal(f.requests.length, 0);
});

test("CLI rejects ambiguous/invalid inputs before credentials, startup or API calls", async () => {
  const f = fixture();
  f.dependencies.load = async () => { throw new Error("must not load"); };
  for (const args of [
    ["deployment", "delete", "demo"], ["deployment", "start", "demo", "--target", "bogus"],
    ["deployment", "create", "INVALID", "--target", "linux", "--image", "demo"],
    ["deployment", "update", "demo", "--target", "linux"],
    ["deployment", "start", "demo", "--target", "linux", "--image", "ignored"],
    ["frontend", "start"], ["frontend", "stop"], ["frontend", "restart"],
    ["frontend", "launch", "extra"], ["doctor", "extra"], ["container", "logs", "demo"],
    ["container", "logs", "demo", "--platform", "windows", "--tail", "1001"],
    ["job", "show", jobId], ["job", "show", "not-a-uuid", "--kind", "build"],
    ["project", "build", ".", "--id", "demo"],
    ["project", "launch", ".", "--target", "linux", "--id", "demo", "--no-wait"],
    ["project", "inspect", ".", "--target", "linux", "--windows-builder", "wrong"],
    ["project", "build", ".", "--target", "linux", "--id", "demo", "--linux-dockerfile-mode", "generated", "--linux-dockerfile", "Dockerfile"],
    ["backend", "status", "--unknown"], ["container", "list", "--dashboard", "no"],
    ["deployment", "delete", "demo", "--target", "linux", "--target", "windows"],
    ["setup", "--register", "invalid"],
    ["container", "inspect", "existing-app"],
    ["container", "start", "existing-app", "--platform", "both"],
    ["container", "stop", "existing-app", "--platform", "linux", "--target", "both"],
    ["container", "restart", "../demo", "--platform", "linux"],
    ["container", "adopt", "existing-app", "--platform", "linux"],
    ["container", "adopt", "existing-app", "--platform", "linux", "--id", "INVALID"],
    ["container", "adopt", "existing-app", "--platform", "linux", "--id", "demo", "--no-wait"],
    ["container", "inspect", "existing-app", "--platform", "linux", "--id", "ignored"],
    ["image", "delete", "demo"], ["image", "delete", "demo", "--scope", "runtime"],
    ["image", "delete", "app:local"],
    ["image", "delete", "app:local", "--platform", "both"],
    ["image", "delete", "abc123", "--platform", "linux"],
    ["image", "delete", "app:local", "--platform", "linux", "--force"],
    ["image", "delete", "app:local", "--platform", "linux", "--no-wait"],
    ["image", "delete", "demo", "--scope", "catalog", "--platform", "linux"],
    ["image", "delete", "demo", "--scope", "unknown"],
    ["image", "delete", "demo", "--scope", "catalog", "--force"],
    ["image", "delete", "app:local", "--scope", "runtime", "--platform", "both"],
    ["image", "delete", "abc123", "--scope", "runtime", "--platform", "linux"],
    ["image", "delete", "sha256:abc123", "--scope", "runtime", "--platform", "linux"],
    ["image", "delete", "localhost:5000/app", "--scope", "runtime", "--platform", "linux"],
    ["image", "delete", "app:local", "--scope", "runtime", "--platform", "linux", "--no-wait"]
  ]) {
    const result = await f.run(args);
    assert.equal(result.exitCode, 2, args.join(" "));
  }
  assert.equal(f.requests.length, 0);
  assert.equal(f.starts(), 0);
});

test("CLI maps read commands to shared APIs with selected filters and logs", async () => {
  const f = fixture();
  const cases: [string[], string][] = [
    [["deployment", "list"], "/v1/deployments"],
    [["deployment", "show", "demo"], "/v1/deployments/demo"],
    [["container", "list", "--target", "windows"], "/v1/containers?target=windows"],
    [["container", "list", "--id", "demo", "--target", "linux"], "/v1/deployments/demo/containers?target=linux"],
    [["container", "logs", "demo", "--platform", "linux", "--tail", "42"], "/v1/deployments/demo/logs?platform=linux&tail=42"],
    [["job", "list", "--kind", "build"], "/v1/builds"],
    [["job", "list", "--kind", "deployment"], "/v1/operations"]
  ];
  for (const [args, path] of cases) {
    assert.equal((await f.run(args)).exitCode, 0);
    assert.equal(f.requests.at(-1)?.path, path);
    assert.equal(f.requests.at(-1)?.init.method, "GET");
  }
});

test("image list defaults to both platforms, filters correctly and prints full references and requested columns", async () => {
  const digest = `sha256:${"d".repeat(64)}`;
  for (const os of [undefined, "linux", "windows"]) {
    const platforms = os ? [os] : ["linux", "windows"];
    const data = { runtimes: platforms.map((platform) => ({
      platform, available: true, images: [{
        id: digest, name: "app", tagDigest: `app:test, app@${digest}`, references: ["app:test", `app@${digest}`],
        status: "registered", target: platform, details: "imported: test-app"
      }]
    })) };
    const f = fixture((path) => Response.json(path === "/v1/backend" ? backend : data));
    const outcome = await f.run(["image", "list", ...(os ? ["--platform", os] : []), "--no-trunc", "--json"]);
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(outcome.result.data, data);
    assert.equal(f.requests.at(-1)?.path, `/v1/image-inventory?target=${os ?? "both"}`);
    const text = formatCli(outcome.result, { noTrunc: true });
    assert.match(text, /NAME\s+TAG\/DIGEST\s+STATUS\s+TARGET/);
    assert.doesNotMatch(text, /DETAILS|imported: test-app/);
    assert.ok(text.includes(digest), "Digest must not be truncated.");
    assert.ok(text.includes("registered"));
  }
  const f = fixture((path) => Response.json(path === "/v1/backend" ? backend : {
    runtimes: [{ platform: "linux", available: false, images: [], error: { code: "runtime_unavailable", message: "Unavailable" } }]
  }));
  const failed = await f.run(["image", "list", "--platform", "linux"]);
  assert.equal(failed.exitCode, 1);
  assert.match(formatCli(failed.result), /linux: unavailable/);
});

test("image names hide the generated namespace only for unambiguous human display and keep exact targeting references", async () => {
  const names = [
    ["local-container-management/app-linux", "linux"],
    ["docker.io/local-container-management/app-windows", "windows"],
    ["local-container-management/collision", "linux"],
    ["collision", "linux"],
    ["private.example/local-container-management/app", "linux"],
    ["other/local-container-management-example", "linux"]
  ] as const;
  const data = { runtimes: ["linux", "windows"].map((os) => ({
    platform: os, available: true, images: names.filter(([, platform]) => platform === os).map(([name]) => ({
      id: `sha256:${"a".repeat(64)}`, name, tagDigest: `${name}:local`, references: [`${name}:local`],
      status: "available", target: os, details: "Hidden metadata"
    }))
  })) };
  const f = fixture((path) => Response.json(path === "/v1/backend" ? backend : data));
  const outcome = await f.run(["image", "list", "--json"]);
  assert.deepEqual(outcome.result.data, data, "JSON metadata and canonical names must not change.");
  const text = formatCli(outcome.result, { noTrunc: true });
  assert.match(text, /^app-linux\s+local-container-management\/app-linux:local/m);
  assert.match(text, /^app-windows\s+docker.io\/local-container-management\/app-windows:local/m);
  assert.match(text, /^local-container-management\/collision\s+local-container-management\/collision:local/m);
  assert.match(text, /^collision\s+collision:local/m);
  assert.match(text, /^private.example\/local-container-management\/app\s/m);
  assert.match(text, /^other\/local-container-management-example\s/m);
  assert.doesNotMatch(text, /DETAILS|Hidden metadata/);
});

test("image output truncates only human reference fields at 48 characters and no-trunc restores full values", async () => {
  for (const reference of ["x".repeat(48), "y".repeat(49), `app@sha256:${"d".repeat(64)}`]) {
    const data = { runtimes: [{ platform: "linux", available: true, images: [{
      id: `sha256:${"a".repeat(64)}`, name: "app", tagDigest: reference, references: [reference],
      status: "available", target: "linux", details: ""
    }] }] };
    const f = fixture((path) => Response.json(path === "/v1/backend" ? backend : data));
    for (const args of [[], ["--no-trunc"]]) {
      const outcome = await f.run(["image", "list", "--platform", "linux", ...args, "--json"]);
      assert.equal(outcome.exitCode, 0);
      assert.deepEqual(outcome.result.data, data, "JSON must remain lossless regardless of the display option.");
      const text = formatCli(outcome.result, { noTrunc: args.length > 0 });
      if (reference.length > 48 && !args.length) {
        assert.ok(text.includes(`${reference.slice(0, 45)}...`));
        assert.ok(!text.includes(reference));
      } else assert.ok(text.includes(reference));
    }
  }
  const reference = `app@sha256:${"d".repeat(64)}`;
  const f = fixture((path, init) => Response.json(path === "/v1/backend" ? backend
    : { ...JSON.parse(String(init.body)), imageId: `sha256:${"a".repeat(64)}`, removed: true }));
  const result = await f.run(["image", "delete", reference, "--platform", "linux", "--no-trunc"]);
  assert.equal(result.exitCode, 0);
  assert.equal(JSON.parse(String(f.requests.at(-1)?.init.body)).image, reference);
  assert.ok(!formatCli(result.result).includes(reference));
  assert.ok(formatCli(result.result, { noTrunc: true }).includes(reference));
  assert.ok(JSON.stringify(result.result).includes(reference));
  const invalid = await f.run(["container", "list", "--no-trunc"]);
  assert.equal(invalid.exitCode, 2, "The image-specific option must not affect other commands.");
});

test("image deletion sends a single combined platform-specific mutation without scope flags", async () => {
  const f = fixture((path) => Response.json(path === "/v1/backend"
    ? backend
    : { removed: true }));
  for (const [image, os] of [
    ["localhost:5000/app:test", "linux"],
    ["local-container-management/app-linux:local", "linux"],
    [`sha256:${"a".repeat(64)}`, "windows"],
    [`app@sha256:${"b".repeat(64)}`, "linux"]
  ] as const) {
    const outcome = await f.run(["image", "delete", image, "--platform", os, "--json"]);
    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.result.command, "image delete");
    const request = f.requests.at(-1)!;
    assert.equal(request.path, "/v1/images");
    assert.equal(request.init.method, "DELETE");
    assert.deepEqual(JSON.parse(String(request.init.body)), { image, platform: os });
  }
});

test("image deletion fails closed on old backends and does not retry failed or ambiguous mutations", async () => {
  const old = fixture(() => Response.json({ ...backend, features: ["image-deletion"] }));
  assert.equal((await old.run(["image", "delete", "app:local", "--platform", "linux"])).result.error?.code, "backend_upgrade_required");
  assert.equal(old.requests.length, 1);
  for (const ambiguous of [false, true]) {
    const f = fixture((path) => {
      if (path === "/v1/backend") return Response.json(backend);
      if (ambiguous) throw new TypeError("fetch failed");
      return Response.json({ code: "image_in_use", title: "Image is referenced." }, { status: 409 });
    });
    const outcome = await f.run(["image", "delete", "app:local", "--platform", "linux"]);
    assert.equal(outcome.exitCode, 1);
    if (!ambiguous) assert.equal(outcome.result.error?.code, "image_in_use");
    assert.equal(f.requests.filter((entry) => entry.init.method === "DELETE").length, 1);
  }
});

test("CLI setup repairs only selected registrations and never starts the backend", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lcm-cli-setup-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const installed = join(directory, "installed");
  await mkdir(installed);
  for (const name of ["node.exe", "mcp.cjs", "LCMCredentials.exe", "LocalContainerManagement.exe"]) {
    await writeFile(join(installed, name), "fixture");
  }
  const f = fixture();
  const loaded = await f.dependencies.load!();
  f.dependencies.load = async () => ({ ...loaded, settingsPath: join(installed, "LocalContainerManagement.settings.json") });
  f.dependencies.env = { APPDATA: join(directory, "roaming"), USERPROFILE: directory };
  const registrations: string[] = [];
  f.dependencies.register = async (path, kind, installation) => {
    registrations.push(`${kind}:${path}`);
    assert.equal(installation, installed);
  };
  assert.equal((await f.run(["setup", "--register", "vscode"])).exitCode, 0);
  assert.deepEqual(registrations, [`vscode:${join(directory, "roaming", "Code", "User", "mcp.json")}`]);
  assert.equal(f.starts(), 0);
  assert.equal(f.requests.length, 0);
});

test("container inspect resolves only exact IDs/names on the explicit platform without mutation", async () => {
  const f = fixture(() => Response.json(inventory()));
  for (const selector of [container.name, container.id]) {
    const outcome = await f.run(["container", "inspect", selector, "--platform", "linux", "--json"]);
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(outcome.result.data, container);
    assert.equal(f.requests.at(-1)?.path, "/v1/containers?target=linux");
    assert.equal(f.requests.at(-1)?.init.method, "GET");
  }
  const prefix = await f.run(["container", "inspect", container.id.slice(0, 12), "--platform", "linux"]);
  assert.equal(prefix.result.error?.code, "container_not_found");
  assert.ok(f.requests.every((entry) => entry.init.method === "GET"));
});

test("container lookup rejects ambiguous/unavailable inventory without submitting mutations", async () => {
  const cases: [unknown, string][] = [
    [{ runtimes: [] }, "runtime_output_invalid"],
    [{ runtimes: [{ platform: "linux", available: false, containers: [], error: {
      code: "runtime_access_denied", message: "Runtime access denied."
    } }] }, "runtime_access_denied"],
    [{ runtimes: [{ platform: "linux", available: true, containers: [
      container, { ...container, id: "b".repeat(64), name: container.id }
    ] }] }, "container_ambiguous"],
    [inventory({ ...container, platform: "windows" }), "runtime_output_invalid"]
  ];
  for (const [data, code] of cases) {
    const f = fixture(() => Response.json(data));
    const outcome = await f.run(["container", "stop", container.id, "--platform", "linux"]);
    assert.equal(outcome.exitCode, 1);
    assert.equal(outcome.result.error?.code, code);
    assert.ok(f.requests.every((entry) => entry.init.method === "GET"));
  }
});

test("container lifecycle commands map exact selections to managed single-platform jobs and preserve launch policy", async () => {
  for (const os of ["linux", "windows"]) {
    for (const action of ["start", "stop", "restart"]) {
      const selected = { ...container, platform: os };
      const f = fixture((path) => Response.json(path.startsWith("/v1/containers?") ? inventory(selected)
        : path === "/v1/backend" ? backend : { ...job, action, target: os, results: [{ platform: os, status: "pending" }] }));
      const outcome = await f.run(["container", action, selected.name, "--platform", os, "--no-wait", "--dashboard", "never"]);
      assert.equal(outcome.exitCode, 0);
      assert.deepEqual(f.requests.map((entry) => entry.path), [
        `/v1/containers?target=${os}`, "/v1/backend", `/v1/deployments/demo/${action}`
      ]);
      const submitted = f.requests.at(-1)!;
      assert.equal(submitted.init.method, "POST");
      assert.deepEqual(JSON.parse(String(submitted.init.body)), { target: os, expectedContainerId: container.id });
      assert.equal(new Headers(submitted.init.headers).get("X-LCM-Dashboard"), "never");
    }
  }
});

test("container jobs wait by default, retain failure status, and never retry ambiguous mutations", async () => {
  const f = fixture((path) => Response.json(path.startsWith("/v1/containers?") ? inventory()
    : path === "/v1/backend" ? backend : path.startsWith("/v1/operations/") ? { ...job, status: "failed" } : job));
  assert.equal((await f.run(["container", "restart", container.id, "--platform", "linux"])).exitCode, 1);
  assert.equal(f.requests.at(-1)?.path, `/v1/operations/${jobId}`);
  const failed = fixture((path) => {
    if (path.startsWith("/v1/containers?")) return Response.json(inventory());
    if (path === "/v1/backend") return Response.json(backend);
    throw new TypeError("Connection lost after acceptance");
  });
  const outcome = await failed.run(["container", "start", container.id, "--platform", "linux"]);
  assert.equal(outcome.result.error?.code, "request_failed");
  assert.equal(failed.requests.filter((entry) => entry.init.method === "POST").length, 1);
  const old = fixture((path) => Response.json(path.startsWith("/v1/containers?") ? inventory() : { ...backend, features: [] }));
  const rejected = await old.run(["container", "stop", container.id, "--platform", "linux"]);
  assert.equal(rejected.result.error?.code, "backend_upgrade_required");
  assert.ok(old.requests.every((entry) => entry.init.method === "GET"));
});

test("unmanaged containers cannot be started, stopped or restarted until explicitly adopted", async () => {
  const f = fixture(() => Response.json(inventory({ ...container, managed: false })));
  for (const action of ["start", "stop", "restart"]) {
    const outcome = await f.run(["container", action, container.id, "--platform", "linux"]);
    assert.equal(outcome.result.error?.code, "container_not_managed");
    assert.match(outcome.result.error!.message, /adopt/);
  }
  assert.ok(f.requests.every((entry) => entry.init.method === "GET"));
});

test("container adoption submits the resolved full identity synchronously and rejects managed containers", async () => {
  const unmanaged = { ...container, managed: false };
  const adopted = {
    id: "adopted", createdAt: job.createdAt, updatedAt: job.createdAt,
    instances: { linux: {
      adopted: { id: unmanaged.id, name: unmanaged.name },
      custom: { image: unmanaged.image, environment: {}, pull: false }
    } }
  };
  const f = fixture((path) => Response.json(path.startsWith("/v1/containers?") ? inventory(unmanaged) : adopted));
  const outcome = await f.run(["container", "adopt", unmanaged.name, "--platform", "linux", "--id", "adopted"]);
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(outcome.result.data, adopted);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests.at(-1)?.path, "/v1/deployments/adopt");
  assert.deepEqual(JSON.parse(String(f.requests.at(-1)?.init.body)), {
    id: "adopted", platform: "linux", containerId: unmanaged.id
  });
  const managed = fixture(() => Response.json(inventory()));
  const rejected = await managed.run(["container", "adopt", container.id, "--platform", "linux", "--id", "other"]);
  assert.equal(rejected.result.error?.code, "container_already_managed");
  assert.equal(managed.requests.length, 1);
});

test("frontend launch only opens an existing backend; backend stop and status never autostart", async () => {
  let online = true;
  const f = fixture((path) => {
    if (path === "/v1/backend") {
      if (!online) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
      return Response.json(backend);
    }
    if (path === "/v1/backend/stop") online = false;
    return Response.json({ opened: true });
  });
  assert.equal((await f.run(["frontend", "launch"])).exitCode, 0);
  assert.equal(f.requests.at(-1)?.path, "/v1/browser");
  assert.equal(f.starts(), 0);
  assert.equal((await f.run(["backend", "start"])).exitCode, 0);
  assert.equal(f.requests.filter((entry) => entry.path === "/v1/browser").length, 1);
  assert.equal((await f.run(["backend", "stop"])).exitCode, 0);
  assert.equal((await f.run(["backend", "stop"])).exitCode, 0);
  const offline = await f.run(["frontend", "launch"]);
  assert.equal(offline.exitCode, 1);
  assert.equal(offline.result.error?.code, "backend_not_running");
  assert.equal(f.requests.filter((entry) => entry.path === "/v1/browser").length, 1);
  assert.equal((await f.run(["backend", "status"])).exitCode, 1);
  assert.equal(f.starts(), 0);
  assert.equal(f.requests.filter((entry) => entry.path === "/v1/backend/stop").length, 1);
  const request = f.requests.find((entry) => entry.path === "/v1/backend/stop")!;
  assert.equal(new Headers(request.init.headers).get("Origin"), "http://127.0.0.1:9091");
});

test("backend start handles offline service; restart waits for a new instance without opening another tab", async () => {
  let online = false;
  let restarting = false;
  let polls = 0;
  const f = fixture((path) => {
    if (path === "/v1/backend") {
      if (!online) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
      if (restarting && ++polls >= 3) return Response.json({ ...backend, instanceId: "instance-two" });
      return Response.json(backend);
    }
    if (path === "/v1/backend/restart") restarting = true;
    if (path === "/v1/browser" && restarting) assert.ok(polls >= 3);
    return Response.json({ status: "accepted" });
  });
  f.dependencies.start = async () => { online = true; };
  assert.equal((await f.run(["backend", "start"])).exitCode, 0);
  assert.equal((await f.run(["backend", "restart"])).exitCode, 0);
  assert.equal(f.requests.filter((entry) => entry.path === "/v1/backend/restart").length, 1);
  assert.equal(f.requests.filter((entry) => entry.path === "/v1/browser").length, 0);
  assert.ok(f.requests.every((entry) => !entry.path.includes("deployments")));
});

test("backend authentication/proxy failures are not mistaken for stopped instances", async () => {
  const f = fixture(() => new Response(null, { status: 401 }));
  assert.equal((await f.run(["frontend", "launch"])).exitCode, 1);
  assert.equal(f.starts(), 0);
  f.dependencies.fetcher = async () => { throw new TypeError("proxy timeout"); };
  const failed = await f.run(["backend", "stop"]);
  assert.equal(failed.result.error?.code, "backend_unreachable");
  assert.equal(failed.exitCode, 1);
  assert.equal(f.starts(), 0);
});

test("backend restart times out without opening the old dashboard or repeating the mutation", async () => {
  const f = fixture(() => Response.json(backend));
  f.dependencies.sleep = async (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const start = Date.now();
  const outcome = await f.run(["backend", "restart", "--timeout", "1"]);
  assert.equal(outcome.exitCode, 4);
  assert.ok(Date.now() - start < 2000, "The lifecycle timeout must bound the wait.");
  assert.equal(f.requests.filter((entry) => entry.path === "/v1/backend/restart").length, 1);
  assert.equal(f.requests.filter((entry) => entry.path === "/v1/browser").length, 0);
});

test("deployment CLI forwards validated inputs, dashboard policy and no-wait without polling", async () => {
  const f = fixture((path) => Response.json(path === "/v1/backend" ? backend : job));
  const submitted = await f.run(["deployment", "create", "demo", "--image", "approved", "--target", "linux",
    "--linux-host-port", "18099", "--dashboard", "never", "--no-wait", "--json", "--non-interactive"]);
  assert.equal(submitted.exitCode, 0);
  assert.deepEqual(JSON.parse(String(f.requests.at(-1)?.init.body)), {
    id: "demo", profile: "approved", target: "linux", linuxHostPort: 18099
  });
  assert.equal(new Headers(f.requests.at(-1)?.init.headers).get("X-LCM-Dashboard"), "never");
  assert.equal(f.requests.length, 2);
  assert.equal(submitted.result.schemaVersion, 1);
  assert.equal(JSON.stringify(submitted.result).includes(apiKey), false);
  for (const [action, path, method] of [
    ["update", "/v1/deployments/demo", "PATCH"], ["delete", "/v1/deployments/demo?target=both", "DELETE"],
    ["start", "/v1/deployments/demo/start", "POST"], ["stop", "/v1/deployments/demo/stop", "POST"],
    ["restart", "/v1/deployments/demo/restart", "POST"]
  ]) {
    assert.equal((await f.run(["deployment", action!, "demo", "--target", "both", "--no-wait",
      ...(action === "update" ? ["--image", "next"] : [])])).exitCode, 0);
    assert.equal(f.requests.at(-1)?.path, path);
    assert.equal(f.requests.at(-1)?.init.method, method);
  }
});

test("dashboard suppression fails closed on an old backend before mutation/build", async () => {
  const f = fixture(() => Response.json({ ...backend, features: [] }));
  for (const args of [
    ["deployment", "restart", "demo", "--target", "linux", "--dashboard", "never"],
    ["project", "launch", ".", "--id", "demo", "--target", "linux", "--dashboard", "never"]
  ]) {
    assert.equal((await f.run(args)).result.error?.code, "backend_upgrade_required");
  }
  assert.equal(f.requests.filter((entry) => entry.init.method === "POST").length, 0);
});

test("ambiguous CLI mutation transport failures are not resubmitted", async () => {
  const f = fixture(() => { throw new TypeError("connection lost"); });
  const outcome = await f.run(["deployment", "start", "demo", "--target", "linux"]);
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.result.error!.message, /may have been accepted/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.starts(), 1);
});

test("CLI waits/resumes both job kinds and returns partial/failed exit codes", async () => {
  let status: Operation["status"] = "partial";
  const build: ProjectBuild = {
    id: jobId, imageId: "demo", projectDirectory: "C:\\project", target: "linux", status: "succeeded",
    createdAt: job.createdAt, results: [{ platform: "linux", status: "succeeded", stage: "ready" }],
    input: { id: "demo", projectDirectory: "C:\\project", target: "linux" }
  };
  const f = fixture((path) => Response.json(path === "/v1/builds" ? [build]
    : path.startsWith("/v1/operations/") ? { ...job, status } : job));
  assert.equal((await f.run(["deployment", "start", "demo", "--target", "linux"])).exitCode, 3);
  status = "failed";
  assert.equal((await f.run(["job", "wait", jobId, "--kind", "deployment"])).exitCode, 1);
  assert.equal((await f.run(["job", "show", jobId, "--kind", "build"])).exitCode, 0);
  assert.equal((await f.run(["job", "wait", jobId, "--kind", "build"])).exitCode, 0);
});

test("job wait timeout and cancellation retain resumable IDs, never cancel backend work", async () => {
  const f = fixture(() => Response.json(job));
  const timed = await f.run(["deployment", "start", "demo", "--target", "linux", "--timeout", "1"]);
  assert.equal(timed.exitCode, 4);
  assert.deepEqual(timed.result.error?.job, job);
  assert.match(timed.result.error!.message, /lcm job wait .* --kind deployment/);
  const controller = new AbortController();
  f.dependencies.fetcher = async () => {
    setTimeout(() => controller.abort(), 20);
    return Response.json(job);
  };
  const cancelled = await f.run(["deployment", "restart", "demo", "--target", "linux"], controller.signal);
  assert.equal(cancelled.exitCode, 130);
  assert.deepEqual(cancelled.result.error?.job, job);
});

test("project launch uses shared build settings then deploys only a successful imported image", async () => {
  let failed = false;
  const f = fixture((path, init) => {
    if (path === "/v1/backend") return Response.json(backend);
    if (path === "/v1/projects/inspect") return Response.json({ plan: "ready" });
    if (path === "/v1/builds") return Response.json({
      id: jobId, imageId: "demo", projectDirectory: "C:\\project", target: "linux",
      status: failed ? "failed" : "succeeded", createdAt: job.createdAt, results: [],
      input: JSON.parse(String(init.body))
    });
    return Response.json({ ...job, status: "succeeded" });
  });
  assert.equal((await f.run(["project", "inspect", ".", "--target", "linux"])).exitCode, 0);
  const args = ["project", "launch", ".", "--id", "demo", "--target", "linux", "--linux-builder", "default",
    "--linux-dockerfile-mode", "generated", "--linux-port", "8080", "--dashboard", "never"];
  assert.equal((await f.run(args)).exitCode, 0);
  assert.equal(f.requests.at(-1)?.path, "/v1/deployments");
  assert.deepEqual(JSON.parse(String(f.requests.at(-1)?.init.body)), { id: "demo", profile: "demo", target: "linux" });
  const build = f.requests.find((entry) => entry.path === "/v1/builds")!;
  assert.deepEqual(JSON.parse(String(build.init.body)).linux, { builder: "default", dockerfileMode: "generated", containerPort: 8080 });
  failed = true;
  assert.equal((await f.run(args)).exitCode, 1);
  assert.equal(f.requests.at(-1)?.path, "/v1/builds");
});

test("configuration failures are safe and human job output is readable", async () => {
  const f = fixture();
  f.dependencies.load = async () => { throw new Error("Cannot load LCM settings."); };
  const result = await f.run(["container", "list", "--json"]);
  assert.equal(result.exitCode, 2);
  assert.equal(JSON.stringify(result.result).includes(apiKey), false);
  assert.match(formatCli({ schemaVersion: 1, ok: true, command: "job list", data: [job] }), /ID\s+STATUS/);
  assert.match(formatCli({ schemaVersion: 1, ok: true, command: "job list", data: [] }), /No results/);
  assert.match(formatCli({ schemaVersion: 1, ok: true, command: "container list", data: {
    runtimes: [{ platform: "linux", available: true, containers: [
      { name: "my-app", state: "running", image: "app:local", deploymentId: "demo" }
    ] }, { platform: "windows", available: false, error: { code: "runtime_access_denied" } }]
  } }), /my-app\s+running\s+app:local[\s\S]+windows: unavailable[\s\S]+runtime_access_denied/);
  const invalid = fixture();
  invalid.dependencies.start = undefined;
  invalid.dependencies.env = { LCM__AutoStart: "invalid" };
  assert.equal((await invalid.run(["container", "list"])).exitCode, 2);
  assert.equal(invalid.requests.length, 0);
});

test("real CLI emits exactly one versioned JSON result without backend setup", async () => {
  const execute = promisify(execFile);
  for (const args of [["--help", "--json"], ["deployment", "delete", "demo", "--json"]]) {
    const outcome = await execute(process.execPath, ["src\\cli\\main.ts", ...args]).catch((error: unknown) => {
      if (error instanceof Error && "stdout" in error && "stderr" in error) {
        return { stdout: String(error.stdout), stderr: String(error.stderr) };
      }
      throw error;
    });
    const result: unknown = JSON.parse(outcome.stdout);
    assert.ok(result && typeof result === "object" && "schemaVersion" in result && result.schemaVersion === 1);
    assert.equal(outcome.stderr, "");
  }
});
