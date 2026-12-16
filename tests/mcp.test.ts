import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LcmClient, LcmClientError, readMcpSettings } from "../src/mcp/client.ts";
import { createLcmMcpServer } from "../src/mcp/server.ts";
import { createAutoStartHandler, launchExecutable, loadMcpSettings } from "../src/mcp/settings.ts";
import { credentials } from "../src/management/executable-settings.ts";

const apiKey = "mcp-test-key-with-at-least-32-characters";
const jobId = "12345678-1234-4234-8234-123456789012";
const createdAt = "2026-12-10T00:00:00.000Z";
const job = {
  id: jobId, deploymentId: "demo", action: "create", target: "linux", status: "queued",
  createdAt, results: [{ platform: "linux", status: "pending" }]
};
const terminal = {
  ...job, status: "succeeded", results: [{ platform: "linux", status: "succeeded", url: "http://127.0.0.1:18080" }]
};
const terminalWithUi = {
  ...job, status: "succeeded",
  results: [{ platform: "linux", status: "succeeded", url: "http://127.0.0.1:18080", uiUrl: "http://127.0.0.1:18080/" }]
};
const buildInput = {
  id: "demo", projectDirectory: "C:\\projects\\demo", target: "linux",
  linux: { builder: "linux-builder", dockerfile: "Dockerfile.linux" }
};
const build = {
  id: jobId, imageId: "demo", projectDirectory: buildInput.projectDirectory, target: "linux",
  status: "queued", createdAt, input: buildInput,
  results: [{ platform: "linux", status: "pending", stage: "queued" }]
};

function reply(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

async function fixture(t: TestContext, handler: (request: IncomingMessage, response: ServerResponse) => void,
  backend: unknown = { version: "1.1.0", buildApiVersion: 1 }) {
  const http = createServer((request, response) => {
    assert.equal(request.headers["x-api-key"], apiKey);
    if (request.url === "/v1/backend") { reply(response, backend); return; }
    handler(request, response);
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  assert.ok(address && typeof address !== "string");
  const { config } = await loadMcpSettings({
    Management__ApiKey: apiKey, LCM__Url: `http://127.0.0.1:${address.port}`,
    LCM__PollIntervalMs: "10", LCM__WaitTimeoutMs: "1000"
  });
  const server = createLcmMcpServer(new LcmClient(config));
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    http.closeAllConnections();
    await new Promise<void>((resolve, reject) => http.close((error) => error ? reject(error) : resolve()));
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, config };
}

test("MCP discovery allows cold WSL startup without extending ordinary request deadlines", async (t) => {
  const deadlines: number[] = [];
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    deadlines.push(milliseconds);
    return new AbortController().signal;
  });
  const client = new LcmClient(readMcpSettings({ Management__ApiKey: apiKey }), async () =>
    new Response("{}", { headers: { "Content-Type": "application/json" } }));
  const signal = new AbortController().signal;
  await client.request("/v1/build-environment?target=linux", signal);
  await client.request("/v1/projects/inspect", signal, "POST", { projectDirectory: "C:\\project" });
  await client.request("/v1/deployments", signal);
  assert.deepEqual(deadlines, [150_000, 150_000, 15_000]);
});

test("MCP settings require a secret and restrict requests to loopback origins", () => {
  for (const url of [
    "https://127.0.0.1:9090", "http://example.com", "http://127.0.0.1:9090/v1",
    "http://user:password@localhost", "http://localhost/?key=secret", "http://localhost/#fragment", "not a url"
  ]) {
    assert.throws(() => readMcpSettings({ Management__ApiKey: apiKey, LCM__Url: url }), /Invalid MCP configuration/);
  }
  assert.throws(() => readMcpSettings({}), /apiKey/);
  assert.throws(() => readMcpSettings({ Management__ApiKey: " ", LCM__WaitTimeoutMs: "NaN" }), /Invalid MCP configuration/);
  assert.equal(readMcpSettings({ Management__ApiKey: apiKey }).baseUrl, "http://127.0.0.1:9090");
});

