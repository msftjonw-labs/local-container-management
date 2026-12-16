import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Agent, request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { configuration, ManagementError } from "../src/management/models.ts";
import type { Configuration, Instance, Platform } from "../src/management/models.ts";
import { containerName } from "../src/management/runtime.ts";
import type { ContainerView, Runtime } from "../src/management/runtime.ts";
import { createManagementApi } from "../src/management/server.ts";
import { ManagementService } from "../src/management/service.ts";
import { ManagementStore } from "../src/management/store.ts";
import { DashboardSessions } from "../src/management/sessions.ts";
import { ManagementEvents } from "../src/management/events.ts";
import type { ProjectBuilder } from "../src/management/projects.ts";
import { BuildKitProjects } from "../src/management/projects.ts";
import { executeCli } from "../src/cli/commands.ts";
import { readMcpSettings } from "../src/mcp/client.ts";

const apiKey = "management-test-secret-with-at-least-32-characters";
const config = configuration.parse({
  profiles: {
    demo: {
      linux: { image: "demo-linux:local" },
      windows: { image: "demo-windows:local" }
    },
    next: {
      linux: { image: "next-linux:local", hostPort: 18081 },
      windows: { image: "next-windows:local" }
    },
    linux: { linux: { image: "linux-only:local" } }
  }
});

class FakeRuntime implements Runtime {
  windowsDockerContext?: string;
  containers = new Map<string, ContainerView>();
  calls: string[] = [];
  failWindows = false;
  failValidation = false;
  addressFailure: (() => void) | undefined;
  logsFailure = false;
  gate: Promise<void> = Promise.resolve();
  async images(platform: Platform): Promise<string[]> { return [`demo-${platform}:local`]; }
  imageReferences = ["unused:local"];
  removedImages: string[] = [];
  missingImagePlatforms = new Set<Platform>();
  async imageIdentity() { return { id: `sha256:${"a".repeat(64)}`, references: this.imageReferences }; }
  async imageInventory(platform: Platform) {
    if (platform === "windows" && this.failWindows) throw new ManagementError(502, "runtime_access_denied", "Windows unavailable.");
    return this.missingImagePlatforms.has(platform) ? [] : [{ ...await this.imageIdentity(), inUse: false }];
  }
  async removeImage(platform: Platform, id: string) {
    this.removedImages.push(`${platform}:${id}`);
    this.missingImagePlatforms.add(platform);
  }
  async adopt(platform: Platform, containerId: string): Promise<Instance> {
    const container = [...this.containers.values()].find((entry) => entry.id === containerId && entry.platform === platform);
    if (!container) throw new ManagementError(404, "container_missing", "Container does not exist.");
    return {
      adopted: { id: container.id, name: container.name },
      ...(platform === "windows" ? { windowsDockerContext: this.windowsDockerContext } : {}),
      custom: { image: container.image, resolvedImage: `sha256:${"a".repeat(64)}`, pull: false, environment: {}, containerPort: 8080 },
      runtimeOptions: { publish: [], restart: "no", maximumRetryCount: 0 }
    };
  }

  async validate(platform: Platform, instance: Instance): Promise<string | void> {
    this.calls.push(`validate:${platform}`);
    if (this.failValidation) throw new ManagementError(502, "image_missing", "Replacement image is unavailable.");
    if (instance.custom) return `sha256:${"a".repeat(64)}`;
  }
  async list(platform: Platform): Promise<ContainerView[]> {
    if (platform === "windows" && this.failWindows) throw new ManagementError(502, "access_denied", "Windows runtime is inaccessible.");
    return [...this.containers.values()].filter((entry) => entry.platform === platform).map((entry) => ({ ...entry }));
  }
  async inspect(platform: Platform, name: string): Promise<ContainerView | undefined> {
    return (await this.list(platform)).find((entry) => entry.name === name);
  }
  async create(platform: Platform, managerId: string, id: string, instance: Instance): Promise<void> {
    await this.gate;
    this.calls.push(`create:${platform}`);
    if (platform === "windows" && this.failWindows) throw new ManagementError(502, "access_denied", "Windows runtime is inaccessible.");
    const name = containerName(managerId, id, platform);
    this.containers.set(name, {
      id: name, name, platform, image: instance.custom?.image ?? instance.profile!, running: true,
      managed: true, deploymentId: id, state: "running", health: null
    });
  }
  async remove(platform: Platform, managerId: string, id: string, instance?: Instance): Promise<void> {
    this.calls.push(`remove:${platform}`);
    this.containers.delete(containerName(managerId, id, platform, instance));
  }
  async start(platform: Platform, managerId: string, id: string, instance?: Instance): Promise<void> {
    this.calls.push(`start:${platform}`);
    const container = this.containers.get(containerName(managerId, id, platform, instance));
    if (container) container.running = true;
  }
  async stop(platform: Platform, managerId: string, id: string, instance?: Instance): Promise<void> {
    this.calls.push(`stop:${platform}`);
    const container = this.containers.get(containerName(managerId, id, platform, instance));
    if (container) container.running = false;
  }
  async ready(platform: Platform, managerId: string, id: string, instance: Instance): Promise<string | undefined> {
    return this.address(platform, managerId, id, instance);
  }
  async address(platform: Platform, _managerId: string, _id: string, instance: Instance): Promise<string | undefined> {
    this.addressFailure?.();
    if (platform === "linux" && !instance.hostPort) return undefined;
    return platform === "linux" ? `http://127.0.0.1:${instance.hostPort}` : "http://172.20.1.2:8080";
  }
  async logs(): Promise<string> {
    if (this.logsFailure) throw new ManagementError(404, "container_missing", "Container does not exist.");
    return "Demo application listening on port 8080.";
  }
}

async function fixture(
  t: TestContext, settings: Configuration = config,
  lifecycle?: (action: "restart" | "stop") => () => void,
  openBrowser?: () => Promise<void>, builder?: ProjectBuilder,
  activity?: { touch(): void; beginRequest(): () => void }
) {
  const directory = await mkdtemp(join(tmpdir(), "management-api-"));
  const store = new ManagementStore(directory);
  await store.initialize();
  const runtime = new FakeRuntime();
  const service = new ManagementService(settings, store, runtime, undefined, undefined, builder);
  let now = Date.now();
  const sessions = new DashboardSessions("LocalContainerManagementTest", () => now);
  const server = createManagementApi(service, apiKey, sessions, lifecycle, openBrowser, activity);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  // Exercise Node's real HTTP parser over paired streams, without depending on host networking.
  const agent = new Agent();
  agent.createConnection = () => {
    const [client, peer] = duplexPair();
    server.emit("connection", peer);
    return client;
  };
  const localFetch = (url: string, init: RequestInit = {}): Promise<Response> => new Promise((resolve, reject) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    if (typeof init.body === "string") headers["content-length"] = String(Buffer.byteLength(init.body));
    const request = httpRequest(url, { agent, method: init.method, headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) value.forEach((item) => headers.append(name, item));
          else if (value !== undefined) headers.set(name, value);
        }
        resolve(new Response(init.method === "HEAD" ? null : Buffer.concat(chunks), { status: response.statusCode, headers }));
      });
    });
    request.on("error", reject);
    request.end(init.body);
  });
  const request = (path: string, method = "GET", body?: unknown) => localFetch(`${base}${path}`, {
    method, headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  t.after(async () => {
    agent.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await service.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function complete(response: Response) {
    assert.equal(response.status, 202, await response.clone().text());
    const location = response.headers.get("location");
    assert.ok(location && location.startsWith("/v1/operations/"));
    for (let attempt = 0; attempt < 200; attempt++) {
      const operation = await (await request(location)).json();
      if (!["queued", "running"].includes(operation.status)) return operation;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Operation failed to finish.");
  }
  async function completeBuild(response: Response) {
    assert.equal(response.status, 202, await response.clone().text());
    const queued = await response.json();
    for (let attempt = 0; attempt < 200; attempt++) {
      const build = (await (await request("/v1/builds")).json()).find((entry: { id: string }) => entry.id === queued.id);
      if (build && !["queued", "running"].includes(build.status)) return build;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Project build did not finish.");
  }
  return {
    store, service, runtime, request, base, directory, complete, completeBuild, fetch: localFetch, agent, sessions, server,
    advanceTime: (milliseconds: number) => { now += milliseconds; }
  };
}

test("Test Center uses authenticated APIs, validates definitions and records blocked runs without runtime mutations", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.fetch(`${f.base}/v1/tests/runs`)).status, 401);
  const environment = await (await f.request("/v1/tests/environment?target=both")).json();
  assert.equal(environment.backend, "available");
  assert.equal(environment.platforms.length, 2);
  assert.equal((await f.request("/v1/tests/review", "POST", {
    name: "unsafe", source: { kind: "image", id: "demo" }, target: "linux", suite: "readiness",
    readinessPath: "//example.com"
  })).status, 400);
  f.runtime.failValidation = true;
  const review = await (await f.request("/v1/tests/review", "POST", {
    name: "blocked run", source: { kind: "image", id: "demo" }, target: "both", suite: "readiness"
  })).json();
  assert.ok(review.results.every((entry: { status: string }) => entry.status === "blocked"));
  const response = await f.request("/v1/tests/runs", "POST", { reviewId: review.reviewId });
  assert.equal(response.status, 202);
  const run = await response.json();
  assert.equal(response.headers.get("location"), `/v1/tests/runs/${run.id}`);
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await f.service.tests.get(run.id)).status === "blocked") break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const exported = await f.request(`/v1/tests/runs/${run.id}/report`);
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get("content-disposition") ?? "", /attachment.*\.json/);
  assert.equal((await exported.json()).status, "blocked");
  assert.equal((await (await f.request("/v1/tests/runs")).json()).length, 1);
  await f.request("/v1/operations", "DELETE");
  assert.equal((await (await f.request("/v1/tests/runs")).json()).length, 1);
  assert.ok(f.runtime.calls.every((call) => call.startsWith("validate:")));
});

