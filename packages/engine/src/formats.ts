import { AzineError } from "./errors.ts";

import type { FormatStore } from "./format-newer.ts";
import type { Json } from "./http/send.ts";

// Silent upgrades and the CI-pin check. Each store's formats in order: format
// 1, then each later one with the pure step that turns the format before it
// into it. A store's reader runs the steps from the format it found, so
// writers only ever see, and write, the newest. The first azine that wrote
// each format answers whether the azine CI is pinned to reads what a write
// produces. No store has a step yet: a test injects one through `Io.formats`.

/** What a store's upgrade step reads and returns: azine.json's and an env record's JSON, the packed `azine` tag's text. */
export type StoreValue = { "azine.json": Json; tag: string; "env-record": Json };

/** A store's format: the first azine release that wrote it (a semver version). */
export type FirstFormat = { firstWriter: string };

/** A later format: its first writer, and the pure step from the format before it, which also sets the mark (`version`, the tag's leading number). */
export type LaterFormat<Value> = FirstFormat & { upgrade: (older: Value) => Value };

/** Every store's formats, 1 first; format N is entry N-1. */
export type Formats = { readonly [Store in FormatStore]: readonly [FirstFormat, ...LaterFormat<StoreValue[Store]>[]] };

/**
 * This release's formats: every store at 1, each first written by 0.0.1.
 * No app from before 0.0.1 is migrated, so the history starts there and
 * no 0.0.N azine meets CI_VERSION_OLDER against its own formats.
 */
export const releaseFormats: Formats = {
  "azine.json": [{ firstWriter: "0.0.1" }],
  tag: [{ firstWriter: "0.0.1" }],
  "env-record": [{ firstWriter: "0.0.1" }],
};

/** The newest format of `store` these formats know: the one a write produces. */
export function newestOf(formats: Formats, store: FormatStore): number {
  return formats[store].length;
}

/** Runs `steps` over `value` in order. */
function stepped<Value>(steps: readonly (FirstFormat | LaterFormat<Value>)[], value: Value): Value {
  return steps.reduce<Value>((older, format) => ("upgrade" in format ? format.upgrade(older) : older), value);
}

/**
 * `store`'s value at format `found` upgraded to the newest these formats know
 * by each step after it, so its reader and writer see the newest shape alone;
 * as it is without a well-formed mark (`found` undefined) or with a newer
 * one, which its reader refuses.
 */
export function upgradedToNewest<Store extends FormatStore>(formats: Formats, store: Store, found: number | undefined, value: StoreValue[Store]): StoreValue[Store] {
  if (found === undefined || found > newestOf(formats, store)) return value;

  return stepped<StoreValue[Store]>(formats[store].slice(found), value);
}

/** A semver version's parts: its numbers, and its prerelease identifiers (none for a release). */
type VersionParts = { core: number[]; pre: string[] };

/** `version`'s parts. */
function versionParts(version: string): VersionParts {
  const [core = "", ...pre] = version.split("+")[0]?.split("-") ?? [];

  return { core: core.split(".").map(Number), pre: pre.length === 0 ? [] : pre.join("-").split(".") };
}

/** Prerelease identifiers in semver's order: numbers below words, numbers by value, words as text. */
function comparePre(one: string, other: string): number {
  const numeric = /^\d+$/;

  if (numeric.test(one) && numeric.test(other)) return Number(one) - Number(other);

  if (numeric.test(one) !== numeric.test(other)) return numeric.test(one) ? -1 : 1;

  return one < other ? -1 : one > other ? 1 : 0;
}

/** Below 0 when semver version `one` comes before `other`, 0 when they are the same, above 0 after: a prerelease before its release. */
export function compareVersions(one: string, other: string): number {
  const a = versionParts(one);
  const b = versionParts(other);

  for (let at = 0; at < 3; at++) {
    const difference = (a.core[at] ?? 0) - (b.core[at] ?? 0);

    if (difference !== 0) return difference;
  }

  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length;

  for (let at = 0; at < Math.min(a.pre.length, b.pre.length); at++) {
    const difference = comparePre(a.pre[at] ?? "", b.pre[at] ?? "");

    if (difference !== 0) return difference;
  }

  return a.pre.length - b.pre.length;
}

/** What the azine CI is pinned to can't read: the first of the stores a command writes whose newest format came after it, and the release that first wrote it. */
export type CiPinShort = { store: FormatStore; needed: string };

/**
 * The CI-pin check's decision: whether the azine `ciVersion` (the workflow's
 * `version:` line) reads the newest format of each store in `writes`, the
 * stores a command is about to write; the first it can't, in `writes`' order,
 * or null when it reads them all.
 */
export function ciPinShort(formats: Formats, writes: readonly FormatStore[], ciVersion: string): CiPinShort | null {
  for (const store of writes) {
    const needed = formats[store].at(-1)?.firstWriter ?? "0.0.0";

    if (compareVersions(ciVersion, needed) < 0) return { store, needed };
  }

  return null;
}

/** How a person reads each store in the CI-pin question and CI_VERSION_OLDER. */
export const storeWords: Record<FormatStore, string> = { "azine.json": "azine.json", tag: "tags", "env-record": "env values" };

/**
 * CI_VERSION_OLDER: off a terminal or with `--json`,
 * `command` would write a format the azine CI is pinned to (`ciVersion`, in
 * `workflow`) can't read; before any write. `running` is this azine's
 * version, the one `azine ci update` pins.
 */
export function ciVersionOlder(short: CiPinShort, at: { ciVersion: string; workflow: string; command: string; running: string }): AzineError {
  return new AzineError("CI_VERSION_OLDER", `CI deploys with azine ${at.ciVersion}, which can't read the ${storeWords[short.store]} this ${at.command} writes; nothing was written`, {
    next: { kind: "ci-pin", version: at.running, workflow: at.workflow },
    details: { ciVersion: at.ciVersion, needed: short.needed, store: short.store, workflow: at.workflow },
  });
}
