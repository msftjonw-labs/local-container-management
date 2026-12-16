# Test Center

Open the existing dashboard and select **Tests**. Test Center uses the same
backend, authentication, and durable store; there is no separate frontend service.
Closing the browser does not cancel accepted runs.

## First useful release

- Read-only runtime/environment checks for the configured Linux WSLc session and
  Windows Docker context. These are prerequisites, not application results.
- Registered images: isolated disposable containers on Linux, Windows, or both.
  Configured profiles and built/imported catalog images are supported.
- Existing deployments: explicitly selected, read-only HTTP/container checks.
  Stopped containers are reported as failing; they are not automatically started.
- Readiness: container running, HTTP 2xx before the startup deadline, then
  continued running during the selected stability window.
- Functional: the same readiness checks plus user-defined GET status/body
  assertions.
- Cross-platform comparison: the same assertions must pass independently on
  both platforms. This does not compare response bodies for byte equality.
- Durable per-platform/check results, timings, image/container identities,
  redacted bounded logs, cancellation, retry review, tracked cleanup, and JSON
  report export.

Direct local-project execution and lifecycle/persistence/load/soak/CI suites are
not part of this release. For projects, build/import first using existing MCP
tools or `lcm project build`, then select the registered image. The existing
`lcm doctor`/project inspection workflow checks builders before building. Builders
are not required by Test Center to test an already registered image.

## Running a test

1. Select the execution mode, application, target, and suite.
2. Set the readiness path, startup deadline (1–120 seconds), and stability window
   (1–30 seconds).
3. For functional/comparison suites, provide up to 12 assertions, for example:

   ```json
   [
     { "path": "/healthz", "status": 200 },
     { "path": "/version", "status": 200, "bodyIncludes": "1.0" }
   ]
   ```

4. Optionally supply isolated test environment **references**, not values:

   ```json
   { "API_KEY": "LCM_TEST_API_KEY" }
   ```

   The referenced variable must already exist in the backend process environment.
   Configured profiles requiring environment mappings must receive explicit test
   references. LCM never automatically copies profile or imported-image
   environment values into disposable containers. Existing-deployment tests cannot
   alter environment.
5. Select **Review and run**. Inspect prerequisite results, pinned image IDs,
   selected runtimes, generated names, temporary Linux localhost ports, effects,
   cleanup, and application-check budget. Runtime commands and cleanup add their
   own configured timeouts. Review expires after five minutes.
6. Confirm. Acceptance is not completion. Follow **Active runs and history** and
   **View results** for the final outcome and separate cleanup status.

Paths must be relative application paths beginning with `/`, not full URLs,
protocol-relative URLs, traversal paths, or paths with queries/fragments.
Assertions use GET only, have a five-second request timeout, and do not follow
redirects. Body matching is a case-sensitive substring check limited to a 64 KiB
response. No response bodies are stored. Use non-sensitive expected text because
the definition itself is retained in history/reports.

Only runtime-derived loopback Linux addresses and private IPv4 Windows addresses
are accepted. LCM does not accept an arbitrary probe URL or send authentication
headers. GET requests can still have application side effects; use endpoints you
trust. Image-default entrypoints, environment, users, and other image behavior
still apply: disposable containers are not a sandbox for untrusted images.

## Safety and cleanup

Disposable containers:

- Use unique run-owned names and immutable, OS/amd64-validated image IDs.
- Are recorded before creation so interrupted/ambiguous creation can be inspected.
- Do not use deployment profiles' persistent mounts or production data.
- Reject images declaring `VOLUME` mounts, which would otherwise create
  untracked anonymous volumes.
- Are automatically stopped/removed after completion, failure, or cancellation.
  Images and unrelated containers/volumes are never deleted.
- Require matching manager/deployment ownership and, when recorded, exact
  container identity before cleanup. A replaced container is left untouched and
  cleanup is reported failed.

Existing deployments are always read-only in this release. There is no hidden
confirmation that enables stop/start/recreation. A future lifecycle suite must
explicitly handle the fact that LCM restart recreates containers and can discard
writable-layer data.

