import { z } from "zod";

export const platform = z.enum(["linux", "windows"]);
export type Platform = z.infer<typeof platform>;
export const target = z.enum(["linux", "windows", "both"]);
export type Target = z.infer<typeof target>;
export const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const port = z.number().int().min(1024).max(65535);
const image = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,255}$/);
export const runtimeImageId = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const deleteImage = z.strictObject({
  platform,
  image: image.refine((value) => /^(?:sha256:)?[a-f0-9]{64}$/.test(value) ||
    (!/^(?:sha256:)?[a-f0-9]+$/.test(value) && !value.startsWith("sha256:") &&
      (value.includes("@") || value.slice(value.lastIndexOf("/") + 1).includes(":"))),
    "Use a full image ID or exact image reference including its tag/digest.")
});
export type DeleteImage = z.infer<typeof deleteImage>;
const variable = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const builderName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const runtimeProfile = z.strictObject({
  image,
  containerPort: z.number().int().min(1).max(65535).default(8080),
  healthPath: z.string().regex(/^\/[a-zA-Z0-9/_-]*$/).default("/healthz"),
  environment: z.record(variable, variable).default({})
});
const customImage = z.strictObject({
  image: image.refine((value) => !value.includes("://"), "Use a registry image reference, not a URL."),
  pull: z.boolean().default(false),
  containerPort: z.number().int().min(1).max(65535).optional(),
  environment: z.record(variable, z.string().max(4096).refine((value) => !value.includes("\0")))
    .refine((value) => Object.keys(value).length <= 32, "At most 32 environment variables are allowed.").default({})
});
export const configuration = z.strictObject({
  namespace: identifier.default("cross-platform-api"),
  windowsDockerContext: builderName.default("default"),
  linuxDockerDistribution: builderName.default("Ubuntu"),
  wslcSession: identifier.optional(),
  commandTimeoutMs: z.number().int().min(1000).max(600_000).default(120_000),
  healthTimeoutMs: z.number().int().min(1000).max(120_000).default(30_000),
  buildTimeoutMs: z.number().int().min(1000).max(7_200_000).default(1_800_000),
  builders: z.strictObject({ linux: builderName.optional(), windows: builderName.optional() }).default({}),
  profiles: z.record(identifier, z.strictObject({
    description: z.string().max(500).default(""),
    linux: runtimeProfile.extend({ hostPort: port.default(18080) }).optional(),
    windows: runtimeProfile.optional()
  }).refine((value) => value.linux || value.windows, "A profile must support at least one platform.")).default({})
});
export type Configuration = z.infer<typeof configuration>;
export type RuntimeProfile = z.infer<typeof runtimeProfile>;

export const createDeployment = z.strictObject({
  id: identifier,
  profile: identifier,
  target,
  linuxHostPort: port.optional()
});
export const updateDeployment = z.strictObject({
  target,
  profile: identifier.optional(),
  linuxHostPort: port.optional()
}).refine((value) => value.profile !== undefined || value.linuxHostPort !== undefined,
  "Specify a profile or linuxHostPort.");
export const targetRequest = z.strictObject({
  target, expectedContainerId: z.string().regex(/^[a-f0-9]{64}$/).optional()
}).refine((value) => value.expectedContainerId === undefined || value.target !== "both",
  "An expected container identity requires a single platform.");
export type CreateDeployment = z.infer<typeof createDeployment>;
export type UpdateDeployment = z.infer<typeof updateDeployment>;
export const adoptDeployment = z.strictObject({
  id: identifier,
  platform,
  containerId: z.string().regex(/^[a-f0-9]{64}$/)
});
export type AdoptDeployment = z.infer<typeof adoptDeployment>;
export type Action = "create" | "update" | "delete" | "start" | "stop" | "restart";

