import { useEffect, useRef, useState } from "react";

import { Box, Text, useInput, useWindowSize } from "ink";

import { Checklist } from "./checklist.tsx";
import { Choose } from "./choose.tsx";
import { fittedRow } from "./fit.ts";
import { ask, Cancelled, Dim, editText, Hints, Line, lineCount, Styled, Typed, useCancel, Waiting, wrapped } from "./look.tsx";
import { plain } from "@azine/engine";

import type { Io } from "../cli.ts";
import type { TickQuestion } from "./checklist.tsx";
import type { Choosing, Option } from "./choose.tsx";
import type { Finish, Hue, TextField } from "./look.tsx";
import type { ReactNode } from "react";

// Questions asked one at a time, in one screen: each answer collapses to
// its ✓ line, Esc goes back one question (past those with one answer,
// which are shown but not asked), ctrl+c leaves. Pickers filter as you
// type and show 7 rows; a name prompt checks the name as it is typed.

/** A question's outcome: the answers so far, with this one's, and the `✓` line it leaves. */
export type Settled<T> = { answers: T; line: ReactNode };

/** What a name prompt says about the name typed so far; only an `ok` name can be entered. */
export type NameCheck = {
  ok: boolean;
  message: string;
  /** Azure didn't answer (yet): unless a `later` answer comes, the name is checked again when it is typed again. */
  unanswered?: true;
  /** Azure hasn't answered yet: its answer when it does, which replaces this one while the field still holds the name. */
  later?: Promise<NameCheck>;
};

/** A prompt for a name: a new resource's, which azine never suggests, or the App's, which starts from the one detected. */
export type NamePrompt<T> = {
  title: string;
  subtitle?: string;
  /** What the name must look like, shown before anything is typed; none where Azure's rules are loose (a resource group's). */
  rule?: string;
  /** The names that exist, for the house style. */
  hint?: string | undefined;
  /** Typed letters become lowercase (registry, Environment and App names), but in a resource ID pasted instead (text starting with `/`). */
  lowercase?: boolean;
  /** What the field holds to start with; empty for a new resource's name. */
  initial?: string;
  /** The first key typed replaces what the field holds to start with, rather than adding to it (a range azine picked); a key that moves the cursor or deletes edits it instead. */
  replaceOnType?: boolean;
  /** What ⏎ does, for the keys line: `create` unless said. */
  enter?: string;
  /** The line under the field stays there, empty, while there is nothing to say, so the keys line doesn't move down when a message comes (the client ID's). */
  keepMessageLine?: boolean;
  /** What the prompt says about `name`; `signal` aborts once the prompt no longer waits for it. */
  check: (name: string, signal: AbortSignal) => Promise<NameCheck>;
  answer: (name: string) => Settled<T>;
};

export type PickRow<T> = RowLook &
  (
    | {
        refused?: undefined;
        /** Its outcome, or a name prompt (a "+ New" row). */
        choose: () => Settled<T> | { name: NamePrompt<T> };
      }
    | {
        /** Why the row can't be picked: shown greyed out with this reason, and Enter does nothing on it. */
        refused: string;
      }
  );

/** How a picker row looks, whether or not it can be picked. */
type RowLook = {
  /** What the row is remembered by when the question is asked again. */
  key: string;
  label: string;
  detail?: string;
  /** Why the row stands out: `last used`, `nearest to your time zone`. */
  tag?: string | undefined;
  tagHue?: Hue | undefined;
  /** A warning at the end of the row. */
  note?: string | undefined;
  /** Shown under the list while the row is highlighted. */
  aside?: ReactNode;
};

export type PickPrompt<T> = { title: string; subtitle?: string; rows: PickRow<T>[] };

/** A question with a few fixed answers in the flow (a yes or no): the remembered answer, else the first, highlighted to start; esc goes back. */
export type ChoosePrompt<T> = {
  title: string;
  subtitle?: string;
  options: { key: string; label: string; cost?: string; detail?: string; more?: Option<string>["more"]; refused?: string; answer: () => Settled<T> }[];
  /** The option highlighted to start with, by key, when the question wasn't answered before; the first otherwise. */
  start?: string;
};

