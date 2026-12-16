import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { ManagementError, platforms, publicError } from "./models.ts";
import type { Action, AdoptDeployment, BuildProject, Configuration, CreateDeployment, DeleteImage, Deployment, ImportedImage, InspectProject, Instance, Operation, Platform, ProjectBuild, Target, UpdateDeployment } from "./models.ts";
import { containerName, imageReferenceKey } from "./runtime.ts";
import type { ContainerView, Runtime, RuntimeImage } from "./runtime.ts";
import { ManagementStore } from "./store.ts";
import { ManagementEvents } from "./events.ts";
import { inspectLocalProject } from "./projects.ts";
import type { BuilderEnvironment, ProjectBuilder } from "./projects.ts";
import { buildApiVersion, buildFeatures, lcmVersion } from "./capabilities.ts";
import { TestCenter, testWorkActive } from "./test-center.ts";

function imageMatchesReference(image: Pick<RuntimeImage, "id" | "references">, reference: string): boolean {
  const key = imageReferenceKey(reference);
  return image.id === key || image.references.some((entry) =>
    imageReferenceKey(entry) === key || entry.split("@")[1] === key);
}

function imageMatchesSettings(image: Pick<RuntimeImage, "id" | "references">, settings: { image: string; resolvedImage?: string }): boolean {
  return settings.resolvedImage ? image.id === settings.resolvedImage : imageMatchesReference(image, settings.image);
}

function imageRow(image: Pick<RuntimeImage, "id" | "references">, target: Platform, status: string, details: string) {
  const reference = image.references[0];
  const separator = reference?.includes("@") ? reference.indexOf("@") : reference?.lastIndexOf(":");
  return {
    id: image.id, name: reference ? reference.slice(0, separator !== undefined && separator > reference.lastIndexOf("/") ? separator : reference.length) : "<untagged>",
    tagDigest: image.references.join(", ") || image.id, references: image.references, status, target, details
  };
}

async function availableLinuxPort(reserved: ReadonlySet<number>): Promise<number> {
  for (let attempt = 0; attempt < 16; attempt++) {
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", () => reject(new ManagementError(503, "port_allocation_failed", "Unable to allocate a Linux localhost port.")));
      probe.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolve);
    });
    const address = probe.address();
    await new Promise<void>((resolve, reject) => {
      probe.close((error) => error
        ? reject(new ManagementError(503, "port_allocation_failed", "Unable to release the Linux localhost port probe."))
        : resolve());
    });
    if (address && typeof address !== "string" && address.port >= 1024 && !reserved.has(address.port)) return address.port;
  }
  throw new ManagementError(503, "port_allocation_failed", "Unable to find an available, unreserved Linux localhost port. Retry the deployment.");
}

export class ManagementService {
  readonly tests: TestCenter;
  private queue: Promise<void> = Promise.resolve();
  private accepting = true;
  private failed = false;
  readonly config: Configuration;
  private readonly store: ManagementStore;
  private readonly runtime: Runtime;
  private readonly onFatal: (error: unknown) => void;
  private readonly events: ManagementEvents;
  private readonly builder: ProjectBuilder | undefined;
  private readonly configurationPath: string | undefined;

  constructor(
    config: Configuration,
    store: ManagementStore,
    runtime: Runtime,
    onFatal: (error: unknown) => void = (error) => console.error("Management persistence failed:", error),
    events = new ManagementEvents(), builder?: ProjectBuilder,
    configurationPath?: string
  ) {
    this.config = config;
    this.store = store;
    this.runtime = runtime;
    this.onFatal = onFatal;
    this.events = events;
    this.builder = builder;
    this.configurationPath = configurationPath;
    this.tests = new TestCenter(config, store, runtime, (work) => {
      const task = this.queue.then(async () => { if (!this.failed) await work(); });
      this.queue = task.catch((error: unknown) => {
        this.accepting = false;
        this.failed = true;
        this.tests.stopAccepting();
        this.onFatal(error);
      });
    }, availableLinuxPort);
  }

  async profiles() {
    const saved = await this.store.read();
    return [...Object.entries(this.config.profiles).map(([id, profile]) => ({
      id, kind: "profile", description: profile.description,
      platforms: (["linux", "windows"] as const).filter((value) => profile[value] !== undefined),
      linux: profile.linux ? { image: profile.linux.image, containerPort: profile.linux.containerPort, hostPort: profile.linux.hostPort } : undefined,
      windows: profile.windows ? { image: profile.windows.image, containerPort: profile.windows.containerPort, isolation: "hyperv" } : undefined
    })), ...Object.entries(saved.catalog).map(([id, image]) => ({
      id, kind: "imported", description: image.description,
      platforms: (["linux", "windows"] as const).filter((platform) => image[platform] !== undefined),
      linux: image.linux ? { image: image.linux.image, containerPort: image.linux.containerPort } : undefined,
      windows: image.windows ? { image: image.windows.image, containerPort: image.windows.containerPort } : undefined
    }))];
  }