test("API launches open the dashboard once after completion; reads, stop, delete and dashboard actions do not", async (t) => {
  let opened = 0;
  const f = await fixture(t, config, undefined, async () => { opened++; });
  let release!: () => void;
  f.runtime.gate = new Promise<void>((resolve) => { release = resolve; });
  const created = await f.request("/v1/deployments", "POST", { id: "launch", profile: "demo", target: "both" });
  await f.request("/v1/deployments");
  await f.request("/v1/containers?target=both");
  await f.request("/v1/build-environment?target=both");
  assert.equal(opened, 0, "Opening must wait for container readiness, not submission.");
  release();
  const completed = await f.complete(created);
  assert.equal(completed.status, "succeeded");
  await t.waitFor(() => opened === 1);
  await f.request(`/v1/operations/${completed.id}`);
  await f.request(`/v1/operations/${completed.id}`);
  assert.equal(opened, 1, "Polling must not open additional tabs.");
  await f.complete(await f.request("/v1/deployments/launch/stop", "POST", { target: "both" }));
  assert.equal(opened, 1);
  await f.complete(await f.request("/v1/deployments/launch/start", "POST", { target: "both" }));
  await t.waitFor(() => opened === 2);
  await f.complete(await f.request("/v1/deployments/launch", "PATCH", { profile: "next", target: "both" }));
  await t.waitFor(() => opened === 3);
  await f.complete(await f.request("/v1/deployments/launch/restart", "POST", { target: "both" }));
  await t.waitFor(() => opened === 4);
  await f.complete(await f.request("/v1/deployments/launch?target=both", "DELETE"));
  assert.equal(opened, 4);

  const signIn = await f.fetch(`${f.base}/v1/session`, {
    method: "POST", headers: { Origin: f.base, "Content-Type": "application/json" },
    body: JSON.stringify({ launchToken: f.sessions.launchToken() })
  });
  assert.equal(signIn.status, 200);
  const cookie = signIn.headers.get("set-cookie")!.split(";")[0]!;
  await f.complete(await f.fetch(`${f.base}/v1/deployments`, {
    method: "POST", headers: { Cookie: cookie, Origin: f.base, "Content-Type": "application/json" },
    body: JSON.stringify({ id: "from-dashboard", profile: "demo", target: "linux" })
  }));
  await f.service.close();
  assert.equal(opened, 4, "An already-open dashboard must not open another tab.");
});

test("CLI dashboard suppression persists after no-wait and does not change default API behavior", async (t) => {
  let opened = 0;
  const f = await fixture(t, config, undefined, async () => { opened++; });
  let release!: () => void;
  f.runtime.gate = new Promise<void>((resolve) => { release = resolve; });
  const submitted = await executeCli(["deployment", "create", "quiet", "--image", "demo", "--target", "both",
    "--dashboard", "never", "--no-wait"], new AbortController().signal, {
    load: async () => ({ config: readMcpSettings({ Management__ApiKey: apiKey, LCM__Url: f.base }) }),
    start: async () => {},
    fetcher: async (url, init) => f.fetch(String(url), init)
  });
  assert.equal(submitted.exitCode, 0);
  const queued = submitted.result.data as { id: string; status: string };
  assert.equal(queued.status, "queued");
  release();
  await f.complete(Response.json(queued, { status: 202, headers: { Location: `/v1/operations/${queued.id}` } }));
  const quiet = (path: string, body: unknown, method = "POST") => f.fetch(`${f.base}${path}`, {
    method, headers: { "X-Api-Key": apiKey, "Content-Type": "application/json", "X-LCM-Dashboard": "never" },
    body: JSON.stringify(body)
  });
  await f.complete(await quiet("/v1/deployments/quiet/restart", { target: "both" }));
  await f.complete(await quiet("/v1/deployments/quiet", { target: "both", profile: "next" }, "PATCH"));
  await f.complete(await quiet("/v1/deployments/quiet/start", { target: "both" }));
  assert.equal(opened, 0);
  const invalid = await f.fetch(`${f.base}/v1/deployments/quiet/restart`, {
    method: "POST", headers: { "X-Api-Key": apiKey, "Content-Type": "application/json", "X-LCM-Dashboard": "sometimes" },
    body: JSON.stringify({ target: "both" })
  });
  assert.equal(invalid.status, 400);
  await f.complete(await f.request("/v1/deployments/quiet/start", "POST", { target: "both" }));
  await t.waitFor(() => opened === 1);
});

test("partial launches open the dashboard but fully failed launches do not", async (t) => {
  let opened = 0;
  const f = await fixture(t, config, undefined, async () => { opened++; });
  f.runtime.failWindows = true;
  const partial = await f.complete(await f.request("/v1/deployments", "POST", { id: "partial", profile: "demo", target: "both" }));
  assert.equal(partial.status, "partial");
  await t.waitFor(() => opened === 1);
  f.runtime.failValidation = true;
  const failed = await f.complete(await f.request("/v1/deployments", "POST", { id: "failed", profile: "demo", target: "windows" }));
  assert.equal(failed.status, "failed");
  await f.service.close();
  assert.equal(opened, 1);
});

test("browser launch failures are reported in management logs without failing container operations", async (t) => {
  const f = await fixture(t, config, undefined, async () => {
    throw new ManagementError(503, "browser_unavailable", "Default browser is unavailable.");
  });
  const completed = await f.complete(await f.request("/v1/deployments", "POST", { id: "launch", profile: "demo", target: "linux" }));
  assert.equal(completed.status, "succeeded");
  await t.waitFor(async () => (await f.service.logSnapshot("launch", "linux", 100)).management.some(
    (entry) => entry.level === "error" && entry.message.includes("dashboard could not be opened (browser_unavailable)")));
  const next = await f.complete(await f.request("/v1/deployments", "POST", { id: "next", profile: "demo", target: "windows" }));
  assert.equal(next.status, "succeeded");
});

test("management API rejects unauthorized, duplicate-key, cross-origin and DNS-rebinding requests", async (t) => {
  const { base, fetch, agent } = await fixture(t);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal((await fetch(`${base}/v1/containers`)).status, 401);
  assert.equal((await fetch(`${base}/v1/containers`, { headers: { "X-Api-Key": "wrong" } })).status, 401);
  for (const [name, value] of [
    ["Origin", "https://evil.example"],
    ["Host", "evil.example"],
    ["Sec-Fetch-Site", "cross-site"]
  ] as const) {
    const response = await fetch(`${base}/v1/deployments`, { headers: { [name]: value, "X-Api-Key": apiKey } });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  }
  const duplicate = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(`${base}/v1/containers`, { agent, headers: { "X-Api-Key": [apiKey, apiKey] } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });

    request.on("error", reject);
    request.end();
  });
  assert.equal(duplicate, 401);
});

test("clearing history persists deletion of completed records but retains active work and deployments", async (t) => {
  const { request, complete, runtime, directory, store } = await fixture(t);
  await complete(await request("/v1/deployments", "POST", { id: "past", profile: "demo", target: "windows" }));
  await store.change((state) => {
    state.builds.push({
      id: "12345678-1234-4234-8234-123456789012", imageId: "active-build", projectDirectory: directory,
      target: "linux", status: "queued", createdAt: new Date().toISOString(),
      input: { id: "active-build", projectDirectory: directory, target: "linux", linux: { builder: "configured", dockerfile: "Dockerfile" } },
      results: [{ platform: "linux", status: "pending", stage: "queued" }]
    });
  });
  let release = () => {};
  runtime.gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    assert.equal((await request("/v1/deployments", "POST", { id: "active", profile: "demo", target: "linux" })).status, 202);
    const cleared = await (await request("/v1/operations", "DELETE")).json();
    assert.deepEqual(cleared, { cleared: 1, retained: 2 });
    assert.equal((await (await request("/v1/deployments")).json()).length, 2);
    const saved = JSON.parse(await readFile(join(directory, "management.json"), "utf8"));
    assert.equal(saved.operations.length, 1);
    assert.equal(saved.operations[0].deploymentId, "active");
    assert.equal(saved.builds[0].status, "queued");
  } finally { release(); }
});

