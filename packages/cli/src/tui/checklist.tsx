import { useState } from "react";

import { Box, Text, useInput, useWindowSize } from "ink";

import { Choose } from "./choose.tsx";
import { cut, fitted } from "./fit.ts";
import { ask, Cancelled, Dim, Hints, Labelled, Line, Styled, useCancel, wrapped } from "./look.tsx";
import { plain } from "@azine/engine";

import type { Io } from "../cli.ts";
import type { Option } from "./choose.tsx";
import type { NamedNote } from "./fit.ts";
import type { Hue } from "./look.tsx";
import type { ReactNode } from "react";

// The checklist: rows a person ticks, nothing
// ticked to start, for the env files to read and the keys to push or
// pull. Space ticks, `a` ticks all, `v` shows the highlighted row's
// values until the cursor moves, ⏎ takes the ticked rows, esc goes back
// or cancels. A value is on the screen only while its row is revealed.

/** A row's mark: `+` added, `~` differs, `!` changed in Azure, `−` gone from the files. */
type TickMark = "+" | "~" | "!" | "−";

const markHues: Record<TickMark, Hue> = { "+": "green", "~": "yellow", "!": "red", "−": "red" };

/** One value `v` shows: where it is from (a file's name, `Azure`) and the value, null when azine can't read it. */
export type Revealed = { from: string; value: string | null };

export type TickRow = {
  /** What the row is answered by: a file's or a key's name. */
  key: string;
  mark?: TickMark | undefined;
  label: string;
  /** Quiet text after the label. */
  detail?: string | undefined;
  /** A warning after the label, in the detail's column. */
  note?: string | undefined;
  /** Who wrote a key changed in Azure, as the note: the name is cut first to fit. */
  written?: NamedNote | undefined;
  /** The values `v` shows under the row; none when the row has nothing to show. */
  reveal?: Revealed[] | undefined;
  /** A row that can't be ticked, shown with this mark in place of the ticked and unticked ones (the Apps question's ✗ for a workspace's package). */
  locked?: string | undefined;
};

export type TickQuestion = {
  title: string;
  subtitle?: string | undefined;
  /** Between the title and the rows: what the marks mean. */
  about?: ReactNode;
  rows: TickRow[];
  /** What ⏎ does, for the keys line: `deploy`, `push`. */
  confirm: string;
  /** What esc does, for the keys line: `back`, `cancel`; null when it does nothing. */
  escape: string | null;
  /**
   * Asked in place of the rows when ⏎ finds nothing ticked, starting on
   * `back`, which shows the rows again as they were, as esc does; `none` takes no row.
   * Without it, ⏎ takes no row at once.
   */
  noneTicked?: NoneTicked | undefined;
  /** The rows ticked to start with (none when absent). */
  ticked?: string[] | undefined;
  /** The ticked and unticked marks, when not `●` and `◯` (the Apps question's `◉`). */
  marks?: { on: string; off: string } | undefined;
  /** The keys line in place of the usual one. */
  keys?: string | undefined;
  /** ⏎ with nothing ticked does nothing: at least one row is taken. */
  needsOne?: true | undefined;
  /** The row the cursor starts on (the first when absent). */
  at?: number | undefined;
  /** A key of the question's own (the Apps question's `c`): it gets the row under the cursor, the rows ticked, and the cursor. */
  extra?: { input: string; act: (row: string, ticked: string[], at: number) => void } | undefined;
  /** Runs when space ticks a row (not when it unticks one), with the rows ticked then and the cursor: the Apps question opens Change… on an Nx package's commands. */
  onTick?: ((row: string, ticked: string[], at: number) => void) | undefined;
  /** Columns of marks after each row's label (`env push`'s scopes). */
  columns?: TickColumns | undefined;
};

/**
 * Columns after the rows' labels, each headed: `ticked` holds each row's
 * ticked columns to start; a row in `editable` has its cells ticked and
 * unticked (←→ to a cell, space), any other shows its cells dim.
 */
type TickColumns = { headings: string[]; ticked: Readonly<Record<string, readonly string[]>>; editable: readonly string[] };

/** A checklist's answer: the rows ticked, and each row's ticked columns (none without columns). */
export type Ticked = { ticked: string[]; cells: Record<string, string[]> };

/** The follow-up to ⏎ with nothing ticked, for a person who didn't know space ticks a row. */
export type NoneTicked = { title: string; subtitle: string; back: Omit<Option<"back">, "value">; none: Omit<Option<"none">, "value"> };