/** A checklist in the flow: nothing ticked to start, ⏎ takes the ticked rows (none too), esc goes back. */
export type TickPrompt<T> = Omit<TickQuestion, "escape"> & { answer: (ticked: string[]) => Settled<T> };

/** A screen of its own in the flow (the Apps question with its "Change…"): it settles the question, or goes back with `back` (null when there is nothing to go back to). */
export type ScreenPrompt<T> = (flow: { back: (() => void) | null; settle: (settled: Settled<T>) => void }) => ReactNode;

/** How a question is put: answered without asking (one possible answer), a picker, a name prompt, a checklist, a few fixed answers (a yes or no), or a screen of its own. */
export type Prompt<T> = { auto: Settled<T> } | { pick: PickPrompt<T> } | { name: NamePrompt<T> } | { tick: TickPrompt<T> } | { choose: ChoosePrompt<T> } | { screen: ScreenPrompt<T> };

export type Question<T> = {
  id: string;
  /** Reads Azure and puts the question. Going back to it with the same answers puts it again as it was, without calling this. */
  ask: (answers: T) => Promise<Prompt<T>>;
} & (
  | {
      /** What the screen says while the question's choices are read from Azure. */
      reading: ReactNode;
    }
  | {
      /** The same by the answers so far, when what is read depends on them (the Apps' Targets). */
      readingFor: (answers: T) => ReactNode;
    }
);

const shownRows = 7;

/** The label column of a `✓` answer line: wide enough for `Login (Easy Auth)` and two spaces. */
export const answerLabelWidth = 19;

/** A `✓` line for an answer: its label in a column, the value, and a quiet note. */
export function AnswerLine({ label, value, note }: { label: string; value: string; note?: string | undefined }) {
  return (
    <Line mark="ok">
      <Dim>{label.padEnd(answerLabelWidth)}</Dim>
      {plain(value)}
      {note === undefined ? "" : <Dim>{`  ${plain(note)}`}</Dim>}
    </Line>
  );
}

const footer = (back: boolean, done: string) => `${done}${back ? " · esc back" : ""} · ctrl+c cancel`;

// Each name prompt's answered checks, kept as long as the prompt is: a name
// typed again, or the prompt come back to with esc, shows its answer at once.
const checksByPrompt = new WeakMap<NamePrompt<unknown>, Map<string, NameCheck>>();

function checksOf(prompt: NamePrompt<unknown>): Map<string, NameCheck> {
  const known = checksByPrompt.get(prompt) ?? new Map<string, NameCheck>();

  checksByPrompt.set(prompt, known);

  return known;
}

