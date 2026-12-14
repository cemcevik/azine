// A deploy's conflicts: a setting changed both in `azine.json`
// and in Azure since the last deploy. `--prefer-file` / `--prefer-azure`
// settle every one; else a terminal asks per setting before "Deploy to
// production?", as a stacked select, and a production deploy off a
// terminal stops with DRIFT_CONFLICT before any write. The Plan is settled
// by the engine's `settleConflicts`, without reading Azure again.

import { AzineError, conflictsOf, plain, settleConflicts } from "@azine/engine";

import { fieldName, valueAlone } from "./drift-words.ts";
import { nothingCreated } from "./deploy-screens.tsx";
import { Dim, Line } from "./tui/look.tsx";
import { askQuestions, WentBack } from "./tui/questions.tsx";

import type { ConflictSide, Plan, PlanConflict } from "@azine/engine";
import type { FlagValues } from "./flag-values.ts";
import type { Io } from "./cli.ts";
import type { Question, Trail } from "./tui/questions.tsx";

/** Each conflict's answer, by `keyOf`. */
export type ConflictPicks = Record<string, ConflictSide>;

/** A conflict's key among the Plan's: its resource and field. */
function keyOf(conflict: PlanConflict): string {
  return `${conflict.resource}:${conflict.field}`;
}

/** The side `--prefer-file` / `--prefer-azure` names; null with neither (both is INVALID_ARGUMENTS earlier). */
function preferredSide(values: FlagValues): ConflictSide | null {
  if (values["prefer-file"] === true) return "file";

  return values["prefer-azure"] === true ? "azure" : null;
}

/** The Plan settled by `--prefer-file` / `--prefer-azure`, as it was without either. */
export function settledByFlag(plan: Plan, values: FlagValues): Plan {
  const side = preferredSide(values);

  return side === null ? plan : settleConflicts(plan, () => side);
}

/** Whether the Plan has a conflict left to settle. */
export function hasConflicts(plan: Plan): boolean {
  return conflictsOf(plan).length > 0;
}

/** DRIFT_CONFLICT: a production deploy off a terminal with a conflict neither flag settled. */
export function driftConflictError(plan: Plan): AzineError {
  const conflicts = conflictsOf(plan);
  const named = conflicts.map((conflict) => `${conflict.app}'s ${fieldName(conflict.field)}`).join(", ");

  return new AzineError("DRIFT_CONFLICT", `${named} changed both in azine.json and in Azure; azine deploy goes ahead only with --prefer-file or --prefer-azure`, {
    hint: "run azine deploy again with --prefer-file to keep azine.json's values or with --prefer-azure to keep Azure's",
    details: { conflicts: conflicts.map((conflict) => ({ app: conflict.app, stage: plan.stage, field: conflict.field, file: conflict.file, azure: conflict.azure })) },
  });
}

const sideWords: Record<ConflictSide, string> = { file: "azine.json's", azure: "Azure's" };

/** What an answered conflict leaves: `✓ crew-tty's CPU and memory  azine.json's 2 cores · 4Gi`. */
function answeredLine(conflict: PlanConflict, side: ConflictSide) {
  return (
    <Line mark="ok">
      <Dim>{`${plain(conflict.app)}'s ${fieldName(conflict.field)}`}</Dim>
      {`  ${sideWords[side]} ${plain(valueAlone(conflict.field, conflict[side]))}`}
    </Line>
  );
}

/** One question per conflict: `azine.json`'s value first, Azure's second. */
function conflictQuestion(conflict: PlanConflict): Question<ConflictPicks> {
  const values = { file: plain(valueAlone(conflict.field, conflict.file)), azure: plain(valueAlone(conflict.field, conflict.azure)) };
  const width = Math.max(values.file.length, values.azure.length) + 1;
  const sideWidth = sideWords.file.length + 2;

  const option = (side: ConflictSide, detail: string, answers: ConflictPicks) => ({
    key: side,
    label: `${sideWords[side].padEnd(sideWidth)}${values[side].padEnd(width)}`,
    detail,
    answer: () => ({ answers: { ...answers, [keyOf(conflict)]: side }, line: answeredLine(conflict, side) }),
  });

  return {
    id: keyOf(conflict),
    reading: "",
    ask: async (answers) => ({
      choose: {
        title: `${plain(conflict.app)}'s ${fieldName(conflict.field)} changed in azine.json and in Azure. Which one?`,
        options: [option("file", "replaces Azure's", answers), option("azure", "written to azine.json", answers)],
      },
    }),
  };
}

/**
 * Asks each conflict of the Plan in turn, from the last one asked when
 * `trail` holds an earlier asking (no to the deploy question goes back to
 * it), and returns the Plan settled with the answers. Esc goes back to the
 * conflict before; on the first it leaves without deploying, as ctrl+c
 * does.
 */
export async function askConflicts(io: Io, plan: Plan, trail: Trail<ConflictPicks>): Promise<Plan> {
  const conflicts = conflictsOf(plan);

  const picks = await askQuestions<ConflictPicks>(io, {}, conflicts.map(conflictQuestion), nothingCreated(), trail, new WentBack()).catch((error: Error) => {
    throw error instanceof WentBack ? nothingCreated() : error;
  });

  return settleConflicts(plan, (conflict) => picks[keyOf(conflict)] ?? "file");
}
