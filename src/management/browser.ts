import { execFile } from "node:child_process";
import { join } from "node:path";

export function openDashboard(url: string): Promise<void> {
  if (process.platform !== "win32") return Promise.reject(new Error("Automatic dashboard launch requires Windows."));
  return new Promise<void>((resolve, reject) => {
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    execFile(powershell, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:LocalContainerManagement__LaunchUrl"
    ], {
      windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024,
      env: { ...process.env, LocalContainerManagement__LaunchUrl: url }
    }, (error) => {
      // The child error can contain the launch URL; do not expose it in logs.
      if (error) reject(new Error("Windows could not open the default browser."));
      else resolve();
    });
  });
}
