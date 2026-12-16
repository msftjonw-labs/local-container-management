import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { operation, projectBuild } from "../management/models.ts";
import type { Operation, ProjectBuild } from "../management/models.ts";
import { buildApiVersion } from "../management/capabilities.ts";

const settings = z.strictObject({
  baseUrl: z.string().default("http://127.0.0.1:9090").transform((value, context) => {
    let url: URL;
    try { url = new URL(value); }
    catch {
      context.addIssue({ code: "custom", message: "LCM URL must be an HTTP loopback origin." });
      return z.NEVER;
    }
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) ||
        url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      context.addIssue({ code: "custom", message: "LCM URL must be an HTTP loopback origin without credentials, path, query or fragment." });
      return z.NEVER;
    }
    return url.origin;
  }),
  apiKey: z.string().refine((value) => value.trim().length >= 32 && !/[\r\n]/.test(value),
    "LCM API key must have at least 32 non-blank characters and no newlines."),
  waitTimeoutMs: z.coerce.number().int().min(1000).max(7_200_000).default(50_000),
  pollIntervalMs: z.coerce.number().int().min(10).max(10_000).default(1000)
});
export type McpSettings = z.output<typeof settings>;
export type JobKind = "deployment" | "build";

export function readMcpSettings(env: NodeJS.ProcessEnv = process.env): McpSettings {
  const parsed = settings.safeParse({
    baseUrl: env.LCM__Url,
    apiKey: env.Management__ApiKey,
    waitTimeoutMs: env.LCM__WaitTimeoutMs,
    pollIntervalMs: env.LCM__PollIntervalMs
  });
  if (!parsed.success) {
    // Do not include rejected environment values (especially the credential) in diagnostics.
    throw new Error(`Invalid MCP configuration: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  }
  return parsed.data;
}

export class LcmClientError extends Error {
  readonly code: string;
  readonly job?: Operation | ProjectBuild;

  constructor(code: string, message: string, job?: Operation | ProjectBuild) {
    super(message);
    this.code = code;
    this.job = job;
  }
}

const problem = z.object({ code: z.string(), title: z.string() });

export class LcmClient {
  private readonly config: McpSettings;
  private readonly fetcher: typeof fetch;
  private readonly bootstrap?: () => Promise<void>;
  private readonly headers: Record<string, string>;

  constructor(config: McpSettings, fetcher: typeof fetch = fetch, bootstrap?: () => Promise<void>, headers: Record<string, string> = {}) {
    this.config = config;
    this.fetcher = fetcher;
    this.bootstrap = bootstrap;
    this.headers = headers;
  }

  private async send(path: string, signal: AbortSignal, method = "GET", body?: unknown): Promise<unknown> {
    const discovery = path.split("?")[0] === "/v1/build-environment" || path === "/v1/projects/inspect";
    const response = await this.fetcher(`${this.config.baseUrl}${path}`, {
      method,
      headers: { ...this.headers, "X-Api-Key": this.config.apiKey, "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(discovery ? 150_000 : 15_000)]),
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const value: unknown = await response.json();
    if (!response.ok) {
      const parsed = problem.safeParse(value);
      throw new LcmClientError(parsed.success ? parsed.data.code : "http_error",
        parsed.success ? parsed.data.title : `Management API returned HTTP ${response.status}.`);
    }
    return value;
  }

  async request(path: string, signal: AbortSignal, method = "GET", body?: unknown): Promise<unknown> {
    try {
      return await this.send(path, signal, method, body);
    } catch (error) {
      if (error instanceof LcmClientError) throw error;
      if (!signal.aborted && this.bootstrap) {
        try {
          await this.bootstrap();
          return await this.send(path, signal, method, body);
        } catch (bootstrapError) {
          if (bootstrapError instanceof LcmClientError) throw bootstrapError;
          if (bootstrapError instanceof Error) throw new LcmClientError("service_unavailable", bootstrapError.message);
          throw new LcmClientError("service_unavailable", "Management backend is unavailable.");
        }
      }
      const code = signal.aborted ? "cancelled" : "request_failed";
      throw new LcmClientError(code,
        `Management API request did not complete. Check the service, URL and credential.${method === "GET" ? "" :
          " The mutation may have been accepted; inspect deployment/build history before retrying."}`);
    }
  }

  async getJob(kind: JobKind, id: string, signal: AbortSignal): Promise<Operation | ProjectBuild> {
    if (kind === "deployment") {
      return operation.parse(await this.request(`/v1/operations/${encodeURIComponent(id)}`, signal));
    }
    const builds = projectBuild.array().parse(await this.request("/v1/builds", signal));
    const build = builds.find((entry) => entry.id === id);
    if (!build) throw new LcmClientError("build_not_found", "Build does not exist or its history was cleared.");
    return build;
  }

  async requireBuildCapabilities(signal: AbortSignal): Promise<void> {
    const backend = z.object({ buildApiVersion: z.number().int() }).safeParse(await this.request("/v1/backend", signal));
    if (!backend.success || backend.data.buildApiVersion !== buildApiVersion) {
      throw new LcmClientError("backend_upgrade_required",
        "The running LCM backend does not support this MCP build API. Update and relaunch LocalContainerManagement.exe, then restart the LCM MCP connection to refresh its tool schema. Do not invent builder names or retry with guessed settings.");
    }
  }

  async wait(kind: JobKind, initial: Operation | ProjectBuild, signal: AbortSignal): Promise<Operation | ProjectBuild> {
    let job = initial;
    const deadline = AbortSignal.timeout(this.config.waitTimeoutMs);
    const waiting = AbortSignal.any([signal, deadline]);
    try {
      while (job.status === "queued" || job.status === "running") {
        await delay(this.config.pollIntervalMs, undefined, { signal: waiting });
        job = await this.getJob(kind, job.id, waiting);
      }
      return job;
    } catch (error) {
      if (waiting.aborted) {
        throw new LcmClientError(signal.aborted ? "cancelled" : "wait_timeout",
          "Stopped waiting; the backend job is not cancelled. Use get_operation with this ID and kind to resume.", job);
      }
      if (error instanceof LcmClientError) throw new LcmClientError(error.code, error.message, job);
      throw error;
    }
  }
}
