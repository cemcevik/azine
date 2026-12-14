import { parseEnvFiles, portIsAzines } from "@azine/engine";

import { nothingCreated } from "./deploy-screens.tsx";
import { offeredEnvFiles } from "./env-files.ts";
import { tick, tickCells } from "./tui/checklist.tsx";
import { scopesLine } from "./tui/scope-grid.tsx";
import { ask, Cancelled, Dim, KeyLines, Line, printLines, Type } from "./tui/look.tsx";
import { AnswerLine, answerLabelWidth, choose } from "./tui/questions.tsx";
import { plain, plural, scopeNames, scopesOf } from "@azine/engine";
import { shownPath, writtenNote } from "./tui/fit.ts";

import type { Invocation } from "./cli.ts";
import type { FoundEnvFiles } from "./env-files.ts";
import type { NoneTicked, Revealed, Ticked, TickQuestion, TickRow } from "./tui/checklist.tsx";
import type { Settled, TickPrompt } from "./tui/questions.tsx";
import type { AzureEnv, EnvDiff, EnvFileText, EnvKey, EnvPullDiff, EnvScope, EnvStore, KeyScopes, PullSource } from "@azine/engine";

// A person's env questions at a terminal:
// which env files to read, on a first deploy and for `env push`, and which
// of the files' differences from Azure to push. Every one is a checklist
// with nothing ticked: files and keys are chosen, never taken by default.
// Key names and file names only; a value shows only on its row's `v`.

/** The files a person may tick, in the order they combine, each with its key names. */
function fileRows(files: EnvFileText[], store: EnvStore = "secrets"): TickRow[] {
  return files.map((entry) => {
    const names = parseEnvFiles([entry], { keepPort: !portIsAzines(store) }).keys.map((key) => key.name);

    return { key: entry.file, label: entry.file, detail: names.length === 0 ? "no keys" : names.join(", ") };
  });
}

/**
 * Where each key's value comes from, for the scope grid's rows: with several files, the file whose value wins,
 * the later one, and the earlier files it overrides,
 * `.env.local (overrides .env)`. None with one file: every key is its.
 */
export function keySources(files: EnvFileText[], store: EnvStore = "secrets"): Record<string, string> {
  if (files.length < 2) return {};

  const setBy = new Map<string, string[]>();

  for (const entry of files) {
    for (const key of parseEnvFiles([entry], { keepPort: !portIsAzines(store) }).keys) setBy.set(key.name, [...(setBy.get(key.name) ?? []), entry.file]);
  }

  return Object.fromEntries(
    [...setBy].map(([name, from]) => {
      const won = from.at(-1) ?? "";
      const overridden = from.slice(0, -1);

      return [name, overridden.length === 0 ? won : `${won} (overrides ${overridden.join(", ")})`];
    }),
  );
}

/** The files ticked, in the order they combine. */
function tickedFiles(files: EnvFileText[], ticked: string[]): EnvFileText[] {
  return files.filter((entry) => ticked.includes(entry.file));
}

/** `✓ <label>  <what was decided> · <note>`: a deploy's `env` line in the answers' column (`answerLabelWidth`), `env push` and `pull`'s in their own. */
function DecidedLine({ label, text, note, width = 11 }: { label: string; text: string; note?: string; width?: number }) {
  return (
    <Line mark="ok">
      <Dim>{label.padEnd(width)}</Dim>
      {text}
      {note === undefined ? "" : <Dim>{` · ${note}`}</Dim>}
    </Line>
  );
}

/** A checklist of keys settled: how many were ticked and where they go, then each on a line of its own. */
function TickedKeys({ label, rows, ticked, into }: { label: string; rows: TickRow[]; ticked: string[]; into: string }) {
  const marked = rows.flatMap((row) => (ticked.includes(row.key) ? [`${row.mark ?? ""} ${plain(row.label)}`] : []));

  return (
    <>
      <DecidedLine label={label} text={marked.length === 0 ? "nothing ticked" : plural(marked.length, "key")} {...(marked.length === 0 ? {} : { note: into })} />
      <KeyLines keys={marked} />
    </>
  );
}

/**
 * Whose env files a first deploy's file question asks about: the App's
 * name and folder from the Project's root, the
 * folder the files are from (`.` when the App's has none and the root's
 * are offered), and whether the deploy has several Apps, each asked on its
 * own. Null for one App whose files are in its own folder, asked as before.
 */
export type EnvFilesFor = { app: string; path: string; from: string; several: boolean } | null;

