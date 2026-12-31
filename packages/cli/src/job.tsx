import { printJson } from "./json-print.ts";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";

import { appNameProblem, appNameRule, appObject, appResourceId, AzineError, checkJobCommand, checkSchedule, fromSourceProblem, groupIdAt, isJob, jobChoiceNames, jobSettingNames, jobSettingsProblem, jobTriggers, namingOf, nextRun, plain, scheduleHint, scheduleLine, scheduleProblem, setJobChoices, targetOf, unclosedQuote, withFields, writtenSettings } from "@azine/engine";
import { Text } from "ink";

import { checkCiPin, writeBump } from "./ci-pin.tsx";
import { commandHelp } from "./help.ts";
import { commands } from "./commands.ts";
import { stringValue } from "./flag-values.ts";
import { findLink, projectPathOf, writeLink } from "./link.ts";
import { printLinkNotices } from "./link-notices-printed.tsx";
import { Cancelled, printLines } from "./tui/look.tsx";
import { AnswerLine, askQuestions } from "./tui/questions.tsx";

import type { Invocation } from "./cli.ts";
import type { Question } from "./tui/questions.tsx";
import type { AppEntry, JobChoiceName, JobChoices, JobChoicesStore, JobSettings, Link } from "@azine/engine";
import type { LinkNotice } from "./link-notices.ts";

// The job family: `job add`
// writes a job into azine.json and nothing else; the next `azine deploy`
// builds it and makes its Container Apps Job. A job is built from
// its own folder (`--path`) or runs a web App's image (`--from`);
// `job run` runs it once and `job set` changes it in azine.json.

/**
 * What `job add` settles before it writes: the job's folder from the
 * Project's root, or the App whose image it runs; its schedule or trigger;
 * and its command, which a `--from` job needs.
 */
type JobAnswers = { path: string | undefined; from: string | undefined; schedule: string | undefined; trigger: (typeof jobTriggers)[number] | undefined; command: string | undefined };

/**
 * `job add --json` and `job set --json`: the job as
 * every `--json` names an App, its Target beside it, then the entry's other
 * fields as written (a `--from` job's without the path its App lends it;
 * `name`, `kind` and `containerApp` are in `app`), and when it runs next,
 * UTC: null for a trigger set in Azure, or a cron that never runs.
 */
async function jobJson(link: Link, entry: AppEntry, now: number) {
  const stage = link.stages.production;
  const target = targetOf(entry);
  const { name, kind: _kind, containerApp: _containerApp, path, target: _target, ...fields } = entry;
  const id = await appResourceId(namingOf({ ...link, apps: [entry] }), entry, groupIdAt(stage));

  return {
    app: appObject(name, id, "job"),
    target: target.name,
    ...(entry.from === undefined && { path }),
    ...fields,
    nextRun: entry.schedule === undefined ? null : (nextRun(entry.schedule, now)?.toISOString() ?? null),
  };
}

/** The Apps whose image a job can run: web Apps on Container Apps (a Function App runs no image), not moved to another Target. */
function imageApps(link: Link): AppEntry[] {
  return link.apps.filter((app) => fromSourceProblem(link.apps, app.name) === null);
}

/** `azine job`: its help; with --json, which can't print help, INVALID_ARGUMENTS naming the subcommand. */
export async function job(invocation: Invocation): Promise<void> {
  if (invocation.json) {
    throw new AzineError("INVALID_ARGUMENTS", "azine job needs a subcommand: add, set or run", { hint: "run azine job add <name> --path <folder> --schedule \"<cron>\" --json, or azine job run <name> --json" });
  }

  invocation.io.stdout(commandHelp(commands.job));
}

/**
 * `azine job add <name>`: checks the name, folder and schedule or trigger,
 * asks a missing one at a terminal (INVALID_ARGUMENTS without one), adds
 * the job to azine.json, and says to deploy it.
 */
