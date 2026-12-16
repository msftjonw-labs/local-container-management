import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { configuration, ManagementError, testDefinition } from "../src/management/models.ts";
import type { Instance, Platform, TestDefinition } from "../src/management/models.ts";
import { containerName } from "../src/management/runtime.ts";
import type { ContainerView, Runtime } from "../src/management/runtime.ts";
import { ManagementStore } from "../src/management/store.ts";
import { ManagementService } from "../src/management/service.ts";
import { TestCenter } from "../src/management/test-center.ts";

const imageId = `sha256:${"a".repeat(64)}`;
const settings = configuration.parse({
  profiles: { demo: { linux: { image: "demo:linux" }, windows: { image: "demo:windows" } } }
});

class TestRuntime implements Runtime {
  windowsDockerContext = "default";
  containers = new Map<string, ContainerView>();
  created: { platform: Platform; instance: Instance }[] = [];
  removed: string[] = [];
  blocked = new Set<Platform>();
  cleanupFailure = false;
  calls: string[] = [];
  async probe(platform: Platform) {
    if (this.blocked.has(platform)) throw new ManagementError(503, "runtime_unavailable", "Runtime unavailable.");
  }
  async images() { return ["demo:linux"]; }
  async imageInventory() { return [{ id: imageId, references: ["demo:linux"], inUse: false }]; }
  async imageIdentity() { return { id: imageId, references: ["demo:linux"] }; }
  async removeImage() { throw new Error("Tests must not delete images."); }
  async validate(platform: Platform, instance: Instance) {
    await this.probe(platform);
    this.calls.push("validate");
    assert.ok(instance.custom);
    return instance.custom.resolvedImage ?? imageId;
  }
  async list(platform: Platform) { await this.probe(platform); return [...this.containers.values()].filter((entry) => entry.platform === platform); }
  async inspect(platform: Platform, name: string) { await this.probe(platform); return this.containers.get(name); }
  async create(platform: Platform, manager: string, id: string, instance: Instance) {
    const name = containerName(manager, id, platform);
    this.created.push({ platform, instance: structuredClone(instance) });
    this.containers.set(name, { id: randomUUID(), imageId, name, image: imageId, platform,
      running: true, managed: true, deploymentId: id, state: "running", health: null });
  }
  async remove(platform: Platform, manager: string, id: string, _instance?: Instance, expected?: string) {
    if (this.cleanupFailure) throw new ManagementError(502, "runtime_timeout", "Cleanup timed out.");
    const name = containerName(manager, id, platform);
    assert.equal(this.containers.get(name)?.id, expected);
    this.removed.push(name);
    this.containers.delete(name);
  }
  async start() { throw new Error("Test runner must not start existing containers."); }
  async stop() { throw new Error("Test runner must not stop existing containers."); }
  async ready(): Promise<string | undefined> { throw new Error("Application readiness must use explicit HTTP checks."); }
  async address(platform: Platform): Promise<string | undefined> { return platform === "linux" ? "http://127.0.0.1:18080" : "http://172.20.1.2:8080"; }
  async logs() { return "test-only-secret\napi_key=another-secret\nOK"; }
}

function definition(input: Partial<TestDefinition> = {}) {
  return testDefinition.parse({ name: "test app", source: { kind: "image", id: "demo" }, target: "both",
    suite: "comparison", stabilityMs: 1000, assertions: [{ path: "/version", status: 200, bodyIncludes: "1.0" }], ...input });
}

async function fixture(t: TestContext, probe?: ConstructorParameters<typeof TestCenter>[6], liveHttp = false) {
  const directory = await mkdtemp(join(tmpdir(), "lcm-test-center-"));
  let store = new ManagementStore(directory);
  await store.initialize();
  const runtime = new TestRuntime();
  let queue = Promise.resolve();
  const tasks: (() => Promise<void>)[] = [];
  const requests: string[] = [];
  const create = (auto = true) => new TestCenter(settings, store, runtime, (work) => {
    if (auto) queue = queue.then(work); else tasks.push(work);
  }, async () => 19000, { TEST_KEY: "test-only-secret" }, probe ?? (liveHttp ? undefined : async (url) => {
    requests.push(url);
    return { status: 200, matches: true };
  }));
  const center = create();
  t.after(async () => { center.stopAccepting(); await queue; await store.close(); await rm(directory, { recursive: true, force: true }); });
  return { center, runtime, directory, store, requests, create, tasks,
    done: () => queue,
    async reopen() { await store.close(); store = new ManagementStore(directory); await store.initialize(); return store; } };
}

