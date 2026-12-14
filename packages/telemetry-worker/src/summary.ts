// The maintainer's summary (for 0.1.0 the questions are adoption, deployments,
// GitHub Actions use and which features are used). It reads daily_counts
// and, for the days not rolled up yet, the same counts straight from the
// raw events (events.ts), so today is in it too; never a raw event itself.
// The dashboard can reuse it after 1.0.

import { commandFlags, commandNames } from "@azine/telemetry-event";

import type { D1Database } from "./cloudflare.ts";
import type { WindowCount } from "./daily-users.ts";
import { addDays, countsOf, dayOf, lastRolledDay } from "./events.ts";

export type SummaryOptions = { days: number; includeDev: boolean };

/** What deploys used, each counted by value in the summary. */
const deployFactFields = ["frameworks", "targets", "build", "privateNetwork", "region"] as const;

type DeployFact = (typeof deployFactFields)[number];

/** A day's deploys. */
export type DeployDay = { total: number; first: number; production: number; preview: number; failed: number };

/** An error code and how many failed deploys ended on it. */
export type FailedCode = { code: string; count: number };

export type Summary = {
  /** The days counted, oldest first, UTC; the last is today, still going. */
  from: string;
  to: string;
  /** Whether test events, from versions before 0.1.0 and from prereleases, are counted. */
  includeDev: boolean;
  /** Every event in the span. */
  runs: number;
  /** Distinct machines per ended salt window starting in the span, and the current window so far. */
  dailyUsers: { windowStart: string; windowSeconds: number; users: number }[];
  currentWindow: { windowStart: string; windowSeconds: number; users: number } | null;
  /** Each day's deploys with its failed deploys' codes, most first, and the codes over the whole span. */
  deploys: { perDay: ({ day: string; failedCodes: FailedCode[] } & DeployDay)[]; failedCodes: FailedCode[] };
  /** Runs by `caller` and by `launchedBy`, most first. */
  callers: Record<string, number>;
  launchedBy: Record<string, number>;
  ciInit: number;
  actionsDeploys: number;
  /** Every command on the fixed list with every flag it takes, zeros included, so unused features show. */
  commands: { command: string; count: number; flags: { flag: string; count: number }[] }[];
  /** What deploys used, by value, most first. */
  deployFacts: Record<DeployFact, Record<string, number>>;
  /** INTERNAL_ERROR events, which carry their code and the version alone. */
  internalErrors: number;
};

type CountRow = { day: string; command: string; caller: string; field: string; value: string; events: number };

function isDeployFact(field: string): field is DeployFact {
  return deployFactFields.some((fact) => fact === field);
}

/** One value per deploy fact, in deployFactFields' order. */
function perFact<T>(value: (fact: DeployFact) => T): Record<DeployFact, T> {
  // SAFETY: the entries are deployFactFields', every one of them.
  return Object.fromEntries(deployFactFields.map((fact) => [fact, value(fact)])) as Record<DeployFact, T>;
}

function add(record: Record<string, number>, key: string, count: number): void {
  record[key] = (record[key] ?? 0) + count;
}

/** A record sorted by count, most first, then by key. */
function ranked(record: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(record).toSorted(([a, countA], [b, countB]) => countB - countA || a.localeCompare(b)));
}

/** Error codes' counts as a list, most first. */
function rankedCodes(record: Record<string, number> = {}): FailedCode[] {
  return Object.entries(ranked(record)).map(([code, count]) => ({ code, count }));
}

/** The counts of rolled-up days and, past the last one, of the raw events, as one table named `counts`. */
const counts = `WITH counts AS (
  SELECT day, dev, command, caller, field, value, events, total FROM daily_counts
  UNION ALL
  SELECT * FROM (${countsOf(`e.day > ${lastRolledDay}`)})
)`;

