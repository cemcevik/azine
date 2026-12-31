import { useState } from "react";

import { appNameRule, targetNamed } from "@azine/engine";
import { Box, Text, useInput } from "ink";

import { appShortLabel, defaultStartShown, hostedOn, hostOptions, movedName, routeName, routeTo } from "./build/route.ts";
import { packageCommandQuestions } from "./apps-question.tsx";
import { ChangeApp, HostAsk } from "./change-app.tsx";
import { nothingCreated } from "./deploy-screens.tsx";
import { shownPath } from "./tui/fit.ts";
import { RowsInView, useListRoom } from "./tui/in-view.tsx";
import { Dim, Hints, Line, printLines, Styled, useCancel, wrapped } from "./tui/look.tsx";
import { plain } from "@azine/engine";
import { AnswerLine, answerLabelWidth, askOrBack, askQuestions, chooseOrBack, skip, WentBack } from "./tui/questions.tsx";

import type { RailpackCommands } from "./build/detect.ts";
import type { AppRoute, CommandField } from "./build/route.ts";
import type { ChangeRow, CommandsGiven } from "./change-app.tsx";
import type { Invocation } from "./cli.ts";
import type { Finish } from "./tui/look.tsx";
import type { Option } from "./tui/choose.tsx";
import type { Turn } from "./tui/question-groups.ts";
import type { ChoosePrompt, NamePrompt, Question } from "./tui/questions.tsx";
import type { Framework, TargetName } from "@azine/engine";
import type { ReactNode } from "react";

// A later deploy's questions at the root of a Project of several Apps:
// which Apps to deploy, every one ticked
// to start, `c` to change one's commands before it goes; and whether to
// add a folder that looks like an App but isn't in azine.json.

/** One App of azine.json as the Apps question shows it: its name and folder, its Route as saved and as detected now, its commands and env files. */
export type LaterApp = {
  name: string;
  path: string;
  /** The Route the App deploys with: azine.json's, else detection's. */
  route: AppRoute;
  /** What detection finds in the folder now. */
  detected: AppRoute;
  /** The commands azine.json saved for Railpack. */
  commands: RailpackCommands;
  /** The commands azine writes for a workspace's package, which run from the workspace's root; null for any other App. */
  workspaceCommands: RailpackCommands | null;
  /** A Function App's build on Azure (`npm run build`, `npm install`), shown read-only; null for any other App. */
  functionsBuild: string | null;
  /** An App at its workspace's root: azine's build command, which builds its packages first, shown read-only. */
  rootBuild: boolean;
  /** Its env files, from the Project's root (`web/.env`, `/.env`). */
  envFiles: string[];
};

/** The Apps ticked, and the commands the Change screen set for any App (`""`: back to Railpack's own). */
export type LaterAppsAnswer = { ticked: string[]; commands: Map<string, CommandsGiven> };

const commandLabels: Record<CommandField, string> = { startCommand: "Start command", buildCommand: "Build command" };

/** A command as the Change screen shows it: the one set, else who works it out. */
function commandShown(app: LaterApp, given: CommandsGiven, field: CommandField): string {
  if (app.route.framework.build.builder === "dockerfile") return "from the Dockerfile";

  const value = given[field] ?? app.commands[field];

  if (value !== undefined && value !== "") return value;

  return workspaceCommand(app, given, field) ?? (field === "startCommand" ? defaultStartShown(app.route) : "Railpack's default");
}

/** azine's command for a workspace's package when none is set, else undefined. */
function workspaceCommand(app: LaterApp, given: CommandsGiven, field: CommandField): string | undefined {
  const value = given[field] ?? app.commands[field];

  return value === undefined || value === "" ? app.workspaceCommands?.[field] : undefined;
}

/**
 * `? Change api`: the name, fixed once deployed; the start
 * and build commands, ⏎ to type one in place (empty for Railpack's
 * default); the env files; the framework when detection now disagrees
 * with the saved one (asked about once the Apps are picked). esc goes
 * back to the Apps question with the commands set.
 */
