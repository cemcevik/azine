// How a Next.js App's `next.config` sets `output`, read as text and never
// run: a literal `output: 'export'` is a static export, which Caddy serves as
// files; any other literal, or none, is a Next.js server; a value azine can't
// read as a literal (a variable, a condition, a call) stays a server, and the
// Route line says why.

import type { DetectorFiles } from "./vercel/matcher.ts";

/** The `next.config` files Next.js 16 loads, in the order it looks for them. */
const configFiles = ["next.config.js", "next.config.mjs", "next.config.cjs", "next.config.ts", "next.config.mts"];

/**
 * What `next.config` says of `output`: `export` (a literal `'export'`),
 * `unread` (a value azine can't read as a literal), or `server` (another
 * literal, no `output`, or no `next.config`); with the file it read.
 */
export type NextOutput = { output: "export" | "unread"; file: string } | { output: "server"; file: string | null };

/** The text without its comments; strings, template literals included, kept as they are, so a `//` in a URL isn't one. */
export function withoutComments(text: string): string {
  let kept = "";
  let quote: string | null = null;

  for (let at = 0; at < text.length; at += 1) {
    const char = text.charAt(at);

    if (quote !== null) {
      kept += char;

      if (char === "\\") {
        kept += text.charAt(at + 1);
        at += 1;
      } else if (char === quote) {
        quote = null;
      }
    } else if (char === "/" && text.charAt(at + 1) === "/") {
      const end = text.indexOf("\n", at);

      at = end === -1 ? text.length : end - 1;
    } else if (char === "/" && text.charAt(at + 1) === "*") {
      const end = text.indexOf("*/", at + 2);

      at = end === -1 ? text.length : end + 1;
      kept += " ";
    } else {
      if (char === "'" || char === '"' || char === "`") quote = char;

      kept += char;
    }
  }

  return kept;
}

/** An `output` key (bare or quoted) and what follows its colon; or the key alone, as shorthand (`{ output }`). */
const outputKey = /(?:^|[{,\s])(["'`]?)output\1\s*(:|[,}])/;

/** A string literal at the start of the text: its value, or null when the text doesn't start with one. */
function literalAtStart(text: string): string | null {
  const found = /^\s*(["'`])((?:(?!\1)[^\\$\n]|\\.)*)\1(?:\s+as\s+const)?\s*(?:[,}\n]|$)/.exec(text);

  return found === null ? null : (found[2] ?? "");
}

/** What the folder's `next.config` says of `output`. */
export async function nextOutput(files: DetectorFiles): Promise<NextOutput> {
  for (const file of configFiles) {
    if (!(await files.isFile(file))) continue;

    const text = withoutComments(await files.readFile(file));
    const key = outputKey.exec(text);

    if (key === null) return { output: "server", file };

    if (key[2] !== ":") return { output: "unread", file };

    const value = literalAtStart(text.slice(key.index + key[0].length));

    if (value === null) return { output: "unread", file };

    return { output: value === "export" ? "export" : "server", file };
  }

  return { output: "server", file: null };
}
