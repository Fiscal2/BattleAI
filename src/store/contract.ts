import type { Store } from "./db.js";

export const PRACTICE_COACH_ID = "practice-opponent";
export const PRACTICE_NAME = "Practice opponent";

/** The synchronous local store and asynchronous hosted store share this surface. */
export type ApplicationStore = {
  [K in Exclude<keyof Store, "db" | "close">]: Store[K] extends (...args: infer A) => infer R
    ? (...args: A) => R | Promise<R>
    : never;
};
