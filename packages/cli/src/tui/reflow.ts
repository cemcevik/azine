// A live frame that the terminal reflowed is erased by the rows it takes now.
//
// When a window narrows, Ink erases its last frame by that frame's line count.
// Most terminals reflow on a resize: VS Code's (xterm.js), iTerm2, Terminal,
// Windows Terminal, GNOME Terminal, Konsole, kitty, WezTerm, tmux and GNU
// screen. In those, a line wider than the new width already takes more than one row, so
// Ink's erase leaves the top rows of the frame behind. Each step of a drag
// leaves another copy.
//
// Before Ink erases, `followReflow` erases the rows the frame takes at the new
// width, then puts the cursor where Ink's own erase ends on blank rows.
//
// A terminal that cuts its rows instead of reflowing (xterm, st, the Linux
// console) keeps the frame on its line count. There Ink's erase
// is right, so `followReflow` does nothing.
import type { Io } from "../cli.ts";

const escape = "\u001B";
const csi = `${escape}[`;

/** What a terminal sends: a control sequence, a string sequence (OSC and kin) or other escape, or one character. */
type Piece = { csi: { params: string; final: string } } | { skip: true } | { char: string };

/** Reads one CSI sequence starting at `index` (after ESC [): its parameter and intermediate bytes, and its final byte. */
function csiAt(characters: string[], index: number) {
  let end = index;

  while (end < characters.length && (characters[end] ?? "") >= " " && (characters[end] ?? "") <= "?") end += 1;

  const piece: Piece = { csi: { params: characters.slice(index, end).join(""), final: characters[end] ?? "" } };

  return { piece, next: end + 1 };
}

/** Reads one string sequence starting at `index` (after ESC ]): it ends with BEL or ESC \. */
function stringAt(characters: string[], index: number): number {
  let end = index;

  while (end < characters.length && characters[end] !== "\u0007" && characters[end] !== escape) end += 1;

  return characters[end] === escape ? end + 2 : end + 1;
}

/**
 * Splits what azine writes to the terminal into pieces. The tests' model
 * of a terminal keeps a reader of its own on purpose,
 * and the two differ: this one only measures the rows a frame takes, so a
 * CSI's bytes stay one parameter string and DCS and APC strings (ESC P,
 * ESC _) are skipped whole; the tests' model reads a terminal, reading a CSI's
 * private marker (`?` of a cursor show or hide) apart. Sharing one would
 * have the tests check azine's reading against itself.
 */
export function* piecesOf(text: string): Generator<Piece> {
  const characters = [...text];
  let index = 0;

  while (index < characters.length) {
    const character = characters[index] ?? "";
    const next = characters[index + 1] ?? "";

    if (character !== escape) {
      index += 1;
      yield { char: character };
    } else if (next === "[") {
      const read = csiAt(characters, index + 2);

      index = read.next;
      yield read.piece;
    } else if (next === "]" || next === "P" || next === "_") {
      index = stringAt(characters, index + 2);
      yield { skip: true };
    } else {
      index += 2;
      yield { skip: true };
    }
  }
}

/**
 * The rows of a live frame, as Ink wrote them, from the frame's top down to
 * the cursor: each row's width. The rows count from where the cursor was
 * when the frame first drew, and Ink never moves above that row.
 */
class FrameRows {
  private widths: number[] = [0];
  private row = 0;
  private column = 0;

  /** The widths of the rows above the cursor: the frame Ink would erase. */
  above(): number[] {
    return this.widths.slice(0, this.row);
  }

  write(text: string): void {
    for (const piece of piecesOf(text)) {
      if ("csi" in piece) this.sequence(piece.csi);
      else if ("char" in piece) this.character(piece.char);
    }
  }

  private character(char: string): void {
    if (char === "\r") {
      this.column = 0;
    } else if (char === "\n") {
      // The terminal turns a line feed into a carriage return and a line feed (onlcr).
      this.row += 1;
      this.column = 0;
      this.widths[this.row] ??= 0;
    } else if (char >= " ") {
      this.column += Bun.stringWidth(char);
      this.widths[this.row] = Math.max(this.widths[this.row] ?? 0, this.column);
    }
  }

