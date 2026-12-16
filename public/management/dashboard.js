const $ = (id) => document.getElementById(id);
let connected = false;
let session = 0;
let controller = new AbortController();
let timer;
let idleTimer;
let heartbeatTimer;
let idle = false;
let lastActivity = Date.now();
let activitySinceHeartbeat = false;
let heartbeatInFlight = false;
let lastHeartbeatAt = 0;
let refreshTask;
let backendEvents;
let backendInstanceId;
let reconnecting = false;
let profiles = [];
let profileSignature = "";
let builds = [];
let deployments = [];
let operations = [];
let runtimes = [];
let editing;
let submitting = false;
let testRuns = [];
let testReview;
let selectedTestRun;
let testSignature = "";
let testRefreshId = 0;
let deploymentSignature = "";
const logViews = new Map();
const selections = new Map();
const pending = (operation) => ["queued", "running"].includes(operation.status);
const selectedPlatforms = (target) => target === "both" ? ["linux", "windows"] : [target];

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function message(text, error = false) {
  $("message").textContent = text;
  $("message").className = error ? "error" : "";
}

function disconnect() {
  session++;
  connected = false;
  controller.abort();
  controller = new AbortController();
  clearTimeout(timer);
  clearTimeout(idleTimer);
  clearInterval(heartbeatTimer);
  heartbeatTimer = undefined;
  backendEvents?.close();
  backendEvents = undefined;
  backendInstanceId = undefined;
  reconnecting = false;
  idle = false;
  activitySinceHeartbeat = false;
  heartbeatInFlight = false;
  lastHeartbeatAt = 0;
  refreshTask = undefined;
  profiles = [];
  profileSignature = "";
  builds = [];
  deployments = [];
  operations = [];
  runtimes = [];
  selections.clear();
  deploymentSignature = "";
  logViews.clear();
  editing = undefined;
  $("workspace").hidden = true;
  $("workspace").inert = false;
  $("create-fields").disabled = true;
  $("login").hidden = false;
  $("disconnect").hidden = true;
  $("restart-backend").hidden = true;
  $("stop-backend").hidden = true;
  $("show-history").hidden = true;
  $("show-tests").hidden = true;
  $("test-center").hidden = true;
  $("home").hidden = false;
  $("test-review-dialog").close();
  testRuns = [];
  testReview = undefined;
  selectedTestRun = undefined;
  testSignature = "";
  $("test-runs").replaceChildren();
  $("test-detail").hidden = true;
  for (const id of ["test-detail-content", "test-review-content", "test-environment-results"]) $(id).replaceChildren();
  $("connection").textContent = "Disconnected";
  $("editor").close();
  $("operation-history").close();
  for (const id of ["runtimes", "containers", "deployments", "operations"]) $(id).replaceChildren();
  message("");
}

function pauseIfIdle() {
  if (!connected || idle || Date.now() - lastActivity < 15 * 60 * 1000) return false;
  idle = true;
  clearTimeout(timer);
  clearTimeout(idleTimer);
  $("connection").textContent = "Idle / polling paused";
  message("Dashboard polling is paused after 15 minutes of inactivity. The backend will shut down after its idle timeout; launch LocalContainerManagement.exe again to reconnect.");
  return true;
}

function backendStopped() {
  disconnect();
  $("login").hidden = true;
  $("connection").textContent = "Backend stopped";
  message("The backend is stopping or has stopped. Containers keep running. If your browser keeps this tab open, you can close it manually. Run lcm backend start, then lcm frontend launch to return.");
  try { window.close(); }
  catch (error) {
    message(`The backend is stopping or has stopped. Your browser could not close this tab (${error.message}); close it manually. Containers keep running.`, true);
  }
}

