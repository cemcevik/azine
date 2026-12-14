// Reading azine's own process environment: whether a variable is set, and
// a yes-or-no variable's answer, how azine was started. Not an App's env
// (env.tsx and its kin).

import { launchedByValues, type LaunchedBy } from "@azine/telemetry-event";

/** Set: present and not blank. */
export function isSet(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}

/**
 * A yes-or-no variable's answer (`DO_NOT_TRACK`, `AZINE_TELEMETRY`, `CI`):
 * no for `0` or `false` in any case, yes for anything else set, and none
 * when absent or blank.
 */
export function envFlag(value: string | undefined): boolean | undefined {
  if (!isSet(value)) return undefined;

  return !["0", "false"].includes(value.trim().toLowerCase());
}

/** How azine was started: the npm launcher and azine-action set `AZINE_LAUNCHED_BY`; unset, or a value off the list, is the binary itself. */
export function launchedByOf(env: Record<string, string | undefined>): LaunchedBy {
  const value = env.AZINE_LAUNCHED_BY?.trim();

  return launchedByValues.find((launched) => launched === value) ?? "binary";
}
