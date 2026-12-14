import { describe, expect, it } from "vitest";
import { accessCookie, accessDestination, hasAccess } from "../../src/cloudflare/access.js";
import { hashPassword, verifyPassword } from "../../src/cloudflare/passwords.js";

describe("private demo access", () => {
  const now = 1_797_000_000_000;
  const cookie = accessCookie("test-signing-key", "test-password-hash", true, now);
  it("accepts a signed, unexpired cookie and sets browser protections", () => {
    expect(hasAccess(cookie, "test-signing-key", "test-password-hash", now)).toBe(true);
    for (const attribute of ["HttpOnly", "SameSite=Lax", "Secure", "Path=/"]) expect(cookie).toContain(attribute);
  });
  it("rejects missing, forged, expired and rotated credentials", () => {
    expect(hasAccess(null, "test-signing-key", "test-password-hash", now)).toBe(false);
    expect(hasAccess(cookie.replace(/\.[a-f0-9]/, ".z"), "test-signing-key", "test-password-hash", now)).toBe(false);
    expect(hasAccess(cookie, "test-signing-key", "test-password-hash", now + 8 * 86400000)).toBe(false);
    expect(hasAccess(cookie, "new-key", "test-password-hash", now)).toBe(false);
    expect(hasAccess(cookie, "test-signing-key", "new-password-hash", now)).toBe(false);
  });
  it.each(["https://evil.invalid", "//evil.invalid", "/\\evil.invalid", "/site-access", "/\r\nevil"])("does not redirect outside the app: %s", value => {
    expect(accessDestination(value)).toBe("/");
  });
  it("preserves a relative match destination", () => {
    expect(accessDestination("/matches/abc?seq=3")).toBe("/matches/abc?seq=3");
  });
  it("salts passwords, verifies the correct value, and rejects invalid encodings", async () => {
    const first = await hashPassword("test-only-password");
    expect(await hashPassword("test-only-password")).not.toBe(first);
    expect(await verifyPassword(first, "test-only-password")).toBe(true);
    expect(await verifyPassword(first, "wrong-password")).toBe(false);
    expect(await verifyPassword("scrypt:999999999:8:5:bad:bad", "test-only-password")).toBe(false);
  });
});