async function reconnectBackend(previous, requireNewInstance = true) {
  if (reconnecting) return;
  disconnect();
  reconnecting = true;
  const current = session;
  $("login").hidden = true;
  $("connection").textContent = requireNewInstance ? "Restarting backend" : "Reconnecting backend";
  message("Waiting for the backend; this page will reconnect and refresh automatically. Accepted work may need to finish first.");
  while (current === session) {
    try {
      const response = await fetch("/v1/backend", {
        credentials: "same-origin", cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
      });
      if (current !== session) return;
      if (response.status === 401) {
        disconnect();
        message("Your session has ended. Run lcm frontend launch for a new sign-in link.", true);
        return;
      }
      if (response.ok) {
        const backend = await response.json();
        if (current !== session) return;
        if (!requireNewInstance || backend.instanceId !== previous) {
          await connect();
          return;
        }
      } else {
        message(`Backend returned HTTP ${response.status}; reconnecting automatically.`, true);
      }
    } catch (error) {
      if (current !== session || error.name === "AbortError") return;
      message(`Backend is not ready (${error.message}); reconnecting automatically.`, true);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

function watchBackend() {
  backendEvents?.close();
  const events = new EventSource("/v1/backend/events");
  backendEvents = events;
  events.addEventListener("ready", (event) => {
    if (events !== backendEvents) return;
    backendInstanceId = JSON.parse(event.data).instanceId;
  });
  events.addEventListener("lifecycle", (event) => {
    if (events !== backendEvents) return;
    const change = JSON.parse(event.data);
    if (change.action === "stop") backendStopped();
    else if (change.action === "restart") void reconnectBackend(change.instanceId);
  });
  events.onerror = () => {
    if (events === backendEvents && connected) void reconnectBackend(backendInstanceId, false);
  };
}

function activity() {
  if (!connected || idle || pauseIfIdle()) return;
  lastActivity = Date.now();
  activitySinceHeartbeat = true;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(pauseIfIdle, 15 * 60 * 1000);
  if (Date.now() - lastHeartbeatAt >= 5000) void sendHeartbeat();
}

async function api(path, method = "GET", data) {
  const response = await fetch(path, {
    method, signal: controller.signal, cache: "no-store", credentials: "same-origin",
    headers: data === undefined ? {} : { "Content-Type": "application/json" },
    ...(data === undefined ? {} : { body: JSON.stringify(data) })
  });
  const value = await response.json();
  if (!response.ok) {
    if (response.status === 401) {
      disconnect();
      message("Your session has ended. Launch Local Container Management again to open a new sign-in link.", true);
    }
    const details = value.errors ? ` ${JSON.stringify(value.errors)}` : "";
    throw new Error(`${value.title ?? "Request failed"}${details}`);
  }
  return value;
}

async function sendHeartbeat() {
  if (!connected || heartbeatInFlight) return;
  const current = session;
  const active = activitySinceHeartbeat;
  activitySinceHeartbeat = false;
  heartbeatInFlight = true;
  lastHeartbeatAt = Date.now();
  try {
    await api("/v1/heartbeat", "POST", { active });
  } catch (error) {
    if (current !== session || error.name === "AbortError") return;
    if (error instanceof TypeError) {
      void reconnectBackend(backendInstanceId, false);
    } else {
      message(`Backend heartbeat failed: ${error.message}`, true);
    }
  } finally {
    if (current === session) heartbeatInFlight = false;
  }
}

function badge(status) {
  return node("span", status, `badge ${["succeeded", "running", "failed", "partial", "interrupted", "passed", "blocked", "cancelled", "skipped"].includes(status) ? status : ""}`);
}

function appLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" || url.username || url.password) return node("span", "Unavailable");
    const host = url.hostname;
    if (!(host === "127.0.0.1" || host === "localhost" || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host))) {
      return node("span", "Unavailable");
    }
    const link = node("a", "Open app");
    link.href = url.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  } catch {
    return node("span", "Unavailable");
  }
}

function options(select, target, keep = false) {
  const previous = select.value;
  select.replaceChildren();
  if (keep) select.append(new Option("Keep existing images", ""));
  for (const profile of profiles) {
    if (selectedPlatforms(target).every((platform) => profile.platforms.includes(platform))) {
      select.append(new Option(profile.id, profile.id));
    }
  }
  if ([...select.options].some((option) => option.value === previous)) select.value = previous;
}

function configureCreate() {
  const target = $("create-target").value;
  options($("create-profile"), target);
  configureCreateImage();
  $("create-submit").disabled = !$("create-profile").options.length;
  $("create-availability").hidden = Boolean($("create-profile").options.length);
}

function configureCreateImage() {
  const image = profiles.find((entry) => entry.id === $("create-profile").value);
  $("create-notes").textContent = image?.kind === "imported"
    ? "Imported images use their own startup defaults and pinned image IDs. No profile environment overrides or automatic data volumes are added. Linux automatically receives an available localhost port when an application port is configured; Windows uses private NAT."
    : "Linux uses the configured default localhost port. Windows uses a private NAT address. Configured images use retained data volumes.";
}

function buildCard(build) {
  const card = node("article", undefined, "operation");
  const heading = node("div", undefined, "heading");
  heading.append(node("h3", `Build / ${build.imageId} / ${build.target}`), badge(build.status));
  card.append(heading, node("small", `${build.id} / ${new Date(build.createdAt).toLocaleString()}`));
  for (const result of build.results) card.append(node("p",
    `${result.platform}: ${result.stage} / ${result.status}${result.error ? ` / ${result.error.code}: ${result.error.message}` : ""}`));
  return card;
}

