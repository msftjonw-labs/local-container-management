import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { ManagementError, platforms, publicError, testDefinition } from "./models.ts";
import type { Configuration, Instance, Platform, Target, TestDefinition, TestRun } from "./models.ts";
import { containerName } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";
import type { ManagementStore } from "./store.ts";
import { lcmVersion } from "./capabilities.ts";

const active = (run: TestRun) => ["pending", "running"].includes(run.status) || ["pending", "running"].includes(run.cleanup.status);
const failure = (error: unknown) => publicError(error).message;
type Prepared = { run: TestRun; expires: number };
class TestPersistenceError extends Error {}
type HttpProbe = (url: string, signal: AbortSignal, bodyIncludes?: string) => Promise<{ status: number; matches: boolean }>;

async function httpProbe(url: string, signal: AbortSignal, bodyIncludes?: string) {
  const response = await fetch(url, { signal, redirect: "error", headers: { Accept: "text/plain, application/json" } });
  if (!bodyIncludes) {
    await response.body?.cancel();
    return { status: response.status, matches: true };
  }
  const reader = response.body?.getReader();
  let text = "";
  let size = 0;
  const decoder = new TextDecoder();
  try {
    if (reader) for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) throw new ManagementError(502, "test_response_too_large", "HTTP response exceeded the 64 KiB assertion limit.");
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { status: response.status, matches: text.includes(bodyIncludes) };
  } finally {
    await reader?.cancel();
  }
}

export class TestCenter {
  private readonly reviews = new Map<string, Prepared>();
  private readonly controllers = new Map<string, AbortController>();
  private accepting = true;
  private readonly config: Configuration;
  private readonly store: ManagementStore;
  private readonly runtime: Runtime;
  private readonly enqueue: (work: () => Promise<void>) => void;
  private readonly allocatePort: (reserved: ReadonlySet<number>) => Promise<number>;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly probe: HttpProbe;

  constructor(
    config: Configuration, store: ManagementStore, runtime: Runtime,
    enqueue: (work: () => Promise<void>) => void,
    allocatePort: (reserved: ReadonlySet<number>) => Promise<number>,
    environment: NodeJS.ProcessEnv = process.env, probe: HttpProbe = httpProbe
  ) {
    this.config = config;
    this.store = store;
    this.runtime = runtime;
    this.enqueue = enqueue;
    this.allocatePort = allocatePort;
    this.environment = environment;
    this.probe = probe;
  }

  async list() { return [...(await this.store.read()).testRuns].reverse(); }

  async get(id: string): Promise<TestRun> {
    const run = (await this.store.read()).testRuns.find((entry) => entry.id === id);
    if (!run) throw new ManagementError(404, "test_run_not_found", "Test run does not exist.");
    return run;
  }

  async environmentChecks(target: Target) {
    const saved = await this.store.read();
    return {
      backend: "available", checkedAt: new Date().toISOString(),
      guidance: "Prerequisites only, not application test results. Builders are not required for already registered images. Build/import local projects first.",
      platforms: await Promise.all(platforms(target).map(async (platform) => {
        try {
          if (this.runtime.probe) await this.runtime.probe(platform);
          else await this.runtime.list(platform, saved.managerId);
          return { platform, available: true, selection: platform === "linux" ? this.config.wslcSession ?? "persistent default" : this.config.windowsDockerContext };
        } catch (error) {
          console.error(`Test prerequisite ${platform} failed (${publicError(error).code}).`);
          return { platform, available: false, error: publicError(error) };
        }
      }))
    };
  }

  private snapshotEnvironment() {
    return { linuxSession: this.config.wslcSession ?? "persistent default",
      windowsContext: this.config.windowsDockerContext, backendVersion: lcmVersion };
  }

