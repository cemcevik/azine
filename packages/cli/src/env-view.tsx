import { useState } from "react";

import { envNameProblem } from "@azine/engine";
import { Box, Text, useInput, useWindowSize } from "ink";

import { oneLine } from "./tui/checklist.tsx";
import { cut, fitted, writtenNote } from "./tui/fit.ts";
import { cutToLines, hintLines, lineLines, roomFor, RowsInView, textLines } from "./tui/in-view.tsx";
import { ask, Cancelled, Dim, editText, Hints, KeyLines, Labelled, Line, Styled, Typed, useCancel, wrapped } from "./tui/look.tsx";
import { plain } from "@azine/engine";

import type { HostClock, Io } from "./cli.ts";
import type { Finish, TextField } from "./tui/look.tsx";
import type { EnvEdit, EnvListed, EnvView } from "@azine/engine";

// The Azure env view: `azine env edit`, or "See and edit env in Azure"
// in `azine env`'s menu. One row per key the App runs with, its value
// (cut to fit; under the rows, the highlighted one whole, and Azure's
// value of a key edited but not yet applied), who last wrote it;
// `v` hides the values and shows them again (for a shared screen), `a`
// adds a key, `e` edits one (typed hidden), `d` deletes one, and ⏎
// hands every pending change over at once to be applied as one. A new
// key's name is checked as it is typed, against the engine's whole rule;
// the rest (sizes, an edit's secret) at ⏎, a refusal shown in the view
// with the changes kept until the next key. A login that can't read the secret
// values gets the names alone, read-only.

/** A key's pending change: its new value, or null to delete it. */
type Pending = ReadonlyMap<string, string | null>;

/** What a pending change does to its key. */
type PendingKind = "add" | "change" | "remove";

/** What is being typed: a new key's name, or the value of a key added or edited. */
type Typing = { kind: "name" } | { kind: "value"; key: string };

/** A row: a key the App has, or one the person added. */
type Row = { name: string; listed: EnvListed | null };

/**
 * Checks the pending changes against the engine's rules before the view
 * hands them over: the refusal's message, null when they can be written.
 */
type EditCheck = (edit: EnvEdit) => Promise<string | null>;

/** A hidden value: as wide whatever the value, so its length shows nothing either. */
const hiddenValue = "••••••••";

const marks: Record<PendingKind, { mark: string; hue: "green" | "yellow" | "red"; note: string }> = {
  add: { mark: "+", hue: "green", note: "added when applied" },
  change: { mark: "~", hue: "yellow", note: "new value when applied" },
  remove: { mark: "−", hue: "red", note: "deleted when applied" },
};

function inAzure(view: EnvView, name: string): boolean {
  return view.keys.some((key) => key.name === name);
}

/** What the pending change of `name` does; null for a key left as it is. */
function kindOf(view: EnvView, pending: Pending, name: string): PendingKind | null {
  const value = pending.get(name);

  if (value === undefined) return null;

  if (value === null) return "remove";

  return inAzure(view, name) ? "change" : "add";
}

/** The rows: the App's keys in its container's order, then the keys added, in the order added. */
function rowsOf(view: EnvView, pending: Pending): Row[] {
  const added = [...pending.keys()].flatMap((name) => (kindOf(view, pending, name) === "add" ? [{ name, listed: null }] : []));

  return [...view.keys.map((listed) => ({ name: listed.name, listed })), ...added];
}

/** The pending changes as the engine takes them. */
function editOf(pending: Pending): EnvEdit {
  const entries = [...pending];

  return {
    set: entries.flatMap(([name, value]) => (value === null ? [] : [{ name, value }])),
    remove: entries.flatMap(([name, value]) => (value === null ? [name] : [])),
  };
}

/** `1 to add · 0 changed · 0 deleted`. */
function pendingLine(view: EnvView, pending: Pending): string {
  const kinds = [...pending.keys()].map((name) => kindOf(view, pending, name));
  const count = (kind: PendingKind) => kinds.filter((each) => each === kind).length;

  return `${count("add")} to add · ${count("change")} changed · ${count("remove")} deleted`;
}