function inventoryTable(entries, deploymentId) {
  const wrapper = node("div", undefined, "table-wrap");
  const table = node("table");
  table.setAttribute("aria-label", deploymentId ? `Containers for ${deploymentId}` : "Discovered containers");
  const head = node("thead");
  const columns = node("tr");
  for (const title of ["Name / ID", "Platform", "Image", "State / health", "Ownership", "Application"]) columns.append(node("th", title));
  head.append(columns);
  const body = node("tbody");
  for (const { platform, container, instance, state, detail } of entries) {
    const row = node("tr");
    const name = node("td");
    name.append(node("strong", container?.name ?? (state === "missing" ? "Container not found" : "Inventory unavailable")),
      node("small", container ? container.id.slice(0, 12) : detail));
    const status = node("td");
    status.append(badge(state), node("small", `Health: ${container?.health ?? (container ? "not configured" : "unknown")}`));
    const link = node("td");
    link.append(container?.url ? appLink(container.url) : node("span", "-"));
    const image = container?.image ?? instance?.custom?.image ??
      profiles.find((profile) => profile.id === instance?.profile)?.[platform]?.image ?? instance?.profile ?? "-";
    row.append(name, node("td", platform), node("td", image), status,
      node("td", deploymentId ? `Managed: ${deploymentId}` : container?.managed
        ? `Managed: ${container.deploymentId ?? "-"} / deployment unavailable` : "Not registered with LCM"), link);
    body.append(row);
  }
  table.append(head, body);
  wrapper.append(table);
  return wrapper;
}

function render() {
  $("runtimes").replaceChildren(...runtimes.map((runtime) => {
    const card = node("article", undefined, `panel ${runtime.available ? "" : "unavailable"}`);
    const title = node("div", undefined, "heading");
    title.append(node("h2", runtime.platform === "linux" ? "Linux" : "Windows"), badge(runtime.available ? "available" : "unavailable"));
    card.append(title, node("p", runtime.available
      ? `${runtime.containers.length} containers / ${runtime.containers.filter((container) => container.running).length} running`
      : runtime.error?.message ?? "Runtime unavailable.", "muted"));
    return card;
  }));
  const target = $("filter").value;
  const selectedState = $("state-filter").value;
  const groups = deployments.map((deployment) => ({
    deployment,
    entries: Object.entries(deployment.instances).map(([platform, instance]) => {
      const runtime = runtimes.find((entry) => entry.platform === platform);
      const container = runtime?.containers.find((entry) => entry.managed && entry.deploymentId === deployment.id);
      return {
        platform, instance, container,
        state: container?.state ?? (runtime?.available ? "missing" : "unavailable"),
        detail: runtime?.available ? "Use Restart to recreate this container." : "Runtime inventory is unavailable; current state is unknown."
      };
    })
  }));
  const assigned = new Set(groups.flatMap((group) => group.entries.map((entry) => entry.container)).filter(Boolean));
  const states = new Set(runtimes.flatMap((runtime) => runtime.containers.map((container) => container.state)));
  for (const group of groups) for (const entry of group.entries) states.add(entry.state);
  if (selectedState) states.add(selectedState);
  $("state-filter").replaceChildren(new Option("All states", ""),
    ...[...states].sort().map((state) => new Option(state, state)));
  $("state-filter").value = selectedState;
  const visible = runtimes.filter((runtime) => target === "both" || runtime.platform === target);
  const matches = (entry) => (target === "both" || entry.platform === target) && (!selectedState || entry.state === selectedState);
  const shownGroups = groups.map((group) => ({ ...group, entries: group.entries.filter(matches) })).filter((group) => group.entries.length);
  const otherEntries = visible.flatMap((runtime) => runtime.containers
    .filter((container) => !assigned.has(container))
    .map((container) => ({ container, platform: container.platform, state: container.state }))).filter(matches);
  $("containers").replaceChildren(...(otherEntries.length ? [inventoryTable(otherEntries)] : []));
  $("inventory-empty").hidden = Boolean(shownGroups.length || otherEntries.length);
  $("inventory-empty").textContent = visible.some((runtime) => !runtime.available)
      ? "Inventory unavailable for one or more platforms. See runtime status above."
      : "No containers found for this filter.";
  $("deployment-count").textContent = `${shownGroups.length} / ${deployments.length} deployments`;
  for (const key of logViews.keys()) {
    if (!deployments.some((deployment) => Object.keys(deployment.instances).some((platform) => `${deployment.id}/${platform}` === key))) logViews.delete(key);
  }
  const signature = JSON.stringify([shownGroups, operations.map((operation) => [operation.deploymentId, operation.status]), submitting]);
  if (signature !== deploymentSignature) {
    $("deployments").replaceChildren(...shownGroups.map((group) => deploymentCard(group.deployment, group.entries)));
    deploymentSignature = signature;
  }
  const history = [...operations.map((operation) => ({ operation, createdAt: operation.createdAt })),
    ...builds.map((build) => ({ build, createdAt: build.createdAt }))].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  $("operations").replaceChildren(...(history.length ? history.map((entry) => {
    if (entry.build) return buildCard(entry.build);
    const operation = entry.operation;
    const card = node("article", undefined, "operation");
    const title = node("div", undefined, "heading");
    title.append(node("h3", `${operation.action} / ${operation.deploymentId} / ${operation.target}`), badge(operation.status));
    card.append(title, node("small", `${operation.id} / ${new Date(operation.createdAt).toLocaleString()}`));
    for (const result of operation.results) {
      const line = node("p");
      line.append(node("strong", `${result.platform}: `), badge(result.status));
      if (result.error) line.append(node("span", ` ${result.error.code}: ${result.error.message}`));
      if (result.url) line.append(" ", appLink(result.url));
      card.append(line);
    }
    return card;
  }) : [node("p", "No operations recorded.", "empty")]));
}