  async review(input: TestDefinition) {
    if (!this.accepting) throw new ManagementError(503, "service_unavailable", "Test Center is stopping.");
    const definition = testDefinition.parse(input);
    const saved = await this.store.read();
    const id = randomUUID();
    const run: TestRun = {
      id, definition, createdAt: new Date().toISOString(), status: "pending", cancelRequested: false,
      environment: this.snapshotEnvironment(), results: [], resources: [],
      cleanup: { status: definition.source.kind === "image" ? "pending" : "not-required", errors: [] }
    };
    const reserved = new Set([
      ...saved.deployments.flatMap((entry) => entry.instances.linux?.hostPort ? [entry.instances.linux.hostPort] : []),
      ...saved.testRuns.flatMap((entry) => entry.resources.filter((resource) => !resource.removed && resource.platform === "linux")
        .flatMap((resource) => resource.instance.hostPort ? [resource.instance.hostPort] : []))
    ]);
    for (const platform of platforms(definition.target)) {
      const result: TestRun["results"][number] = {
        platform, status: "pending",
        checks: ["Runtime connectivity", "Required configuration", "Image compatibility", "Container running",
          "HTTP readiness", "Container stability", ...definition.assertions.map((entry, index) => `Assertion ${index + 1}: GET ${entry.path}`)]
          .map((name) => ({ name, status: "pending" }))
      };
      run.results.push(result);
      let step = 0;
      try {
        await this.runtime.probe?.(platform);
        if (!this.runtime.probe) await this.runtime.list(platform, saved.managerId);
        result.checks[step++]!.status = "passed";
        const source = definition.source;
        const deployment = source.kind === "deployment" ? saved.deployments.find((entry) => entry.id === source.id) : undefined;
        const profile = source.kind === "image" ? this.config.profiles[source.id]?.[platform] : undefined;
        const imported = source.kind === "image" ? saved.catalog[source.id]?.[platform] : undefined;
        const existing = deployment?.instances[platform];
        const settings = profile ?? imported;
        if (source.kind === "image" ? !settings : !existing) {
          throw new ManagementError(400, "test_source_unavailable", `Selected application is not registered for ${platform}.`);
        }
        const port = settings?.containerPort ?? existing?.custom?.containerPort ??
          (existing?.profile ? this.config.profiles[existing.profile]?.[platform]?.containerPort : undefined);
        if (!port) throw new ManagementError(400, "test_port_required", "Configure an application container port before testing HTTP.");
        if (existing?.windowsDockerContext && existing.windowsDockerContext !== this.runtime.windowsDockerContext) {
          throw new ManagementError(409, "runtime_migration_required", "Deployment belongs to a different Windows Docker context.");
        }
        for (const reference of Object.values(definition.environment)) {
          if (!this.environment[reference]?.trim()) throw new ManagementError(400, "test_environment_missing", "A test environment reference is unavailable in the backend environment.");
        }
        if (profile && Object.keys(profile.environment).some((key) => !definition.environment[key])) {
          throw new ManagementError(400, "test_environment_required", "Configured image requires explicit test environment references. Production values are never copied.");
        }
        result.checks[step++]!.status = "passed";
        let instance: Instance;
        if (source.kind === "image" && settings) {
          instance = {
            custom: { image: settings.image, resolvedImage: imported?.resolvedImage, pull: false, containerPort: port, environment: {} },
            ...(platform === "windows" ? { windowsDockerContext: this.runtime.windowsDockerContext } : {})
          };
          const identity = await this.runtime.validate(platform, instance, true);
          if (!identity) throw new ManagementError(502, "test_image_identity_missing", "Runtime did not return an immutable image ID.");
          instance.custom!.resolvedImage = identity;
          result.imageId = identity;
          if (platform === "linux") {
            instance.hostPort = await this.allocatePort(reserved);
            reserved.add(instance.hostPort);
          }
          run.resources.push({ platform, deploymentId: `test-${id.slice(0, 30)}`, instance, removed: false });
        } else if (existing) {
          const container = await this.runtime.inspect(platform, containerName(saved.managerId, source.id, platform, existing), saved.managerId);
          if (!container || !container.imageId) throw new ManagementError(409, "test_container_missing", "Existing container or its immutable image ID is unavailable.");
          instance = { custom: { image: container.imageId, resolvedImage: container.imageId, pull: false, environment: {}, containerPort: port } };
          await this.runtime.validate(platform, instance);
          result.imageId = container.imageId;
          result.containerId = container.id;
        } else throw new Error("Test source settings are missing.");
        result.checks[step]!.status = "passed";
      } catch (error) {
        result.status = "blocked";
        result.checks[step]!.status = "blocked";
        result.checks[step]!.message = failure(error);
        for (const check of result.checks) if (check.status === "pending") check.status = "skipped";
        console.error(`Test review ${platform} blocked (${publicError(error).code}).`);
      }
    }
    for (const [key, review] of this.reviews) if (review.expires <= Date.now()) this.reviews.delete(key);
    if (this.reviews.size >= 32) throw new ManagementError(429, "test_reviews_full", "Too many pending execution reviews. Wait five minutes before retrying.");
    this.reviews.set(id, { run, expires: Date.now() + 300_000 });
    return {
      reviewId: id, definition, environment: run.environment, results: run.results,
      resources: run.resources.map(({ platform, deploymentId, instance }) => ({
        platform, deploymentId, imageId: instance.custom?.resolvedImage, hostPort: instance.hostPort,
        containerPort: instance.custom?.containerPort
      })),
      estimatedDurationMs: platforms(definition.target).length *
        (definition.startupTimeoutMs + definition.stabilityMs + definition.assertions.length * 5000),
      commandTimeoutMs: this.config.commandTimeoutMs,
      effects: definition.source.kind === "image"
        ? "Create only tracked disposable containers, with no supplied mounts or copied production configuration. Automatically stop/remove them after testing; images are retained."
        : "Read-only: no start, stop, recreation, or removal of existing deployments.",
      warning: "GET requests can still affect your application. Only test endpoints you trust. Image-default configuration still applies. Runtime commands and cleanup add time beyond the application check budget."
    };
  }

