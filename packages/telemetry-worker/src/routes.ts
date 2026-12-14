// The maintainer's read route and its bounds, and the daily-users
// counter's lookup, apart from index.ts: a Worker's entry module exports
// only its handlers and classes, which workerd checks at startup.

import type { DurableObjectStub, Env } from "./cloudflare.ts";

/** The maintainer's read-only route. */
export const summaryPath = "/v1/summary";

/** The default span of a summary, in days. */
export const defaultDays = 30;

/** The longest span asked for, in days: the Worker refuses a longer one, and the report checks it first. */
export const maxDays = 366;

/** A span the summary answers: a whole number of days from 1 to maxDays. */
export function isSummarySpan(days: number): boolean {
  return Number.isInteger(days) && days >= 1 && days <= maxDays;
}

/** The DailyUsers object's one name: a single counter, so a machine's hash is in one place. */
export const counterName = "daily-users";

/** The DailyUsers object, by its one name. */
export function counter(env: Pick<Env, "DAILY_USERS">): DurableObjectStub {
  return env.DAILY_USERS.get(env.DAILY_USERS.idFromName(counterName));
}
