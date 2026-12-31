// Where a text a person edits stops being JSON. JSON.parse says it in the
// runtime's own words, and Bun's name no place, so the text is walked here by
// JSON's grammar (RFC 8259).

/** The place a text stops being JSON: line and column from 1, and what is wrong there when that is plain. */
export type JsonFault = { line: number; column: number; why?: string };

const space = /[ \t\n\r]*/y;
const scalar = /"(?:[ !#-[\]-\uFFFF]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
const key = /"(?:[ !#-[\]-\uFFFF]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;

/** The first place `text` isn't JSON, or null for a text that is. */
export function jsonFault(text: string): JsonFault | null {
  let at = 0;
  let commaAt: number | null = null;

  const matches = (pattern: RegExp): boolean => {
    pattern.lastIndex = at;

    const [found] = pattern.exec(text) ?? [];

    if (found === undefined) return false;

    at += found.length;

    return true;
  };

  const takes = (mark: string): boolean => {
    matches(space);

    if (text[at] !== mark) return false;

    at += 1;

    return true;
  };

  /** What stands between `{` or `[` and its end; false at the first fault. */
  const list = (end: string, entry: () => boolean): boolean => {
    if (takes(end)) return true;

    while (entry()) {
      matches(space);

      const comma = at;

      if (!takes(",")) return takes(end);

      if (takes(end)) {
        commaAt = comma;

        return false;
      }
    }

    return false;
  };

  const value = (): boolean => {
    if (takes("{")) {
      return list("}", () => {
        matches(space);

        return matches(key) && takes(":") && value();
      });
    }

    return takes("[") ? list("]", value) : matches(scalar);
  };

  const whole = value();

  matches(space);

  if (whole && at === text.length) return null;

  const fault = commaAt ?? at;
  const before = text.slice(0, fault).split("\n");
  const why = commaAt !== null ? "a comma with nothing after it" : fault === text.length ? "the file ends there" : /^\/[/*]/.test(text.slice(fault, fault + 2)) ? "JSON has no comments" : undefined;

  return { line: before.length, column: (before.at(-1) ?? "").length + 1, ...(why !== undefined && { why }) };
}

/** `it isn't valid JSON at line 4, column 23 (a comma with nothing after it)`, or null for a text that is JSON. */
export function notJson(text: string): string | null {
  const fault = jsonFault(text);

  return fault === null ? null : `it isn't valid JSON at line ${fault.line}, column ${fault.column}${fault.why === undefined ? "" : ` (${fault.why})`}`;
}