function deploymentCard(deployment, entries) {
  const card = node("article", undefined, "deployment");
  const busy = submitting || operations.some((operation) => operation.deploymentId === deployment.id && pending(operation));
  const heading = node("div", undefined, "heading");
  heading.append(node("h3", deployment.id), badge(busy ? "operation pending" : "ready for action"));
  card.append(heading);
  for (const { platform, instance } of entries) {
    card.append(node("p", `${platform}: ${instance.custom?.image ?? instance.profile}${instance.custom?.resolvedImage ? ` / pinned ${instance.custom.resolvedImage.slice(0, 19)}` : ""}${instance.hostPort ? ` / localhost:${instance.hostPort}` : platform === "windows" ? " / private NAT" : ""}`, "muted"));
  }
  card.append(inventoryTable(entries, deployment.id));
  const toolbar = node("div", undefined, "toolbar");
  const label = node("label", "Action target", "inline");
  const target = node("select");
  target.setAttribute("aria-label", `Action target for ${deployment.id}`);
  const deployed = entries.map((entry) => entry.platform);
  if (deployed.length === 2) target.append(new Option("Both platforms", "both"));
  for (const platform of deployed) target.append(new Option(platform, platform));
  if ([...target.options].some((option) => option.value === selections.get(deployment.id))) target.value = selections.get(deployment.id);
  target.addEventListener("change", () => selections.set(deployment.id, target.value));
  label.append(target);
  toolbar.append(label);
  for (const action of ["start", "stop", "restart", "edit", "delete"]) {
    const button = node("button", action === "edit" ? "Edit / add platform" : action[0].toUpperCase() + action.slice(1), action === "delete" ? "danger" : "secondary");
    button.disabled = busy;
    button.addEventListener("click", () => {
      if (action === "edit") openEditor(deployment, target.value);
      else void lifecycle(deployment.id, action, target.value);
    });
    toolbar.append(button);
  }
  card.append(toolbar);
  const logs = node("div", undefined, "toolbar");
  for (const platform of deployed) {
    const button = node("button", `${platform} logs`, "secondary");
    button.addEventListener("click", () => void showLogs(deployment.id, platform, card));
    logs.append(button);
  }
  card.append(logs);
  for (const platform of deployed) {
    const view = logViews.get(`${deployment.id}/${platform}`);
    if (view) card.append(view.panel);
  }
  return card;
}

async function refresh() {
  if (!connected) return;
  if (refreshTask) return refreshTask;
  clearTimeout(timer);
  const current = session;
  const task = (async () => {
    const [nextDeployments, nextOperations, inventory, nextProfiles, nextBuilds] = await Promise.all([
      api("/v1/deployments"), api("/v1/operations"), api("/v1/containers?target=both"), api("/v1/profiles"), api("/v1/builds")
    ]);
    if (current !== session) return;
    deployments = nextDeployments;
    operations = nextOperations;
    runtimes = inventory.runtimes;
    builds = nextBuilds;
    const signature = JSON.stringify(nextProfiles);
    if (signature !== profileSignature) {
      profiles = nextProfiles;
      profileSignature = signature;
      configureCreate();
    }
    render();
    if (!$("test-center").hidden) await refreshTests();
    $("updated").textContent = `Last refreshed ${new Date().toLocaleTimeString()}. Inventory is live; deployment specifications are desired state.`;
  })();
  refreshTask = task;
  try {
    await task;
  } finally {
    if (current === session) {
      refreshTask = undefined;
      if (connected && !idle) timer = setTimeout(() => {
        if (pauseIfIdle()) return;
        void refresh().catch((error) => {
          if (current === session && error.name !== "AbortError") message(`Refresh failed; displayed data may be stale. ${error.message}`, true);
        });
      }, 5000);
    }
  }
}

