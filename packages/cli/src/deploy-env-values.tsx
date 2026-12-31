// The env values a Template's azine.json asks for: it names each App's keys,
// never their values, so a new App's keys without one are asked for, all in
// one list, or named to a caller that has no terminal. A value typed here
// goes to Azure alone: it is on no screen, in no log, error or file.

import { useRef, useState } from "react";

import { Box, Text, useInput, useWindowSize } from "ink";

import { AzineError, bytesOf, checkFirstEnv, envNameProblem, localAddress, maxSecretBytes, maxSecretsBytes, parseEnvFiles, plain, portIsAzines, portKey, scopesOf } from "@azine/engine";

import { offeredEnvFiles } from "./env-files.ts";
import { stringValues } from "./flag-values.ts";
import { cut } from "./tui/fit.ts";
import { hintLines, lineLines, roomFor, RowsInView } from "./tui/in-view.tsx";
import { Dim, editText, emptyField, Hints, Line, Styled, Typed } from "./tui/look.tsx";
import { AnswerLine, skip } from "./tui/questions.tsx";
import { andList } from "./tui/scope-grid.tsx";

import type { AppAddress, AppEntry, EnvStore, EnvValue, KeyScopes, Stage, TemplateSettings } from "@azine/engine";
import type { DeployNotice } from "./deploy-state.ts";
import type { EnvFilesState } from "./deploy-settled.ts";
import type { FlagValues } from "./flag-values.ts";
import type { TextField } from "./tui/look.tsx";
import type { Question } from "./tui/questions.tsx";
import type { Key } from "ink";
import type { ReactNode } from "react";

/** The keys `--skip-env` leaves out, by App name. */
export type SkippedKeys = ReadonlyMap<string, ReadonlySet<string>>;

/** The value an env file here has for a key, and the file's name in the App's env folder. */
type FoundValue = { value: string; file: string };

/** A key azine.json names that has no value yet: the App it is for, the value an env file nobody chose has for it, the files that have one, and what the App's other values take. */
export type WantedKey = { app: string; askedAs: string; name: string; found: FoundValue | null; files: string[]; store: EnvStore; taken: number };

/** The values a person gave, by what the App is asked as (`askedAs`) and the key; null for a key left without one. */
export type GivenValues = ReadonlyMap<string, ReadonlyMap<string, string | null>>;

/** What a person's answers hold of the list: undefined until it was asked, or found to have nothing to ask. */
export type EnvValueAnswers = { envValues?: GivenValues };

const wrongSkip = "run azine deploy again with --skip-env <app>:<KEY>, an App and a key that azine.json names. A value never goes in a flag";

/**
 * The keys `--skip-env <app>:<KEY>` names, checked against azine.json.
 * A refusal never says what was given: someone may have put a value there.
 */
export function skippedEnvOf(values: FlagValues, project: { template: boolean; apps: readonly AppEntry[] }, preview: boolean): SkippedKeys {
  const skipped = new Map<string, Set<string>>();
  const given = stringValues(values, "skip-env");

  if (given.length === 0) return skipped;

  if (!project.template || project.apps.length === 0) {
    throw new AzineError("INVALID_ARGUMENTS", "--skip-env leaves out a key that a Template's azine.json names, and this folder has no such azine.json; nothing was deployed", { hint: "run azine deploy again without --skip-env" });
  }

  if (preview) throw new AzineError("INVALID_ARGUMENTS", "--skip-env is read only on a production deploy: a Preview asks for no values; nothing was deployed", { hint: "run azine deploy again without --skip-env" });

  for (const entry of given) {
    const at = entry.indexOf(":");
    const app = at === -1 ? undefined : project.apps.find((each) => each.name === entry.slice(0, at));

    if (app === undefined) throw new AzineError("INVALID_ARGUMENTS", `A --skip-env doesn't start with an App of azine.json and a colon. Its Apps: ${project.apps.map((each) => each.name).join(", ")}`, { hint: wrongSkip });

    const keys = Object.keys(app.env ?? {});
    const key = keys.find((name) => name === entry.slice(at + 1));

    if (key === undefined) {
      throw new AzineError("INVALID_ARGUMENTS", keys.length === 0 ? `A --skip-env names a key of ${app.name}, and azine.json names no env key for it` : `A --skip-env names a key that azine.json doesn't have for ${app.name}. Its keys: ${keys.map(plain).join(", ")}`, { hint: wrongSkip });
    }

    skipped.set(app.name, (skipped.get(app.name) ?? new Set()).add(key));
  }

  return skipped;
}

