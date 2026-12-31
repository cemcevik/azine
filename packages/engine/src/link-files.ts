// The Link in a Project's files. A Project keeps it whole in azine.json. A
// Template (`"template": true`) says in azine.json only what a copy of the
// repository should inherit, and everything about its own deployment is in
// azine.local.json, which git ignores. Both files give a field the same
// path, so reading is a merge, Apps matched by name, and writing splits by
// one table (link-sides.ts).
//
// All of it is text in, text out: where the files are kept is the caller's, a
// folder for the CLI.

import { z } from "zod";

import { linkMarkOf, refuseNewerFormat, versionMark } from "./format-newer.ts";
import { newestOf, releaseFormats } from "./formats.ts";
import { parseJson } from "./http/send.ts";
import { notJson } from "./json-text.ts";
import { checkedLink, fileText, isTemplate, jsonObject, linkFileName, linkJson, linkSchema, linkTextOf, orderedLike, unreadable, unwrapped, upgradedLink, writtenLink } from "./link.ts";
import { linkSides } from "./link-sides.ts";

import type { Formats } from "./formats.ts";
import type { Json } from "./http/send.ts";
import type { AppEntry, JsonObject, Link } from "./link.ts";
import type { FieldSide, FieldSides } from "./link-sides.ts";
import type { TelemetrySink } from "./telemetry.ts";

/** A Template's file beside azine.json that says where it is deployed. */
export const localFileName = "azine.local.json";

/** The first format of azine.json that a local file goes with: no azine wrote one before it. */
const firstLocalFormat = 2;

/** The texts of a Project's files: azine.json's, and the local file's, null where there is none. */
export type LinkTexts = { committed: string; local: string | null };

/** What a Template's azine.json says of itself, with no detail of any deployment: what a copy starts from. */
const templateSettings = linkSchema.pick({ formatVersion: true, template: true, azineVersion: true, name: true, apps: true }).extend({
  stages: z.looseObject({ production: linkSchema.shape.stages.shape.production.pick({ network: true }).optional() }).optional(),
  ci: linkSchema.shape.ci.unwrap().pick({ previews: true, signIn: true, previewAccess: true, previewRegistration: true }).optional(),
});

export type TemplateSettings = z.infer<typeof templateSettings>;

/**
 * A Project's files as read. `link`: the Link, or null for a Template whose
 * local file isn't there, which isn't deployed from here. `template`: what a
 * Template's azine.json holds for a copy, its CI choices too where the
 * Project itself has no CI; null for a Project whose Link is in azine.json
 * alone.
 *
 * What was passed over, for the caller to say: `strays`, the Azure details
 * in a Template's azine.json, by their path (a merge from an older branch
 * brought them back), and `localApps`, the Apps only the local file has (of
 * a branch not merged yet).
 */
export type LinkRead = { link: Link | null; template: TemplateSettings | null; strays: string[]; localApps: string[] };

/**
 * The Link that a Project's files hold. An azine.json without `template` is
 * read alone, whatever is beside it: a branch from before the Project was a
 * Template goes on as it was. FORMAT_NEWER for either file of a newer
 * azine's, INVALID_ARGUMENTS for one azine can't read, naming the file.
 */
export function readLinkFiles(texts: LinkTexts, formats: Formats = releaseFormats, sink?: TelemetrySink): LinkRead {
  const committed = linkJson(texts.committed, formats, sink);

  if (!isTemplate(committed)) return { link: checkedLink(withOtherApps(committed), linkSchema), template: null, strays: [], localApps: [] };

  const shared = jsonObject.parse(committed);
  const strays = straysIn(shared, linkSides);
  const template = checkedLink(withoutLocal(shared, linkSides), templateSettings);

  if (texts.local === null) return { link: null, template, strays, localApps: [] };

  const { json, localApps, movedBack } = joined(shared, localJson(texts.local, formats));

  return { link: checkedLink(json, linkSchema, (path) => fileOfField(json, path)), template, strays: [...strays, ...movedBack.map((name) => `apps.${name}`)], localApps };
}

/**
 * The texts that hold `value` once written over `previous`, those there
 * before: both files for a Template, azine.json alone for any other Project
 * (`local` null: nothing is written to a local file, one there is left).
 * A Template's that stops being one takes what only its local file knew of
 * an App into `otherApps`, as nothing reads that file any more.
 * Each file keeps its own key order and line endings (`linkTextOf`).
 *
 * A key azine doesn't know goes to the local file, unless azine.json has it
 * already, so one that a newer azine wrote never becomes public by a write.
 * What the read passed over in the local file stays there; an Azure detail
 * it passed over in azine.json goes.
 */