test("project builds persist partial imports, expose catalog images and deploy them without profile assumptions", async (t) => {
  let failWindows = true;
  const builder: ProjectBuilder = { async build(input, platform, progress, diagnostic) {
    await progress("building");
    await diagnostic?.({ phase: "build-export", command: "docker buildx build", builder: "configured",
      timestamp: new Date().toISOString(), durationMs: 12, exitCode: platform === "windows" ? 1 : 0,
      outcome: platform === "windows" ? "failed" : "succeeded", output: "compiler: diagnostic details", truncated: false });
    if (platform === "windows" && failWindows) throw new ManagementError(503, "builder_unavailable", "Windows builder unavailable.");
    await progress("loading");
    await progress("validating");
    return { image: `local/${input.id}:${platform}`, pull: false, environment: {},
      resolvedImage: `sha256:${"a".repeat(64)}`, ...(platform === "linux" ? { containerPort: 80 } : {}) };
  } };
  const { request, completeBuild, complete, directory, store } = await fixture(t, config, undefined, undefined, builder);
  const settings = { builder: "configured", dockerfile: "Dockerfile" };
  const first = await completeBuild(await request("/v1/builds", "POST", {
    id: "project", projectDirectory: directory, target: "both"
  }));
  assert.equal(first.status, "partial");
  assert.equal(first.results[1].error.code, "builder_unavailable");
  assert.equal(first.results[1].failureStage, "building");
  assert.equal(first.results[1].diagnostics[0].output, "compiler: diagnostic details");
  assert.deepEqual((await store.read()).builds[0]!.results[1]!.diagnostics, first.results[1].diagnostics);
  let image = (await (await request("/v1/profiles")).json()).find((entry: { id: string }) => entry.id === "project");
  assert.deepEqual(image.platforms, ["linux"]);
  assert.equal(image.kind, "imported");
  await complete(await request("/v1/deployments", "POST", { id: "project-deploy", profile: "project", target: "linux", linuxHostPort: 18100 }));
  const instance = (await store.read()).deployments[0]!.instances.linux!;
  assert.equal(instance.catalogId, "project");
  assert.equal(instance.profile, undefined);
  assert.equal(instance.custom?.resolvedImage, `sha256:${"a".repeat(64)}`);
  assert.deepEqual(instance.custom?.environment, {});
  failWindows = false;
  assert.equal((await completeBuild(await request("/v1/builds", "POST", {
    id: "project", projectDirectory: directory, target: "windows", windows: settings
  }))).status, "succeeded");
  image = (await (await request("/v1/profiles")).json()).find((entry: { id: string }) => entry.id === "project");
  assert.deepEqual(image.platforms, ["linux", "windows"]);
  assert.equal((await request("/v1/builds", "POST", {
    id: "project", projectDirectory: directory, target: "linux", linux: settings
  })).status, 409);
  await request("/v1/operations", "DELETE");
  assert.equal((await (await request("/v1/builds")).json()).length, 0);
  assert.ok((await store.read()).catalog.project?.linux);
  assert.equal((await request("/v1/projects/inspect", "POST", { projectDirectory: "." })).status, 400);
});

test("build environment and inspection separate platform builder/import readiness and expose source plans without running builds", async (t) => {
  const settings = configuration.parse({ wslcSession: "my-session", builders: { windows: "windows-team" } });
  const commands: string[][] = [];
  const builder = new BuildKitProjects(settings, async (command) => {
    commands.push(command.args);
    if (command.executable === "wsl") return { stdout: command.args[6] === "info"
      ? '{"os":"linux","architecture":"amd64","kernel":"WSL2"}'
      : '{"Name":"default","Driver":"docker","Nodes":[{"Status":"running","Platforms":["linux/amd64"]}]}', stderr: "" };
    assert.deepEqual(command.args, ["buildx", "ls", "--format", "json", "--timeout", "5s"]);
    return { stdout: [
      { Name: "linux-team", Nodes: [{ Status: "running", Platforms: ["linux/amd64"] }] },
      { Name: "windows-team", Nodes: [{ Status: "running", Platforms: ["windows/amd64"] }] }
    ].map((entry) => JSON.stringify(entry)).join("\n"), stderr: "" };
  });
  const { request, fetch, base, runtime, directory, store } = await fixture(t, settings, undefined, undefined, builder);
  runtime.list = async (platform) => {
    if (platform === "linux") throw new ManagementError(502, "runtime_command_failed", "Configured WSLc session is unavailable.");
    return [];
  };
  const response = await request("/v1/build-environment?target=both");
  assert.equal(response.status, 200);
  const environment = await response.json();
  assert.equal(environment.buildApiVersion, 1);
  assert.equal(environment.ready, false);
  assert.equal(environment.configuration.builders.windows, "windows-team");
  assert.equal(environment.configuration.linux.wslcSession, "my-session");
  assert.equal(environment.platforms[0].build.name, "default");
  assert.equal(environment.platforms[0].build.execution, "linux-wsl-docker");
  assert.equal(environment.configuration.linux.dockerDistribution, "Ubuntu");
  assert.equal(environment.platforms[0].build.available, true);
  assert.equal(environment.platforms[0].import.available, false);
  assert.equal(environment.platforms[1].ready, true);
  assert.equal((await fetch(`${base}/v1/build-environment`)).status, 401);
  assert.equal((await request("/v1/build-environment?target=invalid")).status, 400);
  await writeFile(join(directory, "Cargo.toml"), "[package]\n");
  await writeFile(join(directory, "Dockerfile.windows"), "FROM scratch\nCOPY artifacts/server.exe /app/\n");
  const inspect = async (windows = {}) => (await request("/v1/projects/inspect", "POST", {
    projectDirectory: directory, target: "windows", windows
  })).json();
  const existing = await inspect();
  assert.equal(existing.ready, false);
  assert.deepEqual(existing.plans[0].inputs.missing, ["artifacts/server.exe"]);
  const generated = await inspect({ dockerfileMode: "generated" });
  assert.equal(generated.ready, true);
  assert.equal(generated.plans[0].strategy, "generated");
  assert.equal(generated.plans[0].build.name, "windows-team");
  assert.match(generated.plans[0].generatedDockerfile, /vcvars64.bat/);
  assert.equal(generated.plans.length, 1);
  assert.deepEqual((await store.read()).builds, []);
  assert.ok(commands.every((args) => args[1] === "ls" || (args[0] === "--distribution" && ["info", "buildx"].includes(args[6]!))));
});

test("imported Linux apps receive distinct available persisted ports while workers and Windows stay unpublished", async (t) => {
  const { request, complete, store, directory } = await fixture(t);
  const occupied = createServer();
  occupied.listen(0, "127.0.0.1");
  await once(occupied, "listening");
  t.after(() => new Promise<void>((resolve, reject) => occupied.close((error) => error ? reject(error) : resolve())));
  const address = occupied.address();
  assert.ok(address && typeof address !== "string");
  const image = { image: "imported:local", pull: false, environment: {}, resolvedImage: `sha256:${"a".repeat(64)}` };
  await store.change((state) => {
    state.catalog.web = { description: "Web app", linux: { ...image, containerPort: 80 }, windows: { ...image, containerPort: 80 } };
    state.catalog.worker = { description: "Worker", linux: image };
  });
  const responses = await Promise.all(["first", "second"].map((id) =>
    request("/v1/deployments", "POST", { id, profile: "web", target: "both" })));
  const operations = await Promise.all(responses.map(complete));
  const saved = JSON.parse(await readFile(join(directory, "management.json"), "utf8"));
  const ports: number[] = [];
  for (const [index, id] of ["first", "second"].entries()) {
    const deployment = (await store.read()).deployments.find((entry) => entry.id === id)!;
    const port = deployment.instances.linux?.hostPort;
    assert.ok(typeof port === "number" && port >= 1024 && port <= 65535);
    assert.notEqual(port, address.port);
    ports.push(port);
    assert.equal(saved.deployments.find((entry: { id: string }) => entry.id === id).instances.linux.hostPort, port);
    assert.equal(operations[index].results[0].url, `http://127.0.0.1:${port}`);
    assert.equal(deployment.instances.windows?.hostPort, undefined);
  }
  assert.notEqual(ports[0], ports[1]);
  await complete(await request("/v1/deployments/first/restart", "POST", { target: "linux" }));
  assert.equal((await store.read()).deployments.find((entry) => entry.id === "first")?.instances.linux?.hostPort, ports[0]);
  const worker = await complete(await request("/v1/deployments", "POST", { id: "worker", profile: "worker", target: "linux" }));
  assert.equal(worker.results[0].url, undefined);
  assert.equal((await store.read()).deployments.find((entry) => entry.id === "worker")?.instances.linux?.hostPort, undefined);
});

