import { createContext, useContext, useEffect, useState } from "react";

import { Box, Text, Transform, render, renderToString, useInput, useWindowSize } from "ink";

import { plain } from "@azine/engine";

import type { Io } from "../cli.ts";
import { followReflow } from "./reflow.ts";
import type { Instance, Key, RenderOptions } from "ink";
import type { ReactNode } from "react";

// The Checklist look shared by the login and deploy screens: one line per
// step or answer, a mark in front (✓ done, ! notice, ✗ failed, ? asking, ↩ going back,
// → do this), quiet text dimmed. Questions collapse to their ✓ line.

type Paint = {
  /** Colours, unless NO_COLOR is set. */
  color: boolean;
  /** A spinner turns only on a terminal; elsewhere it is a still dot. */
  animate: boolean;
};

const PaintContext = createContext<Paint>({ color: false, animate: false });

function paintOf(io: Io): Paint {
  return { color: (io.env.NO_COLOR ?? "") === "", animate: io.tty };
}

function usePaint(): Paint {
  return useContext(PaintContext);
}

export type Hue = "green" | "yellow" | "red" | "blue" | "cyan" | "white";

const ansiHues: Record<Hue, number> = { green: 32, yellow: 33, red: 31, blue: 34, cyan: 36, white: 37 };

/**
 * Text in a hue, for a line a command prints as a string rather than
 * through Ink (`status`, `app set`, an error): coloured only for a person at
 * a terminal without NO_COLOR, so a pipe or a log gets the text alone.
 */
export function hued(io: Pick<Io, "env" | "tty">, hue: Hue | null, text: string): string {
  return hue === null || !io.tty || (io.env.NO_COLOR ?? "") !== "" ? text : `\u001b[${ansiHues[hue]}m${text}\u001b[39m`;
}

/** Text in a hue, bold or dimmed; with NO_COLOR, only bold and strikethrough remain. */
export function Styled({ hue, bold, dim, struck, underline, children }: { hue?: Hue; bold?: boolean; dim?: boolean; struck?: boolean; underline?: boolean; children: ReactNode }) {
  const { color } = usePaint();

  return (
    <Text {...(color && hue !== undefined ? { color: hue } : {})} bold={bold === true} dimColor={color && dim === true} strikethrough={struck === true} underline={underline === true}>
      {children}
    </Text>
  );
}

/** Quiet text: what a line says about its subject. */
export function Dim({ children }: { children: ReactNode }) {
  return <Styled dim>{children}</Styled>;
}

/** A key to press or a command to run. */
export function Key({ children }: { children: ReactNode }) {
  return (
    <Styled hue="cyan" bold>
      {children}
    </Styled>
  );
}

export type Mark = "ok" | "notice" | "failed" | "ask" | "back" | "step" | "skipped";

const marks: Record<Mark, { symbol: string; hue?: Hue }> = {
  ok: { symbol: "✓", hue: "green" },
  notice: { symbol: "!", hue: "yellow" },
  failed: { symbol: "✗", hue: "red" },
  ask: { symbol: "?", hue: "blue" },
  back: { symbol: "↩", hue: "blue" },
  step: { symbol: "→", hue: "blue" },
  // Left out on purpose, quiet (a workspace library the deploy skipped).
  skipped: { symbol: "○" },
};

/** One Checklist line: two spaces, the mark, the text; text too long for the terminal wraps under itself, not under the mark. */
export function Line({ mark, children }: { mark?: Mark; children: ReactNode }) {
  const shown = mark === undefined ? undefined : marks[mark];

  return (
    <Box>
      <Box flexShrink={0}>
        <Text>
          {"  "}
          {shown === undefined ? "  " : <Styled {...(shown.hue === undefined ? { dim: true } : { hue: shown.hue })}>{`${shown.symbol} `}</Styled>}
        </Text>
      </Box>
      <Text>{children}</Text>
    </Box>
  );
}

/**
 * Plain text printed as it is, not laid out, two columns in: a result line's
 * mark lands in the column of a Checklist line's, under the sign-in header
 * and the rows above it, and the lines under it keep their place.
 */
export function inMargin(text: string): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? line : `  ${line}`))
    .join("\n");
}