/** A file in the folder `from` (from the Project's root), as the screens show it: `/.env`, `web/.env`. */
function shownFile(from: string, file: string): string {
  return `${shownPath(from)}${file}`;
}

/** What a first deploy's file question settles on: the keys of the files ticked, or none; with several Apps, for which App. */
export function envFilesLine(files: EnvFileText[], about: EnvFilesFor = null, store: EnvStore = "secrets") {
  const app = about?.several === true ? plain(about.app) : null;

  if (files.length === 0) return <DecidedLine width={answerLabelWidth} label="env" text={app === null ? "none uploaded" : `none uploaded for ${app}`} note={app === null ? "the deploy goes without env" : `${app} goes without env`} />;

  const count = parseEnvFiles(files, { keepPort: !portIsAzines(store) }).keys.length;
  const from = about === null ? files.map((entry) => entry.file) : files.map((entry) => shownFile(about.from, entry.file));

  return <DecidedLine width={answerLabelWidth} label="env" text={`${plural(count, "key")}${app === null ? "" : ` for ${app}`} from ${from.join(", ")}`} note={store === "app-settings" ? "stored as app settings" : "each a Container App secret"} />;
}

/**
 * ⏎ on a first deploy's file question with nothing ticked: not everyone
 * knows space ticks a row, so it asks before deploying without env,
 * starting on going back, so ⏎ ⏎ never deploys without env by accident.
 */
const deployWithoutEnv: NoneTicked = {
  title: "Deploy without env?",
  subtitle: "no file is ticked, so none is uploaded",
  back: { label: "Go back to the files", detail: "space ticks a file · ⏎ there deploys with it" },
  none: { label: "Deploy without env", detail: "the App starts with no keys; add them later with azine env push" },
};

/** A first deploy's file question, without its esc: the files found, nothing ticked. */
function deployQuestion(files: EnvFileText[], about: EnvFilesFor, store: EnvStore): Omit<TickQuestion, "escape"> {
  // With several Apps, each App's own question names it and where its files are; the root's offered to an App whose folder has none says so.
  const title = about?.several === true ? `Upload env to Azure for ${plain(about.app)}?` : "Upload env to Azure?";
  // A Function App keeps each key as an app setting.
  const become = store === "app-settings" ? "app settings" : "secrets";

  const subtitle =
    about !== null && about.from !== about.path
      ? `${shownPath(about.path)} has none, so these are from ${shownPath(about.from)}`
      : about?.several === true
        ? `tick one or more in ${shownPath(about.path)}; keys become ${become}, later files win`
        : `tick one or more files; keys become ${become}, later files win`;

  return { title, subtitle, rows: fileRows(files, store), confirm: "deploy", noneTicked: deployWithoutEnv };
}

/**
 * A first deploy's file question as the last of its questions, after
 * "Reading Azure for the Plan…": esc goes back to the question before it.
 * `answer` gets the files ticked, none to deploy without env.
 */
export function envFilesPrompt<T>(found: FoundEnvFiles, about: EnvFilesFor, answer: (files: EnvFileText[]) => T, store: EnvStore = "secrets"): TickPrompt<T> {
  const files = offeredEnvFiles(found);

  return {
    ...deployQuestion(files, about, store),
    answer: (ticked): Settled<T> => {
      const chosen = tickedFiles(files, ticked);

      return { answers: answer(chosen), line: envFilesLine(chosen, about, store) };
    },
  };
}

/**
 * A first deploy's file question asked on its own, when flags answered
 * every other question: esc has nothing to go back to. Returns the files
 * ticked, none to deploy without env; ctrl+c leaves with nothing created.
 */
export async function askEnvFiles(invocation: Invocation, found: FoundEnvFiles, about: EnvFilesFor = null, store: EnvStore = "secrets"): Promise<EnvFileText[]> {
  const files = offeredEnvFiles(found);
  const ticked = await tick(invocation.io, { ...deployQuestion(files, about, store), escape: null }, (chosen) => envFilesLine(tickedFiles(files, chosen), about, store), nothingCreated());

  return tickedFiles(files, ticked);
}

/**
 * `env push`'s file question: the App's files (`appEnvFiles`), nothing
 * ticked, each with its keys as the App's `store` keeps env (a Function
 * App's `PORT` is a key); esc or ctrl+c is `cancelled`.
 * Returns the files ticked.
 */
