import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";

export function showStartupError(message: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.MessageBox]::Show($env:LocalContainerManagement__Error, 'Local Container Management', 'OK', 'Error')"
    ], { windowsHide: true, env: { ...process.env, LocalContainerManagement__Error: message } }, (error) => {
      if (error) reject(new Error("Cannot display the Local Container Management error dialog."));
      else resolve();
    });
  });
}

export function installDiagnostics(directory: string): void {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "backend.log");
  const originalError = console.error.bind(console);
  let notified = false;
  for (const level of ["info", "warn", "error"] as const) {
    console[level] = (...values: unknown[]) => {
      try {
        if (existsSync(path) && statSync(path).size >= 1024 * 1024) {
          rmSync(`${path}.1`, { force: true });
          renameSync(path, `${path}.1`);
        }
        appendFileSync(path, `${new Date().toISOString()} [${level}] ${format(...values)}\n`, "utf8");
      } catch {
        originalError("Cannot write Local Container Management backend diagnostics.");
        if (!notified) {
          notified = true;
          void showStartupError("Local Container Management cannot write backend.log in its configured data directory. Check disk space and permissions.")
            .catch((error: unknown) => originalError(error instanceof Error ? error.message : "Error notification failed."));
        }
      }
    };
  }
}
