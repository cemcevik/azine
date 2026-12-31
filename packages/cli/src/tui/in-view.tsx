import { useWindowSize } from "ink";

import { Hints } from "./look.tsx";

import type { ReactNode } from "react";

// A list on a window too low for it: the rows round the chosen one show,
// `9 more above` and `12 more below` counting the rest, so the screen's title
// stays in the window. A screen adds up the lines it has besides its rows
// (`textLines`, `lineLines`, `hintLines`, as Ink lays them out) and gives
// each row's own (`RowsInView`); a value shown whole gives way too, but for
// a few of its lines (`roomFor`, `cutToLines`).

/** Characters a terminal gives two columns: East Asian wide ones and emoji. */
const wide = /[\u1100-\u115F\u2E80-\u303E\u3041-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]|\p{Emoji_Presentation}/u;

const columnsOf = (character: string) => (wide.test(character) ? 2 : 1);

/** How many lines one line of text takes in `width` columns, broken as Ink breaks it: at spaces, which stay, and inside a word only where the word is wider than the line. */
function wrappedLines(line: string, width: number): number {
  let lines = 1;
  let used = 0;

  for (const [index, word] of line.split(" ").entries()) {
    if (index > 0) {
      if (used >= width) {
        lines += 1;
        used = 0;
      }

      used += 1;
    }

    const characters = [...word].map(columnsOf);
    const length = characters.reduce((sum, each) => sum + each, 0);

    if (length > width) {
      // A word too wide for any line starts on this one, unless it takes fewer lines from the next.
      if (Math.floor((length - 1) / width) < 1 + Math.floor((length - (width - used) - 1) / width)) {
        lines += 1;
        used = 0;
      }

      for (const each of characters) {
        if (used > 0 && used + each > width) {
          lines += 1;
          used = 0;
        }

        used += each;
      }
    } else if (used > 0 && length > 0 && used + length > width) {
      lines += 1;
      used = length;
    } else used += length;
  }

  return lines;
}

/** How many lines `text` takes in `width` columns; with no column left, Ink doesn't break it. */
export function textLines(text: string, width: number): number {
  return width <= 0 ? 1 : text.split("\n").reduce((sum, line) => sum + wrappedLines(line, width), 0);
}

/** The lines of a `Line`, whose text starts after its mark. */
export function lineLines(text: string, columns: number): number {
  return textLines(text, columns - 4);
}

/** The lines of `Hints`, which goes on under itself a key at a time. */
export function hintLines(text: string, columns: number): number {
  const width = Math.max(1, columns - 6);
  const keys = text.split(" · ");
  let lines = 0;
  let used = width;

  for (const [index, key] of keys.entries()) {
    const shown = index < keys.length - 1 ? `${key} · ` : key;
    const length = [...shown].reduce((sum, character) => sum + columnsOf(character), 0);

    if (used + length > width) {
      lines += textLines(shown, width);
      used = 0;
    }

    used += length;
  }

  return lines;
}

/** `text` in `lines` lines of `width` columns, one at least: of a longer one its start, and how much more there is. */
export function cutToLines(text: string, width: number, lines: number): string {
  const most = Math.max(1, lines);

  if (textLines(text, width) <= most) return text;

  const characters = [...text];
  const upTo = (count: number) => `${characters.slice(0, count).join("")}… ${characters.length - count} more characters`;
  let fits = 0;
  let over = Math.min(characters.length, width * most);

  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2);

    if (textLines(upTo(middle), width) <= most) fits = middle;
    else over = middle;
  }

  return upTo(fits);
}

/** The lines a list keeps when a value shown whole wants the window: four rows and the two that count the rest. */
const listKeeps = 6;

/** What a window leaves a screen's list, and the most lines each value shown whole may take. */
export type Room = { rows: number; values: number[] };

/**
 * The lines the window leaves the rows and the values shown whole, `others`
 * being the screen's lines besides both. One line of the window stays free
 * over the title, as an editor's terminal may keep the running command on the
 * top one, and one under the screen, for the cursor. The values share what
 * the list can spare, a short one leaving its part to the others.
 */
export function roomFor({ windowRows, others, rows, values = [] }: { windowRows: number; others: number; rows: readonly number[]; values?: readonly number[] }): Room {
  const free = windowRows - 2 - others;
  const kept = Math.min(listKeeps, rows.reduce((sum, lines) => sum + lines, 0));
  let spare = free - kept;
  let waiting = values.length;
  const given = new Map<number, number>();

  // The shortest first, so what it leaves goes to those after it.
  for (const [index, wanted] of [...values.entries()].toSorted(([, one], [, other]) => one - other)) {
    const lines = Math.max(1, Math.min(wanted, Math.floor(spare / waiting)));

    given.set(index, lines);
    spare -= lines;
    waiting -= 1;
  }

  const shown = values.map((_, index) => given.get(index) ?? 1);

  return { rows: free - shown.reduce((sum, lines) => sum + lines, 0), values: shown };
}

/** The rows shown: from this one up to, not with, that one. */
type Shown = { from: number; to: number };

/**
 * The rows in view: every one where `room` lines hold them, else those round
 * the chosen one, the two lines that count the rest taken off; never more
 * than `most` rows, and always the chosen one.
 */
function inView(rows: readonly number[], at: number, room: number, most: number): Shown {
  const lines = ({ from, to }: Shown) => rows.slice(from, to).reduce((sum, each) => sum + each, 0);

  if (rows.length <= most && lines({ from: 0, to: rows.length }) <= room) return { from: 0, to: rows.length };

  for (let size = Math.min(most, rows.length); ; size -= 1) {
    const from = Math.max(0, Math.min(at - Math.floor(size / 2), rows.length - size));
    const shown = { from, to: from + size };

    if (size <= 1 || lines(shown) <= room - 2) return shown;
  }
}

/** A list's `rows` in `room` lines, `at` the chosen one: `lines` holds how many each takes, `children` draws one (keyed), told which row is the first shown, `most` is how many the list shows on any window. */
export function RowsInView<T>({ rows, lines, at, room, most = Infinity, children }: { rows: readonly T[]; lines: readonly number[]; at: number; room: number; most?: number; children: (row: T, index: number, first: number) => ReactNode }) {
  const { from, to } = inView(lines, at, room, most);

  return (
    <>
      {from === 0 ? null : <Hints>{`${from} more above`}</Hints>}
      {rows.slice(from, to).map((row, index) => children(row, from + index, from))}
      {to === rows.length ? null : <Hints>{`${rows.length - to} more below`}</Hints>}
    </>
  );
}

/** A list of rows of one line each under its title, with its keys line: what the window leaves the rows. */
export function useListRoom(title: string, keys: string, count: number) {
  const { columns, rows: windowRows } = useWindowSize();
  const lines = Array.from({ length: count }, () => 1);

  return { room: roomFor({ windowRows, others: lineLines(title, columns) + hintLines(keys, columns), rows: lines }).rows, lines };
}
