import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { adoptDeployment, buildProject, createDeployment, deleteImage, identifier, inspectProject, ManagementError, platform, publicError, target, targetRequest, testDefinition, updateDeployment } from "./models.ts";
import type { Operation } from "./models.ts";
import type { ManagementService } from "./service.ts";
import { dashboardAsset } from "./assets.ts";
import { DashboardSessions } from "./sessions.ts";
import { buildApiVersion, buildFeatures, lcmVersion } from "./capabilities.ts";

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "Content-Type": status >= 400 ? "application/problem+json" : "application/json" });
  response.end(JSON.stringify(value));
}

interface ActivityHooks {
  touch(): void;
  beginRequest(): () => void;
}

async function body(request: IncomingMessage): Promise<unknown> {
  if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new ManagementError(415, "unsupported_media_type", "Content-Type must be application/json.");
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > 16_384) {
      request.resume();
      throw new ManagementError(413, "body_too_large", "Request body must not exceed 16 KiB.");
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new ManagementError(400, "invalid_json", "A valid JSON body is required.");
    throw error;
  }
}

export function createManagementApi(
  service: ManagementService, apiKey: string, sessions = new DashboardSessions(),
  lifecycle?: (action: "restart" | "stop") => () => void,
  openBrowser?: () => Promise<void>,
  activity: ActivityHooks = { touch: () => undefined, beginRequest: () => () => undefined }
) {
  if (apiKey.trim().length < 32) throw new Error("Management API key must have at least 32 non-blank characters.");
  const expectedKey = createHash("sha256").update(apiKey).digest();
  const instanceId = randomUUID();
  const dashboardConnections = new Set<ServerResponse>();
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
    const endRequest = activity.beginRequest();
    let requestEnded = false;
    const finishRequest = () => {
      if (requestEnded) return;
      requestEnded = true;
      endRequest();
    };
    response.once("finish", finishRequest);
    response.once("close", finishRequest);
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    void handle(request, response).catch((error: unknown) => {
      if (error instanceof z.ZodError) {
        json(response, 400, { status: 400, code: "validation_failed", title: "Request validation failed.", errors: error.flatten() });
      } else {
        const problem = publicError(error);
        const status = error instanceof ManagementError ? error.status : 500;
        console.error(`Management request failed (${problem.code}).`);
        json(response, status, { status, code: problem.code, title: problem.message });
      }
    }).finally(finishRequest);
  });
  return Object.assign(server, {
    notifyLifecycle(action: "restart" | "stop") {
      for (const response of dashboardConnections) {
        response.end(`event: lifecycle\ndata: ${JSON.stringify({ action, instanceId })}\n\n`);
      }
      dashboardConnections.clear();
    }
  });

  function accepted(response: ServerResponse, operation: Operation): void {
    response.setHeader("Location", `/v1/operations/${operation.id}`);
    response.setHeader("Retry-After", "1");
    json(response, 202, operation);
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const authority = request.headers.host;
    if (!authority || !/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(authority)) {
      throw new ManagementError(403, "invalid_host", "Only loopback host names are allowed.");
    }
    const origin = request.headers.origin;
    const expectedOrigin = `http://${authority}`.toLowerCase();
    if (origin && origin.toLowerCase() !== expectedOrigin) {
      throw new ManagementError(403, "invalid_origin", "Cross-origin requests are not allowed.");
    }
    if (request.headers["sec-fetch-site"] === "cross-site") {
      throw new ManagementError(403, "cross_site_request", "Cross-site requests are not allowed.");
    }
    const url = new URL(request.url ?? "/", expectedOrigin);
    const path = url.pathname;
    const method = request.method;
    const assets: Record<string, { file: string; type: string }> = {
      "/": { file: "index.html", type: "text/html; charset=utf-8" },
      "/dashboard.js": { file: "dashboard.js", type: "text/javascript; charset=utf-8" },
      "/dashboard.css": { file: "dashboard.css", type: "text/css; charset=utf-8" }
    };
    const asset = Object.hasOwn(assets, path) ? assets[path] : undefined;
    if ((method === "GET" || method === "HEAD") && asset) {
      const content = await dashboardAsset(asset.file);
      response.writeHead(200, {
        "Content-Type": asset.type,
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        "Referrer-Policy": "no-referrer"
      });
      response.end(method === "HEAD" ? undefined : content);
      return;
    }
    if (method === "GET" && path === "/healthz") {
      json(response, 200, { status: "ok", service: "container-management" });
      return;
    }
    const requireOrigin = () => {
      if (!origin || origin.toLowerCase() !== expectedOrigin) {
        throw new ManagementError(403, "origin_required", "Dashboard session changes require a same-origin request.");
      }
    };
    if (method === "POST" && path === "/v1/session") {
      requireOrigin();
      z.strictObject({}).parse(Object.fromEntries(url.searchParams));
      const input = z.strictObject({ launchToken: z.string().regex(/^[a-f0-9]{64}$/) }).parse(await body(request));
      response.setHeader("Set-Cookie", sessions.exchange(input.launchToken));
      activity.touch();
      json(response, 200, { authenticated: true });
      return;
    }
    const keys = request.headersDistinct["x-api-key"];
    const key = keys?.length === 1 ? keys[0] : undefined;
    if (keys !== undefined) {
      if (!key || !timingSafeEqual(expectedKey, createHash("sha256").update(key).digest())) {
        throw new ManagementError(401, "unauthorized", "Exactly one valid X-Api-Key header is required.");
      }
    } else {
      if (!sessions.authenticated(request.headers.cookie)) {
        throw new ManagementError(401, "unauthorized", "A valid dashboard session or X-Api-Key header is required.");
      }
      if (method !== "GET" && method !== "HEAD") requireOrigin();
    }
    const heartbeat = method === "POST" && path === "/v1/heartbeat";
    if (!heartbeat && (key || path === "/v1/session" || (method !== "GET" && method !== "HEAD"))) {
      activity.touch();
    }
    const query = Object.fromEntries(url.searchParams);
    const dashboard = request.headersDistinct["x-lcm-dashboard"];
    if (dashboard && (dashboard.length !== 1 || !["auto", "never"].includes(dashboard[0]!))) {
      throw new ManagementError(400, "invalid_dashboard_policy", "X-LCM-Dashboard must be auto or never.");
    }
    const launchAfterOperation = key && dashboard?.[0] !== "never" ? openBrowser : undefined;
    if ([...url.searchParams.keys()].some((key) => url.searchParams.getAll(key).length > 1)) {
      throw new ManagementError(400, "duplicate_parameter", "Query parameters must not be repeated.");
    }
    if (heartbeat) {
      z.strictObject({}).parse(query);
      const input = z.strictObject({ active: z.boolean() }).parse(await body(request));
      if (input.active) activity.touch();
      json(response, 200, { received: true });
    } else if (method === "POST" && path === "/v1/browser") {
      if (!key) throw new ManagementError(403, "api_key_required", "Reopening the browser requires the management API key.");
      z.strictObject({}).parse(query);
      if (!openBrowser) throw new ManagementError(503, "browser_unavailable", "Browser launch is unavailable.");
      await openBrowser();
      json(response, 200, { opened: true });
    } else if (method === "POST" && (path === "/v1/backend/restart" || path === "/v1/backend/stop")) {
      requireOrigin();
      z.strictObject({}).parse(query);
      if (!lifecycle) throw new ManagementError(503, "lifecycle_unavailable", "Backend controls are unavailable.");
      const action = path.endsWith("/restart") ? "restart" : "stop";
      const start = lifecycle(action);
      response.once("finish", start);
      json(response, 202, { action, status: "accepted" });
    } else if (method === "GET" && path === "/v1/backend") {
      z.strictObject({}).parse(query);
      json(response, 200, { instanceId, version: lcmVersion, buildApiVersion, features: buildFeatures });
    } else if (method === "GET" && path === "/v1/backend/events") {
      z.strictObject({}).parse(query);
      response.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
      response.write(`retry: 1000\nevent: ready\ndata: ${JSON.stringify({ instanceId })}\n\n`);
      dashboardConnections.add(response);
      const keepAlive = setInterval(() => {
        if (!key && !sessions.authenticated(request.headers.cookie)) response.end();
        else response.write(": keep-alive\n\n");
      }, 15_000);
      response.once("close", () => {
        clearInterval(keepAlive);
        dashboardConnections.delete(response);
      });
    } else if (method === "GET" && path === "/v1/tests/environment") {
      const input = z.strictObject({ target: target.default("both") }).parse(query);
      json(response, 200, await service.tests.environmentChecks(input.target));
    } else if (method === "POST" && path === "/v1/tests/review") {
      z.strictObject({}).parse(query);
      json(response, 200, await service.tests.review(testDefinition.parse(await body(request))));
    } else if (method === "GET" && path === "/v1/tests/runs") {
      z.strictObject({}).parse(query);
      json(response, 200, await service.tests.list());
    } else if (method === "POST" && path === "/v1/tests/runs") {
      z.strictObject({}).parse(query);
      const input = z.strictObject({ reviewId: z.uuid() }).parse(await body(request));
      const run = await service.tests.submit(input.reviewId);
      response.setHeader("Location", `/v1/tests/runs/${run.id}`);
      json(response, 202, run);
    } else if (/^\/v1\/tests\/runs\/[^/]+(?:\/(?:cancel|cleanup|retry|report))?$/.test(path)) {
      const match = /^\/v1\/tests\/runs\/([^/]+)(?:\/(cancel|cleanup|retry|report))?$/.exec(path)!;
      const id = z.uuid().parse(match[1]);
      const action = match[2];
      z.strictObject({}).parse(query);
      if (method === "GET" && (!action || action === "report")) {
        if (action === "report") response.setHeader("Content-Disposition", `attachment; filename="lcm-test-${id}.json"`);
        json(response, 200, await service.tests.get(id));
      } else if (method === "POST" && (action === "cancel" || action === "cleanup")) {
        z.strictObject({}).parse(await body(request));
        json(response, 202, action === "cancel" ? await service.tests.cancel(id) : await service.tests.requestCleanup(id));
      } else if (method === "POST" && action === "retry") {
        const input = z.strictObject({ platform }).parse(await body(request));
        json(response, 200, await service.tests.retryReview(id, input.platform));
      } else throw new ManagementError(404, "not_found", "Test Center route does not exist.");
    } else if (method === "GET" && path === "/v1/build-environment") {
      const input = z.strictObject({ target: target.default("both") }).parse(query);
      json(response, 200, await service.buildEnvironment(input));
    } else if (method === "GET" && path === "/v1/session") {
      z.strictObject({}).parse(query);
      json(response, 200, { authenticated: true });
    } else if (method === "DELETE" && path === "/v1/session") {
      requireOrigin();
      z.strictObject({}).parse(query);
      response.setHeader("Set-Cookie", sessions.revoke(request.headers.cookie));
      json(response, 200, { authenticated: false });
    } else if (method === "GET" && path === "/v1/images") {
      const input = z.strictObject({ platform }).parse(query);
      json(response, 200, { images: await service.images(input.platform) });
    } else if (method === "GET" && path === "/v1/image-inventory") {
      const input = z.strictObject({ target: target.default("both") }).parse(query);
      json(response, 200, await service.imageInventory(input.target));
    } else if (method === "DELETE" && path === "/v1/images") {
      z.strictObject({}).parse(query);
      json(response, 200, await service.deleteImage(deleteImage.parse(await body(request))));
    } else if (method === "GET" && path === "/v1/profiles") {
      z.strictObject({}).parse(query);
      json(response, 200, await service.profiles());
    } else if (method === "POST" && path === "/v1/projects/inspect") {
      z.strictObject({}).parse(query);
      json(response, 200, await service.inspectProject(inspectProject.parse(await body(request))));
    } else if (method === "GET" && path === "/v1/builds") {
      z.strictObject({}).parse(query);
      json(response, 200, await service.builds());
    } else if (method === "POST" && path === "/v1/builds") {
      z.strictObject({}).parse(query);
      json(response, 202, await service.build(buildProject.parse(await body(request))));
    } else if (method === "GET" && path === "/v1/containers") {
      const input = z.strictObject({ target: target.default("both") }).parse(query);
      json(response, 200, { runtimes: await service.inventory(input.target) });
    } else if (method === "GET" && path === "/v1/deployments") {
      z.strictObject({}).parse(query);
      json(response, 200, await service.deployments());
    } else if (method === "POST" && path === "/v1/deployments/adopt") {
      z.strictObject({}).parse(query);
      json(response, 201, await service.adopt(adoptDeployment.parse(await body(request))));
    } else if (method === "POST" && path === "/v1/deployments") {
      z.strictObject({}).parse(query);
      accepted(response, await service.create(createDeployment.parse(await body(request)), launchAfterOperation));
    } else if (method === "GET" && path === "/v1/operations") {
      z.strictObject({}).parse(query);
      json(response, 200, await service.operations());
    } else if (method === "DELETE" && path === "/v1/operations") {
      z.strictObject({}).parse(query);
      json(response, 200, await service.clearHistory());
    } else {
      const operationMatch = /^\/v1\/operations\/([^/]+)$/.exec(path);
      const match = /^\/v1\/deployments\/([^/]+)(?:\/(containers|logs|start|stop|restart))?$/.exec(path);
      if (operationMatch?.[1] && method === "GET") {
        z.strictObject({}).parse(query);
        json(response, 200, await service.operation(z.uuid().parse(operationMatch[1])));
        return;
      }
      if (!match?.[1]) throw new ManagementError(404, "not_found", "Endpoint does not exist.");
      const id = identifier.parse(match[1]);
      const action = match[2];
      if (!action && method === "GET") {
        z.strictObject({}).parse(query);
        json(response, 200, await service.deployment(id));
      } else if (!action && method === "PATCH") {
        z.strictObject({}).parse(query);
        accepted(response, await service.update(id, updateDeployment.parse(await body(request)), launchAfterOperation));
      } else if (!action && method === "DELETE") {
        const input = z.strictObject({ target }).parse(query);
        accepted(response, await service.action(id, "delete", input.target));
      } else if (action === "containers" && method === "GET") {
        const input = z.strictObject({ target: target.default("both") }).parse(query);
        json(response, 200, { runtimes: await service.inventory(input.target, id) });
      } else if (action === "logs" && method === "GET") {
        const input = z.strictObject({
          platform, tail: z.coerce.number().int().min(1).max(1000).default(100)
        }).parse(query);
        json(response, 200, await service.logSnapshot(id, input.platform, input.tail));
      } else if ((action === "start" || action === "stop" || action === "restart") && method === "POST") {
        z.strictObject({}).parse(query);
        const input = targetRequest.parse(await body(request));
        accepted(response, await service.action(id, action, input.target, launchAfterOperation, input.expectedContainerId));
      } else {
        throw new ManagementError(404, "not_found", "Endpoint does not exist.");
      }
    }
  }
}
