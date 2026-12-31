import { Fragment, useState } from "react";

import { AzineError, conventionProblem, conventionRows, conventionsProblem, exampleOf, namedAfterApp, namedForEach, namingKinds, oneStageOnly, placeholdersOf, plain, plural, previewsFollow, tagOn, tagValueProblem, withStageConvention } from "@azine/engine";
import { Box, Text, useInput, useWindowSize } from "ink";

import { Choose } from "./tui/choose.tsx";
import { cut, linesOf } from "./tui/fit.ts";
import { namingLabels } from "./tui/kinds.ts";
import { askOnWholeWindow, cellColours, CellColoursContext, Dim, editText, Filled, FitRow, Hints, KeyLines, Line, printLines, replacedText, Styled, TypedCell, useCancel, wrapped } from "./tui/look.tsx";

import type { ConventionRow, ConventionSaid, NamingConventions, NamingKind, ProjectTags, TagValues } from "@azine/engine";
import type { Io } from "./cli.ts";
import type { Finish, TextField } from "./tui/look.tsx";

// `azine defaults` at a terminal: a grid, as the env scopes' is. A row for
// each kind of resource, with its naming convention for production, the one
// for Previews and a name it gives, then one for each tag value this machine
// remembers. The arrows choose a cell, ⏎ edits it where it stands. While a
// person types, only that cell and the row's example change; ⏎ checks and
// saves it, so leaving loses nothing.

/** What the screen shows and changes: this machine's naming conventions and remembered tag values. */
export type DefaultsHere = { names: NamingConventions; tags: ProjectTags };

/** The Stage a column of names or values is for. */
type Side = "production" | "preview";

/** A change a person makes on the screen; `text` undefined, or a tag's values null, for one that goes. */
export type DefaultsChange = { kind: NamingKind; stage: Side; text: string | undefined } | { every: "reset" } | { tag: string; values: TagValues | null };

/** Saves a change and gives what this machine has then; rejects with an AzineError for one it can't save, having changed nothing. */
type Save = (change: DefaultsChange) => Promise<DefaultsHere>;

/** A kind's lines in a printed list: its convention, and the Previews' under it when they have their own. */
export function conventionLines({ production, preview }: ConventionRow): { label: string | null; said: ConventionSaid }[] {
  return [...(production === null ? [] : [{ label: null, said: production }]), ...(preview === null ? [] : [{ label: production === null ? null : "Previews", said: preview }])];
}

export const exampleLine = `Examples: the Project ${exampleOf.project}, its App ${exampleOf.app}, the branch ${exampleOf.branch}, the region ${exampleOf.region}`;

/** The column of the kinds' names. */
export const labelWidth = Math.max(...namingKinds.map((kind) => namingLabels[kind].length)) + 2;

type Row = { convention: ConventionRow } | { tag: string };

/** A value being edited. `refused`: why azine didn't save it, said until the next ⏎ so the rows stay still while it is corrected. */
type Editing = { side: Side; field: TextField; refused: string | null };

/** The last thing done, under the rows; a change that failed, under the chosen row. */
type Said = { ok: boolean; text: string };

/** Why a kind can't have `text` on this Stage beside the other conventions, or null. */
function conventionTrouble(names: NamingConventions, kind: NamingKind, side: Side, text: string): string | null {
  if (side === "production" && previewsFollow(names, kind)) {
    const alone = conventionProblem(kind, { production: text });
    const both = conventionProblem(kind, text);

    // Fine on production, but what Previews would get from it isn't.
    if (alone === null && both !== null) return `${both}; change the one for Previews first`;
  }

  const found = conventionsProblem(withStageConvention(names, kind, side, text), (each) => namingLabels[each]);

  return found === null || found.kind === kind ? (found?.problem ?? null) : `${namingLabels[found.kind]}: ${found.problem}`;
}

/** The name a text gives as a kind's convention on a Stage, one azine can't use among them. */
function exampleWith(names: NamingConventions, kind: NamingKind, side: Side, text: string): string {
  return conventionRows(withStageConvention(names, kind, side, text)).find((row) => row.kind === kind)?.[side]?.example ?? "";
}

/** What a kind's cell shows: its convention on the Stage, or why it has none. */
const cellText = (row: ConventionRow, side: Side) => row[side]?.convention ?? oneStageOnly[row.kind]?.cell ?? "";

