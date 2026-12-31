import { useState } from "react";

import { Box, Text, useInput, useWindowSize } from "ink";

import { cellMark, columnCell, ColumnHeadings, columnText, toggledCell } from "./checklist.tsx";
import { hintLines, lineLines, roomFor, RowsInView, textLines } from "./in-view.tsx";
import { ask, Cancelled, Dim, Hints, Line, Styled, useCancel, wrapped } from "./look.tsx";
import { AnswerLine } from "./questions.tsx";
import { envScopes, plain, plural, scopeNames } from "@azine/engine";

import type { Io } from "../cli.ts";
import type { EnvScope, KeyScopes } from "@azine/engine";
import type { ReactNode } from "react";

// The env scope columns:
// each key a row, each scope a column, every cell ticked to start. ←→
// moves between the scopes, ↑↓ between the keys, space ticks the cell
// under the cursor, ⏎ takes the grid, esc goes back.


/** The room the key names take before the first column: the headings start at column 21. */
const keyWidth = (keys: readonly string[]) => Math.max(17, ...keys.map((key) => plain(key).length + 2));

/** A cell: its mark at the middle of its column's heading, the column's gap after it. */
function cell(scope: EnvScope, mark: ReactNode, last: boolean): ReactNode {
  return columnCell(scopeNames[scope], mark, last);
}

/** What a grid or a checklist says while keys have no scope ticked: ⏎ goes on without them. */
export function leftOutLine(names: readonly string[]): string {
  return `${andList(names)} ${names.length === 1 ? "is" : "are"} left out: no scope is ticked`;
}