  async submit(reviewId: string) {
    if (!this.accepting) throw new ManagementError(503, "service_unavailable", "Test Center is stopping.");
    const review = this.reviews.get(reviewId);
    if (!review || review.expires <= Date.now()) throw new ManagementError(409, "test_review_expired", "Review expired. Review the execution again.");
    const run = structuredClone(review.run);
    run.createdAt = new Date().toISOString();
    await this.store.change((state) => {
      if (state.testRuns.some(active)) throw new ManagementError(409, "test_busy", "One test run or cleanup may execute at a time.");
      if (state.operations.some((entry) => ["queued", "running"].includes(entry.status)) ||
          state.builds.some((entry) => ["queued", "running"].includes(entry.status))) {
        throw new ManagementError(409, "test_environment_busy", "Wait for active builds and deployment operations before submitting tests.");
      }
      const protectedRuns = state.testRuns.filter((entry) => entry.resources.some((resource) => !resource.removed));
      const history = state.testRuns.filter((entry) => !protectedRuns.includes(entry)).slice(-49);
      if (protectedRuns.length >= 50) throw new ManagementError(409, "test_cleanup_required", "Clean up retained test resources before starting more runs.");
      state.testRuns = [...protectedRuns, ...history].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      state.testRuns.push(run);
    });
    this.reviews.delete(reviewId);
    const controller = new AbortController();
    this.controllers.set(run.id, controller);
    if (!this.accepting) controller.abort();
    this.enqueue(async () => {
      try { await this.execute(run.id, controller.signal); }
      finally { this.controllers.delete(run.id); }
    });
    return run;
  }

  async cancel(id: string) {
    await this.update(id, (run) => {
      if (!["pending", "running"].includes(run.status)) throw new ManagementError(409, "test_not_active", "Test run is no longer active.");
      run.cancelRequested = true;
    });
    this.controllers.get(id)?.abort();
    return this.get(id);
  }

