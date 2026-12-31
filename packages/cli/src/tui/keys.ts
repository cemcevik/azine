// Keys as a person pressed them, one at a time. A terminal hands over all
// it holds in one read, and over a slow connection, or after the machine
// froze, that is several keys. Ink takes a read's keys in one go and React
// draws what they change afterwards, so a screen would answer Enter with
// the row highlighted before the ↓ in front of it; and Ink reads letters
// and an Enter after them as one text, not as keys.

const escape = "\u001B";
const pasteStart = `${escape}[200~`;
const pasteEnd = `${escape}[201~`;

/** What follows Esc in the sequence a terminal sends for a key (CSI or SS3). */
const afterEscape = /\[[ -?]*[@-~]|O[@-~]/y;

/** Where the piece of `text` that starts at `from` ends: a pasted text with its marks, a key's sequence, or one character. */
function endOfPiece(text: string, from: number): number {
  if (text.startsWith(pasteStart, from)) return text.indexOf(pasteEnd, from) + pasteEnd.length;

  if (text[from] === escape) {
    afterEscape.lastIndex = from + 1;

    if (afterEscape.test(text)) return afterEscape.lastIndex;
  }

  return from + String.fromCodePoint(text.codePointAt(from) ?? 0).length;
}

/** The pieces of `text`, in which every paste is whole. */
function piecesOf(text: string): string[] {
  const pieces: string[] = [];

  for (let from = 0; from < text.length; from += pieces.at(-1)?.length ?? 1) pieces.push(text.slice(from, endOfPiece(text, from)));

  return pieces;
}

/** Turns the terminal's bracketed paste on or off: with it on, the terminal marks a pasted text, so a line break in it is told from Enter. */
export const markPastes = { on: "\u001B[?2004h", off: "\u001B[?2004l" };

/**
 * Splits what a terminal sent, read by read, into keys and pasted texts.
 * A text pasted over several reads comes as it arrives, never split into
 * keys; a sequence cut in two by a read goes on as its characters, which
 * Ink puts together again.
 */
export function keySplitter(): (read: string) => string[] {
  /** The end of the paste going on, in case its end mark is cut in two; null when none does. */
  let pasting: string | null = null;

  return (read) => {
    const pieces: string[] = [];
    let rest = read;

    if (pasting !== null) {
      const seen: string = pasting + read;
      const end = seen.indexOf(pasteEnd);

      if (end === -1) {
        pasting = seen.slice(1 - pasteEnd.length);

        return [read];
      }

      const through = end + pasteEnd.length - pasting.length;

      pieces.push(read.slice(0, through));
      rest = read.slice(through);
      pasting = null;
    }

    const open = rest.lastIndexOf(pasteStart);

    // A paste that goes on in the next read: all that has come of it is one piece.
    if (open !== -1 && !rest.includes(pasteEnd, open)) {
      const begun = rest.slice(open);

      pasting = begun.slice(1 - pasteEnd.length);

      return [...pieces, ...piecesOf(rest.slice(0, open)), begun];
    }

    return [...pieces, ...piecesOf(rest)];
  };
}

/**
 * `stdin` for Ink, giving one key a read however many arrived together.
 * `settle` runs before each: it draws what the keys before it changed, so
 * a key meets the screen they left.
 */
export function oneKeyAtATime(stdin: NodeJS.ReadableStream, settle: () => void): NodeJS.ReadableStream {
  const split = keySplitter();
  const waiting: string[] = [];

  const read = (): string | null => {
    while (waiting.length === 0) {
      const chunk: Buffer | string | null = stdin.read();

      if (chunk === null) return null;

      waiting.push(...split(String(chunk)));
    }

    settle();

    return waiting.shift() ?? null;
  };

  const has = (name: string | symbol): name is keyof NodeJS.ReadableStream => name in stdin;

  return new Proxy(stdin, {
    get(target, name) {
      if (name === "read") return read;

      if (!has(name)) return undefined;

      const value = target[name];

      // A stream's own methods run on the stream itself.
      return value instanceof Function ? value.bind(target) : value;
    },
  });
}