export const instance = z.strictObject({
  adopted: z.strictObject({ id: z.string().regex(/^[a-f0-9]{64}$/), name: z.string().min(1).max(255) }).optional(),
  runtimeOptions: z.strictObject({
    publish: z.array(z.strictObject({
      hostIp: z.union([z.ipv4(), z.literal("")]),
      hostPort: z.number().int().min(1).max(65535),
      containerPort: z.number().int().min(1).max(65535)
    })),
    restart: z.enum(["no", "always", "unless-stopped", "on-failure"]),
    maximumRetryCount: z.number().int().min(0)
  }).optional(),
  windowsDockerContext: builderName.optional(),
  profile: identifier.optional(),
  catalogId: identifier.optional(),
  custom: customImage.extend({ resolvedImage: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional() }).optional(),
  hostPort: port.optional()
}).refine((value) => (value.profile === undefined) !== (value.custom === undefined),
  "An instance requires either a profile or custom image.");
export type Instance = z.infer<typeof instance>;
export const deployment = z.strictObject({
  id: identifier,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  instances: z.strictObject({ linux: instance.optional(), windows: instance.optional() })
});
export type Deployment = z.infer<typeof deployment>;
const operationResult = z.strictObject({
  platform,
  status: z.enum(["pending", "succeeded", "failed", "interrupted"]),
  url: z.string().url().optional(),
  error: z.strictObject({ code: z.string(), message: z.string() }).optional()
});
export const operation = z.strictObject({
  id: z.uuid(),
  deploymentId: identifier,
  action: z.enum(["create", "update", "delete", "start", "stop", "restart"]),
  target,
  expectedContainerId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  status: z.enum(["queued", "running", "succeeded", "partial", "failed", "interrupted"]),
  createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(),
  results: z.array(operationResult)
});
export type Operation = z.infer<typeof operation>;
const importedSettings = customImage.extend({ resolvedImage: z.string().regex(/^sha256:[a-f0-9]{64}$/) });
export const importedImage = z.strictObject({
  description: z.string().max(500),
  linux: importedSettings.optional(),
  windows: importedSettings.optional()
}).refine((value) => value.linux || value.windows, "An imported image must support a platform.");
export type ImportedImage = z.infer<typeof importedImage>;
const buildSettings = z.strictObject({
  builder: builderName.optional(),
  dockerfile: z.string().trim().min(1).max(1024).optional(),
  dockerfileMode: z.enum(["auto", "existing", "generated"]).optional(),
  containerPort: z.number().int().min(1).max(65535).optional()
}).refine((value) => value.dockerfileMode !== "generated" || value.dockerfile === undefined,
  "Do not provide a Dockerfile path when dockerfileMode is generated.");
export const inspectProject = z.strictObject({
  projectDirectory: z.string().trim().min(1).max(4096),
  target: target.optional(),
  linux: buildSettings.optional(), windows: buildSettings.optional()
}).superRefine((value, context) => {
  for (const os of ["linux", "windows"] as const) {
    if (value.target && value.target !== "both" && value.target !== os && value[os] !== undefined) {
      context.addIssue({ code: "custom", message: `Provide ${os} build settings only when selected.` });
    }
  }
});
export type InspectProject = z.infer<typeof inspectProject>;
export const buildProject = inspectProject.safeExtend({ id: identifier, target });
export type BuildProject = z.infer<typeof buildProject>;
export const buildDiagnostic = z.strictObject({
  phase: z.enum(["builder", "build-export", "import", "validation"]),
  command: z.string().max(100),
  builder: builderName.optional(),
  timestamp: z.iso.datetime(),
  durationMs: z.number().int().nonnegative(),
  outcome: z.enum(["succeeded", "failed", "timed-out"]),
  exitCode: z.number().int().nullable(),
  output: z.string().max(32768),
  truncated: z.boolean()
});
export type BuildDiagnostic = z.infer<typeof buildDiagnostic>;
export const projectBuild = z.strictObject({
  id: z.uuid(), imageId: identifier, projectDirectory: z.string(), target,
  status: operation.shape.status, createdAt: z.iso.datetime(), finishedAt: z.iso.datetime().optional(),
  results: z.array(z.strictObject({
    platform, status: operationResult.shape.status,
    stage: z.enum(["queued", "building", "loading", "validating", "ready", "failed"]),
    error: operationResult.shape.error,
    diagnostics: z.array(buildDiagnostic).max(8).optional(),
    failureStage: z.enum(["queued", "building", "loading", "validating"]).optional()
  })),
  input: buildProject
});
export type ProjectBuild = z.infer<typeof projectBuild>;
const testPath = z.string().max(256).regex(/^\/(?!\/)[a-zA-Z0-9/_.~-]*$/)
  .refine((value) => !value.split("/").some((part) => part === "." || part === ".."), "Path traversal is not supported.");
