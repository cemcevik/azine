import { useState } from "react";

import { appNameRule, scheduleHint, scheduleProblem, scheduleWords, targetNamed, isJob } from "@azine/engine";
import { Box, Text, useInput } from "ink";

import { defaultStartShown, hostedOn, hostOptions, routeTo } from "./build/route.ts";
import { ChangeApp, HostAsk, OptionAsk } from "./change-app.tsx";
import { Checklist } from "./tui/checklist.tsx";
import { Dim, editText, Hints, Line, Styled, Typed } from "./tui/look.tsx";
import { plain } from "@azine/engine";
import { AnswerLine, NameAsk } from "./tui/questions.tsx";

import type { RailpackCommands } from "./build/detect.ts";
import type { AppRoute, CommandField } from "./build/route.ts";
import type { ChangeRow } from "./change-app.tsx";
import type { TextField } from "./tui/look.tsx";
import type { NameCheck, NamePrompt, Question, Settled } from "./tui/questions.tsx";
import type { ShownIn, TargetName } from "@azine/engine";

// The Apps question of a first deploy with several Apps:
// every App ticked to start, space unticks one, ⏎ goes on with the ticked
// ones, and `c` opens "Change <App>": its name (editable on a first
// deploy, checked as typed), its kind (web App or job), and
// the commands Railpack starts and builds it with, or a
// job's Runs, Schedule and Command.

/**
 * What "Change…" set for a job: how it runs, its cron
 * in UTC (null until a person chose one: ticking the job asks it, so a job
 * never deploys without one), and its command (absent: the image's own).
 */
export type JobChange = { runs: "schedule" | "azure"; schedule: string | null; command?: string };

/** What "Change…" set for one App: its name, Railpack's commands (each only when set), the Target the Hosted on row picked, absent for the one detected, and its job settings when its Kind is job. */
export type AppChange = { name: string; commands: RailpackCommands; target?: TargetName; job?: JobChange };

/** What the Apps question was answered with: the Apps ticked, by path (absent: every App), and what "Change…" set, by path. */
export type AppsPicked = { ticked?: string[] | undefined; changes?: Record<string, AppChange> | undefined; packageCommands?: Record<string, RailpackCommands> | undefined };

/** What the Apps question was left with, kept while the deploy asks: the Apps ticked and what was changed, by path, and the row the cursor was on. */
export type AppsKept = { ticked: string[] | null; changes: Record<string, AppChange>; at: number };

/**
 * One App's row: its folder from the root (its key), its name as detected,
 * the row's text after the name, what "Change…" says of it, the commands
 * it starts with, and how it starts: ticked, unticked (a folder that
 * doesn't look like a web server), or refused (a JS workspace's package,
 * marked ✗: never ticked, never changed).
 */
export type PickedRow = {
  path: string;
  name: string;
  /** The row's text after the name, for the Route the App goes by now (the Hosted on row's pick changes it), its job settings when it is a job, and the commands set for it. */
  detail: (route: AppRoute, job: JobChange | undefined, commands: RailpackCommands) => string;
  /** What "Change…" says of it after its name, for a web App or a job. */
  about: (job: JobChange | undefined, commands: RailpackCommands) => string;
  dockerfile: boolean;
  /** The App's Route as detected: the Hosted on row's Target and the Targets it can pick. */
  route: AppRoute;
  /** The App's build on Azure on Functions (`npm run build`, `npm install`), shown read-only there; null for an App that can't run on Functions. */
  functionsBuild: string | null;
  commands: RailpackCommands;
  /** The commands azine writes for a workspace's package, which run from the workspace's root; null for any other App. */
  workspaceCommands: RailpackCommands | null;
  /** An App at its workspace's root: azine's build command, which builds its packages first, shown read-only. */
  rootBuild: boolean;
  start: "ticked" | "unticked" | "refused";
  /** A package of an Nx or Rush workspace not built from a Dockerfile: azine writes no commands for it, so both are named before it deploys. */
  needsCommands: boolean;
  /** A folder that looks like a job (it doesn't look like a web server, and is no JS workspace's package): its Kind starts as job. */
  looksLikeJob: boolean;
  /** The Target a job of it runs on (one that runs images: a Container Apps Job), when its Kind is a choice; null for a JS workspace's package or an App no such Target takes. */
  jobTarget: TargetName | null;
};