/** Whether azine.json is a Template's, whose env keys a new App's deploy needs values for. */
export function namesEnvKeys(project: { link: { template?: true | undefined } | null; template: TemplateSettings | null }): boolean {
  return project.template !== null || project.link?.template === true;
}

/** What the env files in an App's folder give: each key's value and its file, and every file that has one. */
type FoundValues = { found: Map<string, FoundValue>; filesOf: (key: string) => string[] };

/** The values of the env files here that no one chose, the last one winning as in an upload; none with `--no-env`, from a file azine can't read, or for a URL on this computer, which no App in Azure reaches. */
function foundValues(env: EnvFilesState, store: EnvStore): FoundValues {
  const found = new Map<string, FoundValue>();
  const files = new Map<string, string[]>();
  const offered = env.choice?.kind === "none" ? [] : offeredEnvFiles(env.found);

  for (const { name, value, file } of valuesIn(offered, store)) if (localAddress(value) === null) found.set(name, { value, file });

  for (const entry of offered) {
    for (const { name } of valuesIn([entry], store)) files.set(name, [...(files.get(name) ?? []), env.from === "." ? entry.file : `${env.from}/${entry.file}`]);
  }

  return { found, filesOf: (key) => files.get(key) ?? [] };
}

/** The keys with a value in env files, none when the files can't be read as env files: an upload of them says why. */
function valuesIn(files: Parameters<typeof parseEnvFiles>[0], store: EnvStore): ReturnType<typeof parseEnvFiles>["keys"] {
  try {
    return parseEnvFiles(files, { keepPort: !portIsAzines(store) }).keys.filter((key) => key.value !== "");
  } catch (error) {
    if (error instanceof AzineError) return [];

    throw error;
  }
}

/** One new App: the keys azine.json gives it with their scopes, those its chosen files give a value, and those that hold another App's address. */
type NewApp = { app: string; askedAs: string; store: EnvStore; env: EnvFilesState; scopes: Readonly<KeyScopes>; uploaded: readonly EnvValue[]; addresses: Readonly<Record<string, AppAddress>> };

/** The keys azine.json gives to `scope` that aren't among `has`, in its order; `PORT` aside where azine sets it. */
export function keysWithout(scopes: Readonly<KeyScopes>, scope: "production" | "preview", has: readonly string[], store: EnvStore): string[] {
  return Object.keys(scopes).filter((name) => scopesOf(scopes, name).includes(scope) && !has.includes(name) && !(name === portKey && portIsAzines(store)));
}

/** The keys the env files a deploy names keys from have a value for: `azine env push` sets them, where an example gives a name alone. */
export function keysWithFileValue(env: EnvFilesState, store: EnvStore): string[] {
  return valuesIn(env.found.read, store).map((key) => key.name);
}

/**
 * The keys of the App that production needs and nothing gives a value, in
 * azine.json's order; those `--skip-env` names left out. An empty value
 * counts as none. A name that can't be written is refused here, before
 * anyone types a value for it.
 */