/** All of `parts` as a sentence lists them: `A, B and C`. */
export function sentenceList(parts: readonly string[]): string {
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}`;
}

/** The names as a sentence lists them, the first two of four or more: `A, B and 3 more`. */
export function andList(names: readonly string[]): string {
  const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names;

  return sentenceList(shown);
}

/** A grid's answer apart: the keys with a scope, and the names of those with none, which nothing is written for. */
export type SettledScopes = { scopes: KeyScopes; leftOut: string[] };

export function withoutLeftOut(scopes: Readonly<KeyScopes>): SettledScopes {
  const entries = Object.entries(scopes);

  return { scopes: Object.fromEntries(entries.filter(([, ticked]) => ticked.length > 0)), leftOut: entries.flatMap(([name, ticked]) => (ticked.length === 0 ? [name] : [])) };
}

/**
 * What a person unticked in one App's grid, by key, kept while its flow goes
 * on, so a grid gone back to shows its cells as they were left. It holds the
 * unticked scopes, not the ticked ones: a key or a column new to the grid is
 * in it nowhere, and starts ticked.
 */
export type UntickedScopes = Map<string, readonly EnvScope[]>;

/** The grid's start: every column ticked (all three scopes, or the App's own, a job's Production and Development), but for what `unticked` holds. */
function startScopes(keys: readonly string[], columns: readonly EnvScope[], unticked: UntickedScopes | undefined): KeyScopes {
  return Object.fromEntries(keys.map((key) => [key, columns.filter((scope) => unticked?.get(key)?.includes(scope) !== true)]));
}

/**
 * The grid: `onDone` gets each key's scopes on ⏎, `onEscape` runs on esc.
 * `confirm` names what ⏎ does (`deploy`, `push`); `columns` are the scopes
 * the App's keys can take (its Target's `keyScopes`), every scope by default;
 * a key with no scope ticked is left out, with a line saying so, and `onDone`
 * gets it with none;
 * `sources` names where each key's value comes from, after its cells, when
 * several env files were read (`.env.local (overrides .env)`);
 * `unticked` is where the grid starts from and keeps what is unticked in it.
 */
function ScopeGrid({ keys, sources = {}, confirm, app, columns = envScopes, unticked, onDone, onEscape }: { keys: readonly string[]; sources?: Readonly<Record<string, string>>; confirm: string; app?: string | undefined; columns?: readonly EnvScope[]; unticked?: UntickedScopes | undefined; onDone: (scopes: KeyScopes) => void; onEscape: (() => void) | null }) {
  const [row, setRow] = useState(0);
  const [column, setColumn] = useState(0);
  const [scopes, setScopes] = useState<KeyScopes>(startScopes(keys, columns, unticked));
  const { leftOut } = withoutLeftOut(scopes);
  const width = keyWidth(keys);
  const { columns: windowColumns, rows: windowRows } = useWindowSize();
  const title = app === undefined ? "Where does each key apply?" : `Where does each key apply for ${plain(app)}?`;
  const subtitle = "  all ticked; untick what a scope shouldn't get";
  const headings = columns.map((scope) => scopeNames[scope]);
  const leftOutText = leftOut.length === 0 ? null : plain(leftOutLine(leftOut));
  const keysShown = `←→ scope · ↑↓ key · space tick · ⏎ ${confirm}${onEscape === null ? "" : " · esc back"} · ctrl+c cancel`;
  const sourceOf = (name: string) => (sources[name] === undefined ? "" : `  ${plain(sources[name])}`);
  // Each row's own lines: where a source takes it past the terminal's edge, it goes on below.
  const lines = keys.map((name) => textLines(`    ${plain(name).padEnd(width)}${headings.map((heading, at) => columnText(heading, "●", at === headings.length - 1)).join("")}${sourceOf(name)}`, windowColumns));

  const others =
    lineLines(title + subtitle, windowColumns) +
    textLines(" ".repeat(4 + width) + headings.join("  "), windowColumns) +
    (leftOutText === null ? 0 : lineLines(leftOutText, windowColumns)) +
    hintLines(keysShown, windowColumns);

  useInput((input, key) => {
    if (key.upArrow) setRow(wrapped(row - 1, keys.length));
    else if (key.downArrow) setRow(wrapped(row + 1, keys.length));
    else if (key.leftArrow) setColumn(wrapped(column - 1, columns.length));
    else if (key.rightArrow) setColumn(wrapped(column + 1, columns.length));
    else if (key.return) onDone(scopes);
    else if (key.escape) onEscape?.();
    else if (input === " ") {
      const name = keys[row];
      const scope = columns[column];

      if (name === undefined || scope === undefined) return;

      const ticked = toggledCell(scopes[name] ?? [], scope, columns);

      // A scope with no column now (Previews turned off since) stays as it was left.
      unticked?.set(name, envScopes.filter((entry) => (columns.includes(entry) ? !ticked.includes(entry) : unticked.get(name)?.includes(entry) === true)));
      setScopes({ ...scopes, [name]: ticked });
    }
  });

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{title}</Styled>
        <Dim>{subtitle}</Dim>
      </Line>
      <Text>
        {" ".repeat(4 + width)}
        <ColumnHeadings headings={headings} chosen={column} />
      </Text>
      <RowsInView rows={keys} lines={lines} at={row} room={roomFor({ windowRows, others, rows: lines }).rows}>
        {(name, index) => (
          <Text key={name}>
            <Styled hue="cyan">{index === row ? "  ❯ " : "    "}</Styled>
            {plain(name).padEnd(width)}
            {columns.map((scope, at) => {
              const mark = cellMark((scopes[name] ?? []).includes(scope), index === row && at === column);

              return <Text key={scope}>{cell(scope, mark, at === columns.length - 1)}</Text>;
            })}
            <Dim>{sourceOf(name)}</Dim>
          </Text>
        )}
      </RowsInView>
      {leftOutText === null ? null : <Line mark="notice">{leftOutText}</Line>}
      <Hints>{keysShown}</Hints>
    </Box>
  );
}

/** The line a settled grid leaves: how many keys go where, and which are left out, so the scrollback shows the choice without a value. */
export function scopesLine(scopes: KeyScopes, app?: string, columns: readonly EnvScope[] = envScopes): ReactNode {
  const { scopes: ticked, leftOut } = withoutLeftOut(scopes);
  const keys = Object.values(ticked);
  const everywhere = keys.filter((entry) => entry.length === columns.length).length;
  const where = everywhere === keys.length ? "every scope" : `${everywhere} in every scope, ${keys.length - everywhere} in some`;
  const text = [...(keys.length === 0 ? [] : [`${plural(keys.length, "key")} · ${where}`]), ...(leftOut.length === 0 ? [] : [`${plain(andList(leftOut))} left out`])].join(" · ");

  return <AnswerLine label="env scopes" value={app === undefined ? text : `${plain(app)} · ${text}`} />;
}

/** The grid on its own screen, collapsing to its line. */
function GridScreen({ keys, sources, confirm, app, columns, unticked, done, escape, cancel }: { keys: readonly string[]; sources: Readonly<Record<string, string>>; confirm: string; app: string | undefined; columns: readonly EnvScope[]; unticked: UntickedScopes | undefined; done: (scopes: KeyScopes) => void; escape: (() => void) | null; cancel: () => void }) {
  const [answer, setAnswer] = useState<KeyScopes | null>(null);

  useCancel(cancel);

  if (answer !== null) return <Box flexDirection="column">{scopesLine(answer, app, columns)}</Box>;

  return (
    <ScopeGrid
      keys={keys}
      sources={sources}
      confirm={confirm}
      app={app}
      columns={columns}
      unticked={unticked}
      onDone={(scopes) => {
        setAnswer(scopes);
        done(scopes);
      }}
      onEscape={escape}
    />
  );
}

/** The grid as a question of a flow (a first deploy's): ⏎ goes on to the next question, esc back to the one before. */
export function scopesInFlow({ keys, sources, app, columns, unticked, back, done }: { keys: readonly string[]; sources: Readonly<Record<string, string>>; app: string | undefined; columns: readonly EnvScope[]; unticked: UntickedScopes; back: (() => void) | null; done: (scopes: KeyScopes) => void }): ReactNode {
  return <ScopeGrid keys={keys} sources={sources} confirm="continue" app={app} columns={columns} unticked={unticked} onDone={done} onEscape={back} />;
}

/** Asks the grid on its own; ctrl+c (and esc, when `escape` is true) rejects with `cancelled`. */
export async function askScopes(io: Io, keys: readonly string[], at: { confirm: string; escape: boolean; app?: string | undefined; columns?: readonly EnvScope[]; sources?: Readonly<Record<string, string>>; unticked?: UntickedScopes }, cancelled: Cancelled): Promise<KeyScopes> {
  return ask<KeyScopes>(io, (finish) => <GridScreen keys={keys} sources={at.sources ?? {}} confirm={at.confirm} app={at.app} columns={at.columns ?? envScopes} unticked={at.unticked} done={finish.done} escape={at.escape ? finish.cancel : null} cancel={finish.cancel} />).catch((error: Error) =>
    Promise.reject(error instanceof Cancelled ? cancelled : error),
  );
}