test("backend controls require authentication and same-origin intent and run only after accepting the response", async (t) => {
  const actions: string[] = [];
  const { base, fetch, sessions } = await fixture(t, config, (action) => () => { actions.push(action); });
  const signedIn = await fetch(`${base}/v1/session`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ launchToken: sessions.launchToken() })
  });
  const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
  assert.equal((await fetch(`${base}/v1/backend/restart`, { method: "POST" })).status, 401);
  assert.equal((await fetch(`${base}/v1/backend/restart`, { method: "POST", headers: { Cookie: cookie } })).status, 403);
  assert.equal((await fetch(`${base}/v1/backend/stop`, { method: "POST", headers: { Cookie: cookie, Origin: "http://evil.example" } })).status, 403);
  assert.deepEqual(actions, []);
  const result = await fetch(`${base}/v1/backend/restart`, { method: "POST", headers: { Cookie: cookie, Origin: base } });
  assert.equal(result.status, 202);
  assert.deepEqual(await result.json(), { action: "restart", status: "accepted" });
  assert.deepEqual(actions, ["restart"]);
});

test("authenticated dashboard event streams receive CLI restart/stop notifications without keeping the backend active", async (t) => {
  let notify: (action: "restart" | "stop") => void = () => {};
  let active = 0;
  let touched = 0;
  const f = await fixture(t, config, (action) => () => notify(action), undefined, undefined, {
    touch: () => { touched++; },
    beginRequest: () => { active++; return () => { active--; }; }
  });
  notify = f.server.notifyLifecycle;
  assert.equal((await f.fetch(`${f.base}/v1/backend/events`)).status, 401);
  const signIn = await f.fetch(`${f.base}/v1/session`, {
    method: "POST", headers: { Origin: f.base, "Content-Type": "application/json" },
    body: JSON.stringify({ launchToken: f.sessions.launchToken() })
  });
  const cookie = signIn.headers.get("set-cookie")!.split(";")[0]!;
  async function subscribe() {
    return new Promise<{ completed: Promise<string> }>((resolve, reject) => {
      const request = httpRequest(`${f.base}/v1/backend/events`, {
        agent: f.agent, headers: { Cookie: cookie }
      }, (response) => {
        if (response.statusCode !== 200) { response.resume(); reject(new Error("Event subscription failed.")); return; }
        let text = "";
        const completed = new Promise<string>((done, fail) => {
          response.on("error", fail);
          response.on("end", () => done(text));
        });
        response.on("data", (chunk: Buffer) => {
          text += chunk.toString();
          if (text.includes("event: ready")) resolve({ completed });
        });
      });
      request.on("error", reject);
      request.end();
    });
  }
  for (const action of ["restart", "stop"] as const) {
    const before = touched;
    const streams = await Promise.all([subscribe(), subscribe()]);
    assert.equal(touched, before, "Passive browser subscriptions must not reset idle shutdown.");
    assert.equal(active, 0, "Long-lived streams must not count as active API work.");
    const result = await f.fetch(`${f.base}/v1/backend/${action}`, {
      method: "POST", headers: { "X-Api-Key": apiKey, Origin: f.base }
    });
    assert.equal(result.status, 202);
    for (const text of await Promise.all(streams.map((stream) => stream.completed))) {
      assert.match(text, /event: lifecycle/);
      assert.ok(text.includes(`"action":"${action}"`));
      assert.equal(text.includes(apiKey), false);
    }
  }
  assert.deepEqual(f.runtime.calls, []);
});