  images(platform: Platform): Promise<string[]> {
    return this.runtime.images(platform);
  }

  async imageInventory(target: Target) {
    const state = await this.store.read();
    return { runtimes: await Promise.all(platforms(target).map(async (os) => {
      const registrations = [
        ...Object.entries(this.config.profiles).flatMap(([id, entry]) => entry[os]
          ? [{ id, settings: entry[os], description: entry.description, kind: "configured" }] : []),
        ...Object.entries(state.catalog).flatMap(([id, entry]) => entry[os]
          ? [{ id, settings: entry[os], description: entry.description, kind: "imported" }] : [])
      ];
      const registeredRow = (entry: typeof registrations[number], status: string) => imageRow({
        id: ("resolvedImage" in entry.settings ? entry.settings.resolvedImage : undefined) ?? "",
        references: [entry.settings.image]
      }, os, status, `${entry.kind}: ${entry.id}${entry.description ? `; ${entry.description}` : ""}`);
      try {
        const images = await this.runtime.imageInventory(os);
        const rows = images.map((image) => {
          const registered = registrations.filter((entry) => imageMatchesSettings(image, entry.settings));
          const deployed = state.deployments.filter((entry) => {
            const instance = entry.instances[os];
            return instance?.custom ? imageMatchesSettings(image, instance.custom)
              : instance?.profile !== undefined && registered.some((entry) => entry.id === instance.profile);
          });
          const details = [
            ...registered.map((entry) => `${entry.kind}: ${entry.id}${entry.description ? `; ${entry.description}` : ""}`),
            ...deployed.map((entry) => `deployment: ${entry.id}`),
            ...(image.inUse ? ["Used by running/stopped containers"] : [])
          ].join("; ") || "Runtime image; not registered with LCM";
          return imageRow(image, os, image.inUse || deployed.length ? "in-use" : registered.length ? "registered" : "available", details);
        });
        for (const entry of registrations.filter((entry) => !images.some((image) => imageMatchesSettings(image, entry.settings)))) {
          rows.push(registeredRow(entry, "missing"));
        }
        return { platform: os, available: true, images: rows };
      } catch (error) {
        const failure = publicError(error);
        console.error(`Management image inventory ${os} failed (${failure.code}).`);
        return { platform: os, available: false, images: registrations.map((entry) => registeredRow(entry, "unavailable")), error: failure };
      }
    })) };
  }

  async deleteImage(input: DeleteImage) {
    let runtimeRemoved = false;
    try {
      return await this.store.change(async (state) => {
      if (!this.accepting) throw new ManagementError(503, "service_unavailable", "The management service is stopping or requires recovery.");
      const os = input.platform;
      if (state.testRuns.some((run) => testWorkActive(run) || run.resources.some((resource) => !resource.removed && resource.platform === os))) {
        throw new ManagementError(409, "image_busy", "Tests or tracked test resources still reference runtime images. Complete cleanup first.");
      }
      if ([...state.builds, ...state.operations].some((entry) =>
        platforms(entry.target).includes(os) && ["queued", "running"].includes(entry.status))) {
        throw new ManagementError(409, "image_busy", "Builds or deployment operations are queued/running on this platform. Wait for them to finish.");
      }
      const images = await this.runtime.imageInventory(os);
      const matches = images.filter((image) => imageMatchesReference(image, input.image));
      if (matches.length > 1) throw new ManagementError(409, "image_ambiguous", "This digest matches multiple images. Use an unambiguous full image ID or repository reference.");
      const missing = Object.entries(state.catalog).flatMap(([id, entry]) => {
        const settings = entry[os];
        return settings && imageMatchesReference({ id: settings.resolvedImage, references: [settings.image] }, input.image)
          ? [{ id: settings.resolvedImage, references: [settings.image] }] : [];
      });
      if (!matches.length && new Set(missing.map((entry) => entry.id)).size > 1) {
        throw new ManagementError(409, "image_ambiguous", "Multiple missing catalog images match. Use the full image ID.");
      }
      const identity = matches[0] ?? missing[0];
      if (!identity) throw new ManagementError(404, "image_not_found", "No image exactly matches this tag/digest on the selected platform.");
      const catalogIds = Object.entries(state.catalog).filter(([, entry]) => entry[os] && imageMatchesSettings(identity, entry[os]))
        .map(([id]) => id);
      if (Object.values(this.config.profiles).some((entry) => entry[os] && imageMatchesSettings(identity, entry[os])) ||
          state.deployments.some((entry) => {
            const instance = entry.instances[os];
            const profile = instance?.profile ? this.config.profiles[instance.profile]?.[os] : undefined;
            return (instance?.custom && imageMatchesSettings(identity, instance.custom)) ||
              (instance?.catalogId && catalogIds.includes(instance.catalogId)) || (profile && imageMatchesSettings(identity, profile));
          })) {
        throw new ManagementError(409, "image_in_use", "A configured profile or deployment references this image. Remove those references first; configured profiles are not edited automatically.");
      }
      if (matches.length) {
        await this.runtime.removeImage(os, identity.id);
        runtimeRemoved = true;
      }
      for (const id of catalogIds) {
        delete state.catalog[id]![os];
        if (!state.catalog[id]!.linux && !state.catalog[id]!.windows) delete state.catalog[id];
      }
      return { image: input.image, platform: os, imageId: identity.id, removed: true, runtimeRemoved, unregistered: catalogIds };
      });
    } catch (error) {
      if (!runtimeRemoved) throw error;
      this.accepting = false;
      this.failed = true;
      this.onFatal(error);
      throw new ManagementError(500, "image_catalog_update_failed", "The runtime image was deleted, but catalog persistence failed. Restart LCM and inspect image inventory before retrying cleanup.");
    }
  }

