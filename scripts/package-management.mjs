import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const version = "24.23.0";
const fuse = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

async function main() {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("Build LocalContainerManagement.exe on Windows x64.");
  }
  const { build } = await import("esbuild");
  const { inject } = await import("postject");
  const { NtExecutable, NtExecutableResource } = await import("resedit");
  const runtime = join(dirname(require.resolve("node/package.json")), "bin", "node.exe");
  const runtimeVersion = await execute(runtime, ["--version"], { timeout: 15_000 });
  assert.equal(runtimeVersion.stdout.trim(), `v${version}`, "The pinned Node runtime must be installed with npm ci.");
  const output = join(root, "release");
  await mkdir(output, { recursive: true });
  const work = await mkdtemp(join(tmpdir(), "local-container-management-build-"));
  try {
    const helper = join(work, "LCMCredentials.exe");
    const compiler = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    await execute(compiler, ["/nologo", "/target:exe", "/optimize+", `/out:${helper}`,
      "/reference:System.Security.dll", "/reference:System.Xml.Linq.dll", "/reference:System.Runtime.Serialization.dll",
      join(root, "scripts", "Credentials.cs")], { timeout: 30_000 });
    const mcp = await build({
      absWorkingDir: root, entryPoints: ["src/mcp/main.ts"], outfile: join(work, "mcp.cjs"),
      bundle: true, platform: "node", target: "node24", format: "cjs", metafile: true, legalComments: "eof",
      define: { "import.meta.url": "mcpModuleUrl" },
      banner: { js: 'const mcpModuleUrl = require("node:url").pathToFileURL(__filename).href;' }
    });
    const cli = await build({
      absWorkingDir: root, entryPoints: ["src/cli/main.ts"], outfile: join(work, "cli.cjs"),
      bundle: true, platform: "node", target: "node24", format: "cjs", metafile: true, legalComments: "eof",
      // jsonc-parser's UMD entry aliases require, leaving unbundled relative imports.
      mainFields: ["module", "main"],
      define: { "import.meta.url": "cliModuleUrl" },
      banner: { js: 'const cliModuleUrl = require("node:url").pathToFileURL(__filename).href;' }
    });
    const cliSmoke = await execute(runtime, [join(work, "cli.cjs"), "--version", "--json"], { timeout: 15_000 });
    assert.equal(JSON.parse(cliSmoke.stdout).schemaVersion, 1);
    const bundle = join(work, "management.cjs");
    const result = await build({
      absWorkingDir: root,
      entryPoints: ["src/management/executable.ts"],
      outfile: bundle, bundle: true, platform: "node", target: "node24",
      format: "cjs", metafile: true, legalComments: "eof",
      // SEA uses node:sea for assets. Keep import.meta.url valid in the bundled CJS fallback.
      define: { "import.meta.url": "managementModuleUrl" },
      banner: { js: 'const managementModuleUrl = require("node:url").pathToFileURL(__filename).href;' }
    });
    const blob = join(work, "management.blob");
    const assets = Object.fromEntries(["index.html", "dashboard.js", "dashboard.css"]
      .map((name) => [name, join(root, "public", "management", name)]));
    const seaConfig = join(work, "sea.json");
    await writeFile(seaConfig, JSON.stringify({
      main: bundle, output: blob, assets,
      disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false,
      execArgvExtension: "none"
    }));
    await execute(runtime, ["--experimental-sea-config", seaConfig], {
      cwd: root, timeout: 120_000, maxBuffer: 2 * 1024 * 1024
    });
    const candidate = join(work, "LocalContainerManagement.exe");
    // Resource rewriting drops Node's now-invalid Authenticode signature.
    const base = NtExecutable.from(await readFile(runtime), { ignoreCert: true });
    base.newHeader.optionalHeader.subsystem = 2;
    await writeFile(candidate, Buffer.from(base.generate()));
    await inject(candidate, "NODE_SEA_BLOB", await readFile(blob), { sentinelFuse: fuse });

    // Smoke-test embedded code/assets before adding the UAC manifest. This does not access runtimes.
    const smoke = await execute(candidate, ["--self-test"], { cwd: work, timeout: 30_000 });
    assert.deepEqual(JSON.parse(smoke.stdout.trim()), {
      status: "ok", node: `v${version}`, embeddedDashboard: true
    });
    const executable = NtExecutable.from(await readFile(candidate));
    const resources = NtExecutableResource.from(executable);
    resources.entries = resources.entries.filter((entry) => entry.type !== 24);
    resources.entries.push({
      type: 24, id: 1, lang: 1033, codepage: 65001,
      bin: new TextEncoder().encode(await readFile(join(root, "scripts", "LocalContainerManagement.manifest"), "utf8")).buffer
    });
    resources.outputResource(executable);
    const binary = Buffer.from(executable.generate());
    assert.equal(NtExecutable.from(binary).newHeader.optionalHeader.subsystem, 2, "The executable must use the Windows GUI subsystem.");
    const verifiedResources = NtExecutableResource.from(NtExecutable.from(binary));
    const manifest = verifiedResources.entries.find((entry) => entry.type === 24 && entry.id === 1);
    assert.ok(manifest);
    assert.match(Buffer.from(manifest.bin).toString("utf8"), /level="asInvoker"/);
    assert.ok(verifiedResources.entries.some((entry) => entry.type === 10 && entry.id === "NODE_SEA_BLOB"));
    assert.ok(binary.includes(Buffer.from(`${fuse}:1`)), "SEA activation fuse was lost.");

    const notices = await licenseNotices([...new Set([...Object.keys(result.metafile.inputs), ...Object.keys(mcp.metafile.inputs), ...Object.keys(cli.metafile.inputs)])], runtime);
    await writeFile(join(output, "THIRD-PARTY-NOTICES.txt"), notices);
    const settings = {
      port: 9091,
      configFile: join(root, "management.config.json"),
      dataDirectory: join(root, "data", "management-dashboard"),
      credentialsFile: join(root, "data", "local-container-management", "credentials.clixml")
    };
    const settingsPath = join(output, "LocalContainerManagement.settings.json");
    try {
      await writeFile(settingsPath, JSON.stringify(settings, null, 2), { flag: "wx" });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      console.info("Preserving existing external executable settings.");
    }
    await writeFile(join(output, "LocalContainerManagement.exe.tmp"), binary);
    await rename(join(output, "LocalContainerManagement.exe.tmp"), join(output, "LocalContainerManagement.exe"));
    await copyFile(helper, join(output, "LCMCredentials.exe"));
    await copyFile(join(work, "mcp.cjs"), join(output, "mcp.cjs"));
    await copyFile(join(work, "cli.cjs"), join(output, "cli.cjs"));
    await copyFile(join(root, "scripts", "lcm.cmd"), join(output, "lcm.cmd"));
    await copyFile(runtime, join(output, "node.exe"));
    const sha256 = createHash("sha256").update(binary).digest("hex");
    await writeFile(join(output, "LocalContainerManagement.exe.sha256"), `${sha256}  LocalContainerManagement.exe\n`);
    console.info(`Built ${join(output, "LocalContainerManagement.exe")} (${binary.length} bytes).`);
    console.info("Embedded dashboard smoke-test and asInvoker manifest verification passed.");
    console.info("The executable is unsigned and runs with the launching account's permissions.");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function licenseNotices(inputs, runtime) {
  const packageRoots = new Set();
  for (const input of inputs.filter((path) => path.replaceAll("\\", "/").includes("node_modules/"))) {
    const parts = relative(root, resolve(root, input)).split(/[\\/]/);
    const index = parts.lastIndexOf("node_modules");
    const name = parts[index + 1];
    if (!name) throw new Error(`Cannot identify bundled dependency: ${input}`);
    const end = index + (name.startsWith("@") ? 3 : 2);
    packageRoots.add(resolve(root, ...parts.slice(0, end)));
  }
  const notices = ["Local Container Management - bundled dependency licenses\n"];
  for (const directory of [...packageRoots].sort()) {
    const files = (await readdir(directory)).filter((name) => /^licen[cs]e(?:[.-].*)?$/i.test(name));
    if (!files.length) throw new Error(`Missing license notice for ${relative(root, directory)}.`);
    for (const file of files) notices.push(`\n--- ${relative(root, directory)} / ${file} ---\n${await readFile(join(directory, file), "utf8")}`);
  }
  // The npm runtime wrapper does not contain Node's complete bundled dependency notices.
  const response = await fetch(`https://raw.githubusercontent.com/nodejs/node/v${version}/LICENSE`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Could not retrieve Node.js license: HTTP ${response.status}`);
  const nodeLicense = await response.text();
  if (!nodeLicense.includes("Node.js") || !nodeLicense.includes("Copyright")) throw new Error("Invalid Node.js license response.");
  notices.push(`\n--- Node.js v${version} (${relative(root, runtime)}) ---\n${nodeLicense}`);
  return notices.join("\n");
}

void main().catch((error) => {
  console.error("Executable build failed:", error instanceof Error ? error.message : "Unknown build error.");
  process.exitCode = 1;
});