test("MCP loads the backend port and saved credential automatically without key input", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mcp-settings-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "LocalContainerManagement.settings.json");
  await writeFile(path, JSON.stringify({
    port: 9091, configFile: "profiles.json", dataDirectory: "state", credentialsFile: "credentials.clixml"
  }));
  let loads = 0;
  const loadCredentials = async (credentialPath: string) => {
    loads++;
    assert.equal(credentialPath, join(directory, "credentials.clixml"));
    return credentials.parse([
      { name: "Management__ApiKey", value: apiKey }, { name: "ExampleApp__Key", value: "example-application-key" }
    ]);
  };
  const settings = await loadMcpSettings({ LCM__Settings: path }, loadCredentials);
  assert.equal(settings.config.baseUrl, "http://127.0.0.1:9091");
  assert.equal(settings.config.apiKey, apiKey);
  assert.equal(settings.settingsPath, path);
  assert.equal(loads, 1);
  const overridden = await loadMcpSettings({
    LCM__Settings: path, LCM__Url: "http://localhost:9092"
  }, loadCredentials);
  assert.equal(overridden.config.baseUrl, "http://localhost:9092");
});

test("MCP discovers per-user settings independently of the workspace and preserves explicit settings overrides", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mcp-user-install-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { mkdir } = await import("node:fs/promises");
  const installed = join(directory, "LocalContainerManagement");
  await mkdir(installed);
  const path = join(installed, "LocalContainerManagement.settings.json");
  const settings = { port: 9092, configFile: "profiles.json", dataDirectory: "state", credentialsFile: "credentials.clixml" };
  await writeFile(path, JSON.stringify(settings));
  const loader = async () => [{ name: "Management__ApiKey", value: apiKey }];
  const loaded = await loadMcpSettings({ LOCALAPPDATA: directory }, loader);
  assert.equal(loaded.settingsPath, path);
  assert.equal(loaded.config.baseUrl, "http://127.0.0.1:9092");
  const explicit = join(directory, "explicit.json");
  await writeFile(explicit, JSON.stringify({ ...settings, port: 9093 }));
  const overridden = await loadMcpSettings({ LOCALAPPDATA: directory, LCM__Settings: explicit }, loader);
  assert.equal(overridden.config.baseUrl, "http://127.0.0.1:9093");
});

test("MCP preserves explicit environment credentials without silently falling back", async (t) => {
  const neverLoad = async () => assert.fail("Environment credentials must not read saved secrets.");
  assert.equal((await loadMcpSettings({ Management__ApiKey: apiKey }, neverLoad)).config.apiKey, apiKey);
  await assert.rejects(loadMcpSettings({ Management__ApiKey: "" }, neverLoad), /Invalid MCP configuration/);
  const directory = await mkdtemp(join(tmpdir(), "mcp-environment-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "settings.json");
  await writeFile(path, JSON.stringify({
    port: 9091, configFile: "profiles.json", dataDirectory: "state", credentialsFile: "unused.clixml"
  }));
  const settings = await loadMcpSettings({ Management__ApiKey: apiKey, LCM__Settings: path }, neverLoad);
  assert.equal(settings.config.apiKey, apiKey);
  assert.equal(settings.config.baseUrl, "http://127.0.0.1:9091");
});

test("MCP fails explicitly on missing settings and unavailable saved credentials", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mcp-setup-errors-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "settings.json");
  const unavailable = async () => { throw new Error("Cannot load saved credentials."); };
  await assert.rejects(loadMcpSettings({ LCM__Settings: path }, unavailable), /Set LCM__Settings/);
  await writeFile(path, JSON.stringify({
    port: 9091, configFile: "profiles.json", dataDirectory: "state", credentialsFile: "credentials.clixml"
  }));
  await assert.rejects(loadMcpSettings({ LCM__Settings: path }, unavailable), /Cannot load saved credentials/);
});