/** The names each App goes by now, by path. */
export type AppNames = Record<string, string>;

/** Where Change… puts the cursor for an Nx or Rush package ticked without its commands: its Start command row, after Name, Hosted on and Kind. */
const startCommandAt = 3;

type Field = "name" | "hostedOn" | "kind" | "startCommand" | "buildCommand" | "runs" | "schedule" | "command";

const labels: Record<Field, string> = { name: "Name", hostedOn: "Hosted on", kind: "Kind", startCommand: "Start command", buildCommand: "Build command", runs: "Runs", schedule: "Schedule", command: "Command" };

/** The cron a job's Schedule row and question start from until one is chosen. */
export const startingSchedule = "0 2 * * *";

/** How a job runs, as its Runs row and question say it (`job add`'s words). */
const runsWords = { schedule: "on a schedule", azure: "trigger set in Azure" } as const;

/** What a job's Command row shows when none is set: the image runs its own. */
const imagesOwn = "the image's own";

/** A command as "Change…" shows it: the one set, else Railpack's own (a start command azine's server entry); a Dockerfile App's are its Dockerfile's. */
function commandShown(row: PickedRow, route: AppRoute, field: "startCommand" | "buildCommand", command: string | undefined): string {
  if (row.dockerfile) return "from the Dockerfile";

  return command ?? (field === "startCommand" ? defaultStartShown(route) : "Railpack's default");
}

/** The note on a workspace package's command rows and answer lines. */
const fromWorkspaceRoot = "from the workspace root";

/** A package's command row with no command yet. */
const neededWords = "needed";

/**
 * `? Start command for admin  run from the workspace root`: a command an Nx or Rush package needs, typed once and saved
 * in azine.json; empty is not taken. In the Apps question, the first
 * deploy's questions and after a new folder's Add alike.
 */
function packageCommandPrompt<T>(app: string, field: CommandField, initial: string, answer: (command: string) => T): NamePrompt<T> {
  return {
    title: `${labels[field]} for ${plain(app)}`,
    subtitle: "run from the workspace root",
    initial,
    enter: "save",
    check: (typed) =>
      Promise.resolve(typed.trim() === "" ? { ok: false, message: `${neededWords}: azine doesn't know the command that ${field === "buildCommand" ? "builds" : "starts"} it` } : { ok: true, message: "✓ saved in azine.json for later deploys" }),
    answer: (typed): Settled<T> => ({ answers: answer(typed.trim()), line: <AnswerLine label={labels[field]} value={plain(typed.trim())} note={fromWorkspaceRoot} /> }),
  };
}

/** The questions for an Nx or Rush package's missing commands, among a first deploy's questions: each `set` into the answers. */
export function packageCommandQuestions<T>(app: string, missing: CommandField[], set: (answers: T, field: CommandField, command: string) => T): Question<T>[] {
  return missing.map((field) => ({
    id: `${field} ${app}`,
    reading: "",
    ask: (answers: T) => Promise.resolve({ name: packageCommandPrompt<T>(app, field, "", (command) => set(answers, field, command)) }),
  }));
}

/** The commands an Nx or Rush package still needs, build first, with those set. */
function missingOf(row: PickedRow, commands: RailpackCommands): CommandField[] {
  return row.needsCommands ? (["buildCommand", "startCommand"] as const).filter((field) => (commands[field] ?? "") === "") : [];
}

/** When a cron runs next, as the Schedule row's note and check say it: `next Sat 21 Nov 03:00 CET · UTC`; one that never runs says so. */
function nextRunNote(schedule: string, shown: ShownIn): string {
  return `${scheduleWords(schedule, shown).next ?? "never runs"} · UTC`;
}

/** The job's Schedule question, in Change… and for a job ticked without one: checked as typed against the dialect Azure takes (SCHEDULE_INVALID's reason), `0 2 * * *` to start. */
function ScheduleAsk({ app, initial, shown, enter, back, save }: { app: string; initial: string; shown: ShownIn; enter: string; back: () => void; save: (schedule: string) => void }) {
  return (
    <NameAsk<string>
      prompt={{
        title: `Schedule for ${app}`,
        subtitle: "minute hour day-of-month month day-of-week, in UTC",
        rule: scheduleHint,
        initial,
        replaceOnType: true,
        enter,
        check: (typed) => {
          const problem = scheduleProblem(typed);

          return Promise.resolve(problem === null ? { ok: true, message: `✓ ${nextRunNote(typed.trim(), shown)}` } : { ok: false, message: problem });
        },
        answer: (typed) => ({ answers: typed.trim(), line: null }),
      }}
      initial={initial}
      back={back}
      backLabel="esc back"
      onSettle={(_settled, typed) => save(typed.trim())}
    />
  );
}