const shownRows = 10;

/** A value as one line on the screen: its line breaks shown as `\n`, never a control character. */
export function oneLine(value: string | null): string {
  return value === null ? "(azine can't read it: a Key Vault reference)" : plain(value.replaceAll("\r", "").replaceAll("\n", "\\n"));
}

/** The rows' keys line, with `v` only when a row has values to show and `←→` only when a row has cells to tick. */
function keysLine(question: TickQuestion): string {
  const reveal = question.rows.some((row) => row.reveal !== undefined) ? " · v value" : "";
  const cells = (question.columns?.editable.length ?? 0) > 0 ? " · ←→ scope" : "";

  const escape = question.escape === null ? "" : ` · esc ${question.escape}`;

  return `↑↓ move${cells} · space tick · a all${reveal} · ⏎ ${question.confirm}${escape} · ctrl+c cancel`;
}

/** A row's ticked cells once space toggles `heading`: off when it is ticked, else on, the ticked ones kept in the columns' order (`headings`). The checklist's and the scope grid's. */
export function toggledCell<T extends string>(held: readonly T[], heading: T, headings: readonly T[]): T[] {
  return held.includes(heading) ? held.filter((entry) => entry !== heading) : headings.filter((entry) => entry === heading || held.includes(entry));
}

/** A cell's mark on a row whose cells tick: `●` ticked, `◯` not; cyan under the cursor (`here`), else green ticked and dim unticked. */
export function cellMark(on: boolean, here: boolean): ReactNode {
  const symbol = on ? "●" : "◯";

  return here ? <Styled hue="cyan">{symbol}</Styled> : on ? <Styled hue="green">{symbol}</Styled> : <Dim>{symbol}</Dim>;
}

/** A cell: its mark under the middle of its column's heading, the gap to the next column after it (the scope grid's look). */
export function columnCell(heading: string, mark: ReactNode, last: boolean): ReactNode {
  const before = Math.floor((heading.length - 1) / 2);

  return (
    <>
      {" ".repeat(before)}
      {mark}
      {last ? "" : " ".repeat(heading.length - before - 1 + 2)}
    </>
  );
}

/**
 * The checklist: `onDone` gets the ticked rows' keys, in the rows' order,
 * on ⏎ (none ticked too); `onEscape` runs on esc. The caller collapses it.
 */