function LaterChange({ app, given, done }: { app: LaterApp; given: CommandsGiven; done: (given: CommandsGiven) => void }) {
  const [changed, setChanged] = useState(given);
  const [hosting, setHosting] = useState(false);
  const [cursor, setCursor] = useState(0);
  // The Target the Hosted on row picked: another than the saved one moves the App to a new one, asked once the Apps are picked.
  const route = changed.target === undefined ? app.route : routeTo(app.route, changed.target);
  const dockerfile = route.framework.build.builder === "dockerfile";
  const functionsBuild = targetNamed(route.target).runsImage ? null : app.functionsBuild;

  const command = (field: CommandField): ChangeRow => {
    const text = changed[field] ?? app.commands[field] ?? "";
    const save = (typed: string) => setChanged((current) => ({ ...current, [field]: typed }));

    const fromRoot = !dockerfile && workspaceCommand(app, changed, field) !== undefined;

    return { key: field, label: commandLabels[field], value: plain(commandShown({ ...app, route }, changed, field)), note: fromRoot ? "from the workspace root" : "", edit: dockerfile || (fromRoot && app.rootBuild) ? { kind: "fixed" } : { kind: "inline", text, hint: "⏎ save · empty for Railpack's default · esc keep", save } };
  };

  if (hosting) {
    return (
      <HostAsk
        app={plain(app.name)}
        options={hostOptions(app.route)}
        current={route.target}
        back={() => setHosting(false)}
        pick={(target) => {
          setChanged(({ target: _was, ...current }) => (target === app.route.target ? current : { ...current, target }));
          setHosting(false);
        }}
      />
    );
  }

  const hosted = hostedOn(route, route.target === app.route.target ? undefined : { app: plain(app.name), name: movedName(app.name, route.target) });

  // A Function App has no Start command (the Functions host starts it) and its build on Azure is shown, not edited.
  // A workspace's package on Functions shows azine's command that builds its flat folder, run from the workspace's root.
  const commandRows: ChangeRow[] = functionsBuild === null ? [command("startCommand"), command("buildCommand")] : [{ key: "buildCommand", label: commandLabels.buildCommand, value: plain(functionsBuild), note: app.workspaceCommands === null ? "on Azure" : "from the workspace root", edit: { kind: "fixed" } }];

  // Hosted on is picked on its own screen when the App can run on more than one Target.
  const rows: ChangeRow[] = [
    { key: "name", label: "Name", value: plain(app.name), note: "fixed once deployed", edit: { kind: "fixed" } },
    { key: "hostedOn", label: "Hosted on", value: hosted.value, note: hosted.note, edit: app.route.framework.targets.length > 1 ? { kind: "open" } : { kind: "fixed" } },
    ...commandRows,
    { key: "envFiles", label: "Env files", value: app.envFiles.length === 0 ? "none" : plain(app.envFiles.join(" · ")), note: "", edit: { kind: "fixed" } },
    ...(app.detected.framework.slug === app.route.framework.slug ? [] : [{ key: "framework", label: "Framework", value: routeName(app.route), note: `saved · now looks like ${routeName(app.detected)}`, edit: { kind: "fixed" } } as const]),
  ];

  return <ChangeApp title={`Change ${plain(app.name)}`} rows={rows} at={cursor} truncate={false} edit={(key, at) => { if (key === "hostedOn") { setCursor(at); setHosting(true); } }} back={() => done(changed)} />;
}

const laterAppsKeys = (hasBack: boolean) => `space tick · c change · ⏎ deploy · ${hasBack ? "esc back · " : ""}ctrl+c cancel`;

/**
 * `? Deploy which Apps?  2 in azine.json`: each App with
 * its folder and what it is, every one ticked; space ticks, `c` opens
 * one App's Change screen, ⏎ deploys the ticked (at least one).
 */