export async function wantedKeys(app: NewApp, skipped: SkippedKeys): Promise<WantedKey[]> {
  const { store } = app;
  const names = keysWithout(app.scopes, "production", [...app.uploaded.filter((key) => key.value !== "").map((key) => key.name), ...Object.keys(app.addresses), ...(skipped.get(app.app) ?? [])], store);

  if (names.length === 0) return [];

  await checkFirstEnv([...app.uploaded.filter((key) => !names.includes(key.name)), ...names.map((name) => ({ name, value: "", file: "azine.json" }))], store);

  const { found, filesOf } = foundValues(app.env, store);
  const taken = app.uploaded.reduce((sum, key) => sum + bytesOf(key.value), 0);

  return names.map((name) => ({ app: app.app, askedAs: app.askedAs, name, found: found.get(name) ?? null, files: filesOf(name), store, taken }));
}


/** An App's keys once the list is answered, the names of those given in it, and of those left without a value. */
type FilledKeys = { keys: EnvValue[]; given: string[]; without: string[] };

/** The App's keys once the list is answered: its files' without those left without a value, and those given in the list. */
export function withGiven(uploaded: readonly EnvValue[], given: ReadonlyMap<string, string | null> | undefined, skipped: ReadonlySet<string> | undefined): FilledKeys {
  const answers = [...(given ?? [])];
  const typed = answers.flatMap(([name, value]): EnvValue[] => (value === null ? [] : [{ name, value }]));
  const without = [...new Set([...(skipped ?? []), ...answers.flatMap(([name, value]) => (value === null ? [name] : []))])];

  return { keys: [...uploaded.filter((key) => !without.includes(key.name) && given?.has(key.name) !== true), ...typed], given: typed.map((key) => key.name), without };
}

/** CHOICE_REQUIRED's entry for a key without a value, with the env files here that have one. */
export function missingValue({ app, name, files }: WantedKey) {
  return { choice: "env-value", app, key: name, flags: ["--env-file <path>", `--skip-env ${app}:${name}`], ...(files.length > 0 && { files }), dependsOn: [] };
}

/** What CHOICE_REQUIRED's sentence says of them: `a value for web's STRIPE_KEY and api's DATABASE_URL`. */
export function missingValueWords(wanted: readonly WantedKey[]): string {
  return `a value for ${andList(wanted.map(({ app, name }) => `${app}'s ${name}`))}`;
}

/** CHOICE_REQUIRED for the values alone, where nothing can ask. */
export function envValuesRequired(wanted: readonly WantedKey[]): AzineError {
  return new AzineError("CHOICE_REQUIRED", `azine deploy needs ${missingValueWords(wanted)}: azine.json names ${wanted.length === 1 ? "the key" : "the keys"}, never a value`, { details: { missing: wanted.map(missingValue) } });
}

/** What notice `env-no-value` says before its command: of the App in production, or of its Previews. */
export function noValueWords(app: string, names: readonly string[], stage: Stage["kind"]): string {
  return `${stage === "preview" ? `Previews of ${app} have` : `${app} has`} no value for ${andList(names)}. To set ${names.length === 1 ? "it" : "them"}:`;
}

/** Notice `env-no-value`: an App's keys deployed without a value, and the command that sets them, in every Preview for a Preview's. A name no App can have is left out: no command sets it. */
export function noValueNotices(app: string, without: readonly string[], store: EnvStore, stage: Stage["kind"]): DeployNotice[] {
  const names = without.filter((name) => envNameProblem(name, { vars: [], added: [], store }) === null);

  if (names.length === 0) return [];

  const command = `azine env set ${names.join(" ")}${stage === "preview" ? " --preview" : ""} --app ${app}`;

  return [{ kind: "env-no-value", message: `${noValueWords(app, names, stage)} ${command}`, app, keys: names.map((name) => ({ name })), command }];
}

/**
 * A row's answer, kept while the deploy asks so a list gone back to is as it
 * was left. `value`: what was given, null for none, undefined until it is
 * answered; `offer`: what was taken, as the row says it; `sameAs`: the row
 * it was taken from; `refused`: the row's offer was dropped with backspace.
 */