/** Whether a tag's Previews take production's value: nobody gave them another. */
function tagFollows(tags: ProjectTags, name: string): boolean {
  const [production, preview] = [tagOn(tags, name, "production"), tagOn(tags, name, "preview")];

  return production !== undefined && (preview === undefined || preview === production);
}

/** A tag's values once `text` is the one on the Stage; Previews that have none of their own follow production's. */
function tagValuesWith(tags: ProjectTags, name: string, side: Side, text: string): TagValues {
  const [production, preview] = [tagOn(tags, name, "production"), tagOn(tags, name, "preview")];

  if (side === "preview") return { ...(production !== undefined && { production }), preview: text };

  return { production: text, preview: preview === undefined || tagFollows(tags, name) ? text : preview };
}

/** A kind's convention as one text: `net-{name}`, with the Previews' own where they have one. */
function conventionText({ kind, production, preview }: ConventionRow, names: NamingConventions): string {
  if (production === null) return preview?.convention ?? "";

  return preview === null || previewsFollow(names, kind) ? production.convention : `${production.convention} · Previews: ${preview.convention}`;
}

/** A remembered tag's value as one text: `prod`, with the Previews' where they have another. */
function tagText(tags: ProjectTags, name: string): string {
  const [production, preview] = [tagOn(tags, name, "production"), tagOn(tags, name, "preview")];

  if (production === undefined) return `Previews: ${preview ?? ""}`;

  return preview === undefined || preview === production ? production : `${production} · Previews: ${preview}`;
}

/** What was changed since the screen opened, a line each. */
function changesSince(before: DefaultsHere, now: DefaultsHere): string[] {
  const old = conventionRows(before.names);

  const conventions = conventionRows(now.names).flatMap((row, index) => {
    const was = old[index];
    const text = conventionText(row, now.names);

    return was !== undefined && conventionText(was, before.names) === text ? [] : [`~ ${namingLabels[row.kind]}  ${text}${row.changed ? "" : ", azine's default"}`];
  });

  const tags = [...new Set([...Object.keys(before.tags), ...Object.keys(now.tags)])].flatMap((name) => {
    if (!Object.hasOwn(now.tags, name)) return [`− ${plain(name)}  forgotten`];

    const text = tagText(now.tags, name);

    return Object.hasOwn(before.tags, name) && tagText(before.tags, name) === text ? [] : [`~ ${plain(name)}  ${plain(text)}`];
  });

  return [...conventions, ...tags];
}

/** The title's quiet half. */
const titleNote = (own: number) => `  naming conventions, ${own === 0 ? "none changed" : `${own} changed, marked •`}`;

/** The columns before a row's name: the arrow, then `•` on a kind with a convention of the person's own. */
const margin = 6;

/** What a cell takes besides its text: a column on each side, filled with it under the cursor. */
const cellSides = 2;

/** How a table is laid out: its columns' widths, and which it has room for. Only what is saved decides them, so nothing moves while a person types. */
type Layout = {
  label: number;
  production: number;
  preview: number;
  /** The example's column; 0 where the terminal has no room for it, and it stands under the rows. */
  example: number;
  /** The Stages with a column: both, or the chosen one on a narrow terminal. */
  sides: readonly Side[];
};

const bothSides: readonly Side[] = ["production", "preview"];

const widest = (texts: readonly string[]) => Math.max(0, ...texts.map((text) => text.length));

const headings: Record<Side, string> = { production: "Production", preview: "Previews" };

/** The two Stages' columns, how wide each is. */
type Widths = Record<Side, number>;

/** Room for the two Stages' columns: what each wants, or, where that is too much, what the other leaves it, about half; Previews' no less than `leastPreview`. */
function shared(room: number, production: number, preview: number, leastPreview = 0): Widths {
  const first = Math.min(production, Math.max(Math.ceil(room / 2), room - preview), room - leastPreview);

  return { production: first, preview: Math.min(preview, room - first) };
}

/** An example's column is no narrower than this: `web-fix-cart-1a2b`. */
const leastExample = 17;

/** Production's column takes room left over up to this width, so a longer convention can be typed in view. */
const roomyCell = 32;

/** The names' column on the screen: a cell after it brings a space of its own. */
const nameWidth = labelWidth - 1;

