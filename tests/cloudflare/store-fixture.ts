import Database from "better-sqlite3";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { openD1Store, type D1Binding, type D1Result, type D1Statement } from "../../src/store/d1.ts";

const migrations = new URL("../../migrations/", import.meta.url);
const migration = readdirSync(migrations).filter(name => name.endsWith(".sql")).sort().map(name => readFileSync(new URL(name, migrations), "utf8")).join("\n");

/** SQL facade only: use STORE_MINIFLARE_MODULE to run the same suite on installed local D1. */
export async function storeFixture() {
  let statements = 0;
  let close: () => Promise<void>;
  let execute: (sql: string) => Promise<void>;
  let binding: D1Binding;
  const miniflareModule = process.env.STORE_MINIFLARE_MODULE;
  if (miniflareModule) {
    const { Miniflare } = createRequire(import.meta.url)(miniflareModule);
    const mf = new Miniflare({ workers: [{ config: {
      name: "store-tests", compatibilityDate: "2026-10-01",
      manifest: { mainModule: "index.js", modules: { "index.js": {
        type: "esm", contents: "export default { fetch() { return new Response('local'); } }",
      } } },
      env: { DB: { type: "d1", id: "store-tests" } },
    } }] });
    const database = await mf.getD1Database("DB");
    // Each migration statement ends before the next CREATE; trigger bodies stay intact.
    await database.batch(migration.split(/;(?=\s*(?:--[^\n]*\n\s*)*(?:CREATE|ALTER|$))/).filter(s => s.trim()).map((sql: string) => database.prepare(sql)));
    binding = database.withSession("first-primary");
    execute = async sql => { await database.prepare(sql).all(); };
    close = () => mf.dispose();
  } else {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    db.exec(migration);
    class Statement implements D1Statement {
      constructor(readonly sql: string, readonly values: unknown[] = []) {}
      bind(...values: unknown[]) { return new Statement(this.sql, values); }
      execute<T>(): D1Result<T> {
        const prepared = db.prepare(this.sql);
        const bindings = /\?\d+/.test(this.sql)
          ? [Object.fromEntries(this.values.map((value, i) => [String(i + 1), value]))] : this.values;
        const results = prepared.reader ? prepared.all(...bindings) as T[] : (prepared.run(...bindings), []);
        return { results, success: true, meta: { changes: (db.prepare("SELECT changes() AS n").get() as { n: number }).n } };
      }
      async all<T>() { await Promise.resolve(); return this.execute<T>(); }
    }
    binding = {
      prepare: sql => new Statement(sql),
      async batch<T>(queries: D1Statement[]) {
        await Promise.resolve();
        return db.transaction(() => queries.map(query => (query as Statement).execute<T>())).immediate();
      },
    };
    execute = async sql => { db.exec(sql); };
    close = async () => { db.close(); };
  }
  function counted(query: D1Statement): D1Statement {
    return {
      bind: (...values) => counted(query.bind(...values)),
      async all<T>() { statements++; return query.all<T>(); },
    };
  }
  // Count actual SQL statements, not preparation calls, including statements in batches.
  const measured: D1Binding = {
    prepare: sql => {
      const query = binding.prepare(sql);
      const wrapped = counted(query);
      rawStatements.set(wrapped, query);
      wrapped.bind = (...values) => {
        const raw = query.bind(...values);
        const bound = counted(raw);
        rawStatements.set(bound, raw);
        return bound;
      };
      return wrapped;
    },
    async batch<T>(queries: D1Statement[]) {
      statements += queries.length;
      return binding.batch<T>(queries.map(q => rawStatements.get(q)!));
    },
  };
  const rawStatements = new WeakMap<D1Statement, D1Statement>();
  return { store: openD1Store(measured), binding, execute, close,
    queryCount: () => statements, resetQueryCount: () => { statements = 0; } };
}
