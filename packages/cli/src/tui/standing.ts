// What a command has left standing on the terminal, kept so that it can be
// drawn again.
//
// Lines that scrolled off the top of a terminal can't be erased. To take the
// last of them back, the screen is cleared and the lines above them are
// written again, as they were. They come from several places (the login,
// Detected, each question's answer), so what was written is read here rather
// than each of them asked to draw itself again.
import { piecesOf } from "./reflow.ts";

import type { Io } from "../cli.ts";

/** The rows written so far, with their colours, down to the cursor. */
class StandingRows {
  private rows: string[] = [""];
  private at = 0;
  /** The cursor is at the row's start: what is written next replaces the row. */
  private atStart = true;

  /** The rows above the cursor. */
  above(): string[] {
    return this.rows.slice(0, this.at);
  }

  write(text: string): void {
    for (const piece of piecesOf(text)) {
      if ("csi" in piece) this.sequence(piece.csi);
      else if ("char" in piece) this.character(piece.char);
    }
  }

  private character(char: string): void {
    if (char === "\r") {
      this.atStart = true;
    } else if (char === "\n") {
      this.at += 1;
      this.rows[this.at] ??= "";
      this.atStart = true;
    } else {
      this.add(char);
    }
  }

  private add(text: string): void {
    this.rows[this.at] = this.atStart ? text : `${this.rows[this.at] ?? ""}${text}`;
    this.atStart = false;
  }

  private sequence({ params, final }: { params: string; final: string }): void {
    const count = Math.max(1, Number(params.split(";")[0] || "1"));

    if (final === "m") {
      this.add(`\u001B[${params}m`);
    } else if (final === "A") {
      this.at = Math.max(0, this.at - count);
    } else if (final === "B") {
      this.at += count;

      while (this.rows.length <= this.at) this.rows.push("");
    } else if (final === "G") {
      this.atStart = count === 1;
    } else if (final === "K") {
      if (params === "2" || this.atStart) this.rows[this.at] = "";
    } else if (final === "J" && (params === "" || params === "0")) {
      this.rows.length = this.at + 1;

      if (this.atStart) this.rows[this.at] = "";
    } else if (final === "J" && params === "2") {
      this.rows = [""];
      this.at = 0;
    } else if (final === "H") {
      this.at = 0;
      this.atStart = true;
    }
  }
}

const standing = new WeakMap<Io["terminal"], StandingRows>();

/** Keeps what is written to the Io's terminal from here on, for `standingAbove`; nothing off a terminal. */
export function keepStanding(io: Pick<Io, "tty" | "terminal">): void {
  if (!io.tty || standing.has(io.terminal)) return;

  const { stdout } = io.terminal;
  const rows = new StandingRows();
  const send = stdout.write.bind(stdout);

  standing.set(io.terminal, rows);

  Reflect.set(stdout, "write", (...args: Parameters<typeof send>) => {
    rows.write(String(args[0]));

    return send(...args);
  });
}

/** How many lines stand above the cursor since they are kept (`keepStanding`); 0 when they aren't. */
export function standingLines(io: Pick<Io, "terminal">): number {
  return standing.get(io.terminal)?.above().length ?? 0;
}

/** What was written from line `from` down to the cursor, as it was. */
export function standingFrom(io: Pick<Io, "terminal">, from: number): string {
  return (standing.get(io.terminal)?.above() ?? []).slice(from).map((row) => `${row}\n`).join("");
}

/** What stands above the last `count` lines, as it was written; null when it wasn't kept, or not that far back. */
export function standingAbove(io: Pick<Io, "terminal">, count: number): string | null {
  const above = standing.get(io.terminal)?.above();

  if (above === undefined || above.length < count) return null;

  return above.slice(0, above.length - count).map((row) => `${row}\n`).join("");
}