async function mutate(path, method, data) {
  if (submitting) return;
  submitting = true;
  const current = session;
  try {
    const operation = await api(path, method, data);
    if (current !== session) return;
    message(`Accepted ${operation.action} for ${operation.deploymentId} (${operation.target}). Follow operation history for the final outcome.`);
    // Let any older inventory request finish before fetching the accepted operation.
    try {
      if (refreshTask) await refreshTask;
      await refresh();
    } catch (error) {
      if (current === session && error.name !== "AbortError") {
        message(`Operation ${operation.id} was accepted, but refresh failed: ${error.message}. Refresh before retrying.`, true);
      }
    }
    return operation;
  } finally {
    submitting = false;
    if (current === session && connected) render();
  }
}

async function lifecycle(id, action, target) {
  if (["delete", "restart", "stop"].includes(action) &&
      !confirm(`${action.toUpperCase()} ${id} on ${target}? ${action === "delete" ? "Data volumes will be retained." : "The selected applications will be interrupted."}`)) return;
  try {
    const path = `/v1/deployments/${encodeURIComponent(id)}`;
    await mutate(action === "delete" ? `${path}?target=${target}` : `${path}/${action}`,
      action === "delete" ? "DELETE" : "POST", action === "delete" ? undefined : { target });
  } catch (error) {
    if (error.name !== "AbortError") message(error.message, true);
  }
}

function openEditor(deployment, target) {
  editing = deployment.id;
  $("edit-title").textContent = `Update ${deployment.id}`;
  $("edit-target").value = target;
  $("edit-profile").value = "";
  options($("edit-profile"), target, true);
  $("edit-port").value = "";
  $("edit-port").disabled = target === "windows";
  $("edit-error").textContent = "";
  $("editor").showModal();
}

async function showLogs(id, platform, card) {
  const current = session;
  const key = `${id}/${platform}`;
  let view = logViews.get(key);
  if (!view) {
    const panel = node("section", undefined, "deployment-logs");
    panel.setAttribute("aria-label", `${platform} logs for ${id}`);
    const heading = node("div", undefined, "heading");
    const close = node("button", "Close logs", "secondary");
    const output = node("pre");
    view = { panel, output, request: 0 };
    const ownView = view;
    close.addEventListener("click", () => { ownView.request++; panel.hidden = true; });
    heading.append(node("h4", `${platform} logs`), close);
    panel.append(heading, node("p", "Container output and related management-service events. Last 100 entries; click the OS logs button again to refresh. Management events are kept in memory for this backend process.", "muted"), output);
    logViews.set(key, view);
  }
  card.append(view.panel);
  const request = ++view.request;
  view.panel.hidden = false;
  view.output.textContent = "Loading...";
  try {
    const result = await api(`/v1/deployments/${encodeURIComponent(id)}/logs?platform=${platform}&tail=100`);
    if (current === session && logViews.get(key) === view && request === view.request) {
      const management = (result.management ?? []).map((entry) => `${entry.timestamp} [${entry.level}] ${entry.message}`).join("\n");
      view.output.textContent = `CONTAINER LOGS\n${result.containerError ? `Unable to read container logs (${result.containerError.code}): ${result.containerError.message}` : result.text || "No container log output."}\n\nMANAGEMENT SERVICE LOGS\n${management || "No related management events recorded in this backend process."}`;
    }
  } catch (error) {
    if (current === session && logViews.get(key) === view && request === view.request && error.name !== "AbortError") view.output.textContent = `Unable to load logs: ${error.message}`;
  }
}

async function connect(launchToken) {
  disconnect();
  const current = session;
  const button = $("reconnect");
  button.disabled = true;
  try {
    if (launchToken !== undefined) {
      await api("/v1/session", "POST", { launchToken });
    } else {
      await api("/v1/session");
    }
    if (current !== session) return;
    connected = true;
    watchBackend();
    lastActivity = Date.now();
    activitySinceHeartbeat = true;
    idleTimer = setTimeout(pauseIfIdle, 15 * 60 * 1000);
    heartbeatTimer = setInterval(() => { void sendHeartbeat(); }, 30_000);
    void sendHeartbeat();
    $("workspace").hidden = false;
    $("login").hidden = true;
    $("disconnect").hidden = false;
    $("restart-backend").hidden = false;
    $("stop-backend").hidden = false;
    $("show-history").hidden = false;
    $("show-tests").hidden = false;
    $("create-fields").disabled = false;
    $("connection").textContent = "Connected / localhost";
    message("Connected. Runtime access failures appear in the overview.");
    try { await refresh(); }
    catch (error) {
      if (current === session && error.name !== "AbortError") message(`Connected, but inventory refresh failed: ${error.message}`, true);
    }
  } catch (error) {
    if (current === session && error.name !== "AbortError") {
      disconnect();
      message(`Connection failed: ${error.message}`, true);
    }
  } finally {
    button.disabled = false;
  }
}