/** The kinds' columns in `columns`: the longest conventions and examples are cut first, then the example's column goes, then the Stage that isn't chosen. */
function conventionLayout(rows: readonly ConventionRow[], columns: number, side: Side): Layout {
  const wanted = (each: Side) => Math.max(headings[each].length, widest(rows.map((row) => cellText(row, each))));
  const [production, preview] = [wanted("production"), wanted("preview")];
  const examples = widest(rows.flatMap((row) => bothSides.map((each) => row[each]?.example ?? "")));
  // Why a kind has no name is always read whole, each in its own Stage's column.
  const least = (each: Side) => widest(rows.flatMap((row) => (row[each] === null ? [cellText(row, each)] : [])));
  const leastPreview = least("preview");
  const leastCells = least("production") + leastPreview;
  const left = columns - 1 - margin - nameWidth;
  const room = left - 2 * cellSides;
  const besideExample = room - 1;

  if (besideExample >= leastCells + leastExample) {
    const example = Math.min(examples, Math.max(leastExample, besideExample - production - preview));
    const cells = shared(besideExample - example, production, preview, leastPreview);
    const spare = besideExample - example - cells.production - cells.preview;

    return { label: nameWidth, production: Math.max(cells.production, Math.min(cells.production + spare, roomyCell)), preview: cells.preview, example, sides: bothSides };
  }

  if (room >= leastCells) return { label: nameWidth, ...shared(room, production, preview, leastPreview), example: 0, sides: bothSides };

  const alone = left - cellSides;

  return { label: nameWidth, production: Math.min(production, alone), preview: Math.min(preview, alone), example: 0, sides: [side] };
}

/** The tags' columns, under the kinds' where there is room: a value takes what the other leaves it. */
function tagLayout(tags: ProjectTags, columns: number, side: Side, above: Layout): Layout {
  const names = Object.keys(tags);
  const label = Math.min(Math.max(nameWidth, widest(names.map(plain)) + 2), Math.floor(columns / 2));
  const left = columns - 1 - margin - label;
  const wanted = (each: Side) => Math.max(above[each], widest(names.map((name) => plain(tagOn(tags, name, each) ?? ""))));

  // Too narrow for two values anyone could tell apart: the chosen Stage's alone.
  if (left < 40) return { label, production: left - cellSides, preview: left - cellSides, example: 0, sides: [side] };

  return { label, ...shared(left - 2 * cellSides, wanted("production"), wanted("preview")), example: 0, sides: bothSides };
}

/** A value in its column: a filled block under the cursor, quiet where there is nothing to choose, a line being typed as it is typed. */
function Cell({ text, width, on, quiet, field }: { text: string; width: number; on: boolean; quiet: boolean; field?: TextField | undefined }) {
  const shown = cut(text, width).padEnd(width);

  if (on) return <Filled>{field === undefined ? shown : <TypedCell field={field} width={width} />}</Filled>;

  return (
    <>
      {" "}
      {quiet ? <Dim>{shown}</Dim> : shown}
      {" "}
    </>
  );
}

/** A table's headings, over its columns. */
function Headings({ first, layout }: { first: string; layout: Layout }) {
  return (
    <FitRow>
      <Dim>{`${" ".repeat(margin)}${first.padEnd(layout.label)}${layout.sides.map((side) => ` ${headings[side].padEnd(layout[side] + 1)}`).join("")}${layout.example === 0 ? "" : " Example"}`.trimEnd()}</Dim>
    </FitRow>
  );
}

/** A line of the list: a row by its place, or what stands between the two tables, a blank line and the tags' headings. */
type ListLine = { row: number } | { between: "space" | "tags" };

/** Fewer rows than this are no list: a terminal lower than that scrolls. */
const fewestRows = 4;

/** So few lines leave out the blank one between the tables. */
const lowList = 8;

/** The part of the list in view, and how many rows are out of sight above it and below it. */
type InView = { shown: readonly ListLine[]; above: number; below: number };

/**
 * The part of the list that `room` lines hold, round the chosen row, less
 * the line over it and the one under it that say what is out of sight there.
 * The chosen row always has two more lines under it where there are any, so
 * the tags' headings come into view before the last kind is reached.
 * `taken` lines go to what is said under the chosen row: off the list's end,
 * so the rows above it stay where they are.
 */
