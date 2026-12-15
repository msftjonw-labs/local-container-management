import { dirname, join, resolve } from "node:path";
import { getAssetKeys, isSea } from "node:sea";
import { parseArgs } from "node:util";
import { startManagement } from "./app.ts";
import { dashboardAsset } from "./assets.ts";
import { executableSettings } from "./executable-settings.ts";
import { loadSavedCredentials } from "./credentials.ts";
import { openDashboard } from "./browser.ts";
import { installDiagnostics, showStartupError } from "./diagnostics.ts";
import { reopenDashboard } from "./reopen.ts";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--self-test") {
    if (!isSea()) throw new Error("Self-test requires the packaged executable.");
    for (const name of ["index.html", "dashboard.js", "dashboard.css"]) {
      if (!getAssetKeys().includes(name) || !(await dashboardAsset(name)).length) {
        throw new Error(`Missing embedded dashboard asset: ${name}`);
      }
    }
    console.info(JSON.stringify({ status: "ok", node: process.version, embeddedDashboard: true }));
    return;
  }
  const { values: options } = parseArgs({
    args, options: { settings: { type: "string" }, headless: { type: "boolean", default: false } }
  });
  const path = resolve(options.settings ?? join(dirname(process.execPath), "LocalContainerManagement.settings.json"));
  const settings = await executableSettings(path);
  installDiagnostics(settings.dataDirectory);
  const values = await loadSavedCredentials(settings.credentialsFile);
  for (const entry of values) process.env[entry.name] = entry.value;
  process.env.Management__Port = String(settings.port);
  process.env.Management__Config = settings.configFile;
  process.env.Management__Directory = settings.dataDirectory;
  if (await reopenDashboard(settings.port, process.env.Management__ApiKey!, !options.headless)) return;
  await startManagement(process.env, openDashboard, !options.headless);
}

void main().catch(async (error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown startup error.";
  console.error("Local Container Management startup failed:", message);
  try {
    await showStartupError(`${message}\n\nCheck the settings and backend.log in the configured data directory. If an older backend is running, stop it before launching this version.`);
  } catch (notificationError) {
    console.error(notificationError instanceof Error ? notificationError.message : "Error notification failed.");
  }
  process.exitCode = 1;
});
