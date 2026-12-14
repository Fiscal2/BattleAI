import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const sitePassword = 'classroom-demo-local-only';
const origin = 'http://127.0.0.1';

/** Real workerd, D1 and SQLite DOs; every fixture owns and removes its storage. */
export async function recoveryHarness({ openRouter } = {}) {
  const bundlePath = resolve(root, process.env.RECOVERY_WORKER_BUNDLE ?? 'worker-build/worker.js');
  const script = await readFile(bundlePath, 'utf8').catch(error => {
    throw new Error('Build the Worker first: npm run check:cloudflare (or set RECOVERY_WORKER_BUNDLE).', { cause: error });
  });
  const config = JSON.parse(await readFile(join(root, 'wrangler.jsonc'), 'utf8'));
  const directory = await mkdtemp(join(tmpdir(), 'battleai-recovery-'));
  const salt = randomBytes(16);
  const hash = scryptSync(sitePassword, salt, 32, { N: 16384, r: 8, p: 5, maxmem: 32 * 1024 * 1024 });
  const sqliteClasses = new Set(config.migrations.flatMap(m => m.new_sqlite_classes ?? []));
  const unexpectedOutbound = [];
  let runtime;
  let generation = 0;
  const cookies = new Map();
  let httpRequests = 0;

  const options = convertV4MiniflareOptions({
    name: config.name,
    modules: true,
    script,
    scriptPath: bundlePath,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    cf: false,
    telemetry: { enabled: false },
    resourcePersistencePath: join(directory, 'state'),
    unsafeDevRegistryPath: join(directory, 'registry'),
    bindings: {
      ...config.vars,
      // Generated in memory using the same local-only password as .dev.vars.
      SITE_PASSWORD_HASH: `scrypt:16384:8:5:${salt.toString('hex')}:${hash.toString('hex')}`,
      SITE_SESSION_SECRET: randomBytes(32).toString('hex'),
      ...(openRouter ? { OPENROUTER_API_KEY: 'local-fixture-key-not-real' } : {}),
    },
    d1Databases: Object.fromEntries(config.d1_databases.map(db => [db.binding, `recovery-${db.binding}`])),
    durableObjects: Object.fromEntries(config.durable_objects.bindings.map(binding => [binding.name, {
      className: binding.class_name, useSQLite: sqliteClasses.has(binding.class_name),
      unsafeUniqueKey: `recovery-${binding.class_name}`,
    }])),
    assets: { directory: join(root, config.assets.directory), binding: config.assets.binding },
    // Never contact a model or any other external service, even on a regression.
    outboundService(request) {
      if (openRouter && new URL(request.url).origin === 'https://openrouter.ai') return openRouter(request);
      unexpectedOutbound.push(request.url);
      return new Response('External network access is disabled in recovery tests.', { status: 502 });
    },
  });

  async function boot() {
    runtime = new Miniflare(options);
    await runtime.ready;
    generation++;
  }
  async function database() { return runtime.getD1Database('DB', config.name); }
  async function request(path, form) {
    httpRequests++;
    const headers = { Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join(';') };
    if (form) Object.assign(headers, { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' });
    // Target the production fetch handler, not Miniflare's generated asset-router service.
    const worker = await runtime.getWorker(config.name);
    const response = await worker.fetch(`${origin}${path}`, {
      method: form ? 'POST' : 'GET', headers, redirect: 'manual',
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';', 1)[0];
      const equal = pair.indexOf('=');
      cookies.set(pair.slice(0, equal), pair.slice(equal + 1));
    }
    return response;
  }
  try {
    await boot();
    const db = await database();
    for (const filename of (await readdir(join(root, 'migrations'))).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(join(root, 'migrations', filename), 'utf8');
      // Current migrations contain CREATE statements; keep trigger bodies intact.
      const statements = sql.split(/;(?=\s*(?:--[^\n]*\n\s*)*(?:CREATE|ALTER|$))/).filter(s => s.trim());
      await db.batch(statements.map(statement => db.prepare(statement)));
    }
  } catch (error) {
    await runtime?.dispose();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    database, request,
    get generation() { return generation; },
    get httpRequests() { return httpRequests; },
    async restart() {
      await runtime.dispose();
      await boot();
    },
    async evict(matchId) {
      await runtime.unsafeEvictDurableObject(config.name, 'MatchCoordinator', { name: matchId });
    },
    async coordinators() { return runtime.listDurableObjectIds('MatchCoordinator', config.name); },
    async scheduled() {
      const worker = await runtime.getWorker(config.name);
      return worker.scheduled({ cron: config.triggers.crons[0], scheduledTime: Date.now() });
    },
    async close() {
      try { await runtime.dispose(); }
      finally { await rm(directory, { recursive: true, force: true }); }
      assert.deepEqual(unexpectedOutbound, [], 'Recovery must use deterministic demo models without external requests');
    },
  };
}

export async function waitFor(label, inspect, accept, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  do {
    value = await inspect();
    if (accept(value)) return value;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(`${label}: timed out after ${timeoutMs}ms; last observation: ${JSON.stringify(value)}`);
}

export async function persisted(harness, matchId) {
  const db = await harness.database();
  const results = await db.batch([
    db.prepare('SELECT * FROM matches WHERE id = ?').bind(matchId),
    db.prepare('SELECT * FROM events WHERE match_id = ? ORDER BY seq').bind(matchId),
    db.prepare('SELECT * FROM seats WHERE match_id = ? ORDER BY seat').bind(matchId),
  ]);
  return { match: results[0].results[0], events: results[1].results, seats: results[2].results };
}