/** Keys under a Checklist line, each on a line of its own, two columns in from the line's text: a handful side by side is hard to read. */
export function KeyLines({ keys }: { keys: string[] }) {
  return keys.map((key) => (
    <Box key={key} paddingLeft={6}>
      <Text>{key}</Text>
    </Box>
  ));
}

/** A spinner's frames, one every 80 ms. */
export const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

/** A Checklist line whose mark turns while something runs. */
export function Waiting({ children }: { children: ReactNode }) {
  const { animate } = usePaint();
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    if (!animate) return undefined;

    const timer = setInterval(() => setFrame((current) => (current + 1) % frames.length), 80);

    return () => clearInterval(timer);
  }, [animate]);

  return (
    <Text>
      {"  "}
      <Styled hue="blue">{`${animate ? (frames[frame] ?? "•") : "•"} `}</Styled>
      {children}
    </Text>
  );
}

/**
 * Keys a screen answers to, at its foot, `·` between them: too many for
 * the terminal's width, they go on under themselves, a key never split.
 */
export function Hints({ children }: { children: string }) {
  const keys = children.split(" · ");

  return (
    <Box paddingLeft={6} flexWrap="wrap">
      {keys.map((key, index) => (
        <Dim key={`${index}-${key}`}>{index < keys.length - 1 ? `${key} · ` : key}</Dim>
      ))}
    </Box>
  );
}

/** A value after its label, `indent` in: too long for the terminal, it wraps under itself, not under the label. */
export function Labelled({ indent, label, width, children }: { indent: number; label: string; width: number; children: string }) {
  return (
    <Box paddingLeft={indent}>
      <Box width={Math.max(width, [...label].length + 2)} flexShrink={0}>
        <Dim>{label}</Dim>
      </Box>
      <Text>{children}</Text>
    </Box>
  );
}

/** Lines are laid out this wide off a terminal. */
const plainColumns = 120;

/** The terminal's width, for rows that fit themselves to it; undefined off a terminal, where lines are laid out as they always were. */
const ColumnsContext = createContext<number | undefined>(undefined);

/** The terminal's size as it is now, which follows a resize: `io.columns` and `io.rows` are what it was at start. */
function sizeNow(io: Io, side: "columns" | "rows"): number | undefined {
  if (io[side] === undefined) return undefined;

  const now = io.terminal.stdout[side] ?? 0;

  return now > 0 ? now : io[side];
}

/** The terminal's width now, undefined off a terminal: what printed lines and a screen's rows are laid out to. */
export function columnsNow(io: Io): number | undefined {
  return sizeNow(io, "columns");
}

/** `lines` as the terminal shows them, as wide as it is now; plain text off one. */
function textOf(io: Io, lines: ReactNode): string {
  const columns = columnsNow(io);

  return renderToString(
    <PaintContext value={paintOf(io)}>
      <ColumnsContext value={columns}>{lines}</ColumnsContext>
    </PaintContext>,
    { columns: columns ?? plainColumns },
  );
}

/** A live screen's rows laid out to the terminal's width as it is, again at each resize (as env-view.tsx's); off a terminal, as they always were. */
function LiveColumns({ io, children }: { io: Io; children: ReactNode }) {
  const { columns } = useWindowSize();

  return <ColumnsContext value={io.columns === undefined ? undefined : columns}>{children}</ColumnsContext>;
}

/** A terminal narrower than this drops a row's last column: the checklist's detail, a Plan's or a finish's text after its label. */
export const lastColumnFrom = 50;

/** The terminal's width the lines are printed at, undefined off a terminal. */
export function useColumns(): number | undefined {
  return useContext(ColumnsContext);
}

/**
 * One row in columns, never wrapped: `children`, its whole
 * line from its indent on, cut with `…` one column short of the terminal's
 * edge, so it never reaches the last column and wraps. With `lead`, the
 * columns its indent, mark and label take, a terminal narrower than
 * `lastColumnFrom` shows those alone, its last column dropped. Off a
 * terminal, the line as it is.
 */
