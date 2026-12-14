import type { Completer } from "../match/runner.js";
import type { Completion } from "./client.js";

export const OPENROUTER_MODEL = "google/gemini-3.8-flash";
export const OPENROUTER_MODEL_LABEL = "Gemini 3.8 Flash";
const MAX_PRICE = { prompt: 0.825, completion: 4.125, request: 0 };
const MAX_TOKENS = 2048;
const MAX_PROMPT_BYTES = 32_000;
const MAX_RESPONSE_BYTES = 65_536;
const BASE_URL = "https://openrouter.ai/api/v1";
const encoder = new TextEncoder();

class ResponseFailure extends Error {}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

// The deadline includes body consumption, even for a stalled/abort-ignoring transport.
async function requestJson(
  path: "/key" | "/chat/completions",
  apiKey: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  body?: string,
): Promise<{ value: unknown } | { error: string }> {
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const timerFailure = new ResponseFailure("OpenRouter request timed out.");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(timerFailure);
      controller.abort();
    }, timeoutMs);
  });
  try {
    const operation = async () => {
      const response = await fetchImpl(`${BASE_URL}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body,
        redirect: "manual",
        signal: controller.signal,
      });
      if (controller.signal.aborted || !response.ok || !response.body) {
        void response.body?.cancel().catch(() => {});
        throw new ResponseFailure("OpenRouter request failed.");
      }
      reader = response.body.getReader();
      const bytes = new Uint8Array(MAX_RESPONSE_BYTES);
      let length = 0;
      while (true) {
        const chunk = await reader.read();
        if (controller.signal.aborted) throw timerFailure;
        if (chunk.done) break;
        if (length + chunk.value.byteLength > MAX_RESPONSE_BYTES) {
          throw new ResponseFailure("OpenRouter response exceeds the size limit.");
        }
        bytes.set(chunk.value, length);
        length += chunk.value.byteLength;
      }
      try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))) as unknown;
      } catch {
        throw new ResponseFailure("OpenRouter returned invalid response JSON.");
      }
    };
    return { value: await Promise.race([operation(), timeout]) };
  } catch (error) {
    return { error: error instanceof ResponseFailure ? error.message : "OpenRouter request failed." };
  } finally {
    clearTimeout(timer);
    controller.abort();
    // Do not let cancellation of a broken stream extend the deadline.
    void reader?.cancel().catch(() => {});
  }
}

type KeyCheckFailure = { error: string; category: "provider" | "budget" };

// GET /key fields: https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key
async function inspectOpenRouterKey(
  apiKey: string,
  fetchImpl: typeof fetch,
  reservedMicros: number,
): Promise<KeyCheckFailure | null> {
  if (!apiKey.trim()) return { error: "OpenRouter API key is not configured.", category: "provider" };
  if (!Number.isSafeInteger(reservedMicros) || reservedMicros < 0) {
    return { error: "OpenRouter budget reservation is invalid.", category: "provider" };
  }
  const result = await requestJson("/key", apiKey, 5_000, fetchImpl);
  if ("error" in result) return { error: result.error, category: "provider" };
  const envelope = record(result.value);
  const data = record(envelope?.data);
  if (envelope?.error !== undefined || !data || data.is_management_key !== false || data.is_provisioning_key !== false
    || typeof data.limit !== "number" || !Number.isFinite(data.limit) || data.limit <= 0 || data.limit > 5
    || data.limit_reset !== null
    || typeof data.limit_remaining !== "number" || !Number.isFinite(data.limit_remaining)
    || data.limit_remaining < 0 || data.limit_remaining > data.limit) {
    return {
      error: "OpenRouter requires an ordinary dedicated key with a non-resetting limit of at most $5 and valid remaining credit.",
      category: "provider",
    };
  }
  // Only validated, nonnegative credit metadata can establish budget exhaustion.
  if (data.limit_remaining === 0 || data.limit_remaining < reservedMicros / 1_000_000) {
    return { error: "OpenRouter key has insufficient credit for this request's budget reservation.", category: "budget" };
  }
  return null;
}

// Preserve the UI preflight API while sharing the typed classification with inference.
export async function checkOpenRouterKey(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
  reservedMicros = 0,
): Promise<string | null> {
  return (await inspectOpenRouterKey(apiKey, fetchImpl, reservedMicros))?.error ?? null;
}

export function createOpenRouterCompleter(
  apiKey: string,
  reserve: (reservedMicros: number) => Promise<boolean> | boolean,
  fetchImpl: typeof fetch = fetch,
): Completer {
  return async (messages): Promise<Completion> => {
    try {
      // Serialize once before any await: caller mutation cannot bypass the byte/budget guard.
      const serializedMessages = JSON.stringify(messages);
      const promptBytes = encoder.encode(serializedMessages).byteLength;
      if (promptBytes > MAX_PROMPT_BYTES) {
        return { error: "OpenRouter prompt exceeds the size limit.", category: "provider" };
      }
      // Conservative admission allowance, not measured spend. USD/M equals microdollars/token.
      const reservedMicros = Math.ceil(((promptBytes + 4096) * MAX_PRICE.prompt
        + MAX_TOKENS * MAX_PRICE.completion) * 1.1) + 1000;
      const keyFailure = await inspectOpenRouterKey(apiKey, fetchImpl, reservedMicros);
      if (keyFailure) return keyFailure;
      // https://openrouter.ai/docs/guides/routing/provider-selection#max-price
      // https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
      // Excluded reasoning is still billed and counts against the total max_tokens cap.
      const body = JSON.stringify({
        model: OPENROUTER_MODEL,
        messages: JSON.parse(serializedMessages),
        max_tokens: MAX_TOKENS,
        temperature: 0.2,
        reasoning: { effort: "low", exclude: true },
        response_format: { type: "json_object" },
        provider: { max_price: MAX_PRICE, require_parameters: true },
      });
      // The caller must atomically enforce lifetime/match limits. Never refund, even on failure.
      if (await reserve(reservedMicros) !== true) {
        return { error: "AI practice budget or request limit reached.", category: "budget" };
      }
      const result = await requestJson("/chat/completions", apiKey, 20_000, fetchImpl, body);
      if ("error" in result) return { error: result.error, category: "provider" };
      const envelope = record(result.value);
      if (envelope?.error !== undefined) return { error: "OpenRouter request failed.", category: "provider" };
      const choices = envelope?.choices;
      const content = record(record(Array.isArray(choices) ? choices[0] : null)?.message)?.content;
      if (typeof content !== "string" || !content.trim()) {
        return { error: "OpenRouter returned no usable content.", category: "invalid_reply" };
      }
      return { content };
    } catch {
      return { error: "OpenRouter request or budget reservation failed.", category: "provider" };
    }
  };
}
