import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_AGE = 7 * 24 * 60 * 60;

/** The password hash binds cookies to the current gate password for revocation. */
function signature(value: string, secret: string, passwordHash: string): string {
  return createHmac("sha256", secret).update(`${passwordHash}\n${value}`).digest("hex");
}

export function accessCookie(secret: string, passwordHash: string, secure: boolean, now = Date.now()): string {
  const value = String(Math.floor(now / 1000) + MAX_AGE);
  return `site_access=${value}.${signature(value, secret, passwordHash)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE}${secure ? "; Secure" : ""}`;
}

export function hasAccess(cookie: string | null, secret: string, passwordHash: string, now = Date.now()): boolean {
  if (!secret || !passwordHash) return false;
  const value = cookie?.split(";").map(part => part.trim()).find(part => part.startsWith("site_access="))?.slice(12);
  const match = /^(\d{10})\.([a-f0-9]{64})$/.exec(value ?? "");
  if (!match) return false;
  const expires = Number(match[1]);
  const seconds = Math.floor(now / 1000);
  if (expires <= seconds || expires > seconds + MAX_AGE) return false;
  return timingSafeEqual(Buffer.from(match[2], "hex"), Buffer.from(signature(match[1], secret, passwordHash), "hex"));
}

export function accessDestination(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || /[\\\r\n]/.test(value)) return "/";
  const parsed = new URL(value, "https://battleai.invalid");
  if (parsed.origin !== "https://battleai.invalid" || parsed.pathname === "/site-access") return "/";
  return parsed.pathname + parsed.search;
}
