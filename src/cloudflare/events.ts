import type { ApplicationStore } from "../store/contract.js";
import { gameById } from "../rules/index.js";
import { timeline } from "../match/timeline.js";
import { positionAt } from "../match/position.js";
import { resumeCursor } from "../http/cursor.js";
import type { Seat } from "../rules/types.js";

/** Bounded streams reconnect using Last-Event-ID; persisted rows are the source. */
export async function eventStream(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, store: ApplicationStore, id: string): Promise<Response> {
  const initial = await store.getMatch(id);
  if (!initial) return new Response("Match not found.", { status: 404 });
  if (request.method === "HEAD") return new Response(null, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" } });
  let viewer: Seat | "spectator" = "spectator";
  const cookie = request.headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith("session="));
  if (cookie) {
    let session = "";
    try { session = decodeURIComponent(cookie.slice(8)); } catch { /* Invalid cookies are anonymous. */ }
    const coach = session ? await store.coachForSession(session) : undefined;
    if (coach) viewer = (await store.seats(id)).find(seat => seat.coach_id === coach.id)?.seat ?? "spectator";
  }
  if (initial.status === "active") await env.MATCHES.getByName(id).start(id);
  let after = resumeCursor(new URL(request.url).searchParams.get("after") ?? undefined, request.headers.get("last-event-id") ?? undefined);
  const encoder = new TextEncoder();
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string) => { if (!canceled) controller.enqueue(encoder.encode(text)); };
      const pump = async () => {
        try {
          write("retry: 1000\n: connected\n\n");
          // At most 24 D1 reads, below the Free plan's per-request query ceiling.
          for (let poll = 0; poll < 12 && !canceled && !request.signal.aborted; poll++) {
            const match = await store.getMatch(id);
            if (!match) break;
            const history = await store.parsedEvents(id);
            if ((history.at(-1)?.seq ?? 0) > after) {
              const game = gameById(match.game_id)!;
              const shown = timeline(game, match.first_seat, history, viewer);
              for (const event of shown) {
                if (event.seq <= after) continue;
                const position = positionAt(game, match.first_seat, history, viewer, event.seq);
                write(`id: ${event.seq}\ndata: ${JSON.stringify({ event, view: position.view, firstSeat: position.firstSeat, names: position.names })}\n\n`);
                after = event.seq;
              }
            }
            if (match.status === "finished") break;
            write(`data: ${JSON.stringify({ runner: "running" })}\n\n`);
            await new Promise(resolve => setTimeout(resolve, 2000));
          }
        } catch {
          write(`data: ${JSON.stringify({ runner: "stopped" })}\n\n`);
        } finally {
          if (!canceled) controller.close();
        }
      };
      ctx.waitUntil(pump());
    },
    cancel() { canceled = true; },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" } });
}