  async deployments(): Promise<Deployment[]> {
    return (await this.store.read()).deployments;
  }

  async deployment(id: string): Promise<Deployment> {
    const deployment = (await this.store.read()).deployments.find((entry) => entry.id === id);
    if (!deployment) throw new ManagementError(404, "deployment_not_found", "Deployment does not exist.");
    return deployment;
  }

  async adopt(input: AdoptDeployment): Promise<Deployment> {
    if (!this.accepting) throw new ManagementError(503, "service_unavailable", "The management service is stopping or requires recovery.");
    if (!this.runtime.adopt) throw new ManagementError(503, "adoption_unavailable", "This runtime does not support container adoption.");
    const snapshot = await this.runtime.adopt(input.platform, input.containerId);
    if (!snapshot.adopted || snapshot.adopted.id !== input.containerId) throw new ManagementError(502, "runtime_output_invalid", "Runtime adoption did not return the selected container identity.");
    const deployment = await this.store.change((state) => {
      if (!this.accepting) throw new ManagementError(503, "service_unavailable", "The management service is stopping.");
      if (state.testRuns.some(testWorkActive)) throw new ManagementError(409, "test_busy", "Wait for Test Center before adopting containers.");
      if (state.testRuns.some((run) => run.resources.some((resource) => !resource.removed && resource.deploymentId === input.id))) {
        throw new ManagementError(409, "test_resource_reserved", "This identifier belongs to tracked Test Center resources.");
      }
      if (state.deployments.some((entry) => entry.id === input.id)) throw new ManagementError(409, "deployment_exists", "Choose a new deployment ID for the adopted container.");
      if (state.deployments.some((entry) => entry.instances[input.platform]?.adopted?.id === input.containerId)) {
        throw new ManagementError(409, "container_already_managed", "This container is already registered with LCM.");
      }
      if (input.platform === "linux" && snapshot.hostPort !== undefined &&
          state.deployments.some((entry) => entry.instances.linux?.hostPort === snapshot.hostPort)) {
        throw new ManagementError(409, "port_reserved", "The adopted container's Linux host port is reserved by another deployment.");
      }
      const now = new Date().toISOString();
      const deployment: Deployment = { id: input.id, createdAt: now, updatedAt: now, instances: { [input.platform]: snapshot } };
      state.deployments.push(deployment);
      return deployment;
    });
    this.events.record("info", "Existing container adopted without stopping or replacing it. Restart and image updates may recreate it.", input.id, input.platform);
    return deployment;
  }

  async operations(): Promise<Operation[]> {
    return (await this.store.read()).operations;
  }

  async clearHistory() {
    return this.store.change((state) => {
      const before = state.operations.length + state.builds.length;
      state.operations = state.operations.filter((entry) => ["queued", "running"].includes(entry.status));
      state.builds = state.builds.filter((entry) => ["queued", "running"].includes(entry.status));
      const retained = state.operations.length + state.builds.length;
      return { cleared: before - retained, retained };
    });
  }

  async builds(): Promise<ProjectBuild[]> { return (await this.store.read()).builds; }