export function linkFilesOf(value: Link, previous: { committed: string | null; local: string | null }, formats: Formats = releaseFormats): LinkTexts {
  if (value.template !== true) return { committed: linkTextOf(undoneLink(value, previous, formats), previous.committed, formats), local: null };

  const before = {
    committed: previous.committed === null ? {} : objectOf(upgradedLink(parseJson(previous.committed), formats)),
    local: previous.local === null ? null : localJson(previous.local, formats),
  };

  const { committed, local } = split(writtenLink(value, formats), before);

  return {
    committed: fileText(orderedLike(before.committed, committed, linkSchema), previous.committed),
    // A new local file takes the order and the line endings its fields had in azine.json.
    local: fileText(orderedLike(before.local ?? before.committed, local, linkSchema), previous.local ?? previous.committed),
  };
}

/** `value`, no Template, written over a Template's files: with the Apps in `otherApps` that only the local file knows, or knows to have moved. Any other write leaves `value` as it is. */
function undoneLink(value: Link, previous: { committed: string | null; local: string | null }, formats: Formats): Link {
  if (previous.committed === null || previous.local === null) return value;

  const committed = objectOf(upgradedLink(parseJson(previous.committed), formats));

  if (!isTemplate(committed)) return value;

  const local = localJson(previous.local, formats);
  const passedOver = passedOverIn(appsOf(local), joinedApps(committed, local));

  return passedOver.length === 0 ? value : { ...value, otherApps: linkSchema.shape.otherApps.parse(passedOver) };
}

/** Those of `apps` that the join left where they are: an App that isn't listed, and one whose move this checkout doesn't have. */
function passedOverIn(apps: readonly JsonObject[], { localApps, notMovedHere }: Pick<JoinedApps, "localApps" | "notMovedHere">): JsonObject[] {
  return apps.filter((entry) => [...localApps, ...notMovedHere].includes(nameOf(entry) ?? ""));
}

const otherAppsOf = (json: JsonObject) => appsOf({ apps: json.otherApps ?? [] });

/**
 * azine.json's JSON, no Template's, with what `otherApps` holds given to
 * the Apps that are in `apps` by now, as a merge brings them. An entry
 * that says itself where its App runs keeps what it says.
 */
function withOtherApps(json: Json): Json {
  const whole = objectOf(json);
  const others = otherAppsOf(whole);

  if (others.length === 0 || !Array.isArray(whole.apps)) return json;

  const join = joinedApps(whole, { apps: others }, (entry, own) => (entry.containerApp === undefined ? { ...own, ...entry } : entry));
  const { otherApps: _others, ...rest } = whole;
  const left = passedOverIn(others, join);

  return { ...rest, apps: join.apps, ...(left.length > 0 && { otherApps: left }) };
}

/**
 * azine.json's text with `value` written over `previous` (null for none):
 * of a Template that isn't deployed from here, so it holds no detail of a
 * deployment. The same text again where it holds `value` already.
 */
export function templateTextOf(value: TemplateSettings, previous: string | null, formats: Formats = releaseFormats): string {
  const before = previous === null ? {} : objectOf(upgradedLink(parseJson(previous), formats));
  const next = objectOf(z.json().parse(JSON.parse(JSON.stringify({ ...value, formatVersion: newestOf(formats, "azine.json") }))));
  const ordered = orderedLike(before, next, linkSchema);

  return previous !== null && JSON.stringify(ordered) === JSON.stringify(parseJson(previous)) ? previous : fileText(ordered, previous);
}

/** The paths of the fields `value` holds that a Template has in its local file alone; an App's by its name, and one that moved as a whole. */
export function localFields(value: Link): string[] {
  const json = writtenLink(value, releaseFormats);
  const isMoved = (entry: JsonObject) => entry.movedTo !== undefined;

  const { otherApps: _others, ...rest } = json;

  return [...straysIn({ ...rest, apps: appsOf(json).filter((entry) => !isMoved(entry)) }, linkSides), ...appsOf(json).filter(isMoved).map((entry) => `apps.${nameOf(entry) ?? ""}`), ...otherAppsOf(json).map((entry) => `otherApps.${nameOf(entry) ?? ""}`)];
}

/** What the local file holds of an App. */
export function localAppOf(app: AppEntry): JsonObject {
  return parted(jsonObject.parse(JSON.parse(JSON.stringify(app))), appSides, () => false).local;
}