export async function jobAdd(invocation: Invocation): Promise<void> {
  const { io, values } = invocation;
  const [name = ""] = invocation.positionals;
  const found = await findLink(io.cwd, io);

  if (found === null) {
    throw new AzineError("NOT_LINKED", "No azine.json in this folder or above it: azine job add adds a job to a Project azine has deployed", {
      hint: "run azine deploy to deploy the Project first, then azine job add from its folder",
    });
  }

  const { link, root } = found;

  checkJobName(name, link);

  const given = givenAnswers(invocation, root, link, name);

  if (given.path !== undefined && !(await isFolder(resolve(root, given.path)))) {
    throw new AzineError("INVALID_ARGUMENTS", `--path ${plain(stringValue(values, "path") ?? "")} isn't a folder`, {
      hint: "run azine job add again with --path naming the folder the job is built from",
    });
  }

  const settings = settingsOfFlags(invocation, "add");

  // A trigger given as a flag refuses a scaling flag before anything is asked; one picked at the terminal, after.
  checkSettings(name, given.trigger, settings);

  const answers = invocation.interactive ? await askMissing(invocation, root, link, name, given) : refuseMissing(name, given);
  const { from, command } = answers;

  checkSettings(name, answers.trigger, settings);

  // A `--from` job's folder is its App's: azine.json names the App in its place.
  const path = from === undefined ? (answers.path ?? ".") : (link.apps.find((app) => app.name === from)?.path ?? ".");

  const entry: AppEntry = withFields(
    {
      name,
      path,
      ...(from !== undefined && { from }),
      kind: "job",
      ...(answers.schedule !== undefined && { schedule: answers.schedule }),
      ...(answers.trigger !== undefined && { trigger: answers.trigger }),
      ...(command !== undefined && command !== "" && { command }),
    },
    settings,
  );

  const bump = await checkCiPin(invocation, { command: "job add", root, writes: ["azine.json"] });

  const { notices } = await writeLink(root, { ...link, apps: [...link.apps, entry] }, io);
  // The answered bump goes with azine.json, once it is written.
  await writeBump(invocation, bump);

  const shown = { now: io.clock.now(), timeZone: io.clock.timeZone };

  if (invocation.json) {
    printJson(io, "job add", { ...(await jobJson(link, entry, shown.now)), ...(notices.length > 0 && { notices }) });

    return;
  }

  // The schedule line: the cron, its English, the next run in the person's time.
  const when = entry.schedule === undefined ? "trigger set in Azure" : scheduleLine(entry.schedule, shown);

  printLines(io, <Text>{`Added ${plain(name)} · ${plain(when)} · run azine deploy to create it`}</Text>);
  printLinkNotices(invocation, notices);
}

/** INVALID_ARGUMENTS for a name that isn't one, or one azine.json already has: Apps and jobs share one set of names. */
function checkJobName(name: string, link: Link): void {
  if (appNameProblem(name) !== null) {
    throw new AzineError("INVALID_ARGUMENTS", `${plain(name)} is not a valid job name: ${appNameRule}`, {
      hint: `run azine job add again with a name of ${appNameRule}`,
    });
  }

  if (link.apps.some((app) => app.name === name)) {
    throw new AzineError("INVALID_ARGUMENTS", `azine.json already has an App named ${name}; a job's name can't be an App's or another job's`, {
      hint: "run azine job add again with another name",
    });
  }
}

/**
 * The answers the flags give, each checked: the folder (from here, kept
 * from the Project's root) or the App whose image the job runs, the cron,
 * the trigger, the command; `--path` with `--from`, `--schedule` with
 * `--trigger`, or a command with a quote it never closes is
 * INVALID_ARGUMENTS.
 */
function givenAnswers(invocation: Invocation, root: string, link: Link, name: string): JobAnswers {
  const { io, values } = invocation;
  const path = stringValue(values, "path");
  const from = stringValue(values, "from");
  const schedule = stringValue(values, "schedule");
  const trigger = stringValue(values, "trigger");
  const command = stringValue(values, "command");

  if (path !== undefined && from !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", "--path and --from both say where the job's image comes from; give one", {
      hint: "run azine job add again with --path <folder> for a job built from its own folder, or --from <app> for one that runs a web App's image",
    });
  }

  if (from !== undefined) checkFrom(from, link);

  if (schedule !== undefined && trigger !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", "--schedule and --trigger both say when the job runs; give one", {
      hint: "run azine job add again with --schedule \"<cron>\" for a job on a schedule, or --trigger azure for one started by a trigger set in the Azure portal",
    });
  }

  if (trigger !== undefined && !jobTriggers.some((known) => known === trigger)) {
    throw new AzineError("INVALID_ARGUMENTS", `--trigger ${plain(trigger)} isn't a trigger azine knows: the one there is is azure, a trigger set in the Azure portal`, {
      hint: "run azine job add again with --trigger azure",
    });
  }

  if (schedule !== undefined) checkSchedule(schedule, "--schedule");

  if (command !== undefined) checkJobCommand(command, name, "add");

  return {
    path: path === undefined ? undefined : projectPath(resolve(io.cwd, path), root, `--path ${path}`),
    from,
    schedule,
    trigger: trigger === "azure" ? "azure" : undefined,
    command: command === "" ? undefined : command,
  };
}

