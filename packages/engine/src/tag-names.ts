// How a tag is written: in a policy's field, and in azine's flags.

/** The tag a policy's field names: `tags.costcenter`, `tags['cost center']` or `tags[costcenter]`; null for another field. */
export function tagOfField(field: string): string | null {
  const found = /^tags(?:\.(?<plain>.+)|\['(?<quoted>.+)'\]|\[(?<bare>.+)\])$/i.exec(field)?.groups;

  return found?.plain ?? found?.quoted ?? found?.bare ?? null;
}

/** `--tag costcenter=4711`, quoted where it has a space. */
export function tagFlag(flag: "--tag" | "--preview-tag", name: string, value: string): string {
  return /\s/.test(`${name}${value}`) ? `${flag} "${name}=${value}"` : `${flag} ${name}=${value}`;
}

/** The values two rules on one tag both allow: those they share, or the first's where they share none; undefined where neither limits them. */
export function allowedByBoth(first: string[] | undefined, second: string[] | undefined): string[] | undefined {
  const shared = first === undefined ? second : first.filter((value) => second?.includes(value) ?? true);

  return shared === undefined || shared.length === 0 ? first : shared;
}
