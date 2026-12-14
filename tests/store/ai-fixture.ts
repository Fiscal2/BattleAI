import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { vi } from "vitest";
import { openStore } from "../../src/store/db.ts";
import { openD1Store, type D1Binding, type D1Result, type D1Statement } from "../../src/store/d1.ts";
import type { ApplicationStore } from "../../src/store/contract.ts";

export const initialMigration = readFileSync(new URL("../../migrations/0001_initial.sql", import.meta.url), "utf8");
export const aiMigration = readFileSync(new URL("../../migrations/0002_ai_practice.sql", import.meta.url), "utf8");
export const migrationStatements = (sql: string) => sql.split(/;(?=\s*(?:--[^\n]*\n\s*)*(?:CREATE|ALTER|$))/).filter(s => s.trim());

/** Isolated fixture; does not depend on the parent-owned Cloudflare fixtures. */
export async function aiFixture(adapter: "node" | "d1", migrate = true) {
  let store: ApplicationStore;
  let binding: D1Binding;
  let close: () => Promise<void>;
  let rows: (sql: string, ...values: unknown[]) => Promise<Record<string, unknown>[]>;
  let reopen: () => ApplicationStore;
  let queryCount = 0;
  let countQueries = () => queryCount;
  if (adapter === "d1" && process.env.STORE_MINIFLARE_MODULE) {
    const { Miniflare } = createRequire(import.meta.url)(process.env.STORE_MINIFLARE_MODULE);
    const mf = new Miniflare({ workers: [{ config: {
      name: "ai-store-tests", compatibilityDate: "2026-10-01",
      manifest: { mainModule: "index.js", modules: { "index.js": {
        type: "esm", contents: "export default { fetch() { return new Response('local'); } }",
      } } },
      env: { DB: { type: "d1", id: "ai-store-tests" } },
    } }] });
    const database = await mf.getD1Database("DB");
    await database.batch(migrationStatements(initialMigration + (migrate ? aiMigration : "")).map(sql => database.prepare(sql)));
    binding = database.withSession("first-primary");
    rows = async (sql, ...values) => (await binding.prepare(sql).bind(...values).all()).results;
    close = () => mf.dispose();
    const rawStatements = new WeakMap<D1Statement, D1Statement>();
    const measured: D1Binding = {
      prepare(sql) {
        const wrap = (stmt: D1Statement): D1Statement => {
          const wrapped: D1Statement = {
            bind: (...values) => wrap(stmt.bind(...values)),
            all: () => { queryCount++; return stmt.all(); },
          };
          rawStatements.set(wrapped, stmt);
          return wrapped;
        };
        return wrap(binding.prepare(sql));
      },
      batch: statements => { queryCount += statements.length; return binding.batch(statements.map(s => rawStatements.get(s)!)); },
    };
    reopen = () => openD1Store(measured);
    store = reopen();
  } else {
    const local = adapter === "node" ? openStore(":memory:") : undefined;
    const db = local?.db ?? new Database(":memory:");
    db.pragma("foreign_keys = ON");
    if (!local) db.exec(initialMigration + (migrate ? aiMigration : ""));
    rows = async (sql, ...values) => {
      const stmt = db.prepare(sql);
      return stmt.reader ? stmt.all(...values) as Record<string, unknown>[] : (stmt.run(...values), []);
    };
    const prepare = local ? vi.spyOn(db, "prepare") : undefined;
    if (prepare) countQueries = () => prepare.mock.calls.length;
    close = async () => { prepare?.mockRestore(); db.close(); };
    class Statement implements D1Statement {
      constructor(readonly sql: string, readonly values: unknown[] = []) {}
      bind(...values: unknown[]) { return new Statement(this.sql, values); }
      execute<T>(): D1Result<T> {
        queryCount++;
        const stmt = db.prepare(this.sql);
        const bindings = /\?\d+/.test(this.sql)
          ? [Object.fromEntries(this.values.map((value, i) => [String(i + 1), value]))] : this.values;
        const results = stmt.reader ? stmt.all(...bindings) as T[] : (stmt.run(...bindings), []);
        return { results, success: true, meta: { changes: (db.prepare("SELECT changes() AS n").get() as { n: number }).n } };
      }
      async all<T>() { await Promise.resolve(); return this.execute<T>(); }
    }
    binding = {
      prepare: sql => new Statement(sql),
      async batch<T>(statements: D1Statement[]) {
        return db.transaction(() => statements.map(s => (s as Statement).execute<T>())).immediate();
      },
    };
    reopen = () => local ?? openD1Store(binding);
    store = reopen();
  }
  return { store, binding, rows, close, reopen, queryCount: countQueries };
}
