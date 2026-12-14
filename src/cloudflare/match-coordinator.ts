import { DurableObject } from "cloudflare:workers";
import { openD1Store } from "../store/d1.js";
import { gameById } from "../rules/index.js";
import { playTurn } from "../match/runner.js";
import { demoCompleter } from "../match/demo.js";
import { createOpenRouterCompleter } from "../model/openrouter.js";

/** Exactly one coordinator per match. Only alarms advance the game. */
export class MatchCoordinator extends DurableObject<Env> {
  async start(matchId: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/.test(matchId)) throw new Error("Invalid match ID.");
    const existing = await this.ctx.storage.get<string>("matchId");
    if (existing && existing !== matchId) throw new Error("Coordinator identity mismatch.");
    await this.ctx.storage.put("matchId", matchId);
    if (await this.ctx.storage.getAlarm() === null) {
      await this.ctx.storage.setAlarm(Date.now() + 250);
    }
  }

  async alarm(): Promise<void> {
    const matchId = await this.ctx.storage.get<string>("matchId");
    if (!matchId) return;
    // Install the recovery alarm first. A restart between a committed action and
    // the next schedule therefore cannot strand the match. Replay is authoritative.
    await this.ctx.storage.setAlarm(Date.now() + 5000);
    try {
      const store = openD1Store(this.env.DB.withSession("first-primary"));
      const match = await store.getMatch(matchId);
      if (!match || match.status !== "active") {
        await this.ctx.storage.deleteAlarm();
        return;
      }
      // Engine is frozen on creation; missing credentials must never turn an AI game into a demo.
      const complete = match.engine === "demo" ? demoCompleter
        : match.mode === "practice" ? createOpenRouterCompleter(this.env.OPENROUTER_API_KEY ?? "", amount => store.reserveAIRequest(matchId, amount))
        : async () => ({ error: "Hosted AI is available only for practice.", category: "provider" as const });
      const result = await playTurn({ store, matchId, game: gameById(match.game_id)!, complete });
      await this.ctx.storage.delete("failures");
      if (result === "finished") await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(Date.now() + 500);
    } catch {
      const failures = Math.min(8, (await this.ctx.storage.get<number>("failures") ?? 0) + 1);
      await this.ctx.storage.put("failures", failures);
      await this.ctx.storage.setAlarm(Date.now() + Math.min(300_000, 2000 * 2 ** failures));
      console.error(JSON.stringify({ event: "match_retry_scheduled", matchId, failures }));
    }
  }
}