export const testDefinition = z.strictObject({
  name: z.string().trim().min(1).max(80),
  source: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("image"), id: identifier }),
    z.strictObject({ kind: z.literal("deployment"), id: identifier })
  ]),
  target,
  suite: z.enum(["readiness", "functional", "comparison"]),
  readinessPath: testPath.default("/healthz"),
  startupTimeoutMs: z.number().int().min(1000).max(120_000).default(30_000),
  stabilityMs: z.number().int().min(1000).max(30_000).default(2000),
  assertions: z.array(z.strictObject({
    path: testPath,
    status: z.number().int().min(200).max(599),
    bodyIncludes: z.string().min(1).max(512).optional()
  })).max(12).default([]),
  environment: z.record(variable, variable)
    .refine((value) => Object.keys(value).length <= 32, "At most 32 test environment references are allowed.").default({})
}).superRefine((value, context) => {
  if (value.suite === "comparison" && value.target !== "both") {
    context.addIssue({ code: "custom", message: "Cross-platform comparison requires both platforms." });
  }
  if (value.suite !== "readiness" && !value.assertions.length) {
    context.addIssue({ code: "custom", message: "Functional/comparison suites require at least one assertion." });
  }
  if (value.source.kind === "deployment" && Object.keys(value.environment).length) {
    context.addIssue({ code: "custom", message: "Read-only deployment tests cannot change environment." });
  }
});
export type TestDefinition = z.infer<typeof testDefinition>;
export const testOutcome = z.enum(["pending", "running", "passed", "failed", "blocked", "skipped", "cancelled", "interrupted"]);
export const testCheck = z.strictObject({
  name: z.string(), status: testOutcome, durationMs: z.number().nonnegative().optional(),
  message: z.string().max(2048).optional()
});
export type TestCheck = z.infer<typeof testCheck>;
export const testRun = z.strictObject({
  id: z.uuid(), definition: testDefinition, createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(), status: testOutcome,
  cancelRequested: z.boolean().default(false), retryOf: z.uuid().optional(),
  environment: z.strictObject({
    linuxSession: z.string(), windowsContext: z.string(), backendVersion: z.string()
  }),
  results: z.array(z.strictObject({
    platform, status: testOutcome, imageId: runtimeImageId.optional(),
    containerId: z.string().optional(), checks: z.array(testCheck),
    logs: z.string().max(8192).optional(), diagnosticError: z.string().max(2048).optional()
  })),
  resources: z.array(z.strictObject({
    platform, deploymentId: identifier, instance,
    containerId: z.string().optional(), removed: z.boolean().default(false)
  })),
  cleanup: z.strictObject({
    status: z.enum(["not-required", "pending", "running", "passed", "failed"]),
    errors: z.array(z.string().max(2048)).max(4)
  })
});
export type TestRun = z.infer<typeof testRun>;
export const state = z.strictObject({
  version: z.literal(1),
  managerId: z.uuid(),
  deployments: z.array(deployment),
  operations: z.array(operation),
  catalog: z.record(identifier, importedImage).default({}),
  builds: z.array(projectBuild).default([]),
  testRuns: z.array(testRun).default([])
});
export type State = z.infer<typeof state>;

export class ManagementError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function platforms(value: Target): Platform[] {
  return value === "both" ? ["linux", "windows"] : [value];
}

export function publicError(error: unknown): { code: string; message: string } {
  return error instanceof ManagementError
    ? { code: error.code, message: error.message }
    : { code: "internal_error", message: "An unexpected management error occurred. Check the service log." };
}
