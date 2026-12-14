import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ManagementError } from "./models.ts";
import type { Platform } from "./models.ts";

export async function readNodePackage(directory: string) {
  const file = join(directory, "package.json");
  if ((await stat(file)).size > 1024 * 1024) throw new ManagementError(400, "invalid_project", "package.json exceeds the 1 MiB inspection limit.");
  let value: unknown;
  try { value = JSON.parse(await readFile(file, "utf8")); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ManagementError(400, "invalid_project", "package.json could not be read as JSON.");
  }
  const info = z.object({
    dependencies: z.record(z.string(), z.unknown()).optional(),
    devDependencies: z.record(z.string(), z.unknown()).optional(),
    scripts: z.record(z.string(), z.string()).optional(),
    main: z.string().optional(),
    packageManager: z.string().optional()
  }).safeParse(value);
  if (!info.success) throw new ManagementError(400, "invalid_project", "package.json must contain a valid package object.");
  return info.data;
}

const windowsBase = "mcr.microsoft.com/windows/servercore:ltsc2022";
const windowsShell = 'SHELL ["cmd", "/S", "/C"]';
const windowsPowerShell = 'SHELL ["powershell", "-NoProfile", "-Command", "$ErrorActionPreference = \'Stop\'; $ProgressPreference = \'SilentlyContinue\';"]';
export const nodeEntrypoints = ["server.js", "index.js", "server.mjs", "index.mjs", "server.cjs", "index.cjs"];
export const pythonEntrypoints = ["main.py", "app.py", "__main__.py"];
type FileExists = (path: string) => Promise<boolean>;