test("MCP auto-start launches the executable, then waits for health", async () => {
  const loaded = { config: readMcpSettings({ Management__ApiKey: apiKey }), settingsPath: "C:\\LCM\\LocalContainerManagement.settings.json" };
  const checks: boolean[] = [false, false, true];
  const launches: { executablePath: string; settingsPath: string }[] = [];
  const start = createAutoStartHandler(loaded, {
    LCM__StartupTimeoutMs: "4000", LCM__StartupPollIntervalMs: "10"
  }, {
    platform: "win32",
    checkHealth: async () => checks.shift() ?? true,
    startExecutable: async (executablePath, settingsPath) => { launches.push({ executablePath, settingsPath }); }
  });
  await Promise.all([start(), start()]);
  assert.deepEqual(launches, [{
    executablePath: "C:\\LCM\\LocalContainerManagement.exe", settingsPath: "C:\\LCM\\LocalContainerManagement.settings.json"
  }]);
});

test("MCP auto-start directly spawns a headless backend without a shell or PowerShell", async (t) => {
  const executablePath = "C:\\Program Files\\LCM\\LocalContainerManagement.exe";
  const settingsPath = "C:\\LCM Data\\settings $(calc).json";
  const child = new ChildProcess();
  const unref = t.mock.method(child, "unref", () => undefined);
  let launches = 0;
  await launchExecutable(executablePath, settingsPath, (file, args, options) => {
    launches++;
    assert.equal(file, executablePath);
    assert.deepEqual(args, ["--headless", "--settings", settingsPath]);
    assert.deepEqual(options, { detached: true, stdio: "ignore", windowsHide: true });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  assert.equal(launches, 1);
  assert.equal(unref.mock.callCount(), 1);
});

test("MCP auto-start respects CLI cancellation while awaiting backend readiness", async () => {
  const controller = new AbortController();
  let launches = 0;
  const loaded = {
    config: readMcpSettings({ Management__ApiKey: apiKey }), settingsPath: "C:\\LCM\\LocalContainerManagement.settings.json"
  };
  const start = createAutoStartHandler(loaded, { LCM__StartupPollIntervalMs: "10" }, {
    platform: "win32", checkHealth: async () => false,
    startExecutable: async () => { launches++; controller.abort(); }
  }, controller.signal);
  await assert.rejects(start(), { name: "AbortError" });
  assert.equal(launches, 1);
});

test("MCP auto-start reports current-account launch failures without leaking process output", async () => {
  await assert.rejects(launchExecutable("C:\\LCM\\LocalContainerManagement.exe", "C:\\LCM\\settings.json", () => {
    throw new Error("The operation was canceled by the user.");
  }), (error: unknown) => error instanceof Error && /current Windows account/.test(error.message) &&
    !error.message.includes("canceled"));
});

test("MCP auto-start fails explicitly when disabled, unsupported, or missing settings", async () => {
  const loaded = { config: readMcpSettings({ Management__ApiKey: apiKey }) };
  const offline = { platform: "win32", checkHealth: async () => false, startExecutable: async () => assert.fail("disabled") };
  await assert.rejects(createAutoStartHandler(loaded, { LCM__AutoStart: "false" }, offline), /unavailable/);
  await assert.rejects(createAutoStartHandler({ ...loaded, settingsPath: "C:\\x\\settings.json" }, {}, {
    ...offline, platform: "linux", startExecutable: async () => assert.fail("platform")
  })(), /requires Windows/);
  assert.throws(() => createAutoStartHandler({ ...loaded, settingsPath: "C:\\x\\settings.json" }, {
    LCM__AutoStart: "maybe"
  }, offline), /LCM__AutoStart/);
});

test("MCP lists constrained tools and rejects invalid mutations before HTTP", async (t) => {
  const { client } = await fixture(t, () => assert.fail("Invalid tool inputs must not reach HTTP."));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 11);
  assert.equal(tools.find((tool) => tool.name === "get_logs")?.annotations?.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "manage_deployment")?.annotations?.destructiveHint, true);
  for (const [name, args] of [
    ["create_deployment", { id: "demo", target: "linux", custom: { image: "unapproved" } }],
    ["create_deployment", { id: "../escape", profile: "demo", target: "linux" }],
    ["build_project", { ...buildInput, target: "windows" }],
    ["update_deployment", { id: "demo", target: "linux" }],
    ["get_logs", { id: "demo", platform: "linux", tail: 1001 }],
    ["get_operation", { kind: "build", wait: true }],
    ["manage_deployment", { id: "demo", action: "exec", target: "linux" }]
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
  }
});

test("MCP maps read tools and approved images to the REST contract", async (t) => {
  const calls: string[] = [];
  const { client } = await fixture(t, (request, response) => {
    calls.push(`${request.method} ${request.url}`);
    reply(response, request.url === "/v1/profiles" ? [{ id: "approved" }] : { source: request.url });
  });
  for (const [name, args] of [
    ["inspect_project", { projectDirectory: buildInput.projectDirectory }],
    ["get_build_environment", { target: "windows" }],
    ["list_images", { platform: "windows" }],
    ["list_deployments", {}],
    ["list_containers", {}],
    ["list_containers", { id: "demo", target: "windows" }],
    ["get_logs", { id: "demo", platform: "linux" }],
    ["get_operation", { kind: "build" }],
    ["get_operation", { kind: "deployment" }]
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, false, name);
  }
  assert.deepEqual(calls, [
    "POST /v1/projects/inspect", "GET /v1/build-environment?target=windows", "GET /v1/profiles", "GET /v1/images?platform=windows",
    "GET /v1/deployments", "GET /v1/containers?target=both",
    "GET /v1/deployments/demo/containers?target=windows",
    "GET /v1/deployments/demo/logs?platform=linux&tail=100", "GET /v1/builds", "GET /v1/operations"
  ]);
});

test("MCP mutations submit once and poll through running to terminal platform results", async (t) => {
  let submissions = 0;
  let polls = 0;
  const bodies: unknown[] = [];
  const mutations: string[] = [];
  const { client } = await fixture(t, (request, response) => {
    if (request.method === "GET") {
      polls++;
      assert.equal(request.url, `/v1/operations/${jobId}`);
      reply(response, polls % 2 ? { ...job, status: "running" } : terminal);
    } else {
      submissions++;
      mutations.push(`${request.method} ${request.url}`);
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        bodies.push(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null);
        reply(response, job, 202);
      });
    }
  });
  for (const [name, args] of [
    ["create_deployment", { id: "demo", profile: "approved", target: "linux" }],
    ["update_deployment", { id: "demo", target: "linux", linuxHostPort: 18081 }],
    ...(["start", "stop", "restart", "delete"] as const).map((action) =>
      ["manage_deployment", { id: "demo", action, target: "linux" }] as const)
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, false);
    assert.deepEqual(result.structuredContent, { data: terminalWithUi });
  }
  assert.equal(submissions, 6);
  assert.equal(polls, 12);
  assert.deepEqual(mutations, [
    "POST /v1/deployments", "PATCH /v1/deployments/demo", "POST /v1/deployments/demo/start",
    "POST /v1/deployments/demo/stop", "POST /v1/deployments/demo/restart", "DELETE /v1/deployments/demo?target=linux"
  ]);
  assert.deepEqual(bodies, [
    { id: "demo", profile: "approved", target: "linux" },
    { target: "linux", linuxHostPort: 18081 }, { target: "linux" }, { target: "linux" }, { target: "linux" }, null
  ]);
});

