import { useState } from "react";

import { Box, Text, useInput } from "ink";

import { Dim, editText, Hints, Line, Styled, Typed, wrapped } from "./tui/look.tsx";

import type { TextField } from "./tui/look.tsx";
import type { TargetName } from "@azine/engine";

// "Change <App>": one App's settings as rows, opened with `c` from the Apps
// question, on a first deploy and on a later
// one. Each question builds the rows it shows; this screen
// moves the cursor, edits a row and goes back. A new setting of an App (the
// Target's "Hosted on" row) is one more row from each.

/** The commands a person set for an App, as `--build-command` and `--start-command` would set them: `""` goes back to Railpack's own; and the Target the Hosted on row picked, as `--target` would. */
export type CommandsGiven = { buildCommand?: string; startCommand?: string; target?: TargetName };

/** How a row of "Change <App>" is edited. */
export type RowEdit =
  /** ⏎ hands the row to the question, which opens a screen of its own for it. */
  | { kind: "open" }
  /** ⏎ types over `text` in place: ⏎ saves it (trimmed), esc keeps the value; `hint` is the hint line meanwhile. */
  | { kind: "inline"; text: string; hint: string; save: (text: string) => void }
  /** The cursor stops on it; ⏎ does nothing. */
  | { kind: "none" }
  /** The cursor passes it by. */
  | { kind: "fixed" };

/** One row: its label, its value, a dim note after the value (empty for none), and how it is edited; `key` names it to the question. */
export type ChangeRow<Key extends string = string> = { key: Key; label: string; value: string; note: string; edit: RowEdit };

const labelWidth = 15;

/** One option of a Change row's question (`OptionAsk`: `? Host <app> on`, `? Kind of <app>`, `? <app> runs`): its value, its label, and what it means there. */
export type RowOption<Value extends string> = { value: Value; label: string; detail: string };

/**
 * `? Host <app> on`: the Hosted on row's own screen, the
 * Targets the App can run on, the recommended first; the cursor starts on
 * the one it is on. ⏎ picks one, esc goes back to the Change screen.
 */
export function HostAsk<Target extends string>({ app, options, current, pick, back }: { app: string; options: RowOption<Target>[]; current: Target; pick: (target: Target) => void; back: () => void }) {
  return <OptionAsk title={`Host ${app} on`} options={options} current={current} pick={pick} back={back} />;
}

/**
 * One row of "Change <App>" picked among a few options (`? Host <app> on`,
 * `? Kind of <app>`, `? <app> runs`): each with its label and what it
 * means; the cursor starts on the one it is on. ⏎ picks one, esc goes
 * back to the Change screen.
 */
export function OptionAsk<Value extends string>({ title, options, current, pick, back }: { title: string; options: RowOption<Value>[]; current: Value; pick: (value: Value) => void; back: () => void }) {
  const [at, setAt] = useState(Math.max(0, options.findIndex((option) => option.value === current)));
  const width = Math.max(0, ...options.map((option) => option.label.length)) + 3;

  useInput((_input, key) => {
    const option = options[at];

    if (key.escape) back();
    else if (key.upArrow) setAt((now) => wrapped(now - 1, options.length));
    else if (key.downArrow) setAt((now) => wrapped(now + 1, options.length));
    else if (key.return && option !== undefined) pick(option.value);
  });

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{title}</Styled>
      </Line>
      {options.map((option, index) => (
        <Text key={option.value}>
          <Styled hue="cyan">{index === at ? "  ❯ " : "    "}</Styled>
          {option.label.padEnd(width)}
          <Dim>{option.detail}</Dim>
        </Text>
      ))}
      <Hints>↑↓ move · ⏎ select · esc back</Hints>
    </Box>
  );
}

/**
 * `? Change <App>  <about>`: ↑↓ move between the rows the cursor stops on,
 * ⏎ edits the one under it (`edit` gets its key and the cursor, to come
 * back to), esc goes back. `at` is where the cursor starts, among the rows
 * it stops on. A first deploy's rows are cut at the terminal's edge
 * (`truncate`); a later deploy's wrap.
 */
export function ChangeApp<Key extends string>({
  title,
  about,
  rows,
  at: start = 0,
  truncate,
  edit,
  back,
}: {
  title: string;
  about?: string | undefined;
  rows: ChangeRow<Key>[];
  at?: number | undefined;
  truncate: boolean;
  edit: (key: Key, at: number) => void;
  back: () => void;
}) {
  const stops = rows.filter((row) => row.edit.kind !== "fixed");
  const [at, setAt] = useState(start);
  const [typing, setTyping] = useState<TextField | null>(null);
  const on = stops[at];

  useInput((input, key) => {
    if (typing !== null && on?.edit.kind === "inline") {
      const { save } = on.edit;

      if (key.escape) setTyping(null);
      else if (key.return) {
        save(typing.text.trim());
        setTyping(null);
      } else setTyping((current) => (current === null ? null : (editText(current, input, key) ?? current)));

      return;
    }

    if (key.escape) back();
    else if (key.upArrow && stops.length > 0) setAt((current) => wrapped(current - 1, stops.length));
    else if (key.downArrow && stops.length > 0) setAt((current) => wrapped(current + 1, stops.length));
    else if (key.return && on !== undefined) {
      if (on.edit.kind === "open") edit(on.key, at);
      else if (on.edit.kind === "inline") setTyping({ text: on.edit.text, cursor: on.edit.text.length });
    }
  });

  const hint = typing !== null && on?.edit.kind === "inline" ? on.edit.hint : stops.length === 0 ? "esc back" : "↑↓ move · ⏎ edit · esc back";

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{title}</Styled>
        {about === undefined ? null : <Dim>{`  ${about}`}</Dim>}
      </Line>
      {rows.map((row) => {
        const here = row === on;

        return (
          <Text key={row.key} wrap={truncate ? "truncate-end" : "wrap"}>
            <Styled hue="cyan">{here ? "  ❯ " : "    "}</Styled>
            <Dim>{row.label.padEnd(labelWidth)}</Dim>
            {here && typing !== null ? <Typed field={typing} /> : row.value}
            {row.note === "" ? "" : <Dim>{`  ${row.note}`}</Dim>}
          </Text>
        );
      })}
      <Hints>{hint}</Hints>
    </Box>
  );
}