function testAction(button, work) {
  button.addEventListener("click", () => { void testRequest(button, work); });
}

async function testRequest(button, work) {
  const current = session;
  button.disabled = true;
  try { await work(); }
  catch (error) {
    if (current === session && error.name !== "AbortError") message(`Test Center: ${error.message}`, true);
  } finally { button.disabled = false; }
}

function configureTests() {
  const kind = $("test-source-kind").value;
  const target = $("test-target").value;
  const select = $("test-source");
  const previous = select.value;
  const choices = kind === "deployment" ? deployments.filter((entry) => selectedPlatforms(target).every((os) => entry.instances[os]))
    : kind === "image" ? profiles.filter((entry) => selectedPlatforms(target).every((os) => entry.platforms.includes(os))) : [];
  select.replaceChildren(...choices.map((entry) => new Option(entry.id, entry.id)));
  if ([...select.options].some((option) => option.value === previous)) select.value = previous;
  $("test-mode-note").textContent = kind === "deployment"
    ? "Read-only checks on the selected existing containers. No start, stop, recreation, or cleanup."
    : kind === "project" ? "Build/import this project with the existing LCM project workflow (MCP or CLI), then select its registered image here. Direct project builds and advanced lifecycle suites are not included in this release."
      : "Create disposable containers using immutable image IDs and temporary Linux ports, then automatically remove only those containers. Existing deployments are untouched.";
  $("test-review").disabled = !choices.length;
  $("test-environment-refs").disabled = kind !== "image";
  if (!choices.length && kind !== "project") $("test-mode-note").textContent += " No application supports every selected platform.";
}

async function checkTestEnvironment() {
  const current = session;
  const result = await api(`/v1/tests/environment?target=${$("test-target").value}`);
  if (current !== session) return;
  $("test-environment-results").replaceChildren(...result.platforms.map((entry) => {
    const card = node("article");
    card.append(node("h3", entry.platform), badge(entry.available ? "available" : "blocked"),
      node("p", entry.available ? `Configured runtime reachable (${entry.selection}).` : entry.error?.message, "muted"));
    return card;
  }));
}

async function refreshTests() {
  const current = session;
  const request = ++testRefreshId;
  const runs = await api("/v1/tests/runs");
  if (current !== session || request !== testRefreshId) return;
  testRuns = runs;
  configureTests();
  const signature = JSON.stringify(runs);
  if (testSignature !== signature) {
    testSignature = signature;
    renderTestRuns();
  }
}

function renderTestRuns() {
  $("test-runs").replaceChildren(...testRuns.map((run) => {
    const card = node("article", undefined, "operation");
    const heading = node("div", undefined, "heading");
    const open = node("button", "View results", "secondary");
    open.addEventListener("click", () => { selectedTestRun = run.id; renderTestDetail(); $("test-detail-title").focus(); });
    heading.append(node("h3", `${run.definition.name} / ${run.definition.target}`), badge(run.status), open);
    card.append(heading, node("p", `${new Date(run.createdAt).toLocaleString()} / ${run.definition.source.kind}: ${run.definition.source.id} / Cleanup: ${run.cleanup.status}`, "muted"));
    return card;
  }));
  if (!testRuns.length) $("test-runs").append(node("p", "No test runs yet.", "empty"));
  renderTestDetail();
}