test("MCP builds poll build history, not deployment operations, and return partial failures as errors", async (t) => {
  const input = {
    ...buildInput, target: "both",
    windows: { builder: "windows-builder", dockerfile: "Dockerfile.windows" }
  };
  const queued = {
    ...build, target: "both", input,
    results: [
      ...build.results, { platform: "windows", status: "pending", stage: "queued" }
    ]
  };
  const partial = {
    ...queued, status: "partial",
    results: [
      { platform: "linux", status: "succeeded", stage: "ready" },
      { platform: "windows", status: "failed", stage: "failed",
        failureStage: "building",
        diagnostics: [{ phase: "build-export", command: "docker buildx build", timestamp: new Date().toISOString(),
          durationMs: 20, outcome: "failed", exitCode: 1, output: "error CS0246: Type missing", truncated: false }],
        error: { code: "builder_unavailable", message: "Windows builder is unavailable." } }
    ]
  };
  const { client } = await fixture(t, (request, response) => {
    assert.equal(request.url, "/v1/builds");
    reply(response, request.method === "POST" ? queued : [partial], request.method === "POST" ? 202 : 200);
  });
  const result = await client.callTool({ name: "build_project", arguments: input });
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, { data: partial });
});

test("MCP builds accept both platforms without Dockerfiles or builder names", async (t) => {
  const input = { id: "demo", projectDirectory: buildInput.projectDirectory, target: "both" };
  const completed = {
    ...build, input, target: "both", status: "succeeded",
    results: ["linux", "windows"].map((platform) => ({ platform, status: "succeeded", stage: "ready" }))
  };
  let submitted: unknown;
  const { client } = await fixture(t, (request, response) => {
    assert.equal(request.url, "/v1/builds");
    if (request.method === "POST") {
      let body = "";
      request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      request.on("end", () => { submitted = JSON.parse(body); reply(response, completed, 202); });
    } else reply(response, [completed]);
  });
  const result = await client.callTool({ name: "build_project", arguments: input });
  assert.equal(result.isError, false);
  assert.deepEqual(submitted, input);
  assert.deepEqual(result.structuredContent, { data: completed });
});