export function Checklist({ question, onDone, onEscape }: { question: TickQuestion; onDone: (ticked: string[], cells: Record<string, string[]>) => void; onEscape: () => void }) {
  const { rows, columns: headed } = question;
  const [at, setAt] = useState(Math.min(Math.max(0, question.at ?? 0), Math.max(0, rows.length - 1)));
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set(question.ticked ?? []));
  const marks = question.marks ?? { on: "●", off: "◯" };
  const [revealed, setRevealed] = useState<number | null>(null);
  // ⏎ with nothing ticked, asking the question's noneTicked follow-up: the rows keep their state underneath.
  const [following, setFollowing] = useState(false);
  // Each row's ticked columns, and the cell under the cursor: null on the row's own tick.
  const [cells, setCells] = useState<Record<string, string[]>>(Object.fromEntries(Object.entries(headed?.ticked ?? {}).map(([row, on]) => [row, [...on]])));
  const [cell, setCell] = useState<number | null>(null);
  const editable = (index: number) => headed !== undefined && headed.editable.includes(rows[index]?.key ?? "");
  // A mark's room on every row once any row has one, so the columns line up.
  const marked = headed !== undefined && rows.some((row) => row.mark !== undefined);
  // With columns, the labels leave room for the headings to start where the scope grid's do.
  const width = Math.max(headed === undefined ? 0 : 11, ...rows.map((row) => plain(row.label).length)) + 2;
  const { columns } = useWindowSize();

  useInput((input, key) => {
    // Any move hides a revealed value; onto a row without cells to tick, the cursor goes to the row's own tick.
    const move = (next: number) => {
      setAt(next);
      setRevealed(null);

      if (!editable(next)) setCell(null);
    };

    // ←→ go round the row's own tick and its cells.
    const across = (step: number) => {
      const position = wrapped((cell === null ? 0 : cell + 1) + step, (headed?.headings.length ?? 0) + 1);

      setCell(position === 0 ? null : position - 1);
    };

    // However the checklist ends (⏎, esc, ctrl+c), its last frame stays in the scrollback: never with a value on it.
    if (key.return || key.escape || (key.ctrl && input === "c")) setRevealed(null);

    if (key.upArrow) move(wrapped(at - 1, rows.length));
    else if (key.downArrow) move(wrapped(at + 1, rows.length));
    else if (key.return) {
      if (ticked.size === 0 && question.needsOne === true) return;

      if (ticked.size === 0 && question.noneTicked !== undefined) setFollowing(true);
      else onDone(rows.flatMap((row) => (ticked.has(row.key) ? [row.key] : [])), cells);
    }
    else if (key.escape) onEscape();
    else if ((key.leftArrow || key.rightArrow) && editable(at)) across(key.leftArrow ? -1 : 1);
    else if (input === " " && cell !== null && headed !== undefined && editable(at)) {
      const row = rows[at];
      const heading = headed.headings[cell];

      if (row === undefined || heading === undefined) return;

      const held = cells[row.key] ?? [];
      setCells({ ...cells, [row.key]: toggledCell(held, heading, headed.headings) });
    } else if (input === " ") {
      const row = rows[at];

      if (row === undefined || row.locked !== undefined) return;

      const next = new Set(ticked);
      const ticking = !next.has(row.key);

      if (ticking) next.add(row.key);
      else next.delete(row.key);

      setTicked(next);

      if (ticking) question.onTick?.(row.key, rows.flatMap((entry) => (next.has(entry.key) ? [entry.key] : [])), at);
    } else if (input === "a") {
      // `a` ticks every row but a locked one; with every such row ticked, it unticks them.
      const open = rows.filter((row) => row.locked === undefined);

      setTicked((current) => (open.every((row) => current.has(row.key)) ? new Set() : new Set(open.map((row) => row.key))));
    } else if (input === "v" && rows[at]?.reveal !== undefined) setRevealed(revealed === at ? null : at);
    else if (question.extra !== undefined && input === question.extra.input) {
      const row = rows[at];

      if (row !== undefined) question.extra.act(row.key, rows.flatMap((entry) => (ticked.has(entry.key) ? [entry.key] : [])), at);
    }
  }, { isActive: !following });

  if (following && question.noneTicked !== undefined) {
    const { title, subtitle, back, none } = question.noneTicked;

    return (
      <Choose<"back" | "none">
        question={{ title, subtitle, options: [{ value: "back", ...back }, { value: "none", ...none }], start: 0, escape: { value: "back", label: "back" }, answered: () => null }}
        // ctrl+c is the screen's around the checklist.
        finish={{ done: (answer) => (answer === "back" ? setFollowing(false) : onDone([], cells)), cancel: () => undefined }}
      />
    );
  }

  const start = Math.max(0, Math.min(at - Math.floor(shownRows / 2), rows.length - shownRows));
  const shown = rows.slice(start, start + shownRows);
  const values = revealed === null ? undefined : rows[revealed]?.reveal;
  const fromWidth = Math.max(0, ...(values ?? []).map((value) => value.from.length)) + 2;

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{question.title}</Styled>
        {question.subtitle === undefined ? "" : <Dim>{`  ${question.subtitle}`}</Dim>}
      </Line>
      {question.about ?? null}
      {headed === undefined ? null : <Text wrap="truncate-end">{`${" ".repeat("  ❯ ◯ ".length + (marked ? 2 : 0) + width)}${headed.headings.join("  ")}`}</Text>}
      {start > 0 ? <Hints>{`${start} more above`}</Hints> : null}
      {shown.map((row, index) => {
        const on = start + index === at;
        // The row's text goes in the room the terminal leaves it, one column spare: a row never wraps.
        const indent = "  ❯ ◯ ".length + (row.mark === undefined && !marked ? 0 : 2);
        const room = columns - 1 - indent - width - (headed === undefined ? 0 : headed.headings.join("  ").length + 2);
        const texted = row.detail !== undefined || row.note !== undefined || row.written !== undefined;
        // Where the columns leave the text too little room (a narrow terminal), it goes on the line below, under the label.
        const below = headed !== undefined && texted && room < belowUnder;

        return (
          <Box key={row.key} flexDirection="column">
            <Text wrap="truncate-end">
              <Styled hue="cyan">{on ? "  ❯ " : "    "}</Styled>
              {row.locked !== undefined ? <Styled hue="red">{`${row.locked} `}</Styled> : ticked.has(row.key) ? <Styled hue="green">{`${marks.on} `}</Styled> : <Dim>{`${marks.off} `}</Dim>}
              {row.mark === undefined ? "" : <Styled hue={markHues[row.mark]}>{`${row.mark} `}</Styled>}
              {/* The row under ❯ shows by the ❯ alone (no underline); ticked rows by their ●. */}
              {row.mark === undefined && marked ? "  " : ""}
              {plain(row.label)}
              {"".padEnd(width - plain(row.label).length)}
              {headed === undefined ? null : <Cells columns={headed} row={row.key} ticked={cells[row.key] ?? []} editable={headed.editable.includes(row.key)} cursor={on ? cell : null} />}
              {headed !== undefined && texted && !below ? "  " : ""}
              {below ? null : <RowText row={row} room={room} />}
            </Text>
            {below ? (
              <Text wrap="truncate-end">
                {" ".repeat(indent)}
                <RowText row={row} room={columns - 1 - indent} />
              </Text>
            ) : null}
            {on && values !== undefined
              ? values.map((value) => (
                  <Labelled key={value.from} indent={10} label={plain(value.from)} width={fromWidth}>
                    {oneLine(value.value)}
                  </Labelled>
                ))
              : null}
          </Box>
        );
      })}
      {start + shown.length < rows.length ? <Hints>{`${rows.length - start - shown.length} more below`}</Hints> : null}
      <Hints>{question.keys ?? keysLine(question)}</Hints>
    </Box>
  );
}

