// A row's text cut to the room the terminal leaves it, so a row never
// wraps: `…` marks the cut, and a note naming who wrote a
// key loses the name before it loses when.

import { ago } from "./time.ts";

/** `text` cut to `width` characters, with `…` where it was cut. */
export function cut(text: string, width: number): string {
  const characters = [...text];

  if (width <= 0) return "";

  return characters.length > width ? `${characters.slice(0, width - 1).join("")}…` : text;
}

/** A note with a name in it, `written by <name> 16 min ago`: the name is what gives way first. */
export type NamedNote = { before: string; name: string; after: string };

/** `written by <name> 16 min ago`: who last wrote a key, and when, as of `now`. */
export function writtenNote(name: string, at: string, now: number): NamedNote {
  return { before: "written by ", name, after: ` ${ago(at, now)}` };
}

/** `note` in `room` characters: its name cut first, down to a letter and `…`; then the note itself. */
export function fitted(note: NamedNote, room: number): string {
  const { before, name, after } = note;
  const nameRoom = room - [...before].length - [...after].length;

  return nameRoom >= 2 ? `${before}${cut(name, nameRoom)}${after}` : cut(`${before}…${after}`, room);
}

/** A picker row's text, column by column: a name, quiet detail, a tag, a note at the end. */
export type RowText = { label: string; detail?: string | undefined; tag?: string | undefined; note?: string | undefined };

/** The picker's column widths, each with the two spaces after it: the same for every row, so the list doesn't shift. */
export type RowWidths = { label: number; detail: number; tag: number };

/** A row's columns as shown, padded where something follows them. */
export type FittedRow = { label: string; detail: string; tag: string; note: string };

const columnOrder = ["label", "detail", "tag", "note"] as const;

/**
 * `row` in `room` characters (the note
 * gives way first, then the detail). A row that fits keeps the list's
 * columns. One that doesn't keeps its label in the labels' column and drops
 * the other columns' padding, down to two spaces between them, before it
 * cuts a letter; then it gives way from its end: the note, then the tag
 * (where a row has no note, the tag is its note), then the detail, the label
 * last; each cut down to a letter and `…`, then gone.
 */
export function fittedRow(row: RowText, widths: RowWidths, room: number): FittedRow {
  const length = (text: string) => [...text].length;
  const text = { label: row.label, detail: row.detail ?? "", tag: row.tag ?? "", note: row.note ?? "" };
  const last = columnOrder.findLastIndex((column) => text[column] !== "");
  // Each column with its padding, where another column follows it.
  const padded = (column: "label" | "detail" | "tag") => (columnOrder.indexOf(column) < last ? text[column] + " ".repeat(Math.max(0, widths[column] - length(text[column]))) : text[column]);
  const aligned: FittedRow = { label: padded("label"), detail: padded("detail"), tag: padded("tag"), note: text.note };

  if (length(columnOrder.map((column) => aligned[column]).join("")) <= room) return aligned;

  const shown: FittedRow = { label: "", detail: "", tag: "", note: "" };
  const kept = columnOrder.filter((column) => text[column] !== "");
  // A column whole before another: the label in the labels' column, the others two spaces from the next.
  const whole = (column: (typeof columnOrder)[number]) => (column === "label" ? aligned.label : `${text[column]}  `);

  for (let index = kept.length - 1; index > 0; index--) {
    const column = kept[index] ?? "label";
    const before = kept.slice(0, index);
    const left = room - length(before.map(whole).join(""));

    if (left >= 2) {
      // This column ends the row, cut to what's left (or whole, where it fits).
      for (const earlier of before) shown[earlier] = whole(earlier);

      shown[column] = cut(text[column], left);

      return shown;
    }
  }

  return { ...shown, label: cut(text.label, room) };
}

/** `text` in lines of at most `width` characters, broken after a space where one falls in the line's last third: a reason that must be read whole. */
export function linesOf(text: string, width: number): string[] {
  const lines: string[] = [];
  let rest = [...text.trim()];

  while (rest.length > width && width > 0) {
    const space = rest.slice(0, width + 1).lastIndexOf(" ");
    const at = space >= Math.floor((width * 2) / 3) ? space : width;

    lines.push(rest.slice(0, at).join("").trimEnd());
    rest = [...rest.slice(at).join("").trimStart()];
  }

  return [...lines, rest.join("")];
}

/** A folder from the Project's root, an App's among them, as the screens show it: `/` for the root, `web/` for any other. */
export function shownPath(path: string): string {
  return path === "." ? "/" : `${path}/`;
}
