import { execFile } from "node:child_process";
import type { ExecFileOptionsWithStringEncoding } from "node:child_process";
import { access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { credentials } from "./executable-settings.ts";

const execute = promisify(execFile);
type CredentialExecutor = (
  file: string, args: string[], options: ExecFileOptionsWithStringEncoding
) => Promise<{ stdout: string }>;

export async function loadSavedCredentials(
  path: string, env: NodeJS.ProcessEnv = process.env, run: CredentialExecutor = execute
): Promise<ReturnType<typeof credentials.parse>> {
  let output: string;
  try {
    let helper = join(dirname(process.execPath), "LCMCredentials.exe");
    if (!isSea()) {
      try { await access(helper); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        helper = fileURLToPath(new URL("../../release/LCMCredentials.exe", import.meta.url));
      }
    }
    const result = await run(helper, [], {
        shell: false, windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024,
        encoding: "utf8", env: { ...env, LocalContainerManagement__Credentials: path }
      });
    output = result.stdout;
  } catch {
    // Child-process errors may contain credential output; never propagate their stdout/stderr.
    throw new Error("Cannot load saved credentials. Check the credentials path, Windows account, and LCMCredentials.exe execution permissions. Run management:package if the helper is missing.");
  }
  try {
    return credentials.parse(JSON.parse(output.replace(/^\uFEFF/, "")));
  } catch {
    throw new Error("Saved credentials must include a valid Management__ApiKey and valid environment-variable entries.");
  }
}