function linesInRoom(every: readonly ListLine[], at: number, room: number, taken: number): InView {
  if (every.length + taken <= room) return { shown: every, above: 0, below: 0 };

  const middle = Math.max(fewestRows, room - 2);
  const lines = middle < lowList ? every.filter((line) => !("between" in line && line.between === "space")) : every;
  const chosen = lines.findIndex((line) => "row" in line && line.row === at);
  let [from, size] = [0, lines.length];

  if (lines.length > room) {
    // With one end of the list in view, its line goes to one more row.
    const atEnd = Math.max(fewestRows, room - 1);

    from = Math.max(0, chosen - Math.min(Math.floor(middle / 2), middle - 3));
    size = middle;

    if (from <= 1) [from, size] = [0, atEnd];
    else if (from + middle >= lines.length - 1) [from, size] = [lines.length - atEnd, atEnd];
  }

  if (taken > 0) {
    const left = room - 1 - taken;
    const least = Math.max(fewestRows, from > 0 || chosen >= left ? left - 1 : left);

    if (least < size) [from, size] = [Math.max(from, chosen - least + 1), least];
  }

  const part = lines.slice(from, from + size);
  // The headings over the list are those of its first row, so none stand in it before that; and nothing ends on a blank line.

  const shown = part.slice(
    part.findIndex((line) => "row" in line),
    part.findLastIndex((line) => !("between" in line && line.between === "space")) + 1,
  );

  const rowsOf = (some: readonly ListLine[]) => some.filter((line) => "row" in line).length;
  const above = rowsOf(lines.slice(0, from));

  return { shown, above, below: rowsOf(lines) - above - rowsOf(shown) };
}

/** What the placeholders stand for in a kind's convention on a Stage: `{name}` is the App's name in one row, the Project's in another. */
function placeholdersNote(kind: NamingKind, side: Side): string {
  const taken = placeholdersOf(kind, side);
  const names = namedAfterApp(kind) ? ["{name} the App's name", "{project} the Project's"] : ["{name} or {project} the Project's name"];

  return [...names, "{region} its region", ...(taken.includes("hash") ? ["{hash} a unique code"] : []), ...(taken.includes("branch") ? ["{branch} the branch"] : [])].join(" · ");
}

const editingKeys = "⏎ save · ctrl+u clear · ctrl+z undo · esc back";

/** The keys on a row, with the most of them. */
const mostKeys = "↑↓←→ move · ⏎ edit · r follow production again · d forget · a reset all · esc or ctrl+c leave";

/** Kinds in a sentence: all of up to three, else two and how many more. */
function kindsNamed(kinds: readonly NamingKind[]): string {
  const names = kinds.map((kind) => namingLabels[kind]);
  const listed = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names;

  return listed.length === 1 ? (listed[0] ?? "") : `${listed.slice(0, -1).join(", ")} and ${listed.at(-1) ?? ""}`;
}

/** What is out of sight on one side of the list: `3 more resources and 2 remembered tags`. `shown`: whether a row of the sort is in view. */
function outOfSight(hidden: { resources: number; tags: number }, shown: { resources: boolean; tags: boolean }): string {
  const said = (count: number, some: boolean, thing: string) => (count === 0 ? [] : [plural(count, `${some ? "more " : ""}${thing}`)]);

  return [...said(hidden.resources, shown.resources, "resource"), ...said(hidden.tags, shown.tags, "remembered tag")].join(" and ");
}

