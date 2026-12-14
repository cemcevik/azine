import { logsHintSchema, plain } from "@azine/engine";
import { z } from "zod";

import type { ErrorDetails, LogsHint } from "@azine/engine";

/** One line of the logs block: its label and what follows it. */
export type LogsRow = { label: string; text: string };

/**
 * Where to read an App's logs, as a person reads it: the system log
 * first, as a revision that never started has no
 * replica and only it says why; then the portal page; then the console
 * stream. Each line is rendered by its kind and says what the
 * engine's typed hint leaves to a person: the revision to pick in the Log
 * stream blade (it carries none), that the console stream needs
 * a running replica, that a job run's log needs az's `containerapp`
 * extension, and that a Function App's Log stream shows logs only once
 * Application Insights is on.
 */
export function logsRows(logs: LogsHint, revision: string | null): LogsRow[] {
  const system = logs.commands.filter((entry) => entry.kind === "system");
  const others = logs.commands.filter((entry) => entry.kind !== "system");

  return [...system.map(commandRow), portalRow(logs, revision), ...others.map(commandRow)];
}

function portalRow(logs: LogsHint, revision: string | null): LogsRow {
  const shown = plain(logs.portalUrl);

  switch (logs.kind) {
    case "container-app":
      return { label: "Log stream", text: revision === null ? shown : `${shown} (pick revision ${plain(revision)})` };
    case "function-app":
      return { label: "Log stream", text: `${shown} (shows logs once Application Insights is on)` };
    case "job-run":
      return { label: "Executions", text: shown };
  }
}

function commandRow(entry: LogsHint["commands"][number]): LogsRow {
  const shown = plain(entry.command);

  switch (entry.kind) {
    case "system":
      return { label: "System log", text: shown };
    case "live":
      return { label: "Live logs", text: `${shown} (needs a running replica)` };
    case "run":
      return { label: "Run log", text: `${shown} (needs az extension add --name containerapp)` };
  }
}

/** The rows under a ✗ line, four spaces in, their labels padded to the widest. */
export function logsBlock(rows: LogsRow[]): string {
  const width = Math.max(...rows.map((row) => row.label.length));

  return rows.map((row) => `    ${row.label.padEnd(width)}  ${row.text}\n`).join("");
}

/** An error's details with a logs hint: REVISION_UNHEALTHY's (with the revision) and FUNCTIONS_NOT_LOADED's. */
const logsDetails = z.object({ logs: logsHintSchema, revision: z.string().nullish() });

/** The logs rows an error's details carry, none without a hint. */
export function errorLogsRows(details: ErrorDetails | undefined): LogsRow[] {
  const parsed = logsDetails.safeParse(details);

  return parsed.success ? logsRows(parsed.data.logs, parsed.data.revision ?? null) : [];
}