One test run or cleanup is accepted at a time. Tests share the backend work queue
with deployment/build jobs, block conflicting new mutations, and keep the backend
alive through cleanup. Cancellation stops scheduling checks and aborts HTTP waits;
in-flight native runtime commands finish or reach their configured timeout before
cleanup. Graceful backend shutdown cancels tests and drains cleanup. After an
unexpected shutdown, unfinished runs remain **Interrupted**, and interrupted
cleanup is explicitly failed/retryable rather than reported complete.

Cleanup failures do not replace assertion outcomes. Use **Clean up tracked
resources** to retry only recorded resources after inspecting the error. A run
can have passing checks and failed cleanup; inspect both before considering the
work finished.

History retains the most recent 50 resource-free runs and up to 50 additional
records with unremoved resources (maximum 100). At the resource limit, further
runs are blocked until cleanup succeeds. Each platform retains at most 50 log
lines requested from the runtime, truncated to 8 KiB. Known referenced secrets
and common credential assignments are redacted; arbitrary application output
cannot be guaranteed secret-free. Do not log secrets, and review reports before
sharing them.

Outcomes are **Passed**, **Failed**, **Blocked**, **Skipped**, **Cancelled**, and
**Interrupted**, with pending/running progress states. If either platform is
blocked or fails, a comparison is not passed. A passing run proves only its
recorded assertions in that environment, never blanket production readiness.

## Authenticated API

All routes use the existing dashboard session/CSRF rules or management API key.
They are not new MCP or CLI commands.

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/v1/tests/environment?target=both` | Runtime prerequisites; `linux`/`windows` also supported |
| POST | `/v1/tests/review` | Validate a definition and prepare a read-only execution review |
| POST | `/v1/tests/runs` | Accept `{ "reviewId": "<uuid>" }`; returns 202 and Location |
| GET | `/v1/tests/runs` | Bounded history, newest first |
| GET | `/v1/tests/runs/<id>` | Progress/results snapshot |
| POST | `/v1/tests/runs/<id>/cancel` | Request cancellation; body `{}` |
| POST | `/v1/tests/runs/<id>/cleanup` | Retry tracked cleanup; body `{}` |
| POST | `/v1/tests/runs/<id>/retry` | New review for `{ "platform": "linux" }` or Windows |
| GET | `/v1/tests/runs/<id>/report` | Download the persisted JSON result |

Review definition example:

```json
{
  "name": "checkout comparison",
  "source": { "kind": "image", "id": "checkout" },
  "target": "both",
  "suite": "comparison",
  "readinessPath": "/healthz",
  "startupTimeoutMs": 30000,
  "stabilityMs": 2000,
  "assertions": [{ "path": "/version", "status": 200, "bodyIncludes": "1.0" }],
  "environment": {}
}
```

For read-only deployment checks, use `"source": { "kind": "deployment", "id":
"<deployment-id>" }`. Definition/environment snapshots are not editable after
submission. Retry creates a new run through a new review, links it to the old run,
and shows newly resolved image IDs; the original results remain unchanged.

## Validating the feature branch independently

Keep the installed/main backend unchanged. Run the feature branch with a
**separate port and state directory**; do not point an older main-branch binary
at Test Center state, which includes additional schema fields.

From the feature checkout, in a normal-account PowerShell terminal:

```powershell
npm.cmd run check
npm.cmd run build
$env:Management__Port = '9092'
$env:Management__Directory = Join-Path (Get-Location) 'data\test-center'
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try {
  $rng.GetBytes($bytes)
  $env:Management__ApiKey = [Convert]::ToBase64String($bytes)
} finally {
  $rng.Dispose()
  Remove-Variable bytes, rng
}
npm.cmd run management:start
```

The browser opens with the existing automatic sign-in flow. The key is not
printed or persisted by this example. Use a dedicated test configuration through
`Management__Config` if needed. A fresh state directory has no imported catalog;
configure test profiles or build/import test images into that backend explicitly.
Do not copy production credentials/data to populate it.

Real container execution is opt-in and mutating: obtain approval, use dedicated
images without volumes/secrets and spare resources, verify Linux and Windows
readiness/functional checks, deliberately test a failed assertion, cancel a run,
and verify tracked containers are gone. Automated fake-runtime tests and browser
smoke tests alone do not establish native WSLc/Windows compatibility.