export async function askPushFiles(invocation: Invocation, files: EnvFileText[], store: EnvStore, cancelled: Cancelled): Promise<EnvFileText[]> {
  const ticked = await tick(
    invocation.io,
    { title: "Push which env files?", subtitle: "tick the files to compare with Azure; later files win", rows: fileRows(files, store), confirm: "compare", escape: "cancel" },
    (chosen) => {
      const picked = tickedFiles(files, chosen);

      return <DecidedLine label="Files" text={picked.length === 0 ? "none ticked" : picked.map((entry) => entry.file).join(", ")} note={plural(parseEnvFiles(picked, { keepPort: !portIsAzines(store) }).keys.length, "key")} />;
    },
    cancelled,
  );

  return tickedFiles(files, ticked);
}

/** The value `v` shows of a key the files set, named by the file whose value wins. */
function fileValue(keys: EnvKey[], name: string): Revealed {
  const key = keys.find((entry) => entry.name === name);

  return { from: key?.file ?? "file", value: key?.value ?? "" };
}

/** What a mark means, for the line above the rows. */
const markMeanings = { "+": "+ not in Azure", "~": "~ differs", "!": "! changed in Azure", "−": "− gone from your files" } as const;

/**
 * The push checklist's rows from the engine's diff, in mark order: `+`
 * added, `~` changed, `!` changed in Azure or created there (with when and
 * by whom azine last wrote it), `−` a key azine wrote that the files no
 * longer set. `v` shows the file's and Azure's value of a row, the
 * file named: the one whose value wins when several set the key.
 */
export function pushRows(diff: EnvDiff, files: EnvKey[], azure: AzureEnv, now: number): TickRow[] {
  const azureValue = (name: string) => ({ from: "Azure", value: azure.keys.find((key) => key.name === name)?.value ?? null });

  return [
    ...diff.add.map((name): TickRow => ({ key: name, mark: "+", label: name, reveal: [fileValue(files, name)] })),
    ...diff.change.map((name): TickRow => ({ key: name, mark: "~", label: name, reveal: [fileValue(files, name), azureValue(name)] })),
    ...diff.conflicts.map(
      (conflict): TickRow => ({
        key: conflict.name,
        mark: "!",
        label: conflict.name,
        ...(conflict.writtenAt === null ? { note: "set in Azure, not by azine" } : { written: writtenNote(conflict.writtenBy?.name ?? "", conflict.writtenAt, now) }),
        reveal: [fileValue(files, conflict.name), azureValue(conflict.name)],
      }),
    ),
    ...diff.remove.map((name): TickRow => ({ key: name, mark: "−", label: name, detail: "deleted from Azure if ticked", reveal: [azureValue(name)] })),
  ];
}

/** A push's scope columns: the scopes the App's keys take, each key's scopes `azine.json` records, the keys the push adds, and the scopes `--scope` gives them (null without it: their cells are asked). */
type PushScopes = { columns: readonly EnvScope[]; recorded: KeyScopes; added: readonly string[]; given: readonly EnvScope[] | null };

/**
 * `env push`'s checklist of the differences, with the scope columns
 * `scopes` names: a key the push
 * adds gets its cells to tick, all of the App's scopes to start (those
 * azine.json records, when it does), or shows `--scope`'s dim; any other
 * key shows its scopes dim. No columns at all when `scopes` names none (the
 * env holder isn't there, so an added key goes to Production alone).
 * Esc or ctrl+c is `cancelled`. Returns the keys
 * ticked and the scopes asked of the added keys among them.
 */
export async function askPushKeys(invocation: Invocation, rows: TickRow[], cancelled: Cancelled, scopes: PushScopes): Promise<{ ticked: string[]; scopes: KeyScopes }> {
  const meanings = (["+", "~", "!", "−"] as const).flatMap((mark) => (rows.some((row) => row.mark === mark) ? [markMeanings[mark]] : []));
  const asked = scopes.given !== null ? [] : rows.flatMap((row) => (scopes.added.includes(row.key) ? [row.key] : []));

  const start = (name: string): readonly EnvScope[] => {
    if (scopes.added.includes(name)) return scopes.given ?? scopes.recorded[name]?.filter((scope) => scopes.columns.includes(scope)) ?? scopes.columns;

    return scopesOf(scopes.recorded, name);
  };

  const columns = { headings: scopes.columns.map((scope) => scopeNames[scope]), ticked: Object.fromEntries(rows.map((row) => [row.key, start(row.key).map((scope) => scopeNames[scope])])), editable: asked };
  // Each added key ticked, with the scopes its cells were left with.
  const chosen = (answer: Ticked): KeyScopes => Object.fromEntries(asked.flatMap((name) => (answer.ticked.includes(name) ? [[name, scopes.columns.filter((scope) => answer.cells[name]?.includes(scopeNames[scope]))]] : [])));

  const answer = await tickCells(
    invocation.io,
    { title: "Push to Azure?", subtitle: "tick the keys to write; an unticked key stays as Azure has it", about: <Line>{<Dim>{`  ${meanings.join(" · ")}`}</Dim>}</Line>, rows, confirm: "push", escape: "cancel", ...(scopes.columns.length > 0 && { columns }) },
    (done) => {
      const added = chosen(done);

      return (
        <>
          <TickedKeys label="Push" rows={rows} ticked={done.ticked} into="to Azure" />
          {Object.keys(added).length === 0 ? null : scopesLine(added, undefined, scopes.columns)}
        </>
      );
    },
    cancelled,
  );

  return { ticked: answer.ticked, scopes: chosen(answer) };
}

