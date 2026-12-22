import { useState } from "react";

import { appNameRule, targetNamed } from "@azine/engine";
import { Box, Text, useInput } from "ink";

import { appShortLabel, defaultStartShown, hostedOn, hostOptions, movedName, routeName, routeTo } from "./build/route.ts";
import { packageCommandQuestions } from "./apps-question.tsx";
import { ChangeApp, HostAsk } from "./change-app.tsx";
import { nothingCreated } from "./deploy-screens.tsx";
import { shownPath } from "./tui/fit.ts";
import { ask, Cancelled, Dim, Hints, Line, printLines, Styled, useCancel, wrapped } from "./tui/look.tsx";
import { plain } from "@azine/engine";
import { AnswerLine, answerLabelWidth, askQuestions, choose, WentBack } from "./tui/questions.tsx";

import type { RailpackCommands } from "./build/detect.ts";
import type { AppRoute, CommandField } from "./build/route.ts";
import type { ChangeRow, CommandsGiven } from "./change-app.tsx";
import type { Invocation } from "./cli.ts";
import type { Finish } from "./tui/look.tsx";
import type { NamePrompt } from "./tui/questions.tsx";
import type { Framework, TargetName } from "@azine/engine";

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

/**
 * `? Deploy which Apps?  2 in azine.json`: each App with
 * its folder and what it is, every one ticked; space ticks, `c` opens
 * one App's Change screen, ⏎ deploys the ticked (at least one).
 */
function LaterApps({ apps, finish }: { apps: LaterApp[]; finish: Finish<LaterAppsAnswer> }) {
  const [at, setAt] = useState(0);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set(apps.map((app) => app.name)));
  const [changing, setChanging] = useState<LaterApp | null>(null);
  const [commands, setCommands] = useState<ReadonlyMap<string, CommandsGiven>>(new Map());
  const [answered, setAnswered] = useState<string[] | null>(null);

  useCancel(finish.cancel);

  useInput((input, key) => {
    if (changing !== null || answered !== null) return;

    const app = apps[at];

    if (key.upArrow) setAt((current) => wrapped(current - 1, apps.length));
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
        <Dim>{`  ${apps.length} in azine.json`}</Dim>
      </Line>
      {apps.map((app, index) => (
        <Text key={app.name} wrap="truncate-end">
          <Styled hue="cyan">{index === at ? "  ❯ " : "    "}</Styled>
          {ticked.has(app.name) ? <Styled hue="green">◉ </Styled> : <Dim>◯ </Dim>}
          {plain(app.name).padEnd(nameWidth)}
          <Dim>{`${shownPath(app.path).padEnd(pathWidth)}${appShortLabel(app.route)}`}</Dim>
        </Text>
      ))}
      <Hints>space tick · c change · ⏎ deploy · ctrl+c cancel</Hints>
    </Box>
  );
}

/** Asks which of azine.json's Apps to deploy; ctrl+c leaves with nothing created. */
export async function askLaterApps(invocation: Invocation, apps: LaterApp[]): Promise<LaterAppsAnswer> {
  return ask<LaterAppsAnswer>(invocation.io, (finish) => <LaterApps apps={apps} finish={finish} />).catch((error: Error) => Promise.reject(error instanceof Cancelled ? nothingCreated() : error));
}

/**
 * `? worker/ looks like an App (Express) and isn't in azine.json`: Add
 * deploys it with the others and saves it; Not now asks again next time.
 * No "Never": it would need a field in azine.json. A Project that lists no
 * App (`apps: []`, `listed` false) has no others: Add deploys it and saves
 * it.
 */
export async function askNewFolder(invocation: Invocation, folder: { name: string; path: string; route: AppRoute }, listed: boolean): Promise<"add" | "later"> {
  const shown = shownPath(folder.path);

  return choose<"add" | "later">(
    invocation.io,
    {
      title: `${plain(shown)} looks like an App (${appShortLabel(folder.route)}) and isn't in azine.json`,
      options: [
        { value: "add", label: `Add ${plain(folder.name)}`, detail: listed ? "deploy it with the others and save it" : "deploy it and save it" },
        { value: "later", label: "Not now", detail: "ask again next time" },
      ],
      answered: (value) => <AnswerLine label="New folder" value={value === "add" ? `${plain(folder.name)} (${shown}) added` : `${shown} not now`} />,
    },
    nothingCreated(),
  );
}

