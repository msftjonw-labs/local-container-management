import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import { generateDockerfile } from "../src/management/dockerfiles.ts";

const execute = promisify(execFile);

test("generated Windows Rust installer rejects masked failures and prints inner logs, while accepting verified reboot success", {
  skip: process.platform !== "win32"
}, async () => {
  const recipe = await generateDockerfile("C:\\fixture", "windows", ["Rust"], async () => false);
  const encoded = recipe.match(/-EncodedCommand (\S+)/)![1]!;
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  for (const scenario of [
    { code: 0, installed: false, finished: true, success: false, expected: /installation incomplete/ },
    { code: 3010, installed: true, finished: true, success: true, expected: /decompression inner exit: 0x0/ },
    { code: 1603, installed: true, finished: true, success: false, expected: /launcher failed: 1603/ },
    { code: 0, installed: true, finished: false, success: false, expected: /exceeded 20 minutes/ }
  ]) {
    const harness = `
function Start-Process {
  $p = [pscustomobject]@{ ExitCode = ${scenario.code}; Id = 12345 }
  $p | Add-Member ScriptMethod WaitForExit { return $${scenario.finished} }
  $p | Add-Member ScriptMethod Refresh {}
  return $p
}
function Stop-Process { param($Id, [switch]$Force); if ($Id -ne 12345) { throw 'Incorrect process target' } }
function Test-Path { param($Path, $LiteralPath); if ($LiteralPath) { return $true }; return $${scenario.installed} }
function Get-ChildItem { return [pscustomobject]@{ Name = 'dd_vs_buildtools_decompression_log.txt'; FullName = 'mock-log'; LastWriteTime = [datetime]::Now } }
function Get-Content { 'decompression inner exit: ${scenario.installed ? "0x0" : "0x80131623"}' }
${script}
`;
    const result = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(harness, "utf16le").toString("base64")], { windowsHide: true, timeout: 15000 })
      .then(({ stdout, stderr }) => ({ success: true, output: stdout + stderr }), (error: unknown) => {
        if (!(error instanceof Error && "stdout" in error && "stderr" in error)) throw error;
        return { success: false, output: String(error.stdout) + String(error.stderr) };
      });
    assert.equal(result.success, scenario.success, result.output);
    assert.match(result.output, scenario.expected);
    assert.match(result.output, /Installer log: dd_vs_buildtools_decompression_log.txt/);
    if (!scenario.installed) assert.match(result.output, /0x80131623/);
  }
});