/** A name typed and checked as it goes; ⏎ takes it once the check says it is fine (⏎ before the check answers waits for it, as long as the check lets it: the registry's lets the name through after 5 s). */
export function NameAsk<T>({ prompt, initial, back, backLabel, onSettle }: { prompt: NamePrompt<T>; initial: string; back: (() => void) | null; backLabel: string; onSettle: (settled: Settled<T>, name: string) => void }) {
  const [field, setField] = useState<TextField>({ text: initial, cursor: initial.length });
  const typed = field.text;
  const known = checksOf(prompt);

  const [checked, setChecked] = useState<{ name: string; result: NameCheck } | null>(() => {
    const result = known.get(initial);

    return result === undefined ? null : { name: initial, result };
  });

  const [entered, setEntered] = useState(false);
  // Untouched since it was put: a typed key replaces the whole field.
  const [untouched, setUntouched] = useState(prompt.replaceOnType === true && initial !== "");
  const settled = useRef(false);

  useEffect(() => {
    if (!entered || checked?.name !== typed || settled.current) return;

    if (!checked.result.ok) {
      setEntered(false);

      return;
    }

    settled.current = true;
    onSettle(prompt.answer(typed), typed);
  }, [entered, checked, typed]);

  useEffect(() => {
    if (typed === "") return undefined;

    const answered = known.get(typed);

    if (answered !== undefined) {
      setChecked({ name: typed, result: answered });

      return undefined;
    }

    // Stopped once the name changes or the prompt is done, so a check Azure is slow to answer doesn't outlive it.
    const stop = new AbortController();

    const show = (result: NameCheck) => {
      if (stop.signal.aborted) return;

      if (result.unanswered === undefined) known.set(typed, result);

      setChecked({ name: typed, result });

      void result.later?.then(show);
    };

    const timer = setTimeout(() => {
      void prompt.check(typed, stop.signal).then(show);
    }, 150);

    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [typed]);

  useInput((input, key) => {
    if (key.return) {
      if (typed !== "") setEntered(true);

      return;
    }

    if (key.escape) {
      back?.();

      return;
    }

    // A resource ID pasted where a name may go (a registry in another subscription) keeps its case: no name starts with `/`.
    const transformFor = (current: TextField) => (prompt.lowercase === true && !current.text.startsWith("/") && !input.startsWith("/") ? (text: string) => text.toLowerCase() : undefined);

    // Keys typed faster than a render each edit the field as the last one left it.
    if (editText(field, input, key, transformFor(field)) === null) return;

    setEntered(false);

    // The first key that adds text replaces what was put there; one that moves the cursor or deletes edits it.
    const adds = !(key.leftArrow || key.rightArrow || key.home || key.end || key.backspace || key.delete || key.ctrl);

    setUntouched(false);

    if (untouched && adds) {
      setField(editText({ text: "", cursor: 0 }, input, key, transformFor({ text: "", cursor: 0 })) ?? field);

      return;
    }

    setField((current) => editText(current, input, key, transformFor(current)) ?? current);
  });

  const current = checked?.name === typed ? checked.result : null;
  const status = typed === "" ? <Dim>{prompt.rule ?? ""}</Dim> : current === null ? <Dim>checking…</Dim> : <Styled hue={current.ok ? "green" : "yellow"}>{current.message}</Styled>;

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{prompt.title}</Styled>
        {prompt.subtitle === undefined ? "" : <Dim>{`  ${prompt.subtitle}`}</Dim>}
      </Line>
      <Text>
        {"    "}
        <Styled hue="cyan">› </Styled>
        <Typed field={field} />
      </Text>
      {/* Shown only with something to say: the rule, or what is typed; kept empty where the prompt says so. */}
      {typed === "" && prompt.rule === undefined && prompt.keepMessageLine !== true ? null : typed === "" && prompt.rule === undefined ? (
        <Text> </Text>
      ) : (
        // A rule too long for the terminal wraps under itself, never at the left edge.
        <Box paddingLeft={6}>
          <Text>{status}</Text>
        </Box>
      )}
      {prompt.hint === undefined ? null : <Hints>{plain(prompt.hint)}</Hints>}
      <Hints>{footer(back !== null, `⏎ ${prompt.enter ?? "create"}${untouched ? " · type to replace" : ""}`).replace("esc back", backLabel)}</Hints>
    </Box>
  );
}

/** Columns wide enough for every row, so the list doesn't shift as it is filtered. */
function columnsOf<T>(rows: PickRow<T>[]) {
  const width = (pick: (row: PickRow<T>) => string) => Math.max(0, ...rows.map((row) => pick(row).length)) + 2;

  return { label: width((row) => row.label), detail: width((row) => row.detail ?? ""), tag: width((row) => row.tag ?? "") };
}

/** A row as the picker shows it: its text, which carries Azure's names and tags, without control characters. */
function plainRow<T>(row: PickRow<T>): PickRow<T> {
  const shown: PickRow<T> = { ...row, label: plain(row.label) };

  if (row.detail !== undefined) shown.detail = plain(row.detail);

  if (row.tag !== undefined) shown.tag = plain(row.tag);

  if (row.note !== undefined) shown.note = plain(row.note);

  return shown;
}