/** The local file's text with `apps`, as `localAppOf` gives them, after those it has; one it has already stays as it is. */
export function withLocalApps(text: string, apps: readonly JsonObject[]): string {
  const json = objectOf(parseJson(text));
  const has = appsOf(json);
  const added = apps.filter((app) => appNamed(has, nameOf(app)) === undefined);

  return added.length === 0 ? text : fileText({ ...json, apps: [...has, ...added] }, text);
}

/** The Project ID a local file's text names; null for a text that names none. */
export function localFileProject(text: string): string | null {
  return z.object({ projectId: z.string() }).safeParse(parseJson(text)).data?.projectId ?? null;
}

const localFileRead = z.object({ projectId: z.string(), stages: z.object({ production: z.object({ subscription: z.string(), resourceGroup: z.string() }) }), apps: z.array(z.object({ name: z.string() })).optional() });

/** The Project a local file names and where its production is, with the Apps the file has. */
export type LocalFilePlace = { projectId: string; subscription: string; resourceGroup: string; apps: string[] };

/** Where a local file's text says its Project is deployed, whatever format it has; null for a text that doesn't say. */
export function localFilePlace(text: string): LocalFilePlace | null {
  const read = localFileRead.safeParse(parseJson(text)).data;

  if (read === undefined) return null;

  const { subscription, resourceGroup } = read.stages.production;

  return { projectId: read.projectId, subscription, resourceGroup, apps: (read.apps ?? []).map((app) => app.name) };
}

const withVersion = z.object({ azineVersion: z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.-]{1,32})?$/) });

/** The azine that azine.json names as the one that made it, and whether the Project is a Template. */
export type RecordedAzine = { version: string; template: boolean };

/**
 * The azine an azine.json's text names; null for none, and for a value that
 * isn't a plain version (a prerelease's is one). Someone else may have written the file, and azine prints the
 * version, also in a command, so nothing else is let through.
 */
export function recordedAzineIn(committed: string): RecordedAzine | null {
  const json = parseJson(committed);
  const version = withVersion.safeParse(json).data?.azineVersion;

  return version === undefined ? null : { version, template: isTemplate(json) };
}

/**
 * Whether a Project's files turn telemetry off. Read as plain JSON, so a
 * file azine can't otherwise read (a newer format) still counts. `unknown`:
 * the answer for a Template whose local file, which would say, isn't there.
 */
export function telemetryOffIn(texts: LinkTexts, unknown = false): boolean {
  const committed = parseJson(texts.committed);

  if (isTemplate(committed) && texts.local === null) return unknown;

  const from = isTemplate(committed) ? parseJson(texts.local ?? "null") : committed;

  return z.looseObject({ telemetry: z.literal(false) }).safeParse(from).success;
}

/**
 * The keys that azine doesn't know in a Project's azine.json which becoming
 * a Template would leave there, by their path: those of the Project and of
 * its Apps (`$schema` aside, which names a public file). The others are in
 * `stages` and `ci`, whose unknown keys go to the local file.
 */
export function unknownCommitted(value: Link): string[] {
  const json = writtenLink(value, releaseFormats);
  const unknown = (object: JsonObject, sides: FieldSides) => Object.keys(object).filter((key) => !Object.hasOwn(sides, key));
  const apps = appsOf(json).flatMap((entry) => (entry.movedTo === undefined ? unknown(entry, appSides).map((key) => `apps.${nameOf(entry) ?? ""}.${key}`) : []));

  return [...unknown(json, linkSides).filter((key) => key !== "$schema"), ...apps];
}

/**
 * The paths where the Link's schema and the table of sides differ: a field
 * of `schema` without a side, or a side for a field that isn't there. Empty
 * when each field has one, which a test holds.
 */
export function sideFaults(schema: z.core.$ZodType = linkSchema, sides: FieldSides = linkSides, at = ""): string[] {
  const object = unwrapped(schema);
  const entry = object instanceof z.ZodArray ? unwrapped(object.element) : object;
  const fields = entry instanceof z.ZodObject ? entry.shape : {};
  const unknown = Object.keys(sides).filter((key) => !Object.hasOwn(fields, key));

  return [
    ...unknown.map((key) => `${at}${key} has a side and isn't in the schema`),
    ...Object.entries(fields).flatMap(([key, field]) => {
      const own = sideOf(sides, key);

      if (own === undefined) return [`${at}${key} has no side`];

      return own.side === "split" ? sideFaults(field, own.fields, `${at}${key}.`) : [];
    }),
  ];
}