/** INVALID_ARGUMENTS for a `--from` that names no web App on Container Apps in azine.json: a job, a Function App, or nothing. */
function checkFrom(from: string, link: Link): void {
  const problem = fromSourceProblem(link.apps, from);
  const apps = imageApps(link).map((app) => app.name);
  const hint = apps.length === 0 ? "deploy a web App on Container Apps first, or run azine job add again with --path <folder> for a job built from its own folder" : `run azine job add again with --from naming one of ${apps.join(", ")}, or --path <folder> for a job built from its own folder`;

  if (problem === "missing") throw new AzineError("INVALID_ARGUMENTS", `--from ${plain(from)} names no App in azine.json, which lists ${link.apps.length === 0 ? "none" : link.apps.map((app) => app.name).join(", ")}`, { hint });

  if (problem === "job") throw new AzineError("INVALID_ARGUMENTS", `--from ${from} names a job; a job runs a web App's image`, { hint });

  if (problem === "functionApp") throw new AzineError("INVALID_ARGUMENTS", `--from ${from} names a Function App, which runs no image; a job runs the image of a web App on Container Apps`, { hint });

  const movedTo = link.apps.find((app) => app.name === from)?.movedTo;

  if (problem === "moved" && movedTo !== undefined) throw new AzineError("INVALID_ARGUMENTS", `--from ${from} names an App that moved to ${movedTo}`, { hint: `run azine job add again with --from ${movedTo}` });
}

/** A folder's path from the Project's root, as azine.json keeps it (`.` for the root); INVALID_ARGUMENTS for one outside the Project. */
function projectPath(folder: string, root: string, given: string): string {
  const path = projectPathOf(root, folder);

  if (path === null) {
    throw new AzineError("INVALID_ARGUMENTS", `${plain(given)} is outside the Project, whose azine.json is in ${plain(root)}`, {
      hint: "run azine job add again with --path naming a folder in the Project",
    });
  }

  return path;
}

/** Whether the folder exists. */
async function isFolder(folder: string): Promise<boolean> {
  return (await stat(folder).catch(() => null))?.isDirectory() === true;
}

/** Without a terminal, a missing choice is INVALID_ARGUMENTS naming its flag. */
function refuseMissing(name: string, given: JobAnswers): JobAnswers {
  if (given.path === undefined && given.from === undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `azine job add needs the folder ${plain(name)} is built from, or the App whose image it runs: give --path or --from`, {
      hint: `run azine job add ${plain(name)} --path <folder> or --from <app> again, or run it at a terminal to be asked`,
    });
  }

  if (given.schedule === undefined && given.trigger === undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `azine job add needs to know when ${plain(name)} runs: give --schedule or --trigger`, {
      hint: `run azine job add ${plain(name)} again with --schedule "<cron>" (UTC), or --trigger azure for a trigger set in the Azure portal`,
    });
  }

  // The App's own start command serves requests and never ends, so a job on its image would run until its timeout.
  if (given.from !== undefined && given.command === undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `a job --from ${given.from} needs --command: ${given.from}'s own start command serves requests and never ends`, {
      hint: `run azine job add ${plain(name)} again with --command "<command>", the command it runs in ${given.from}'s image, or run it at a terminal to be asked`,
    });
  }

  return given;
}

/**
 * At a terminal, asks what the flags left out, in the words of the
 * first-deploy Change… rows: the folder, then Runs (on a
 * schedule or trigger set in Azure), then the Schedule.
 */