test("isolated comparison pins both images, separates running/HTTP checks, cleans only owned containers, and persists redacted reports", async (t) => {
  const f = await fixture(t);
  f.runtime.logs = async () => `${"\u{1f600}".repeat(9000)}test-only-secret\napi_key=another-secret`;
  const review = await f.center.review(definition({ environment: { KEY: "TEST_KEY" } }));
  assert.equal(f.runtime.created.length, 0, "Review must be read-only.");
  assert.equal(review.resources.length, 2);
  assert.equal(review.resources[0]?.hostPort, 19000);
  const queued = await f.center.submit(review.reviewId);
  await f.done();
  const run = await f.center.get(queued.id);
  assert.equal(run.status, "passed");
  assert.equal(run.cleanup.status, "passed");
  assert.ok(run.results.every((entry) => entry.status === "passed" && entry.imageId === imageId && entry.containerId));
  assert.ok(run.results.every((entry) => entry.checks.some((check) => check.name === "Container running" && check.status === "passed") &&
    entry.checks.some((check) => check.name === "HTTP readiness" && check.status === "passed")));
  assert.ok(f.runtime.created.every(({ instance }) => instance.custom?.resolvedImage === imageId && !instance.runtimeOptions && !instance.profile));
  assert.equal(f.runtime.created[0]?.instance.custom?.environment.KEY, "test-only-secret");
  assert.equal(f.runtime.removed.length, 2);
  assert.equal(f.runtime.containers.size, 0);
  const serialized = JSON.stringify(run);
  assert.ok(!serialized.includes("test-only-secret") && !serialized.includes("another-secret"));
  assert.equal(run.definition.environment.KEY, "TEST_KEY");
  assert.ok(run.results.every((entry) => Buffer.byteLength(entry.logs ?? "") <= 8192 && !entry.logs?.includes("\ufffd")));
  assert.ok(run.resources.every((entry) => Object.keys(entry.instance.custom!.environment).length === 0 && entry.removed));
  const reopened = await f.reopen();
  assert.equal((await reopened.read()).testRuns[0]?.status, "passed");
});

test("one unavailable runtime blocks that platform without treating Linux success as comparison success", async (t) => {
  const f = await fixture(t);
  f.runtime.blocked.add("windows");
  const review = await f.center.review(definition());
  const run = await f.center.submit(review.reviewId);
  await f.done();
  const result = await f.center.get(run.id);
  assert.equal(result.status, "blocked");
  assert.deepEqual(result.results.map((entry) => entry.status), ["passed", "blocked"]);
  assert.equal(f.runtime.created.length, 1);
});

test("HTTP startup failure skips functional assertions, but still removes the disposable container", async (t) => {
  const paths: string[] = [];
  const f = await fixture(t, async (url) => { paths.push(url); return { status: 503, matches: false }; });
  const review = await f.center.review(definition({ target: "linux", suite: "functional", startupTimeoutMs: 1000 }));
  const run = await f.center.submit(review.reviewId);
  await f.done();
  const result = await f.center.get(run.id);
  assert.equal(result.status, "failed");
  assert.equal(result.cleanup.status, "passed");
  assert.equal(result.results[0]?.checks.find((entry) => entry.name === "Container running")?.status, "passed");
  assert.equal(result.results[0]?.checks.find((entry) => entry.name === "HTTP readiness")?.status, "failed");
  assert.equal(result.results[0]?.checks.at(-1)?.status, "skipped");
  assert.ok(paths.every((path) => path.endsWith("/healthz")));
  const retry = await f.center.retryReview(run.id, "linux");
  assert.equal(retry.definition.target, "linux");
});

test("functional mismatches retain safe assertion diagnostics rather than response bodies", async (t) => {
  const f = await fixture(t, async (url) => ({ status: url.endsWith("/version") ? 201 : 200, matches: false }));
  const review = await f.center.review(definition({ target: "linux", suite: "functional" }));
  const run = await f.center.submit(review.reviewId);
  await f.done();
  const result = await f.center.get(run.id);
  assert.equal(result.status, "failed");
  assert.match(result.results[0]?.checks.at(-1)?.message ?? "", /Expected HTTP 200; received HTTP 201/);
  const retry = await f.center.retryReview(run.id, "linux");
  const retried = await f.center.submit(retry.reviewId);
  assert.equal(retried.retryOf, run.id);
  await f.done();
});