async function filenames(directory: string): Promise<string[]> {
  try { return await readdir(directory); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

function singleEntry(entries: string[], description: string): string {
  if (entries.length !== 1) throw new ManagementError(400, "dockerfile_required",
    `Automatic Dockerfiles require ${description}. Provide a Dockerfile for this layout.`);
  return entries[0]!;
}

function buildPath(path: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(path)) throw new ManagementError(400, "dockerfile_required",
    "Automatic build entry paths may contain only letters, numbers, dots, underscores, hyphens and directory separators. Provide a Dockerfile for other paths.");
  return JSON.stringify(path);
}

function baseImage(platform: Platform, linux: string, windows: string): string[] {
  return platform === "linux" ? [`FROM ${linux}`] : ["# escape=`", `FROM ${windows}`, windowsShell];
}

function appContext(platform: Platform): string[] {
  return [platform === "linux" ? "WORKDIR /app" : "WORKDIR C:/app", "COPY . ."];
}

function nativeCommand(platform: Platform): string {
  return `CMD ${JSON.stringify([platform === "linux" ? "/lcm-app" : "C:\\lcm-app.exe"])}`;
}

function rustDockerfile(platform: Platform): string[] {
  if (platform === "linux") return [
    "FROM rust:1-bookworm",
    "RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev && rm -rf /var/lib/apt/lists/*",
    "WORKDIR /app",
    "COPY . .",
    "RUN cargo build --release --bins && find target/release -maxdepth 1 -type f -executable > /tmp/lcm-binaries && " +
      '(test "$(wc -l < /tmp/lcm-binaries)" -eq 1 || (echo "LCM requires one Rust binary; provide a Dockerfile for multi-binary projects." >&2; exit 1)) && ' +
      'cp "$(cat /tmp/lcm-binaries)" /app/lcm-app',
    'CMD ["/app/lcm-app"]'
  ];
  const install = [
    "$ErrorActionPreference = 'Stop'",
    "$installer = Start-Process -FilePath C:/vs_buildtools.exe -ArgumentList '--quiet --wait --norestart --nocache --installPath C:/BuildTools --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended --remove Microsoft.VisualStudio.Component.Windows10SDK.10240 --remove Microsoft.VisualStudio.Component.Windows10SDK.10586 --remove Microsoft.VisualStudio.Component.Windows10SDK.14393 --remove Microsoft.VisualStudio.Component.Windows81SDK' -PassThru",
    "try {",
    "if (-not $installer.WaitForExit(1200000)) { Stop-Process -Id $installer.Id -Force; throw 'Build Tools installation exceeded 20 minutes' }",
    "$installer.WaitForExit()",
    "$installer.Refresh()",
    "$code = $installer.ExitCode",
    "if ($null -eq $code -or $code -notin @(0, 3010)) { throw ('Build Tools launcher failed: ' + $code) }",
    "$required = @('C:/BuildTools/VC/Auxiliary/Build/vcvars64.bat', 'C:/BuildTools/VC/Tools/MSVC/*/bin/Hostx64/x64/cl.exe', 'C:/BuildTools/VC/Tools/MSVC/*/bin/Hostx64/x64/link.exe', 'C:/Program Files (x86)/Windows Kits/10/Lib/*/um/x64/kernel32.lib')",
    "foreach ($path in $required) { if (-not (Test-Path -Path $path)) { throw ('Build Tools installation incomplete; missing ' + $path + '. A successful launcher exit does not prove installation succeeded.') } }",
    "} finally {",
    "$roots = @($env:TEMP, 'C:/Windows/Temp') | Select-Object -Unique",
    "$logs = @(foreach ($root in $roots) { if (Test-Path -LiteralPath $root) { Get-ChildItem -LiteralPath $root -File -Filter dd_* | Where-Object { $_.Name -match '(bootstrapper|decompression|setup.*errors).*\\.(log|txt)$' } } })",
    "$logs | Sort-Object LastWriteTime -Descending | Select-Object -First 4 | ForEach-Object { Write-Output ('Installer log: ' + $_.Name); Get-Content -LiteralPath $_.FullName -Tail 60 }",
    "}"
  ].join("\n");
  return [
    "# escape=`",
    "FROM mcr.microsoft.com/dotnet/framework/runtime:4.8-windowsservercore-ltsc2022 AS build",
    windowsShell,
    "RUN curl -fSL https://aka.ms/vs/17/release/vs_buildtools.exe -o C:\\vs_buildtools.exe",
    `RUN powershell -NoProfile -EncodedCommand ${Buffer.from(install, "utf16le").toString("base64")}`,
    "RUN del C:\\vs_buildtools.exe",
    "ENV CARGO_HOME=C:\\cargo RUSTUP_HOME=C:\\rustup",
    'ENV RUSTFLAGS="-C target-feature=+crt-static"',
    "RUN C:\\Windows\\System32\\curl.exe -fSL https://win.rustup.rs/x86_64 -o C:\\rustup-init.exe && " +
      "C:\\rustup-init.exe -y --profile minimal --default-host x86_64-pc-windows-msvc --default-toolchain stable --no-modify-path && del C:\\rustup-init.exe",
    "WORKDIR C:/app",
    "COPY . .",
    'RUN set "PATH=C:\\cargo\\bin;%PATH%" && call C:\\BuildTools\\VC\\Auxiliary\\Build\\vcvars64.bat && cargo build --release --bins',
    'RUN powershell -NoProfile -Command "$ErrorActionPreference = \'Stop\'; ' +
      '$bins = @(Get-ChildItem C:/app/target/release -Filter *.exe -File); ' +
      'if ($bins.Count -ne 1) { throw \'LCM requires one Rust binary; provide a Dockerfile for multi-binary projects.\' }; ' +
      'Copy-Item -LiteralPath $bins[0].FullName -Destination C:/app/lcm-app.exe"',
    "FROM mcr.microsoft.com/windows/nanoserver:ltsc2022",
    "WORKDIR C:/app",
    "COPY --from=build C:/app/lcm-app.exe C:/app/lcm-app.exe",
    "USER ContainerUser",
    'CMD ["C:\\\\app\\\\lcm-app.exe"]'
  ];
}

async function pythonDockerfile(directory: string, platform: Platform, exists: FileExists): Promise<string[]> {
  const entries: string[] = [];
  for (const name of pythonEntrypoints) if (await exists(join(directory, name))) entries.push(name);
  const entry = singleEntry(entries, "exactly one runnable main.py, app.py or __main__.py at the project root");
  const lines = [
    ...baseImage(platform, "python:3.13-bookworm", "python:3.13-windowsservercore-ltsc2022"),
    "ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1",
    ...appContext(platform)
  ];
  if (await exists(join(directory, "requirements.txt"))) lines.push("RUN python -m pip install --no-cache-dir -r requirements.txt");
  else if (await exists(join(directory, "pyproject.toml")) || await exists(join(directory, "setup.py"))) {
    lines.push("RUN python -m pip install --no-cache-dir .");
  }
  lines.push(`CMD ${JSON.stringify(["python", "-u", entry === "__main__.py" ? "." : entry])}`);
  return lines;
}

async function goDockerfile(directory: string, platform: Platform, exists: FileExists): Promise<string[]> {
  const entries: string[] = [];
  if (await exists(join(directory, "main.go"))) entries.push(".");
  if (await exists(join(directory, "cmd", "main.go"))) entries.push("./cmd");
  for (const name of await filenames(join(directory, "cmd"))) {
    if ((await stat(join(directory, "cmd", name))).isDirectory() &&
        await exists(join(directory, "cmd", name, "main.go"))) entries.push(`./cmd/${name}`);
  }
  const entry = singleEntry(entries, "one main.go at the root, under cmd, or under a single cmd/<app> directory");
  return [
    ...baseImage(platform, "golang:1-bookworm", "golang:1-windowsservercore-ltsc2022"),
    ...appContext(platform),
    `RUN go build -o ${platform === "linux" ? "/lcm-app" : "C:/lcm-app.exe"} ${buildPath(entry)}`,
    nativeCommand(platform)
  ];
}

async function dartDockerfile(directory: string, platform: Platform, exists: FileExists): Promise<string[]> {
  const entries: string[] = [];
  if (await exists(join(directory, "main.dart"))) entries.push("main.dart");
  for (const name of await filenames(join(directory, "bin"))) {
    if (name.endsWith(".dart") && await exists(join(directory, "bin", name))) entries.push(`bin/${name}`);
  }
  const entry = singleEntry(entries, "one main.dart at the root or one executable Dart file under bin");
  const lines = platform === "linux" ? ["FROM dart:stable-sdk"] : [
    "# escape=`",
    `FROM ${windowsBase}`,
    windowsPowerShell,
    "RUN $url = 'https://storage.googleapis.com/dart-archive/channels/stable/release/latest/sdk/dartsdk-windows-x64-release.zip'; " +
      "$hash = ((Invoke-WebRequest -UseBasicParsing ($url + '.sha256sum')).Content.Trim() -split '\\s+')[0]; " +
      "Invoke-WebRequest -UseBasicParsing $url -OutFile C:/dart.zip; " +
      "if ((Get-FileHash C:/dart.zip -Algorithm SHA256).Hash -ne $hash) { throw 'Dart SDK checksum mismatch' }; " +
      "Expand-Archive C:/dart.zip C:/; Remove-Item C:/dart.zip",
    windowsShell,
    'ENV PATH="C:\\dart-sdk\\bin;${PATH}"'
  ];
  lines.push(...appContext(platform));
  if (await exists(join(directory, "pubspec.yaml"))) lines.push("RUN dart pub get");
  lines.push(`RUN dart compile exe ${buildPath(entry)} -o ${platform === "linux" ? "/lcm-app" : "C:/lcm-app.exe"}`, nativeCommand(platform));
  return lines;
}

async function kotlinDockerfile(directory: string, platform: Platform, exists: FileExists): Promise<string[]> {
  const wrapper = await exists(join(directory, platform === "linux" ? "gradlew" : "gradlew.bat"));
  const lines = platform === "linux" ? ["FROM gradle:jdk21", "USER root"] : [
    "# escape=`",
    "FROM eclipse-temurin:21-jdk-windowsservercore-ltsc2022",
    windowsPowerShell
  ];
  if (platform === "windows") {
    if (!wrapper) lines.push(
      "RUN $release = Invoke-RestMethod 'https://services.gradle.org/versions/current'; " +
        "Invoke-WebRequest -UseBasicParsing $release.downloadUrl -OutFile C:/gradle.zip; " +
        "$hash = (Invoke-WebRequest -UseBasicParsing $release.checksumUrl).Content.Trim(); " +
        "if ((Get-FileHash C:/gradle.zip -Algorithm SHA256).Hash -ne $hash) { throw 'Gradle checksum mismatch' }; " +
        "Expand-Archive C:/gradle.zip C:/gradle-dist; Move-Item C:/gradle-dist/* C:/gradle; Remove-Item C:/gradle.zip",
      'ENV PATH="C:\\gradle\\bin;${PATH}"'
    );
    lines.push(windowsShell);
  }
  lines.push(...appContext(platform),
    `RUN ${wrapper ? platform === "linux" ? "sh ./gradlew" : "gradlew.bat" : "gradle"} --no-daemon installDist`);
  if (platform === "linux") lines.push(
    'RUN set -- build/install/*; (test "$#" -eq 1 && test -d "$1" || (echo "LCM requires one Gradle application distribution." >&2; exit 1)) && ' +
      'cp -a "$1" /lcm-dist && find /lcm-dist/bin -maxdepth 1 -type f ! -name "*.bat" > /tmp/lcm-launchers && ' +
      '(test "$(wc -l < /tmp/lcm-launchers)" -eq 1 || (echo "LCM requires one Gradle application launcher." >&2; exit 1)) && ' +
      'launcher="$(cat /tmp/lcm-launchers)" && if [ "$launcher" != /lcm-dist/bin/lcm-start ]; then cp "$launcher" /lcm-dist/bin/lcm-start; fi',
    'CMD ["sh", "/lcm-dist/bin/lcm-start"]'
  );
  else lines.push(
    'RUN powershell -NoProfile -Command "$ErrorActionPreference = \'Stop\'; ' +
      '$dirs = @(Get-ChildItem C:/app/build/install -Directory); ' +
      'if ($dirs.Count -ne 1) { throw \'LCM requires one Gradle application distribution\' }; ' +
      'Copy-Item -LiteralPath $dirs[0].FullName -Destination C:/lcm-dist -Recurse; ' +
      '$launchers = @(Get-ChildItem C:/lcm-dist/bin -Filter *.bat -File); ' +
      'if ($launchers.Count -ne 1) { throw \'LCM requires one Gradle application launcher\' }; ' +
      'if ($launchers[0].FullName -ne \'C:\\lcm-dist\\bin\\lcm-start.bat\') { ' +
      'Copy-Item -LiteralPath $launchers[0].FullName -Destination C:/lcm-dist/bin/lcm-start.bat }"',
    'CMD ["cmd", "/S", "/C", "C:\\\\lcm-dist\\\\bin\\\\lcm-start.bat"]'
  );
  return lines;
}

async function csharpDockerfile(directory: string, platform: Platform): Promise<string[]> {
  const project = singleEntry((await filenames(directory)).filter((name) => name.endsWith(".csproj")), "exactly one root C# project file (.csproj)");
  const lines = [
    ...baseImage(platform, "mcr.microsoft.com/dotnet/sdk:10.0", "mcr.microsoft.com/dotnet/sdk:10.0-windowsservercore-ltsc2022"),
    ...appContext(platform),
    `RUN dotnet publish ${buildPath(`./${project}`)} --configuration Release --output ${platform === "linux" ? "/lcm-out" : "C:/lcm-out"} ` +
      `--runtime ${platform === "linux" ? "linux-x64" : "win-x64"} --self-contained true -p:UseAppHost=true`
  ];
  if (platform === "linux") lines.push(
    'RUN find /lcm-out -maxdepth 1 -name "*.runtimeconfig.json" > /tmp/lcm-apps && ' +
      '(test "$(wc -l < /tmp/lcm-apps)" -eq 1 || (echo "LCM requires one executable C# application." >&2; exit 1)) && ' +
      'config="$(cat /tmp/lcm-apps)" && app="${config%.runtimeconfig.json}" && ' +
      'if [ "$app" != /lcm-out/lcm-app ]; then cp "$app" /lcm-out/lcm-app; fi',
    'CMD ["/lcm-out/lcm-app"]'
  );
  else lines.push(
    'RUN powershell -NoProfile -Command "$ErrorActionPreference = \'Stop\'; ' +
      '$configs = @(Get-ChildItem C:/lcm-out -Filter *.runtimeconfig.json -File); ' +
      'if ($configs.Count -ne 1) { throw \'LCM requires one executable C# application\' }; ' +
      '$app = $configs[0].FullName -replace \'\\.runtimeconfig\\.json$\', \'.exe\'; ' +
      'if ($app -ne \'C:\\lcm-out\\lcm-app.exe\') { Copy-Item -LiteralPath $app -Destination C:/lcm-out/lcm-app.exe }"',
    'CMD ["C:\\\\lcm-out\\\\lcm-app.exe"]'
  );
  return lines;
}

export async function generateDockerfile(
  directory: string, platform: Platform, languages: string[],
  exists: FileExists, containerPort?: number
): Promise<string> {
  const rust = languages.includes("Rust");
  const node = languages.some((language) => language === "TypeScript" || language === "JavaScript / Node.js");
  if (languages.length !== 1) throw new ManagementError(400, "dockerfile_required",
    "Cannot infer a single application. Provide an OS-specific Dockerfile for mixed-language projects.");
  let lines: string[];
  if (rust) {
    lines = rustDockerfile(platform);
  } else if (node) {
    const packaged = await exists(join(directory, "package.json"));
    const info = packaged ? await readNodePackage(directory) : undefined;
    if ((info?.packageManager && !info.packageManager.startsWith("npm@")) ||
        await exists(join(directory, "yarn.lock")) || await exists(join(directory, "pnpm-lock.yaml"))) {
      throw new ManagementError(400, "dockerfile_required", "Automatic Node.js Dockerfiles use npm. Provide a Dockerfile for other package managers.");
    }
    let command: string[];
    if (info?.scripts?.start) command = platform === "windows" ? ["cmd", "/S", "/C", "npm start"] : ["npm", "start"];
    else {
      let main = info?.main;
      if (!main) for (const name of nodeEntrypoints) {
        if (await exists(join(directory, name))) { main = name; break; }
      }
      if (!main || !/\.(cjs|mjs|js)$/.test(main) || /[\r\n]/.test(main)) {
        throw new ManagementError(400, "dockerfile_required", "Cannot infer the Node.js startup command. Add an npm start script or provide a Dockerfile.");
      }
      command = ["node", main];
    }
    lines = platform === "linux" ? ["FROM node:24-bookworm"] : [
      "# escape=`",
      `FROM ${windowsBase}`,
      windowsPowerShell,
      "RUN $base = 'https://nodejs.org/dist/latest-v24.x/'; " +
        "$sums = (Invoke-WebRequest -UseBasicParsing ($base + 'SHASUMS256.txt')).Content; " +
        "$entry = @($sums -split \"`n\" | Where-Object { $_ -match '^[a-f0-9]{64}\\s+node-v24\\.[0-9]+\\.[0-9]+-win-x64\\.zip\\s*$' }); " +
        "if ($entry.Count -ne 1) { throw 'Cannot resolve Node.js 24 Windows archive' }; " +
        "$parts = $entry[0].Trim() -split '\\s+'; " +
        "Invoke-WebRequest -UseBasicParsing ($base + $parts[1]) -OutFile C:/node.zip; " +
        "if ((Get-FileHash C:/node.zip -Algorithm SHA256).Hash -ne $parts[0]) { throw 'Node.js archive checksum mismatch' }; " +
        "Expand-Archive C:/node.zip C:/node-dist; Move-Item C:/node-dist/* C:/nodejs; Remove-Item C:/node.zip",
      windowsShell,
      'ENV PATH="C:\\nodejs;${PATH}"'
    ];
    lines.push(...appContext(platform));
    if (packaged) lines.push(
      await exists(join(directory, "package-lock.json")) || await exists(join(directory, "npm-shrinkwrap.json")) ? "RUN npm ci" : "RUN npm install",
      "RUN npm run build --if-present"
    );
    lines.push(`CMD ${JSON.stringify(command)}`);
  } else if (languages[0] === "Python") {
    lines = await pythonDockerfile(directory, platform, exists);
  } else if (languages[0] === "Go") {
    lines = await goDockerfile(directory, platform, exists);
  } else if (languages[0] === "Dart") {
    lines = await dartDockerfile(directory, platform, exists);
  } else if (languages[0] === "Kotlin") {
    lines = await kotlinDockerfile(directory, platform, exists);
  } else if (languages[0] === "C#") {
    lines = await csharpDockerfile(directory, platform);
  } else {
    throw new ManagementError(400, "dockerfile_required",
      "Cannot infer a supported application. Automatic Dockerfiles support Rust, JavaScript/TypeScript, Kotlin, Dart, Python, Go and C# CLI/server apps. Provide an OS-specific Dockerfile for other projects.");
  }
  if (containerPort) lines.splice(lines.length - 1, 0, `EXPOSE ${containerPort}`);
  return `${lines.join("\n")}\n`;
}

export function generatedIgnoreRules(languages: string[]): string {
  const rules = ["**/.git", "**/node_modules", "**/target", "**/.env", "**/.env.*", "**/*.pem", "**/*.key"];
  if (languages.includes("Python")) rules.push("**/.venv", "**/venv", "**/__pycache__", "**/*.pyc", "**/.pytest_cache");
  if (languages.includes("Kotlin")) rules.push("**/.gradle", "**/build");
  if (languages.includes("Dart")) rules.push("**/.dart_tool", "**/build");
  if (languages.includes("C#")) rules.push("**/bin", "**/obj");
  return rules.join("\n");
}
