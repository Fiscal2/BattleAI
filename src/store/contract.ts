import type { Store } from "./db.js";

export const PRACTICE_COACH_ID = "practice-opponent";
export const PRACTICE_NAME = "Practice opponent";
export const AI_REQUEST_LIMIT = 1000;
export const AI_MATCH_REQUEST_LIMIT = 160;
export const AI_BUDGET_MICROS = 5_000_000;
// Enough for one maximum-sized Gemini 3.8 Flash request; checked against the provider in tests.
export const AI_MATCH_START_MICROS = 43_050;

/** The synchronous local store and asynchronous hosted store share this surface. */
export type ApplicationStore = {
  [K in Exclude<keyof Store, "db" | "close">]: Store[K] extends (...args: infer A) => infer R
    ? (...args: A) => R | Promise<R>
    : never;
};
