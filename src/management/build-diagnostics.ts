import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { ManagementError } from "./models.ts";
import type { Command, Runner } from "./runtime.ts";

const captureLimit = 65536;
export const diagnosticOutputLimit = 32768;

export function redactBuildOutput(text: string, environment: NodeJS.ProcessEnv = process.env, paths: string[] = []): string {
  let output = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r/g, "\n");
  for (const path of paths.filter(Boolean).sort((a, b) => b.length - a.length)) {
    output = output.split(path).join("[PATH]").split(path.replaceAll("\\", "/")).join("[PATH]");
  }
  for (const [key, value] of Object.entries(environment)) {
    if (value && /secret|token|password|passwd|credential|api.?key|private.?key/i.test(key)) {
      output = output.split(value).join("[REDACTED]");
    }
  }
  return output
    .replace(/-----BEGIN [^-]*(?:PRIVATE KEY|CERTIFICATE)-----[\s\S]*?(?:-----END [^-]+-----|$)/g, "[REDACTED PEM]")
    .replace(/^[\s\S]*?-----END [^-]*(?:PRIVATE KEY|CERTIFICATE)-----/g, "[REDACTED PEM]")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[REDACTED URL]")
    .replace(/\b(?:Bearer|Basic)\s+[a-z0-9+/=._-]+/gi, "[REDACTED AUTH]")
    .replace(/(\b(?:[\w.-]*(?:secret|token|password|passwd|credential|api[_-]?key|private[_-]?key)[\w.-]*|authorization)\s*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/\b(?:gh[pousr]_[a-z0-9_]+|github_pat_[a-z0-9_]+|AKIA[A-Z0-9]{16})\b/gi, "[REDACTED]")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

export class BuildCommandError extends ManagementError {
  readonly output: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly truncated: boolean;

  constructor(
    code: string,
    output: string,
    exitCode: number | null,
    timedOut: boolean,
    truncated: boolean
  ) {
    super(502, code, "Build command failed. Inspect the redacted per-platform build diagnostics.");
    this.output = output;
    this.exitCode = exitCode;
    this.timedOut = timedOut;
    this.truncated = truncated;
  }
}

export function buildCommandRunner(timeout: number, launch: (command: Command) => ChildProcessWithoutNullStreams =
  (command) => spawn(command.executable, command.args, { shell: false, windowsHide: true, env: command.env ?? process.env })): Runner {
  return (command) => new Promise((resolve, reject) => {
    const environment = command.env ?? process.env;
    const child = launch(command);
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let spawnError: NodeJS.ErrnoException | undefined;
    const append = (current: string, chunk: string) => {
      const next = current + chunk;
      if (next.length > captureLimit) truncated = true;
      return next.slice(-captureLimit);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout = append(stdout, chunk); });
    child.stderr.on("data", (chunk: string) => { stderr = append(stderr, chunk); });
    child.once("error", (error: NodeJS.ErrnoException) => { spawnError = error; });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      if (spawnError || timedOut || exitCode !== 0) {
        const code = timedOut ? "runtime_timeout" : spawnError?.code === "ENOENT" ? "runtime_not_found"
          : spawnError?.code === "EACCES" || spawnError?.code === "EPERM" ? "runtime_access_denied"
          : "runtime_command_failed";
        reject(new BuildCommandError(code, redactBuildOutput(`${stdout}\n${stderr}`, environment), exitCode, timedOut, truncated));
      } else resolve({ stdout, stderr, truncated });
    });
  });
}