type Mode =
  | { kind: "list" }
  | { kind: "change"; path: string; at: number }
  | { kind: "host"; path: string; at: number }
  | { kind: "kind"; path: string; at: number }
  | { kind: "runs"; path: string; at: number }
  | { kind: "edit"; path: string; field: "name" | "startCommand" | "buildCommand" | "schedule" | "command"; at: number }
  /** A job ticked without a schedule, asked on ⏎ before the question settles: the Apps ticked, kept to settle with. */
  | { kind: "ask-schedule"; path: string; ticked: string[] }
  /** An Nx or Rush package ticked without a command, asked on ⏎ in turn. */
  | { kind: "ask-command"; path: string; field: CommandField; ticked: string[] };

/**
 * The Apps question with "Change…": `settle` gets the paths ticked and
 * what was changed, a job ticked among them with its schedule. `check`
 * says whether a name may be the App's, given the names the others go
 * by; `shown` is when and where a schedule's next run is shown.
 */
export function AppsPicker({
  title,
  subtitle,
  rows,
  kept,
  check,
  shown,
  back,
  settle,
}: {
  title: string;
  subtitle: string;
  rows: PickedRow[];
  kept: AppsKept;
  check: (name: string, path: string, names: AppNames) => Promise<NameCheck>;
  shown: ShownIn;
  back: (() => void) | null;
  settle: (ticked: string[], changes: Record<string, AppChange>) => void;
}) {
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  const [changes, setChanges] = useState<Record<string, AppChange>>(kept.changes);

  // A folder that looks like a job starts as one, on a schedule not yet chosen.
  const changeIn = (from: Record<string, AppChange>, row: PickedRow): AppChange => from[row.path] ?? { name: row.name, commands: row.commands, ...(row.looksLikeJob && { job: { runs: "schedule" as const, schedule: null } }) };
  const changeOf = (row: PickedRow): AppChange => changeIn(changes, row);

  // The Route as the Hosted on row has it: the Target picked there, else the one detected.
  const routeOf = (row: PickedRow): AppRoute => {
    const { target } = changeOf(row);

    return target === undefined ? row.route : routeTo(row.route, target);
  };

  const names: AppNames = Object.fromEntries(rows.map((row) => [row.path, changeOf(row).name]));

  const change = (path: string, next: AppChange) => {
    const updated = { ...changes, [path]: next };

    setChanges(updated);
    kept.changes = updated;

    return updated;
  };

  // ⏎ on the list: a job ticked without a schedule is asked one first; then the question settles with every ticked job's settings.
  const finish = (ticked: string[], from: Record<string, AppChange>) => {
    const unnamed = rows.find((row) => ticked.includes(row.path) && missingOf(row, changeIn(from, row).commands).length > 0);
    const field = unnamed === undefined ? undefined : missingOf(unnamed, changeIn(from, unnamed).commands)[0];

    if (unnamed !== undefined && field !== undefined) {
      setMode({ kind: "ask-command", path: unnamed.path, field, ticked });

      return;
    }

    const unscheduled = rows.find((row) => ticked.includes(row.path) && changeIn(from, row).job?.runs === "schedule" && changeIn(from, row).job?.schedule === null);

    if (unscheduled !== undefined) {
      setMode({ kind: "ask-schedule", path: unscheduled.path, ticked });

      return;
    }

    const jobs = rows.flatMap((row) => (ticked.includes(row.path) && isJob(changeIn(from, row)) ? [[row.path, changeIn(from, row)] as const] : []));

    settle(ticked, { ...from, ...Object.fromEntries(jobs) });
  };

  if (mode.kind === "list") {
    return (
      <Checklist
        question={{
          title,
          subtitle,
          rows: rows.map((row) => ({ key: row.path, label: changeOf(row).name, detail: row.detail(routeOf(row), changeOf(row).job, changeOf(row).commands), ...(row.start === "refused" && { locked: "✗" }) })),
          ticked: kept.ticked ?? rows.flatMap((row) => (row.start === "ticked" ? [row.path] : [])),
          at: kept.at,
          marks: { on: "◉", off: "◯" },
          keys: "space tick · c change · ↑↓ move · ⏎ continue · esc back · ctrl+c cancel",
          needsOne: true,
          confirm: "continue",
          escape: back === null ? null : "back",
          extra: {
            input: "c",
            act: (path, ticked, at) => {
              // A workspace's package has nothing to change: azine builds it.
              if (rows.find((row) => row.path === path)?.start === "refused") return;

              kept.ticked = ticked;
              kept.at = at;
              setMode({ kind: "change", path, at: 0 });
            },
          },
          // Ticking an Nx or Rush package without its commands opens Change… on them.
          onTick: (path, ticked, at) => {
            const row = rows.find((entry) => entry.path === path);

            if (row === undefined || missingOf(row, changeOf(row).commands).length === 0) return;

            kept.ticked = ticked;
            kept.at = at;
            setMode({ kind: "change", path, at: startCommandAt });
          },
        }}
        onDone={(ticked) => {
          kept.ticked = ticked;
          finish(ticked, changes);
        }}
        onEscape={() => back?.()}
      />
    );
  }

  const row = rows.find((entry) => entry.path === mode.path);

  if (row === undefined) return null;

  const now = changeOf(row);

  if (mode.kind === "ask-schedule") {
    return (
      <ScheduleAsk
        app={plain(now.name)}
        initial={startingSchedule}
        shown={shown}
        enter="use"
        back={() => setMode({ kind: "list" })}
        save={(schedule) => finish(mode.ticked, change(row.path, { ...now, job: { runs: "schedule", ...now.job, schedule } }))}
      />
    );
  }

  const backToChange = (at: number) => () => setMode({ kind: "change", path: row.path, at });

  // ⏎ with an Nx or Rush package ticked without a command: each asked in turn, then the question goes on; esc goes back to the list.
  if (mode.kind === "ask-command") {
    const { field, ticked } = mode;

    return (
      <NameAsk<string>
        key={`${row.path} ${field}`}
        prompt={packageCommandPrompt(now.name, field, "", (command) => command)}
        initial=""
        back={() => setMode({ kind: "list" })}
        backLabel="esc back"
        onSettle={(settled) => finish(ticked, change(row.path, { ...now, commands: { ...now.commands, [field]: settled.answers } }))}
      />
    );
  }

  // An Nx or Rush package's command in Change…: typed as its own question asks it, empty not taken.
  if (mode.kind === "edit" && row.needsCommands && (mode.field === "startCommand" || mode.field === "buildCommand")) {
    const { field, at } = mode;

    return (
      <NameAsk<string>
        prompt={packageCommandPrompt(now.name, field, now.commands[field] ?? "", (command) => command)}
        initial={now.commands[field] ?? ""}
        back={backToChange(at)}
        backLabel="esc back"
        onSettle={(settled) => {
          change(row.path, { ...now, commands: { ...now.commands, [field]: settled.answers } });
          setMode({ kind: "change", path: row.path, at });
        }}
      />
    );
  }

  if (mode.kind === "edit" && mode.field === "name") {
    return (
      <NameAsk<string>
        prompt={{
          title: `Name for ${plain(now.name)}`,
          subtitle: isJob(now) ? "the Container Apps job's name" : "the Container App's name, and the start of its URL",
          rule: appNameRule,
          lowercase: true,
          initial: now.name,
          enter: "save",
          check: (name) => check(name, row.path, names),
          answer: (name) => ({ answers: name, line: null }),
        }}
        initial={now.name}
        back={backToChange(mode.at)}
        backLabel="esc back"
        onSettle={(_settled, name) => {
          change(row.path, { ...now, name });
          setMode({ kind: "change", path: row.path, at: mode.at });
        }}
      />
    );
  }

  if (mode.kind === "edit" && mode.field === "schedule") {
    return (
      <ScheduleAsk
        app={plain(now.name)}
        initial={now.job?.schedule ?? startingSchedule}
        shown={shown}
        enter="save"
        back={backToChange(mode.at)}
        save={(schedule) => {
          change(row.path, { ...now, job: { runs: "schedule", ...now.job, schedule } });
          setMode({ kind: "change", path: row.path, at: mode.at });
        }}
      />
    );
  }

  if (mode.kind === "edit" && mode.field === "command") {
    return (
      <CommandAsk
        title={`Command for ${plain(now.name)}`}
        empty="empty for the image's own"
        initial={now.job?.command ?? ""}
        back={backToChange(mode.at)}
        save={(command) => {
          const { command: _left, ...job } = now.job ?? { runs: "schedule" as const, schedule: null };

          change(row.path, { ...now, job: command === "" ? job : { ...job, command } });
          setMode({ kind: "change", path: row.path, at: mode.at });
        }}
      />
    );
  }

  if (mode.kind === "edit" && (mode.field === "startCommand" || mode.field === "buildCommand")) {
    const { field } = mode;

    return (
      <CommandAsk
        title={`${labels[field]} for ${plain(now.name)}`}
        empty="empty for Railpack's default"
        initial={now.commands[field] ?? ""}
        back={backToChange(mode.at)}
        save={(command) => {
          const { [field]: _left, ...others } = now.commands;

          change(row.path, { ...now, commands: command === "" ? others : { ...others, [field]: command } });
          setMode({ kind: "change", path: row.path, at: mode.at });
        }}
      />
    );
  }

  const route = routeOf(row);

  // `? Host <app> on`: the Targets the App can run on, the recommended first; the detected one picked again is no change.
  if (mode.kind === "host") {
    const back = backToChange(mode.at);

    return (
      <HostAsk
        app={plain(now.name)}
        options={hostOptions(row.route)}
        current={route.target}
        pick={(target) => {
          const { target: _before, ...rest } = now;

          change(row.path, target === row.route.target ? rest : { ...rest, target });
          back();
        }}
        back={back}
      />
    );
  }

  // `? Kind of <app>`: a web App, or a job, which runs on Container Apps whatever Target the App was on.
  if (mode.kind === "kind") {
    const back = backToChange(mode.at);

    return (
      <OptionAsk<"web" | "job">
        title={`Kind of ${plain(now.name)}`}
        options={[
          { value: "web", label: "web App", detail: "serves requests on a port" },
          { value: "job", label: "job", detail: "runs and exits, on a schedule or by a trigger set in Azure" },
        ]}
        current={isJob(now) ? "job" : "web"}
        pick={(kind) => {
          const { job: _job, ...web } = now;
          // A job runs from an image: an App on a Target that runs none moves to the one a job runs on.
          const imaged = targetNamed(route.target).runsImage || row.jobTarget === null ? {} : { target: row.jobTarget };

          change(row.path, kind === "web" ? web : { ...now, ...imaged, job: now.job ?? { runs: "schedule", schedule: null } });
          back();
        }}
        back={back}
      />
    );
  }

  // `? <app> runs` (in `job add`'s words): on a schedule, or by a trigger set in Azure.
  if (mode.kind === "runs") {
    const back = backToChange(mode.at);
    const job = now.job ?? { runs: "schedule" as const, schedule: null };

    return (
      <OptionAsk<"schedule" | "azure">
        title={`${plain(now.name)} runs`}
        options={[
          { value: "schedule", label: runsWords.schedule, detail: "a cron, in UTC" },
          { value: "azure", label: runsWords.azure, detail: "starts by a trigger you set in the Azure portal" },
        ]}
        current={job.runs}
        pick={(runs) => {
          change(row.path, { ...now, job: { ...job, runs } });
          back();
        }}
        back={back}
      />
    );
  }

  const kindRow: ChangeRow<Field> = { key: "kind", label: labels.kind, value: isJob(now) ? "job" : "web App", note: row.jobTarget === null ? "" : "(web App or job)", edit: { kind: row.jobTarget === null ? "none" : "open" } };
  const nameRow: ChangeRow<Field> = { key: "name", label: labels.name, value: plain(now.name), note: now.name === row.name ? "" : `detected ${plain(row.name)}`, edit: { kind: "open" } };

  const edit = (field: Field, at: number) => {
    if (field === "hostedOn") setMode({ kind: "host", path: row.path, at });
    else if (field === "kind") setMode({ kind: "kind", path: row.path, at });
    else if (field === "runs") setMode({ kind: "runs", path: row.path, at });
    else setMode({ kind: "edit", path: row.path, field, at });
  };

  // A job's Change…: Name, Kind, Runs, the Schedule with its next run (on a schedule), and the Command; the values with a note line up.
  if (now.job !== undefined) {
    const { job } = now;
    const cron = job.schedule ?? startingSchedule;
    const noted = [kindRow.value, runsWords[job.runs], ...(job.runs === "schedule" ? [cron] : [])];
    const width = Math.max(...noted.map((value) => value.length));

    const jobRows: ChangeRow<Field>[] = [
      nameRow,
      { ...kindRow, value: kindRow.value.padEnd(width) },
      { key: "runs", label: labels.runs, value: runsWords[job.runs].padEnd(width), note: "(on a schedule or trigger set in Azure)", edit: { kind: "open" } },
      ...(job.runs === "schedule" ? [{ key: "schedule" as const, label: labels.schedule, value: cron.padEnd(width), note: nextRunNote(cron, shown), edit: { kind: "open" as const } }] : []),
      { key: "command", label: labels.command, value: plain(job.command ?? imagesOwn), note: "", edit: { kind: "open" } },
    ];

    return <ChangeApp title={`Change ${plain(now.name)}`} about={plain(row.about(job, now.commands))} rows={jobRows} at={mode.at} truncate edit={edit} back={() => setMode({ kind: "list" })} />;
  }

  const hosted = hostedOn(route);
  const functionsBuild = targetNamed(route.target).runsImage ? null : (row.functionsBuild ?? "npm install");

  // "Change <App>": every row stops the cursor; ⏎ opens the name's, a command's or (with two Targets) Hosted on's own screen, Kind's where it can be a job, not a Dockerfile App's commands.
  // A Function App has no Start command (the Functions host starts it) and its build on Azure is shown, not edited.
  // A workspace's package runs azine's commands from the workspace's root, unless one is set.
  const command = (field: "startCommand" | "buildCommand"): ChangeRow<Field> => {
    // An Nx or Rush package's: the one named, else needed, run from the workspace's root.
    if (row.needsCommands) return { key: field, label: labels[field], value: plain(now.commands[field] ?? neededWords), note: fromWorkspaceRoot, edit: { kind: "open" } };

    const written = now.commands[field] === undefined ? row.workspaceCommands?.[field] : undefined;

    return { key: field, label: labels[field], value: plain(commandShown(row, route, field, now.commands[field] ?? written)), note: written === undefined ? "" : fromWorkspaceRoot, edit: { kind: row.dockerfile || (written !== undefined && row.rootBuild) ? "none" : "open" } };
  };

  const commandRows: ChangeRow<Field>[] =
    // A workspace's package on Functions shows azine's command that builds its flat folder, run from the workspace's root.
    functionsBuild === null ? [command("startCommand"), command("buildCommand")] : [{ key: "buildCommand", label: labels.buildCommand, value: plain(functionsBuild), note: row.workspaceCommands === null ? "on Azure" : "from the workspace root", edit: { kind: "none" } }];

  const changeRows: ChangeRow<Field>[] = [
    nameRow,
    { key: "hostedOn", label: labels.hostedOn, value: hosted.value, note: hosted.note, edit: { kind: row.route.framework.targets.length > 1 ? "open" : "none" } },
    kindRow,
    ...commandRows,
  ];

  return (
    <ChangeApp
      title={`Change ${plain(now.name)}`}
      about={plain(row.about(undefined, now.commands))}
      rows={changeRows}
      at={mode.at}
      truncate
      edit={edit}
      back={() => setMode({ kind: "list" })}
    />
  );
}

/** A command typed in place: ⏎ saves it, an empty one goes back to the default `empty` names; esc goes back without saving. */
export function CommandAsk({ title, empty, initial, back, save }: { title: string; empty: string; initial: string; back: () => void; save: (command: string) => void }) {
  const [field, setField] = useState<TextField>({ text: initial, cursor: initial.length });

  useInput((input, key) => {
    if (key.return) save(field.text.trim());
    else if (key.escape) back();
    else setField((current) => editText(current, input, key) ?? current);
  });

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{title}</Styled>
        <Dim>{`  ${empty}`}</Dim>
      </Line>
      <Text>
        {"    "}
        <Styled hue="cyan">› </Styled>
        <Typed field={field} />
      </Text>
      <Hints>⏎ save · esc back · ctrl+c cancel</Hints>
    </Box>
  );
}