async function askMissing(invocation: Invocation, root: string, link: Link, name: string, given: JobAnswers): Promise<JobAnswers> {
  const cancelled = new Cancelled("Aborted.", "azine.json was left as it was.");
  const apps = imageApps(link);

  // Where the image comes from, when the flags don't say and a web App's could be it (path or App).
  const imageQuestion: Question<JobAnswers> = {
    id: "image",
    reading: "",
    ask: (answers) => {
      const ownFolder = () => ({ answers: { ...answers, from: undefined }, line: <AnswerLine label="Image" value="built from its own folder" /> });
      const appImage = (app: string, note = "") => ({ answers: { ...answers, path: undefined, from: app }, line: <AnswerLine label="Image" value={`${app}'s image`} note={note} /> });

      if (given.from !== undefined) return Promise.resolve({ auto: appImage(given.from, "from --from") });

      if (given.path !== undefined || apps.length === 0) return Promise.resolve({ auto: { answers, line: null } });

      return Promise.resolve({
        choose: {
          title: "Image",
          options: [
            { key: "folder", label: "built from its own folder", detail: "as an App's", answer: ownFolder },
            ...apps.map((app) => ({ key: app.name, label: `${app.name}'s image`, detail: "with a command of its own", answer: () => appImage(app.name) })),
          ],
        },
      });
    },
  };

  const folderQuestion: Question<JobAnswers> = {
    id: "path",
    reading: "",
    ask: (answers) => {
      const settle = (path: string, note: string) => ({ answers: { ...answers, path }, line: <AnswerLine label="Folder" value={path} note={note} /> });

      if (answers.from !== undefined) return Promise.resolve({ auto: { answers, line: null } });

      if (given.path !== undefined) return Promise.resolve({ auto: settle(given.path, "from --path") });

      return Promise.resolve({
        name: {
          title: "Folder",
          subtitle: "the folder the job is built from, as an App's",
          enter: "use",
          check: async (typed) => {
            const folder = resolve(invocation.io.cwd, typed);

            if (typed === "") return { ok: false, message: "a folder in the Project" };

            if (projectPathOf(root, folder) === null) return { ok: false, message: "outside the Project" };

            return (await isFolder(folder)) ? { ok: true, message: "✓ found" } : { ok: false, message: "no such folder" };
          },
          answer: (typed) => settle(projectPath(resolve(invocation.io.cwd, typed), root, typed), ""),
        },
      });
    },
  };

  const runsQuestion: Question<JobAnswers> = {
    id: "runs",
    reading: "",
    ask: (answers) => {
      const onSchedule = () => ({ answers: { ...answers, trigger: undefined }, line: <AnswerLine label="Runs" value="on a schedule" /> });
      const inAzure = () => ({ answers: { ...answers, schedule: undefined, trigger: "azure" as const }, line: <AnswerLine label="Runs" value="trigger set in Azure" /> });

      if (given.schedule !== undefined) return Promise.resolve({ auto: onSchedule() });

      if (given.trigger !== undefined) return Promise.resolve({ auto: inAzure() });

      return Promise.resolve({
        choose: {
          title: "Runs",
          options: [
            { key: "schedule", label: "on a schedule", detail: "a cron, in UTC", answer: onSchedule },
            { key: "azure", label: "trigger set in Azure", detail: "starts by a trigger you set in the Azure portal", answer: inAzure },
          ],
        },
      });
    },
  };

  const scheduleQuestion: Question<JobAnswers> = {
    id: "schedule",
    reading: "",
    ask: (answers) => {
      const settle = (schedule: string | undefined, note: string) => ({ answers: { ...answers, schedule }, line: schedule === undefined ? null : <AnswerLine label="Schedule" value={schedule} note={note} /> });

      if (answers.trigger !== undefined) return Promise.resolve({ auto: settle(undefined, "") });

      if (given.schedule !== undefined) return Promise.resolve({ auto: settle(given.schedule, "from --schedule") });

      return Promise.resolve({
        name: {
          title: "Schedule",
          subtitle: "minute hour day-of-month month day-of-week, in UTC",
          rule: scheduleHint,
          initial: "0 2 * * *",
          replaceOnType: true,
          enter: "use",
          check: (typed) => {
            const problem = scheduleProblem(typed);

            return Promise.resolve(problem === null ? { ok: true, message: "✓ times are UTC" } : { ok: false, message: problem });
          },
          answer: (typed) => settle(typed.trim(), ""),
        },
      });
    },
  };

  // A `--from` job's command, which its App's image runs in place of the App's own start command (the Command row).
  const commandQuestion: Question<JobAnswers> = {
    id: "command",
    reading: "",
    ask: (answers) => {
      const settle = (command: string | undefined, note: string) => ({ answers: { ...answers, command }, line: command === undefined ? null : <AnswerLine label="Command" value={command} note={note} /> });

      if (given.command !== undefined) return Promise.resolve({ auto: settle(given.command, "from --command") });

      const { from } = answers;

      if (from === undefined) return Promise.resolve({ auto: settle(undefined, "") });

      return Promise.resolve({
        name: {
          title: "Command",
          subtitle: `what ${name} runs on ${from}'s image`,
          // Why it can't run the App's own: shown under the field until something is typed.
          rule: `a job has to finish; ${from}'s own start command runs a server that never does`,
          enter: "use",
          check: (typed) => {
            // A quote never closed: neither a shell nor azine's split for a Dockerfile image takes it.
            const quote = unclosedQuote(typed);

            if (typed.trim() === "") return Promise.resolve({ ok: false, message: "a command, like node scripts/seed.js" });

            return Promise.resolve(quote === null ? { ok: true, message: "✓ runs through the image's entrypoint" } : { ok: false, message: `close the ${quote} this opens` });
          },
          answer: (typed) => settle(typed.trim(), ""),
        },
      });
    },
  };

  return askQuestions(invocation.io, given, [imageQuestion, folderQuestion, runsQuestion, scheduleQuestion, commandQuestion], cancelled);
}