  async buildEnvironment(input: Pick<InspectProject, "target" | "linux" | "windows"> = {}) {
    const saved = await this.store.read();
    const [environment, runtimes] = await Promise.all([
      this.builder?.environment ? this.builder.environment(input) : Promise.resolve<BuilderEnvironment>({
        builders: [], selections: platforms(input.target ?? "both").map((platform) => ({
          platform, source: "discovered", available: false,
          error: { code: "build_discovery_unavailable", message: "This backend builder does not support environment discovery. Upgrade and restart LCM." }
        }))
      }),
      Promise.all(platforms(input.target ?? "both").map(async (platform) => {
        try {
          if (this.runtime.probe) await this.runtime.probe(platform);
          else await this.runtime.list(platform, saved.managerId);
          return { platform, available: true };
        } catch (error) {
          const failure = publicError(error);
          console.error(`Build environment runtime probe ${platform} failed (${failure.code}).`);
          return { platform, available: false, error: failure };
        }
      }))
    ]);
    const entries = environment.selections.map((build) => {
      const runtime = runtimes.find((entry) => entry.platform === build.platform)!;
      return {
        platform: build.platform, build,
        import: { ...runtime, note: "Runtime inventory reachability is checked; image loading and validation are verified only during the actual build/import." },
        ready: build.available && runtime.available
      };
    });
    return {
      version: lcmVersion, buildApiVersion, features: buildFeatures,
      configuration: { path: this.configurationPath ?? null, builders: this.config.builders,
        linux: { wslcSession: this.config.wslcSession ?? null, dockerDistribution: this.config.linuxDockerDistribution }, windows: { runtime: "docker", context: this.config.windowsDockerContext } },
      builders: environment.builders, ...(environment.error ? { error: environment.error } : {}),
      platforms: entries, ready: entries.every((entry) => entry.ready),
      guidance: "Linux builds default to the configured WSL2 distribution's Docker Engine and its default Buildx builder; explicit builder selections override that default. Windows Docker-driver contexts use legacy Docker build and image save. WSLc manages Linux containers; the configured Windows Docker context imports and runs Windows images. Runtime availability does not imply builder availability. Inspection never proves a successful build."
    };
  }

  async inspectProject(input: InspectProject) {
    const inspected = await inspectLocalProject(input.projectDirectory);
    const normalized = { ...input, projectDirectory: inspected.directory };
    const environment = await this.buildEnvironment(input);
    const plans = await Promise.all(platforms(input.target ?? "both").map(async (platform) => {
      const readiness = environment.platforms.find((entry) => entry.platform === platform)!;
      try {
        if (!this.builder?.plan) throw new ManagementError(503, "build_planning_unavailable", "This backend builder cannot create build plans. Upgrade and restart LCM.");
        const plan = await this.builder.plan(normalized, platform);
        return { ...plan, build: readiness.build, import: readiness.import,
          ready: readiness.ready && !plan.inputs.missing.length && !plan.inputs.unresolved.length };
      } catch (error) {
        const failure = publicError(error);
        console.error(`Project inspection ${platform} failed (${failure.code}).`);
        return { platform, build: readiness.build, import: readiness.import, ready: false, error: failure };
      }
    }));
    return { ...inspected, environment, plans, ready: plans.every((plan) => plan.ready) };
  }

  async build(input: BuildProject): Promise<ProjectBuild> {
    if (!this.accepting) throw new ManagementError(503, "service_unavailable", "The backend is stopping.");
    if (!this.builder) throw new ManagementError(503, "build_unavailable", "Project builds are unavailable in this backend.");
    const inspected = await inspectLocalProject(input.projectDirectory);
    const normalized = { ...input, projectDirectory: inspected.directory };
    const build = await this.store.change((state) => {
      if (state.testRuns.some(testWorkActive)) throw new ManagementError(409, "test_busy", "Wait for Test Center to finish before building.");
      if (Object.hasOwn(this.config.profiles, input.id)) throw new ManagementError(409, "image_exists", "This name belongs to a configured image. Choose a new image name.");
      if (state.builds.some((entry) => entry.imageId === input.id && ["queued", "running"].includes(entry.status))) {
        throw new ManagementError(409, "build_busy", "A build for this image name is already in progress.");
      }
      if (platforms(input.target).some((platform) => state.catalog[input.id]?.[platform])) {
        throw new ManagementError(409, "image_exists", "A selected platform is already imported. Choose a new image name, or select only a failed/missing platform.");
      }
      const next: ProjectBuild = {
        id: randomUUID(), imageId: input.id, projectDirectory: inspected.directory,
        target: input.target, input: normalized, status: "queued", createdAt: new Date().toISOString(),
        results: platforms(input.target).map((platform) => ({ platform, status: "pending", stage: "queued" }))
      };
      state.builds.push(next);
      return next;
    });
    const task = this.queue.then(() => this.executeBuild(build));
    this.queue = task.catch((error: unknown) => {
      this.accepting = false;
      this.failed = true;
      this.onFatal(error);
    });
    return build;
  }

