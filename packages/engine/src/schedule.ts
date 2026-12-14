// How a job's schedule reads: the bare cron, then English in UTC for the
// shapes azine can say exactly (every N minutes, hourly at :MM, daily at
// HH:MM, weekdays at HH:MM), then the next run in the person's own time zone,
// with its abbreviation. The next run comes from azine's own small cron
// evaluator (no package). One place for `job add`, `job set`, `status` and
// the dashboard, each passing the time and zone it shows them in.
//
// The cron is one `scheduleProblem` (job-spec.ts) took: five fields of
// numbers, `*`, ranges, steps and lists, month and weekday names, weekdays
// 0–6, evaluated in UTC (Learn, "Jobs in Azure Container Apps", read
// 2026-11-16: "Cron expressions in scheduled jobs are evaluated in
// Coordinated Universal Time (UTC)"). The day rule is standard cron's as
// robfig/cron reads it (guess: Azure's scheduler is KEDA's and Kubernetes',
// which use it; never told apart on Azure): when day-of-month and day-of-week
// are both restricted, a day matching either runs; a field written `*` (not
// `*\/2`) leaves the other alone to decide; `5/15` runs from 5 to the field's
// end every 15.

import { cronFields, cronValue, scheduleProblem } from "./job-spec.ts";

import type { CronField } from "./job-spec.ts";

/** A cron's values, field by field, and whether its day fields were written as a bare `*`. */
type CronSets = {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** The day-of-month field is a bare `*` (or `*` in a list): the weekday alone decides the day. */
  anyDay: boolean;
  /** The day-of-week field is a bare `*`: the day of the month alone decides the day. */
  anyWeekday: boolean;
};

/** One field's values as written: the set, and whether it was a bare `*`. */
type FieldSet = { values: Set<number>; star: boolean };

/** A time's parts in a zone: its day (`Sat 21 Nov`), year, clock time (`03:00`), and its calendar date to compare days by. */
type ZoneParts = { day: string; year: string; time: string; date: string };

const [minuteField, hourField, dayField, monthField, weekdayField] = cronFields;

/** A field's value: a number, or a name in any case. The cron was checked first (`scheduleProblem`), so it has one. */
function valueOf(text: string, field: CronField): number {
  const read = cronValue(text, field);

  return "value" in read ? read.value : Number.NaN;
}

/** A field's values, and whether it was written as a bare `*`. */
function setOf(text: string, field: CronField): FieldSet {
  const values = new Set<number>();
  let star = false;

  for (const item of text.split(",")) {
    const [range = "", stepText] = item.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    const [from = "", to] = range.split("-");
    const start = range === "*" ? field.min : valueOf(from, field);
    // `*` and `5/15` run to the field's end; `5` alone is itself.
    const end = range === "*" || (to === undefined && stepText !== undefined) ? field.max : to === undefined ? start : valueOf(to, field);

    if (range === "*" && stepText === undefined) star = true;

    for (let value = start; value <= end; value += step) values.add(value);
  }

  return { values, star };
}

/** The cron's sets, or null for one Azure wouldn't take (`scheduleProblem`). */
function cronOf(schedule: string): CronSets | null {
  if (scheduleProblem(schedule) !== null) return null;

  const [minutes = "", hours = "", days = "", months = "", weekdays = ""] = schedule.trim().split(/\s+/);
  const daySet = setOf(days, dayField);
  const weekdaySet = setOf(weekdays, weekdayField);

  return {
    minutes: setOf(minutes, minuteField).values,
    hours: setOf(hours, hourField).values,
    days: daySet.values,
    months: setOf(months, monthField).values,
    weekdays: weekdaySet.values,
    anyDay: daySet.star,
    anyWeekday: weekdaySet.star,
  };
}

/** Whether a UTC day runs under the cron's day fields (the rule above). */
function dayRuns(cron: CronSets, at: Date): boolean {
  const day = cron.days.has(at.getUTCDate());
  const weekday = cron.weekdays.has(at.getUTCDay());

  return cron.anyDay || cron.anyWeekday ? day && weekday : day || weekday;
}

const minute = 60_000;
const hour = 60 * minute;

/** How far the evaluator looks for a next run: past any leap day (`0 0 29 2 *` waits up to eight years). */
const horizon = 9 * 366 * 24 * hour;

/**
 * When the cron next runs after `after` (milliseconds since the epoch),
 * the minute it starts; null for a cron Azure wouldn't take or one that
 * never runs (`0 0 31 2 *`).
 */
export function nextRun(schedule: string, after: number): Date | null {
  const cron = cronOf(schedule);

  if (cron === null) return null;

  const at = new Date(Math.floor(after / minute) * minute + minute);
  const until = after + horizon;

  while (at.getTime() <= until) {
    if (!cron.months.has(at.getUTCMonth() + 1)) {
      at.setUTCMonth(at.getUTCMonth() + 1, 1);
      at.setUTCHours(0, 0, 0, 0);
    } else if (!dayRuns(cron, at)) {
      at.setUTCDate(at.getUTCDate() + 1);
      at.setUTCHours(0, 0, 0, 0);
    } else if (!cron.hours.has(at.getUTCHours())) {
      at.setUTCHours(at.getUTCHours() + 1, 0, 0, 0);
    } else if (!cron.minutes.has(at.getUTCMinutes())) {
      at.setTime(at.getTime() + minute);
    } else return at;
  }

  return null;
}