/** The room under which a row's text leaves the scope columns' line for the line below: `written by a… 16 min ago` with a letter of the name. */
const belowUnder = 24;

/** A row's cells: ticked green and unticked dim on a row whose cells tick, the one under the cursor cyan; all dim on any other row. */
function Cells({ columns, row, ticked, editable, cursor }: { columns: TickColumns; row: string; ticked: string[]; editable: boolean; cursor: number | null }) {
  return (
    <>
      {columns.headings.map((heading, index) => {
        const on = ticked.includes(heading);
        const mark = editable ? cellMark(on, cursor === index) : <Dim>{on ? "●" : "◯"}</Dim>;

        return <Text key={`${row}-${heading}`}>{columnCell(heading, mark, index === columns.headings.length - 1)}</Text>;
      })}
    </>
  );
}

/** A row's detail, or its note in yellow, in the one column after the labels, cut to `room`. */
function RowText({ row, room }: { row: TickRow; room: number }) {
  if (row.written !== undefined) return <Styled hue="yellow">{fitted({ ...row.written, name: plain(row.written.name) }, room)}</Styled>;

  if (row.note !== undefined) return <Styled hue="yellow">{cut(plain(row.note), room)}</Styled>;

  return <Dim>{cut(plain(row.detail ?? ""), room)}</Dim>;
}

/** A checklist on its own screen, collapsing to `answered`'s line. */
function TickScreen({ question, answered, done, escape, cancel }: { question: TickQuestion; answered: (answer: Ticked) => ReactNode; done: (answer: Ticked) => void; escape: () => void; cancel: () => void }) {
  const [answer, setAnswer] = useState<Ticked | null>(null);

  useCancel(cancel);

  if (answer !== null) return <Box flexDirection="column">{answered(answer)}</Box>;

  return (
    <Checklist
      question={question}
      onDone={(ticked, cells) => {
        setAnswer({ ticked, cells });
        done({ ticked, cells });
      }}
      onEscape={escape}
    />
  );
}

/**
 * Asks a checklist; returns the ticked rows' keys (none ticked: empty).
 * ctrl+c rejects with `cancelled`; so does esc, unless the question's
 * `escape` is null (a question with nothing to go back to).
 */
export async function tick(io: Io, question: TickQuestion, answered: (ticked: string[]) => ReactNode, cancelled: Cancelled): Promise<string[]> {
  return (await tickCells(io, question, (answer) => answered(answer.ticked), cancelled)).ticked;
}

/** `tick` for a checklist with columns: the rows ticked and each row's ticked columns. */
export async function tickCells(io: Io, question: TickQuestion, answered: (answer: Ticked) => ReactNode, cancelled: Cancelled): Promise<Ticked> {
  return ask<Ticked>(io, (finish) => <TickScreen question={question} answered={answered} done={finish.done} escape={question.escape === null ? () => undefined : finish.cancel} cancel={finish.cancel} />).catch((error: Error) =>
    Promise.reject(error instanceof Cancelled ? cancelled : error),
  );
}
