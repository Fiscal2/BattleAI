import { existsSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs';
import { randomBytes, scryptSync } from 'node:crypto';

// Local-only fixture credentials. Never uploaded by Wrangler or used in production.
if (!existsSync('.dev.vars')) {
  const salt = randomBytes(16);
  const key = scryptSync('classroom-demo-local-only', salt, 32, { N: 16384, r: 8, p: 5, maxmem: 32 * 1024 * 1024 });
  const hash = `scrypt:16384:8:5:${salt.toString('hex')}:${key.toString('hex')}`;
  writeFileSync('.dev.vars', `SITE_PASSWORD_HASH=${JSON.stringify(hash)}\nSITE_SESSION_SECRET=${JSON.stringify(randomBytes(32).toString('hex'))}\n`, { mode: 0o600 });
  console.log('Prepared local-only demo access. Password: classroom-demo-local-only');
}

// An empty local placeholder exposes the optional secret binding to Wrangler types.
if (!/^OPENROUTER_API_KEY=/m.test(readFileSync(".dev.vars", "utf8"))) {
  appendFileSync(".dev.vars", '\nOPENROUTER_API_KEY=""\n');
}
