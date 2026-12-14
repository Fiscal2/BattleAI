import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../src/model/client.ts";
import { playTurn } from "../../src/match/runner.ts";
import { games } from "../../src/rules/index.ts";
import { openStore } from "../../src/store/db.ts";
import {
  checkOpenRouterKey, createOpenRouterCompleter, OPENROUTER_MODEL, OPENROUTER_MODEL_LABEL,
} from "../../src/model/openrouter.ts";

const key = "test-only-private-key";
const messages: ChatMessage[] = [{ role: "user", content: "Return JSON: é🙂" }];
const validKey = {
  limit: 5, limit_reset: null, limit_remaining: 5,
  is_management_key: false, is_provisioning_key: false,
};
const answer = { choices: [{ message: { content: '{"column":2}', reasoning: "private reasoning" } }] };
const json = (value: unknown) => new Response(JSON.stringify(value));
const expectedReservation = (input: ChatMessage[]) =>
  Math.ceil(((Buffer.byteLength(JSON.stringify(input), "utf8") + 4096) * 0.825 + 2048 * 4.125) * 1.1) + 1000;
const fetcher = () => vi.fn<typeof fetch>(async (_url, options) =>
  json(options?.method === "GET" ? { data: validKey } : answer));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("OpenRouter request contract", () => {
  it("uses only the fixed endpoints, header authentication and bounded model parameters", async () => {
    const network = fetcher();
    const reserve = vi.fn(() => true);
    const result = await createOpenRouterCompleter(key, reserve, network)(messages);
    expect(result).toEqual({ content: '{"column":2}' });
    expect(OPENROUTER_MODEL).toBe("google/gemini-3.8-flash");
    expect(OPENROUTER_MODEL_LABEL).toBe("Gemini 3.8 Flash");
    expect(network).toHaveBeenCalledTimes(2);
    expect(network.mock.calls[0][0]).toBe("https://openrouter.ai/api/v1/key");
    expect(network.mock.calls[1][0]).toBe("https://openrouter.ai/api/v1/chat/completions");
    for (const [url, options] of network.mock.calls) {
      expect(String(url)).not.toContain(key);
      expect(options?.headers).toEqual(options?.method === "GET"
        ? { authorization: `Bearer ${key}` }
        : { authorization: `Bearer ${key}`, "content-type": "application/json" });
      expect(options?.redirect).toBe("manual");
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      expect(options?.body ?? "").not.toContain(key);
    }
    expect(network.mock.calls[0][1]?.body).toBeUndefined();
    expect(JSON.parse(network.mock.calls[1][1]?.body as string)).toEqual({
      model: "google/gemini-3.8-flash", messages, max_tokens: 2048, temperature: 0.2,
      reasoning: { effort: "low", exclude: true }, response_format: { type: "json_object" },
      provider: { max_price: { prompt: 0.825, completion: 4.125, request: 0 }, require_parameters: true },
    });
    expect(reserve).toHaveBeenCalledExactlyOnceWith(expectedReservation(messages));
  });

  it("supports the default fetch and standalone read-only preflight", async () => {
    const network = fetcher();
    vi.stubGlobal("fetch", network);
    expect(await checkOpenRouterKey(key)).toBeNull();
    expect(network).toHaveBeenCalledTimes(1);
    expect(await createOpenRouterCompleter(key, () => true)(messages)).toEqual({ content: '{"column":2}' });
  });

  it("waits for atomic admission before POST and snapshots messages before awaiting", async () => {
    const network = fetcher();
    let admit!: (value: boolean) => void;
    const reserve = vi.fn(() => new Promise<boolean>((resolve) => { admit = resolve; }));
    const input: ChatMessage[] = [{ role: "user", content: "original" }];
    const pending = createOpenRouterCompleter(key, reserve, network)(input);
    input[0].content = "x".repeat(100_000);
    await vi.waitFor(() => expect(reserve).toHaveBeenCalledTimes(1));
    expect(network).toHaveBeenCalledTimes(1);
    admit(true);
    await pending;
    expect(JSON.parse(network.mock.calls[1][1]?.body as string).messages)
      .toEqual([{ role: "user", content: "original" }]);
    expect(reserve).toHaveBeenCalledWith(expectedReservation([{ role: "user", content: "original" }]));
  });

  it.each([false, "yes", undefined])("denies non-true admission (%s) without POST", async (admission) => {
    const network = fetcher();
    const result = await createOpenRouterCompleter(key, () => admission as boolean, network)(messages);
    expect(result).toEqual({ category: "budget", error: "AI practice budget or request limit reached." });
    expect(network).toHaveBeenCalledTimes(1);
  });

  it.each(["throw", "reject"])("contains admission %s without POST or secret disclosure", async (mode) => {
    const network = fetcher();
    const reserve = () => {
      if (mode === "throw") throw new Error(key);
      return Promise.reject(new Error(key));
    };
    expect(await createOpenRouterCompleter(key, reserve, network)(messages))
      .toEqual({ category: "provider", error: "OpenRouter request or budget reservation failed." });
    expect(network).toHaveBeenCalledTimes(1);
  });

  it("rechecks and reserves the complete growing conversation on every retry, without refunds", async () => {
    const network = fetcher();
    network.mockImplementationOnce(async () => json({ data: validKey }))
      .mockImplementationOnce(async () => new Response(key, { status: 503 }));
    const reserve = vi.fn(() => true);
    const complete = createOpenRouterCompleter(key, reserve, network);
    expect(await complete(messages)).toMatchObject({ category: "provider" });
    const retry: ChatMessage[] = [...messages, { role: "assistant", content: "bad action" },
      { role: "user", content: "Retry with one legal JSON action." }];
    expect(await complete(retry)).toHaveProperty("content");
    expect(network.mock.calls.map(([, options]) => options?.method)).toEqual(["GET", "POST", "GET", "POST"]);
    expect(reserve.mock.calls).toEqual([[expectedReservation(messages)], [expectedReservation(retry)]]);
  });

  it("does not reuse cached credit after a provider failure", async () => {
    const network = fetcher();
    network.mockResolvedValueOnce(json({ data: validKey }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(json({ data: { ...validKey, limit_remaining: 0 } }));
    const reserve = vi.fn(() => true);
    const complete = createOpenRouterCompleter(key, reserve, network);
    await complete(messages);
    expect(await complete(messages)).toMatchObject({ category: "budget" });
    expect(network).toHaveBeenCalledTimes(3);
    expect(reserve).toHaveBeenCalledTimes(1);
  });

  it("allows only the winner of concurrent atomic admission to POST", async () => {
    const network = fetcher();
    let slots = 1;
    const reserve = vi.fn(async () => slots-- > 0);
    const complete = createOpenRouterCompleter(key, reserve, network);
    const results = await Promise.all([complete(messages), complete(messages)]);
    expect(results.filter((result) => "content" in result)).toHaveLength(1);
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(network.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
  });
});

describe("OpenRouter dedicated key cap", () => {
  const invalidFields = [
    ...[null, undefined, 0, -1, 5.01, "5", true, Infinity, NaN].map((limit) => ({ limit })),
    ...[undefined, "daily", "weekly", "monthly", false].map((limit_reset) => ({ limit_reset })),
    ...[null, undefined, -1, "5", Infinity, NaN, 6].map((limit_remaining) => ({ limit_remaining })),
    ...[true, undefined, null, "false"].map((is_management_key) => ({ is_management_key })),
    ...[true, undefined, null, "false"].map((is_provisioning_key) => ({ is_provisioning_key })),
  ];
  it.each(invalidFields)("fails closed for malformed/unsafe cap fields: %j", async (fields) => {
    const network = vi.fn<typeof fetch>(async () => json({ data: { ...validKey, ...fields } }));
    const reserve = vi.fn(() => true);
    expect(await createOpenRouterCompleter(key, reserve, network)(messages)).toMatchObject({ category: "provider" });
    expect(network).toHaveBeenCalledTimes(1);
    expect(reserve).not.toHaveBeenCalled();
  });

  it.each([null, [], {}, { data: null }, { data: [] }, { data: "private" },
    { data: validKey, error: { message: key } },
  ])("rejects malformed key envelope %j", async (body) => {
    expect(await checkOpenRouterKey(key, async () => json(body))).toEqual(expect.any(String));
  });

  it.each(["limit", "limit_remaining"])("rejects an overflowing JSON number for %s", async (field) => {
    const body = JSON.stringify({ data: validKey }).replace(`"${field}":5`, `"${field}":1e999`);
    expect(await checkOpenRouterKey(key, async () => new Response(body))).toEqual(expect.any(String));
  });

  it("requires enough remaining credit for this reservation before admission", async () => {
    const amount = expectedReservation(messages);
    const network = vi.fn<typeof fetch>(async (_url, options) => options?.method === "GET"
      ? json({ data: { ...validKey, limit_remaining: (amount - 1) / 1_000_000 } }) : json(answer));
    const reserve = vi.fn(() => true);
    expect(await createOpenRouterCompleter(key, reserve, network)(messages))
      .toMatchObject({ category: "budget", error: expect.stringMatching(/insufficient credit/) });
    expect(reserve).not.toHaveBeenCalled();
    network.mockImplementation(async (_url, options) => options?.method === "GET"
      ? json({ data: { ...validKey, limit_remaining: amount / 1_000_000 } }) : json(answer));
    expect(await createOpenRouterCompleter(key, reserve, network)(messages)).toHaveProperty("content");
  });

  it.each([0, 0.000001])("classifies confirmed insufficient credit %s as budget and preserves the UI API", async (remaining) => {
    const network = vi.fn<typeof fetch>(async () => json({ data: { ...validKey, limit_remaining: remaining } }));
    const reserve = vi.fn(() => true);
    const result = await createOpenRouterCompleter(key, reserve, network)(messages);
    const error = "OpenRouter key has insufficient credit for this request's budget reservation.";
    expect(result).toEqual({ category: "budget", error });
    expect(network).toHaveBeenCalledTimes(1);
    expect(network.mock.calls[0][1]?.method).toBe("GET");
    expect(reserve).not.toHaveBeenCalled();
    expect(await checkOpenRouterKey(key, network, expectedReservation(messages))).toBe(error);
    expect(await checkOpenRouterKey(key, network)).toBe(remaining === 0 ? error : null);
  });

  it.each([{ limit: null }, { limit_reset: "monthly" }, { is_management_key: true }])
    ("does not misclassify invalid configuration with zero credit as budget: %j", async (invalid) => {
      const network = vi.fn<typeof fetch>(async () => json({ data: { ...validKey, limit_remaining: 0, ...invalid } }));
      const reserve = vi.fn(() => true);
      expect(await createOpenRouterCompleter(key, reserve, network)(messages)).toMatchObject({ category: "provider" });
      expect(reserve).not.toHaveBeenCalled();
    });

  it.each([0, 0.000001])("runner forfeits once for confirmed insufficient key credit %s without reservation or POST", async (remaining) => {
    const store = openStore(":memory:");
    try {
      const coach = store.createCoach({ email: "budget@example.test", displayName: "Budget coach", passwordHash: "fixture" });
      const match = store.createPracticeMatch(coach.id, "tictactoe", "ai");
      const network = vi.fn<typeof fetch>(async () => json({ data: { ...validKey, limit_remaining: remaining } }));
      const reserve = vi.fn((amount: number) => store.reserveAIRequest(match.id, amount));
      const input = { store, matchId: match.id, game: games.tictactoe, complete: createOpenRouterCompleter(key, reserve, network) };
      if (match.first_seat === 1) expect(await playTurn(input)).toBe("continue");
      expect(await playTurn(input)).toBe("finished");
      expect(store.getMatch(match.id)).toMatchObject({ result: "forfeit", forfeit_cause: "budget_exhausted", forfeit_seat: 0 });
      expect(network).toHaveBeenCalledTimes(1);
      expect(network.mock.calls[0][1]?.method).toBe("GET");
      expect(reserve).not.toHaveBeenCalled();
      const events = store.parsedEvents(match.id);
      expect(events.filter(event => event.type === "result")).toHaveLength(1);
      expect(events.filter(event => event.type === "action" && event.payload.seat === 0)).toHaveLength(0);
    } finally { store.close(); }
  });

  it("accepts smaller non-resetting limits but does no network I/O without a key", async () => {
    expect(await checkOpenRouterKey(key, async () => json({ data: { ...validKey, limit: 1, limit_remaining: 1 } }))).toBeNull();
    const network = fetcher();
    expect(await checkOpenRouterKey("  ", network)).toMatch(/not configured/);
    expect(network).not.toHaveBeenCalled();
  });
});

describe("OpenRouter failure and resource bounds", () => {
  it("rejects oversized serialized UTF-8 prompts before checking or reserving", async () => {
    const network = fetcher();
    const reserve = vi.fn(() => true);
    const input: ChatMessage[] = [{ role: "user", content: "🙂".repeat(8000) }];
    expect(JSON.stringify(input).length).toBeLessThan(32_000);
    expect(await createOpenRouterCompleter(key, reserve, network)(input))
      .toMatchObject({ category: "provider", error: expect.stringMatching(/prompt exceeds/) });
    expect(network).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });

  it("accepts exactly 32000 serialized bytes and rejects one more, including JSON escaping", async () => {
    const network = fetcher();
    const input: ChatMessage[] = [{ role: "user", content: "" }];
    const overhead = Buffer.byteLength(JSON.stringify(input));
    input[0].content = "x".repeat(32_000 - overhead - 2) + "\n";
    const complete = createOpenRouterCompleter(key, () => true, network);
    expect(await complete(input)).toHaveProperty("content");
    input[0].content += "x";
    expect(await complete(input)).toMatchObject({ category: "provider" });
    expect(network).toHaveBeenCalledTimes(2);
  });

  it("contains serialization failures before any I/O", async () => {
    const network = fetcher();
    const input = [{ role: "user", content: "" }] as unknown[];
    input.push(input);
    expect(await createOpenRouterCompleter(key, () => true, network)(input as ChatMessage[]))
      .toMatchObject({ category: "provider" });
    expect(network).not.toHaveBeenCalled();
  });

  for (const stage of ["GET", "POST"]) {
    it.each(["http", "throw", "reject", "json", "large", "stream-error", "redirect"])(`${stage} contains %s without logging secrets`, async (failure) => {
      const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
      const network = vi.fn<typeof fetch>((_url, options) => {
        if (options?.method !== stage) return Promise.resolve(json({ data: validKey }));
        if (failure === "throw") throw new Error(key);
        if (failure === "reject") return Promise.reject(new Error(key));
        if (failure === "http") return Promise.resolve(new Response(key, { status: 500 }));
        if (failure === "redirect") return Promise.resolve(new Response(null, { status: 302, headers: { location: "https://evil.invalid" } }));
        if (failure === "stream-error") return Promise.resolve(new Response(new ReadableStream({ start(c) { c.error(new Error(key)); } })));
        return Promise.resolve(new Response(failure === "large" ? "x".repeat(65_537) : `{${key}`));
      });
      const reserve = vi.fn(() => true);
      const result = await createOpenRouterCompleter(key, reserve, network)(messages);
      expect(result).toMatchObject({ category: "provider", error: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(key);
      expect(network).toHaveBeenCalledTimes(stage === "GET" ? 1 : 2);
      expect(reserve).toHaveBeenCalledTimes(stage === "GET" ? 0 : 1);
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    });

    it.each(["headers", "body"])(`${stage} bounds stalled %s consumption with an abort-ignoring transport`, async (stall) => {
      vi.useFakeTimers();
      const cancel = vi.fn();
      const network = vi.fn<typeof fetch>(async (_url, options) => {
        if (options?.method !== stage) return json({ data: validKey });
        if (stall === "headers") return new Promise<Response>(() => {});
        return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{")); }, cancel }));
      });
      const reserve = vi.fn(() => true);
      const pending = createOpenRouterCompleter(key, reserve, network)(messages);
      await vi.advanceTimersByTimeAsync(stage === "GET" ? 5000 : 20_000);
      expect(await pending).toEqual({ error: "OpenRouter request timed out.", category: "provider" });
      expect(network.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
      expect(reserve).toHaveBeenCalledTimes(stage === "GET" ? 0 : 1);
      if (stall === "body") expect(cancel).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });
  }

  it("cancels a chunked oversized response without trusting Content-Length", async () => {
    const cancel = vi.fn();
    const network = fetcher();
    network.mockResolvedValueOnce(new Response(new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(40_000).fill(32));
        c.enqueue(new Uint8Array(30_000).fill(32));
      }, cancel,
    }), { headers: { "content-length": "1" } }));
    expect(await checkOpenRouterKey(key, network)).toMatch(/size limit/);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("ignores a key response arriving after its deadline without reserving or posting", async () => {
    vi.useFakeTimers();
    let respond!: (response: Response) => void;
    const network = vi.fn<typeof fetch>(() => new Promise<Response>((resolve) => { respond = resolve; }));
    const reserve = vi.fn(() => true);
    const pending = createOpenRouterCompleter(key, reserve, network)(messages);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toMatchObject({ category: "provider" });
    const cancel = vi.fn();
    respond(new Response(new ReadableStream({ cancel })));
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledOnce();
    expect(reserve).not.toHaveBeenCalled();
    expect(network).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts exactly 64 KiB and decodes split multibyte UTF-8 correctly", async () => {
    const body = JSON.stringify({ choices: [{ message: { content: "🙂" } }] });
    const bytes = new TextEncoder().encode(body + " ".repeat(65_536 - Buffer.byteLength(body)));
    const network = fetcher();
    network.mockResolvedValueOnce(json({ data: validKey })).mockResolvedValueOnce(new Response(new ReadableStream({
      start(c) {
        for (let offset = 0; offset < bytes.length; offset += 3) c.enqueue(bytes.slice(offset, offset + 3));
        c.close();
      },
    })));
    expect(await createOpenRouterCompleter(key, () => true, network)(messages)).toEqual({ content: "🙂" });
  });

  it.each([null, {}, { choices: [] }, { choices: {} }, { choices: [null] },
    ...[null, 1, {}, "", "   "].map((content) => ({ choices: [{ message: { content } }] })),
  ])("classifies missing/invalid content as invalid_reply: %j", async (body) => {
    const network = fetcher();
    network.mockResolvedValueOnce(json({ data: validKey })).mockResolvedValueOnce(json(body));
    expect(await createOpenRouterCompleter(key, () => true, network)(messages))
      .toMatchObject({ category: "invalid_reply" });
  });

  it("treats a 200 provider error envelope as provider failure and never returns raw errors", async () => {
    const network = fetcher();
    network.mockResolvedValueOnce(json({ data: validKey })).mockResolvedValueOnce(json({ error: { message: key } }));
    expect(await createOpenRouterCompleter(key, () => true, network)(messages))
      .toEqual({ error: "OpenRouter request failed.", category: "provider" });
  });
});