  async retryReview(id: string, platform: Platform) {
    const run = await this.get(id);
    const result = run.results.find((entry) => entry.platform === platform);
    if (active(run) || !result || result.status === "passed") throw new ManagementError(409, "test_retry_unavailable", "Select a non-passing platform from a completed run.");
    const review = await this.review({ ...run.definition, target: platform, suite: run.definition.suite === "comparison" ? "functional" : run.definition.suite });
    this.reviews.get(review.reviewId)!.run.retryOf = id;
    return review;
  }

  async requestCleanup(id: string) {
    if (!this.accepting) throw new ManagementError(503, "service_unavailable", "Test Center is stopping.");
    await this.store.change((state) => {
      const run = state.testRuns.find((entry) => entry.id === id);
      if (!run) throw new ManagementError(404, "test_run_not_found", "Test run does not exist.");
      if (state.testRuns.some(active)) throw new ManagementError(409, "test_busy", "Wait for active tests/cleanup.");
      if (!run.resources.some((resource) => !resource.removed)) throw new ManagementError(409, "test_cleanup_unavailable", "No tracked resources need cleanup.");
      run.cleanup = { status: "pending", errors: [] };
    });
    this.enqueue(() => this.cleanup(id));
    return this.get(id);
  }

  private update(id: string, update: (run: TestRun) => void) {
    return this.store.change((state) => {
      const run = state.testRuns.find((entry) => entry.id === id);
      if (!run) throw new ManagementError(404, "test_run_not_found", "Test run does not exist.");
      update(run);
    }).catch((error: unknown) => {
      if (error instanceof ManagementError) throw error;
      throw new TestPersistenceError("Test result persistence failed.", { cause: error });
    });
  }

  private async check(id: string, platform: Platform, index: number, signal: AbortSignal, work: () => Promise<void>) {
    signal.throwIfAborted();
    await this.update(id, (run) => { run.results.find((entry) => entry.platform === platform)!.checks[index]!.status = "running"; });
    const started = Date.now();
    let error: unknown;
    try { await work(); signal.throwIfAborted(); } catch (caught) {
      if (caught instanceof TestPersistenceError) throw caught;
      error = caught;
    }
    await this.update(id, (run) => {
      const check = run.results.find((entry) => entry.platform === platform)!.checks[index]!;
      check.durationMs = Date.now() - started;
      check.status = signal.aborted ? "cancelled" : error ? "failed" : "passed";
      if (error) check.message = signal.aborted ? "Cancellation requested." : failure(error);
    });
    if (error) throw error;
  }