/**
 * An Nx or Rush package's missing commands on a linked deploy: after the Apps question or a new folder's Add, each asked
 * in turn as a first deploy asks it, and saved in azine.json.
 */
export async function askPackageCommands(invocation: Invocation, app: string, missing: CommandField[]): Promise<RailpackCommands> {
  return askQuestions<RailpackCommands>(
    invocation.io,
    {},
    packageCommandQuestions<RailpackCommands>(app, missing, (answers, field, command) => ({ ...answers, [field]: command })),
    nothingCreated(),
  );
}

/** A Target change as its question asks it: the App, the Target it is on and the one asked for, the name suggested, and what a typed name may not be. */
export type TargetChange = { app: string; framework: Framework; from: TargetName; to: TargetName; suggested: string; problem: (name: string) => string | null };

/**
 * `? api is on Azure Functions. Move it to Azure Container Apps?`: Yes
 * with the suggested name, Yes with another (the name input, the
 * suggestion filled in; esc there asks again), or No,
 * the App kept on its Target. Returns the new App's name, null for No.
 */
export async function askTargetChange(invocation: Invocation, change: TargetChange): Promise<string | null> {
  const app = plain(change.app);
  const from = targetNamed(change.from).label;
  const to = targetNamed(change.to).label;

  for (;;) {
    const answer = await choose<"suggested" | "named" | "no">(
      invocation.io,
      {
        title: `${app} is on ${from}. Move it to ${to}?`,
        about: (
          <Box flexDirection="column">
            <Text>
              <Dim>{`    azine can't move an App, so it creates a new one on ${to}.`}</Dim>
            </Text>
            <Text>
              <Dim>{`    The one on ${from} keeps running until you delete it.`}</Dim>
            </Text>
          </Box>
        ),
        options: [
          { value: "suggested", label: `Yes, create it as ${plain(change.suggested)}` },
          { value: "named", label: "Yes, with another name" },
          { value: "no", label: `No, keep ${app} on ${from}` },
        ],
        escape: { value: "no", label: "back" },
        answered: (value) => (value === "no" ? <HostedOnLine value={`${app}: ${from}`} note="kept" /> : null),
      },
      nothingCreated(),
    );

    if (answer === "no") return null;

    if (answer === "suggested") {
      printAnsweredMove(invocation, change, change.suggested);

      return change.suggested;
    }

    const prompt: NamePrompt<{ name?: string }> = {
      title: `Name for the new App on ${to}`,
      subtitle: `${app} stays on ${from}`,
      rule: appNameRule,
      lowercase: true,
      initial: change.suggested,
      enter: "save",
      check: (name) => {
        const problem = change.problem(name);

        return Promise.resolve(problem === null ? { ok: true, message: "✓ free in azine.json" } : { ok: false, message: problem });
      },
      answer: (name) => ({ answers: { name }, line: null }),
    };

    const named = await askQuestions<{ name?: string }>(invocation.io, {}, [{ id: "moved-name", reading: "", ask: () => Promise.resolve({ name: prompt }) }], nothingCreated(), undefined, new WentBack()).catch((error: Error) => {
      if (error instanceof WentBack) return null;

      throw error;
    });

    if (named?.name !== undefined) {
      printAnsweredMove(invocation, change, named.name);

      return named.name;
    }
  }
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

/** The line a Target change's answer leaves: the new App on its Target, the old one kept. */
function printAnsweredMove(invocation: Invocation, change: TargetChange, name: string): void {
  printLines(invocation.io, <HostedOnLine value={`${plain(name)}: ${targetNamed(change.to).label}`} note={`a new App · ${plain(change.app)} keeps running`} />);
}