test("dashboard heartbeats only refresh activity after user input; MCP requests count as activity", async (t) => {
  let activityCount = 0;
  const { base, fetch, sessions } = await fixture(t, config, undefined, undefined, undefined, {
    touch: () => { activityCount++; },
    beginRequest: () => () => undefined
  });
  const signedIn = await fetch(`${base}/v1/session`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ launchToken: sessions.launchToken() })
  });
  const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
  const sessionHeaders = { Cookie: cookie, Origin: base, "Content-Type": "application/json" };
  assert.equal(activityCount, 1);
  assert.equal((await fetch(`${base}/v1/heartbeat`, {
    method: "POST", headers: sessionHeaders, body: JSON.stringify({ active: false })
  })).status, 200);
  assert.equal(activityCount, 1);
  assert.equal((await fetch(`${base}/v1/heartbeat`, {
    method: "POST", headers: sessionHeaders, body: JSON.stringify({ active: true })
  })).status, 200);
  assert.equal(activityCount, 2);
  assert.equal((await fetch(`${base}/v1/containers`, { headers: { "X-Api-Key": apiKey } })).status, 200);
  assert.equal(activityCount, 3);
  assert.equal((await fetch(`${base}/v1/containers`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal(activityCount, 3);
});

test("idle shutdown remains blocked while a deployment operation is queued or running", async (t) => {
  const { service, runtime, request, complete } = await fixture(t);
  let release!: () => void;
  runtime.gate = new Promise<void>((resolve) => { release = resolve; });
  const response = await request("/v1/deployments", "POST", { id: "busy", profile: "demo", target: "linux" });
  assert.equal(response.status, 202);
  assert.equal(await service.hasActiveWork(), true);
  service.stopAccepting();
  assert.equal((await request("/v1/deployments", "POST", { id: "rejected", profile: "demo", target: "linux" })).status, 503);
  release();
  await complete(response);
  assert.equal(await service.hasActiveWork(), false);
});

test("log snapshots include OS-specific management events and explicitly report container-log failures", async (t) => {
  const { request, complete, runtime } = await fixture(t);
  runtime.failWindows = true;
  await complete(await request("/v1/deployments", "POST", { id: "demo", profile: "demo", target: "both" }));
  const linux = await (await request("/v1/deployments/demo/logs?platform=linux")).json();
  assert.match(linux.text, /Demo application listening/);
  assert.ok(linux.management.some((entry: { message: string }) => entry.message === "create succeeded."));
  assert.ok(!linux.management.some((entry: { message: string }) => entry.message.includes("access_denied")));
  runtime.logsFailure = true;
  const windows = await (await request("/v1/deployments/demo/logs?platform=windows")).json();
  assert.equal(windows.containerError.code, "container_missing");
  assert.ok(windows.management.some((entry: { message: string }) => entry.message.includes("access_denied")));
});

test("management event history is bounded and scoped to the requested deployment and platform", () => {
  const events = new ManagementEvents();
  events.record("info", "old", "demo", "linux");
  for (let index = 0; index < 1000; index++) events.record("info", String(index), "demo", "linux");
  events.record("info", "other deployment", "other", "linux");
  events.record("info", "other platform", "demo", "windows");
  events.record("error", "Linux runtime error", undefined, "linux");
  const entries = events.forDeployment("demo", "linux", 1000);
  assert.ok(entries.length <= 1000);
  assert.ok(!entries.some((entry) => ["old", "other deployment", "other platform"].includes(entry.message)));
  assert.equal(entries.at(-1)?.message, "Linux runtime error");
});

test("reopening the browser requires a valid API key, not just a dashboard cookie", async (t) => {
  let opened = 0;
  const { base, fetch, sessions } = await fixture(t, config, undefined, async () => { opened++; });
  assert.equal((await fetch(`${base}/v1/browser`, { method: "POST" })).status, 401);
  const cookie = sessions.exchange(sessions.launchToken()).split(";")[0]!;
  assert.equal((await fetch(`${base}/v1/browser`, { method: "POST", headers: { Cookie: cookie, Origin: base } })).status, 403);
  const response = await fetch(`${base}/v1/browser`, { method: "POST", headers: { "X-Api-Key": apiKey } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { opened: true });
  assert.equal(opened, 1);
});

test("inventory remains available when a container stops or disappears during address discovery", async (t) => {
  const { request, complete, runtime } = await fixture(t);
  await complete(await request("/v1/deployments", "POST", { id: "race", profile: "demo", target: "linux" }));
  const container = [...runtime.containers.values()][0]!;
  runtime.addressFailure = () => {
    container.running = false;
    container.state = "exited";
    throw new ManagementError(502, "container_not_running", "Container is not running.");
  };
  const stopped = await (await request("/v1/containers?target=linux")).json();
  assert.equal(stopped.runtimes[0].available, true);
  assert.equal(stopped.runtimes[0].containers[0].running, false);
  assert.equal(stopped.runtimes[0].containers[0].state, "exited");
  assert.equal(stopped.runtimes[0].containers[0].url, undefined);
  container.running = true;
  runtime.addressFailure = () => {
    runtime.containers.clear();
    throw new ManagementError(502, "container_not_running", "Container is not running.");
  };
  const removed = await (await request("/v1/deployments/race/containers?target=linux")).json();
  assert.equal(removed.runtimes[0].available, true);
  assert.deepEqual(removed.runtimes[0].containers, []);
});

test("adoption persists the existing identity without replacing it and enables deployment inventory and lifecycle", async (t) => {
  const { runtime, request, complete, store, directory } = await fixture(t);
  runtime.windowsDockerContext = "selected-windows";
  const existing: ContainerView = {
    id: "c".repeat(64), name: "external-app", platform: "windows", image: "app:local",
    managed: false, running: true, state: "running", health: null
  };
  runtime.containers.set(existing.name, existing);
  const adopted = await request("/v1/deployments/adopt", "POST", { id: "adopted", platform: "windows", containerId: existing.id });
  assert.equal(adopted.status, 201);
  assert.equal((await adopted.json()).instances.windows.adopted.id, existing.id);
  const persisted = JSON.parse(await readFile(join(directory, "management.json"), "utf8"));
  assert.equal(persisted.deployments[0].instances.windows.adopted.id, existing.id);
  assert.deepEqual(runtime.calls, []);
  const inventory = await (await request("/v1/containers?target=windows")).json();
  assert.equal(inventory.runtimes[0].containers[0].managed, true);
  assert.equal(inventory.runtimes[0].containers[0].deploymentId, "adopted");
  assert.equal((await request("/v1/deployments/adopt", "POST", { id: "duplicate", platform: "windows", containerId: existing.id })).status, 409);
  assert.equal((await complete(await request("/v1/deployments/adopted/stop", "POST", { target: "windows" }))).status, "succeeded");
  assert.equal(existing.running, false);
  assert.equal((await complete(await request("/v1/deployments/adopted/start", "POST", { target: "windows" }))).status, "succeeded");
  assert.equal(existing.running, true);
  assert.equal((await complete(await request("/v1/deployments/adopted/restart", "POST", { target: "windows" }))).status, "succeeded");
  assert.equal(runtime.containers.has(existing.name), false);
  assert.equal((await store.read()).deployments[0]?.instances.windows?.adopted, undefined);
  assert.equal(runtime.containers.size, 1);
  assert.equal((await complete(await request("/v1/deployments/adopted?target=windows", "DELETE"))).status, "succeeded");
  assert.equal(runtime.containers.size, 0);
});

test("image inventory merges both runtimes and catalog metadata, filters platforms and reports missing/unavailable images", async (t) => {
  const f = await fixture(t);
  const digest = `sha256:${"d".repeat(64)}`;
  f.runtime.imageReferences.push(`unused@${digest}`);
  const imported = { image: "unused:local", resolvedImage: `sha256:${"a".repeat(64)}`, pull: false, environment: {} };
  await f.store.change((state) => {
    state.catalog.saved = { description: "Test image", linux: imported, windows: imported };
    state.catalog.missing = { description: "Not cached", linux: { ...imported, image: "gone:old", resolvedImage: `sha256:${"b".repeat(64)}` } };
  });
  const response = await f.request("/v1/image-inventory");
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.runtimes.map((entry: { platform: string }) => entry.platform), ["linux", "windows"]);
  const row = data.runtimes[0].images.find((entry: { name: string }) => entry.name === "unused");
  assert.equal(row.status, "registered");
  assert.equal(row.target, "linux");
  assert.ok(row.tagDigest.includes(digest));
  assert.match(row.details, /saved; Test image/);
  assert.equal(data.runtimes[0].images.find((entry: { name: string }) => entry.name === "gone").status, "missing");
  for (const os of ["linux", "windows"]) {
    const filtered = await (await f.request(`/v1/image-inventory?target=${os}`)).json();
    assert.deepEqual(filtered.runtimes.map((entry: { platform: string }) => entry.platform), [os]);
    assert.ok(filtered.runtimes[0].images.every((entry: { target: string }) => entry.target === os));
  }
  await f.complete(await f.request("/v1/deployments", "POST", { id: "uses-image", profile: "saved", target: "linux" }));
  const used = await (await f.request("/v1/image-inventory?target=linux")).json();
  assert.equal(used.runtimes[0].images[0].status, "in-use");
  f.runtime.failWindows = true;
  const partial = await (await f.request("/v1/image-inventory")).json();
  assert.equal(partial.runtimes[0].available, true);
  assert.equal(partial.runtimes[1].available, false);
  assert.equal(partial.runtimes[1].error.code, "runtime_access_denied");
  assert.ok(partial.runtimes[1].images.every((entry: { status: string }) => entry.status === "unavailable"));
});

test("combined image deletion removes matching platform registrations, preserves the other OS and cleans stale entries", async (t) => {
  const f = await fixture(t);
  const imported = { image: "unused:local", resolvedImage: `sha256:${"a".repeat(64)}`, pull: false, environment: {} };
  await f.store.change((state) => {
    state.catalog.saved = { description: "", linux: imported, windows: imported };
    state.catalog.alias = { description: "", linux: imported };
    state.catalog.unrelated = { description: "", linux: { ...imported, resolvedImage: `sha256:${"b".repeat(64)}` } };
  });
  const response = await f.request("/v1/images", "DELETE", { image: "unused:local", platform: "linux" });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).unregistered, ["saved", "alias"]);
  const state = await f.store.read();
  assert.equal(state.catalog.saved?.linux, undefined);
  assert.equal(state.catalog.saved?.windows?.resolvedImage, imported.resolvedImage);
  assert.equal(state.catalog.alias, undefined);
  assert.ok(state.catalog.unrelated?.linux, "A reused tag must not remove a differently pinned catalog image.");
  assert.deepEqual(f.runtime.removedImages, [`linux:${imported.resolvedImage}`]);
  const windows = await f.request("/v1/images", "DELETE", { image: imported.resolvedImage, platform: "windows" });
  assert.equal(windows.status, 200);
  assert.equal((await f.store.read()).catalog.saved, undefined);
  const stale = await f.request("/v1/images", "DELETE", { image: `sha256:${"b".repeat(64)}`, platform: "linux" });
  assert.equal(stale.status, 200);
  assert.equal((await stale.json()).runtimeRemoved, false);
  assert.equal((await f.store.read()).catalog.unrelated, undefined);
  assert.equal(f.runtime.removedImages.length, 2);
});

test("combined image deletion protects deployments/configuration and validates explicit platform and identity", async (t) => {
  const f = await fixture(t);
  const remove = (image = "unused:local", platform = "linux") =>
    f.request("/v1/images", "DELETE", { image, platform });
  assert.equal((await f.request("/v1/images", "DELETE", { image: "unused:local" })).status, 400);
  assert.equal((await remove("unused:local", "both")).status, 400);
  assert.equal((await remove("abc123")).status, 400);
  assert.equal((await remove("missing:local")).status, 404);
  const unauthorized = await f.fetch(`${f.base}/v1/images`, {
    method: "DELETE", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image: "unused:local", platform: "linux" })
  });
  assert.equal(unauthorized.status, 401);
  f.runtime.imageReferences = ["docker.io/library/demo-linux:local", "unused:local"];
  assert.equal((await remove()).status, 409, "Configured aliases must be protected.");
  const implicit = await fixture(t, configuration.parse({ profiles: { implicit: { linux: { image: "app" } } } }));
  implicit.runtime.imageReferences = ["index.docker.io/library/app:latest"];
  assert.equal((await implicit.request("/v1/images", "DELETE", {
    image: `sha256:${"a".repeat(64)}`, platform: "linux"
  })).status, 409, "Implicit latest and Docker Hub aliases in existing configuration must be protected.");
  f.runtime.imageReferences = ["unused:local"];
  await f.store.change((state) => {
    state.catalog.saved = { description: "", linux: {
      image: "old-tag:local", resolvedImage: `sha256:${"a".repeat(64)}`, pull: false, environment: {}
    } };
  });
  await f.complete(await f.request("/v1/deployments", "POST", { id: "using", profile: "saved", target: "linux" }));
  assert.equal((await remove()).status, 409);
  assert.equal(f.runtime.removedImages.length, 0);
  assert.ok((await f.store.read()).catalog.saved);
  const external: ContainerView = {
    id: "c".repeat(64), name: "adopted-image-user", platform: "linux", image: "other-tag:local",
    managed: false, running: false, state: "exited", health: null
  };
  f.runtime.containers.set(external.name, external);
  await f.service.adopt({ id: "adopted-user", platform: "linux", containerId: external.id });
  assert.equal((await remove()).status, 409, "Stopped adopted deployments must protect their pinned images.");
  assert.equal(f.runtime.removedImages.length, 0);
});

