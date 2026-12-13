import { DurableObject } from "cloudflare:workers";
import { serveApplication } from "./application.js";
import { serveAccess } from "./access-handler.js";
import { hashPassword, verifyPassword } from "./passwords.js";

/** Separate objects per hashed identity/IP; no shared password or global lock. */
export class DemoSession extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS limits (scope TEXT PRIMARY KEY, minute INTEGER NOT NULL, minute_count INTEGER NOT NULL, day INTEGER NOT NULL, day_count INTEGER NOT NULL)");
  }

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/site-access") return serveAccess(request, this.env);
    return serveApplication(request, this.env, this.ctx);
  }

  async admit(scope: "http" | "password"): Promise<boolean> {
    const minute = Math.floor(Date.now() / 60_000);
    const day = Math.floor(minute / 1440);
    const minuteLimit = scope === "password" ? 12 : 30;
    const dayLimit = scope === "password" ? 100 : 300;
    const rows = this.ctx.storage.sql.exec<{ minute_count: number; day_count: number }>(
      `INSERT INTO limits (scope, minute, minute_count, day, day_count) VALUES (?, ?, 1, ?, 1)
       ON CONFLICT(scope) DO UPDATE SET
         minute_count = CASE WHEN minute = excluded.minute THEN minute_count + 1 ELSE 1 END,
         day_count = CASE WHEN day = excluded.day THEN day_count + 1 ELSE 1 END,
         minute = excluded.minute, day = excluded.day
       RETURNING minute_count, day_count`, scope, minute, day,
    ).one();
    return rows.minute_count <= minuteLimit && rows.day_count <= dayLimit;
  }

  async hash(password: string): Promise<string> {
    return hashPassword(password);
  }

  async verify(hash: string, password: string): Promise<boolean> {
    return verifyPassword(hash, password);
  }
}
