import assert from "node:assert/strict";
import { test } from "node:test";
import { reopenDashboard } from "../src/management/reopen.ts";

test("relaunch authenticates to the existing backend without returning a sign-in token", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (url: string | URL | Request, options?: RequestInit) => {
    assert.equal(url, "http://127.0.0.1:9091/v1/browser");
    assert.equal(options?.method, "POST");
    assert.deepEqual(options?.headers, { "X-Api-Key": "test-key" });
    return Response.json({ opened: true });
  });
  assert.equal(await reopenDashboard(9091, "test-key"), true);
  assert.equal(fetch.mock.callCount(), 1);
});

test("headless relaunch reuses an authenticated backend without opening its dashboard", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (url: string | URL | Request, options?: RequestInit) => {
    assert.equal(url, "http://127.0.0.1:9091/v1/session");
    assert.equal(options?.method, "GET");
    assert.deepEqual(options?.headers, { "X-Api-Key": "test-key" });
    return Response.json({ authenticated: true });
  });
  assert.equal(await reopenDashboard(9091, "test-key", false), true);
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.mockImplementation(async () => Response.json({ opened: true }));
  await assert.rejects(reopenDashboard(9091, "test-key", false), /authenticated backend access/);
});

test("relaunch starts a new backend only on connection refusal, not authentication or listener failures", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
  });
  assert.equal(await reopenDashboard(9091, "test-key"), false);
  fetch.mock.mockImplementation(async () => Response.json({ title: "unauthorized" }, { status: 401 }));
  await assert.rejects(reopenDashboard(9091, "test-key"), /existing listener/);
  fetch.mock.mockImplementation(async () => Response.json({ status: "unrelated app" }));
  await assert.rejects(reopenDashboard(9091, "test-key"), /did not confirm/);
  fetch.mock.mockImplementation(async () => { throw new Error("timeout"); });
  await assert.rejects(reopenDashboard(9091, "test-key"), /Cannot contact/);
});