  private async executeBuild(build: ProjectBuild): Promise<void> {
    if (this.failed) return;
    await this.store.change((state) => {
      const saved = state.builds.find((entry) => entry.id === build.id);
      if (!saved) throw new Error("Queued project build is missing.");
      saved.status = "running";
    });
    for (const platform of platforms(build.target)) {
      let image: NonNullable<ImportedImage["linux"]> | undefined;
      let failure: ReturnType<typeof publicError> | undefined;
      try {
        if (!this.builder) throw new ManagementError(503, "build_unavailable", "Project builder is unavailable.");
        image = await this.builder.build(build.input, platform, async (stage) => {
          await this.store.change((state) => {
            const result = state.builds.find((entry) => entry.id === build.id)?.results.find((entry) => entry.platform === platform);
            if (!result) throw new Error("Project build result is missing.");
            result.stage = stage;
          });
        }, async (entry) => {
          await this.store.change((state) => {
            const result = state.builds.find((entry) => entry.id === build.id)?.results.find((entry) => entry.platform === platform);
            if (!result) throw new Error("Project build result is missing.");
            result.diagnostics ??= [];
            result.diagnostics.push(entry);
            result.diagnostics = result.diagnostics.slice(-8);
          });
        });
      } catch (error) {
        failure = publicError(error);
        console.error(`Project build ${build.imageId}/${platform} failed (${failure.code}).`);
      }
      await this.store.change((state) => {
        const saved = state.builds.find((entry) => entry.id === build.id);
        const result = saved?.results.find((entry) => entry.platform === platform);
        if (!saved || !result) throw new Error("Project build result is missing.");
        result.status = failure ? "failed" : "succeeded";
        if (failure && (result.stage === "queued" || result.stage === "building" || result.stage === "loading" || result.stage === "validating")) {
          result.failureStage = result.stage;
        }
        result.stage = failure ? "failed" : "ready";
        result.error = failure;
        if (image) {
          const entry = state.catalog[build.imageId] ?? { description: "Built and imported from a local project." };
          entry[platform] = image;
          state.catalog[build.imageId] = entry;
        }
      });
    }
    await this.store.change((state) => {
      const saved = state.builds.find((entry) => entry.id === build.id);
      if (!saved) throw new Error("Project build is missing.");
      const succeeded = saved.results.filter((entry) => entry.status === "succeeded").length;
      saved.status = succeeded === saved.results.length ? "succeeded" : succeeded ? "partial" : "failed";
      saved.finishedAt = new Date().toISOString();
    });
  }

  async operation(id: string): Promise<Operation> {
    const operation = (await this.store.read()).operations.find((entry) => entry.id === id);
    if (!operation) throw new ManagementError(404, "operation_not_found", "Operation does not exist.");
    return operation;
  }

  private instance(profileId: string, platform: Platform, previous?: Instance, hostPort?: number, imported?: ImportedImage): Instance {
    const binding = platform === "windows" && this.runtime.windowsDockerContext
      ? { windowsDockerContext: this.runtime.windowsDockerContext } : {};
    const adopted = previous?.adopted ? { adopted: previous.adopted } : {};
    if (imported?.[platform]) {
      const custom = imported[platform];
      if (platform === "linux" && !custom.containerPort && hostPort !== undefined) {
        throw new ManagementError(400, "missing_container_port", "This imported image has no configured container port.");
      }
      const port = platform === "linux" && custom.containerPort ? hostPort ?? previous?.hostPort : undefined;
      return { ...binding, ...adopted, catalogId: profileId, custom, ...(port === undefined ? {} : { hostPort: port }) };
    }
    const profile = this.config.profiles[profileId];
    if (!profile || !profile[platform]) {
      throw new ManagementError(400, "unsupported_profile", `Container images entry '${profileId}' is unavailable for ${platform}.`);
    }
    return {
      profile: profileId,
      ...binding,
      ...adopted,
      ...(platform === "linux" ? { hostPort: hostPort ?? previous?.hostPort ?? profile.linux?.hostPort } : {})
    };
  }

  private checkRuntime(platform: Platform, instance: Instance): void {
    if (platform === "windows" && this.runtime.windowsDockerContext &&
        instance.windowsDockerContext !== this.runtime.windowsDockerContext) {
      throw new ManagementError(409, "runtime_migration_required",
        "This Windows deployment belongs to the previous runtime/context. LCM will not migrate, delete or recreate its containers/volumes automatically. Preserve its data and create a new deployment ID after importing its image into the configured Docker context.");
    }
  }

