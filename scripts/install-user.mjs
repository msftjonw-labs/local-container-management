import { constants } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { applyEdits, modify, parse } from "jsonc-parser";
import lockfile from "proper-lockfile";
import { executableSettings } from "../src/management/executable-settings.ts";

const settingsName = "LocalContainerManagement.settings.json";
const binaries = ["LocalContainerManagement.exe", "LCMCredentials.exe", "node.exe", "mcp.cjs", "THIRD-PARTY-NOTICES.txt"];

async function optionalRead(path) {
  try { return await readFile(path, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; return undefined; }
}

async function writeAtomic(path, text) {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, text, { flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function registerMcp(path, kind, directory) {
  const original = await optionalRead(path);
  const text = original ?? "{}";
  const errors = [];
  const parsed = parse(text, errors, { allowTrailingComma: true });
  const key = kind === "vscode" ? "servers" : "mcpServers";
  if (errors.length || !parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      (parsed[key] !== undefined && (!parsed[key] || typeof parsed[key] !== "object" || Array.isArray(parsed[key])))) {
    throw new Error(`Invalid MCP configuration at ${path}; refusing to overwrite it.`);
  }
  const entry = {
    type: kind === "vscode" ? "stdio" : "local",
    command: join(directory, "node.exe"),
    args: [join(directory, "mcp.cjs")],
    env: { LCM__Settings: join(directory, settingsName) },
    ...(kind === "copilot" ? { tools: ["*"] } : {})
  };
  const updated = applyEdits(text, modify(text, [key, "lcm"], entry, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" }
  }));
  if (updated === text) return;
  await mkdir(dirname(path), { recursive: true });
  if (original !== undefined) await copyFile(path, `${path}.lcm-backup-${Date.now()}`);
  await writeAtomic(path, updated);
}

async function requireOffline(settings) {
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${settings.port}/healthz`, {
      redirect: "error", signal: AbortSignal.timeout(3000)
    });
  } catch (error) {
    if (error.cause?.code === "ECONNREFUSED") return;
    throw new Error("Cannot verify that LCM is offline. Allow the installer's loopback health check in your host/proxy policy and retry from a normal terminal with the backend stopped. No installation files were changed.", { cause: error });
  }
  await response.body?.cancel();
  throw new Error(`Port ${settings.port} is in use. Stop the LCM backend before installing; containers can remain running.`);
}

export async function installUser({ sourceDirectory, directory, sourceSettings, registrations = [] }) {
  const installedPath = join(directory, settingsName);
  const existing = await optionalRead(installedPath);
  const source = await executableSettings(existing === undefined ? sourceSettings : installedPath);
  await requireOffline(source);
  // Read every input before changing an installation; missing package files must fail early.
  const files = await Promise.all(binaries.map(async (name) => [name, await readFile(join(sourceDirectory, name))]));
  if (existing === undefined) {
    await readFile(source.configFile);
    await readFile(source.credentialsFile);
  }
  await mkdir(dirname(directory), { recursive: true });
  const release = await lockfile.lock(join(source.dataDirectory, "management.json"), { realpath: false });
  let stage;
  let preserveStage = false;
  try {
    stage = await mkdtemp(join(dirname(directory), ".lcm-install-"));
    for (const [name, content] of files) await writeFile(join(stage, name), content, { flag: "wx" });
    if (existing === undefined) {
      await copyFile(source.configFile, join(stage, "management.config.json"), constants.COPYFILE_EXCL);
      await copyFile(source.credentialsFile, join(stage, "credentials.clixml"), constants.COPYFILE_EXCL);
      await cp(source.dataDirectory, join(stage, "state"), {
        recursive: true, force: false, errorOnExist: true,
        filter: (path) => path !== join(source.dataDirectory, "management.json.lock")
      });
      await writeFile(join(stage, settingsName), JSON.stringify({
        port: source.port,
        configFile: join(directory, "management.config.json"),
        credentialsFile: join(directory, "credentials.clixml"),
        dataDirectory: join(directory, "state")
      }, null, 2) + "\n", { flag: "wx" });
      await rename(stage, directory);
    } else {
      for (const name of binaries) await copyFile(join(directory, name), join(stage, `${name}.backup`));
      const replaced = [];
      try {
        for (const name of binaries) {
          await rename(join(stage, name), join(directory, name));
          replaced.push(name);
        }
      } catch (error) {
        const failures = [];
        for (const name of replaced.reverse()) {
          try { await rename(join(stage, `${name}.backup`), join(directory, name)); }
          catch (restoreError) { failures.push(restoreError); }
        }
        if (failures.length) {
          preserveStage = true;
          throw new Error(`Installation rollback needs manual recovery; preserved previous binaries at ${stage}.`, {
            cause: new AggregateError([error, ...failures])
          });
        }
        throw error;
      }
    }
  } finally {
    try { if (stage && !preserveStage) await rm(stage, { recursive: true, force: true }); }
    finally { await release(); }
  }
  for (const registration of registrations) await registerMcp(registration.path, registration.kind, directory);
  return { directory, settingsPath: installedPath, registrations: registrations.map((entry) => entry.kind) };
}

async function main() {
  const { values } = parseArgs({ options: {
    "source-settings": { type: "string" },
    register: { type: "string", default: "both" }
  } });
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA || !process.env.APPDATA || !process.env.USERPROFILE) {
    throw new Error("Per-user installation requires Windows and LocalAppData, AppData and UserProfile.");
  }
  if (!["both", "vscode", "copilot", "none"].includes(values.register)) {
    throw new Error("--register must be both, vscode, copilot or none.");
  }
  const sourceDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..", "release");
  const registrations = [];
  if (["both", "vscode"].includes(values.register)) registrations.push({
    kind: "vscode", path: join(process.env.APPDATA, "Code", "User", "mcp.json")
  });
  if (["both", "copilot"].includes(values.register)) registrations.push({
    kind: "copilot", path: join(process.env.USERPROFILE, ".copilot", "mcp-config.json")
  });
  const result = await installUser({
    sourceDirectory,
    directory: join(process.env.LOCALAPPDATA, "LocalContainerManagement"),
    sourceSettings: resolve(values["source-settings"] ?? join(sourceDirectory, settingsName)),
    registrations
  });
  console.log(JSON.stringify(result, null, 2));
  console.log("Installed for the current Windows account. Restart/trust LCM in your MCP host. Host sandbox policies still apply.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error) => {
    console.error("LCM installation failed:", error.message);
    process.exitCode = 1;
  });
}
