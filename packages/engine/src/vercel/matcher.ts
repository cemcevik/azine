// Copied from @vercel/fs-detectors@7.12.0, dist/detect-framework.js
// (`matches`, `removeSupersededFramework(s)`, `orderFrameworkMatches`,
// `detectFrameworks`), Copyright 2017 Vercel, Inc., under the Apache
// License 2.0 (LICENSE beside this file). Changed (NOTICE): rewritten in
// TypeScript over azine's `DetectorFiles` port; the experimental-framework
// filter and `detectFrameworkVersion` (which starts `node`) are left out;
// the version a `matchPackage` finds isn't kept. `data.ts`'s
// `matcherSha256` is the upstream file's hash this copy was made from.

/** One test on a file: that it exists, and that its text matches `matchContent`, or that package.json lists `matchPackage`. */
type Detector = { path?: string; matchContent?: string; matchPackage?: string; fallback?: boolean };

/** Every `every` detector must match, and one of `some`. */
export type Detectors = { every?: readonly Detector[]; some?: readonly Detector[] };

/** What the matcher reads of a folder, by paths relative to it (`package.json`, `src/server.ts`). */
export type DetectorFiles = {
  /** Whether anything, a file or a folder, is at the path. */
  hasPath(path: string): Promise<boolean>;
  /** Whether a file is at the path. */
  isFile(path: string): Promise<boolean>;
  /** The file's text. */
  readFile(path: string): Promise<string>;
};

/** Anything the matcher recognises: a framework or a workspace manager. */
type Matchable = { slug: string; detectors: Detectors; supersedes?: readonly string[] };

type Match<T> = { framework: T; fallback: boolean };

async function matches<T extends Matchable>(files: DetectorFiles, framework: T): Promise<Match<T> | undefined> {
  const { every, some } = framework.detectors;

  const check = async ({ path, matchContent, matchPackage, fallback = false }: Detector): Promise<{ fallback: boolean } | undefined> => {
    if (matchPackage !== undefined && matchContent !== undefined) throw new Error(`Cannot specify "matchPackage" and "matchContent" in the same detector for "${framework.slug}"`);

    if (matchPackage !== undefined && path !== undefined) throw new Error(`Cannot specify "matchPackage" and "path" in the same detector for "${framework.slug}" because "path" is assumed to be "package.json".`);

    if (path === undefined && matchPackage === undefined) throw new Error(`Must specify either "path" or "matchPackage" in detector for "${framework.slug}".`);

    const file = path ?? "package.json";
    const content = matchPackage === undefined ? matchContent : `"(dev)?(d|D)ependencies":\\s*{[^}]*"${matchPackage}":\\s*"(.+?)"[^}]*}`;

    if (!(await files.hasPath(file))) return undefined;

    if (content !== undefined) {
      if (!(await files.isFile(file))) return undefined;

      if (!new RegExp(content, "m").test(await files.readFile(file))) return undefined;
    }

    return { fallback };
  };

  const results: ({ fallback: boolean } | undefined)[] = [];

  if (every !== undefined) results.push(...(await Promise.all(every.map(check))));

  if (some !== undefined) {
    let found: { fallback: boolean } | undefined;

    for (const item of some) {
      found = await check(item);

      if (found !== undefined) break;
    }

    results.push(found);
  }

  if (!results.every((result) => result !== undefined)) return undefined;

  return { framework, fallback: results.some((result) => result?.fallback === true) };
}

function removeSupersededFramework<T extends Matchable>(list: T[], slug: string): void {
  const index = list.findIndex((entry) => entry.slug === slug);
  const framework = list[index];

  if (framework === undefined) return;

  for (const superseded of framework.supersedes ?? []) removeSupersededFramework(list, superseded);

  list.splice(index, 1);
}

function removeSupersededFrameworks<T extends Matchable>(list: T[]): void {
  for (const match of list.slice()) {
    for (const slug of match.supersedes ?? []) removeSupersededFramework(list, slug);
  }
}

function orderFrameworkMatches<T extends Matchable>(found: Match<T>[]): Match<T>[] {
  const normalMatches = found.filter((match) => !match.fallback);
  const fallbackMatches = found.filter((match) => match.fallback);
  const normalFrameworks = normalMatches.map((match) => match.framework);

  removeSupersededFrameworks(normalFrameworks);

  const fallbackFrameworks = fallbackMatches.map((match) => match.framework);

  for (const framework of normalFrameworks) {
    for (const slug of framework.supersedes ?? []) removeSupersededFramework(fallbackFrameworks, slug);
  }

  removeSupersededFrameworks(fallbackFrameworks);

  return [...normalMatches.filter((match) => normalFrameworks.includes(match.framework)), ...fallbackMatches.filter((match) => fallbackFrameworks.includes(match.framework))];
}

/** Every entry of `list` the folder matches, the one it most likely is first (a superseded one left out). */
export async function detectFrameworks<T extends Matchable>(files: DetectorFiles, list: readonly T[]): Promise<T[]> {
  const found = await Promise.all(list.map((framework) => matches(files, framework)));

  return orderFrameworkMatches(found.filter((match) => match !== undefined)).map((match) => match.framework);
}
