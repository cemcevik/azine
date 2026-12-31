// Env files: the text of the Project's `.env` files → the keys a deploy
// writes, each with the file it came from. Read as `next build` reads them
// (@next/env 16.4.2, with the dotenv 16 and dotenv-expand it bundles), quirks
// included, so Azure gets the values the developer sees locally; written here
// from that behaviour, sharing no code with them. Pure: the caller reads the
// files.

import { AzineError } from "./errors.ts";

/** The files a deploy reads, in precedence order: a later one wins. `.env.development*` and `.env.test*` are never read. */
export const envFileNames = [".env", ".env.production", ".env.production.local"] as const;

/** Offered at a terminal with `envFileNames`, third in precedence; never named in a deploy's hint: it holds this machine's values. */
export const localEnvFile = ".env.local";

/** Files that name the keys an App expects, with no values worth using: read for their key names only, never uploaded. */
export const exampleEnvFileNames = [".env.example", ".env.sample", ".env.template"] as const;

/** azine's own env var on a Container App: set to the port the Container App targets, never an env key, so a key of that name is left out. */
export const portKey = "PORT";

/** One file's text, as the caller read it; `file` is its name as the user knows it. */
export type EnvFileText = { file: string; text: string };

/** An env key and its value, as a Container App is given it. `plain`: no secret (another App's address), so it goes on a Container App as a plain env var. */
export type EnvValue = { name: string; value: string; plain?: true };

/** A key the files set, its value once expanded, and the file whose value won. */
export type EnvKey = EnvValue & { file: string };

/** The keys to write, in the order the files first set them, and those left out (`PORT`). */
export type EnvFiles = { keys: EnvKey[]; leftOut: { name: string; file: string }[] };

/** How many references one value may expand through: a key that refers to itself never ends (next build's stack overflows). */
const maxExpansions = 10_000;

const quotes = new Set(["'", '"', "`"]);

/** A character a key's name may hold: letters, digits, `_`, `.` and `-`. */
function isKeyCharacter(character: string): boolean {
  return /[A-Za-z0-9_.-]/.test(character);
}

/** A character a reference's name may hold: letters, digits and `_`. */
function isNameCharacter(character: string): boolean {
  return /[A-Za-z0-9_]/.test(character);
}

/** Whether what follows a closing quote, to the end of its line, is only spaces and maybe a `#` comment. */
function onlyCommentAfter(rest: string): boolean {
  const trimmed = rest.trimStart();

  return trimmed === "" || trimmed.startsWith("#");
}

/** A value with the quotes around it taken off, when it starts and ends with the same one. */
function unquoted(value: string): string {
  const first = value[0] ?? "";

  return value.length >= 2 && quotes.has(first) && value.endsWith(first) ? value.slice(1, -1) : value;
}

/** A value as written, quotes included, where it ends, and where the line after it starts. */
type ValueRead = { raw: string; end: number; next: number };

/**
 * The value that starts at `at` on a line ending at `lineEnd`, and where the
 * line after it starts. A quoted one runs to its closing quote, across
 * lines, when only a comment follows it (a backslash before a quote keeps
 * it inside); any other runs to a `#` or the line's end, trimmed.
 */
function valueAt(source: string, at: number, lineEnd: number): ValueRead {
  const quote = source[at] ?? "";

  if (quotes.has(quote)) {
    let close = at + 1;

    while (close < source.length && source[close] !== quote) close += source[close] === "\\" && source[close + 1] === quote ? 2 : 1;

    const closeLineEnd = source.indexOf("\n", close) === -1 ? source.length : source.indexOf("\n", close);

    if (close < source.length && onlyCommentAfter(source.slice(close + 1, closeLineEnd))) return { raw: source.slice(at, close + 1), end: close + 1, next: closeLineEnd + 1 };
  }

  const line = source.slice(at, lineEnd);
  const comment = line.indexOf("#");
  const before = (comment === -1 ? line : line.slice(0, comment)).trimEnd();

  return { raw: before.trim(), end: at + before.length, next: lineEnd + 1 };
}

