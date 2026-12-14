import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

// OWASP's equivalent scrypt setting: N=2^14, r=8, p=5 (16 MiB).
// Derivation runs in an authentication Durable Object, not the Free Worker's
// 10 ms request budget. Local Node accounts continue to use Argon2.
const PREFIX = "scrypt:16384:8:5";
const derive = (password: string, salt: Buffer): Promise<Buffer> => new Promise((resolve, reject) => {
  scrypt(password, salt, 32, { N: 16384, r: 8, p: 5, maxmem: 32 * 1024 * 1024 }, (error, key) => {
    if (error) reject(error);
    else resolve(key);
  });
});

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 8 || password.length > 1024) throw new Error("Invalid password length.");
  const salt = randomBytes(16);
  return `${PREFIX}:${salt.toString("hex")}:${(await derive(password, salt)).toString("hex")}`;
}

export async function verifyPassword(encoded: string, password: string): Promise<boolean> {
  if (password.length > 1024) return false;
  const match = /^scrypt:16384:8:5:([a-f0-9]{32}):([a-f0-9]{64})$/.exec(encoded);
  if (!match) return false;
  const actual = await derive(password, Buffer.from(match[1], "hex"));
  return timingSafeEqual(actual, Buffer.from(match[2], "hex"));
}
