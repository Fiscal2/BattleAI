import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serveApplication } from "../../src/cloudflare/application.ts";
import { createOpenRouterCompleter } from "../../src/model/openrouter.ts";
import { AI_BUDGET_MICROS, AI_MATCH_START_MICROS } from "../../src/store/contract.ts";
import { aiFixture } from "./ai-fixture.ts";

describe("application AI allowance preflight", () => {
  let fixture: Awaited<ReturnType<typeof aiFixture>>;
  let env: Parameters<typeof serveApplication>[1];
  let cookie: string;
  let sourceId: string;
  const prepare = vi.fn(async (_id: string) => Date.now() + 30_000);
  const start = vi.fn(async () => {});
  const network = vi.fn<typeof fetch>();
  beforeEach(async () => {
    fixture = await aiFixture("d1");
    prepare.mockReset();
    start.mockClear();
    network.mockReset().mockImplementation(async () => Response.json({ data: {
      limit: 5, limit_remaining: 5, limit_reset: null, is_management_key: false, is_provisioning_key: false,
    } }));
    vi.stubGlobal("fetch", network);
    const owner = await fixture.store.createCoach({ email: "allowance@example.test", displayName: "Coach", passwordHash: "test" });
    cookie = `session=${await fixture.store.createSession(owner.id)}`;
    const source = await fixture.store.createPracticeMatch(owner.id, "four", "ai");
    sourceId = source.id;
    await fixture.store.finishMatch({ matchId: sourceId, result: "draw", winnerSeat: null });
    env = {
      DEMO_MODE: "true", OPENROUTER_API_KEY: "synthetic-allowance-test-key",
      DB: { withSession: () => fixture.binding },
      AUTH: { getByName: () => ({ admit: async () => true }) },
      MATCHES: { getByName: () => ({ prepare, start }) },
    } as unknown as Parameters<typeof serveApplication>[1];
  }, 30_000);
  afterEach(async () => { vi.unstubAllGlobals(); await fixture?.close(); });
  const post = (path: string, mode = "ai-practice") => serveApplication(new Request(`https://demo.example${path}`, {
    method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ gameId: "four", mode }),
  }), env, { waitUntil: () => {} });

  it.each(["count", "budget"])("rejects new AI matches and rematches before key I/O or writes when %s is exhausted", async limit => {
    if (limit === "count") {
      await fixture.rows(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 1000)
        INSERT INTO ai_requests (match_id, reserved_micros) SELECT 'old', 1 FROM n`);
    } else {
      await fixture.rows("INSERT INTO ai_requests (match_id, reserved_micros) VALUES (?, ?)", sourceId, AI_BUDGET_MICROS - AI_MATCH_START_MICROS + 1);
    }
    const before = await fixture.rows("SELECT * FROM matches");
    const reservations = await fixture.rows("SELECT COUNT(*) AS n, SUM(reserved_micros) AS micros FROM ai_requests");
    for (const path of ["/matches", `/matches/${sourceId}/rematch`]) {
      const denied = await post(path);
      expect(denied.status).toBe(409);
      expect(await denied.text()).toContain("AI practice budget or request limit reached.");
    }
    expect(network).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(await fixture.rows("SELECT * FROM matches")).toEqual(before);
    expect(await fixture.rows("SELECT COUNT(*) AS n, SUM(reserved_micros) AS micros FROM ai_requests")).toEqual(reservations);
    const demo = await post("/matches", "practice");
    expect(demo.status).toBe(303);
    expect((await fixture.store.getMatch(demo.headers.get("location")!.split("/").at(-1)!))?.engine).toBe("demo");
    expect(network).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledOnce();
  });

  it.each(["unavailable", "expired"])("leaves no active row when the startup alarm is %s", async problem => {
    const host = await fixture.store.createCoach({ email: "host@example.test", displayName: "Host", passwordHash: "test" });
    const invitation = await fixture.store.createMatch(host.id, "four");
    if (problem === "expired") prepare.mockResolvedValue(Date.now() - 2000);
    else prepare.mockImplementation(async () => { throw new Error("Coordinator unavailable"); });
    for (const path of ["/matches", `/matches/${sourceId}/rematch`, `/matches/${invitation.id}/join`]) {
      const response = await post(path);
      if (problem === "expired" && path.endsWith("/join")) {
        expect(response.status).toBe(409);
        expect(await response.text()).toContain("try again in about 30 seconds");
      } else expect(response.status).toBeGreaterThanOrEqual(500);
      expect(await fixture.store.activeMatchIds()).toEqual([]);
    }
    expect(prepare).toHaveBeenCalledTimes(3);
    expect(start).not.toHaveBeenCalled();
    expect((await fixture.store.getMatch(invitation.id))?.status).toBe("waiting");
    expect(await fixture.store.seats(invitation.id)).toHaveLength(1);
  });

  it("allows exact local reservation headroom without consuming it during creation or rematch", async () => {
    await fixture.rows("INSERT INTO ai_requests (match_id, reserved_micros) VALUES (?, ?)", sourceId, AI_BUDGET_MICROS - AI_MATCH_START_MICROS);
    for (const path of ["/matches", `/matches/${sourceId}/rematch`]) {
      const created = await post(path);
      expect(created.status).toBe(303);
      expect((await fixture.store.getMatch(created.headers.get("location")!.split("/").at(-1)!))?.engine).toBe("ai");
    }
    expect(network).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledTimes(2);
    expect(await fixture.rows("SELECT COUNT(*) AS n, SUM(reserved_micros) AS micros FROM ai_requests"))
      .toEqual([{ n: 1, micros: AI_BUDGET_MICROS - AI_MATCH_START_MICROS }]);
  });

  it("checks the same conservative amount against key credit before creating a row", async () => {
    network.mockImplementation(async () => Response.json({ data: {
      limit: 5, limit_remaining: (AI_MATCH_START_MICROS - 1) / 1_000_000,
      limit_reset: null, is_management_key: false, is_provisioning_key: false,
    } }));
    expect((await post("/matches")).status).toBe(409);
    expect(await fixture.rows("SELECT COUNT(*) AS n FROM matches")).toEqual([{ n: 1 }]);
    expect(start).not.toHaveBeenCalled();
  });

  it("keeps the creation threshold aligned with the provider's maximum request reservation", async () => {
    const messages = [{ role: "user" as const, content: "" }];
    messages[0].content = "x".repeat(32_000 - new TextEncoder().encode(JSON.stringify(messages)).length);
    const reserve = vi.fn(() => false);
    await createOpenRouterCompleter("synthetic-key", reserve)(messages);
    expect(reserve).toHaveBeenCalledExactlyOnceWith(AI_MATCH_START_MICROS);
    expect(network).toHaveBeenCalledOnce();
  });
});