  private sequence({ params, final }: { params: string; final: string }): void {
    // Modes (`?25l`, synchronised output) and colours change no row.
    if (params.startsWith("?") || final === "m") return;

    const count = Math.max(1, Number(params.split(";")[0] || "1"));

    if (final === "A") this.row = Math.max(0, this.row - count);
    else if (final === "B") this.row += count;
    else if (final === "G") this.column = count - 1;
    else if (final === "K") this.widths[this.row] = params === "2" ? 0 : Math.min(this.widths[this.row] ?? 0, this.column);
    else if (final === "J") this.widths = [...this.widths.slice(0, this.row), Math.min(this.widths[this.row] ?? 0, this.column)];

    this.widths[this.row] ??= 0;
  }
}

/**
 * Whether the terminal azine runs in reflows its lines on a resize, by what
 * it sets in the environment.
 *
 * Source: Claude Code 2.1.337's measured terminal table (its bundled JS, read
 * 2026-12-06) marks VS Code (xterm.js), iTerm, tmux, kitty and
 * GNU screen 4.9.1 and 5.0.2 as reflowing, and xterm and st as cutting their
 * rows. xterm sets XTERM_VERSION; st sets TERM to st or st-256color.
 * The Linux console (TERM=linux) is not in that table and has not been
 * measured: it is taken to cut its rows.
 * tmux reflows itself and sets TMUX, though when started from xterm it keeps
 * xterm's XTERM_VERSION. Every other terminal is taken to reflow.
 *
 * Asking the terminal its name and version (XTVERSION) would be more robust
 * than the environment, and is the later option: Claude Code asks first and
 * falls back to the environment.
 */
export function reflows(env: Io["env"]): boolean {
  if (env.TMUX !== undefined) return true;

  const term = env.TERM ?? "";

  return env.XTERM_VERSION === undefined && term !== "linux" && term !== "st" && !term.startsWith("st-");
}

/**
 * Rows a frame of rows `widths` wide takes at `columns` once the terminal
 * reflowed it: a row wider than the terminal goes on in the next.
 */
function rowsAt(widths: number[], columns: number): number {
  return widths.reduce((sum, width) => sum + Math.max(1, Math.ceil(width / columns)), 0);
}

/** The terminal's width now, asked of the console where it can be (`getWindowSize`), else as last told. */
function widthNow(stdout: Io["terminal"]["stdout"]): number {
  return stdout.getWindowSize?.()[0] ?? stdout.columns ?? 0;
}

/**
 * Tracks the live frame Ink writes to the terminal, and on a narrowing erases
 * the rows the reflowed frame takes before Ink erases it by its line count.
 * Returns what stops it.
 *
 * On Windows the width is also checked before each frame goes out, in case
 * stdout's `resize` never comes there (whether Bun sends it on Windows
 * is unchecked).
 * A width already followed is not followed twice.
 */
export function followReflow(io: Pick<Io, "tty" | "env" | "terminal">, platform: NodeJS.Platform = process.platform): () => void {
  const { stdout } = io.terminal;

  if (!io.tty || !reflows(io.env)) return () => undefined;

  const frame = new FrameRows();
  const { write } = stdout;
  const send = write.bind(stdout);
  let columns = stdout.columns ?? 0;

  const resized = (now = stdout.columns ?? 0) => {
    const above = frame.above();
    const taken = rowsAt(above, now);

    // Up to the frame's top row as reflowed, erase down, then down again as far as Ink will go up: its erase meets only blank rows.
    if (now > 0 && now < columns && taken > above.length) send(`${csi}${taken}A\r${csi}J${csi}${above.length}B`);

    columns = now;
  };

  // Ink writes its frames through stdout.write; each one is tracked on its way out.
  Reflect.set(stdout, "write", (...args: Parameters<typeof send>) => {
    if (platform === "win32") {
      const now = widthNow(stdout);

      if (now !== columns) resized(now);
    }

    frame.write(String(args[0]));

    return send(...args);
  });
  const onResize = () => resized();

  stdout.prependListener("resize", onResize);

  return () => {
    stdout.off("resize", onResize);
    Reflect.set(stdout, "write", write);
  };
}