function renderTestDetail() {
  const run = testRuns.find((entry) => entry.id === selectedTestRun);
  $("test-detail").hidden = !run;
  if (!run) return;
  $("test-detail-title").textContent = `${run.definition.name} / ${run.definition.target} / ${run.status}`;
  $("test-detail-title").setAttribute("tabindex", "-1");
  const content = $("test-detail-content");
  const toolbar = node("div", undefined, "toolbar");
  const exporting = node("a", "Export JSON report");
  exporting.href = `/v1/tests/runs/${run.id}/report`;
  exporting.download = `lcm-test-${run.id}.json`;
  toolbar.append(exporting);
  if (["pending", "running"].includes(run.status)) {
    const cancel = node("button", run.cancelRequested ? "Cancellation requested" : "Cancel run", "danger");
    cancel.disabled = run.cancelRequested;
    testAction(cancel, async () => {
      await api(`/v1/tests/runs/${run.id}/cancel`, "POST", {});
      await refreshTests();
    });
    toolbar.append(cancel);
  } else {
    for (const result of run.results.filter((entry) => entry.status !== "passed")) {
      const retry = node("button", `Retry ${result.platform}`, "secondary");
      testAction(retry, async () => {
        const current = session;
        const review = await api(`/v1/tests/runs/${run.id}/retry`, "POST", { platform: result.platform });
        if (current === session) showTestReview(review);
      });
      toolbar.append(retry);
    }
    if (run.resources.some((entry) => !entry.removed)) {
      const cleanup = node("button", "Clean up tracked resources", "danger");
      testAction(cleanup, async () => {
        if (!confirm("Remove only this run's tracked disposable containers? Existing deployments and images will not be deleted.")) return;
        await api(`/v1/tests/runs/${run.id}/cleanup`, "POST", {});
        await refreshTests();
      });
      toolbar.append(cleanup);
    }
  }
  const wrap = node("div", undefined, "table-wrap");
  const table = node("table");
  const head = node("tr");
  head.append(node("th", "Check"), ...run.results.map((entry) => node("th", entry.platform)));
  const thead = node("thead"); thead.append(head);
  const tbody = node("tbody");
  const names = [...new Set(run.results.flatMap((entry) => entry.checks.map((check) => check.name)))];
  for (const name of names) {
    const row = node("tr"); row.append(node("th", name));
    for (const result of run.results) {
      const check = result.checks.find((entry) => entry.name === name);
      const cell = node("td");
      cell.append(badge(check?.status ?? "skipped"));
      if (check?.durationMs !== undefined) cell.append(node("small", `${(check.durationMs / 1000).toFixed(2)}s`));
      if (check?.message) cell.append(node("small", check.message));
      row.append(cell);
    }
    tbody.append(row);
  }
  table.append(thead, tbody); wrap.append(table);
  const diagnostics = node("details");
  diagnostics.append(node("summary", "View diagnostics, identities, and recorded environment"));
  diagnostics.append(node("pre", JSON.stringify({
    runId: run.id, environment: run.environment, definition: run.definition,
    results: run.results.map(({ platform, imageId, containerId, logs, diagnosticError }) => ({ platform, imageId, containerId, logs, diagnosticError })),
    resources: run.resources.map(({ platform, deploymentId, containerId, removed }) => ({ platform, deploymentId, containerId, removed }))
  }, null, 2)));
  content.replaceChildren(toolbar, node("p", `Cleanup: ${run.cleanup.status}${run.cleanup.errors.length ? ` / ${run.cleanup.errors.join("; ")}` : ""}`,
    run.cleanup.status === "failed" ? "error" : "muted"), wrap, diagnostics);
}

function showTestReview(review) {
  testReview = review;
  const content = $("test-review-content");
  content.replaceChildren(node("p", `${review.definition.name} / ${review.definition.target} / ${review.definition.suite}`),
    node("p", review.effects),
    node("p", `Application check budget: about ${Math.ceil(review.estimatedDurationMs / 1000)} seconds, plus runtime/cleanup commands (each command timeout: ${review.commandTimeoutMs / 1000}s). Linux: ${review.environment.linuxSession}. Windows: ${review.environment.windowsContext}.`, "muted"),
    node("p", review.warning, "muted"));
  for (const result of review.results) {
    content.append(node("h3", `${result.platform} prerequisites`));
    for (const check of result.checks.slice(0, 3)) {
      const line = node("p");
      line.append(badge(check.status), node("span", ` ${check.name}${check.message ? `: ${check.message}` : ""}`));
      content.append(line);
    }
  }
  content.append(node("pre", JSON.stringify({ resources: review.resources, definition: review.definition }, null, 2)));
  $("test-review-dialog").showModal();
}

testAction($("show-tests"), async () => {
  $("home").hidden = true; $("test-center").hidden = false;
  $("test-center-title").focus();
  configureTests();
  await Promise.all([checkTestEnvironment(), refreshTests()]);
});
$("tests-home").addEventListener("click", () => { $("home").hidden = false; $("test-center").hidden = true; $("show-tests").focus(); });
testAction($("tests-check"), checkTestEnvironment);
testAction($("tests-refresh"), refreshTests);
for (const id of ["test-source-kind", "test-target"]) $(id).addEventListener("change", configureTests);
$("test-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void testRequest($("test-review"), async () => {
    const kind = $("test-source-kind").value;
    if (!["image", "deployment"].includes(kind)) throw new Error("Build/import the local project first, then select its registered image.");
    const definition = {
      name: $("test-name").value, source: { kind, id: $("test-source").value }, target: $("test-target").value,
      suite: $("test-suite").value, readinessPath: $("test-readiness-path").value,
      startupTimeoutMs: Number($("test-timeout").value) * 1000, stabilityMs: Number($("test-stability").value) * 1000,
      assertions: JSON.parse($("test-assertions").value), environment: kind === "image" ? JSON.parse($("test-environment-refs").value) : {}
    };
    const current = session;
    const review = await api("/v1/tests/review", "POST", definition);
    if (current === session) showTestReview(review);
  });
});
$("test-review-close").addEventListener("click", () => { testReview = undefined; $("test-review-dialog").close(); });
testAction($("test-run-confirm"), async () => {
  if (!testReview) throw new Error("Review the execution first.");
  const current = session;
  const run = await api("/v1/tests/runs", "POST", { reviewId: testReview.reviewId });
  if (current !== session) return;
  testReview = undefined;
  selectedTestRun = run.id;
  $("test-review-dialog").close();
  message("Test run accepted. Follow per-platform results and cleanup status; acceptance is not a pass.");
  await refreshTests();
});

