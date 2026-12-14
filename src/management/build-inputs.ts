import { glob, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import ignore from "@balena/dockerignore";
import { Copy, DockerfileParser } from "dockerfile-ast";
import { z } from "zod";
import { ManagementError } from "./models.ts";

async function optionalText(file: string): Promise<string | undefined> {
  try { return await readFile(file, "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function readDockerfileIgnoreRules(directory: string, file: string): Promise<string> {
  return await optionalText(`${file}.dockerignore`) ?? await optionalText(join(directory, ".dockerignore")) ?? "";
}

export async function inspectDockerfileInputs(directory: string, file: string) {
  if ((await stat(file)).size > 1024 * 1024) throw new ManagementError(400, "invalid_dockerfile", "Dockerfile exceeds the 1 MiB inspection limit.");
  const dockerfile = DockerfileParser.parse(await readFile(file, "utf8"));
  const rules = await readDockerfileIgnoreRules(directory, file);
  const matcher = ignore.default().add(rules);
  const missing: string[] = [];
  const unresolved: string[] = [];
  for (const instruction of dockerfile.getInstructions()) {
    if (!(instruction instanceof Copy) && instruction.getKeyword() !== "ADD") continue;
    if (instruction instanceof Copy && (instruction.getFromFlag() || instruction.getHeredocs().length)) continue;
    // ADD and COPY share JSONInstruction; parse JSON from the lossless argument text.
    const content = instruction.getArgumentsContent() ?? "";
    let args: string[];
    if (content.startsWith("[")) {
      try { args = z.array(z.string()).parse(JSON.parse(content)); }
      catch (error) {
        if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
        unresolved.push(`Line ${instruction.getRange().start.line + 1}: BuildKit must validate the JSON source arguments.`);
        continue;
      }
    } else args = instruction.getArguments().map((argument) => argument.getValue());
    if (args.length < 2) {
      unresolved.push(`Line ${instruction.getRange().start.line + 1}: source and destination arguments could not be resolved.`);
      continue;
    }
    for (const source of args.slice(0, -1)) {
      if (/^(?:[a-z][a-z0-9+.-]*:\/\/|git@)/i.test(source)) {
        unresolved.push(`Line ${instruction.getRange().start.line + 1}: a remote source is checked only by BuildKit.`);
        continue;
      }
      if (source.includes("$") || source.startsWith("<<") || /^[a-z]:/i.test(source)) {
        unresolved.push(`Line ${instruction.getRange().start.line + 1}: variable or inline sources require BuildKit validation.`);
        continue;
      }
      const pattern = posix.normalize(`/${source.replaceAll("\\", "/")}`).slice(1) || ".";
      if (pattern === ".") continue;
      let available = false;
      let bounded = false;
      let visited = 0;
      for await (const match of glob(pattern, { cwd: directory })) {
        if (++visited > 10_000) { bounded = true; break; }
        const path = relative(directory, resolve(directory, match));
        if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) continue;
        if (!matcher.ignores(path.replaceAll("\\", "/"))) { available = true; break; }
        if ((await stat(join(directory, path))).isDirectory()) {
          for await (const child of glob(`${path.replaceAll("\\", "/")}/**/*`, { cwd: directory })) {
            if (++visited > 10_000) { bounded = true; break; }
            if (!matcher.ignores(child.replaceAll("\\", "/"))) { available = true; break; }
          }
        }
        if (available || bounded) break;
      }
      if (bounded) unresolved.push(`Input '${source}' needs BuildKit validation because its directory exceeds the inspection limit.`);
      else if (!available) missing.push(source);
    }
  }
  return {
    missing: [...new Set(missing)], unresolved: [...new Set(unresolved)],
    guidance: missing.length
      ? "These COPY/ADD inputs are missing or excluded by Docker ignore rules. Supply the artifacts or use a self-contained multi-stage Dockerfile. For supported source projects, explicitly choose dockerfileMode: generated; LCM will not replace existing build instructions silently."
      : "Local source checks do not execute builds or verify remote dependencies, compilers, or successful image export."
  };
}
