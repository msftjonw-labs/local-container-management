import { executeCli, formatCli } from "./commands.ts";

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
const args = process.argv.slice(2);
void executeCli(args, controller.signal).then(({ result, exitCode }) => {
  if (args.includes("--json")) console.log(JSON.stringify(result));
  else if (result.error) console.error(formatCli(result));
  else console.log(formatCli(result, { noTrunc: args.includes("--no-trunc") }));
  process.exitCode = exitCode;
});