export function FitRow({ lead, children }: { lead?: number | undefined; children: ReactNode }) {
  const columns = useColumns();

  if (columns === undefined) return <Text>{children}</Text>;

  if (lead !== undefined && columns < lastColumnFrom) {
    // The label column alone: what runs past it is clipped, not cut, so no `…` stands in its padding.
    return (
      <Box width={Math.min(lead, columns - 1)} overflowX="hidden">
        <Box flexShrink={0} width={lead + columns}>
          <Text wrap="truncate-end">{children}</Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box width={columns - 1}>
      <Text wrap="truncate-end">{children}</Text>
    </Box>
  );
}

/** `line` without the spaces it starts with, after the styles it opens with (`ESC [ … m`). */
function withoutLeadingSpaces(line: string): string {
  let at = 0;

  while (line.startsWith("\u001B[", at)) {
    const end = line.indexOf("m", at);

    if (end === -1) return line;

    at = end + 1;
  }

  let text = at;

  while (line[text] === " ") text += 1;

  return line.slice(0, at) + line.slice(text);
}

/**
 * Text wrapped at its box's edge with the spaces a break leaves at the
 * start of a line taken off: Ink wraps keeping them (wrap-ansi's `trim:
 * false`), so a line broken at a column's gap would start that far in.
 */
function Wrapped({ children }: { children: ReactNode }) {
  return (
    <Transform transform={(line, index) => (index === 0 ? line : withoutLeadingSpaces(line))}>
      <Text>{children}</Text>
    </Transform>
  );
}

/**
 * A row whose last column is never cut (a URL, a
 * file path, the roles a CI identity may grant):
 * `head`, its indent, mark and label in `lead` columns (null for a line
 * under a row, in its column), then `children`, which goes on under its
 * own column, a word too long for it broken there. A terminal narrower
 * than `lastColumnFrom` drops the column: the head alone, then the value
 * on the lines under it, `under` columns in (under the label). A sentence
 * keeps its place there (`under` equal to `lead`). Off a terminal, the
 * line as it is.
 */
export function WholeRow({ head, lead, under, children }: { head: ReactNode; lead: number; under: number; children: ReactNode }) {
  const columns = useColumns();

  if (columns === undefined) {
    return (
      <Text>
        {head ?? " ".repeat(lead)}
        {children}
      </Text>
    );
  }

  if (columns < lastColumnFrom && under < lead) {
    return (
      <Box flexDirection="column">
        {head === null ? null : <FitRow lead={lead}>{head}</FitRow>}
        <Box paddingLeft={under} width={columns - 1}>
          <Wrapped>{children}</Wrapped>
        </Box>
      </Box>
    );
  }

  return (
    <Box>
      <Box width={lead} flexShrink={0}>
        <Text>{head ?? ""}</Text>
      </Box>
      <Box width={Math.max(1, columns - 1 - lead)}>
        <Wrapped>{children}</Wrapped>
      </Box>
    </Box>
  );
}

/** A sentence two spaces in, among a Plan's rows or an outcome's lines: never cut, it goes on under itself. */
export function Sentence({ children }: { children: ReactNode }) {
  return (
    <WholeRow head="  " lead={2} under={2}>
      {children}
    </WholeRow>
  );
}

/**
 * A finish block's fact, four columns in: its label dim
 * in `width` columns, then its value cut with `…` to the terminal; `whole`
 * for a URL, a path or a command, which goes on under its column. Below
 * 50 columns the label alone, a whole value under it; a fact with no
 * label and a value that may be cut, gone.
 */
export function Fact({ label, width, whole = false, children }: { label: string; width: number; whole?: boolean; children: ReactNode }) {
  const columns = useColumns();
  const head = <Dim>{`    ${label.padEnd(width)}`}</Dim>;
  const lead = 4 + Math.max(width, label.length);

  if (whole) {
    return (
      <WholeRow head={label === "" && columns !== undefined ? null : head} lead={lead} under={4}>
        {children}
      </WholeRow>
    );
  }

  if (label === "" && columns !== undefined && columns < lastColumnFrom) return null;

  return (
    <FitRow lead={lead}>
      {head}
      {children}
    </FitRow>
  );
}

/** Prints lines once, in the Checklist look, as wide as the terminal; plain text off one. Returns how many lines it took. */
export function printLines(io: Io, lines: ReactNode, to: "stdout" | "stderr" = "stdout"): number {
  const text = textOf(io, lines);

  io[to](`${text}\n`);

  return text.split("\n").length;
}

/** How many lines `lines` take on the terminal, as a screen's last frame or printLines leaves them; 0 for none. */
export function lineCount(io: Io, lines: ReactNode): number {
  return lines === null || lines === undefined ? 0 : textOf(io, lines).split("\n").length;
}

/** A Plan held to be drawn above the question that follows it, with the Io's own writers it set aside. */
type Held = { io: Io; lines: ReactNode; count: number; stdout: Io["stdout"]; stderr: Io["stderr"] };

/** The Plan each terminal holds for its next question; keyed by the terminal, as an Io may be copied on the way to the question. */
const held = new WeakMap<Io["terminal"], Held>();

/** How many lines more (or fewer) than when it was held the last question's Plan took once settled: a resize laid it out again. */
const refitBy = new WeakMap<Io["terminal"], number>();

/** Lines a question under a held Plan may take: a held Plan and its question stay within the terminal's height, where a resize can draw them again. */
const questionRoom = 10;

/**
 * Prints `lines` (a Plan) as `printLines` does, but at a terminal draws
 * them as part of the question that follows: while it waits, a resize lays them out again; once it
 * settles they stay in the scrollback as printed lines do. Anything else
 * written first prints them before it, and so does azine's exit. A Plan
 * that leaves its question too little of the terminal's height is printed
 * at once. Returns how many lines it takes.
 */
export function holdAboveQuestion(io: Io, lines: ReactNode): number {
  printHeld(io);

  const count = lineCount(io, lines);
  const rows = sizeNow(io, "rows");

  if (!io.tty || rows === undefined || count + questionRoom >= rows) return printLines(io, lines);

  const { stdout, stderr } = io;

  held.set(io.terminal, { io, lines, count, stdout, stderr });
  refitBy.delete(io.terminal);

  io.stdout = (text) => {
    printHeld(io);
    stdout(text);
  };

  io.stderr = (text) => {
    printHeld(io);
    stderr(text);
  };

  io.atExit(() => printHeld(io));

  return count;
}

/** The held Plan off its hold, the Io's writers as they were; undefined when none is held. */
function release(io: Io): Held | undefined {
  const hold = held.get(io.terminal);

  if (hold === undefined) return undefined;

  held.delete(io.terminal);
  hold.io.stdout = hold.stdout;
  hold.io.stderr = hold.stderr;

  return hold;
}

/** Prints a held Plan now, before a screen that isn't its question (deploy's progress) or anything else. */
export function printHeld(io: Io): void {
  const hold = release(io);

  if (hold !== undefined) printLines(hold.io, hold.lines);
}

/**
 * Takes the last `count` lines off the screen, the cursor left where the
 * first of them was, so a question can be drawn again in place. False,
 * with nothing taken, when they don't all show: the lines that scrolled
 * off the top can't be reached.
 */
export function takeBack(io: Io, count: number): boolean {
  const rows = sizeNow(io, "rows");
  // A Plan held above a question a resize laid out again: its lines then, not as many as when it was held.
  const lines = count + (refitBy.get(io.terminal) ?? 0);

  refitBy.delete(io.terminal);

  if (!io.tty || count === 0 || rows === undefined || lines >= rows) return false;

  io.stdout(`\u001B[${lines}A\r\u001B[J`);

  return true;
}

/**
 * Clears what the terminal shows and puts the cursor at its top, for lines
 * `takeBack` can't reach: what scrolled off stays in the scrollback, and
 * the caller draws everything again. False off a terminal.
 */
export function clearScreen(io: Io): boolean {
  if (!io.tty) return false;

  io.stdout("\u001B[2J\u001B[H");

  return true;
}

/**
 * What a screen does with the person's answer: settle on it, give up
 * (ctrl+c), or go back to what came before it (`back`, `ask`'s own: rejects
 * as `cancel` does, and takes the screen's last frame off the terminal).
 */
export type Finish<T> = { /** `empty`: the screen showed nothing, and leaves nothing, not even the blank line of its empty last frame. */ done: (value: T, empty?: boolean) => void; cancel: () => void; back?: () => void };

/**
 * ctrl+c on a screen: the person left; the command stops without an error
 * envelope, with `✗ <title>` and what it means (`Nothing was created.`).
 */
export class Cancelled extends Error {
  readonly title: string;
  readonly note: string | undefined;
  /** The deploy log of a deploy cancelled while it ran, as a person reads its path. */
  readonly log: string | undefined;

  constructor(title = "Cancelled.", note?: string, log?: string) {
    super(title);
    this.name = "Cancelled";
    this.title = title;
    this.note = note;
    this.log = log;
  }
}

/** The terminals whose cursor is shown again as azine exits: a process's own exit, not a screen's. */
const showsCursorAtExit = new WeakSet<Io>();

/**
 * Ink shows the terminal's cursor when a screen unmounts; another screen
 * often follows, so it is hidden again in the same tick, before anything
 * awaits, and stays hidden until azine exits: no cursor block flashes at
 * the bottom between two screens.
 */
function unmountKeepingCursorHidden(io: Io, app: Instance): void {
  app.unmount();

  if (!io.tty) return;

  io.stdout("\u001B[?25l");

  if (showsCursorAtExit.has(io)) return;

  showsCursorAtExit.add(io);
  io.atExit(() => io.stdout("\u001B[?25h"));
}

/** Ink's options for a screen on the Io's terminal: ctrl+c is the screen's own, and nothing else writes to the console meanwhile. */
function onTerminal(io: Io): RenderOptions {
  const { stdout, stdin, stderr } = io.terminal;

  return { stdout, stdin, stderr, exitOnCtrlC: false, patchConsole: false, interactive: true };
}

/**
 * Shows an interactive screen until it settles. The screen's last frame
 * stays in the scrollback, so a question collapses to its answer's line.
 */
export async function ask<T>(io: Io, screen: (finish: Finish<T>) => ReactNode): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  let settled = false;
  let wentBack = false;
  let empty = false;

  const finish: Finish<T> = {
    done: (value, showedNothing) => {
      empty = showedNothing === true;
      settled = true;
      resolve(value);
    },
    cancel: () => {
      settled = true;
      reject(new Cancelled());
    },
    back: () => {
      settled = true;
      wentBack = true;
      reject(new Cancelled());
    },
  };

  // A Plan held for this question is drawn above it, laid out again at each resize while it waits.
  const hold = release(io);
  const shown = screen(finish);

  refitBy.delete(io.terminal);

  const following = followReflow(io);

  const app = render(
    <PaintContext value={paintOf(io)}>
      <LiveColumns io={io}>
        {hold === undefined ? (
          shown
        ) : (
          <Box flexDirection="column">
            {hold.lines}
            {shown}
          </Box>
        )}
      </LiveColumns>
    </PaintContext>,
    onTerminal(io),
  );

  try {
    return await promise;
  } finally {
    // Let the screen render its settled frame before it is left in the scrollback: Ink's own time, whatever the host's clock.
    await new Promise((resolve) => setTimeout(resolve, settled ? 50 : 0));

    // Gone back (esc), or a flow that showed nothing: the screen leaves nothing, not even the blank line of an empty last frame.
    if (wentBack || empty) app.clear();

    unmountKeepingCursorHidden(io, app);
    await app.waitUntilExit().catch(() => undefined);
    following();

    if (hold !== undefined) {
      // The Plan stays as printed lines do, though its question went: printed again where the cleared frame was.
      if (wentBack || empty) printLines(io, hold.lines);

      refitBy.set(io.terminal, lineCount(io, hold.lines) - hold.count);
    }
  }
}

