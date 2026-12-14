import { useState } from "react";

import { Box, Text, useInput } from "ink";

import { cellMark, columnCell, toggledCell } from "./checklist.tsx";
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

/** The headings' line, over the cells. */
function Headings({ indent, columns }: { indent: number; columns: readonly EnvScope[] }) {
  return <Text>{`${" ".repeat(indent)}${columns.map((scope) => scopeNames[scope]).join("  ")}`}</Text>;
}

/** Every column ticked, the grid's start for a new key: all three scopes, or the App's own (a job's Production and Development). */
function allScopes(keys: readonly string[], columns: readonly EnvScope[] = envScopes): KeyScopes {
  return Object.fromEntries(keys.map((key) => [key, [...columns]]));
}

/**
 * The grid: `onDone` gets each key's scopes on ⏎, `onEscape` runs on esc.
 * `confirm` names what ⏎ does (`deploy`, `push`); `columns` are the scopes
 * the App's keys can take (its Target's `keyScopes`), every scope by default;
 * `sources` names where each key's value comes from, after its cells, when
 * several env files were read (`.env.local (overrides .env)`).
 */
function ScopeGrid({ keys, sources = {}, confirm, app, columns = envScopes, onDone, onEscape }: { keys: readonly string[]; sources?: Readonly<Record<string, string>>; confirm: string; app?: string | undefined; columns?: readonly EnvScope[]; onDone: (scopes: KeyScopes) => void; onEscape: (() => void) | null }) {
  const [row, setRow] = useState(0);
  const [column, setColumn] = useState(0);
  const [scopes, setScopes] = useState<KeyScopes>(allScopes(keys, columns));
  const width = keyWidth(keys);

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

      setScopes({ ...scopes, [name]: toggledCell(scopes[name] ?? [], scope, columns) });
    }
  });

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{app === undefined ? "Where does each key apply?" : `Where does each key apply for ${plain(app)}?`}</Styled>
        <Dim>{"  all ticked; untick what a scope shouldn't get"}</Dim>
      </Line>
      <Headings indent={4 + width} columns={columns} />
      {keys.map((name, index) => (
        <Text key={name}>
          <Styled hue="cyan">{index === row ? "  ❯ " : "    "}</Styled>
          {plain(name).padEnd(width)}
          {columns.map((scope, at) => {
            const mark = cellMark((scopes[name] ?? []).includes(scope), index === row && at === column);

            return <Text key={scope}>{cell(scope, mark, at === columns.length - 1)}</Text>;
          })}
          {sources[name] === undefined ? null : <Dim>{`  ${plain(sources[name])}`}</Dim>}
        </Text>
      ))}
      <Hints>{`←→ scope · ↑↓ key · space tick · ⏎ ${confirm}${onEscape === null ? "" : " · esc back"} · ctrl+c cancel`}</Hints>
    </Box>
  );
}

/** The line a settled grid leaves: how many keys go where, so the scrollback shows the choice without a value. */
export function scopesLine(scopes: KeyScopes, app?: string, columns: readonly EnvScope[] = envScopes): ReactNode {
  const keys = Object.keys(scopes);
  const everywhere = keys.filter((key) => (scopes[key] ?? []).length === columns.length).length;
  const text = everywhere === keys.length ? `${plural(keys.length, "key")} · every scope` : `${plural(keys.length, "key")} · ${everywhere} in every scope, ${keys.length - everywhere} in some`;

  return <AnswerLine label="env scopes" value={app === undefined ? text : `${plain(app)} · ${text}`} />;
}

/** The grid on its own screen, collapsing to its line. */
function GridScreen({ keys, sources, confirm, app, columns, done, escape, cancel }: { keys: readonly string[]; sources: Readonly<Record<string, string>>; confirm: string; app: string | undefined; columns: readonly EnvScope[]; done: (scopes: KeyScopes) => void; escape: (() => void) | null; cancel: () => void }) {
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
      onDone={(scopes) => {
        setAnswer(scopes);
        done(scopes);
      }}
      onEscape={escape}
    />
  );
}

/** The grid as a question of a flow (a first deploy's): ⏎ goes on to the next question, esc back to the one before. */
export function scopesInFlow({ keys, sources, app, columns, back, done }: { keys: readonly string[]; sources: Readonly<Record<string, string>>; app: string | undefined; columns: readonly EnvScope[]; back: (() => void) | null; done: (scopes: KeyScopes) => void }): ReactNode {
  return <ScopeGrid keys={keys} sources={sources} confirm="continue" app={app} columns={columns} onDone={done} onEscape={back} />;
}

/** Asks the grid on its own; ctrl+c (and esc, when `escape` is true) rejects with `cancelled`. */
export async function askScopes(io: Io, keys: readonly string[], at: { confirm: string; escape: boolean; app?: string | undefined; columns?: readonly EnvScope[]; sources?: Readonly<Record<string, string>> }, cancelled: Cancelled): Promise<KeyScopes> {
  return ask<KeyScopes>(io, (finish) => <GridScreen keys={keys} sources={at.sources ?? {}} confirm={at.confirm} app={at.app} columns={at.columns ?? envScopes} done={finish.done} escape={at.escape ? finish.cancel : null} cancel={finish.cancel} />).catch((error: Error) =>
    Promise.reject(error instanceof Cancelled ? cancelled : error),
  );
}
