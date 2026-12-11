import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { credentials, executableSettings } from "../src/management/executable-settings.ts";
import { loadSavedCredentials } from "../src/management/credentials.ts";

test("executable settings resolve external paths relative to their file, independent of the working directory", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "executable-settings-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "LocalContainerManagement.settings.json");
  await writeFile(path, JSON.stringify({
    port: 9091, configFile: "profiles.json", dataDirectory: "state", credentialsFile: "credentials.clixml"
  }));
  assert.deepEqual(await executableSettings(path), {
    port: 9091,
    configFile: join(directory, "profiles.json"),
    dataDirectory: join(directory, "state"),
    credentialsFile: join(directory, "credentials.clixml")
  });
  for (const value of [
    { port: 80, configFile: "profiles.json", dataDirectory: "state", credentialsFile: "credentials.clixml" },
    { port: 9091, configFile: "", dataDirectory: "state", credentialsFile: "credentials.clixml" },
    { port: 9091, configFile: "profiles.json", dataDirectory: "state" },
    { port: 9091, configFile: "profiles.json", dataDirectory: "state", credentialsFile: "credentials.clixml", apiKey: "not-allowed" }
  ]) {
    await writeFile(path, JSON.stringify(value));
    await assert.rejects(executableSettings(path));
  }
  await writeFile(path, "{");
  await assert.rejects(executableSettings(path), SyntaxError);
});

test("packaged credentials require a strong management key and accept safe app environment values", () => {
  const key = "test-key-with-at-least-32-characters";
  const valid = [{ name: "Management__ApiKey", value: key }, { name: "ExampleApp__Mode", value: "production" }];
  assert.deepEqual(credentials.parse(valid), valid);
  for (const input of [
    [], [valid[1]], [valid[0], { name: "management__apikey", value: key }],
    [{ name: "Management__ApiKey", value: "short" }],
    [valid[0], { name: "NODE_OPTIONS", value: key }],
    [valid[0], { name: "Bad-Name", value: key }],
    [valid[0], { name: "ExampleApp__Mode", value: "" }],
    [valid[0], { name: "ExampleApp__Mode", value: "production", command: "untrusted" }]
  ]) {
    assert.equal(credentials.safeParse(input).success, false);
  }
});

test("saved credentials use bounded non-interactive PowerShell and validate decrypted output", async () => {
  const key = "test-key-with-at-least-32-characters";
  const values = [{ name: "Management__ApiKey", value: key }, { name: "ExampleApp__Mode", value: "production" }];
  const path = "C:\\data\\credentials with spaces.clixml";
  const result = await loadSavedCredentials(path, { SystemRoot: "C:\\Windows" }, async (file, args, options) => {
    assert.ok(file.endsWith("powershell.exe"));
    assert.deepEqual(args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
    assert.equal(args.includes(path), false);
    assert.equal(options.env?.LocalContainerManagement__Credentials, path);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.equal(options.timeout, 15_000);
    assert.equal(options.maxBuffer, 64 * 1024);
    return { stdout: `\uFEFF${JSON.stringify(values)}` };
  });
  assert.deepEqual(result, values);
});

test("credential import never propagates decrypted secrets or child-process error output", async () => {
  const secret = "sensitive-decrypted-output-must-not-be-in-errors";
  await assert.rejects(loadSavedCredentials("credentials.clixml", {}, async () => {
    throw new Error(secret);
  }), (error: unknown) =>
    error instanceof Error && error.message.includes("Cannot load saved credentials") && !error.message.includes(secret));
  for (const stdout of [secret, JSON.stringify([{ name: secret, value: secret }])]) {
    await assert.rejects(loadSavedCredentials("credentials.clixml", {}, async () => ({ stdout })),
      (error: unknown) =>
        error instanceof Error && error.message.includes("Saved credentials must include") && !error.message.includes(secret));
  }
});
