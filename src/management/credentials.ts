import { execFile } from "node:child_process";
import type { ExecFileOptionsWithStringEncoding } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { credentials } from "./executable-settings.ts";

const execute = promisify(execFile);
type CredentialExecutor = (
  file: string, args: string[], options: ExecFileOptionsWithStringEncoding
) => Promise<{ stdout: string }>;

export async function loadSavedCredentials(
  path: string, env: NodeJS.ProcessEnv = process.env, run: CredentialExecutor = execute
): Promise<ReturnType<typeof credentials.parse>> {
  // DPAPI CLIXML credentials can only be decrypted by their Windows account.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$values = @(Import-Clixml -LiteralPath $env:LocalContainerManagement__Credentials)",
    "$result = @($values | ForEach-Object {",
    "if ($_ -isnot [pscredential]) { throw 'Expected PSCredential entries.' }",
    "[pscustomobject]@{ name = $_.UserName; value = $_.GetNetworkCredential().Password }",
    "})",
    "ConvertTo-Json -InputObject $result -Compress"
  ].join("\n");
  let output: string;
  try {
    const result = await run(join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
        shell: false, windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024,
        encoding: "utf8", env: { ...env, LocalContainerManagement__Credentials: path }
      });
    output = result.stdout;
  } catch {
    // Child-process errors may contain credential output; never propagate their stdout/stderr.
    throw new Error("Cannot load saved credentials. Check the credentials path, Windows account, and PowerShell execution permissions.");
  }
  try {
    return credentials.parse(JSON.parse(output.replace(/^\uFEFF/, "")));
  } catch {
    throw new Error("Saved credentials must include a valid Management__ApiKey and valid environment-variable entries.");
  }
}
