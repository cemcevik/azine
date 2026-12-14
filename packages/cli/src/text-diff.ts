// A line diff of two texts, as `ci init` shows a workflow file it would
// replace: the lines taken out and put in, with a few
// unchanged lines around each change and `…` for the rest.

/** One line of the diff: kept, taken out, put in, or `…` for unchanged lines left out. */
export type DiffLine = { kind: "same" | "out" | "in"; text: string } | { kind: "gap" };

/** The unchanged lines shown on each side of a change. */
const context = 2;

/** Each line of `before` and `after`, kept, out or in, by their longest common run of lines. */
function allLines(before: string[], after: string[]): { kind: "same" | "out" | "in"; text: string }[] {
  // longest[i][j]: the longest common run of before[i..] and after[j..].
  const longest = Array.from({ length: before.length + 1 }, () => Array.from<number>({ length: after.length + 1 }).fill(0));

  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      longest[i]![j] = before[i] === after[j] ? longest[i + 1]![j + 1]! + 1 : Math.max(longest[i + 1]![j]!, longest[i]![j + 1]!);
    }
  }

  const lines: { kind: "same" | "out" | "in"; text: string }[] = [];
  let i = 0;
  let j = 0;

  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      lines.push({ kind: "same", text: before[i]! });
      i++;
      j++;
    } else if (i < before.length && (j === after.length || longest[i + 1]![j]! >= longest[i]![j + 1]!)) {
      // A line taken out before the one put in its place, as diffs read.
      lines.push({ kind: "out", text: before[i]! });
      i++;
    } else {
      lines.push({ kind: "in", text: after[j]! });
      j++;
    }
  }

  return lines;
}

/** The diff of `before` and `after`: the changed lines, `context` unchanged lines around each, a gap for the rest. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const split = (text: string) => text.replace(/\n$/, "").split("\n");
  const lines = allLines(split(before), split(after));
  const near = lines.map((_, index) => lines.slice(Math.max(0, index - context), index + context + 1).some((line) => line.kind !== "same"));
  const shown: DiffLine[] = [];

  for (const [index, line] of lines.entries()) {
    if (line.kind !== "same" || near[index] === true) shown.push(line);
    else if (shown.at(-1)?.kind !== "gap") shown.push({ kind: "gap" });
  }

  return shown;
}

/** The diff as plain text: `- `, `+ `, two spaces for a kept line, `…` for a gap. */
export function diffText(lines: DiffLine[]): string {
  return lines.map((line) => (line.kind === "gap" ? "…" : `${line.kind === "out" ? "-" : line.kind === "in" ? "+" : " "} ${line.text}`)).join("\n");
}