/** The settings the flags give, each flag named as its setting, each a number but memory (`1Gi`, written as azine writes it); a number that isn't one is INVALID_ARGUMENTS. */
function settingsOfFlags(invocation: Invocation, command: "add" | "set"): JobSettings {
  const given: JobSettings = {};

  for (const name of jobSettingNames) {
    const text = stringValue(invocation.values, name);

    if (text === undefined) continue;

    if (name === "memory") {
      given.memory = writtenSettings({ memory: text }).memory ?? text;
      continue;
    }

    const value = text.trim() === "" ? Number.NaN : Number(text);

    if (Number.isNaN(value)) {
      throw new AzineError("INVALID_ARGUMENTS", `--${name} takes a number, not ${text === "" ? "nothing" : plain(text)}; nothing was written`, { hint: `run azine job ${command} --help for each setting and its values` });
    }

    given[name] = value;
  }

  return given;
}

/** INVALID_ARGUMENTS for settings a job running on `trigger` doesn't take (job-settings.ts), before azine.json is touched. */
function checkSettings(name: string, trigger: string | undefined, settings: JobSettings): void {
  const problem = jobSettingsProblem(name, trigger, settings, "flags");

  if (problem !== null) throw new AzineError("INVALID_ARGUMENTS", `${problem.problem}; nothing was written`, { hint: problem.hint });
}

/** How a command refuses a name that is no job: one that names nothing, given azine.json's jobs, and a web App's. */
export type NotAJob = { missing: (jobs: string[]) => AzineError; webApp: (jobs: string[]) => AzineError };

/** The job `name` names in azine.json; the command's INVALID_ARGUMENTS for a name that names none, or names a web App. */
export function namedJob(link: Link, name: string, notAJob: NotAJob): AppEntry {
  const entry = link.apps.find((app) => app.name === name);
  const jobs = link.apps.filter((app) => isJob(app)).map((app) => app.name);

  if (entry === undefined) throw notAJob.missing(jobs);

  if (!isJob(entry)) throw notAJob.webApp(jobs);

  return entry;
}

/** `job set`'s refusals. */
function notAJobToSet(name: string): NotAJob {
  return {
    missing: (jobs) =>
      new AzineError("INVALID_ARGUMENTS", `${plain(name)} names no job in azine.json, which lists ${jobs.length === 0 ? "none" : jobs.join(", ")}; nothing was written`, {
        hint: jobs.length === 0 ? 'add a job with azine job add <name> --path <folder> --schedule "<cron>" first' : `run azine job set again with one of ${jobs.join(", ")}`,
      }),
    webApp: () => new AzineError("INVALID_ARGUMENTS", `${name} is a web App, and azine job set changes jobs; nothing was written`, { hint: `size a web App with azine app set ${name}` }),
  };
}

/** A job's choices as its entry holds them (`job set`'s store). */
function choicesOf(entry: AppEntry): JobChoices {
  return Object.fromEntries(jobChoiceNames.flatMap((field) => (entry[field] === undefined ? [] : [[field, entry[field]]])));
}