test("image deletion refuses active builds/operations and leaves state intact on runtime failure", async (t) => {
  const f = await fixture(t);
  const image = { image: "unused:local", resolvedImage: `sha256:${"a".repeat(64)}`, pull: false, environment: {} };
  await f.store.change((state) => {
    state.catalog.pending = { description: "", linux: image };
    state.builds.push({
      id: "12345678-1234-4234-8234-123456789012", imageId: "pending", projectDirectory: "C:\\project",
      target: "linux", input: { id: "pending", projectDirectory: "C:\\project", target: "linux" },
      status: "queued", createdAt: new Date().toISOString(), results: [{ platform: "linux", status: "pending", stage: "queued" }]
    });
  });
  const busy = await f.request("/v1/images", "DELETE", { image: "unused:local", platform: "linux" });
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).code, "image_busy");
  await f.store.change((state) => {
    state.builds[0]!.status = "failed";
    state.operations.push({
      id: "12345678-1234-4234-8234-123456789013", deploymentId: "queued", target: "linux", action: "create",
      status: "queued", createdAt: new Date().toISOString(), results: [{ platform: "linux", status: "pending" }]
    });
  });
  const remove = () => f.request("/v1/images", "DELETE", { image: "unused:local", platform: "linux" });
  assert.equal((await remove()).status, 409);
  await f.store.change((state) => { state.operations[0]!.status = "failed"; });
  f.runtime.removeImage = async () => { throw new ManagementError(502, "runtime_command_failed", "Runtime refused deletion."); };
  const before = await f.store.read();
  const failure = await remove();
  assert.equal(failure.status, 502);
  assert.equal((await failure.json()).code, "runtime_command_failed");
  assert.deepEqual(await f.store.read(), before);
  assert.deepEqual(f.runtime.removedImages, []);
});

test("combined image deletion resolves registry digests and rejects ambiguous matches", async (t) => {
  const f = await fixture(t);
  const digest = `sha256:${"d".repeat(64)}`;
  f.runtime.imageReferences = ["unused:local", `unused@${digest}`];
  const result = await f.request("/v1/images", "DELETE", { image: digest, platform: "linux" });
  assert.equal(result.status, 200);
  assert.deepEqual(f.runtime.removedImages, [`linux:sha256:${"a".repeat(64)}`]);
  f.runtime.imageInventory = async () => ["a", "b"].map((char) => ({
    id: `sha256:${char.repeat(64)}`, references: [`unused@${digest}`], inUse: false
  }));
  const ambiguous = await f.request("/v1/images", "DELETE", { image: digest, platform: "windows" });
  assert.equal(ambiguous.status, 409);
  assert.equal((await ambiguous.json()).code, "image_ambiguous");
  assert.equal(f.runtime.removedImages.length, 1);
});

test("combined image deletion explicitly reports catalog persistence failure after native removal", async (t) => {
  const f = await fixture(t);
  await f.store.change((state) => {
    state.catalog.saved = { description: "", linux: {
      image: "unused:local", resolvedImage: `sha256:${"a".repeat(64)}`, pull: false, environment: {}
    } };
  });
  const change = f.store.change.bind(f.store);
  f.store.change = (update) => change(async (state) => {
    const result = await update(state);
    if (f.runtime.removedImages.length) throw new Error("Simulated persistence failure.");
    return result;
  });
  const response = await f.request("/v1/images", "DELETE", { image: "unused:local", platform: "linux" });
  assert.equal(response.status, 500);
  const error = await response.json();
  assert.equal(error.code, "image_catalog_update_failed");
  assert.match(error.title, /runtime image was deleted/);
  assert.ok((await f.store.read()).catalog.saved);
  assert.equal(f.runtime.removedImages.length, 1);
});

test("container CLI inspects, adopts and controls the selected existing identity through the shared API", async (t) => {
  const f = await fixture(t);
  const existing: ContainerView = {
    id: "c".repeat(64), name: "cli-external", platform: "linux", image: "app:local",
    managed: false, running: true, state: "running", health: null
  };
  f.runtime.containers.set(existing.name, existing);
  const run = (args: string[]) => executeCli(["container", ...args], new AbortController().signal, {
    load: async () => ({ config: readMcpSettings({
      Management__ApiKey: apiKey, LCM__Url: f.base, LCM__PollIntervalMs: "10"
    }) }),
    start: async () => {},
    fetcher: async (url, init) => f.fetch(String(url), init)
  });
  assert.equal((await run(["inspect", existing.name, "--platform", "linux"])).exitCode, 0);
  assert.equal((await run(["stop", existing.id, "--platform", "linux"])).result.error?.code, "container_not_managed");
  assert.equal(f.runtime.calls.length, 0);
  assert.equal((await run(["adopt", existing.name, "--platform", "linux", "--id", "cli-adopted"])).exitCode, 0);
  assert.equal((await f.store.read()).deployments[0]?.instances.linux?.adopted?.id, existing.id);
  assert.equal(f.runtime.calls.length, 0, "Adoption must not stop or recreate the selected container.");
  assert.equal((await run(["stop", existing.id, "--platform", "linux", "--dashboard", "never"])).exitCode, 0);
  assert.equal(existing.running, false);
  assert.equal((await run(["start", existing.name, "--platform", "linux", "--dashboard", "never"])).exitCode, 0);
  assert.equal(existing.running, true);
  assert.ok(f.runtime.calls.every((call) => !call.endsWith(":windows")));
  assert.equal(f.runtime.containers.get(existing.name)?.id, existing.id);
});

test("queued container identity guards persist and reject replacements before runtime mutations", async (t) => {
  const f = await fixture(t);
  await f.complete(await f.request("/v1/deployments", "POST", { id: "guarded", profile: "demo", target: "linux" }));
  const selected = [...f.runtime.containers.values()][0]!;
  selected.id = "a".repeat(64);
  const invalid = await f.request("/v1/deployments/guarded/stop", "POST", {
    target: "both", expectedContainerId: selected.id
  });
  assert.equal(invalid.status, 400);
  let release!: () => void;
  f.runtime.gate = new Promise<void>((resolve) => { release = resolve; });
  const blocking = await f.request("/v1/deployments", "POST", {
    id: "blocking", profile: "demo", target: "linux", linuxHostPort: 18081
  });
  let response: Response;
  try {
    response = await f.request("/v1/deployments/guarded/stop", "POST", {
      target: "linux", expectedContainerId: selected.id
    });
    const queued = await response.clone().json();
    assert.equal((await f.store.read()).operations.find((entry) => entry.id === queued.id)?.expectedContainerId, selected.id);
    selected.id = "b".repeat(64);
  } finally { release(); }
  await f.complete(blocking);
  const failed = await f.complete(response);
  assert.equal(failed.status, "failed");
  assert.equal(failed.results[0].error.code, "container_changed");
  assert.equal(selected.running, true);
  assert.ok(!f.runtime.calls.includes("stop:linux"));
});

test("legacy Windows deployments are preserved and blocked rather than treated as Docker containers", async (t) => {
  const { runtime, request, complete, store } = await fixture(t);
  await complete(await request("/v1/deployments", "POST", { id: "legacy", target: "both", profile: "demo" }));
  runtime.windowsDockerContext = "selected-windows";
  runtime.calls.length = 0;
  for (const action of ["start", "stop", "restart"]) {
    const response = await request(`/v1/deployments/legacy/${action}`, "POST", { target: "windows" });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "runtime_migration_required");
  }
  assert.equal((await request("/v1/deployments/legacy?target=windows", "DELETE")).status, 409);
  assert.equal((await request("/v1/deployments/legacy", "PATCH", { target: "windows", profile: "next" })).status, 409);
  const inventory = await (await request("/v1/deployments/legacy/containers?target=windows")).json();
  assert.equal(inventory.runtimes[0].error.code, "runtime_migration_required");
  assert.deepEqual(runtime.calls, []);
  assert.ok((await store.read()).deployments.find((entry) => entry.id === "legacy")?.instances.windows);
  assert.equal((await complete(await request("/v1/deployments/legacy/stop", "POST", { target: "linux" }))).status, "succeeded");
});

test("new Windows deployments persist their Docker context and reject later context switches", async (t) => {
  const { runtime, request, complete, store } = await fixture(t);
  runtime.windowsDockerContext = "selected-windows";
  await complete(await request("/v1/deployments", "POST", { id: "docker", target: "windows", profile: "demo" }));
  assert.equal((await store.read()).deployments[0]?.instances.windows?.windowsDockerContext, "selected-windows");
  assert.equal((await complete(await request("/v1/deployments/docker/stop", "POST", { target: "windows" }))).status, "succeeded");
  runtime.windowsDockerContext = "different-engine";
  runtime.calls.length = 0;
  assert.equal((await request("/v1/deployments/docker/restart", "POST", { target: "windows" })).status, 409);
  assert.deepEqual(runtime.calls, []);
});