/** A searchable list: type to filter, 7 rows at a time, the first row (the remembered one, else the top) highlighted to start. */
function SearchPick<T>({
  prompt,
  remembered,
  rememberedName,
  back,
  onSettle,
}: {
  prompt: PickPrompt<T>;
  remembered: string | undefined;
  rememberedName: string;
  back: (() => void) | null;
  onSettle: (settled: Settled<T>, key: string, name?: string) => void;
}) {
  // Labels and details carry Azure's names and tags: never a control character on the screen.
  const rows = prompt.rows.map(plainRow);
  const [filter, setFilter] = useState("");
  const [at, setAt] = useState(Math.max(0, rows.findIndex((row) => row.key === remembered)));
  const [naming, setNaming] = useState<{ prompt: NamePrompt<T>; key: string } | null>(null);
  const terminal = useWindowSize();
  const wanted = filter.toLowerCase();
  const visible = wanted === "" ? rows : rows.filter((row) => `${row.label} ${row.detail ?? ""}`.toLowerCase().includes(wanted));
  const highlighted = Math.min(at, Math.max(0, visible.length - 1));

  useInput((input, key) => {
    if (naming !== null) return;

    if (key.upArrow) setAt(wrapped(highlighted - 1, visible.length));
    else if (key.downArrow) setAt(wrapped(highlighted + 1, visible.length));
    else if (key.return) {
      const row = visible[highlighted];

      if (row === undefined || row.refused !== undefined) return;

      const chosen = row.choose();

      if ("name" in chosen) setNaming({ prompt: chosen.name, key: row.key });
      else onSettle(chosen, row.key);
    } else if (key.escape) {
      if (filter !== "") {
        setFilter("");
        setAt(0);
      } else back?.();
    } else if (key.backspace || key.delete) {
      setFilter((current) => current.slice(0, -1));
      setAt(0);
    } else if (!(key.ctrl || key.meta || key.tab || key.leftArrow || key.rightArrow) && input !== "") {
      setFilter((current) => current + input);
      setAt(0);
    }
  });

  if (naming !== null) {
    return (
      <NameAsk
        prompt={naming.prompt}
        initial={rememberedName}
        back={() => setNaming(null)}
        backLabel="esc back to the list"
        onSettle={(settled, name) => onSettle(settled, naming.key, name)}
      />
    );
  }

  const start = Math.max(0, Math.min(highlighted - 3, visible.length - shownRows));
  const shown = visible.slice(start, start + shownRows);
  const columns = columnsOf(rows);
  // A row goes in the room the terminal leaves it after `  ❯ `, one column spare: a row never wraps.
  const room = terminal.columns - 1 - "  ❯ ".length;
  const aside = visible[highlighted]?.aside;

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{prompt.title}</Styled>
        {prompt.subtitle === undefined ? "" : <Dim>{`  ${prompt.subtitle}`}</Dim>}
      </Line>
      {visible.length === 0 ? <Hints>{`no match for "${filter}"`}</Hints> : null}
      {shown.map((row, index) => {
        const on = start + index === highlighted;

        if (row.refused !== undefined) {
          // Why the row can't be picked stands where a note would, and gives way as a note does.
          const fitted = fittedRow({ label: row.label, detail: row.detail, note: row.refused }, { ...columns, tag: 0 }, room);

          return (
            <Text key={row.key} wrap="truncate-end">
              <Styled hue="cyan">{on ? "  ❯ " : "    "}</Styled>
              <Dim>{`${fitted.label}${fitted.detail}${fitted.note}`}</Dim>
            </Text>
          );
        }

        const fitted = fittedRow(row, columns, room);

        return (
          <Text key={row.key} wrap="truncate-end">
            <Styled hue="cyan">{on ? "  ❯ " : "    "}</Styled>
            {fitted.label}
            <Dim>{fitted.detail}</Dim>
            {row.tag === undefined ? fitted.tag : <Styled {...(row.tagHue === undefined ? { dim: true } : { hue: row.tagHue })}>{fitted.tag}</Styled>}
            {fitted.note === "" ? "" : <Styled hue="yellow">{fitted.note}</Styled>}
          </Text>
        );
      })}
      {visible.length > shown.length ? <Hints>{`${visible.length - shown.length} more · type to filter`}</Hints> : null}
      {aside === undefined ? null : (
        <Text>
          {"      "}
          {aside}
        </Text>
      )}
      <Text>
        {"      "}
        <Dim>filter </Dim>
        {filter}
        <Styled hue="cyan">▏</Styled>
        <Dim>{`   ${footer(back !== null, "↑↓ move · ⏎ select")}`}</Dim>
      </Text>
    </Box>
  );
}

/** The esc answer of a flow's `choose` question: no option's key. */
const goBack = "\u0000back";

