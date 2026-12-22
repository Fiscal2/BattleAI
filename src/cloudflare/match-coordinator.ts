import { DurableObject } from "cloudflare:workers";
import { openD1Store } from "../store/d1.js";
import { gameById } from "../rules/index.js";
import { playTurn } from "../match/runner.js";
import { demoCompleter } from "../match/demo.js";
import { createOpenRouterCompleter } from "../model/openrouter.js";

/** Exactly one coordinator per match. Only alarms advance the game. */
export class MatchCoordinator extends DurableObject<Env> {
  private async identify(matchId: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/.test(matchId)) throw new Error("Invalid match ID.");
    const existing = await this.ctx.storage.get<string>("matchId");
    if (existing && existing !== matchId) throw new Error("Coordinator identity mismatch.");
    if (!existing) await this.ctx.storage.put("matchId", matchId);
  }

  // Persist a one-shot fallback before D1 activation. A lost response or a
  // crashed request cannot leave a committed match waiting for a page visit.
  async prepare(matchId: string): Promise<number> {
    await this.identify(matchId);
    // Contending joins share one deadline. Never replace a running game's alarm.
    if (await this.ctx.storage.getAlarm() !== null) {
      return (await this.ctx.storage.get<number>("preparing")) ?? 0;
    }
    // Admit the write for 30s, leaving another 30s before the fallback reads D1.
    const deadline = (Math.floor(Date.now() / 1000) + 30) * 1000;
    await this.ctx.storage.put("preparing", deadline);
    await this.ctx.storage.setAlarm(deadline + 30_000);
    return deadline;
  }

  async start(matchId: string): Promise<void> {
    await this.identify(matchId);
    // Promote only the startup fallback. Never shorten an active turn's retry backoff.
    if (await this.ctx.storage.get("preparing") || await this.ctx.storage.getAlarm() === null) {
      await this.ctx.storage.setAlarm(Date.now() + 250);
      await this.ctx.storage.delete("preparing");
    }
  }

  private async stop(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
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
        await this.stop();
        return;
      }
      await this.ctx.storage.delete("preparing");
      // Engine is frozen on creation; missing credentials must never turn an AI game into a demo.
      const complete = match.engine === "demo" ? demoCompleter
        : match.mode === "practice" ? createOpenRouterCompleter(this.env.OPENROUTER_API_KEY ?? "", amount => store.reserveAIRequest(matchId, amount))
        : async () => ({ error: "Hosted AI is available only for practice.", category: "provider" as const });
      const result = await playTurn({ store, matchId, game: gameById(match.game_id)!, complete });
      await this.ctx.storage.delete("failures");
      if (result === "finished") await this.stop();
      else await this.ctx.storage.setAlarm(Date.now() + 500);
    } catch {
      const failures = Math.min(8, (await this.ctx.storage.get<number>("failures") ?? 0) + 1);
      await this.ctx.storage.put("failures", failures);
      await this.ctx.storage.setAlarm(Date.now() + Math.min(300_000, 2000 * 2 ** failures));
      console.error(JSON.stringify({ event: "match_retry_scheduled", matchId, failures }));
    }
  }
}