test("MCP wait timeout retains the job and permits resuming without duplicate submission", async (t) => {
  let complete = false;
  let submissions = 0;
  const { client } = await fixture(t, (request, response) => {
    if (request.method === "POST") submissions++;
    reply(response, complete ? terminal : job, request.method === "POST" ? 202 : 200);
  });
  const timedOut = await client.callTool({
    name: "create_deployment", arguments: { id: "demo", profile: "approved", target: "linux" }
  });
  assert.equal(timedOut.isError, true);
  assert.match(JSON.stringify(timedOut.structuredContent), /wait_timeout/);
  assert.match(JSON.stringify(timedOut.structuredContent), new RegExp(jobId));
  complete = true;
  const resumed = await client.callTool({
    name: "get_operation", arguments: { kind: "deployment", id: jobId, wait: true }
  });
  assert.equal(resumed.isError, false);
  assert.deepEqual(resumed.structuredContent, { data: terminalWithUi });
  assert.equal(submissions, 1);
});

test("new build tools identify stale backends before asking for builders or submitting work", async (t) => {
  const { client } = await fixture(t, () => assert.fail("A stale backend must not receive a build or inspection."), { instanceId: jobId });
  for (const [name, args] of [
    ["get_build_environment", {}],
    ["inspect_project", { projectDirectory: buildInput.projectDirectory }],
    ["build_project", buildInput]
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true);
    const data = result.structuredContent;
    assert.ok(data && typeof data === "object" && "data" in data);
    const problem = data.data;
    assert.ok(problem && typeof problem === "object" && "code" in problem);
    assert.equal(problem.code, "backend_upgrade_required");
  }
});

test("MCP preserves inspection modes and actionable blocked readiness instead of claiming success", async (t) => {
  const input = { projectDirectory: buildInput.projectDirectory, target: "windows", windows: { dockerfileMode: "generated" } };
  const blocked = { ready: false, plans: [{ platform: "windows", build: { name: "windows-team", available: true }, import: { available: false } }] };
  let submitted: unknown;
  const { client } = await fixture(t, (request, response) => {
    assert.equal(request.url, "/v1/projects/inspect");
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    request.on("end", () => { submitted = JSON.parse(body); reply(response, blocked); });
  });
  const result = await client.callTool({ name: "inspect_project", arguments: input });
  assert.equal(result.isError, true);
  assert.deepEqual(submitted, input);
  assert.deepEqual(result.structuredContent, { data: blocked });
});