/** A `choose` question in the flow: ⏎ settles the highlighted answer, esc goes back; ctrl+c is the flow's. */
function FlowChoose<T>({ prompt, remembered, back, onSettle }: { prompt: ChoosePrompt<T>; remembered: string | undefined; back: (() => void) | null; onSettle: (settled: Settled<T>, key: string) => void }) {
  const at = (key: string | undefined) => prompt.options.findIndex((option) => option.key === key);
  const start = Math.max(0, at(remembered) === -1 ? at(prompt.start) : at(remembered));

  return (
    <Choose<string>
      question={{
        title: prompt.title,
        ...(prompt.subtitle !== undefined && { subtitle: prompt.subtitle }),
        options: prompt.options.map((option) => ({ value: option.key, label: option.label, ...(option.cost !== undefined && { cost: option.cost }), ...(option.detail !== undefined && { detail: option.detail }), ...(option.more !== undefined && { more: option.more }), ...(option.refused !== undefined && { refused: option.refused }) })),
        start,
        escape: back === null ? undefined : { value: goBack, label: "back" },
        answered: () => null,
      }}
      finish={{
        done: (key) => {
          const option = prompt.options.find((entry) => entry.key === key);

          if (option === undefined) back?.();
          else onSettle(option.answer(), key);
        },
        cancel: () => undefined,
      }}
    />
  );
}

type Answered<T> = { id: string; settled: Settled<T>; asked: boolean };

/**
 * What a flow of questions was answered with, kept by its caller: asking
 * the flow again with it starts at its last question asked, as a deploy
 * does after no to its Plan.
 */
export type Trail<T> = {
  answered: Answered<T>[];
  /** What each question was answered with last, so going back starts there. */
  memory: Map<string, { key?: string | undefined; name?: string | undefined }>;
  /** What each question was last asked with and how it was put: going back to it puts it the same way, without reading Azure again. */
  lastAsked: Map<string, { answers: T; prompt: Prompt<T> }>;
  /** From which answer on the flow's last frame drew their lines: those before it were on the screen already. */
  shownFrom: number;
  /** Whether the last frame's lines were taken off the screen since: asked again, the flow draws every answer again itself. */
  answersErased: boolean;
  /** Whether the whole screen was cleared for it (the lines didn't all show): what came before the flow is drawn again too. */
  screenCleared: boolean;
};

/** A flow's trail before it is asked. */
export function newTrail<T>(): Trail<T> {
  return { answered: [], memory: new Map(), lastAsked: new Map(), shownFrom: 0, answersErased: false, screenCleared: false };
}

/** Whether a flow asked anything: whether there is a question to go back to. */
export function askedAny<T>(trail: Trail<T>): boolean {
  return trail.answered.some((entry) => entry.asked);
}

/** How many lines the flow's last frame left: its answers' lines from where it started drawing them. */
export function linesOfAnswers<T>(io: Io, trail: Trail<T>): number {
  return trail.answered.slice(trail.shownFrom).reduce((sum, entry) => sum + lineCount(io, entry.settled.line), 0);
}

type FlowFinish<T> = Finish<T> & { fail: (error: Error) => void };

/** Esc at a flow's first question, for a flow that goes back to what came before it: `askQuestions` rejects with it. */
export class WentBack extends Error {}