function LaterApps({ apps, before, finish, back }: { apps: LaterApp[]; before: LaterAppsAnswer | undefined; finish: Finish<LaterAppsAnswer>; back: (() => void) | undefined }) {
  const [at, setAt] = useState(0);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set(before?.ticked ?? apps.map((app) => app.name)));
  const [changing, setChanging] = useState<LaterApp | null>(null);
  const [commands, setCommands] = useState<ReadonlyMap<string, CommandsGiven>>(before?.commands ?? new Map());
  const [answered, setAnswered] = useState<string[] | null>(null);
  const counted = `  ${apps.length} in azine.json`;
  const keys = laterAppsKeys(back !== undefined);
  const { room, lines } = useListRoom(`Deploy which Apps?${counted}`, keys, apps.length);

  useCancel(finish.cancel);

  useInput((input, key) => {
    if (changing !== null || answered !== null) return;

    const app = apps[at];

    if (key.escape) back?.();
    else if (key.upArrow) setAt((current) => wrapped(current - 1, apps.length));
    else if (key.downArrow) setAt((current) => wrapped(current + 1, apps.length));
    else if (input === " " && app !== undefined) {
      setTicked((current) => {
        const next = new Set(current);

        if (next.has(app.name)) next.delete(app.name);
        else next.add(app.name);

        return next;
      });
    } else if (input === "c" && app !== undefined) setChanging(app);
    else if (key.return && ticked.size > 0) {
      const picked = apps.flatMap((entry) => (ticked.has(entry.name) ? [entry.name] : []));

      setAnswered(picked);
      finish.done({ ticked: picked, commands: new Map(commands) });
    }
  });

  if (answered !== null) {
    return <AnswerLine label="Apps" value={apps.flatMap((app) => (answered.includes(app.name) ? [`${app.name} (${shownPath(app.path)}, ${appShortLabel(app.route)})`] : [])).join(" · ")} />;
  }

  if (changing !== null) {
    return (
      <LaterChange
        app={changing}
        given={commands.get(changing.name) ?? {}}
        done={(given) => {
          setCommands((current) => new Map([...current, [changing.name, given]]));
          setChanging(null);
        }}
      />
    );
  }

  const nameWidth = Math.max(...apps.map((app) => plain(app.name).length)) + 2;
  const pathWidth = Math.max(...apps.map((app) => shownPath(app.path).length)) + 2;

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>Deploy which Apps?</Styled>
        <Dim>{counted}</Dim>
      </Line>
      <RowsInView rows={apps} lines={lines} at={at} room={room}>
        {(app, index) => (
          <Text key={app.name} wrap="truncate-end">
            <Styled hue="cyan">{index === at ? "  ❯ " : "    "}</Styled>
            {ticked.has(app.name) ? <Styled hue="green">◉ </Styled> : <Dim>◯ </Dim>}
            {plain(app.name).padEnd(nameWidth)}
            <Dim>{`${shownPath(app.path).padEnd(pathWidth)}${appShortLabel(app.route)}`}</Dim>
          </Text>
        )}
      </RowsInView>
      <Hints>{keys}</Hints>
    </Box>
  );
}

/** Asks which of azine.json's Apps to deploy; ctrl+c leaves with nothing created. */
export async function askLaterApps(invocation: Invocation, apps: LaterApp[], { leave, before }: Turn<LaterAppsAnswer>): Promise<LaterAppsAnswer> {
  return askOrBack<LaterAppsAnswer>(invocation.io, (finish, back) => <LaterApps apps={apps} before={before} finish={finish} back={back} />, nothingCreated(), leave);
}

/**
 * `? worker/ looks like an App (Express) and isn't in azine.json`: Add
 * deploys it with the others and saves it; Not now asks again next time.
 * No "Never": it would need a field in azine.json. A Project that lists no
 * App (`apps: []`, `listed` false) has no others: Add deploys it and saves
 * it.
 */
export async function askNewFolder(invocation: Invocation, folder: { name: string; path: string; route: AppRoute }, listed: boolean, { leave, before }: Turn<"add" | "later">): Promise<"add" | "later"> {
  const question = newFolderQuestion(folder, listed ? "deploy it with the others and save it" : "deploy it and save it");

  return chooseOrBack<"add" | "later">(invocation.io, { ...question, start: before === "later" ? 1 : 0 }, nothingCreated(), leave);
}

/** The question on a new folder: its title, its options and the line its answer leaves. */
type NewFolderQuestion = { title: string; options: Option<"add" | "later">[]; answered: (value: "add" | "later") => ReactNode };

/** The question on a folder azine.json doesn't list; `adding`: what a yes does. */
export function newFolderQuestion(folder: { name: string; path: string; route: AppRoute }, adding: string): NewFolderQuestion {
  const shown = shownPath(folder.path);

  return {
    title: `${plain(shown)} looks like an App (${appShortLabel(folder.route)}) and isn't in azine.json`,
    options: [
      { value: "add", label: `Add ${plain(folder.name)}`, detail: adding },
      { value: "later", label: "Not now", detail: "ask again next time" },
    ],
    answered: (value) => <AnswerLine label="New folder" value={value === "add" ? `${plain(folder.name)} (${shown}) added` : `${shown} not now`} />,
  };
}