/** A file's text with its line endings made `\n`, as the parser reads it. */
function normalized(text: string): string {
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

/**
 * One assignment in a file's normalized text: the key, its value as read,
 * where its line starts, where its value starts and ends as written, and
 * where the line after it starts.
 */
type Assignment = { name: string; value: string; start: number; valueStart: number; valueEnd: number; next: number };

/**
 * Every assignment in a normalized text, in order, read as dotenv 16
 * reads them: `KEY=value`, `export KEY=value` or `KEY: value`; quotes
 * taken off; `\n` and `\r` turned into line breaks in a double-quoted
 * value only; `#` comments and lines without an assignment skipped.
 */
function assignments(source: string): Assignment[] {
  const found: Assignment[] = [];
  let at = 0;

  while (at < source.length) {
    const lineEnd = source.indexOf("\n", at) === -1 ? source.length : source.indexOf("\n", at);
    let line = source.slice(at, lineEnd).trimStart();
    let column = lineEnd - line.length;
    const exported = /^export\s+/.exec(line)?.[0] ?? "";

    line = line.slice(exported.length);
    column += exported.length;

    let nameEnd = 0;

    while (nameEnd < line.length && isKeyCharacter(line[nameEnd] ?? "")) nameEnd += 1;

    const afterName = line.slice(nameEnd);
    const separator = /^\s*=|^:\s/.exec(afterName)?.[0];

    if (nameEnd === 0 || separator === undefined) {
      at = lineEnd + 1;
      continue;
    }

    const name = line.slice(0, nameEnd);
    let valueStart = column + nameEnd + separator.length;

    while (valueStart < lineEnd && (source[valueStart] === " " || source[valueStart] === "\t")) valueStart += 1;

    const { raw, end, next } = valueAt(source, valueStart, lineEnd);
    const value = unquoted(raw);

    found.push({ name, value: raw.startsWith('"') ? value.replaceAll("\\n", "\n").replaceAll("\\r", "\r") : value, start: at, valueStart, valueEnd: end, next });
    at = next;
  }

  return found;
}

/** One file's keys and raw values, a later line winning. */
function parse(text: string): Map<string, string> {
  return new Map(assignments(normalized(text)).map(({ name, value }) => [name, value]));
}

/** Where the last `$` no backslash escapes is, or -1. */
function lastReferenceStart(value: string): number {
  for (let at = value.length - 1; at >= 0; at -= 1) if (value[at] === "$" && value[at - 1] !== "\\") return at;

  return -1;
}

/** The reference a `$` at `at` starts (`$NAME`, `${NAME}`, `${NAME:-default}`): its text, name and default; null when no name follows. */
function referenceAt(value: string, at: number): { text: string; name: string; fallback: string } | null {
  let end = at + 1;

  if (value[end] === "{") end += 1;

  const nameStart = end;

  while (end < value.length && isNameCharacter(value[end] ?? "")) end += 1;

  if (end === nameStart) return null;

  const name = value.slice(nameStart, end);
  let fallback = "";

  if (value.startsWith(":-", end)) {
    const fallbackStart = end + 2;

    end = fallbackStart;

    while (end < value.length && value[end] !== "}" && value[end] !== "\\") end += 1;

    fallback = value.slice(fallbackStart, end);
  }

  if (value[end] === "}") end += 1;

  return { text: value.slice(at, end), name, fallback };
}

/**
 * A value's references expanded as dotenv-expand does: the last one
 * first, replaced by the value it names (the environment's, else its `:-`
 * default, else this file's; an empty one counts as unset), until none is
 * left. `String.replace` with a string, so the first occurrence of the
 * reference's text is replaced and `$&`-style patterns in the value apply.
 */
function interpolate(value: string, environment: Map<string, string>, parsed: Map<string, string>, where: { file: string; key: string }): string {
  let current = value;

  for (let step = 0; step < maxExpansions; step += 1) {
    const at = lastReferenceStart(current);
    const reference = at === -1 ? null : referenceAt(current, at);

    if (reference === null) return current;

    current = current.replace(reference.text, environment.get(reference.name) || reference.fallback || parsed.get(reference.name) || "");
  }

  throw new AzineError("INVALID_ARGUMENTS", `${where.key} in ${where.file} never finishes expanding: it refers to itself, through $${where.key} or a chain of references`, {
    hint: `change ${where.key} in ${where.file} so it no longer refers to itself, then run the same command again`,
    details: { key: where.key, file: where.file },
  });
}

/** The keys a file sets, in its order, as names only: nothing is expanded, so no value is worked out or can fail to be. */
export function envKeyNames(text: string): string[] {
  return [...parse(text).keys()];
}

/**
 * The keys of the files, given lowest precedence first (`.env` first):
 * parsed and expanded as @next/env does, which reads the highest first,
 * expands each against what the files before it set, and keeps a key's
 * first value. So a reference sees a value a later file sets, never one
 * only an earlier file sets. `PORT` is left out, unless `keepPort` (a
 * Function App's, where it is a key like any other).
 */
export function parseEnvFiles(files: EnvFileText[], { keepPort = false }: { keepPort?: boolean } = {}): EnvFiles {
  // The environment next build expands against: what the files read so far set.
  const environment = new Map<string, string>();
  const won = new Map<string, EnvKey>();

  for (const { file, text } of files.toReversed()) {
    const parsed = parse(text);

    for (const [key, raw] of parsed) {
      const value = interpolate(environment.get(key) ?? raw, environment, parsed, { file, key }).replaceAll("\\$", "$");

      parsed.set(key, value);
    }

    for (const [key, value] of parsed) {
      environment.set(key, value);

      if (!won.has(key)) won.set(key, { name: key, value, file });
    }
  }

  // In the order the files first set them, lowest precedence first.
  const order = [...new Set(files.flatMap(({ text }) => [...parse(text).keys()]))];
  const keys = order.flatMap((key) => won.get(key) ?? []);

  if (keepPort) return { keys, leftOut: [] };

  return {
    keys: keys.filter((key) => key.name !== portKey),
    leftOut: keys.flatMap(({ name, file }) => (name === portKey ? [{ name, file }] : [])),
  };
}

/**
 * A value as an env file line writes it so the parser above reads it back
 * unchanged: each `$` escaped (`\$`, which expansion turns back into `$`);
 * bare when nothing in it needs quotes; else in double quotes, its line
 * breaks written `\n` and `\r`; else in single quotes or backticks, line
 * breaks as they are. Null when no way of writing it reads back the same
 * (all three quotes and a line break, say).
 */
export function envFileValue(value: string): string | null {
  const escaped = value.replaceAll("$", "\\$");

  if (!/[\n\r#]/.test(value) && value === value.trim() && !quotes.has(value[0] ?? "")) return escaped;

  // A backslash before the closing quote would keep the value open.
  if (value.endsWith("\\")) return null;

  // In double quotes `\n` and `\r` become line breaks, so a value holding them as text can't go there.
  if (!value.includes('"') && !/\\[nr]/.test(value)) return `"${escaped.replaceAll("\n", "\\n").replaceAll("\r", "\\r")}"`;

  // The parser reads a bare `\r` as a line break.
  const quote = value.includes("\r") ? undefined : ["'", "`"].find((each) => !value.includes(each));

  return quote === undefined ? null : `${quote}${escaped}${quote}`;
}

/**
 * An env file's text (null: no file yet) with `values` set: a key the file
 * sets has the value of its last line replaced in place (`export`, the
 * separator and a trailing comment kept), a key it lacks is appended;
 * every other line and comment stays as it is, and CRLF line endings stay
 * CRLF. Each value must be one `envFileValue` can write.
 */
export function envFileWith(text: string | null, values: EnvValue[]): string {
  const source = normalized(text ?? "");
  const last = new Map(assignments(source).map((found) => [found.name, found]));

  const written = (value: string) => {
    const line = envFileValue(value);

    if (line === null) throw new AzineError("INTERNAL_ERROR", "envFileWith was given a value no env file line reads back unchanged");

    return line;
  };

  // From the end, so each replacement leaves the positions before it as they were.
  const replaced = values.flatMap((key) => {
    const found = last.get(key.name);

    return found === undefined ? [] : [{ found, value: written(key.value) }];
  });

  let result = source;

  for (const { found, value } of replaced.toSorted((a, b) => b.found.start - a.found.start)) {
    const lineEnd = Math.min(found.next - 1, source.length);
    const tail = source.slice(found.valueEnd, lineEnd);
    const kept = tail.trim() === "" ? "" : /^\s/.test(tail) ? tail : ` ${tail}`;

    result = `${result.slice(0, found.valueStart)}${value}${kept}${result.slice(lineEnd)}`;
  }

  const appended = values.flatMap((key) => (last.has(key.name) ? [] : [`${key.name}=${written(key.value)}\n`]));

  if (appended.length > 0 && result !== "" && !result.endsWith("\n")) result += "\n";

  result += appended.join("");

  return text?.includes("\r\n") === true ? result.replaceAll("\n", "\r\n") : result;
}