function DefaultsScreen({ start, save, finish }: { start: DefaultsHere; save: Save; finish: Pick<Finish<null>, "done"> }) {
  const [here, setHere] = useState(start);
  const [at, setAt] = useState(0);
  const [column, setColumn] = useState<Side>("production");
  const [editing, setEditing] = useState<Editing | null>(null);
  const [asking, setAsking] = useState(false);
  const [said, setSaid] = useState<Said | null>(null);
  const [saving, setSaving] = useState(false);
  const terminal = useWindowSize();
  const { names, tags } = here;
  const conventions = conventionRows(names);
  const own = conventions.filter((entry) => entry.changed).length;
  const rows: Row[] = [...conventions.map((convention) => ({ convention })), ...Object.keys(tags).map((tag) => ({ tag }))];
  const row = rows[at];
  // A kind with a name on one Stage alone has no other value to choose; the column is kept for the next row.
  const side: Side = row !== undefined && "convention" in row ? (row.convention.production === null ? "preview" : row.convention.preview === null ? "production" : column) : column;

  const leave = () => {
    setEditing(null);
    finish.done(null);
  };

  useCancel(leave);

  /** Saves a change; `typed`: the cell it was typed in, which stays open until it is saved, and to correct where it can't be. */
  const change = (made: DefaultsChange, done: string, typed?: Editing) => {
    setSaving(true);

    void save(made)
      .then(
        (now) => {
          setHere(now);
          setEditing(null);
          setAt((current) => Math.min(current, namingKinds.length + Object.keys(now.tags).length - 1));
          setSaid({ ok: true, text: done });
        },
        (error: Error) => {
          const text = error instanceof AzineError ? error.message : `azine couldn't save this: ${error.message}`;

          if (typed === undefined) setSaid({ ok: false, text });
          else setEditing({ ...typed, refused: text });
        },
      )
      .finally(() => setSaving(false));
  };

  /** The chosen value as it is kept: of a kind, its convention there. */
  const chosen = row === undefined ? "" : "tag" in row ? (tagOn(tags, row.tag, side) ?? "") : (row.convention[side]?.convention ?? "");
  /** Whether the chosen value is one the Previews have of their own. */
  const ownPreview = side === "preview" && row !== undefined && ("tag" in row ? tagOn(tags, row.tag, "production") !== undefined && tagOn(tags, row.tag, "preview") !== undefined && !tagFollows(tags, row.tag) : namedForEach(row.convention.kind) && !previewsFollow(names, row.convention.kind));

  /** Where a change was made, for a value with another beside it that keeps its own. */
  const where = (follows: boolean) => (side === "preview" ? " on Previews" : follows ? "" : " on production");

  const enter = (entry: Row, now: Editing) => {
    const typed = now.field.text.trim();

    if (typed === chosen) {
      setEditing(null);

      return;
    }

    const refused = "tag" in entry ? tagValueProblem(typed) : conventionTrouble(names, entry.convention.kind, side, typed);

    if (refused !== null) setEditing({ ...now, refused });
    else if ("tag" in entry) change({ tag: entry.tag, values: tagValuesWith(tags, entry.tag, side, typed) }, `${plain(entry.tag)} has this value${where(tagFollows(tags, entry.tag))} from now on`, now);
    else {
      const { kind } = entry.convention;

      change({ kind, stage: side, text: typed }, `${namingLabels[kind]} has this naming convention${namedForEach(kind) ? where(previewsFollow(names, kind)) : ""} from now on`, now);
    }
  };

  /** The chosen kind's production convention, or its only one, isn't azine's default. */
  const azines = row === undefined || "tag" in row ? undefined : conventionRows({}).find((entry) => entry.kind === row.convention.kind)?.[side]?.convention;
  const canReset = azines !== undefined && !ownPreview && (side === "production" || (row !== undefined && "convention" in row && !namedForEach(row.convention.kind))) && azines !== chosen;

  const reset = (entry: Row) => {
    if ("tag" in entry) {
      const production = tagOn(tags, entry.tag, "production") ?? "";

      if (ownPreview) change({ tag: entry.tag, values: { production, preview: production } }, `${plain(entry.tag)} on Previews follows production again`);

      return;
    }

    const { kind } = entry.convention;

    if (ownPreview) change({ kind, stage: "preview", text: undefined }, `${namingLabels[kind]} on Previews follows production again`);
    else if (canReset) change({ kind, stage: side, text: undefined }, `${namingLabels[kind]} is back to azine's default${namedForEach(kind) ? where(previewsFollow(names, kind)) : ""}`);
  };

  useInput((input, key) => {
    if (saving || asking || row === undefined || (key.ctrl && input === "c")) return;

    if (editing !== null) {
      if (key.escape) setEditing(null);
      else if (key.return) enter(row, editing);
      else {
        setEditing((current) => {
          const next = current === null ? null : key.ctrl && input === "u" ? replacedText(current.field, "") : editText(current.field, input, key);

          return current === null || next === null ? current : { ...current, field: next };
        });
      }

      return;
    }

    if (key.escape) {
      leave();

      return;
    }

    if (key.upArrow || key.downArrow) setAt(wrapped(at + (key.upArrow ? -1 : 1), rows.length));
    else if (key.leftArrow || key.rightArrow) {
      if ("tag" in row || namedForEach(row.convention.kind)) setColumn(side === "production" ? "preview" : "production");
    } else if (key.return) setEditing({ side, field: { text: chosen, cursor: chosen.length }, refused: null });
    else if (input === "r") reset(row);
    else if (input === "d" && "tag" in row) change({ tag: row.tag, values: null }, `${plain(row.tag)} is forgotten`);
    else if (input === "a" && own > 0) setAsking(true);
    else return;

    setSaid(null);
  });

  if (asking) {
    const changed = conventions.filter((entry) => entry.changed).map((entry) => entry.kind);

    const answer = (value: string) => {
      setAsking(false);

      if (value === "reset") change({ every: "reset" }, "Every naming convention is back to azine's default");
    };

    return (
      <Choose
        question={{
          title: "Reset all naming conventions?",
          options: [
            { value: "keep", label: "No", detail: "keep them" },
            { value: "reset", label: "Yes", detail: `${kindsNamed(changed)} ${own === 1 ? "goes back to azine's default" : "go back to azine's defaults"}${Object.keys(tags).length === 0 ? "" : ". The remembered tags stay"}` },
          ],
          escape: { value: "keep", label: "back" },
          answered: () => null,
        }}
        finish={{ done: answer, cancel: () => undefined }}
      />
    );
  }

  const onTag = row !== undefined && "tag" in row;
  const kinds = conventionLayout(conventions, terminal.columns, side);
  const remembered = tagLayout(tags, terminal.columns, side, kinds);
  // The chosen kind's name: what the text gives as it is typed.
  const example = row === undefined || "tag" in row ? "" : editing === null ? (row.convention[side]?.example ?? "") : exampleWith(names, row.convention.kind, side, editing.field.text.trim());
  const isCut = onTag ? plain(chosen).length > remembered[side] : chosen.length > kinds[side] || (kinds.example > 0 && example.length > kinds.example);
  const inFull = onTag ? plain(chosen) : kinds.example === 0 ? chosen : `${chosen} → ${example}`;
  const inset = terminal.columns - margin;

  // One line under the rows, always there, so nothing moves as what it says changes.
  const note =
    editing !== null && row !== undefined && "convention" in row
      ? placeholdersNote(row.convention.kind, side)
      : editing === null && said?.ok === true
        ? said.text
        : editing === null && isCut
          ? `in full ${inFull}`
          : exampleLine.length <= inset
            ? exampleLine
            : "";

  const refused = editing?.refused ?? (said?.ok === false ? said.text : null);

  const keysLine =
    editing !== null
      ? editingKeys
      : `↑↓←→ move · ⏎ edit${ownPreview ? " · r follow production again" : canReset ? " · r reset this one" : ""}${onTag ? " · d forget" : ""}${own > 0 ? " · a reset all" : ""} · esc or ctrl+c leave`;

  // What stands round the list: the title, the headings, the lines under it, and the line the cursor is on.
  const heightOf = (text: string) => linesOf(text, inset).length;
  // Counted with the most keys, so the list keeps its height from one row to the next, and as a text in it is edited.
  const foot = 1 + Math.max((editing === null ? heightOf(note) : 1) + heightOf(mostKeys), heightOf(note) + heightOf(editingKeys));
  const around = heightOf(`Defaults on this machine${titleNote(own)}`) + 1 + foot + 1;
  // On a low terminal the blank line under the list is one more row.
  const spaced = terminal.rows - around >= lowList;
  const lineOf = (_: Row, index: number): ListLine => ({ row: index });
  const lines = rows.map(lineOf);
  const all: ListLine[] = rows.length > conventions.length ? [...lines.slice(0, conventions.length), { between: "space" }, { between: "tags" }, ...lines.slice(conventions.length)] : lines;
  const { shown, above, below } = linesInRoom(all, at, terminal.rows - around + (spaced || kinds.example === 0 ? 0 : 1), refused === null ? 0 : linesOf(refused, inset - 2).length);
  const inView = { resources: shown.some((line) => "row" in line && line.row < conventions.length), tags: shown.some((line) => "row" in line && line.row >= conventions.length) };
  /** What stands on a side of the list, from one row to another, for the line that says it. */
  const between = (from: number, to: number) => outOfSight({ resources: Math.max(0, Math.min(to, conventions.length) - from), tags: Math.max(0, to - Math.max(from, conventions.length)) }, inView);
  const [first] = shown;

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>Defaults on this machine</Styled>
        <Dim>{titleNote(own)}</Dim>
      </Line>
      {above === 0 ? null : <Hints>{`↑ ${between(0, above)}`}</Hints>}
      {first !== undefined && "row" in first && first.row >= conventions.length ? <Headings first="Remembered tag" layout={remembered} /> : <Headings first="Resource" layout={kinds} />}
      {shown.map((line) => {
        if ("between" in line) return line.between === "space" ? <Text key={line.between}> </Text> : <Headings key={line.between} first="Remembered tag" layout={remembered} />;

        const entry = rows[line.row];
        const on = line.row === at;

        if (entry === undefined) return null;

        const field = on ? editing?.field : undefined;

        return (
          <Fragment key={"tag" in entry ? `tag:${entry.tag}` : entry.convention.kind}>
            <FitRow>
              <Styled hue="cyan">{on ? "  ❯ " : "    "}</Styled>
              {"tag" in entry ? <TagCells tags={tags} name={entry.tag} layout={remembered} chosen={on ? side : null} field={field} /> : <KindCells row={entry.convention} layout={kinds} chosen={on ? { side, example } : null} field={field} />}
            </FitRow>
            {on && refused !== null ? <Refused>{refused}</Refused> : null}
          </Fragment>
        );
      })}
      {below === 0 ? null : <Hints>{`↓ ${between(rows.length - below, rows.length)}`}</Hints>}
      {!onTag && kinds.example === 0 ? <Hints>{`example ${example}`}</Hints> : spaced || kinds.example === 0 ? <Text> </Text> : null}
      {note === "" ? <Text> </Text> : editing === null && said?.ok === true ? <Line mark="ok">{note}</Line> : <Hints>{note}</Hints>}
      <Hints>{keysLine}</Hints>
    </Box>
  );
}