function Flow<T>({ initial, questions, trail, leave, finish }: { initial: T; questions: Question<T>[]; trail: Trail<T>; leave: (() => void) | null; finish: FlowFinish<T> }) {
  // Asked again: from the last question asked, the answers before it kept. Their lines are on the screen already, above what came after, unless they were taken off it to be drawn again.
  const resumed = trail.answered.slice(0, Math.max(0, trail.answered.findLastIndex((entry) => entry.asked)));
  const [answered, setAnswered] = useState<Answered<T>[]>(resumed);
  // The answers whose lines show: going back past the first of them shows those from there on.
  const [shownFrom, setShownFrom] = useState(trail.answersErased ? 0 : resumed.length);
  const [prompt, setPrompt] = useState<{ at: number; prompt: Prompt<T> } | null>(null);
  const { memory, lastAsked } = trail;
  const answers = answered.at(-1)?.settled.answers ?? initial;
  const at = answered.length;
  const question = questions[at];
  // Left with ctrl+c: the open question goes, the answers given stay in the scrollback.
  const [left, setLeft] = useState(false);

  useCancel(() => {
    setLeft(true);
    finish.cancel();
  });

  useEffect(() => {
    trail.answered = answered;
    trail.shownFrom = shownFrom;

    if (question === undefined) {
      // Every question answered on its own, with no line: the flow leaves no blank line (the Previews login asked after the grid).
      finish.done(answers, shownFrom === 0 && answered.every((entry) => !entry.asked && (entry.settled.line === null || entry.settled.line === undefined)));

      return undefined;
    }

    let live = true;

    const show = (next: Prompt<T>) => {
      if ("auto" in next) setAnswered((current) => [...current, { id: question.id, settled: next.auto, asked: false }]);
      else setPrompt({ at, prompt: next });
    };

    const earlier = lastAsked.get(question.id);

    if (earlier?.answers === answers) {
      show(earlier.prompt);

      return undefined;
    }

    setPrompt(null);
    question.ask(answers).then((next) => {
      if (!live) return;

      lastAsked.set(question.id, { answers, prompt: next });
      show(next);
    }, finish.fail);

    return () => {
      live = false;
    };
  }, [answered]);

  const asked = answered.findLastIndex((entry) => entry.asked);

  const back =
    asked < 0
      ? leave === null
        ? null
        : () => {
            setLeft(true);
            leave();
          }
      : () => {
          setAnswered((current) => current.slice(0, asked));
          setShownFrom((current) => Math.min(current, asked));
        };

  const settle = (settled: Settled<T>, key?: string, name?: string) => {
    if (question === undefined) return;

    memory.set(question.id, { key, name });
    setAnswered((current) => [...current, { id: question.id, settled, asked: true }]);
  };

  const remembered = question === undefined ? undefined : memory.get(question.id);
  const current = prompt?.at === at ? prompt.prompt : null;

  return (
    <Box flexDirection="column">
      {answered.slice(shownFrom).map((entry) => (
        <Box key={entry.id}>{entry.settled.line}</Box>
      ))}
      {question === undefined || left ? null : current === null ? (
        <Waiting>{"readingFor" in question ? question.readingFor(answers) : question.reading}</Waiting>
      ) : "pick" in current ? (
        <SearchPick key={`${question.id}-${at}`} prompt={current.pick} remembered={remembered?.key} rememberedName={remembered?.name ?? ""} back={back} onSettle={settle} />
      ) : "name" in current ? (
        <NameAsk key={`${question.id}-${at}`} prompt={current.name} initial={remembered?.name ?? current.name.initial ?? ""} back={back} backLabel="esc back" onSettle={(settled, name) => settle(settled, undefined, name)} />
      ) : "choose" in current ? (
        <FlowChoose key={`${question.id}-${at}`} prompt={current.choose} remembered={remembered?.key} back={back} onSettle={(settled, key) => settle(settled, key)} />
      ) : "tick" in current ? (
        // Nothing ticked each time it is asked: what was ticked before going back isn't kept.
        <Checklist key={`${question.id}-${at}`} question={{ ...current.tick, escape: back === null ? null : "back" }} onDone={(ticked) => settle(current.tick.answer(ticked))} onEscape={() => back?.()} />
      ) : "screen" in current ? (
        <Box key={`${question.id}-${at}`} flexDirection="column">
          {current.screen({ back, settle: (settled) => settle(settled) })}
        </Box>
      ) : null}
    </Box>
  );
}

/**
 * Asks `questions` in order on one screen, starting from `initial`, or
 * from the last question asked when `trail` holds an earlier asking's
 * answers; returns the answers, and keeps them in `trail`. ctrl+c rejects
 * with `cancelled`; a question that can't read its choices rejects with
 * its error.
 */
export async function askQuestions<T>(io: Io, initial: T, questions: Question<T>[], cancelled: Cancelled, trail: Trail<T> = newTrail(), leave?: WentBack): Promise<T> {
  let failure: Error | null = null;

  return ask<T>(io, (finish) => (
    <Flow
      initial={initial}
      questions={questions}
      trail={trail}
      leave={
        leave === undefined
          ? null
          : () => {
              failure = leave;
              (finish.back ?? finish.cancel)();
            }
      }
      finish={{
        ...finish,
        fail: (error) => {
          failure = error;
          finish.cancel();
        },
      }}
    />
  )).catch((error: Error) => Promise.reject(failure ?? (error instanceof Cancelled ? cancelled : error)));
}