test("existing custom deployments retain image configuration, pinned IDs, and lifecycle controls", async (t) => {
  const { request, complete, store } = await fixture(t);
  assert.deepEqual(await (await request("/v1/images?platform=linux")).json(), { images: ["demo-linux:local"] });
  assert.equal((await request("/v1/images?platform=other")).status, 400);
  await store.change((state) => {
    const now = new Date().toISOString();
    state.deployments.push({
      id: "custom-demo", createdAt: now, updatedAt: now,
      instances: {
        linux: { hostPort: 18100, custom: {
          image: "nginx:stable", pull: true, containerPort: 80, environment: { MODE: "demo" },
          resolvedImage: `sha256:${"a".repeat(64)}`
        } },
        windows: { custom: {
          image: "registry.example.com/app:windows", pull: false, environment: {},
          resolvedImage: `sha256:${"a".repeat(64)}`
        } }
      }
    });
  });
  const saved = (await store.read()).deployments.find((entry) => entry.id === "custom-demo")!;
  assert.equal(saved.instances.linux?.profile, undefined);
  assert.equal(saved.instances.linux?.custom?.image, "nginx:stable");
  assert.equal(saved.instances.windows?.custom?.resolvedImage, `sha256:${"a".repeat(64)}`);
  assert.equal((await complete(await request("/v1/deployments/custom-demo/restart", "POST", { target: "both" }))).status, "succeeded");
  assert.equal((await complete(await request("/v1/deployments/custom-demo/stop", "POST", { target: "both" }))).status, "succeeded");
  assert.equal((await complete(await request("/v1/deployments/custom-demo/start", "POST", { target: "both" }))).status, "succeeded");
  assert.equal((await request("/v1/deployments/custom-demo/logs?platform=linux")).status, 200);
  assert.equal((await complete(await request("/v1/deployments/custom-demo", "PATCH", { target: "linux", linuxHostPort: 18101 }))).status, "succeeded");
  assert.equal((await store.read()).deployments[0]?.instances.linux?.custom?.image, "nginx:stable");
  assert.equal((await complete(await request("/v1/deployments/custom-demo?target=both", "DELETE"))).status, "succeeded");
});

test("new deployments reject unlisted entries and custom-image payloads without changing state or runtimes", async (t) => {
  const { request, runtime, store } = await fixture(t);
  for (const input of [
    { profile: "not-listed" },
    { profile: "linux", target: "windows" },
    { custom: { linux: { image: "nginx:stable", pull: false, environment: {} } } },
    { custom: { linux: { image: "demo-linux:local" } } },
    { profile: "demo", custom: { linux: { image: "app:v1" } } },
    { custom: { windows: { image: "app:windows" } } },
    { custom: { linux: { image: "--privileged" } } },
    { custom: { linux: { image: "https://registry.example.com/app" } } },
    { custom: { linux: { image: "app:v1", containerPort: 80 } } },
    { custom: { linux: { image: "app:v1", privileged: true } } }
  ]) {
    assert.equal((await request("/v1/deployments", "POST", { id: "invalid", target: "linux", ...input })).status, 400);
  }
  assert.deepEqual(runtime.calls, []);
  assert.deepEqual((await store.read()).deployments, []);
  assert.deepEqual((await store.read()).operations, []);
});

test("inventory continues reporting unexpected address-discovery failures", async (t) => {
  const { request, complete, runtime } = await fixture(t);
  await complete(await request("/v1/deployments", "POST", { id: "failure", profile: "demo", target: "linux" }));
  runtime.addressFailure = () => {
    throw new ManagementError(502, "runtime_access_denied", "Access denied.");
  };
  const inventory = await (await request("/v1/containers?target=linux")).json();
  assert.equal(inventory.runtimes[0].available, false);
  assert.equal(inventory.runtimes[0].error.code, "runtime_access_denied");
});

test("dashboard assets are public, protected by CSP, and do not expose management data or source files", async (t) => {
  const { base, fetch } = await fixture(t);
  for (const [path, contentType, content] of [
    ["/", "text/html", "Local Container Management"],
    ["/dashboard.js", "text/javascript", "/v1/session"],
    ["/dashboard.css", "text/css", ".runtime-grid"]
  ] as const) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get("content-type")?.startsWith(contentType));
    const text = await response.text();
    assert.ok(text.includes(content));
    assert.ok(!text.includes(apiKey));
    assert.match(response.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const head = await fetch(`${base}${path}`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  }
  for (const path of ["/management.config.json", "/src/management/server.ts", "/public/management/index.html", "/v1/deployments"]) {
    assert.equal((await fetch(`${base}${path}`)).status, 401);
  }
  assert.equal((await fetch(`${base}/`, { headers: { Origin: "https://evil.example" } })).status, 403);
});

test("launch-token exchange signs in once, protects cookie mutations against CSRF, and revokes sessions on logout", async (t) => {
  const { base, fetch, sessions } = await fixture(t);
  const token = sessions.launchToken();
  const exchange = () => fetch(`${base}/v1/session`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ launchToken: token })
  });
  const response = await exchange();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { authenticated: true });
  const setCookie = response.headers.get("set-cookie");
  assert.ok(setCookie);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Path=\/v1/);
  const cookie = setCookie.split(";")[0]!;
  assert.equal((await exchange()).status, 401);
  assert.equal((await fetch(`${base}/v1/profiles`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await fetch(`${base}/v1/session`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await fetch(`${base}/v1/profiles`, { headers: { Cookie: `${cookie}; ${cookie}` } })).status, 401);
  assert.equal((await fetch(`${base}/v1/profiles`, { headers: { Cookie: cookie, "X-Api-Key": "wrong" } })).status, 401);
  const create = (origin?: string) => fetch(`${base}/v1/deployments`, {
    method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ id: "cookie-demo", profile: "demo", target: "linux" })
  });
  assert.equal((await create()).status, 403);
  assert.equal((await create("http://127.0.0.1:12345")).status, 403);
  assert.equal((await create(base)).status, 202);
  const logout = await fetch(`${base}/v1/session`, { method: "DELETE", headers: { Origin: base, Cookie: cookie } });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie") ?? "", /Max-Age=0/);
  assert.equal((await fetch(`${base}/v1/profiles`, { headers: { Cookie: cookie } })).status, 401);
});