/** A kind's row after its arrow: `•` on one of the person's own, its name, its conventions and an example. `chosen`: the cell under the cursor and the name it gives. */
function KindCells({ row, layout, chosen, field }: { row: ConventionRow; layout: Layout; chosen: { side: Side; example: string } | null; field: TextField | undefined }) {
  const example = cut(chosen?.example ?? (row.production ?? row.preview)?.example ?? "", layout.example);

  return (
    <>
      {row.changed ? <Styled hue="cyan">{"• "}</Styled> : "  "}
      {namingLabels[row.kind].padEnd(layout.label)}
      {layout.sides.map((side) => (
        <Cell key={side} text={cellText(row, side)} width={layout[side]} on={chosen?.side === side} quiet={row[side] === null} field={field} />
      ))}
      {layout.example === 0 ? null : chosen === null ? <Dim>{` ${example}`}</Dim> : ` ${example}`}
    </>
  );
}

/** A remembered tag's row after its arrow: its name and its values. */
function TagCells({ tags, name, layout, chosen, field }: { tags: ProjectTags; name: string; layout: Layout; chosen: Side | null; field: TextField | undefined }) {
  return (
    <>
      {"  "}
      {cut(plain(name), layout.label - 2).padEnd(layout.label)}
      {layout.sides.map((side) => {
        const value = tagOn(tags, name, side);

        return <Cell key={side} text={plain(value ?? "not set")} width={layout[side]} on={chosen === side} quiet={false} field={field} />;
      })}
    </>
  );
}

