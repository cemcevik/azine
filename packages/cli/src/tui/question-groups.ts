import { goBackOver, goBackToLine } from "./look.tsx";
import { askedAny, linesOfAnswers, newTrail, WentBack } from "./questions.tsx";
import { standingFrom, standingLines } from "./standing.ts";

import type { Io } from "../cli.ts";
import type { WentBackOver } from "./look.tsx";
import type { Trail } from "./questions.tsx";

// A command that asks some questions, works out more from the answers, and
// then asks more has several flows, one after another. Within one, esc goes
// one question back. Here it does between them too: at a flow's first
// question, and at the question under a Plan, it goes to the last question
// of the flow before that asked one.

/** One flow of a command's questions: its trail, and what it came to, which stands until someone goes back to it or past it. */
export class QuestionGroup<T, R = T> {
  readonly trail: Trail<T> = newTrail<T>();
  /** Whether asking it again draws all that stands above it too, so a screen its lines have left is cleared for it. */
  readonly drawsAll: boolean;
  private outcome: { value: R } | null = null;

  constructor({ drawsAll = false }: { drawsAll?: boolean } = {}) {
    this.drawsAll = drawsAll;
  }

  /** To start on what `earlier` was answered with, though nothing of it stands. */
  startingOn(earlier: QuestionGroup<T, R> | undefined): this {
    for (const [id, answer] of earlier?.trail.memory ?? []) this.trail.memory.set(id, answer);

    return this;
  }

  /** What it came to; `put` asks it when nothing stands. */
  async settled(put: (trail: Trail<T>) => Promise<R>): Promise<R> {
    this.outcome ??= { value: await put(this.trail) };

    return this.outcome.value;
  }

  hasAsked(): boolean {
    return this.outcome !== null && askedAny(this.trail);
  }

  lines(io: Io): number {
    return linesOfAnswers(io, this.trail);
  }

  /** To be asked again from its last question on, the answers before it kept. */
  reopen(went: WentBackOver | "nothing to erase"): void {
    this.outcome = null;
    this.trail.answersErased = went === "back in place" || went === "back cleared";
    this.trail.screenCleared = went === "back cleared";
  }

  /** To be asked anew, as an answer before it may change. Each question still starts on what it was answered with. */
  forget(): void {
    this.outcome = null;
    this.trail.answered = [];
    this.trail.lastAsked.clear();
  }

  /** Its lines aren't right above the cursor any more: nothing takes them off the screen. */
  leaveLines(): void {
    this.trail.shownFrom = this.trail.answered.length;
  }
}

/** What GroupsInTurn holds of a group, whatever its answers are. */
type AnyGroup = Pick<QuestionGroup<unknown>, "drawsAll" | "hasAsked" | "lines" | "reopen" | "forget" | "leaveLines">;

/** Thrown by a way back, for `untilAnswered` to run the command's questions again. */
class AskAgain extends Error {}

/** A command's groups of questions, in the order they are asked, with the way back from each to the one before. */
export class GroupsInTurn {
  private passed: AnyGroup[] = [];

  /** `before`: whether something asked before the first group is gone back to by a `WentBack`. */
  constructor(
    private readonly io: Io,
    private readonly before: boolean,
  ) {}

  /** Runs `command`, which asks its groups by `ask`, and again from the top each time a person goes back: a group whose answers stand isn't asked. */
  async untilAnswered<R>(command: () => Promise<R>): Promise<R> {
    for (;;) {
      this.passed = [];

      try {
        return await command();
      } catch (error) {
        if (!(error instanceof AskAgain)) throw error;
      }
    }
  }

  /** Whether a group so far asked anything. */
  get canGoBack(): boolean {
    return this.passed.some((group) => group.hasAsked());
  }

  /** What esc at the next group's first question rejects with; undefined where it has nothing to go back to. */
  get leave(): WentBack | undefined {
    return this.canGoBack || this.before ? new WentBack() : undefined;
  }