  create(input: CreateDeployment, onLaunched?: () => Promise<void>): Promise<Operation> {
    return this.submit(input.id, "create", input.target, input, onLaunched);
  }

  update(id: string, input: UpdateDeployment, onLaunched?: () => Promise<void>): Promise<Operation> {
    return this.submit(id, "update", input.target, input, onLaunched);
  }

  action(id: string, action: "delete" | "start" | "stop" | "restart", target: Target, onLaunched?: () => Promise<void>, expectedContainerId?: string): Promise<Operation> {
    return this.submit(id, action, target, undefined, onLaunched, expectedContainerId);
  }

  private async submit(
    id: string, action: Action, target: Target,
    input?: { profile?: string; linuxHostPort?: number },
    onLaunched?: () => Promise<void>, expectedContainerId?: string
  ): Promise<Operation> {
    if (!this.accepting) throw new ManagementError(503, "service_unavailable", "The management service is stopping or requires recovery.");
    if (target === "windows" && input?.linuxHostPort !== undefined) {
      throw new ManagementError(400, "invalid_port_target", "linuxHostPort requires a Linux target.");
    }
    const selected = platforms(target);
    const operation = await this.store.change(async (state) => {
      if (state.testRuns.some(testWorkActive)) throw new ManagementError(409, "test_busy", "Wait for Test Center checks and cleanup before changing deployments.");
      if (state.testRuns.some((run) => run.resources.some((resource) => !resource.removed && resource.deploymentId === id))) {
        throw new ManagementError(409, "test_resource_reserved", "This identifier belongs to tracked Test Center resources. Use Test Center cleanup.");
      }
      if (state.operations.some((entry) => entry.deploymentId === id && ["queued", "running"].includes(entry.status))) {
        throw new ManagementError(409, "deployment_busy", "Another operation is in progress for this deployment.");
      }
      let deployment = state.deployments.find((entry) => entry.id === id);
      if (action === "create") {
        if (deployment) throw new ManagementError(409, "deployment_exists", "Deployment already exists. Use PATCH to update or add a platform.");
        const now = new Date().toISOString();
        deployment = { id, createdAt: now, updatedAt: now, instances: {} };
        state.deployments.push(deployment);
      }
      if (!deployment) throw new ManagementError(404, "deployment_not_found", "Deployment does not exist.");
      for (const platform of selected) {
        const previous = deployment.instances[platform];
        if (previous) this.checkRuntime(platform, previous);
        if (action === "create" || action === "update") {
          if (previous?.custom && !input?.profile) {
            if (input?.linuxHostPort !== undefined) {
              if (!previous.custom.containerPort) throw new ManagementError(400, "missing_container_port", "This custom image has no configured container port.");
              if (previous.runtimeOptions) {
                if (previous.runtimeOptions.publish.length !== 1) throw new ManagementError(400, "unsupported_port_update", "This adopted container requires exactly one existing port mapping to edit its Linux host port.");
                previous.runtimeOptions.publish[0]!.hostPort = input.linuxHostPort;
              }
              previous.hostPort = input.linuxHostPort;
            }
            continue;
          }
          const profileId = input?.profile ?? previous?.profile;
          if (!profileId) throw new ManagementError(400, "profile_required", `Select an entry from Container images to add ${platform}.`);
          const instance = this.instance(profileId, platform, previous, input?.linuxHostPort, state.catalog[profileId]);
          if (platform === "linux" && instance.custom?.containerPort && instance.hostPort === undefined) {
            const reserved = new Set(state.deployments.flatMap((entry) =>
              entry.instances.linux?.hostPort === undefined ? [] : [entry.instances.linux.hostPort]));
            instance.hostPort = await availableLinuxPort(reserved);
          }
          deployment.instances[platform] = instance;
        } else if (!previous) {
          throw new ManagementError(400, "platform_not_deployed", `Deployment does not include ${platform}.`);
        }
      }
      // Check desired port reservations before any runtime changes.
      const reservations = new Map<number, string>();
      for (const entry of state.deployments) {
        const port = entry.instances.linux?.hostPort;
        if (port === undefined) continue;
        if (reservations.has(port)) throw new ManagementError(409, "port_reserved", `Linux port ${port} is already reserved by another deployment.`);
        reservations.set(port, entry.id);
      }
      deployment.updatedAt = new Date().toISOString();
      const entry: Operation = {
        id: randomUUID(), deploymentId: id, action, target, status: "queued",
        ...(expectedContainerId ? { expectedContainerId } : {}),
        createdAt: new Date().toISOString(),
        results: selected.map((platform) => ({ platform, status: "pending" }))
      };
      state.operations.push(entry);
      return entry;
    });
    const task = this.queue.then(() => this.execute(operation.id, onLaunched));
    this.queue = task.catch((error: unknown) => {
      this.accepting = false;
      this.failed = true;
      this.onFatal(error);
    });
    return operation;
  }

