import { access } from "node:fs/promises";
import { win32 } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { executableSettings } from "../management/executable-settings.ts";
import { loadSavedCredentials } from "../management/credentials.ts";
import { readMcpSettings } from "./client.ts";
import type { McpSettings } from "./client.ts";

type CredentialLoader = typeof loadSavedCredentials;

const launchSettings = z.strictObject({
  autoStart: z.boolean().default(true),
  startupTimeoutMs: z.coerce.number().int().min(1000).max(120_000).default(30_000),
  startupPollIntervalMs: z.coerce.number().int().min(10).max(10_000).default(500),
  executablePath: z.string().trim().min(1).optional()
});

export interface LoadedMcpSettings {
  config: McpSettings;
  settingsPath?: string;
}

export async function loadMcpSettings(
  env: NodeJS.ProcessEnv = process.env, loadCredentials: CredentialLoader = loadSavedCredentials
): Promise<LoadedMcpSettings> {
  if (env.Management__ApiKey !== undefined && env.LCM__Settings === undefined) {
    return { config: readMcpSettings(env) };
  }
  const path = env.LCM__Settings ??
    fileURLToPath(new URL("../../release/LocalContainerManagement.settings.json", import.meta.url));
  let saved: Awaited<ReturnType<typeof executableSettings>>;
  try {
    saved = await executableSettings(path);
  } catch {
    throw new Error("Cannot load LCM settings. Set LCM__Settings to the running LocalContainerManagement.settings.json file. " +
      "The default is release/LocalContainerManagement.settings.json beside this application's source/dist folders.");
  }
  let key = env.Management__ApiKey;
  if (key === undefined) {
    const values = await loadCredentials(saved.credentialsFile, env);
    key = values.find((entry) => entry.name === "Management__ApiKey")?.value;
  }
  return {
    settingsPath: path,
    config: readMcpSettings({
      ...env, Management__ApiKey: key,
      LCM__Url: env.LCM__Url ?? `http://127.0.0.1:${saved.port}`
    })
  };
}

interface AutoStartRuntime {
  readonly platform: string;
  checkHealth(baseUrl: string): Promise<boolean>;
  startExecutable(path: string, settingsPath: string): Promise<void>;
}

type PowerShellRunner = (file: string, args: string[], options: { env: NodeJS.ProcessEnv; windowsHide: boolean; timeout: number }) => Promise<unknown>;
const execute = promisify(execFile) as PowerShellRunner;

// Paths travel through environment variables, never through interpolated script text.
const elevatedLaunchScript = "$ErrorActionPreference = 'Stop'; " +
  "Start-Process -FilePath $env:LCM_EXECUTABLE -ArgumentList ('--settings \"' + $env:LCM_SETTINGS + '\"') " +
  "-Verb RunAs -WindowStyle Hidden";

export async function launchElevated(path: string, settingsPath: string, run: PowerShellRunner = execute): Promise<void> {
  const powershell = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    // Start-Process -Verb RunAs shows the Windows UAC consent prompt; it fails if consent is declined.
    await run(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", elevatedLaunchScript], {
      env: { ...process.env, LCM_EXECUTABLE: path, LCM_SETTINGS: settingsPath },
      windowsHide: true, timeout: 120_000
    });
  } catch {
    throw new Error("Administrator consent was declined or LocalContainerManagement.exe could not be elevated. " +
      "Approve the UAC prompt, or start LocalContainerManagement.exe as administrator.");
  }
}

const runtime: AutoStartRuntime = {
  platform: process.platform,
  async checkHealth(baseUrl) {
    try {
      const response = await fetch(`${baseUrl}/healthz`, { redirect: "error", signal: AbortSignal.timeout(2_000) });
      return response.ok;
    } catch {
      return false;
    }
  },
  async startExecutable(path, settingsPath) {
    await access(path);
    await launchElevated(path, settingsPath);
  }
};

export function createAutoStartHandler(
  loaded: LoadedMcpSettings, env: NodeJS.ProcessEnv = process.env, autoStartRuntime: AutoStartRuntime = runtime
): () => Promise<void> {
  const parseAutoStart = (value: string | undefined) => {
    if (value === undefined) return undefined;
    if (["1", "true", "yes", "on"].includes(value.trim().toLowerCase())) return true;
    if (["0", "false", "no", "off"].includes(value.trim().toLowerCase())) return false;
    throw new Error("LCM__AutoStart must be true/false (or 1/0).");
  };
  const launch = launchSettings.parse({
    autoStart: parseAutoStart(env.LCM__AutoStart),
    startupTimeoutMs: env.LCM__StartupTimeoutMs,
    startupPollIntervalMs: env.LCM__StartupPollIntervalMs,
    executablePath: env.LCM__ExecutablePath
  });
  let pending: Promise<void> | undefined;
  return () => {
    pending ??= ensureAvailable(loaded, launch, autoStartRuntime).finally(() => { pending = undefined; });
    return pending;
  };
}

async function ensureAvailable(
  loaded: LoadedMcpSettings, launch: z.output<typeof launchSettings>, autoStartRuntime: AutoStartRuntime
): Promise<void> {
  if (await autoStartRuntime.checkHealth(loaded.config.baseUrl)) return;
  if (!launch.autoStart) {
    throw new Error("LCM backend is unavailable. Start LocalContainerManagement.exe, or enable LCM__AutoStart.");
  }
  if (!loaded.settingsPath) {
    throw new Error("LCM backend is unavailable and cannot be auto-started without settings. " +
      "Set LCM__Settings to your LocalContainerManagement.settings.json path or start the backend manually.");
  }
  if (autoStartRuntime.platform !== "win32") {
    throw new Error("LCM backend auto-start requires Windows because it launches LocalContainerManagement.exe.");
  }
  const executablePath = win32.resolve(launch.executablePath ?? win32.join(win32.dirname(loaded.settingsPath), "LocalContainerManagement.exe"));
  await autoStartRuntime.startExecutable(executablePath, loaded.settingsPath);
  const start = Date.now();
  while (Date.now() - start < launch.startupTimeoutMs) {
    await delay(launch.startupPollIntervalMs);
    if (await autoStartRuntime.checkHealth(loaded.config.baseUrl)) return;
  }
  throw new Error("LCM backend did not become ready after launch. Check backend.log, executable settings and runtime prerequisites.");
}