/** What a row says after its value, cut to `room`: its pending change, else who wrote it and when (the name cut first), or that Azure changed it since. */
function RowNote({ row, kind, now, room }: { row: Row; kind: PendingKind | null; now: number; room: number }) {
  if (kind !== null) return <Dim>{cut(marks[kind].note, room)}</Dim>;

  if (row.listed?.addressOf !== undefined && row.listed.changedInAzure !== true) return <Dim>{cut(`${plain(row.listed.addressOf)}'s address`, room)}</Dim>;

  if (row.listed?.changedInAzure === true) return <Styled hue="yellow">{cut("changed in Azure", room)}</Styled>;

  if (row.listed?.writtenAt === null || row.listed?.writtenAt === undefined) return null;

  return <Dim>{fitted(writtenNote(plain(row.listed.writtenBy?.name ?? ""), row.listed.writtenAt, now), room)}</Dim>;
}

/** Azure's value of `name`; null when azine can't read it (a Key Vault reference). */
function azureValue(view: EnvView, name: string): string | null {
  return view.azure?.keys.find((key) => key.name === name)?.value ?? null;
}

/** A row's value as one line: the pending one, else Azure's. */
function valueOf(view: EnvView, row: Row, pending: Pending): string {
  const change = pending.get(row.name);

  return oneLine(change === undefined || change === null ? azureValue(view, row.name) : change);
}

/** The shortest note worth its column: `written by` a few letters of the name, `…` and `59 min ago`. */
const shortestNote = "written by abc… 59 min ago".length;

/**
 * The value column's width: the widest value, but no more than half the
 * room the names leave, nor so much that a note gets less than its
 * shortest; never under the hidden dots.
 */
function valueWidthOf(values: string[], room: number): number {
  const widest = Math.max(0, ...values.map((value) => [...value].length));

  return Math.max(hiddenValue.length, Math.min(widest, Math.floor(room / 2), room - 2 - shortestNote));
}

/**
 * What a typed new key's name can't be: a key there already (added but
 * not yet written too), else the engine's env-name rule, the sentence its
 * write would refuse it with; nothing for a view without values, where
 * nothing is added.
 */
function nameProblem(view: EnvView, pending: Pending, name: string): string | null {
  if (view.azure === null) return null;

  const added = [...pending.keys()].filter((key) => kindOf(view, pending, key) === "add");

  if (view.azure.keys.some((key) => key.name === name) || added.includes(name)) return `${name} is a key already`;

  return envNameProblem(name, { vars: view.azure.keys, added, store: view.azure.store })?.sentence ?? null;
}

const readOnlyNote = "Read-only: who wrote these needs secret read access, and so do their values";

/** The keys while a name or a value is typed. */
const typingHint = (typing: Typing) => (typing.kind === "name" ? "letters, digits, _ . - · ⏎ next · esc back · ctrl+c cancel" : "typed hidden · ⏎ sets it · esc back · ctrl+c cancel");

/** A value being typed: a dot for each character, up to 12. */
const hiddenTyped = (text: string) => "•".repeat(Math.min(text.length, 12));

/** The line being typed, its hint, and what is wrong with it. */
function TypingLine({ typing, field, problem }: { typing: Typing; field: TextField; problem: string | null }) {
  const name = typing.kind === "name";

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{name ? "Key name " : `Value of ${plain(typing.key)} `}</Styled>
        {/* A value's dots don't say where in it the cursor is. */}
        {name ? <Typed field={field} /> : <Typed field={{ text: field.text, cursor: field.text.length }} shown={hiddenTyped} />}
      </Line>
      {problem === null ? null : <Line mark="failed">{problem}</Line>}
      <Hints>{typingHint(typing)}</Hints>
    </Box>
  );
}

/** What the view settles on, as its `✓` line, then each key changed on a line of its own. */
function SettledLine({ view, pending }: { view: EnvView; pending: Pending }) {
  const marked = [...pending.keys()].map((name) => `${marks[kindOf(view, pending, name) ?? "change"].mark} ${plain(name)}`);
  const said = view.azure === null ? "read-only, nothing changed" : marked.length === 0 ? "nothing changed" : `${marked.length === 1 ? "1 key" : `${marked.length} keys`} changed`;

  return (
    <Box flexDirection="column">
      <Line mark="ok">
        <Dim>{"Env in Azure  "}</Dim>
        {said}
      </Line>
      <KeyLines keys={marked} />
    </Box>
  );
}

/**
 * The view itself: browsing the rows, or typing a name or value below
 * them. Settles on ⏎ with the pending changes once `check` passes them;
 * esc while browsing cancels (leaves, for a read-only view).
 */