/** Whether the set holds every value of the field from `min` to `max`. */
function whole(values: Set<number>, field: CronField): boolean {
  return values.size === field.max - field.min + 1;
}

const twoDigits = (value: number) => String(value).padStart(2, "0");

/**
 * The cron in English, in UTC, for the shapes azine can say exactly: `every
 * minute`, `every 5 minutes` (a step that divides the hour, so the gap across
 * the hour stays the same), `hourly at :05 UTC`, `daily 02:00 UTC`, `weekdays
 * 09:00 UTC`. Null for any other shape.
 */
export function scheduleEnglish(schedule: string): string | null {
  const cron = cronOf(schedule);

  if (cron === null || !whole(cron.months, monthField)) return null;

  const everyDay = whole(cron.days, dayField) && whole(cron.weekdays, weekdayField);
  const weekdays = cron.anyDay && cron.weekdays.size === 5 && [1, 2, 3, 4, 5].every((day) => cron.weekdays.has(day));
  const [onlyMinute] = cron.minutes.size === 1 ? [...cron.minutes] : [];
  const [onlyHour] = cron.hours.size === 1 ? [...cron.hours] : [];

  if (everyDay && whole(cron.hours, hourField)) {
    if (onlyMinute !== undefined) return `hourly at :${twoDigits(onlyMinute)} UTC`;

    const sorted = [...cron.minutes].sort((left, right) => left - right);
    const gap = (sorted[1] ?? 60) - (sorted[0] ?? 0);

    if (sorted[0] === 0 && 60 % gap === 0 && sorted.length === 60 / gap && sorted.every((value, index) => value === index * gap)) return gap === 1 ? "every minute" : `every ${gap} minutes`;

    return null;
  }

  if (onlyMinute === undefined || onlyHour === undefined) return null;

  const time = `${twoDigits(onlyHour)}:${twoDigits(onlyMinute)} UTC`;

  if (everyDay) return `daily ${time}`;

  return weekdays ? `weekdays ${time}` : null;
}

/** Where and when a time is shown: now, and the person's IANA time zone (`Europe/Berlin`). */
export type ShownIn = { now: number; timeZone: string };

/**
 * The zone's short name at that time: `CET`, `CEST`, `EST`, `GMT`, `BST`,
 * `UTC`; where no locale has a name for it, its offset (`GMT+5:30`).
 */
function zoneName(at: Date, timeZone: string): string {
  const named = (locale: string) => new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: "short" }).formatToParts(at).find((part) => part.type === "timeZoneName")?.value ?? "";
  const american = named("en-US");

  if (!american.startsWith("GMT+") && !american.startsWith("GMT-")) return american;

  const british = named("en-GB");

  return british.startsWith("GMT+") || british.startsWith("GMT-") ? american : british;
}

/** A time's parts in the zone. */
function partsIn(at: Date, timeZone: string): ZoneParts {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? "";

  return { day: `${part("weekday")} ${part("day")} ${part("month")}`, year: part("year"), time: `${part("hour")}:${part("minute")}`, date: `${part("year")} ${part("month")} ${part("day")}` };
}

/**
 * A time in the person's zone, as azine shows a run's: the clock time and
 * zone when it falls on today there (`09:35 CET`), else with its day too
 * (`Sat 21 Nov 03:00 CET`), and its year when it is a year or more away (`0 0
 * 29 2 *`: `Tue 29 Feb 2028 01:00 CET`).
 */
export function localTime(at: Date, shown: ShownIn): string {
  const time = at;
  const parts = partsIn(time, shown.timeZone);
  const today = partsIn(new Date(shown.now), shown.timeZone).date === parts.date;
  const day = Math.abs(time.getTime() - shown.now) >= 365 * 24 * hour ? `${parts.day} ${parts.year} ` : `${parts.day} `;

  return `${today ? "" : day}${parts.time} ${zoneName(time, shown.timeZone)}`;
}

/** A schedule as azine shows it: the cron, its English (null for other shapes), and the next run in the person's time (null when it never runs). */
export type ScheduleWords = { cron: string; english: string | null; next: string | null; nextRun: Date | null };

/** The schedule's words, for a line or a table's columns. */
export function scheduleWords(schedule: string, shown: ShownIn): ScheduleWords {
  const next = nextRun(schedule, shown.now);

  return { cron: schedule, english: scheduleEnglish(schedule), next: next === null ? null : `next ${localTime(next, shown)}`, nextRun: next };
}

/** The schedule on one line, as `job add` and `job set` end: `0 2 * * * · daily 02:00 UTC · next Sat 21 Nov 03:00 CET`, the English or the next run left out when there is none. */
export function scheduleLine(schedule: string, shown: ShownIn): string {
  const words = scheduleWords(schedule, shown);

  return [words.cron, ...(words.english === null ? [] : [words.english]), ...(words.next === null ? [] : [words.next])].join(" · ");
}