function sideOf(sides: FieldSides, key: string): FieldSide | undefined {
  return Object.hasOwn(sides, key) ? sides[key] : undefined;
}

/** The sides of an App's fields. */
const appSides = linkSides.apps.fields;

/** The file a refusal names for a field of a Template's joined `json`: the local file, else azine.json. */
function fileOfField(json: JsonObject, path: readonly PropertyKey[]): string {
  const [first, at, ...inApp] = path;

  if (first === "apps") {
    // One that moved is whole in the local file.
    const moved = appsOf(json)[Number(at)]?.movedTo !== undefined;

    return moved || sideAt(appSides, inApp) === "local" ? localFileName : linkFileName;
  }

  const side = sideAt(linkSides, path);

  // `stages` or `stages.production` as a whole is missing when the local file is without it.
  return side === "local" || side === "split" ? localFileName : linkFileName;
}

/** The side of the field at `path`: that of the last part of it the table knows. */
function sideAt(sides: FieldSides, path: readonly PropertyKey[]): FieldSide["side"] | undefined {
  const [key, ...rest] = path;
  const own = key === undefined ? undefined : sideOf(sides, String(key));

  return own?.side === "split" && rest.length > 0 ? sideAt(own.fields, rest) : own?.side;
}

/** The local file's text as JSON at the newest of `formats`, with the same rules for its `formatVersion` as azine.json's. */
function localJson(text: string, formats: Formats): JsonObject {
  const fault = notJson(text);

  if (fault !== null) throw unreadable(fault, localFileName);

  const found = parseJson(text);
  const mark = linkMarkOf(found);

  refuseNewerFormat({ store: "azine.json", found: mark, supported: newestOf(formats, "azine.json"), file: localFileName });

  if (!jsonObject.safeParse(found).success) throw unreadable("the top level must be an object", localFileName);

  if (!versionMark.min(firstLocalFormat).safeParse(mark).success) throw unreadable(`formatVersion must be a whole number from ${firstLocalFormat}`, localFileName);

  return objectOf(upgradedLink(found, formats));
}

function objectOf(json: Json | undefined): JsonObject {
  return jsonObject.safeParse(json).data ?? {};
}

function isObject(json: Json | undefined): json is JsonObject {
  return jsonObject.safeParse(json).success;
}

/** `apps[]` as objects; an entry that is none is left to the schema to refuse. */
function appsOf(json: JsonObject): JsonObject[] {
  return z.array(z.json()).safeParse(json.apps).data?.map(objectOf) ?? [];
}

function nameOf(entry: JsonObject): string | undefined {
  return z.string().safeParse(entry.name).data;
}

const appNamed = (apps: readonly JsonObject[], name: string | undefined) => (name === undefined ? undefined : apps.find((entry) => nameOf(entry) === name));

/** `json` without the local file's fields, at every level. */
function withoutLocal(json: JsonObject, sides: FieldSides): JsonObject {
  return Object.fromEntries(
    Object.entries(json).flatMap(([key, value]): [string, Json][] => {
      const own = sideOf(sides, key);

      if (own?.side === "local") return [];

      if (own?.side !== "split") return [[key, value]];

      if (Array.isArray(value)) return [[key, value.map((entry) => (isObject(entry) ? withoutLocal(entry, own.fields) : entry))]];

      return [[key, isObject(value) ? withoutLocal(value, own.fields) : value]];
    }),
  );
}

/** The paths of the local file's fields that a Template's azine.json holds; an App's by its name. */
function straysIn(json: JsonObject, sides: FieldSides, at = ""): string[] {
  return Object.entries(json).flatMap(([key, value]) => {
    const own = sideOf(sides, key);

    if (own?.side === "local") return [`${at}${key}`];

    if (own?.side !== "split") return [];

    if (Array.isArray(value)) return value.flatMap((entry) => (isObject(entry) ? straysIn(entry, own.fields, `${at}${key}.${nameOf(entry) ?? ""}.`) : []));

    return isObject(value) ? straysIn(value, own.fields, `${at}${key}.`) : [];
  });
}

/**
 * One object of the two files as one: each known field from its own file, a
 * committed one that only the local file has from there (a field this azine
 * knows and the one that wrote it didn't), and an unknown one from
 * azine.json, else from the local file.
 */