type RowAnswer = { value?: string | null; offer?: string; sameAs?: string; refused?: true; field: TextField };

/** The answers to a list's rows, by App and key. */
export type ListAnswers = Map<string, RowAnswer>;

/** What ⏎ takes on a row nothing was typed on. */
type Offer = { value: string; label: string; sameAs?: string };

const idOf = (row: WantedKey) => JSON.stringify([row.askedAs, row.name]);

/** Rows and their answers, with the row the cursor is on and what is wrong with what was typed there. */
type List = { rows: readonly WantedKey[]; answers: ListAnswers; at: number; problem: string | null };

function answerOf({ answers }: Pick<List, "answers">, row: WantedKey): RowAnswer {
  return answers.get(idOf(row)) ?? { field: emptyField };
}

/** The row's offer: its App's own env file first, else the value an earlier App of the list was given for the same key. */
function offerOf(list: Pick<List, "rows" | "answers">, row: WantedKey): Offer | null {
  if (answerOf(list, row).refused === true) return null;

  if (row.found !== null) return { value: row.found.value, label: `from ${row.found.file}` };

  const [nearest] = list.rows
    .slice(0, list.rows.indexOf(row))
    .flatMap((other): Offer[] => {
      const value = other.name === row.name ? answerOf(list, other).value : null;

      return value === null || value === undefined ? [] : [{ value, label: `same as ${other.app}`, sameAs: idOf(other) }];
    })
    .toReversed();

  return nearest ?? null;
}

/** Puts a row's answer in the list; rows that took its value as theirs are open again when it is another one now. */
function put(list: List, row: WantedKey, answer: RowAnswer): void {
  const before = answerOf(list, row).value;

  list.answers.set(idOf(row), answer);

  if (answer.value === before) return;

  for (const other of list.rows) if (answerOf(list, other).sameAs === idOf(row)) put(list, other, { field: emptyField });
}

/** What is wrong with a typed value, which the row then asks again; null when it can be written. */
function valueProblem(list: List, row: WantedKey, value: string): string | null {
  if (value === "") return "That is only spaces. Type the value, or delete them and press ⏎ to skip the key";

  if (row.store !== "secrets") return null;

  if (bytesOf(value) > maxSecretBytes) return `That is over the ${maxSecretBytes / 1024} KiB a secret may hold. Type a shorter value`;

  const others = list.rows.filter((other) => other.askedAs === row.askedAs && other !== row).reduce((sum, other) => sum + bytesOf(answerOf(list, other).value ?? ""), row.taken);
  // The room azine's own record of the keys takes beside them.
  const most = maxSecretsBytes - maxSecretBytes;

  return bytesOf(value) + others > most ? `That takes ${plain(row.app)}'s values over the ${most / 1024} KiB they may hold together. Type a shorter value` : null;
}

/** Takes what was typed on the row, if anything was: whether the cursor may leave it. */
function takeTyped(list: List, row: WantedKey): boolean {
  const { field } = answerOf(list, row);

  if (field.text === "") return true;

  const value = field.text.trim();

  list.problem = valueProblem(list, row, value);

  if (list.problem !== null) return false;

  put(list, row, { value, field: emptyField });

  return true;
}