$("reconnect").addEventListener("click", () => { void connect(); });
$("restart-backend").addEventListener("click", async () => {
  if (!confirm("Restart the management backend? Running containers will not be stopped.")) return;
  const current = session;
  const button = $("restart-backend");
  button.disabled = true;
  try {
    const previous = await api("/v1/backend");
    await api("/v1/backend/restart", "POST");
    if (current === session) void reconnectBackend(previous.instanceId);
  } catch (error) {
    if (current === session && error.name !== "AbortError") message(`Backend restart failed: ${error.message}`, true);
  } finally {
    $("workspace").inert = false;
    button.disabled = false;
  }
});
$("stop-backend").addEventListener("click", async () => {
  if (!confirm("Stop the management backend? Running containers will not be stopped.")) return;
  try {
    await api("/v1/backend/stop", "POST");
    backendStopped();
  } catch (error) {
    if (error.name !== "AbortError") message(`Backend stop failed: ${error.message}`, true);
  }
});
$("disconnect").addEventListener("click", async () => {
  try {
    await api("/v1/session", "DELETE");
    disconnect();
    message("Signed out. Launch Local Container Management again for a new sign-in link.");
  } catch (error) {
    if (error.name !== "AbortError") message(`Sign-out failed: ${error.message}`, true);
  }
});
$("filter").addEventListener("change", render);
$("state-filter").addEventListener("change", render);
$("create-target").addEventListener("change", configureCreate);
$("create-profile").addEventListener("change", configureCreateImage);
$("show-history").addEventListener("click", () => $("operation-history").showModal());
$("close-history").addEventListener("click", () => $("operation-history").close());
$("clear-history").addEventListener("click", async () => {
  if (!confirm("Clear completed operation and build history? Queued/running work, deployments and images will be retained.")) return;
  const current = session;
  $("clear-history").disabled = true;
  try {
    const result = await api("/v1/operations", "DELETE");
    if (current !== session) return;
    if (refreshTask) await refreshTask;
    await refresh();
    message(`Cleared ${result.cleared} completed history records; retained ${result.retained} active records.`);
  } catch (error) {
    if (current === session && error.name !== "AbortError") message(`Could not clear history: ${error.message}`, true);
  } finally { $("clear-history").disabled = false; }
});

$("refresh").addEventListener("click", () => {
  void refresh().then(() => message("Inventory refreshed.")).catch((error) => {
    if (error.name !== "AbortError") message(`Refresh failed: ${error.message}`, true);
  });
});
$("create-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const current = session;
  const button = $("create-submit");
  button.disabled = true;
  try {
    const target = $("create-target").value;
    const profile = $("create-profile").value;
    if (![...$("create-profile").options].some((option) => option.value === profile)) {
      throw new Error("Select available Container images for this target.");
    }
    const operation = await mutate("/v1/deployments", "POST", {
      id: $("deployment-id").value, target, profile
    });
    if (operation && current === session) $("deployment-id").value = "";
  } catch (error) {
    if (error.name !== "AbortError") message(error.message, true);
  } finally {
    button.disabled = !$("create-profile").options.length;
  }
});
$("edit-target").addEventListener("change", () => {
  options($("edit-profile"), $("edit-target").value, true);
  $("edit-port").disabled = $("edit-target").value === "windows";
});
$("cancel-edit").addEventListener("click", () => $("editor").close());
$("edit-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const target = $("edit-target").value;
  const profile = $("edit-profile").value;
  const port = target !== "windows" ? $("edit-port").value : "";
  if (!profile && !port) {
    $("edit-error").textContent = "Select Container images or enter a Linux host port.";
    return;
  }
  $("save-edit").disabled = true;
  try {
    const operation = await mutate(`/v1/deployments/${encodeURIComponent(editing)}`, "PATCH", {
      target, ...(profile ? { profile } : {}), ...(port ? { linuxHostPort: Number(port) } : {})
    });
    if (operation) $("editor").close();
  } catch (error) {
    if (error.name !== "AbortError") $("edit-error").textContent = error.message;
  } finally {
    $("save-edit").disabled = false;
  }
});
for (const event of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"]) {
  document.addEventListener(event, activity, { passive: true });
}

{
  const launchToken = new URLSearchParams(location.hash.slice(1)).get("launch");
  if (launchToken !== null) history.replaceState(null, "", location.pathname + location.search);
  void connect(launchToken ?? undefined);
}