/** Why the chosen row's change wasn't saved, under the row. */
function Refused({ children }: { children: string }) {
  return (
    <Box paddingLeft={margin}>
      <Box flexShrink={0}>
        <Styled hue="red">{"✗ "}</Styled>
      </Box>
      <Styled hue="red">{children}</Styled>
    </Box>
  );
}

/** The screen of `azine defaults`: settles once the person leaves it, each change saved by then. */
export async function editDefaults(io: Io, start: DefaultsHere, save: Save): Promise<void> {
  const colours = cellColours();

  let now = start;
  let last: Promise<unknown> = Promise.resolve();

  const saving: Save = (made) => {
    const saved = save(made).then((then) => (now = then));

    last = saved.catch(() => undefined);

    return saved;
  };

  await askOnWholeWindow<null>(io, (finish) => (
    <CellColoursContext value={colours}>
      <DefaultsScreen start={start} save={saving} finish={finish} />
    </CellColoursContext>
  ));

  // Left while a change was still being saved: it counts too.
  await last;

  const changed = changesSince(start, now);

  printLines(
    io,
    <Box flexDirection="column">
      <Line mark="ok">
        <Dim>{"Defaults on this machine  "}</Dim>
        {changed.length === 0 ? "nothing changed" : `${changed.length} changed`}
      </Line>
      <KeyLines keys={changed} />
    </Box>,
  );
}
