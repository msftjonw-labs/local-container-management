import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { parse } from "jsonc-parser";
import { installUser, registerMcp } from "../scripts/install-user.mjs";

test("user registration preserves JSONC comments and unrelated servers, uses absolute installed paths, and rejects invalid files", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lcm-registration-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "mcp.json");
  await writeFile(path, '{\n// keep this comment\n"servers":{"other":{"command":"other"}},\n"inputs":[],\n}');
  const installation = join(directory, "installed");
  await registerMcp(path, "vscode", installation);
  const text = await readFile(path, "utf8");
  assert.match(text, /keep this comment/);
  const config = parse(text);
  assert.deepEqual(config.servers.other, { command: "other" });
  assert.deepEqual(config.inputs, []);
  assert.equal(config.servers.lcm.command, join(installation, "node.exe"));
  assert.deepEqual(config.servers.lcm.args, [join(installation, "mcp.cjs")]);
  assert.equal(config.servers.lcm.env.LCM__Settings, join(installation, "LocalContainerManagement.settings.json"));
  await registerMcp(path, "vscode", installation);
  assert.equal(await readFile(path, "utf8"), text);
  const copilot = join(directory, "copilot.json");
  await registerMcp(copilot, "copilot", installation);
  assert.equal(JSON.parse(await readFile(copilot, "utf8")).mcpServers.lcm.type, "local");
  await writeFile(path, "{invalid");
  await assert.rejects(registerMcp(path, "vscode", installation), /refusing to overwrite/);
  assert.equal(await readFile(path, "utf8"), "{invalid");
});

test("per-user installation migrates state and encrypted credentials without repository references and preserves them on upgrade", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
  });
  const root = await mkdtemp(join(tmpdir(), "lcm-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceDirectory = join(root, "release");
  const directory = join(root, "installed");
  const state = join(root, "original-state");
  await mkdir(sourceDirectory);
  await mkdir(state);
  const binaries = ["LocalContainerManagement.exe", "LCMCredentials.exe", "node.exe", "mcp.cjs", "cli.cjs", "lcm.cmd", "THIRD-PARTY-NOTICES.txt"];
  for (const name of binaries) await writeFile(join(sourceDirectory, name), "package-v1");
  await writeFile(join(state, "management.json"), '{"deployments":["retained"]}');
  const config = join(root, "management.config.json");
  const credentialPath = join(root, "credentials.clixml");
  await writeFile(config, '{"profiles":{}}');
  await writeFile(credentialPath, "encrypted-not-a-secret");
  const port = 9091;
  const sourceSettings = join(sourceDirectory, "LocalContainerManagement.settings.json");
  await writeFile(sourceSettings, JSON.stringify({
    port, configFile: config, credentialsFile: credentialPath, dataDirectory: state
  }));
  await installUser({ sourceDirectory, directory, sourceSettings });
  const settings = JSON.parse(await readFile(join(directory, "LocalContainerManagement.settings.json"), "utf8"));
  for (const field of ["configFile", "credentialsFile", "dataDirectory"]) assert.equal(dirname(settings[field]), directory);
  assert.equal(await readFile(settings.credentialsFile, "utf8"), "encrypted-not-a-secret");
  assert.equal(await readFile(join(settings.dataDirectory, "management.json"), "utf8"), '{"deployments":["retained"]}');
  await writeFile(settings.configFile, '{"profiles":{"local":"keep"}}');
  await rm(join(directory, "cli.cjs"));
  await rm(join(directory, "lcm.cmd"));
  for (const name of binaries) await writeFile(join(sourceDirectory, name), "package-v2");
  await installUser({ sourceDirectory, directory, sourceSettings });
  assert.equal(await readFile(settings.configFile, "utf8"), '{"profiles":{"local":"keep"}}');
  assert.equal(await readFile(join(directory, "mcp.cjs"), "utf8"), "package-v2");
  assert.equal(await readFile(join(directory, "cli.cjs"), "utf8"), "package-v2");
  assert.equal(await readFile(join(directory, "lcm.cmd"), "utf8"), "package-v2");
  assert.equal(await readFile(credentialPath, "utf8"), "encrypted-not-a-secret");

  const failed = join(root, "incomplete");
  await rm(join(sourceDirectory, "mcp.cjs"));
  await assert.rejects(installUser({ sourceDirectory, directory: failed, sourceSettings }), { code: "ENOENT" });
  await assert.rejects(readFile(join(failed, "LocalContainerManagement.settings.json")), { code: "ENOENT" });
  fetch.mock.mockImplementation(async () => Response.json({ status: "ok" }));
  await assert.rejects(installUser({ sourceDirectory, directory, sourceSettings }), /Stop the LCM backend/);
});

test("native DPAPI helper reads existing PowerShell CLIXML without PowerShell at runtime and rejects unsafe XML", {
  skip: process.platform !== "win32"
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lcm-native-credentials-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const execute = promisify(execFile);
  const helper = join(directory, "LCMCredentials.exe");
  const compiler = join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  await execute(compiler, ["/nologo", "/target:exe", `/out:${helper}`,
    "/reference:System.Security.dll", "/reference:System.Xml.Linq.dll", "/reference:System.Runtime.Serialization.dll",
    resolve("scripts", "Credentials.cs")]);
  const path = join(directory, "credentials.clixml");
  const values = [
    { name: "Management__ApiKey", value: "test-key-not-a-real-secret-at-least-32-characters" },
    { name: "_x0041_", value: "quoted \" value \u00e9\nline" }
  ];
  const env = { ...process.env, LocalContainerManagement__Credentials: path, LCM_TEST_VALUES: JSON.stringify(values) };
  await execute(join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; $values=@(($env:LCM_TEST_VALUES | ConvertFrom-Json) | ForEach-Object { " +
    "[pscredential]::new($_.name, (ConvertTo-SecureString $_.value -AsPlainText -Force)) }); " +
    "$values | Export-Clixml -LiteralPath $env:LocalContainerManagement__Credentials"
  ], { env, windowsHide: true });
  const result = await execute(helper, [], { env, windowsHide: true });
  assert.deepEqual(JSON.parse(result.stdout), values);
  const copied = join(directory, "copied.clixml");
  await copyFile(path, copied);
  assert.deepEqual(JSON.parse((await execute(helper, [], {
    env: { ...env, LocalContainerManagement__Credentials: copied }, windowsHide: true
  })).stdout), values);
  await writeFile(path, '<!DOCTYPE Objs [<!ENTITY x SYSTEM "file:///C:/Windows/win.ini">]><Objs>&x;</Objs>');
  await assert.rejects(execute(helper, [], { env, windowsHide: true }), (error) =>
    error.code === 1 && error.stdout === "" && !error.stderr.includes(values[0].value));
});