  private async execute(operationId: string, onLaunched?: () => Promise<void>): Promise<void> {
    // A prior persistence failure must stop subsequent queued runtime mutations.
    if (this.failed) return;
    await this.store.change((state) => {
      const operation = state.operations.find((entry) => entry.id === operationId);
      if (!operation) throw new Error("Queued operation is missing.");
      operation.status = "running";
    });
    const state = await this.store.read();
    const operation = state.operations.find((entry) => entry.id === operationId);
    const deployment = state.deployments.find((entry) => entry.id === operation?.deploymentId);
    if (!operation || !deployment) throw new Error("Operation deployment is missing.");
    for (const platform of platforms(operation.target)) {
      let failure: ReturnType<typeof publicError> | undefined;
      let url: string | undefined;
      this.events.record("info", `${operation.action} started.`, deployment.id, platform);
      try {
        const instance = deployment.instances[platform];
        if (!instance) throw new Error("Operation instance is missing.");
        this.checkRuntime(platform, instance);
        if (operation.expectedContainerId) {
          const current = await this.runtime.inspect(platform, containerName(state.managerId, deployment.id, platform, instance), state.managerId);
          if (!current || current.id !== operation.expectedContainerId) {
            throw new ManagementError(409, "container_changed", "The selected container was removed or replaced. Refresh inventory before retrying.");
          }
        }
        if (["create", "update", "restart", "start"].includes(operation.action)) {
          this.events.record("info", instance.custom?.pull && !instance.custom.resolvedImage
            ? "Pulling and validating the selected image." : "Validating the selected image.", deployment.id, platform);
          const resolved = await this.runtime.validate(platform, instance);
          if (instance.custom && resolved) {
            instance.custom.resolvedImage = resolved;
            await this.store.change((next) => {
              const saved = next.deployments.find((entry) => entry.id === deployment.id)?.instances[platform]?.custom;
              if (!saved) throw new Error("Custom image instance is missing.");
              saved.resolvedImage = resolved;
            });
          }
        }
        if (["delete", "update", "restart"].includes(operation.action)) {
          this.events.record("info", "Removing the previous container if present.", deployment.id, platform);
          await this.runtime.remove(platform, state.managerId, deployment.id, instance, operation.expectedContainerId);
          if (instance.adopted) {
            delete instance.adopted;
            await this.store.change((next) => {
              const saved = next.deployments.find((entry) => entry.id === deployment.id)?.instances[platform];
              if (!saved) throw new Error("Operation instance is missing.");
              delete saved.adopted;
            });
          }
        }
        if (["create", "update", "restart"].includes(operation.action)) {
          this.events.record("info", "Creating the container.", deployment.id, platform);
          await this.runtime.create(platform, state.managerId, deployment.id, instance);
        } else if (operation.action === "start") {
          await this.runtime.start(platform, state.managerId, deployment.id, instance, operation.expectedContainerId);
        } else if (operation.action === "stop") {
          await this.runtime.stop(platform, state.managerId, deployment.id, instance, operation.expectedContainerId);
        }
        if (!["delete", "stop"].includes(operation.action)) {
          this.events.record("info", "Checking container readiness.", deployment.id, platform);
          url = await this.runtime.ready(platform, state.managerId, deployment.id, instance);
        }
      } catch (error) {
        failure = publicError(error);
        console.error(`Management ${operation.action} ${deployment.id}/${platform} failed (${failure.code}).`);
      }
      this.events.record(failure ? "error" : "info",
        failure ? `${operation.action} failed (${failure.code}): ${failure.message}` : `${operation.action} succeeded.`,
        deployment.id, platform);
      await this.store.change((next) => {
        const savedOperation = next.operations.find((entry) => entry.id === operationId);
        const result = savedOperation?.results.find((entry) => entry.platform === platform);
        const savedDeployment = next.deployments.find((entry) => entry.id === deployment.id);
        if (!result || !savedDeployment) throw new Error("Operation result is missing.");
        result.status = failure ? "failed" : "succeeded";
        result.error = failure;
        result.url = url;
        if (!failure && operation.action === "delete") delete savedDeployment.instances[platform];
        savedDeployment.updatedAt = new Date().toISOString();
      });
    }
    const completed = await this.store.change((next) => {
      const saved = next.operations.find((entry) => entry.id === operationId);
      if (!saved) throw new Error("Operation is missing.");
      const successes = saved.results.filter((entry) => entry.status === "succeeded").length;
      saved.status = successes === saved.results.length ? "succeeded" : successes === 0 ? "failed" : "partial";
      saved.finishedAt = new Date().toISOString();
      next.deployments = next.deployments.filter((entry) => Object.keys(entry.instances).length > 0);
      return saved;
    });
    if (onLaunched && ["create", "start", "restart", "update"].includes(completed.action) &&
        completed.results.some((result) => result.status === "succeeded")) {
      try {
        await onLaunched();
      } catch (error) {
        const failure = publicError(error);
        console.error(`Containers launched but the dashboard could not be opened (${failure.code}).`);
        for (const result of completed.results.filter((entry) => entry.status === "succeeded")) {
          this.events.record("error", `Containers launched but the dashboard could not be opened (${failure.code}): ${failure.message}`,
            completed.deploymentId, result.platform);
        }
      }
    }
  }

