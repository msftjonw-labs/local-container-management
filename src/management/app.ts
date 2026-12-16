import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { configuration, ManagementError } from "./models.ts";
import { CliRuntime, commandRunner } from "./runtime.ts";
import { createManagementApi } from "./server.ts";
import { ManagementService } from "./service.ts";
import { ManagementStore } from "./store.ts";
import { DashboardSessions } from "./sessions.ts";
import { ManagementEvents } from "./events.ts";
import { BuildKitProjects } from "./projects.ts";
import { buildCommandRunner } from "./build-diagnostics.ts";

export async function startManagement(
  env: NodeJS.ProcessEnv = process.env,
  openDashboard?: (url: string) => Promise<void>,
  launchOnStart = true
): Promise<void> {
  const settings = z.object({
    Management__ApiKey: z.string().refine((value) => value.trim().length >= 32, "Use a management API key of at least 32 non-blank characters."),
    Management__Port: z.coerce.number().int().min(1024).max(65535).default(9090),
    Management__IdleTimeoutMs: z.coerce.number().int().min(1000).max(86_400_000).default(15 * 60_000),
    Management__Config: z.string().trim().min(1).default("management.config.json"),
    Management__Directory: z.string().trim().min(1).default("data/management")
  }).parse(env);
  const sessions = new DashboardSessions(`LocalContainerManagement${settings.Management__Port}`);
  const events = new ManagementEvents();
  let lastActivity = Date.now();
  let activeRequests = 0;
  const activity = {
    touch: () => { lastActivity = Date.now(); },
    beginRequest: () => {
      activeRequests++;
      let completed = false;
      return () => {
        if (completed) return;
        completed = true;
        activeRequests--;
      };
    }
  };
  const launch = async () => {
    if (!openDashboard) throw new ManagementError(503, "browser_unavailable", "Browser launch is unavailable.");
    if (stopping || lifecyclePending || !running) {
      throw new ManagementError(503, "service_unavailable", "The backend is stopping or restarting; dashboard opening is unavailable.");
    }
    activity.touch();
    await openDashboard(`http://127.0.0.1:${settings.Management__Port}/#launch=${sessions.launchToken()}`);
  };
  let fatal = false;
  const consoleInput = openDashboard && launchOnStart && process.stdin.isTTY ? createInterface({ input: process.stdin }) : undefined;
  let running: { server: ReturnType<typeof createManagementApi>; service: ManagementService; store: ManagementStore } | undefined;
  let stopping: Promise<void> | undefined;
  let lifecyclePending = false;
  let transition: Promise<void> | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let idleCheckRunning = false;
  async function start(): Promise<void> {
    const config = configuration.parse(JSON.parse(await readFile(resolve(settings.Management__Config), "utf8")));
    const store = new ManagementStore(resolve(settings.Management__Directory));
    await store.initialize();
    const service = new ManagementService(config, store,
      new CliRuntime(config, commandRunner(config.commandTimeoutMs), process.env, commandRunner(5000)), (error) => {
        fatal = true;
        console.error("Management persistence failed; stopping:", error instanceof Error ? error.name : "unknown error");
        void shutdown().catch(fail);
      }, events, new BuildKitProjects(config, buildCommandRunner(config.buildTimeoutMs), commandRunner(10_000), commandRunner(60_000)), resolve(settings.Management__Config));
    const server = createManagementApi(service, settings.Management__ApiKey, sessions, (action) => {
      if (lifecyclePending || stopping) throw new ManagementError(409, "lifecycle_busy", "The backend is already stopping or restarting.");
      lifecyclePending = true;
      return () => {
        transition = (async () => {
          await stopRunning(action);
          if (action === "restart" && !stopping) {
            await start();
            lifecyclePending = false;
          } else if (action === "stop") {
            clearIdleTimer();
            consoleInput?.close();
          }
        })().catch((error: unknown) => {
          fatal = true;
          fail(error);
          consoleInput?.close();
        });
      };
    }, openDashboard ? launch : undefined, activity);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(settings.Management__Port, "127.0.0.1", () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
    } catch (error) {
      await store.close();
      throw error;
    }
    server.on("error", () => {
      fatal = true;
      void shutdown().catch(fail);
    });
    running = { server, service, store };
    activity.touch();
    console.info(`Container management API listening at http://127.0.0.1:${settings.Management__Port}.`);
  }
  async function stopRunning(action: "restart" | "stop" = "stop"): Promise<void> {
    const current = running;
    if (!current) return;
    running = undefined;
    current.service.stopAccepting();
    current.server.notifyLifecycle(action);
    await new Promise<void>((resolve, reject) => {
      current.server.close((error) => error ? reject(error) : resolve());
      current.server.closeIdleConnections();
    });
    await current.service.close();
    await current.store.close();
  }
  function clearIdleTimer(): void {
    if (idleTimer) clearInterval(idleTimer);
    idleTimer = undefined;
  }
  async function checkIdle(): Promise<void> {
    if (idleCheckRunning) return;
    idleCheckRunning = true;
    try {
      const current = running;
      if (!current || stopping || lifecyclePending ||
          Date.now() - lastActivity < settings.Management__IdleTimeoutMs || activeRequests > 0) return;
      if (await current.service.hasActiveWork()) return;
      if (current !== running || stopping || lifecyclePending ||
          Date.now() - lastActivity < settings.Management__IdleTimeoutMs || activeRequests > 0) return;
      console.info(`No management activity for ${settings.Management__IdleTimeoutMs} ms; shutting down.`);
      await shutdown();
    } finally {
      idleCheckRunning = false;
    }
  }
  function shutdown(): Promise<void> {
    clearIdleTimer();
    stopping ??= (async () => {
      consoleInput?.close();
      await transition;
      await stopRunning();
      if (fatal) process.exitCode = 1;
    })();
    return stopping;
  }
  function fail(error: unknown): void {
    console.error("Management shutdown failed:", error instanceof Error ? error.name : "unknown error");
    process.exitCode = 1;
  }
  await start();
  idleTimer = setInterval(() => {
    void checkIdle().catch((error: unknown) => {
      fatal = true;
      fail(error);
      void shutdown().catch(fail);
    });
  }, Math.min(15_000, Math.max(100, Math.floor(settings.Management__IdleTimeoutMs / 4))));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => { void shutdown().catch(fail); });
  }
  if (openDashboard && launchOnStart) {
    const tryLaunch = async () => {
      try {
        await launch();
      } catch {
        console.error("Could not open the dashboard in your default browser. Check the browser association and launch Local Container Management again to retry.");
        if (!consoleInput) throw new Error("Could not open the dashboard. Check the Windows default browser association and launch Local Container Management again.");
      }
    };
    if (consoleInput) {
      console.info("Press Enter in this console to open a new automatic dashboard sign-in link.");
      consoleInput.on("line", () => { void tryLaunch(); });
      consoleInput.on("SIGINT", () => { void shutdown().catch(fail); });
    }
    await tryLaunch();
  }
}