/** A turning `label` line while `work` runs, gone once it settles: for a wait with nothing to ask. */
export async function whileWorking<T>(io: Io, label: ReactNode, work: Promise<T>): Promise<T> {
  // Its line goes once the work settles, so a held Plan is printed first, not drawn with it.
  printHeld(io);

  const following = followReflow(io);

  const app = render(
    <PaintContext value={paintOf(io)}>
      <LiveColumns io={io}>
        <Waiting>{label}</Waiting>
      </LiveColumns>
    </PaintContext>,
    onTerminal(io),
  );

  try {
    return await work;
  } finally {
    // Erased instead of left in the scrollback, as a question's last frame is.
    // A frame still held back by Ink's render throttle is written first: written
    // after the erase, by the unmount, it would stay on the screen.
    await app.waitUntilRenderFlush().catch(() => undefined);
    app.clear();
    unmountKeepingCursorHidden(io, app);
    await app.waitUntilExit().catch(() => undefined);
    following();
  }
}

/** ctrl+c leaves any screen. */
export function useCancel(cancel: () => void): void {
  useInput((input, key) => {
    if (key.ctrl && input === "c") cancel();
  });
}

export type Choice<T> = {
  value: T;
  label: string;
  /** Quiet text after the label: where the choice comes from. */
  detail?: string | undefined;
  /** A note at the end of the row. */
  note?: string | undefined;
  noteHue?: Hue | undefined;
  /** The mark before the label: `●` in use, `✗` expired, `+` another way. */
  bullet?: "in-use" | "expired" | "add" | undefined;
};

