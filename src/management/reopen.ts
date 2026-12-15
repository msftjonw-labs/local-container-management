export async function reopenDashboard(port: number, apiKey: string, openBrowser = true): Promise<boolean> {
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/v1/${openBrowser ? "browser" : "session"}`, {
      method: openBrowser ? "POST" : "GET", headers: { "X-Api-Key": apiKey }, redirect: "error", signal: AbortSignal.timeout(20_000)
    });
  } catch (error) {
    if (error instanceof TypeError && error.cause instanceof Error && "code" in error.cause && error.cause.code === "ECONNREFUSED") return false;
    throw new Error("Cannot contact the existing backend. Check whether it is restarting or the configured port is in use.");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("An existing listener could not accept the launch request. Check its version, saved credentials, and configured port, or stop it before launching again.");
  }
  const result: unknown = await response.json();
  const field = openBrowser ? "opened" : "authenticated";
  if (!result || typeof result !== "object" || !(field in result) || Reflect.get(result, field) !== true) {
    throw new Error(`The existing listener did not confirm ${openBrowser ? "opening the dashboard" : "authenticated backend access"}.`);
  }
  return true;
}