function merged(committed: JsonObject, local: JsonObject, sides: FieldSides): JsonObject {
  const keys = new Set([...Object.keys(committed), ...Object.keys(local)]);

  return Object.fromEntries(
    [...keys].flatMap((key): [string, Json][] => {
      const own = sideOf(sides, key);
      const [ours, theirs] = [committed[key], local[key]];

      if (own?.side === "split" && (isObject(ours) || isObject(theirs))) return [[key, merged(objectOf(ours), objectOf(theirs), own.fields)]];

      const value = own?.side === "local" ? theirs : (ours ?? theirs);

      return value === undefined ? [] : [[key, value]];
    }),
  );
}

/** How the two files' Apps go together: each App of the Link, and how the read took it. */
type JoinedApps = {
  apps: JsonObject[];
  /** Only in the local file: another branch's, not in the Link. */
  localApps: string[];
  /** In azine.json and moved in the local file, and azine.json lists the App it moved to: an older branch's entry, passed over. */
  movedBack: string[];
  /** Moved in the local file only, on a branch whose azine.json doesn't list the App it moved to: not moved here. */
  notMovedHere: string[];
};

/** `join`: an App's committed entry and its other one, which has no `movedTo`, as one. */
function joinedApps(committed: JsonObject, local: JsonObject, join: (entry: JsonObject, own: JsonObject) => JsonObject = (entry, own) => merged(entry, own, appSides)): JoinedApps {
  const [ours, theirs] = [appsOf(committed), appsOf(local)];
  const listed = (name: Json | undefined) => ours.some((entry) => nameOf(entry) === name);
  const moved = theirs.filter((entry) => entry.movedTo !== undefined && (!listed(entry.name) || listed(entry.movedTo)));
  const isMoved = (name: string | undefined) => appNamed(moved, name) !== undefined;
  const here = ours.filter((entry) => !isMoved(nameOf(entry)));
  const names = (entries: readonly JsonObject[]) => entries.flatMap((entry) => nameOf(entry) ?? []);

  const joinedHere = here.map((entry) => {
    const own = appNamed(theirs, nameOf(entry)) ?? {};

    // Moved on another branch: whole in the local file, of which only its Azure details count here.
    return join(entry, own.movedTo === undefined ? own : sideOnly(own, "movedTo"));
  });

  return {
    apps: placed(joinedHere, moved, theirs),
    localApps: names(theirs.filter((entry) => entry.movedTo === undefined && !listed(entry.name))),
    movedBack: names(ours).filter(isMoved),
    notMovedHere: names(theirs.filter((entry) => entry.movedTo !== undefined && !isMoved(nameOf(entry)))),
  };
}

/** An App's local fields alone, `but` aside. */
function sideOnly(entry: JsonObject, but: string): JsonObject {
  return Object.fromEntries(Object.entries(entry).filter(([key]) => key !== but && sideOf(appSides, key)?.side === "local"));
}

/** `entries` with each of `extra` after the entry that `order` has before it, or first. */
function placed(entries: readonly JsonObject[], extra: readonly JsonObject[], order: readonly JsonObject[]): JsonObject[] {
  const all = [...entries];

  for (const entry of extra) {
    const before = order.slice(0, order.indexOf(entry)).map(nameOf);
    const after = before.findLast((name) => appNamed(all, name) !== undefined);

    all.splice(after === undefined ? 0 : all.findIndex((other) => nameOf(other) === after) + 1, 0, entry);
  }

  return all;
}

/** The two files' JSON as one Link's, and what was passed over. */
function joined(committed: JsonObject, local: JsonObject): { json: JsonObject } & Pick<JoinedApps, "localApps" | "movedBack"> {
  const { apps, localApps, movedBack } = joinedApps(committed, local);
  const json = merged(committed, local, linkSides);

  // Matched by name. A list that is missing, or none, stays so, for the schema to refuse.
  if (Array.isArray(committed.apps)) json.apps = apps;

  // CI that was never set up here: azine.json's choices are for the CI a copy may set up (`LinkRead.template`).
  if (local.ci === undefined) delete json.ci;

  return { json, localApps, movedBack };
}

/** What each file gets of an object. */
type Parts = { committed: JsonObject; local: JsonObject };