test("expired and replaced launch links cannot sign in; sessions expire and do not survive a backend restart", async (t) => {
  const { base, fetch, sessions, advanceTime } = await fixture(t);
  const exchange = (token: string, origin?: string) => fetch(`${base}/v1/session`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ launchToken: token })
  });
  const replaced = sessions.launchToken();
  const active = sessions.launchToken();
  assert.equal((await exchange(replaced, base)).status, 401);
  assert.equal((await exchange(active)).status, 403);
  assert.equal((await exchange(active, "http://evil.example")).status, 403);
  advanceTime(120_000);
  assert.equal((await exchange(active, base)).status, 401);
  const signedIn = await exchange(sessions.launchToken(), base);
  const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
  assert.equal((await fetch(`${base}/v1/profiles`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal(new DashboardSessions("LocalContainerManagementTest").authenticated(cookie), false);
  advanceTime(8 * 60 * 60_000);
  assert.equal((await fetch(`${base}/v1/profiles`, { headers: { Cookie: cookie } })).status, 401);
  // API-key clients remain usable without browser cookies or an Origin header.
  assert.equal((await fetch(`${base}/v1/profiles`, { headers: { "X-Api-Key": apiKey } })).status, 200);
});

test("dashboard sessions bound active sessions without evicting valid cookies and reclaim expired capacity", () => {
  let now = 0;
  const sessions = new DashboardSessions("LocalContainerManagementTest", () => now);
  let cookie = "";
  for (let index = 0; index < 32; index++) cookie = sessions.exchange(sessions.launchToken());
  assert.throws(() => sessions.exchange(sessions.launchToken()), { code: "session_limit", status: 429 });
  assert.equal(sessions.authenticated(cookie.split(";")[0]), true);
  now = 8 * 60 * 60_000;
  assert.doesNotThrow(() => sessions.exchange(sessions.launchToken()));
  assert.equal(sessions.authenticated(cookie.split(";")[0]), false);
});

test("Linux-only CRUD and adding Windows preserve per-platform targeting and discoverable URLs", async (t) => {
  const { request, complete, runtime } = await fixture(t);
  const created = await complete(await request("/v1/deployments", "POST", { id: "demo", profile: "demo", target: "linux" }));
  assert.equal(created.status, "succeeded");
  assert.deepEqual(created.results, [{ platform: "linux", status: "succeeded", url: "http://127.0.0.1:18080" }]);
  assert.ok(!runtime.calls.includes("create:windows"));
  const added = await complete(await request("/v1/deployments/demo", "PATCH", { profile: "demo", target: "windows" }));
  assert.equal(added.status, "succeeded");
  const inventory = await (await request("/v1/deployments/demo/containers")).json();
  assert.equal(inventory.runtimes.length, 2);
  assert.equal(inventory.runtimes[1].containers[0].url, "http://172.20.1.2:8080");
  const before = runtime.calls.length;
  const updated = await complete(await request("/v1/deployments/demo", "PATCH", { target: "linux", linuxHostPort: 18082 }));
  assert.equal(updated.status, "succeeded");
  assert.deepEqual(runtime.calls.slice(before), ["validate:linux", "remove:linux", "create:linux"]);
  const deployment = await (await request("/v1/deployments/demo")).json();
  assert.equal(deployment.instances.linux.hostPort, 18082);
  assert.equal(deployment.instances.windows.profile, "demo");
  assert.equal((await request("/v1/deployments/demo/logs?platform=windows&tail=10")).status, 200);
  const deletedLinux = await complete(await request("/v1/deployments/demo?target=linux", "DELETE"));
  assert.equal(deletedLinux.status, "succeeded");
  assert.deepEqual(Object.keys((await (await request("/v1/deployments/demo")).json()).instances), ["windows"]);
  await complete(await request("/v1/deployments/demo?target=windows", "DELETE"));
  assert.equal((await request("/v1/deployments/demo")).status, 404);
  assert.equal(runtime.containers.size, 0);
});

test("both-target failures report partial success; retry recreates only the selected platform", async (t) => {
  const { runtime, request, complete, directory } = await fixture(t);
  runtime.failWindows = true;
  const operation = await complete(await request("/v1/deployments", "POST", { id: "partial", profile: "demo", target: "both" }));
  assert.equal(operation.status, "partial");
  assert.equal(operation.results[0].status, "succeeded");
  assert.equal(operation.results[1].error.code, "access_denied");
  const inventory = await (await request("/v1/containers?target=both")).json();
  assert.equal(inventory.runtimes[0].available, true);
  assert.equal(inventory.runtimes[1].available, false);
  runtime.failWindows = false;
  const before = runtime.calls.length;
  const retry = await complete(await request("/v1/deployments/partial/restart", "POST", { target: "windows" }));
  assert.equal(retry.status, "succeeded");
  assert.deepEqual(runtime.calls.slice(before), ["validate:windows", "remove:windows", "create:windows"]);
  const saved = JSON.parse(await readFile(join(directory, "management.json"), "utf8"));
  assert.equal(saved.operations[0].status, "partial");
  assert.equal(saved.operations[1].status, "succeeded");
  assert.ok(!JSON.stringify(saved).includes(apiKey));
});

test("Windows-only lifecycle and both-target stop/start/delete operate on exactly the requested containers", async (t) => {
  const { request, complete, runtime } = await fixture(t);
  await complete(await request("/v1/deployments", "POST", { id: "win", profile: "demo", target: "windows" }));
  assert.deepEqual(runtime.calls, ["validate:windows", "create:windows"]);
  await complete(await request("/v1/deployments/win/stop", "POST", { target: "windows" }));
  assert.equal([...runtime.containers.values()][0]?.running, false);
  await complete(await request("/v1/deployments/win/start", "POST", { target: "windows" }));
  assert.equal([...runtime.containers.values()][0]?.running, true);
  await complete(await request("/v1/deployments/win", "PATCH", { profile: "demo", target: "linux" }));
  await complete(await request("/v1/deployments/win/stop", "POST", { target: "both" }));
  assert.ok([...runtime.containers.values()].every((entry) => !entry.running));
  await complete(await request("/v1/deployments/win/start", "POST", { target: "both" }));
  assert.ok([...runtime.containers.values()].every((entry) => entry.running));
  await complete(await request("/v1/deployments/win?target=both", "DELETE"));
  assert.equal(runtime.containers.size, 0);
});

test("invalid profiles, ports, arbitrary runtime settings and busy deployments are rejected without runtime changes", async (t) => {
  const { request, complete, runtime } = await fixture(t);
  for (const body of [
    { id: "bad", profile: "missing", target: "both" },
    { id: "bad", profile: "linux", target: "both" },
    { id: "bad", profile: "demo", target: "windows", linuxHostPort: 18080 },
    { id: "../escape", profile: "demo", target: "linux" },
    { id: "bad", profile: "demo", target: "linux", image: "arbitrary" },
    { id: "bad", profile: "demo", target: "linux", privileged: true },
    { id: "bad", profile: "demo", target: "linux", linuxHostPort: 80 }
  ]) {
    assert.equal((await request("/v1/deployments", "POST", body)).status, 400);
  }
  assert.deepEqual(runtime.calls, []);
  await complete(await request("/v1/deployments", "POST", { id: "first", profile: "demo", target: "linux" }));
  assert.equal((await request("/v1/deployments", "POST", { id: "second", profile: "demo", target: "linux" })).status, 409);
  assert.equal((await request("/v1/deployments/first", "DELETE")).status, 400);
  assert.equal((await request("/v1/containers?target=linux&target=windows")).status, 400);
  assert.equal((await request("/v1/deployments/first/logs?platform=linux&tail=1001")).status, 400);
  let release!: () => void;
  runtime.gate = new Promise((resolve) => { release = resolve; });
  let response: Response;
  try {
    response = await request("/v1/deployments/first/restart", "POST", { target: "linux" });
    assert.equal(response.status, 202);
    assert.equal((await request("/v1/deployments/first/stop", "POST", { target: "linux" })).status, 409);
  } finally {
    release();
  }
  await complete(response);
});

test("replacement preflight failure leaves the existing container untouched and reports failure", async (t) => {
  const { request, complete, runtime } = await fixture(t);
  await complete(await request("/v1/deployments", "POST", { id: "safe", profile: "demo", target: "both" }));
  const before = runtime.calls.length;
  runtime.failValidation = true;
  const operation = await complete(await request("/v1/deployments/safe", "PATCH", { target: "both", profile: "next" }));
  assert.equal(operation.status, "failed");
  assert.deepEqual(runtime.calls.slice(before), ["validate:linux", "validate:windows"]);
  assert.equal(runtime.containers.size, 2);
  assert.ok([...runtime.containers.values()].every((entry) => entry.image === "demo"));
});

test("request bodies are bounded and malformed JSON has an explicit problem response", async (t) => {
  const { base, fetch } = await fixture(t);
  for (const [body, type, status] of [
    ["{", "application/json", 400],
    ["{}", "text/plain", 415],
    [JSON.stringify({ padding: "x".repeat(17_000) }), "application/json", 413]
  ] as const) {
    const response = await fetch(`${base}/v1/deployments`, {
      method: "POST", headers: { "X-Api-Key": apiKey, "Content-Type": type }, body
    });
    assert.equal(response.status, status);
    assert.match(response.headers.get("content-type") ?? "", /problem\+json/);
  }
});

test("durable store excludes concurrent managers and marks unfinished work interrupted on recovery", async () => {
  const directory = await mkdtemp(join(tmpdir(), "management-recovery-"));
  const first = new ManagementStore(directory);
  const second = new ManagementStore(directory);
  try {
    await first.initialize();
    await assert.rejects(second.initialize(), /already being held/);
    const managerId = (await first.read()).managerId;
    await first.change((state) => {
      state.deployments.push({
        id: "interrupted", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        instances: { linux: { profile: "demo", hostPort: 18080 } }
      });
      state.operations.push({
        id: "12345678-1234-4234-8234-123456789012", deploymentId: "interrupted", action: "create", target: "linux",
        status: "running", createdAt: new Date().toISOString(), results: [{ platform: "linux", status: "pending" }]
      });
      state.catalog.partial = { description: "Partial import", linux: {
        image: "partial:linux", pull: false, environment: {}, resolvedImage: `sha256:${"a".repeat(64)}`
      } };
      state.builds.push({
        id: "12345678-1234-4234-8234-123456789013", imageId: "partial", projectDirectory: directory,
        target: "both", status: "running", createdAt: new Date().toISOString(),
        input: { id: "partial", projectDirectory: directory, target: "both",
          linux: { builder: "linux", dockerfile: "Dockerfile" }, windows: { builder: "windows", dockerfile: "Dockerfile" } },
        results: [{ platform: "linux", status: "succeeded", stage: "ready" }, { platform: "windows", status: "pending", stage: "building" }]
      });
    });
    await first.close();
    await second.initialize();
    const restored = await second.read();
    assert.equal(restored.managerId, managerId);
    assert.equal(restored.deployments[0]?.id, "interrupted");
    assert.equal(restored.operations[0]?.status, "interrupted");
    assert.equal(restored.operations[0]?.results[0]?.error?.code, "service_restarted");
    assert.equal(restored.builds[0]?.status, "interrupted");
    assert.equal(restored.builds[0]?.results[0]?.status, "succeeded");
    assert.equal(restored.builds[0]?.results[1]?.error?.code, "service_restarted");
    assert.equal(restored.catalog.partial?.linux?.image, "partial:linux");
  } finally {
    await first.close();
    await second.close();
    await rm(directory, { recursive: true, force: true });
  }
});