const bullets = { "in-use": { symbol: "●", hue: "green" }, expired: { symbol: "✗", hue: "red" }, add: { symbol: "+", hue: "cyan" } } as const;

/** The rows of a picker: `❯` on the highlighted one, each with its bullet, label, detail and note in columns. */
export function ChoiceRows<T>({ choices: given, at }: { choices: readonly Choice<T>[]; at: number }) {
  // Labels and details come from Azure (names, display names, tags): nothing in them may control the terminal.
  const choices = given.map((choice) => ({ ...choice, label: plain(choice.label), detail: choice.detail === undefined ? undefined : plain(choice.detail) }));
  const width = (pick: (choice: Choice<T>) => string) => Math.max(0, ...choices.map((choice) => pick(choice).length)) + 2;
  const labelWidth = width((choice) => choice.label);
  const detailWidth = width((choice) => choice.detail ?? "");
  const anyBullet = choices.some((choice) => choice.bullet !== undefined);

  return (
    <Box flexDirection="column">
      {choices.map((choice, index) => {
        const bullet = choice.bullet === undefined ? undefined : bullets[choice.bullet];

        return (
          <Text key={`${index}-${choice.label}`}>
            <Styled hue="cyan">{index === at ? "  ❯ " : "    "}</Styled>
            {anyBullet ? bullet === undefined ? "  " : <Styled hue={bullet.hue}>{`${bullet.symbol} `}</Styled> : ""}
            <Styled dim={choice.bullet === "expired"} struck={choice.bullet === "expired"}>
              {choice.label.padEnd(labelWidth)}
            </Styled>
            <Dim>{(choice.detail ?? "").padEnd(detailWidth)}</Dim>
            {choice.note === undefined ? "" : <Styled {...(choice.noteHue === undefined ? { dim: true } : { hue: choice.noteHue })}>{choice.note}</Styled>}
          </Text>
        );
      })}
    </Box>
  );
}

