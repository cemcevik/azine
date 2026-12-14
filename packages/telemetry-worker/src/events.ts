// Events in D1: the strict parse, the raw store, the daily
// roll-up into counts per field and value, and the 30-day retention
// (raw events kept 30 days, the counts indefinitely, inside the free
// plan's 500 MB database).

import { telemetryEvent, type TelemetryEvent } from "@azine/telemetry-event";
import { z } from "zod";

import type { D1Database } from "./cloudflare.ts";

/** The largest body read; an event is a few hundred bytes, the longest possible about 4 KB. */
const maxBodyBytes = 16 * 1024;

/** Days a raw event is kept after its own; older days, once rolled up, are deleted. */
const keptDays = 30;

/** The event in the body, or undefined for anything the shared strict schema refuses: not JSON, an unknown field, an unknown value, a free string. An older azine's boolean `firstRun` is dropped first (`olderEvent`). */
export async function readEvent(request: Request): Promise<TelemetryEvent | undefined> {
  const declared = Number(request.headers.get("content-length") ?? "0");

  if (declared > maxBodyBytes) return undefined;

  // Measured in bytes, as the limit is: a length counted in UTF-16 units lets a body of multi-byte characters past it.
  const body = await request.arrayBuffer();

  if (body.byteLength > maxBodyBytes) return undefined;

  let json: unknown;

  try {
    json = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return undefined;
  }

  const older = olderEvent.safeParse(json);
  const parsed = telemetryEvent.safeParse(older.success ? withoutRetired(older.data) : json);

  return parsed.success ? parsed.data : undefined;
}

/**
 * An event from an older azine that still sent `firstRun`, a boolean the
 * schema no longer has. It is dropped before the strict parse, so the event
 * still counts and nothing of the field is stored; any other value of it
 * still fails the parse.
 */
const olderEvent = z.looseObject({ firstRun: z.boolean().optional() });

function withoutRetired(event: z.infer<typeof olderEvent>): Omit<z.infer<typeof olderEvent>, "firstRun"> {
  const { firstRun: _retired, ...rest } = event;

  return rest;
}

/** The UTC day of a time, YYYY-MM-DD. */
export function dayOf(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

/** Adds whole days to a YYYY-MM-DD day. */
export function addDays(day: string, days: number): string {
  return dayOf(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000);
}

/** Stores a validated event as received on `time`'s day; `dev` for a test event (a version before 0.1.0, or a prerelease). */
export async function storeEvent(db: D1Database, event: TelemetryEvent, dev: boolean, time: number): Promise<void> {
  const command = "command" in event ? event.command : "";
  const caller = "caller" in event ? event.caller : "";
  const id = crypto.getRandomValues(new Uint32Array(2)).reduce((high, low) => high * 2 ** 32 + low) % Number.MAX_SAFE_INTEGER;

  await db
    .prepare("INSERT INTO events (day, id, dev, command, caller, body) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(dayOf(time), id, dev ? 1 : 0, command, caller, JSON.stringify(event))
    .run();
}

/**
 * The count rows of the raw events whose day matches `where` (a condition
 * on `day`, with its parameters bound by the caller), in daily_counts'
 * columns. SQLite's json_tree walks each body, so the work runs in D1, not
 * in the Worker's 10 ms of CPU (workers/platform/limits.mdx, Free): every
 * leaf is a field and value (`flags` and `frameworks` once per element; a
 * boolean as `true`/`false`), a number is summed into `total` under its
 * path (`phaseSeconds.build`), and the event itself counts under field ''.
 * `command` and `caller` are columns of their own, so not fields.
 */
export function countsOf(where: string): string {
  const field = `CASE WHEN typeof(t.key) = 'integer' THEN substr(t.path, 3) WHEN t.path = '$' THEN t.key ELSE substr(t.path, 3) || '.' || t.key END`;
  const isNumber = `t.type IN ('integer', 'real')`;

  return `
    SELECT e.day, e.dev, e.command, e.caller,
      ${field} AS field,
      CASE WHEN ${isNumber} THEN '' WHEN t.type = 'true' THEN 'true' WHEN t.type = 'false' THEN 'false' ELSE t.atom END AS value,
      COUNT(*) AS events,
      SUM(CASE WHEN ${isNumber} THEN t.atom ELSE 0 END) AS total
    FROM events e, json_tree(e.body) t
    WHERE ${where} AND t.type NOT IN ('object', 'array') AND NOT (t.path = '$' AND t.key IN ('command', 'caller'))
    GROUP BY 1, 2, 3, 4, 5, 6
    UNION ALL
    SELECT e.day, e.dev, e.command, e.caller, '' AS field, '' AS value, COUNT(*) AS events, 0 AS total
    FROM events e
    WHERE ${where}
    GROUP BY 1, 2, 3, 4`;
}

/** The last day whose events are rolled up, or '' when none is. */
export const lastRolledDay = "(SELECT coalesce(max(day), '') FROM rolled_days)";

/** The most days one cron run rolls up: each is one D1 query, of the free plan's 50 per invocation (d1/platform/limits.mdx). */
const maxDaysPerRun = 30;

/**
 * The daily cron: rolls each ended day not yet rolled up into
 * daily_counts, oldest first, each day in one transaction with its
 * rolled_days row; then deletes the raw events of rolled days older than
 * `keptDays`.
 */
export async function rollUp(db: D1Database, now: number): Promise<void> {
  const today = dayOf(now);
  const days = await db.prepare(`SELECT DISTINCT day FROM events WHERE day > ${lastRolledDay} AND day < ?1 ORDER BY day LIMIT ${maxDaysPerRun}`).bind(today).all<{ day: string }>();

  for (const { day } of days.results) {
    await db.batch([db.prepare(`INSERT INTO daily_counts (day, dev, command, caller, field, value, events, total) ${countsOf("e.day = ?1")}`).bind(day), db.prepare("INSERT INTO rolled_days (day) VALUES (?1)").bind(day)]);
  }

  // Only a day rolled up loses its raw events: a day the free plan's daily limit kept from rolling up keeps them until it is.
  await db.prepare("DELETE FROM events WHERE day < ?1 AND day IN (SELECT day FROM rolled_days)").bind(addDays(today, -keptDays)).run();
}
