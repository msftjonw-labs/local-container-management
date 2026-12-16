import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../public/management/dashboard.js", import.meta.url), "utf8");
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function dashboard({ blockedClose = false, slowInventory = false } = {}) {
  const elements = new Map();
  function element() {
    return {
      hidden: false, disabled: false, inert: false, textContent: "", value: "", options: [], listeners: new Map(),
      addEventListener(name, callback) { this.listeners.set(name, callback); },
      append(...children) { this.options.push(...children); },
      replaceChildren(...children) { this.options = children; },
      close() {}, showModal() {}, setAttribute() {}
    };
  }
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  get("filter").value = "both";
  get("create-target").value = "both";
  let instanceId = "old";
  let unavailable = false;
  let closeAttempts = 0;
  let timerId = 0;
  const timers = new Map();
  const calls = [];
  const streams = [];
  class Events {
    listeners = new Map();
    closed = false;
    constructor(url) { this.url = url; streams.push(this); }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    emit(name, data) { this.listeners.get(name)?.({ data: JSON.stringify(data) }); }
    close() { this.closed = true; }
  }
  runInNewContext(source, {
    document: { getElementById: get, createElement: element, addEventListener() {} },
    location: { hash: "", pathname: "/", search: "" }, history: { replaceState() {} },
    window: { close() { closeAttempts++; if (blockedClose) throw new Error("Browser policy"); } },
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    EventSource: Events, AbortController, AbortSignal, URL, URLSearchParams, TypeError,
    setTimeout(callback, ms) { const id = ++timerId; timers.set(id, { callback, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(callback, ms) { const id = ++timerId; timers.set(id, { callback, ms, repeat: true }); return id; },
    clearInterval(id) { timers.delete(id); },
    confirm: () => true,
    async fetch(path, init) {
      calls.push({ path, init });
      if (path === "/v1/backend") {
        if (unavailable) throw new TypeError("Backend unavailable");
        return Response.json({ instanceId });
      }
      if (path === "/v1/containers?target=both") {
        if (slowInventory) return new Promise(() => {});
        return Response.json({ runtimes: [] });
      }
      return Response.json(path === "/v1/session" || path === "/v1/heartbeat" ? {} : []);
    }
  });
  await flush();
  return {
    get, calls, streams, timers, closeAttempts: () => closeAttempts,
    setInstance(value) { instanceId = value; },
    setUnavailable(value) { unavailable = value; },
    async retry() {
      const entry = [...timers].find(([, timer]) => timer.ms === 1000);
      assert.ok(entry, "A reconnect retry should be scheduled.");
      timers.delete(entry[0]);
      entry[1].callback();
      await flush();
    }
  };
}

test("externally requested backend restart reconnects the existing dashboard and refreshes all inventories", async () => {
  const ui = await dashboard();
  assert.equal(ui.get("workspace").hidden, false);
  const stream = ui.streams[0];
  assert.equal(stream.url, "/v1/backend/events");
  stream.emit("ready", { instanceId: "old" });
  stream.emit("lifecycle", { action: "restart", instanceId: "old" });
  await flush();
  assert.equal(stream.closed, true);
  assert.equal(ui.get("workspace").hidden, true);
  assert.equal(ui.get("connection").textContent, "Restarting backend");
  assert.equal(ui.calls.filter(({ path }) => path === "/v1/containers?target=both").length, 1);
  ui.setUnavailable(true);
  await ui.retry();
  ui.setUnavailable(false);
  ui.setInstance("new");
  await ui.retry();
  assert.equal(ui.get("workspace").hidden, false);
  assert.equal(ui.get("connection").textContent, "Connected / localhost");
  for (const path of ["/v1/deployments", "/v1/operations", "/v1/containers?target=both", "/v1/profiles", "/v1/builds"]) {
    assert.equal(ui.calls.filter((call) => call.path === path).length, 2, path);
  }
  assert.equal(ui.streams.length, 2);
  assert.ok(ui.calls.every(({ init }) => init.credentials === "same-origin"));
  assert.equal(ui.closeAttempts(), 0);
});

test("backend stop attempts to close the dashboard and leaves an explicit stopped page when closing is blocked", async () => {
  for (const blockedClose of [false, true]) {
    const ui = await dashboard({ blockedClose });
    const stream = ui.streams[0];
    stream.emit("lifecycle", { action: "stop", instanceId: "old" });
    await flush();
    assert.equal(ui.closeAttempts(), 1);
    assert.equal(stream.closed, true);
    assert.equal(ui.get("workspace").hidden, true);
    assert.equal(ui.get("login").hidden, true);
    assert.equal(ui.get("connection").textContent, "Backend stopped");
    assert.match(ui.get("message").textContent, /close.*manually/i);
    assert.match(ui.get("message").textContent, /Containers keep running/);
    assert.equal(ui.timers.size, 0, "A stopped dashboard must not poll/restart the backend.");
  }
});

test("a dropped event connection automatically recovers without requiring a changed instance", async () => {
  const ui = await dashboard();
  ui.streams[0].emit("ready", { instanceId: "old" });
  ui.streams[0].onerror();
  await flush();
  assert.equal(ui.streams.length, 2);
  assert.equal(ui.get("workspace").hidden, false);
  assert.equal(ui.get("connection").textContent, "Connected / localhost");
});

test("slow runtime inventory does not hide the connected workspace or block backend stop notifications", async () => {
  const ui = await dashboard({ slowInventory: true });
  assert.equal(ui.get("workspace").hidden, false);
  ui.streams[0].emit("lifecycle", { action: "stop", instanceId: "old" });
  await flush();
  assert.equal(ui.closeAttempts(), 1);
  assert.equal(ui.get("connection").textContent, "Backend stopped");
});
