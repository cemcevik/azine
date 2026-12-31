import { useState } from "react";

import { Box, Text, useInput } from "ink";

import { Dim, Hints, Line, Styled, useCancel, WholeRow, wrapped } from "./look.tsx";

import type { Finish, Hue } from "./look.tsx";
import type { ReactNode } from "react";

// A question with a few fixed answers, on its own screen (`choose` in
// questions.tsx) or in place of a checklist (its nothing-ticked follow-up):
// ↑↓ move, ⏎ picks.

/** One answer to a `choose` question. */
export type Option<T> = {
  value: T;
  label: string;
  /** What the answer costs, as `$` marks in their own green column before the detail. */
  cost?: string;
  detail?: string;
  /** Lines under the detail, in its column: dim, or in a hue (a warning's yellow), each indented by its leading spaces (as the sign-in prompt's). */
  more?: { text: string; hue?: Hue }[];
  /** Why the answer can't be taken here: the row is greyed out with this in place of its detail, and ⏎ on it does nothing. */
  refused?: string;
};

/** A question with a few fixed answers, shown with what it is about. */
export type Choosing<T> = {
  title: string;
  subtitle?: string;
  /** What a person needs to know to answer, in a sentence or two: dim, under the title, wrapped to the terminal. */
  explanation?: string;
  /** What the question is about, between its title and its answers: names, never a secret's value. */
  about?: ReactNode;
  options: Option<T>[];
  /** The answer highlighted to start with, so ⏎ alone takes it; null for none, so ⏎ takes nothing until ↑↓ highlights one (a question with no default). */
  start?: number | null;
  /** What esc answers, and what the keys line calls it (`esc back`); without it, esc does nothing. */
  escape?: { value: T; label: string } | undefined;
  /** The `✓` line the question collapses to once answered. */
  answered: (value: T) => ReactNode;
};

/** `back`: esc goes to the question before this one, in place of the question's own `escape`. */
export function Choose<T>({ question, finish, back }: { question: Choosing<T>; finish: Finish<T>; back?: (() => void) | undefined }) {
  const { options } = question;
  const [at, setAt] = useState(question.start === null ? -1 : (question.start ?? 0));
  const [answer, setAnswer] = useState<{ value: T } | null>(null);
  const width = Math.max(0, ...options.map((option) => option.label.length)) + 2;
  const costWidth = Math.max(0, ...options.map((option) => (option.cost ?? "").length));

  const escape = back === undefined ? question.escape?.label : "back";

  useCancel(finish.cancel);

  useInput((_input, key) => {
    if (answer !== null) return;

    const take = (value: T) => {
      setAnswer({ value });
      finish.done(value);
    };

    if (key.escape && back !== undefined) back();
    else if (key.escape && question.escape !== undefined) take(question.escape.value);
    else if (key.upArrow) setAt((current) => wrapped((current === -1 ? 0 : current) - 1, options.length));
    else if (key.downArrow) setAt((current) => wrapped(current + 1, options.length));
    else if (key.return) {
      const option = options[at];

      if (option !== undefined && option.refused === undefined) take(option.value);
    }
  });

  if (answer !== null) return <Box flexDirection="column">{question.answered(answer.value)}</Box>;

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{question.title}</Styled>
        {question.subtitle === undefined ? "" : <Dim>{`  ${question.subtitle}`}</Dim>}
      </Line>
      {question.explanation === undefined ? null : (
        <WholeRow head="    " lead={4} under={4}>
          <Dim>{question.explanation}</Dim>
        </WholeRow>
      )}
      {question.about ?? null}
      {/* A detail too long for the terminal wraps under itself, not under the label. */}
      {options.map((option, index) => (
        <Box key={`${index}-${option.label}`}>
          <Box flexShrink={0}>
            <Text>
              <Styled hue="cyan">{index === at ? "  ❯ " : "    "}</Styled>
              {option.refused === undefined ? option.label.padEnd(width) : <Dim>{option.label.padEnd(width)}</Dim>}
              {costWidth === 0 ? "" : <Styled hue="green">{(option.cost ?? "").padEnd(costWidth + 2)}</Styled>}
            </Text>
          </Box>
          {/* A word at a time, as Hints lays out its keys, so a wrapped line never starts with the space it broke at. */}
          <Box flexDirection="column">
            <Box flexWrap="wrap">
              {(option.refused ?? option.detail ?? "").split(" ").map((word, at, words) => (
                <Dim key={`${at}-${word}`}>{at < words.length - 1 ? `${word} ` : word}</Dim>
              ))}
            </Box>
            {option.refused === undefined
              ? (option.more ?? []).map((line, at) => <Text key={`${at}-${line.text}`}>{line.hue === undefined ? <Dim>{line.text}</Dim> : <Styled hue={line.hue}>{line.text}</Styled>}</Text>)
              : null}
          </Box>
        </Box>
      ))}
      {/* Every answer greyed out: ⏎ takes none, so the keys line doesn't offer it. */}
      <Hints>{`↑↓ move${options.every((option) => option.refused !== undefined) ? "" : " · ⏎ select"}${escape === undefined ? "" : ` · esc ${escape}`} · ctrl+c cancel`}</Hints>
    </Box>
  );
}