  async inventory(target: Target, deploymentId?: string) {
    const state = await this.store.read();
    const deployment = deploymentId ? await this.deployment(deploymentId) : undefined;
    return Promise.all(platforms(target).map(async (platform) => {
      try {
        let containers: ContainerView[];
        if (deployment) {
          if (deployment.instances[platform]) this.checkRuntime(platform, deployment.instances[platform]);
          const existing = deployment.instances[platform]
            ? await this.runtime.inspect(platform, containerName(state.managerId, deployment.id, platform, deployment.instances[platform]), state.managerId)
            : undefined;
          containers = existing ? [existing] : [];
        } else {
          containers = await this.runtime.list(platform, state.managerId);
        }
        const visible: ContainerView[] = [];
        for (let container of containers) {
          const adopted = state.deployments.find((entry) => {
            const instance = entry.instances[platform];
            return instance?.adopted?.id === container.id && instance.adopted.name === container.name &&
              (platform !== "windows" || instance.windowsDockerContext === this.runtime.windowsDockerContext);
          });
          if (adopted) container = { ...container, managed: true, deploymentId: adopted.id };
          const tracked = state.deployments.find((entry) => entry.id === container.deploymentId);
          const instance = tracked?.instances[platform];
          if (container.managed && container.running && tracked && instance &&
              container.name === containerName(state.managerId, tracked.id, platform, instance)) {
            try {
              container.url = await this.runtime.address(platform, state.managerId, tracked.id, instance);
            } catch (error) {
              if (!(error instanceof ManagementError && error.code === "container_not_running")) throw error;
              // A lifecycle operation may stop or remove the container after the inventory snapshot.
              const latest = await this.runtime.inspect(platform, container.name, state.managerId);
              if (latest) visible.push(latest);
              continue;
            }
          }
          visible.push(container);
        }
        return { platform, available: true, containers: visible };
      } catch (error) {
        const failure = publicError(error);
        console.error(`Management inventory ${platform} failed (${failure.code}).`);
        this.events.record("error", `Inventory failed (${failure.code}): ${failure.message}`, deploymentId, platform);
        return { platform, available: false, containers: [], error: failure };
      }
    }));
  }

  async logs(id: string, platform: Platform, tail: number): Promise<string> {
    const deployment = await this.deployment(id);
    if (!deployment.instances[platform]) throw new ManagementError(404, "platform_not_deployed", "Platform is not part of this deployment.");
    this.checkRuntime(platform, deployment.instances[platform]);
    return this.runtime.logs(platform, (await this.store.read()).managerId, id, tail, deployment.instances[platform]);
  }

  async logSnapshot(id: string, platform: Platform, tail: number) {
    const deployment = await this.deployment(id);
    if (!deployment.instances[platform]) throw new ManagementError(404, "platform_not_deployed", "Platform is not part of this deployment.");
    let text = "";
    let containerError: ReturnType<typeof publicError> | undefined;
    try {
      text = await this.logs(id, platform, tail);
    } catch (error) {
      if (!(error instanceof ManagementError)) throw error;
      containerError = publicError(error);
      console.error(`Management logs ${id}/${platform} failed (${error.code}).`);
    }
    return { platform, text, management: this.events.forDeployment(id, platform, tail), ...(containerError ? { containerError } : {}) };
  }

  async hasActiveWork(): Promise<boolean> {
    const saved = await this.store.read();
    return saved.operations.some((entry) => ["queued", "running"].includes(entry.status)) ||
      saved.builds.some((entry) => ["queued", "running"].includes(entry.status)) ||
      saved.testRuns.some(testWorkActive);
  }

  stopAccepting(): void {
    this.accepting = false;
    this.tests.stopAccepting();
  }

  async close(): Promise<void> {
    // Drain already accepted work before closing the durable store.
    this.stopAccepting();
    await this.queue;
  }
}
