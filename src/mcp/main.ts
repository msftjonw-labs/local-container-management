import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { LcmClient } from "./client.ts";
import { createAutoStartHandler, loadMcpSettings } from "./settings.ts";
import { createLcmMcpServer } from "./server.ts";

async function main(): Promise<void> {
  const settings = await loadMcpSettings();
  const server = createLcmMcpServer(new LcmClient(settings.config, fetch, createAutoStartHandler(settings)));
  await server.connect(new StdioServerTransport());
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "LCM MCP startup failed.");
  process.exitCode = 1;
});