function EnvViewScreen({ app, view, check, finish, clock }: { app: string; view: EnvView; check: EditCheck; finish: Finish<EnvEdit>; clock: Pick<HostClock, "now"> }) {
  const readable = view.azure !== null;
  const [at, setAt] = useState(0);
  const [shown, setShown] = useState(true);
  const [pending, setPending] = useState<Pending>(new Map());
  const [typing, setTyping] = useState<Typing | null>(null);
  const [field, setField] = useState<TextField>({ text: "", cursor: 0 });
  const [problem, setProblem] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [settled, setSettled] = useState(false);
  const rows = rowsOf(view, pending);
  const row = rows[at];
  const now = clock.now();
  const width = Math.max(0, ...rows.map((entry) => plain(entry.name).length)) + 2;
  const { columns, rows: windowRows } = useWindowSize();
  // What the names leave of the terminal, one column spare: a row never wraps.
  const room = columns - 1 - "  ❯ + ".length - width;
  const values = readable && shown ? rows.map((entry) => valueOf(view, entry, pending)) : [];
  const valueWidth = values.length === 0 ? hiddenValue.length : valueWidthOf(values, room);
  const focusedValue = values[at];

  const leave = () => {
    // The screen's last frame stays in the scrollback: never with a value on it.
    setShown(false);
    setTyping(null);
  };

  useCancel(() => {
    leave();
    finish.cancel();
  });

  const startTyping = (next: Typing) => {
    setTyping(next);
    setField({ text: "", cursor: 0 });
    setProblem(null);
  };

  const typed = (current: Typing) => {
    if (current.kind === "name") {
      const name = field.text.trim();
      const wrong = nameProblem(view, pending, name);

      if (wrong !== null) {
        setProblem(wrong);

        return;
      }

      startTyping({ kind: "value", key: name });

      return;
    }

    if (field.text === "") {
      setProblem("A value can't be empty here: d deletes the key");

      return;
    }

    const next = new Map(pending);

    // The value Azure has already: nothing to change for the key.
    if (inAzure(view, current.key) && azureValue(view, current.key) === field.text) next.delete(current.key);
    else next.set(current.key, field.text);

    setPending(next);
    setTyping(null);

    // A key added lands at the foot of the rows: the cursor follows it.
    if (!rows.some((entry) => entry.name === current.key)) setAt(rowsOf(view, next).length - 1);
  };

  const remove = (name: string) => {
    const next = new Map(pending);

    // A key added goes away; deleting a key deleted already undoes it.
    if (kindOf(view, pending, name) === "add" || kindOf(view, pending, name) === "remove") next.delete(name);
    else next.set(name, null);

    setPending(next);
    setAt((current) => Math.min(current, rowsOf(view, next).length - 1));
  };

  const apply = () => {
    const edit = editOf(pending);

    leave();
    setChecking(true);
    void check(edit).then((refused) => {
      setChecking(false);

      if (refused !== null) {
        setProblem(refused);

        return;
      }

      setSettled(true);
      finish.done(edit);
    });
  };

  useInput((input, key) => {
    if (settled || checking || (key.ctrl && input === "c")) return;

    if (typing !== null) {
      if (key.escape) {
        setTyping(null);
        setProblem(null);
      } else if (key.return) typed(typing);
      else {
        setField((current) => editText(current, input, key) ?? current);
        setProblem(null);
      }

      return;
    }

    setProblem(null);

    if (key.upArrow || key.downArrow) {
      setAt(wrapped(at + (key.upArrow ? -1 : 1), rows.length));
    } else if (key.return || (key.escape && !readable)) {
      // A read-only view has nothing to cancel: esc leaves it as ⏎ does.
      apply();
    } else if (key.escape) {
      leave();
      finish.cancel();
    } else if (!readable) {
      // Names only: nothing to show, add, edit or delete.
    } else if (input === "v") setShown(!shown);
    else if (input === "a") startTyping({ kind: "name" });
    else if (input === "e" && row !== undefined) startTyping({ kind: "value", key: row.name });
    else if (input === "d" && row !== undefined) remove(row.name);
  });

  if (settled) return <SettledLine view={view} pending={pending} />;

  const titleNote = `  ${plain(app)} · ${readable ? (shown ? "values shown" : "values hidden") : "names only, read-only"}`;
  const keysLine = readable ? `↑↓ move · v ${shown ? "hide" : "show"} values · a add · e edit · d delete · ⏎ apply · esc cancel · ctrl+c cancel` : "↑↓ move · ⏎ or esc leave · ctrl+c cancel";
  const typingProblem = typing?.kind === "name" && field.text.trim() !== "" ? (nameProblem(view, pending, field.text.trim()) ?? problem) : problem;
  const inFull = typing === null && row !== undefined && focusedValue !== undefined && [...focusedValue].length > valueWidth ? focusedValue : null;
  const replaced = typing === null && row !== undefined && focusedValue !== undefined && kindOf(view, pending, row.name) === "change" ? oneLine(azureValue(view, row.name)) : null;

  const noKeys = rows.length > 0 ? null : view.azure?.store === "app-settings" ? "No env keys: a adds one" : readable ? "No env keys but PORT: a adds one" : "No env keys but PORT";
  // Only a name is shown as it is typed; a value's dots stay on the line of its key.
  const typedLine = typing === null ? null : typing.kind === "name" ? `Key name ${field.text}▏` : `Value of ${plain(typing.key)} ${hiddenTyped(field.text)}▏`;
  // Under the rows, the chosen one's value whole; an edit replaces Azure's, which shows under it.
  const underRows = [{ of: "row", label: plain(row?.name ?? ""), text: inFull }, { of: "azure", label: "Azure", text: replaced }].flatMap(({ of, label, text }) => (text === null ? [] : [{ of, label, text, textWidth: columns - 6 - Math.max(width, label.length + 2) }]));

  const others =
    lineLines(`Env in Azure${titleNote}`, columns) +
    (noKeys === null ? 0 : hintLines(noKeys, columns)) +
    (readable ? lineLines(pendingLine(view, pending), columns) : lineLines(readOnlyNote, columns) + (view.valuesAction === null ? 0 : hintLines(view.valuesAction, columns))) +
    (typedLine === null ? 0 : lineLines(typedLine, columns)) +
    (typingProblem === null ? 0 : lineLines(typingProblem, columns)) +
    hintLines(typing === null ? keysLine : typingHint(typing), columns);

  const lines = rows.map(() => 1);
  const left = roomFor({ windowRows, others, rows: lines, values: underRows.map(({ text, textWidth }) => textLines(text, textWidth)) });

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>Env in Azure</Styled>
        <Dim>{titleNote}</Dim>
      </Line>
      {noKeys === null ? null : <Hints>{noKeys}</Hints>}
      <RowsInView rows={rows} lines={lines} at={at} room={left.rows}>
        {(entry, index) => {
          const on = index === at;
          const kind = kindOf(view, pending, entry.name);
          const value = values[index];

          return (
            <Text key={entry.name} wrap="truncate-end">
              <Styled hue="cyan">{on ? "  ❯ " : "    "}</Styled>
              {kind === null ? "  " : <Styled hue={marks[kind].hue}>{`${marks[kind].mark} `}</Styled>}
              {plain(entry.name).padEnd(width)}
              {!readable ? "" : value === undefined ? <Dim>{`${hiddenValue}  `}</Dim> : `${cut(value, valueWidth).padEnd(valueWidth)}  `}
              <RowNote row={entry} kind={kind} now={now} room={room - (readable ? valueWidth + 2 : 0)} />
            </Text>
          );
        }}
      </RowsInView>
      {readable ? null : (
        <>
          <Line mark="notice">{readOnlyNote}</Line>
          {view.valuesAction === null ? null : <Hints>{view.valuesAction}</Hints>}
        </>
      )}
      {readable ? <Line>{<Dim>{pendingLine(view, pending)}</Dim>}</Line> : null}
      {underRows.map(({ of, label, text, textWidth }, place) => (
        <Labelled key={of} indent={6} label={label} width={width}>
          {cutToLines(text, textWidth, left.values[place] ?? 1)}
        </Labelled>
      ))}
      {typing === null && problem !== null ? <Line mark="failed">{problem}</Line> : null}
      {typing === null ? <Hints>{keysLine}</Hints> : <TypingLine typing={typing} field={field} problem={typingProblem} />}
    </Box>
  );
}

/**
 * The Azure env view of `app`: returns the pending changes on ⏎ once
 * `check` passes them (none for a read-only view, or nothing changed);
 * esc and ctrl+c reject with `cancelled`, nothing written.
 */
export async function askEnvEdit(io: Io, app: string, view: EnvView, check: EditCheck, cancelled: Cancelled): Promise<EnvEdit> {
  return ask<EnvEdit>(io, (finish) => <EnvViewScreen app={app} view={view} check={check} finish={finish} clock={io.clock} />).catch((error: Error) => Promise.reject(error instanceof Cancelled ? cancelled : error));
}
