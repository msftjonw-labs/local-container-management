import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ManagementStore } from "../src/management/store.ts";

async function readEvents(reader: ReadableStreamDefaultReader<Uint8Array>, ready = false): Promise<string> {
  let text = "";
  const decoder = new TextDecoder();
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) return text;
    text += decoder.decode(chunk.value, { stream: true });
    if (ready && text.includes("\n\n")) return text;
  }
}

test("restarting the backend preserves a dashboard session and stopping it releases the state lock", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "management-lifecycle-"));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  const base = `http://127.0.0.1:${port}`;
  const moduleUrl = new URL("../src/management/app.ts", import.meta.url).href;
  const script = `import { startManagement } from ${JSON.stringify(moduleUrl)};
await startManagement(process.env, async url => console.log("LAUNCH " + new URL(url).hash.slice(8)));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: {
      ...process.env, Management__ApiKey: randomBytes(32).toString("hex"),
      Management__Port: String(port), Management__Directory: directory,
      Management__Config: join(process.cwd(), "management.config.json")
    },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const token = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error("Backend did not start.")), 15_000);
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const match = /LAUNCH ([a-f0-9]{64})/.exec(output);
      if (match?.[1]) { clearTimeout(timeout); resolve(match[1]); }
    });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`Backend exited before startup (${code}).`)));
  });
  const signIn = await fetch(`${base}/v1/session`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ launchToken: token })
  });
  assert.equal(signIn.status, 200);
  const cookie = signIn.headers.get("set-cookie")!.split(";")[0]!;
  const headers = { Cookie: cookie, Origin: base };
  const before = await (await fetch(`${base}/v1/backend`, { headers })).json();
  const restartEvents = await fetch(`${base}/v1/backend/events`, { headers });
  const restartReader = restartEvents.body!.getReader();
  assert.match(await readEvents(restartReader, true), /event: ready/);
  assert.equal((await fetch(`${base}/v1/backend/restart`, { method: "POST", headers })).status, 202);
  assert.match(await readEvents(restartReader), /"action":"restart"/);
  let after;
  for (let attempt = 0; attempt < 100; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      const response = await fetch(`${base}/v1/backend`, { headers });
      if (response.ok) {
        after = await response.json();
        if (after.instanceId !== before.instanceId) break;
      }
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  assert.ok(after && after.instanceId !== before.instanceId, "A new backend instance should become available.");
  assert.equal((await fetch(`${base}/v1/session`, { headers })).status, 200);
  const stopEvents = await fetch(`${base}/v1/backend/events`, { headers });
  const stopReader = stopEvents.body!.getReader();
  assert.match(await readEvents(stopReader, true), /event: ready/);
  const exited = once(child, "exit");
  assert.equal((await fetch(`${base}/v1/backend/stop`, { method: "POST", headers })).status, 202);
  assert.match(await readEvents(stopReader), /"action":"stop"/);
  const [code] = await exited;
  assert.equal(code, 0);
  const store = new ManagementStore(directory);
  await store.initialize();
  await store.close();
});

test("headless startup and API reads do not open the dashboard, but explicit opening remains available", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "management-headless-"));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  const base = `http://127.0.0.1:${port}`;
  const marker = join(directory, "browser-opened");
  const apiKey = randomBytes(32).toString("hex");
  const moduleUrl = new URL("../src/management/app.ts", import.meta.url).href;
  const script = `import { startManagement } from ${JSON.stringify(moduleUrl)};
import { writeFile } from "node:fs/promises";
await startManagement(process.env, async () => writeFile(${JSON.stringify(marker)}, "opened"), false);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: {
      ...process.env, Management__ApiKey: apiKey, Management__Port: String(port),
      Management__Directory: directory, Management__Config: join(process.cwd(), "management.config.json")
    },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await once(child.stdout, "data", { signal: AbortSignal.timeout(15_000) });
  const headers = { "X-Api-Key": apiKey, Origin: base };
  for (const path of ["/v1/backend", "/v1/deployments", "/v1/operations"]) {
    assert.equal((await fetch(base + path, { headers })).status, 200);
  }
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  assert.equal((await fetch(`${base}/v1/browser`, { method: "POST", headers })).status, 200);
  assert.equal(await readFile(marker, "utf8"), "opened");
  const exited = once(child, "exit");
  assert.equal((await fetch(`${base}/v1/backend/stop`, { method: "POST", headers })).status, 202);
  assert.equal((await exited)[0], 0);
});

test("idle timeout honors active dashboard heartbeats and then shuts down gracefully", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "management-idle-"));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  const base = `http://127.0.0.1:${port}`;
  const moduleUrl = new URL("../src/management/app.ts", import.meta.url).href;
  const script = `import { startManagement } from ${JSON.stringify(moduleUrl)};
await startManagement(process.env, async url => console.log("LAUNCH " + new URL(url).hash.slice(8)));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: {
      ...process.env, Management__ApiKey: randomBytes(32).toString("hex"),
      Management__Port: String(port), Management__Directory: directory,
      Management__Config: join(process.cwd(), "management.config.json"),
      Management__IdleTimeoutMs: "1500"
    },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const token = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error("Backend did not start.")), 15_000);
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const match = /LAUNCH ([a-f0-9]{64})/.exec(output);
      if (match?.[1]) { clearTimeout(timeout); resolve(match[1]); }
    });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`Backend exited before startup (${code}).`)));
  });
  const signIn = await fetch(`${base}/v1/session`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ launchToken: token })
  });
  assert.equal(signIn.status, 200);
  const headers = {
    Cookie: signIn.headers.get("set-cookie")!.split(";")[0]!,
    Origin: base,
    "Content-Type": "application/json"
  };
  const started = Date.now();
  while (Date.now() - started < 2500) {
    assert.equal((await fetch(`${base}/v1/heartbeat`, {
      method: "POST", headers, body: JSON.stringify({ active: true })
    })).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.equal(child.exitCode, null, "Active heartbeats should keep the backend running.");
  assert.equal((await fetch(`${base}/v1/heartbeat`, {
    method: "POST", headers, body: JSON.stringify({ active: false })
  })).status, 200);
  let exitTimeout: NodeJS.Timeout | undefined;
  const [code] = await Promise.race([
    once(child, "exit"),
    new Promise<never>((_, reject) => { exitTimeout = setTimeout(() => reject(new Error("Idle backend did not stop.")), 5000); })
  ]).finally(() => { if (exitTimeout) clearTimeout(exitTimeout); });
  assert.equal(code, 0);
  const store = new ManagementStore(directory);
  await store.initialize();
  await store.close();
});
