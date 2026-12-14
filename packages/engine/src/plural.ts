// A count with its noun, as every screen and every reason the engine writes says one.

/** `1 file`, `3 files`; `many` for a noun whose plural isn't `<one>s`. */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** `2 minutes`, `4 seconds`: how long a write was refused, as its failure says it (an upload's, a new Environment's PUT). */
export function spanOf(milliseconds: number): string {
  const [count, unit] = milliseconds >= 60_000 && milliseconds % 60_000 === 0 ? [milliseconds / 60_000, "minute"] : [Math.round(milliseconds / 1_000), "second"];

  return plural(count, unit);
}
