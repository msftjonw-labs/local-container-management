import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ManagementError } from "./models.ts";

const launchLifetime = 2 * 60_000;
const sessionLifetime = 8 * 60 * 60_000;
const digest = (value: string) => createHash("sha256").update(value).digest();

export class DashboardSessions {
  private launch: { hash: Buffer; expires: number } | undefined;
  private readonly sessions = new Map<string, number>();
  private readonly cookieName: string;
  private readonly clock: () => number;

  constructor(cookieName = "LocalContainerManagementSession", clock: () => number = Date.now) {
    if (!/^[A-Za-z0-9]+$/.test(cookieName)) throw new Error("Invalid session cookie name.");
    this.cookieName = cookieName;
    this.clock = clock;
  }

  launchToken(): string {
    const token = randomBytes(32).toString("hex");
    this.launch = { hash: digest(token), expires: this.clock() + launchLifetime };
    return token;
  }

  exchange(token: string): string {
    if (!this.launch || this.clock() >= this.launch.expires || !timingSafeEqual(this.launch.hash, digest(token))) {
      throw new ManagementError(401, "invalid_launch_token", "Sign-in link is invalid, expired, or already used. Launch Local Container Management again for a new link.");
    }
    this.launch = undefined;
    for (const [hash, expires] of this.sessions) {
      if (this.clock() >= expires) this.sessions.delete(hash);
    }
    if (this.sessions.size >= 32) throw new ManagementError(429, "session_limit", "Too many active dashboard sessions. Sign out of an existing session or restart the backend.");
    const session = randomBytes(32).toString("hex");
    this.sessions.set(digest(session).toString("hex"), this.clock() + sessionLifetime);
    return `${this.cookieName}=${session}; HttpOnly; SameSite=Strict; Path=/v1`;
  }

  private sessionHash(cookie: string | undefined): string | undefined {
    const values = cookie?.split(";").map((part) => part.trim())
      .filter((part) => part.startsWith(`${this.cookieName}=`));
    if (values?.length !== 1) return undefined;
    const token = values[0]?.slice(this.cookieName.length + 1);
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return undefined;
    return digest(token).toString("hex");
  }

  authenticated(cookie: string | undefined): boolean {
    const hash = this.sessionHash(cookie);
    if (!hash) return false;
    const expires = this.sessions.get(hash);
    if (expires === undefined) return false;
    if (this.clock() >= expires) {
      this.sessions.delete(hash);
      return false;
    }
    return true;
  }

  revoke(cookie: string | undefined): string {
    const hash = this.sessionHash(cookie);
    if (hash) this.sessions.delete(hash);
    return `${this.cookieName}=; HttpOnly; SameSite=Strict; Path=/v1; Max-Age=0`;
  }
}