/**
 * An Nx or Rush package's missing commands on a linked deploy: after the Apps question or a new folder's Add, each asked
 * in turn as a first deploy asks it, and saved in azine.json.
 */
export async function askPackageCommands(invocation: Invocation, app: string, missing: CommandField[], { leave, trail }: Turn<RailpackCommands, RailpackCommands>): Promise<RailpackCommands> {
  return askQuestions<RailpackCommands>(
    invocation.io,
    {},
    packageCommandQuestions<RailpackCommands>(app, missing, (answers, field, command) => ({ ...answers, [field]: command })),
    nothingCreated(),
    trail,
    leave,
  );
}

/** A Target change as its question asks it: the App, the Target it is on and the one asked for, the name suggested, and what a typed name may not be. */
export type TargetChange = { app: string; framework: Framework; from: TargetName; to: TargetName; suggested: string; problem: (name: string) => string | null };

/** What a Target change was answered: the way, and the new App's name where it is another than the one suggested. */
export type MoveAnswers = { move?: "suggested" | "named" | "no"; name?: string };

/**
 * `? api is on Azure Functions. Move it to Azure Container Apps?`: Yes
 * with the suggested name, Yes with another (the name input, the
 * suggestion filled in; esc there asks again), or No,
 * the App kept on its Target. Returns the new App's name, null for No.
 * With no question before it, esc is a No.
 */
export async function askTargetChange(invocation: Invocation, change: TargetChange, { leave, trail }: Turn<string | null, MoveAnswers>): Promise<string | null> {
  const app = plain(change.app);
  const from = targetNamed(change.from).label;
  const to = targetNamed(change.to).label;
  const kept = <HostedOnLine value={`${app}: ${from}`} note="kept" />;
  const moved = (name: string) => <HostedOnLine value={`${plain(name)}: ${to}`} note={`a new App · ${app} keeps running`} />;

  const ways: ChoosePrompt<MoveAnswers> = {
    title: `${app} is on ${from}. Move it to ${to}?`,
    explanation: `azine can't move an App, so it creates a new one on ${to}. The one on ${from} keeps running until you delete it.`,
    options: [
      { key: "suggested", label: `Yes, create it as ${plain(change.suggested)}`, answer: () => ({ answers: { move: "suggested" }, line: moved(change.suggested) }) },
      { key: "named", label: "Yes, with another name", answer: () => ({ answers: { move: "named" }, line: null }) },
      { key: "no", label: `No, keep ${app} on ${from}`, answer: () => ({ answers: { move: "no" }, line: kept }) },
    ],
  };

  const name: NamePrompt<MoveAnswers> = {
    title: `Name for the new App on ${to}`,
    subtitle: `${app} stays on ${from}`,
    rule: appNameRule,
    lowercase: true,
    initial: change.suggested,
    enter: "save",
    check: (typed) => {
      const problem = change.problem(typed);

      return Promise.resolve(problem === null ? { ok: true, message: "✓ free in azine.json" } : { ok: false, message: problem });
    },
    answer: (typed) => ({ answers: { move: "named", name: typed }, line: moved(typed) }),
  };

  const questions: Question<MoveAnswers>[] = [
    { id: "move", reading: "", ask: () => Promise.resolve({ choose: ways }) },
    { id: "moved-name", reading: "", ask: (answers) => Promise.resolve(answers.move === "named" ? { name } : skip(answers)) },
  ];

  const first = new WentBack();

  const answers = await askQuestions<MoveAnswers>(invocation.io, {}, questions, nothingCreated(), trail, leave ?? first).catch((error: Error): MoveAnswers => {
    if (error !== first) throw error;

    printLines(invocation.io, kept);

    return { move: "no" };
  });

  return answers.move === "no" ? null : (answers.name ?? change.suggested);
}

/** `✓ Hosted on   <app>: <Target>  <note>`, in the answers' column, as the lockfile question's answer reads. */
function HostedOnLine({ value, note }: { value: string; note: string }) {
  return (
    <Line mark="ok">
      <Dim>{"Hosted on".padEnd(answerLabelWidth)}</Dim>
      {value}
      <Dim>{`  ${note}`}</Dim>
    </Line>
  );
}
