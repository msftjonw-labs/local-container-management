import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { BuildCommandError, buildCommandRunner, redactBuildOutput } from "../src/management/build-diagnostics.ts";

test("build diagnostics redact credentials, URLs, PEMs, known secret values and project paths while retaining compiler errors", () => {
  const secret = "environment-sensitive-value";
  const output = redactBuildOutput(`\x1b[31merror CS0246: Missing type\x1b[0m
C:\\project\\src\\app.cs:10
${secret}
API_TOKEN="my private token"
Authorization: Bearer abc.def
https://user:password@example.invalid/a?sig=secret
-----BEGIN PRIVATE KEY-----
private-key-body
-----END PRIVATE KEY-----`, { Management__ApiKey: secret }, ["C:\\project"]);
  assert.match(output, /error CS0246: Missing type/);
  assert.match(output, /\[PATH\]\\src\\app.cs:10/);
  assert.doesNotMatch(output, /environment-sensitive|my private token|abc\.def|example\.invalid|private-key-body|\x1b/);
});

test("streamed build output is bounded without failing a verbose successful command", async () => {
  const run = buildCommandRunner(5000, () => spawn(process.execPath, ["-e",
    'process.stdout.write("x".repeat(3*1024*1024)); process.stderr.write("compiler warning");'], { windowsHide: true }));
  const result = await run({ executable: "docker", args: [] });
  assert.equal(result.stdout.length, 65536);
  assert.equal(result.stderr, "compiler warning");
  assert.equal(result.truncated, true);
});

test("failed and timed-out commands retain exit status and redacted bounded output", async () => {
  const run = buildCommandRunner(5000, () => spawn(process.execPath, ["-e",
    'process.stderr.write("error: compiler failed\\nTOKEN=do-not-expose"); process.exitCode=7;'], { windowsHide: true }));
  await assert.rejects(run({ executable: "docker", args: [] }), (error: unknown) => {
    assert.ok(error instanceof BuildCommandError);
    assert.equal(error.exitCode, 7);
    assert.equal(error.timedOut, false);
    assert.match(error.output, /compiler failed/);
    assert.doesNotMatch(error.output, /do-not-expose/);
    return true;
  });
  const timeout = buildCommandRunner(100, () => spawn(process.execPath, ["-e", "setInterval(()=>{},1000);"], { windowsHide: true }));
  await assert.rejects(timeout({ executable: "docker", args: [] }), (error: unknown) =>
    error instanceof BuildCommandError && error.timedOut && error.code === "runtime_timeout");
});