/**
 * The pull checklist's rows from the engine's diff: `+` a key the file
 * lacks, `~` one it has otherwise ("replaces your local value"). `v` shows
 * Azure's value, and the file's (named) for a `~` row.
 */
export function pullRows(diff: EnvPullDiff, local: EnvKey[], azure: PullSource): TickRow[] {
  const azureValue = (name: string) => ({ from: "Azure", value: azure.keys.find((key) => key.name === name)?.value ?? null });

  return [
    ...diff.add.map((name): TickRow => ({ key: name, mark: "+", label: name, reveal: [azureValue(name)] })),
    ...diff.change.map((name): TickRow => ({ key: name, mark: "~", label: name, note: "replaces your local value", reveal: [fileValue(local, name), azureValue(name)] })),
  ];
}

/** `env pull`'s checklist of the keys the file lacks or has otherwise, titled by the scope pulled (`Development`, `<branch>'s Preview`…): esc or ctrl+c is `cancelled`. Returns the keys ticked. */
export async function askPullKeys(invocation: Invocation, scope: string, file: string, rows: TickRow[], cancelled: Cancelled): Promise<string[]> {
  const meanings = [rows.some((row) => row.mark === "+") ? `+ not in ${file}` : null, rows.some((row) => row.mark === "~") ? `~ differs from ${file}` : null].filter((meaning) => meaning !== null);

  return tick(
    invocation.io,
    { title: `These are ${plain(scope)} values`, subtitle: `tick the keys to write into ${plain(file)}`, about: <Line>{<Dim>{`  ${plain(meanings.join(" · "))}`}</Dim>}</Line>, rows, confirm: "pull", escape: "cancel" },
    (ticked) => <TickedKeys label="Pull" rows={rows} ticked={ticked} into={`into ${plain(file)}`} />,
    cancelled,
  );
}

/** What to do with a pull's target that exists: add or update keys in it, or save them to a new file. */
type ExistingFileAnswer = "update" | "new";

/**
 * `env pull`'s question for a target that exists, asked before its
 * checklist (none when `--keys` or `--all` chose, `ticking` false),
 * starting on the update answer; cancel or ctrl+c is `cancelled`.
 */
export async function askExistingFile(invocation: Invocation, file: string, ticking: boolean, cancelled: Cancelled): Promise<ExistingFileAnswer> {
  const options = [
    { value: "update", label: "Add or update keys in it", detail: `${ticking ? "you tick them next · " : ""}every other line and comment is kept` },
    { value: "new", label: "Save to a new file" },
    { value: "cancel", label: "Cancel", detail: "nothing is written" },
  ] as const;

  const answer = await choose<ExistingFileAnswer | "cancel">(
    invocation.io,
    {
      title: `${plain(file)} exists`,
      subtitle: "what should the pull do?",
      options: [...options],
      answered: (value) => <AnswerLine label={plain(file)} value={options.find((option) => option.value === value)?.label ?? value} />,
    },
    cancelled,
  );

  if (answer === "cancel") throw cancelled;

  return answer;
}

/** The new file's name, asked until it names one that doesn't exist (`exists` says); ctrl+c is `cancelled`. */
export async function askNewFile(invocation: Invocation, exists: (file: string) => Promise<boolean>, cancelled: Cancelled): Promise<string> {
  for (;;) {
    const file = await ask<string>(invocation.io, (finish) => <Type label="New file" hint="a path relative to this folder · ⏎ saves there · ctrl+c cancels" finish={finish} />).catch((error: Error) =>
      Promise.reject(error instanceof Cancelled ? cancelled : error),
    );

    if (!(await exists(file))) return file;

    printLines(invocation.io, <Line mark="notice">{`${plain(file)} exists too; name a file that doesn't`}</Line>);
  }
}