/** Each file's part of an object: a field on its side; an unknown one in azine.json where `stays` says so. A list, `apps`, is left out: its entries are matched by name (`split`). */
function parted(value: JsonObject, sides: FieldSides, stays: (path: readonly string[]) => boolean, at: readonly string[] = []): Parts {
  const committed: JsonObject = {};
  const local: JsonObject = {};

  for (const [key, field] of Object.entries(value)) {
    const own = sideOf(sides, key);
    const path = [...at, key];

    if (own?.side === "split") {
      if (!isObject(field)) continue;

      const parts = parted(field, own.fields, stays, path);

      if (Object.keys(parts.committed).length > 0) committed[key] = parts.committed;

      if (Object.keys(parts.local).length > 0) local[key] = parts.local;

      continue;
    }

    const side = own?.side ?? (stays(path) ? "committed" : "local");

    if (side !== "local") committed[key] = field;

    if (side !== "committed") local[key] = field;
  }

  return { committed, local };
}

/** Whether `json` has a value at `path`. */
function holds(json: JsonObject, path: readonly string[]): boolean {
  const [key = "", ...rest] = path;

  return Object.hasOwn(json, key) && (rest.length === 0 || holds(objectOf(json[key]), rest));
}

/** A Template's Link, as JSON, in its two files' parts, over what they held `before`. `otherApps` of a Project that becomes a Template go to the local file's Apps, before those of one left there by an undo. */
function split({ otherApps = [], ...value }: JsonObject, before: { committed: JsonObject; local: JsonObject | null }): Parts {
  // The first split of a Project's azine.json: the rest of `stages` and of `ci` goes, what azine doesn't know in them too.
  const first = !isTemplate(before.committed);
  const stays = (path: readonly string[]) => holds(before.committed, path) && !(first && path.length > 1);
  const parts = parted(value, linkSides, stays);
  const others = appsOf({ apps: otherApps });
  const ours = appsOf(before.committed);
  const theirs = [...others, ...appsOf(before.local ?? {}).filter((entry) => appNamed(others, nameOf(entry)) === undefined)];
  const { localApps, notMovedHere } = joinedApps(before.committed, { apps: theirs });
  const passedOver = (name: string | undefined) => (!first || appNamed(others, name) !== undefined) && name !== undefined && (localApps.includes(name) || notMovedHere.includes(name));

  const committedApps: JsonObject[] = [];
  const localParts: JsonObject[] = [];

  for (const entry of appsOf(value)) {
    const name = nameOf(entry);

    if (entry.movedTo !== undefined) {
      localParts.push(entry);
      continue;
    }

    const known = appNamed(ours, name) ?? {};
    const app = parted(entry, appSides, ([key = ""]) => Object.hasOwn(known, key));
    // Under this entry's, the details the read passed over, still those of an App of this name in Azure.
    const own = passedOver(name) ? { ...appNamed(theirs, name), ...app.local } : app.local;

    committedApps.push(app.committed);

    if (Object.keys(own).length > 1) localParts.push(own);
  }

  const kept = theirs.filter((entry) => localApps.includes(nameOf(entry) ?? "") && appNamed(appsOf(value), nameOf(entry)) === undefined);
  const localList = placed(localParts, kept, theirs);

  parts.committed.apps = committedApps;

  if (localList.length > 0) parts.local.apps = localList;

  // The CI choices of a Project that has no CI are a copy's to inherit: no write of the Link knows them.
  if (!first && value.ci === undefined && before.local?.ci === undefined && before.committed.ci !== undefined) parts.committed.ci = before.committed.ci;

  return parts;
}

/** The local file's fields that a Template's public CI log may show: they name nothing in Azure, or GitHub shows them there anyway. Every other text in the file is hidden, a field this azine doesn't know too. */
const shownInCi = new Set(["formatVersion", "namingScheme", "tags", "names", "telemetry", "apps.name", "apps.movedTo", "stages.production.region", "stages.production.existing", "stages.preview.existing", "ci.provider", "ci.repository", "ci.runner", "ci.registryWidePush"]);

/** The texts of a local file, as JSON, that a public CI log must not show: IDs, and the names of resources in Azure. */
export function hiddenLocalValues(json: Json): string[] {
  const valuesIn = (value: Json, path: string): string[] => {
    if (shownInCi.has(path)) return [];

    const text = z.string().safeParse(value);

    if (text.success) return [text.data];

    const list = z.array(z.json()).safeParse(value);

    if (list.success) return list.data.flatMap((item) => valuesIn(item, path));

    const object = jsonObject.safeParse(value);

    return object.success ? Object.entries(object.data).flatMap(([key, held]) => valuesIn(held, path === "" ? key : `${path}.${key}`)) : [];
  };

  return valuesIn(json, "");
}