/** The entry with `choices` in place of its own, one it no longer holds taken out. */
function withChoices(entry: AppEntry, choices: JobChoices): AppEntry {
  return withFields(entry, Object.fromEntries(jobChoiceNames.map((field) => [field, choices[field]])));
}

/**
 * The parts of `job set`'s line, in the order of `job add`'s: when the job
 * runs, its command, then each setting that changed (only
 * what changed). CPU and memory are one part, as they change
 * together.
 */
function changedParts(entry: AppEntry, changed: readonly JobChoiceName[], shown: Parameters<typeof scheduleLine>[1]): string[] {
  const parts: string[] = [];

  // The schedule line, as on job add's: the cron, its English, the next run in the person's time.
  if (changed.includes("schedule") && entry.schedule !== undefined) parts.push(scheduleLine(entry.schedule, shown));

  if (changed.includes("trigger") && entry.trigger !== undefined) parts.push("trigger set in Azure");

  if (changed.includes("command")) parts.push(entry.command === undefined ? "its image's own start command" : `command ${entry.command}`);

  if (changed.includes("timeout") && entry.timeout !== undefined) parts.push(`timeout ${entry.timeout} s`);

  if (changed.includes("retries") && entry.retries !== undefined) parts.push(`retries ${entry.retries}`);

  if (changed.includes("parallelism") && entry.parallelism !== undefined) parts.push(`parallelism ${entry.parallelism}`);

  if ((changed.includes("cpu") || changed.includes("memory")) && entry.cpu !== undefined && entry.memory !== undefined) parts.push(`${entry.cpu} CPU · ${entry.memory.replace(/Gi$/, " GiB")}`);

  return parts;
}

/**
 * `azine job set <name>`: changes any of `job add`'s choices but the
 * folder: when it runs (`--schedule` or `--trigger
 * azure`), its `--command` (`""` for its image's own), and its settings.
 * Through the engine's `setJobChoices`, which
 * checks each before azine.json is touched and saves through the store
 * `job set` gives it; azine.json alone is written, and the next deploy
 * applies it (the Plan updates the Job for it). `--json` prints the entry as
 * written.
 */
export async function jobSet(invocation: Invocation): Promise<void> {
  const { io, values } = invocation;
  const [name = ""] = invocation.positionals;
  const found = await findLink(io.cwd, io);

  if (found === null) {
    throw new AzineError("NOT_LINKED", "No azine.json in this folder or above it: azine job set changes a job in a Project's azine.json");
  }

  const { link, root } = found;
  const entry = namedJob(link, name, notAJobToSet(name));
  const schedule = stringValue(values, "schedule");
  const trigger = stringValue(values, "trigger");
  const command = stringValue(values, "command");
  const settings = settingsOfFlags(invocation, "set");

  // azine.json is this machine's copy of the Project's settings: the engine checks the change and saves the job's choices through it.
  const notices: LinkNotice[] = [];

  const store: JobChoicesStore = {
    saved: choicesOf(entry),
    // The CI-pin check once the change is checked, before azine.json is written.
    save: async (choices) => {
      const bump = await checkCiPin(invocation, { command: "job set", root, writes: ["azine.json"] });

      const written = await writeLink(root, { ...link, apps: link.apps.map((other) => (other.name === name ? withChoices(entry, choices) : other)) }, io);

      notices.push(...written.notices);
      // The answered bump goes with azine.json, once it is written.
      await writeBump(invocation, bump);
    },
  };

  const given = { ...(schedule !== undefined && { schedule }), ...(trigger !== undefined && { trigger }), ...(command !== undefined && { command }), ...settings };
  const set = await setJobChoices({ name, from: entry.from }, given, store);
  const updated = withChoices(entry, set.saved);
  const changed = set.changed;
  const shown = { now: io.clock.now(), timeZone: io.clock.timeZone };

  if (invocation.json) {
    printJson(io, "job set", { ...(await jobJson(link, updated, shown.now)), ...(notices.length > 0 && { notices }) });

    return;
  }

  printLines(io, <Text>{changed.length === 0 ? `Nothing to change: azine.json already gives ${plain(name)} these settings` : `Changed ${plain(name)} · ${changedParts(updated, changed, shown).map(plain).join(" · ")} · run azine deploy to apply it`}</Text>);
  printLinkNotices(invocation, notices);
}