/** One key pressed on the list, which it changes: `back` and `done` where that leaves it. */
export function pressed(list: List, input: string, key: Key): "back" | "done" | null {
  const row = list.rows[list.at];

  if (row === undefined) return "done";

  const answer = answerOf(list, row);

  list.problem = null;

  if (key.escape) {
    if (list.at === 0) return "back";

    list.at -= 1;
  } else if (key.upArrow || key.downArrow) {
    if (takeTyped(list, row)) list.at = Math.max(0, Math.min(list.rows.length - 1, list.at + (key.upArrow ? -1 : 1)));
  } else if (key.return) {
    if (!takeTyped(list, row)) return null;

    if (answerOf(list, row).value === undefined) {
      const offer = offerOf(list, row);

      put(list, row, offer === null ? { ...answer, value: null } : { value: offer.value, offer: offer.label, ...(offer.sameAs !== undefined && { sameAs: offer.sameAs }), field: emptyField });
    }

    if (list.at < list.rows.length - 1) list.at += 1;
    else {
      const open = list.rows.findIndex((other) => answerOf(list, other).value === undefined);

      if (open === -1) return "done";

      list.at = open;
    }
  } else if (answer.field.text === "" && (key.backspace || key.delete)) {
    // First the answer, then the offer under it.
    if (answer.value !== undefined) put(list, row, { ...(answer.refused === true && { refused: true }), field: emptyField });
    else if (offerOf(list, row) !== null) put(list, row, { refused: true, field: emptyField });
  } else if (answer.refused === true && answer.field.text === "" && answer.field.undo === undefined && key.ctrl && input === "z") {
    put(list, row, { field: emptyField });
  } else {
    const field = editText(answer.field, input, key, undefined, "keep");

    if (field === null || field.text === answer.field.text) {
      if (field !== null) list.answers.set(idOf(row), { ...answer, field });
    } else put(list, row, { ...(answer.refused === true && { refused: true }), field });
  }

  return null;
}

/** The list answered: each key's value by what its App is asked as. */
function givenIn(list: Pick<List, "rows" | "answers">): GivenValues {
  const given = new Map<string, Map<string, string | null>>();

  for (const row of list.rows) given.set(row.askedAs, (given.get(row.askedAs) ?? new Map()).set(row.name, answerOf(list, row).value ?? null));

  return given;
}

/** A value on the screen: a dot for each character, up to 12. */
const hidden = (text: string) => "•".repeat(Math.min(text.length, 12));

/** What a row says once answered, whatever the value's length. */
const givenDots = "•".repeat(8);

/** The room a row keeps after its key: `same as web` with a few characters more. */
const answerRoom = 16;

function EnvValuesList({ rows, answers, back, done }: { rows: readonly WantedKey[]; answers: ListAnswers; back: (() => void) | null; done: (given: GivenValues) => void }) {
  const list = useRef<List>({ rows, answers, at: 0, problem: null }).current;
  const left = useRef(false);
  const [, redraw] = useState(0);
  const { columns, rows: windowRows } = useWindowSize();

  // Keys come faster than renders: each acts on the list as the one before left it.
  useInput((input, key) => {
    if (left.current || (key.ctrl && input === "c")) return;

    const then = pressed(list, input, key);

    if (then === "done") {
      left.current = true;
      done(givenIn(list));
    } else if (then === "back" && back !== null) {
      left.current = true;
      back();
    } else redraw((count) => count + 1);
  });

  const { at, problem } = list;
  const current = rows[at];
  const offer = current === undefined ? null : offerOf(list, current);
  const open = current !== undefined && answerOf(list, current).value === undefined && answerOf(list, current).field.text === "";
  const enter = !open ? "⏎ next" : offer === null ? "typed hidden · ⏎ skips the key" : `typed hidden · ⏎ ${plain(offer.label)} · backspace for none`;
  const keysShown = `${enter} · ↑↓ key${at === 0 && back === null ? "" : " · esc back"} · ctrl+c cancel`;
  const title = `This Project needs ${rows.length} ${rows.length === 1 ? "value" : "values"}:`;
  const widest = (texts: string[]) => Math.max(...texts.map((text) => text.length));
  const appWidth = Math.min(Math.max(8, Math.min(20, Math.floor(columns / 4))), widest(rows.map((row) => plain(row.app))));
  const keyWidth = Math.max(8, Math.min(widest(rows.map((row) => plain(row.name))), columns - 4 - appWidth - 2 - 2 - 2 - answerRoom));
  // A name cut in the rows is said whole for the row the cursor is on.
  const whole = current !== undefined && (plain(current.app).length > appWidth || plain(current.name).length > keyWidth) ? `${plain(current.app)} ${plain(current.name)}` : null;
  const others = lineLines(title, columns) + (whole === null ? 0 : hintLines(whole, columns)) + (problem === null ? 0 : lineLines(problem, columns)) + hintLines(keysShown, columns);
  const lines = rows.map(() => 1);

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{title}</Styled>
      </Line>
      <RowsInView rows={rows} lines={lines} at={at} room={roomFor({ windowRows, others, rows: lines }).rows}>
        {(row, index, first) => (
          <Text key={idOf(row)} wrap="truncate">
            <Styled hue="cyan">{index === at ? "  ❯ " : "    "}</Styled>
            {(index === first || rows[index - 1]?.askedAs !== row.askedAs ? cut(plain(row.app), appWidth) : "").padEnd(appWidth + 2)}
            {cut(plain(row.name), keyWidth).padEnd(keyWidth + 2)}
            <Styled hue="cyan">{"› "}</Styled>
            <RowState answer={answerOf(list, row)} offer={offerOf(list, row)} here={index === at} />
          </Text>
        )}
      </RowsInView>
      {whole === null ? null : <Hints>{whole}</Hints>}
      {problem === null ? null : <Line mark="notice">{problem}</Line>}
      <Hints>{keysShown}</Hints>
    </Box>
  );
}

