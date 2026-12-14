// A job's settings as azine.json and the Plan carry them: its schedule or
// its trigger set in Azure, and the arguments its command becomes. The
// schedule is checked here, before anything is written, against the dialect
// real Azure was observed to take: exactly five fields of numbers, `*`,
// ranges, steps and lists, month and weekday names in any case, weekdays
// 0–6. Nothing here imports anything of the engine's but its errors and
// `plain`, so the Plan and the Link read it alike, and schedule.ts reads
// the cron by the same fields.

import { z } from "zod";

import { AzineError } from "./errors.ts";
import { plain } from "./plain.ts";

/** What a job runs on: `schedule` (a cron in UTC), or a trigger someone sets in the Azure portal (`azure`). */
export const jobTriggers = ["azure"] as const;

/**
 * A job as the Plan writes it: its cron, or `trigger: azure`; and its
 * command as the container's `args` (never `command`, the image's
 * entrypoint), absent for the image's own start command.
 */
export const jobPlanSchema = z.object({
  schedule: z.string().exactOptional(),
  trigger: z.enum(jobTriggers).exactOptional(),
  args: z.array(z.string()).exactOptional(),
  // The settings azine.json holds for the job (job-settings.ts): each present is set on every write, each absent kept as Azure has it.
  /** `replicaTimeout`, in seconds. */
  timeout: z.int().exactOptional(),
  /** `replicaRetryLimit`. */
  retries: z.int().exactOptional(),
  /** The schedule's `parallelism` and `replicaCompletionCount`. */
  parallelism: z.int().exactOptional(),
  /** azine's container's CPU in cores and memory as `<n>Gi`, always together. */
  cpu: z.number().exactOptional(),
  memory: z.string().exactOptional(),
});

export type JobPlan = z.infer<typeof jobPlanSchema>;

/** A job's `replicaTimeout` when azine creates it, in seconds (Azure requires one: observed). */
export const defaultJobTimeout = 1800;

/** A job's `replicaRetryLimit` when azine creates it: Learn advises at least 1, as platform maintenance can cut a run short (Learn, "Jobs"). */
export const defaultJobRetries = 1;

/** A job's `parallelism` and `replicaCompletionCount` when azine creates it (observed: Azure's own default when left out). */
export const defaultJobParallelism = 1;

/** The fields of a cron, in order, with the values each takes and the names it knows. */
export const cronFields = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], first: 1 },
  { name: "day of week", min: 0, max: 6, names: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"], first: 0 },
] as const;

export type CronField = (typeof cronFields)[number];

/** What the schedule's hint always says: five fields, weekdays 0–6, times are UTC. */
export const scheduleHint = 'write five fields, minute hour day-of-month month day-of-week (like "0 2 * * *"), weekdays 0–6 with Sunday as 0; times are UTC';

/** A value of a field: a number in its range, or one of its names in any case; why not, otherwise. */
export function cronValue(text: string, field: CronField): { value: number } | { problem: string } {
  const names: readonly string[] = "names" in field ? field.names : [];
  const named = names.indexOf(text.toLowerCase());

  if (named !== -1 && "first" in field) return { value: named + field.first };

  if (!/^\d+$/.test(text)) return { problem: `"${text}" isn't a number${names.length > 0 ? " or a name" : ""} in the ${field.name} field` };

  const value = Number(text);

  // Sunday is 0 only: Azure refused `0 9 * * 7` (observed).
  if (field.name === "day of week" && value === 7) return { problem: "Sunday is 0, not 7" };

  if (value < field.min || value > field.max) return { problem: `${field.name} ${value} is outside ${field.min}–${field.max}` };

  return { value };
}

/** Why one item of a field's list (`*`, `5`, `1-5`, `*\/15`, `0-30/10`) isn't one Azure takes; null when it is. */
function itemProblem(item: string, field: CronField): string | null {
  // Each refused on Azure (observed): `0 0 L * *`, `0 9 * * 1#2`; `?` is the same family.
  if (item.includes("#")) return `"#" (the nth weekday) isn't taken`;

  if (/^\d*LW?$/i.test(item)) return `"L" (the last day) isn't taken`;

  if (item === "?") return `"?" isn't taken: write * instead`;

  const [range = "", step, ...more] = item.split("/");

  if (more.length > 0) return `"${item}" has more than one step in the ${field.name} field`;

  if (step !== undefined && !/^[1-9]\d*$/.test(step)) return `"/${step}" isn't a step of 1 or more in the ${field.name} field`;

  if (range === "*") return null;

  const [from = "", to, ...rest] = range.split("-");

  if (rest.length > 0 || from === "" || to === "") return `"${item}" isn't a number, range, step or list in the ${field.name} field`;

  const start = cronValue(from, field);

  if ("problem" in start) return start.problem;

  if (to === undefined) return null;

  const end = cronValue(to, field);

  if ("problem" in end) return end.problem;

  return start.value > end.value ? `the range ${range} runs backwards in the ${field.name} field` : null;
}

