import { relative, sep } from "node:path";
import { useState } from "react";

import { AzineError } from "@azine/engine";
import { Box, Text, useInput } from "ink";

import { shownPath } from "./tui/fit.ts";
import { stringValue } from "./flag-values.ts";
import { RowsInView, useListRoom } from "./tui/in-view.tsx";
import { ask, Cancelled, Dim, Hints, Line, Styled, useCancel, wrapped } from "./tui/look.tsx";
import { plain } from "@azine/engine";
import { AnswerLine } from "./tui/questions.tsx";

import type { AppEntry, Link } from "@azine/engine";

import type { Invocation } from "./cli.ts";
import type { Finish } from "./tui/look.tsx";

// Which of a Project's Apps a command acts on: the App whose folder it runs
// in, the one App of a Project of one, or the one a person picks at the
// root; APP_REQUIRED for a script or agent that names none there.

/** The App whose folder `here` is in, from the Project's root: the deepest one holding it (the root's holds every folder), never one moved to another Target, whose folder its new App has; undefined at the root or in no App's folder. */
export function appOfFolder(link: Pick<Link, "apps">, root: string, here: string): AppEntry | undefined {
  const at = relative(root, here).split(sep).join("/");

  if (at === "") return undefined;

  return link.apps.filter((entry) => entry.movedTo === undefined).filter((entry) => entry.path === "." || at === entry.path || at.startsWith(`${entry.path}/`)).toSorted((one, other) => other.path.length - one.path.length)[0];
}

/** What APP_REQUIRED's hint tells to run: `deploy` names one or more Apps, or all; `env` one. */
const requiredHints = {
  deploy: (first: string) => `name one with --app ${first} (repeatable), or deploy every App with --all`,
  env: (first: string) => `name one with --app ${first}, or run the command in that App's folder`,
} as const;

/** APP_REQUIRED: a Project of several Apps (`apps`, azine.json's or those a deploy found), and nothing said which. */
export function appRequired(apps: readonly { name: string; path: string }[], command: keyof typeof requiredHints): AzineError {
  const names = apps.map((entry) => entry.name);

  return new AzineError("APP_REQUIRED", `this Project has ${names.length} Apps (${names.join(", ")}) and the command didn't say which`, {
    hint: requiredHints[command](names[0] ?? "<name>"),
    details: { apps: apps.map((entry) => ({ name: entry.name, path: entry.path })) },
  });
}

/**
 * The App an env command acts on: the one `--app` names
 * (wherever it runs), else the App whose folder it runs in, else the one
 * App of a Project of one; at the root of a Project of several, a person
 * picks one at a terminal (`? Which App?`), and anyone else gets
 * APP_REQUIRED before anything is read or written. Undefined for a Project
 * whose last App `destroy --app` removed.
 */
export async function oneApp(invocation: Invocation, link: Link, root: string, command: string): Promise<AppEntry | undefined> {
  const named = stringValue(invocation.values, "app");

  if (named !== undefined) {
    const entry = link.apps.find((app) => app.name === named);

    if (entry !== undefined) return entry;

    const listed = link.apps.map((app) => app.name).join(", ");

    throw new AzineError("INVALID_ARGUMENTS", `--app ${named} names no App in azine.json, which lists ${listed === "" ? "none" : listed}`, {
      hint: listed === "" ? "run azine deploy to add an App first" : `run azine ${command} again with --app set to one of ${listed}`,
    });
  }

  const inside = appOfFolder(link, root, invocation.io.cwd);

  if (inside !== undefined) return inside;

  if (link.apps.length <= 1) return link.apps[0];

  if (!invocation.interactive) throw appRequired(link.apps, "env");

  return askWhichApp(invocation, link.apps);
}

const whichAppKeys = "↑↓ move · ⏎ choose · ctrl+c cancel";

/**
 * `? Which App?  2 in azine.json` (a single choice in
 * the style of the Apps picker, with one tick): each App with its folder, the
 * tick on the highlighted one; ⏎ takes it.
 */
function WhichApp({ apps, finish }: { apps: AppEntry[]; finish: Finish<AppEntry> }) {
  const [at, setAt] = useState(0);
  const [answered, setAnswered] = useState<AppEntry | null>(null);
  const counted = `  ${apps.length} in azine.json`;
  const { room, lines } = useListRoom(`Which App?${counted}`, whichAppKeys, apps.length);

  useCancel(finish.cancel);

  useInput((_input, key) => {
    if (answered !== null) return;

    if (key.upArrow) setAt((current) => wrapped(current - 1, apps.length));
    else if (key.downArrow) setAt((current) => wrapped(current + 1, apps.length));
    else if (key.return) {
      const app = apps[at];

      if (app === undefined) return;

      setAnswered(app);
      finish.done(app);
    }
  });

  if (answered !== null) return <AnswerLine label="App" value={`${answered.name} (${shownPath(answered.path)})`} />;

  const nameWidth = Math.max(...apps.map((app) => plain(app.name).length)) + 2;

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>Which App?</Styled>
        <Dim>{counted}</Dim>
      </Line>
      <RowsInView rows={apps} lines={lines} at={at} room={room}>
        {(app, index) => (
          <Text key={app.name} wrap="truncate-end">
            <Styled hue="cyan">{index === at ? "  ❯ " : "    "}</Styled>
            {index === at ? <Styled hue="green">◉ </Styled> : <Dim>◯ </Dim>}
            {plain(app.name).padEnd(nameWidth)}
            <Dim>{shownPath(app.path)}</Dim>
          </Text>
        )}
      </RowsInView>
      <Hints>{whichAppKeys}</Hints>
    </Box>
  );
}

/** Asks which of azine.json's Apps the command acts on; ctrl+c leaves with nothing written. */
async function askWhichApp(invocation: Invocation, apps: AppEntry[]): Promise<AppEntry> {
  return ask<AppEntry>(invocation.io, (finish) => <WhichApp apps={apps} finish={finish} />).catch((error: Error) => Promise.reject(error instanceof Cancelled ? new Cancelled("Cancelled.", "Nothing was written.") : error));
}
