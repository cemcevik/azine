// A job's choices as `azine job set` and the planned dashboard change them:
// when it runs (its cron, or a trigger set in Azure), its command, and its
// settings (job-settings.ts). The engine's one function for the group,
// `setJobChoices`, checks a change by the same rules for every caller and
// saves it through the job's store; the caller writes the file (the CLI,
// azine.json) or its own copy (the dashboard), so the engine never touches a
// file, as `setAppSettings` does for an App's sizing. Nothing is sent to
// Azure: the next deploy applies the change (the Plan updates the Job for
// it).

import { presentFields, settingsGiven } from "./app-settings.ts";
import { AzineError } from "./errors.ts";
import { checkSchedule, jobTriggers, unclosedQuote } from "./job-spec.ts";
import { jobScalingFields, jobSettingNames, jobSettingsProblem } from "./job-settings.ts";
import { plain } from "./plain.ts";

import type { JobSettings } from "./job-settings.ts";

/** What can be changed of a job, in `azine.json`'s key order: when it runs, its command, then its settings. */
export const jobChoiceNames = ["schedule", "trigger", "command", ...jobSettingNames] as const;

export type JobChoiceName = (typeof jobChoiceNames)[number];

/** A job's choices as `azine.json` holds them, each absent unless written: its cron or `trigger: azure`, its command (absent for its image's own), its settings. */
export type JobChoices = { schedule?: string; trigger?: (typeof jobTriggers)[number]; command?: string } & JobSettings;

/**
 * A change to a job's choices, as given: a cron, a trigger (`azure` the
 * one azine knows), a command (`""` for its image's own), settings. Each
 * left out keeps what the job holds.
 */
export type JobChoicesChange = { schedule?: string; trigger?: string; command?: string } & JobSettings;

/**
 * Where a job's choices are saved: what `azine.json` holds for it, and how
 * the caller writes the new choices there (the CLI its azine.json, the
 * dashboard its own copy).
 */
export type JobChoicesStore = {
  /** The choices `azine.json` holds for the job now. */
  saved: JobChoices;
  /** Writes `choices`, every choice the job holds after the change, to `azine.json`. */
  save(choices: JobChoices): Promise<void>;
};

/** The job a change is for: its name, and the App whose image it runs (`from`), when it runs one. */
export type JobOfChoices = { name: string; from?: string | undefined };

/** What `setJobChoices` did: every choice the job holds after the change, and the ones that changed (none: nothing was saved). */
export type JobChoicesSet = { saved: JobChoices; changed: JobChoiceName[] };

/** INVALID_ARGUMENTS for a command with a quote it never closes, which neither a shell nor azine's split for a Dockerfile image takes. */
export function checkJobCommand(command: string, job: string, verb: "add" | "set"): void {
  const quote = unclosedQuote(command);

  if (quote === null) return;

  throw new AzineError("INVALID_ARGUMENTS", `--command ${plain(command)} opens a ${quote} it never closes; nothing was written`, { next: { kind: "job-command-quote", job, verb } });
}

/**
 * Throws why `change` can't be written to `job`, whose entry holds
 * `saved`: one of when it runs, a trigger azine knows, something to
 * change, a cron Azure takes (SCHEDULE_INVALID), a command whose quotes
 * close, a command for a job on another App's image, settings the job's
 * trigger takes, no scaling setting left under a trigger set in Azure.
 */
function checkJobChange(job: JobOfChoices, change: JobChoicesChange, saved: JobChoices): void {
  const { name } = job;
  const { schedule, trigger, command } = change;

  if (schedule !== undefined && trigger !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", "--schedule and --trigger both say when the job runs; give one", {
      next: { kind: "job-schedule-or-trigger", job: name },
    });
  }

  if (trigger !== undefined && !jobTriggers.some((known) => known === trigger)) {
    throw new AzineError("INVALID_ARGUMENTS", `--trigger ${plain(trigger)} isn't a trigger azine knows: the one there is is azure, a trigger set in the Azure portal`, {
      next: { kind: "job-trigger", job: name },
    });
  }

  if (schedule === undefined && trigger === undefined && command === undefined && settingsGiven(jobSettingNames, change).length === 0) {
    throw new AzineError("INVALID_ARGUMENTS", "No change was given; nothing was written", {
      next: { kind: "job-set-what", job: name },
    });
  }

  if (schedule !== undefined) checkSchedule(schedule, "--schedule");

  if (command !== undefined && command !== "") checkJobCommand(command, name, "set");

  if (command === "" && job.from !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `${name} runs another App's image, so it needs a command; nothing was written`, { next: { kind: "job-command", job: name } });
  }

  const runsOn = trigger !== undefined ? "azure" : schedule !== undefined ? undefined : saved.trigger;
  const problem = jobSettingsProblem(name, runsOn, settingsOf(change), "flags");

  if (problem !== null) throw new AzineError("INVALID_ARGUMENTS", `${problem.problem}; nothing was written`, { hint: problem.hint });

  // A scaling setting azine.json already holds, under a trigger moving to Azure: the portal scales it from then on.
  const scaling = runsOn === "azure" ? jobScalingFields.find((field) => saved[field] !== undefined && change[field] === undefined) : undefined;

  if (scaling !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `${name} has ${scaling} ${String(saved[scaling])} in azine.json, which a trigger set in Azure doesn't take: its scaling is set in the Azure portal; nothing was written`, {
      next: { kind: "job-scaling", job: name, field: scaling },
    });
  }
}

/** The settings of `change`, those given alone. */
function settingsOf(change: JobChoicesChange): JobSettings {
  return Object.fromEntries(settingsGiven(jobSettingNames, change).map((field) => [field, change[field]]));
}

/** Choices as a change leaves them, one taken out as undefined. */
type ChoicesWritten = { [Field in JobChoiceName]?: JobChoices[Field] | undefined };

/** `choices` with each absent one left out, in `azine.json`'s key order. */
function ordered(choices: ChoicesWritten): JobChoices {
  return presentFields(choices, jobChoiceNames);
}

/**
 * A job's choices changed: `azine job set`'s and the dashboard's one function
 * for the group. Checks `change` against what `store` holds before anything
 * is written, then saves the job's choices with it through `store` when any
 * changed: a cron takes the place of a trigger set in Azure and the other way
 * round, a command of `""` goes back to the image's own. Nothing is sent to
 * Azure; the next deploy applies it.
 */
export async function setJobChoices(job: JobOfChoices, change: JobChoicesChange, store: JobChoicesStore): Promise<JobChoicesSet> {
  checkJobChange(job, change, store.saved);

  const { schedule, trigger, command } = change;

  const saved = ordered({
    ...store.saved,
    ...(schedule !== undefined && { schedule, trigger: undefined }),
    ...(trigger === "azure" && { trigger: "azure" as const, schedule: undefined }),
    ...(command !== undefined && { command: command === "" ? undefined : command }),
    ...settingsOf(change),
  });

  const changed = jobChoiceNames.filter((field) => store.saved[field] !== saved[field]);

  if (changed.length > 0) await store.save(saved);

  return { saved, changed };
}