/** ↑↓ over `count` rows, wrapping round at either end; returns the highlighted row. */
export function useHighlight(count: number, start = 0): [number, (index: number) => void] {
  const [at, setAt] = useState(start);

  useInput((_input, key) => {
    if (key.upArrow) setAt((current) => wrapped(current - 1, count));

    if (key.downArrow) setAt((current) => wrapped(current + 1, count));
  });

  return [Math.min(at, Math.max(0, count - 1)), setAt];
}

/** `index` brought into `0…count-1`, round from one end to the other. */
export function wrapped(index: number, count: number): number {
  return count === 0 ? 0 : (index + count) % count;
}

/** A question with one answer from a list; settles on `✓ <title> <label>`. */
export function Pick<T>({ title, choices, finish, start = 0 }: { title: string; choices: readonly Choice<T>[]; finish: Finish<T>; start?: number }) {
  const [at] = useHighlight(choices.length, start);
  const [picked, setPicked] = useState<Choice<T> | null>(null);

  useCancel(finish.cancel);

  useInput((_input, key) => {
    const choice = choices[at];

    if (key.return && picked === null && choice !== undefined) {
      setPicked(choice);
      finish.done(choice.value);
    }
  });

  if (picked !== null) {
    return (
      <Line mark="ok">
        <Dim>{`${title} `}</Dim>
        {picked.label}
      </Line>
    );
  }

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{title}</Styled>
      </Line>
      <ChoiceRows choices={choices} at={at} />
      <Hints>↑↓ move · ⏎ select · ctrl+c cancel</Hints>
    </Box>
  );
}