/** Why the cron isn't one Azure takes, as a sentence; null when it is. */
export function scheduleProblem(schedule: string): string | null {
  // Runs of spaces, leading and trailing, taken; a tab refused (observed on Azure). A line break wasn't sent: refused as a tab is.
  if (/[^\S ]/.test(schedule)) return "a tab or line break isn't taken between fields: use spaces";

  const text = schedule.trim();

  // Refused on Azure (observed): `@hourly`.
  if (text.startsWith("@")) return `macros like ${text.split(" ")[0] ?? text} aren't taken`;

  const fields = text === "" ? [] : text.split(/ +/);

  if (fields.length === 6) return "it has six fields: seconds aren't taken";

  if (fields.length !== 5) return `it has ${fields.length} ${fields.length === 1 ? "field" : "fields"}, not five`;

  for (const [index, field] of cronFields.entries()) {
    for (const item of (fields[index] ?? "").split(",")) {
      const problem = itemProblem(item, field);

      if (problem !== null) return problem;
    }
  }

  return null;
}

/**
 * SCHEDULE_INVALID for a cron Azure wouldn't take, before anything is
 * written: `where` names what gave it (`--schedule`, `azine.json`'s entry
 * for seed), `details.schedule` and `details.reason`.
 */
export function checkSchedule(schedule: string, where: string): void {
  const reason = scheduleProblem(schedule);

  if (reason === null) return;

  throw new AzineError("SCHEDULE_INVALID", `${where} "${schedule}" isn't a schedule Azure takes: ${reason}`, { hint: scheduleHint, details: { schedule, reason } });
}

/**
 * The job's command as the container's `args` (observed: `args` alone
 * replaces the image's CMD and keeps its ENTRYPOINT): for a Railpack image,
 * whose ENTRYPOINT is `bash -c`, the whole string as one argument, shell
 * syntax and all; for a Dockerfile image, its words split as a shell would
 * split them, without running one. Undefined without a command: the image's
 * own start command runs.
 */
export function jobArgs(command: string | undefined, build: "railpack" | "dockerfile", job: string): string[] | undefined {
  if (command === undefined) return undefined;

  // Every build: Railpack's `bash -c` refuses an unclosed quote too, so the job would only fail when it runs.
  const quote = unclosedQuote(command);

  if (quote !== null) {
    throw new AzineError("INVALID_ARGUMENTS", `${plain(job)}'s command in azine.json, ${plain(command)}, opens a ${quote} it never closes; nothing was written`, { hint: `close the quote in ${plain(job)}'s command in azine.json` });
  }

  return build === "railpack" ? [command] : shellWords(command).words;
}

/** The quote a command opens and never closes, as a POSIX shell reads it; null when every quote closes. A trailing lone backslash isn't one. */
export function unclosedQuote(command: string): "'" | '"' | null {
  return shellWords(command).open;
}

/** A command split as a shell splits it: its words, and the quote left open at its end (null when every one closes). */
type SplitCommand = { words: string[]; open: "'" | '"' | null };

/** A command's words as a POSIX shell splits them: on unquoted whitespace, single quotes literal, double quotes and backslashes escaping; and the quote left open at its end. */
function shellWords(command: string): SplitCommand {
  const words: string[] = [];
  let word: string | null = null;
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? "";

    if (quote === "'") {
      if (char === "'") quote = null;
      else word = `${word ?? ""}${char}`;
    } else if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "\\" && /["\\$`]/.test(command[index + 1] ?? "")) {
        index += 1;
        word = `${word ?? ""}${command[index] ?? ""}`;
      } else word = `${word ?? ""}${char}`;
    } else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else if (char === "\\") {
      index += 1;
      word = `${word ?? ""}${command[index] ?? ""}`;
    } else if (/\s/.test(char)) {
      if (word !== null) words.push(word);

      word = null;
    } else word = `${word ?? ""}${char}`;
  }

  if (word !== null) words.push(word);

  return { words, open: quote };
}