/** A row after its `›`: the dots of what is typed or was given, what was taken, or what ⏎ would take. */
function RowState({ answer, offer, here }: { answer: RowAnswer; offer: Offer | null; here: boolean }) {
  // The dots don't say where in the value the cursor is.
  if (answer.field.text !== "") return here ? <Typed field={{ text: answer.field.text, cursor: answer.field.text.length }} shown={hidden} /> : <>{hidden(answer.field.text)}</>;

  const cursor = here ? <Typed field={emptyField} /> : null;

  if (answer.value === undefined) {
    return (
      <>
        {cursor}
        {offer === null ? null : <Dim>{plain(offer.label)}</Dim>}
      </>
    );
  }

  return (
    <>
      {answer.value === null ? <Dim>skipped</Dim> : plain(answer.offer ?? givenDots)}
      {cursor}
    </>
  );
}

/** The line the answered list leaves: how many values were given, and the keys left without one. */
function valuesLine(rows: readonly WantedKey[], given: GivenValues): ReactNode {
  const without = rows.filter((row) => (given.get(row.askedAs)?.get(row.name) ?? null) === null);
  const several = new Set(rows.map((row) => row.askedAs)).size > 1;
  const names = without.map((row) => (several ? `${row.app} ${row.name}` : row.name));
  const count = rows.length - without.length;

  return <AnswerLine label="env values" value={[count === 0 ? "none given" : `${count} given`, ...(names.length === 0 ? [] : [`${andList(names)} skipped`])].join(" · ")} />;
}

/** The list as a question of a flow: `find` says which keys have no value once the questions before it are answered, and passes the list over when there are none. */
export function envValuesQuestion<T extends EnvValueAnswers>(reading: ReactNode, answers: ListAnswers, find: (answers: T) => Promise<WantedKey[]>): Question<T> {
  return {
    id: "env-values",
    reading,
    async ask(before) {
      const rows = await find(before);

      if (rows.length === 0) return skip({ ...before, envValues: new Map() });

      const ids = new Set(rows.map(idOf));

      // A value taken from a row that is no longer in the list is asked for again.
      for (const [id, { sameAs }] of answers) if (sameAs !== undefined && !ids.has(sameAs)) answers.delete(id);

      return { screen: ({ back, settle }) => <EnvValuesList rows={rows} answers={answers} back={back} done={(given) => settle({ answers: { ...before, envValues: given }, line: valuesLine(rows, given) })} /> };
    },
  };
}