/** A line being typed, and where the cursor is in it. */
export type TextField = { text: string; cursor: number };

/**
 * A key on a line being typed: ←→ move the cursor, home/end (or ctrl+a/e)
 * jump to an end, backspace deletes before the cursor and delete after it,
 * and text (a paste too, line breaks dropped) goes in at it, through
 * `transform`. Null for a key it doesn't edit with, which the screen
 * handles itself.
 */
export function editText(field: TextField, input: string, key: Key, transform: (text: string) => string = (text) => text): TextField | null {
  const { text, cursor } = field;

  if (key.leftArrow) return { text, cursor: Math.max(0, cursor - 1) };

  if (key.rightArrow) return { text, cursor: Math.min(text.length, cursor + 1) };

  if (key.home || (key.ctrl && input === "a")) return { text, cursor: 0 };

  if (key.end || (key.ctrl && input === "e")) return { text, cursor: text.length };

  if (key.backspace) return cursor === 0 ? field : { text: text.slice(0, cursor - 1) + text.slice(cursor), cursor: cursor - 1 };

  if (key.delete) return { text: text.slice(0, cursor) + text.slice(cursor + 1), cursor };

  if (key.ctrl || key.meta || key.escape || key.return || key.upArrow || key.downArrow || key.tab) return null;

  const added = transform(input.replaceAll(/[\r\n]/g, ""));

  return { text: text.slice(0, cursor) + added + text.slice(cursor), cursor: cursor + added.length };
}

/**
 * The typed line with its cursor, each character through `shown` (a
 * secret's dots). In colour the cursor is the character under it, inverted,
 * so the text keeps its spacing; without colour it is a bar between two.
 */
export function Typed({ field, shown = (text) => text }: { field: TextField; shown?: (text: string) => string }) {
  const { color } = usePaint();
  const before = shown(field.text.slice(0, field.cursor));
  const under = shown(field.text.slice(field.cursor, field.cursor + 1));
  const after = shown(field.text.slice(field.cursor + 1));

  if (!color) {
    return (
      <>
        {before}
        <Styled hue="cyan">▏</Styled>
        {under}
        {after}
      </>
    );
  }

  return (
    <>
      {before}
      <Text inverse>{under === "" ? " " : under}</Text>
      {after}
    </>
  );
}

/**
 * A question answered by typing; settles on `✓ <label> <answer>`. A secret
 * shows only dots, as it is typed and once answered.
 */
export function Type({ label, secret, hint, finish }: { label: string; secret?: boolean; hint?: string; finish: Finish<string> }) {
  const [field, setField] = useState<TextField>({ text: "", cursor: 0 });
  const [answered, setAnswered] = useState(false);
  const typed = field.text;
  const shown = (text: string) => (secret === true ? "•".repeat(Math.min(text.length, 12)) : text);

  useCancel(finish.cancel);

  useInput((input, key) => {
    if (answered) return;

    if (key.return) {
      if (typed.trim() === "") return;

      setAnswered(true);
      finish.done(typed.trim());

      return;
    }

    setField((current) => editText(current, input, key) ?? current);
  });

  if (answered) {
    return (
      <Line mark="ok">
        <Dim>{`${label} `}</Dim>
        {shown(typed)}
      </Line>
    );
  }

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{`${label} `}</Styled>
        {/* A secret's dots don't say where in it the cursor is. */}
        <Typed field={secret === true ? { text: typed, cursor: typed.length } : field} shown={shown} />
      </Line>
      {hint === undefined ? null : <Hints>{hint}</Hints>}
    </Box>
  );
}

/** `✗ Cancelled.`, or the screen's own words, after ctrl+c on a question. */
export function printCancelled(io: Io, cancelled: Cancelled): void {
  printLines(
    io,
    <Box flexDirection="column">
      <Line mark="failed">
        {cancelled.title}
        {cancelled.note === undefined ? "" : <Dim>{` ${cancelled.note}`}</Dim>}
      </Line>
      {cancelled.log === undefined ? null : (
        <Text>
          <Dim>{"    Log  "}</Dim>
          {cancelled.log}
        </Text>
      )}
    </Box>,
  );
}