test("cancellation aborts HTTP scheduling, cleanup failures remain separate, and cleanup refuses replaced identities", async (t) => {
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  const f = await fixture(t, async (_url, signal) => {
    started();
    return new Promise((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const review = await f.center.review(definition());
  f.runtime.cleanupFailure = true;
  const run = await f.center.submit(review.reviewId);
  await waiting;
  assert.equal((await f.store.read()).testRuns[0]?.status, "running");
  await f.center.cancel(run.id);
  await f.done();
  const cancelled = await f.center.get(run.id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cleanup.status, "failed");
  assert.equal(f.runtime.created.length, 1, "Windows must not be scheduled after cancellation.");
  assert.ok(cancelled.results.every((entry) => entry.status === "cancelled"));
  f.runtime.cleanupFailure = false;
  const container = [...f.runtime.containers.values()][0]!;
  const originalId = container.id;
  container.id = randomUUID();
  await f.center.requestCleanup(run.id);
  await f.done();
  assert.equal((await f.center.get(run.id)).cleanup.status, "failed");
  assert.equal(f.runtime.removed.length, 0);
  container.id = originalId;
  await f.center.requestCleanup(run.id);
  await f.done();
  assert.equal((await f.center.get(run.id)).cleanup.status, "passed");
});

test("an interrupted run remains visible and cleanup is retryable after backend restart", async (t) => {
  const f = await fixture(t);
  const queuedCenter = f.create(false);
  const review = await queuedCenter.review(definition());
  const run = await queuedCenter.submit(review.reviewId);
  const reopened = await f.reopen();
  const interrupted = (await reopened.read()).testRuns[0]!;
  assert.equal(interrupted.id, run.id);
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.cleanup.status, "failed");
  const recoveredCenter = f.create();
  await recoveredCenter.requestCleanup(run.id);
  await f.done();
  assert.equal((await recoveredCenter.get(run.id)).cleanup.status, "passed");
});

test("existing deployment checks are read-only and use the exact running container identity", async (t) => {
  const f = await fixture(t);
  const { managerId } = await f.store.read();
  const instance: Instance = { custom: { image: "demo:linux", pull: false, environment: { PASSWORD: "private" }, containerPort: 8080 }, hostPort: 18080 };
  await f.store.change((state) => {
    state.deployments.push({ id: "existing", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), instances: { linux: instance } });
  });
  const name = containerName(managerId, "existing", "linux");
  f.runtime.containers.set(name, { id: randomUUID(), imageId, image: "demo:linux", name, platform: "linux",
    running: true, managed: true, deploymentId: "existing", state: "running", health: null });
  const review = await f.center.review(definition({ source: { kind: "deployment", id: "existing" }, target: "linux", suite: "functional" }));
  const run = await f.center.submit(review.reviewId);
  await f.done();
  const result = await f.center.get(run.id);
  assert.equal(result.status, "passed");
  assert.equal(result.cleanup.status, "not-required");
  assert.equal(f.runtime.created.length, 0);
  assert.equal(f.runtime.removed.length, 0);
  assert.ok(!JSON.stringify(result).includes("private"));
});

test("reviews require explicit configuration references, reject unsafe paths, and cannot be replayed or run concurrently", async (t) => {
  const f = await fixture(t);
  for (const path of ["https://example.com", "//example.com", "/health?token=value", "/health#secret"]) {
    assert.equal(testDefinition.safeParse({ ...definition(), readinessPath: path }).success, false);
  }
  assert.equal(testDefinition.safeParse({ ...definition(), suite: "lifecycle" }).success, false);
  const missing = await f.center.review(definition({ environment: { KEY: "UNSET" } }));
  assert.ok(missing.results.every((entry) => entry.status === "blocked"));
  const first = await f.center.review(definition());
  const second = await f.center.review(definition());
  await f.center.submit(first.reviewId);
  await assert.rejects(f.center.submit(second.reviewId), { code: "test_busy" });
  await assert.rejects(f.center.submit(first.reviewId), { code: "test_review_expired" });
  await f.done();
});

test("service treats tests as active work and rejects conflicting deployment and image mutations", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lcm-test-coordination-"));
  const store = new ManagementStore(directory);
  await store.initialize();
  const runtime = new TestRuntime();
  const service = new ManagementService(settings, store, runtime);
  t.after(async () => { await service.close(); await store.close(); await rm(directory, { recursive: true, force: true }); });
  const review = await service.tests.review(definition());
  const run = await service.tests.submit(review.reviewId);
  assert.equal(await service.hasActiveWork(), true);
  await assert.rejects(service.create({ id: "conflict", profile: "demo", target: "linux" }), { code: "test_busy" });
  await assert.rejects(service.deleteImage({ platform: "linux", image: imageId }), { code: "image_busy" });
  await service.tests.cancel(run.id);
  await service.close();
  assert.equal(await service.hasActiveWork(), false);
  assert.equal((await service.tests.get(run.id)).status, "cancelled");
});

test("history stays bounded while preserving runs that still own resources", async (t) => {
  const f = await fixture(t);
  const blocked = definition({ environment: { KEY: "UNSET" } });
  const first = await f.center.submit((await f.center.review(blocked)).reviewId);
  await f.done();
  const template = await f.center.get(first.id);
  const protectedId = randomUUID();
  await f.store.change((state) => {
    state.testRuns = Array.from({ length: 60 }, (_, index) => ({
      ...structuredClone(template), id: randomUUID(), createdAt: new Date(1700000000000 + index).toISOString()
    }));
    state.testRuns.unshift({ ...structuredClone(template), id: protectedId,
      resources: [{ platform: "linux", deploymentId: "test-retained", removed: false,
        instance: { custom: { image: imageId, resolvedImage: imageId, pull: false, environment: {}, containerPort: 8080 } } }],
      cleanup: { status: "failed", errors: ["Retry cleanup."] } });
  });
  await f.center.submit((await f.center.review(blocked)).reviewId);
  await f.done();
  const runs = await f.center.list();
  assert.equal(runs.length, 51);
  assert.ok(runs.some((entry) => entry.id === protectedId));
  assert.ok(runs.every((entry) => entry.resources.length || entry.createdAt >= new Date(1700000000011).toISOString()));
  await f.store.change((state) => {
    const retained = state.testRuns.find((entry) => entry.id === protectedId)!;
    state.testRuns = Array.from({ length: 50 }, () => ({ ...structuredClone(retained), id: randomUUID() }));
  });
  const review = await f.center.review(blocked);
  await assert.rejects(f.center.submit(review.reviewId), { code: "test_cleanup_required" });
});

test("shutdown during submission cancels the accepted run before creating a container", async (t) => {
  const f = await fixture(t);
  const review = await f.center.review(definition());
  const submitting = f.center.submit(review.reviewId);
  f.center.stopAccepting();
  const run = await submitting;
  await f.done();
  assert.equal((await f.center.get(run.id)).status, "cancelled");
  assert.equal(f.runtime.created.length, 0);
});

test("real HTTP assertions bound response bodies and never follow redirects", async (t) => {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    if (request.url === "/redirect") {
      response.writeHead(302, { Location: "/should-not-be-requested" }).end();
    } else if (request.url === "/large") response.end("x".repeat(65537));
    else response.end("version 1.0");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const f = await fixture(t, undefined, true);
  f.runtime.address = async () => `http://127.0.0.1:${address.port}`;
  for (const [path, status, expected] of [
    ["/large", 200, /64 KiB/], ["/redirect", 302, /Redirects are not followed/], ["/version", 200, undefined]
  ] as const) {
    const review = await f.center.review(definition({ target: "linux", suite: "functional",
      assertions: [{ path, status, bodyIncludes: "1.0" }] }));
    const submitted = await f.center.submit(review.reviewId);
    await f.done();
    const run = await f.center.get(submitted.id);
    assert.equal(run.status, expected ? "failed" : "passed");
    if (expected) assert.match(run.results[0]?.checks.at(-1)?.message ?? "", expected);
    assert.equal(run.cleanup.status, "passed");
  }
  assert.ok(!paths.includes("/should-not-be-requested"));
});

test("a container stopping during stability fails independently of successful HTTP readiness", async (t) => {
  let runtime: TestRuntime;
  const f = await fixture(t, async () => {
    for (const container of runtime.containers.values()) container.running = false;
    return { status: 200, matches: true };
  });
  runtime = f.runtime;
  const review = await f.center.review(definition({ target: "linux", suite: "functional" }));
  const run = await f.center.submit(review.reviewId);
  await f.done();
  const result = await f.center.get(run.id);
  assert.equal(result.status, "failed");
  assert.equal(result.results[0]?.checks.find((check) => check.name === "HTTP readiness")?.status, "passed");
  assert.equal(result.results[0]?.checks.find((check) => check.name === "Container stability")?.status, "failed");
  assert.equal(result.cleanup.status, "passed");
});

test("a persistence failure stops the service before further runtime work and does not become an assertion failure", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lcm-test-persistence-"));
  const store = new ManagementStore(directory);
  await store.initialize();
  const runtime = new TestRuntime();
  let fatal: unknown;
  const service = new ManagementService(settings, store, runtime, (error) => { fatal = error; });
  t.after(async () => { await service.close(); await store.close(); await rm(directory, { recursive: true, force: true }); });
  const review = await service.tests.review(definition());
  const original = store.change.bind(store);
  let changes = 0;
  store.change = (update) => {
    if (++changes === 2) return Promise.reject(new Error("Disk unavailable."));
    return original(update);
  };
  const run = await service.tests.submit(review.reviewId);
  await service.close();
  assert.ok(fatal instanceof Error);
  assert.equal(runtime.created.length, 0);
  assert.equal((await service.tests.get(run.id)).status, "pending");
  await assert.rejects(service.tests.review(definition()), { code: "service_unavailable" });
});