test("successful launches expose UI URLs in text and structured results, but not failed platforms", async (t) => {
  const mixed = {
    ...job, status: "partial",
    results: [
      { platform: "linux", status: "succeeded", url: "http://127.0.0.1:18080" },
      { platform: "windows", status: "failed", error: { code: "access_denied", message: "Denied." } }
    ]
  };
  const windowsRunning = {
    runtimes: [{ platform: "windows", available: true, containers: [
      { platform: "windows", running: true, url: "http://172.20.1.2:8080" },
      { platform: "windows", running: false, url: "http://172.20.1.3:8080" }
    ] }]
  };
  const { client } = await fixture(t, (request, response) => {
    reply(response, request.url?.startsWith("/v1/containers") ? windowsRunning : mixed);
  });
  const operation = await client.callTool({ name: "get_operation", arguments: { kind: "deployment", id: jobId } });
  assert.equal(operation.isError, true);
  const operationText = (operation.content as { text: string }[])[0]!.text;
  assert.equal(operationText, "Application UI:\n- linux: http://127.0.0.1:18080/");
  assert.deepEqual((operation.structuredContent as { data: { results: unknown[] } }).data.results, [
    { platform: "linux", status: "succeeded", url: "http://127.0.0.1:18080", uiUrl: "http://127.0.0.1:18080/" },
    { platform: "windows", status: "failed", error: { code: "access_denied", message: "Denied." } }
  ]);
  const containers = await client.callTool({ name: "list_containers", arguments: { target: "windows" } });
  const containerText = (containers.content as { text: string }[])[0]!.text;
  assert.match(containerText, /- windows: http:\/\/172\.20\.1\.2:8080\/ \(Windows private NAT address/);
  assert.equal(containerText.includes("172.20.1.3"), false);
});

test("MCP surfaces API, runtime, log and terminal operation failures", async (t) => {
  const { client } = await fixture(t, (request, response) => {
    if (request.url === "/v1/deployments") reply(response, { code: "unauthorized", title: "Invalid API key." }, 401);
    else if (request.url?.includes("/containers")) reply(response, { runtimes: [{ platform: "windows", available: false }] });
    else if (request.url?.includes("/logs")) reply(response, { text: "", containerError: { code: "missing" } });
    else reply(response, { ...terminal, status: "interrupted" });
  });
  for (const [name, args] of [
    ["list_deployments", {}], ["list_containers", {}], ["get_logs", { id: "demo", platform: "linux" }],
    ["get_operation", { kind: "deployment", id: jobId }]
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
  }
});

test("MCP rejects redirects instead of forwarding management credentials", async (t) => {
  let calls = 0;
  const { client } = await fixture(t, (_request, response) => {
    calls++;
    response.writeHead(302, { Location: "http://127.0.0.1:1/leak" });
    response.end();
  });
  const result = await client.callTool({ name: "list_deployments", arguments: {} });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /request_failed/);
  assert.equal(JSON.stringify(result).includes(apiKey), false);
  assert.equal(calls, 1);
});

test("MCP cancellation stops polling without issuing backend cancellation", async () => {
  const controller = new AbortController();
  const client = new LcmClient(readMcpSettings({ Management__ApiKey: apiKey }), async () => {
    assert.fail("Cancelled polling must not issue an HTTP request.");
  });

  test("MCP request retries once after auto-start when initial connection fails", async () => {
    let attempts = 0;
    let starts = 0;
    const client = new LcmClient(readMcpSettings({ Management__ApiKey: apiKey }),
      async () => {
        attempts++;
        if (attempts === 1) throw new TypeError("fetch failed");
        return new Response(JSON.stringify({ value: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }, async () => { starts++; });
    assert.deepEqual(await client.request("/v1/deployments", AbortSignal.timeout(1000)), { value: 1 });
    assert.equal(starts, 1);
    assert.equal(attempts, 2);
  });

  test("MCP request surfaces auto-start failures as explicit service errors", async () => {
    const client = new LcmClient(readMcpSettings({ Management__ApiKey: apiKey }),
      async () => { throw new TypeError("fetch failed"); },
      async () => { throw new Error("Cannot auto-start backend."); });
    await assert.rejects(client.request("/v1/deployments", AbortSignal.timeout(1000)), (error: unknown) =>
      error instanceof LcmClientError && error.code === "service_unavailable" && /auto-start/.test(error.message));
  });
  controller.abort();
  await assert.rejects(client.wait("deployment", {
    ...job, action: "create", target: "linux", status: "queued", results: []
  }, controller.signal), (error: unknown) =>
    error instanceof LcmClientError && error.code === "cancelled" && error.job?.id === jobId);
});

test("stdio entry point supports MCP initialization and tool discovery with clean stdout", async (t) => {
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["src/mcp/main.ts"],
    env: { ...process.env, Management__ApiKey: apiKey }, stderr: "pipe"
  });
  const client = new Client({ name: "stdio-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === "build_project"));
});