function Confirm({ question, noGoesBack, finish, byDefault = true }: { question: string; noGoesBack: boolean; finish: Finish<boolean>; byDefault?: boolean }) {
  const [answer, setAnswer] = useState<boolean | null>(null);
  // y or n shows in the field; only Enter answers, with the default (yes, unless the question says no) for an empty field.
  const [typed, setTyped] = useState<"y" | "n" | "">("");

  useCancel(finish.cancel);

  useInput((input, key) => {
    if (answer !== null) return;

    if (key.return) {
      const yes = typed === "" ? byDefault : typed === "y";

      setAnswer(yes);
      finish.done(yes);
    } else if (key.backspace || key.delete) {
      setTyped("");
    } else if (input.toLowerCase() === "y" || input.toLowerCase() === "n") {
      setTyped(input.toLowerCase() === "y" ? "y" : "n");
    }
  });

  if (answer === false && noGoesBack) return wentBackLine(question);

  if (answer !== null) return answeredLine(question, answer);

  return (
    <Line mark="ask">
      {`${question} `}
      <Dim>{byDefault ? "(Y/n) " : "(y/N) "}</Dim>
      {typed}
      <Styled hue="cyan">▏</Styled>
    </Line>
  );
}

/** What a yes-or-no question leaves on the screen once answered (a no that goes back aside), with a dim `note` after the answer when given. */
export function answeredLine(question: string, answer: boolean, note?: string) {
  return (
    <Line mark={answer ? "ok" : "failed"}>
      {`${question} `}
      <Styled hue="cyan">{answer ? "yes" : "no"}</Styled>
      {note === undefined ? "" : <Dim>{`  ${note}`}</Dim>}
    </Line>
  );
}

/** A yes-or-no question, yes on ⏎; no, or ctrl+c, rejects with `cancelled`. */
export async function confirm(io: Io, question: string, cancelled: Cancelled): Promise<void> {
  if (!(await askYesNo(io, question, false, cancelled))) throw cancelled;
}

/** A yes-or-no question, no on ⏎ (`(y/N)`), for a removal that can't be undone (`preview rm`); no, or ctrl+c, rejects with `cancelled`. */
export async function confirmNoByDefault(io: Io, question: string, cancelled: Cancelled): Promise<void> {
  if (!(await askNoByDefault(io, question, cancelled))) throw cancelled;
}

/** A yes-or-no question, no on ⏎ (`(y/N)`), whose no is an answer the command goes on from (`ci init`'s GitHub login OK): false for no. ctrl+c rejects with `cancelled`. */
export async function askNoByDefault(io: Io, question: string, cancelled: Cancelled): Promise<boolean> {
  return ask<boolean>(io, (finish) => <Confirm question={question} noGoesBack={false} finish={finish} byDefault={false} />).catch((error: Error) => Promise.reject(error instanceof Cancelled ? cancelled : error));
}

/** What `confirmOrBack` leaves on the screen once answered no. */
export function wentBackLine(question: string) {
  return (
    <Line mark="back">
      {`${question} `}
      <Styled hue="cyan">no</Styled>
      <Dim> · back to the last question</Dim>
    </Line>
  );
}

/** A yes-or-no question, yes on ⏎, whose no goes back to the question before it: false for no. ctrl+c rejects with `cancelled`. */
export async function confirmOrBack(io: Io, question: string, cancelled: Cancelled): Promise<boolean> {
  return askYesNo(io, question, true, cancelled);
}

async function askYesNo(io: Io, question: string, noGoesBack: boolean, cancelled: Cancelled): Promise<boolean> {
  return ask<boolean>(io, (finish) => <Confirm question={question} noGoesBack={noGoesBack} finish={finish} />).catch((error: Error) => Promise.reject(error instanceof Cancelled ? cancelled : error));
}

/**
 * Asks a question with a few fixed answers, the `start` one highlighted;
 * returns the answer picked. ctrl+c rejects with `cancelled`. Values are
 * never part of a question: `about` names keys and files only.
 */
export async function choose<T>(io: Io, question: Choosing<T>, cancelled: Cancelled): Promise<T> {
  return ask<T>(io, (finish) => <Choose question={question} finish={finish} />).catch((error: Error) => Promise.reject(error instanceof Cancelled ? cancelled : error));
}
