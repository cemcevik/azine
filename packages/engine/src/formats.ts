import { z } from "zod";

import { AzineError } from "./errors.ts";

import type { FormatStore } from "./format-newer.ts";
import type { Json } from "./http/send.ts";

// Silent upgrades and the CI-pin check. Each store's formats in order: format
// 1, then each later one with the pure step that turns the format before it
// into it. A store's reader runs the steps from the format it found, so
// writers only ever see, and write, the newest. The first azine that wrote
// each format answers whether the azine CI is pinned to reads what a write
// produces. A test injects other formats through `Io.formats`.

/** What a store's upgrade step reads and returns: azine.json's and an env record's JSON, the packed `azine` tag's text. */
export type StoreValue = { "azine.json": Json; tag: string; "env-record": Json };

/** A store's format: the first azine release that wrote it (a semver version). */
export type FirstFormat = { firstWriter: string };

/**
 * A later format: its first writer, and the pure step from the format before
 * it, which also sets the mark (`formatVersion`, an env record's `version`, the tag's leading number).
 * azine.json's steps after format 2 get each file of a Template on its own
 * (link-files.ts): azine.json's JSON, and the local file's.
 */
export type LaterFormat<Value> = FirstFormat & { upgrade: (older: Value) => Value };

/** Every store's formats, 1 first; format N is entry N-1. */
export type Formats = { readonly [Store in FormatStore]: readonly [FirstFormat, ...LaterFormat<StoreValue[Store]>[]] };

const jsonObject = z.record(z.string(), z.json());

/** `object` with `key` right after `follows`, or last without it: where the schema's order has it. */
function withKeyAfter(object: Record<string, Json>, follows: string, key: string, value: Json): Record<string, Json> {
  const entries = Object.entries(object).filter(([name]) => name !== key);
  const at = entries.findIndex(([name]) => name === follows);

  return Object.fromEntries(entries.toSpliced(at === -1 ? entries.length : at + 1, 0, [key, value]));
}

/** The fields that hold the client ID of a registration of the Previews' own, brought or made: on `ci` in format 1, on `ci` or an App in format 2. */
const previewsIds = ["previewAppRegistration", "madePreviewRegistration"];

/**
 * In format 1 the Previews limited to people signed in with one
 * registration, whose client ID was on `ci`: those of every App public or
 * limited to people in production, a job aside. In format 2 each App's
 * entry names its own, and `ci` the one for `tenant`. So the ID moves to
 * the Apps it covered, which go on sharing that registration and its list
 * of people, and no `tenant` App's Previews take it.
 */
function peoplePreviewsOnApps(link: Record<string, Json>, ci: Record<string, Json>): Json {
  const apps = z.array(jsonObject).safeParse(link.apps).data;
  const held = Object.entries(ci).filter(([name]) => previewsIds.includes(name));

  if (apps === undefined || held.length === 0) return link;

  const covered = (app: Record<string, Json>) => app.access !== "tenant" && app.kind !== "job" && app.job === undefined;

  return {
    ...link,
    apps: apps.map((app) => (covered(app) ? { ...app, ...Object.fromEntries(held) } : app)),
    ci: Object.fromEntries(Object.entries(ci).filter(([name]) => !previewsIds.includes(name))),
  };
}

/**
 * azine.json's step from format 1 to 2: nothing already deployed changes
 * its names or its sign-in, with one exception: Previews of a CI that said
 * `separate`, whose access isn't `ci.previewAccess`, used production's
 * registration in format 1, and now stop until `azine ci update` or a
 * production deploy makes one of their own. The Project is marked as named by the scheme
 * before format 2 (`namingScheme`), and a CI with Previews that said
 * nothing of their app registration says `shared`, what that meant in
 * format 1. One of the Previews' own that was limited to people goes to
 * the Apps it covered (`peoplePreviewsOnApps`). JSON of another shape is left to the reader's refusal.
 */
function azineJsonTo2(older: Json): Json {
  const link = jsonObject.safeParse(older).data;

  if (link === undefined) return older;

  const marked = { ...withKeyAfter(link, "name", "namingScheme", 1), formatVersion: 2 };
  const ci = jsonObject.safeParse(link.ci).data;

  if (ci === undefined || ci.previews === "off") return marked;

  if (ci.previewRegistration === "separate" && ci.previewAccess === "people") return peoplePreviewsOnApps(marked, ci);

  if (ci.previewRegistration !== undefined) return marked;

  return { ...marked, ci: { ...ci, previewRegistration: "shared" } };
}

/**
 * This release's formats, each store's first written by 0.0.1, where the
 * history starts.
 */
export const releaseFormats: Formats = {
  "azine.json": [{ firstWriter: "0.0.1" }, { firstWriter: "0.1.4", upgrade: azineJsonTo2 }],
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
 * or null when it reads them all. A dev release (`<version>-dev.<n>`,
 * `ci init` run by one pins it) is built from the code of the version it is
 * named after, so it reads what that release reads.
 */
export function ciPinShort(formats: Formats, writes: readonly FormatStore[], ciVersion: string): CiPinShort | null {
  const reads = ciVersion.replace(/-dev\.\d+$/, "");

  for (const store of writes) {
    const needed = formats[store].at(-1)?.firstWriter ?? "0.0.0";

    if (compareVersions(reads, needed) < 0) return { store, needed };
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