/** The summary of the `days` days up to and including `now`'s. */
export async function summarize(db: D1Database, current: WindowCount | null, options: SummaryOptions, now: number): Promise<Summary> {
  const to = dayOf(now);
  const from = addDays(to, 1 - options.days);
  const devAtMost = options.includeDev ? 1 : 0;

  const countRows = (
    await db
      .prepare(`${counts} SELECT day, command, caller, field, value, SUM(events) AS events FROM counts WHERE day >= ?1 AND day <= ?2 AND dev <= ?3 GROUP BY 1, 2, 3, 4, 5`)
      .bind(from, to, devAtMost)
      .all<CountRow>()
  ).results;

  const userRows = (
    await db
      .prepare("SELECT window_start, window_seconds, users, users_with_dev FROM daily_users WHERE window_start >= ?1 ORDER BY window_start")
      .bind(`${from}T00:00:00.000Z`)
      .all<{ window_start: string; window_seconds: number; users: number; users_with_dev: number }>()
  ).results;

  const days: string[] = [];

  for (let day = from; day <= to; day = addDays(day, 1)) days.push(day);

  // Every day from `from` to `to`, in order: a string key that isn't an integer keeps its insertion order.
  const deployDays: Record<string, DeployDay> = Object.fromEntries(days.map((day) => [day, { total: 0, first: 0, production: 0, preview: 0, failed: 0 }]));
  const failedCodes: Record<string, number> = {};
  const failedCodesPerDay: Record<string, Record<string, number>> = {};
  const callers: Record<string, number> = {};
  const launchedBy: Record<string, number> = {};
  const commandCounts: Record<string, number> = {};
  const flagCounts: Record<string, number> = {};
  const deployFacts: Summary["deployFacts"] = perFact(() => ({}));
  let runs = 0;
  let ciInit = 0;
  let actionsDeploys = 0;
  let internalErrors = 0;

  for (const row of countRows) {
    const deployDay = row.command === "deploy" ? deployDays[row.day] : undefined;

    if (row.field === "") {
      runs += row.events;

      if (row.command === "") continue;

      add(commandCounts, row.command, row.events);
      add(callers, row.caller, row.events);

      if (row.command === "ci init") ciInit += row.events;

      if (deployDay !== undefined) {
        deployDay.total += row.events;

        if (row.caller === "github-actions") actionsDeploys += row.events;
      }

      continue;
    }

    if (row.field === "errorCode" && row.value === "INTERNAL_ERROR") internalErrors += row.events;

    if (row.field === "flags") add(flagCounts, `${row.command} --${row.value}`, row.events);

    if (row.field === "launchedBy") add(launchedBy, row.value, row.events);

    if (deployDay === undefined) continue;

    if (row.field === "firstDeploy" && row.value === "true") deployDay.first += row.events;

    if (row.field === "stage" && row.value === "production") deployDay.production += row.events;

    if (row.field === "stage" && row.value === "preview") deployDay.preview += row.events;

    if (row.field === "errorCode") {
      deployDay.failed += row.events;
      add(failedCodes, row.value, row.events);
      add((failedCodesPerDay[row.day] ??= {}), row.value, row.events);
    }

    if (isDeployFact(row.field)) add(deployFacts[row.field], row.value, row.events);
  }

  const usersOf = (count: { users: number; usersWithDev: number }) => (options.includeDev ? count.usersWithDev : count.users);

  return {
    from,
    to,
    includeDev: options.includeDev,
    runs,
    dailyUsers: userRows.map((row) => ({ windowStart: row.window_start, windowSeconds: row.window_seconds, users: usersOf({ users: row.users, usersWithDev: row.users_with_dev }) })),
    currentWindow: current === null ? null : { windowStart: current.windowStart, windowSeconds: current.windowSeconds, users: usersOf(current) },
    deploys: {
      perDay: Object.entries(deployDays).map(([day, counts]) => ({ day, ...counts, failedCodes: rankedCodes(failedCodesPerDay[day]) })),
      failedCodes: rankedCodes(failedCodes),
    },
    callers: ranked(callers),
    launchedBy: ranked(launchedBy),
    ciInit,
    actionsDeploys,
    commands: commandNames.map((command) => ({
      command,
      count: commandCounts[command] ?? 0,
      flags: commandFlags[command].map((flag) => ({ flag, count: flagCounts[`${command} --${flag}`] ?? 0 })),
    })),
    deployFacts: perFact((fact) => ranked(deployFacts[fact])),
    internalErrors,
  };
}