  /** The group's outcome: `put` asks it, by its trail and with `leave` for its first question, unless its answers stand. */
  async ask<T, R>(group: QuestionGroup<T, R>, put: (trail: Trail<T>, leave: WentBack | undefined) => Promise<R>): Promise<R> {
    try {
      const value = await group.settled((trail) => put(trail, this.leave));

      this.passed.push(group);

      return value;
    } catch (error) {
      if (!(error instanceof WentBack) || !this.canGoBack) throw error;

      group.forget();

      return this.goBack(0);
    }
  }

  /** Goes back to the last question asked: the lines of its group's answers and all below them, the last `under` among them, come off the screen, to be drawn again. */
  goBack(under: number): never {
    const at = this.passed.findLastIndex((group) => group.hasAsked());
    const group = this.passed[at];

    if (group === undefined) throw new WentBack();

    const lines = this.passed.slice(at).reduce((sum, passed) => sum + passed.lines(this.io), under);
    const went = lines === 0 ? "nothing to erase" : goBackOver(this.io, lines, group.drawsAll);

    group.reopen(went);

    for (const later of this.passed.slice(at + 1)) later.forget();

    if (went === "back") for (const earlier of this.passed.slice(0, at)) earlier.leaveLines();

    throw new AskAgain();
  }
}

/** What a question asked on its own is put with: what esc rejects with, undefined where nothing was asked before it; what it was answered with last; and the trail of one that asks more than one thing. */
export type Turn<T, A = never> = { leave: WentBack | undefined; before: T | undefined; trail: Trail<A> };

/** One question asked on its own: its answer, which stands until someone goes back to it, with the lines it left on the screen. */
export class AskedOnce<T, A = never> {
  private readonly trail = newTrail<A>();
  private standing: { value: T; lines: string } | null = null;
  private before: T | undefined;

  /** Its answer: `put` asks it, unless its answer stands, whose lines are then written again. */
  async answer(io: Io, leave: WentBack | undefined, put: (turn: Turn<T, A>) => Promise<T>): Promise<T> {
    if (this.standing !== null) {
      io.stdout(this.standing.lines);

      return this.standing.value;
    }

    const from = standingLines(io);
    const value = await put({ leave, before: this.before, trail: this.trail });

    this.standing = { value, lines: standingFrom(io, from) };
    this.before = value;

    return value;
  }

  reopen(): void {
    this.standing = null;
    this.trail.answersErased = true;
  }
}

/**
 * A command's questions asked one by one while it reads and works things out
 * between them, before it changes anything. Going back to one takes all that
 * the command wrote off the screen and runs it again from its start: the
 * answers before that question stand, and are written again where they were.
 */
export class QuestionsBefore {
  private passed: Pick<AskedOnce<unknown>, "reopen">[] = [];
  private readonly from: number;

  /** `before`: whether something asked before the command is gone back to by a `WentBack`. */
  constructor(
    private readonly io: Io,
    private readonly before: boolean,
  ) {
    this.from = standingLines(io);
  }

  /** Runs `command`, and again each time a person goes back to one of its questions; a `WentBack` from its first one is the caller's. */
  async untilAnswered<R>(command: () => Promise<R>): Promise<R> {
    for (;;) {
      this.passed = [];

      try {
        return await command();
      } catch (error) {
        const last = this.passed.at(-1);

        if (!(error instanceof WentBack) || last === undefined) throw error;

        goBackToLine(this.io, this.from);
        last.reopen();
      }
    }
  }

  /** What esc at the next question rejects with; undefined where it has nothing to go back to. */
  get leave(): WentBack | undefined {
    return this.before || this.passed.length > 0 ? new WentBack() : undefined;
  }

  async ask<T, A = never>(question: AskedOnce<T, A>, put: (turn: Turn<T, A>) => Promise<T>): Promise<T> {
    const value = await question.answer(this.io, this.leave, put);

    this.passed.push(question);

    return value;
  }
}