  private async execute(id: string, signal: AbortSignal) {
    await this.update(id, (run) => { run.status = "running"; });
    const run = await this.get(id);
    const saved = await this.store.read();
    for (const result of run.results) {
      if (result.status === "blocked") continue;
      const platform = result.platform;
      const resource = run.resources.find((entry) => entry.platform === platform);
      const source = run.definition.source;
      const deploymentId = resource?.deploymentId ?? source.id;
      let instance = resource?.instance ?? saved.deployments.find((entry) => entry.id === source.id)?.instances[platform];
      let index = 3;
      let platformError: unknown;
      try {
        signal.throwIfAborted();
        await this.update(id, (next) => { next.results.find((entry) => entry.platform === platform)!.status = "running"; });
        if (!instance) throw new ManagementError(409, "test_source_changed", "Source deployment is no longer available.");
        if (resource && instance.custom) {
          const environment: Record<string, string> = {};
          for (const [key, reference] of Object.entries(run.definition.environment)) {
            const value = this.environment[reference];
            if (!value?.trim()) throw new ManagementError(409, "test_environment_missing", "Test environment reference is no longer available.");
            environment[key] = value;
          }
          instance = { ...instance, custom: { ...instance.custom, environment } };
        }
        const currentInstance = instance;
        let containerId = result.containerId;
        const inspect = async () => {
          const current = await this.runtime.inspect(platform, containerName(saved.managerId, deploymentId, platform, currentInstance), saved.managerId);
          if (!current?.running) throw new ManagementError(502, "test_container_stopped", "Container is not running.");
          if (containerId && current.id !== containerId) throw new ManagementError(409, "test_container_changed", "Container identity changed during testing.");
          if (current.imageId !== result.imageId) throw new ManagementError(409, "test_image_changed", "Container's immutable image identity is unavailable or differs from the reviewed image.");
          containerId = current.id;
          return current;
        };
        const deadline = Date.now() + run.definition.startupTimeoutMs;
        await this.check(id, platform, index++, signal, async () => {
          if (resource) {
            const identity = await this.runtime.validate(platform, currentInstance, true);
            if (identity !== result.imageId) throw new ManagementError(409, "test_image_changed", "Reviewed image identity changed before container creation.");
            signal.throwIfAborted();
            await this.runtime.create(platform, saved.managerId, deploymentId, currentInstance);
          }
          const container = await inspect();
          await this.update(id, (next) => {
            next.results.find((entry) => entry.platform === platform)!.containerId = container.id;
            const tracked = next.resources.find((entry) => entry.platform === platform);
            if (tracked) tracked.containerId = container.id;
          });
        });
        await this.check(id, platform, index++, signal, async () => {
          let last = "No HTTP response before the startup deadline.";
          while (Date.now() < deadline) {
            signal.throwIfAborted();
            await inspect();
            try {
              const url = await this.endpoint(platform, saved.managerId, deploymentId, currentInstance, run.definition.readinessPath);
              const response = await this.probe(url, AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(2000, deadline - Date.now())))]));
              if (response.status >= 200 && response.status < 300) return;
              last = `Readiness returned HTTP ${response.status}.`;
            } catch (error) {
              if (signal.aborted) throw error;
              if (!(error instanceof TypeError || error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))) throw error;
              last = "Readiness endpoint could not be reached.";
            }
            await delay(Math.max(1, Math.min(250, deadline - Date.now())), undefined, { signal });
          }
          throw new ManagementError(504, "test_readiness_timeout", `${last} Startup deadline exceeded.`);
        });
        await this.check(id, platform, index++, signal, async () => {
          const until = Date.now() + run.definition.stabilityMs;
          do {
            await inspect();
            await delay(Math.min(250, Math.max(1, until - Date.now())), undefined, { signal });
          } while (Date.now() < until);
          await inspect();
        });
        for (const assertion of run.definition.assertions) {
          await this.check(id, platform, index++, signal, async () => {
            await inspect();
            const url = await this.endpoint(platform, saved.managerId, deploymentId, currentInstance, assertion.path);
            let response: Awaited<ReturnType<HttpProbe>>;
            try {
              response = await this.probe(url, AbortSignal.any([signal, AbortSignal.timeout(5000)]), assertion.bodyIncludes);
            } catch (error) {
              if (signal.aborted) throw error;
              if (error instanceof TypeError || error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)) {
                throw new ManagementError(502, "test_http_failed", "HTTP assertion failed to connect, timed out, or redirected. Redirects are not followed.");
              }
              throw error;
            }
            if (response.status !== assertion.status) throw new ManagementError(422, "test_status_mismatch", `Expected HTTP ${assertion.status}; received HTTP ${response.status}.`);
            if (!response.matches) throw new ManagementError(422, "test_body_mismatch", "Response did not contain the expected text. Response bodies are not retained.");
          });
        }
      } catch (error) {
        if (error instanceof TestPersistenceError) throw error;
        platformError = error;
        console.error(`Test run ${id}/${platform} ${signal.aborted ? "cancelled" : "failed"} (${publicError(error).code}).`);
      }
      await this.update(id, (next) => {
        const current = next.results.find((entry) => entry.platform === platform)!;
        current.status = signal.aborted ? "cancelled" : platformError ? "failed" : "passed";
        for (const check of current.checks) if (["pending", "running"].includes(check.status)) {
          check.status = signal.aborted ? "cancelled" : "skipped";
          check.message = signal.aborted ? "Cancellation requested." : "A preceding check failed.";
        }
        if (platformError && !current.checks.some((check) => check.status === "failed")) {
          current.checks.push({ name: "Execution", status: signal.aborted ? "cancelled" : "failed",
            message: signal.aborted ? "Cancellation requested." : failure(platformError) });
        }
      });
      if (!signal.aborted && instance) {
        try {
          let logs = await this.runtime.logs(platform, saved.managerId, deploymentId, 50, instance);
          for (const reference of Object.values(run.definition.environment)) {
            const value = this.environment[reference];
            if (value) logs = logs.replaceAll(value, "[REDACTED]");
          }
          logs = logs.replace(/((?:password|secret|token|api[_-]?key|authorization)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
          const bytes = Buffer.from(logs);
          let offset = Math.max(0, bytes.length - 8192);
          while (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) offset++;
          logs = bytes.subarray(offset).toString("utf8");
          await this.update(id, (next) => { next.results.find((entry) => entry.platform === platform)!.logs = logs; });
        } catch (error) {
          if (error instanceof TestPersistenceError) throw error;
          console.error(`Test diagnostics ${id}/${platform} failed (${publicError(error).code}).`);
          await this.update(id, (next) => { next.results.find((entry) => entry.platform === platform)!.diagnosticError = failure(error); });
        }
      }
    }
    await this.cleanup(id);
    await this.update(id, (next) => {
      next.status = signal.aborted ? "cancelled" : next.results.every((entry) => entry.status === "passed") ? "passed"
        : next.results.some((entry) => entry.status === "failed") ? "failed" : "blocked";
      next.finishedAt = new Date().toISOString();
    });
  }

  private async endpoint(platform: Platform, managerId: string, id: string, instance: Instance, path: string) {
    const address = await this.runtime.address(platform, managerId, id, instance);
    if (!address) throw new ManagementError(409, "test_address_missing", "No application HTTP address is configured.");
    const url = new URL(address);
    const validHost = platform === "linux" ? url.hostname === "127.0.0.1"
      : isIP(url.hostname) === 4 && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url.hostname);
    if (url.protocol !== "http:" || !validHost || url.username || url.password) {
      throw new ManagementError(409, "test_address_invalid", "Only the selected runtime's local/private HTTP application address can be tested.");
    }
    url.pathname = path;
    url.search = "";
    url.hash = "";
    return url.href;
  }

  private async cleanup(id: string) {
    const run = await this.get(id);
    if (!run.resources.length) {
      await this.update(id, (next) => { next.cleanup = { status: "not-required", errors: [] }; });
      return;
    }
    await this.update(id, (next) => { next.cleanup = { status: "running", errors: [] }; });
    const { managerId } = await this.store.read();
    const errors: string[] = [];
    for (const resource of run.resources.filter((entry) => !entry.removed)) {
      try {
        const current = await this.runtime.inspect(resource.platform, containerName(managerId, resource.deploymentId, resource.platform), managerId);
        if (current) {
          if (!current.managed || current.deploymentId !== resource.deploymentId ||
              resource.containerId && current.id !== resource.containerId) {
            throw new ManagementError(409, "test_cleanup_identity_changed", "Tracked container was replaced or ownership changed. It was not removed.");
          }
          await this.runtime.remove(resource.platform, managerId, resource.deploymentId, resource.instance, current.id);
        }
        await this.update(id, (next) => { next.resources.find((entry) => entry.platform === resource.platform)!.removed = true; });
      } catch (error) {
        if (error instanceof TestPersistenceError) throw error;
        console.error(`Test cleanup ${id}/${resource.platform} failed (${publicError(error).code}).`);
        errors.push(`${resource.platform}: ${failure(error)}`);
      }
    }
    await this.update(id, (next) => { next.cleanup = { status: errors.length ? "failed" : "passed", errors }; });
  }

  stopAccepting() {
    this.accepting = false;
    this.reviews.clear();
    for (const controller of this.controllers.values()) controller.abort();
  }
}

export function testWorkActive(run: TestRun) { return active(run); }
