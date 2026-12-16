import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { applyEdits, modify, parse } from "jsonc-parser";

export async function registerMcp(path: string, kind: "vscode" | "copilot", directory: string): Promise<void> {
  let original: string | undefined;
  try { original = await readFile(path, "utf8"); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const text = original ?? "{}";
  const errors: import("jsonc-parser").ParseError[] = [];
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true });
  const key = kind === "vscode" ? "servers" : "mcpServers";
  if (errors.length || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid MCP configuration at ${path}; refusing to overwrite it.`);
  }
  const servers: unknown = Reflect.get(parsed, key);
  if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers))) {
    throw new Error(`Invalid MCP configuration at ${path}; refusing to overwrite it.`);
  }
  const entry = {
    type: kind === "vscode" ? "stdio" : "local",
    command: join(directory, "node.exe"), args: [join(directory, "mcp.cjs")],
    env: { LCM__Settings: join(directory, "LocalContainerManagement.settings.json") },
    ...(kind === "copilot" ? { tools: ["*"] } : {})
  };
  const updated = applyEdits(text, modify(text, [key, "lcm"], entry, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" }
  }));
  if (updated === text) return;
  await mkdir(dirname(path), { recursive: true });
  if (original !== undefined) await copyFile(path, `${path}.lcm-backup-${Date.now()}`);
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, updated, { flag: "wx" });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}
