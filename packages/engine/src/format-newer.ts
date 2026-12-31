import { z } from "zod";

import { nameOf } from "./arm/resources.ts";
import { AzineError } from "./errors.ts";

import type { Json } from "./http/send.ts";

// FORMAT_NEWER: a store this azine reads holds a format newer than the newest
// it knows, refused by the store's reader before any Plan is built or
// anything is written, read-only commands included. The CLI adds `ciVersion`
// from the repository's workflow (`withUpdateHint` in
// packages/cli/src/ci-version.ts), and says it to a person (envelope.ts).

/** The stores that carry a format version. */
export const formatStores = ["azine.json", "tag", "env-record"] as const;

export type FormatStore = (typeof formatStores)[number];

/**
 * The newest shape generation this azine knows: the `g=` part of a
 * Project's packed tags, a missing one meaning 1. This azine writes none.
 */
export const newestGeneration = 1;

/** FORMAT_NEWER's hint as the engine raises it: the CLI replaces it with how to update for the way azine was started (packages/cli/src/update-hint.ts). */
const updateAzine = "update azine, then run the same command again";

/** FORMAT_NEWER's details: `found` and `supported` are numbers; no `writtenBy` anywhere. */
export const formatNewerDetails = z.object({
  store: z.enum(formatStores),
  /** Which file of the `azine.json` store, when it is a Template's local file (`azine.local.json`). */
  file: z.string().optional(),
  found: z.number(),
  supported: z.number(),
  /** For a tag: the ARM ID of the resource whose tag format, or whose `g=`, was the newest; for an env record: the App or env holder holding it. */
  resource: z.string().optional(),
  /** Set for a `g=` newer than this azine knows: `found` and `supported` are then shape generations. */
  generation: z.literal(true).optional(),
  ciVersion: z.string().optional(),
});

/** What FORMAT_NEWER's sentence says is newer: its details' store, found and supported, resource and generation. */
export type NewerFormat = { store: FormatStore; file?: string | undefined; found: number; supported: number; resource?: string | undefined; generation?: true | undefined };

/** FORMAT_NEWER's sentence for each store, `name` the file or the resource holding it (a tag's) and `reader` the azine that can't read it. */
const newerSentences: Record<FormatStore, (found: number, supported: number, reader: string, name: string) => string> = {
  "azine.json": (found, supported, reader, name) => `${name} was written by a newer azine (format ${found}; ${reader} reads up to ${supported})`,
  tag: (found, supported, reader, name) => `${name} was tagged by a newer azine (tag format ${found}; ${reader} reads up to ${supported})`,
  "env-record": (found, supported, reader) => `This Project's env values were written by a newer azine (format ${found}; ${reader} reads up to ${supported})`,
};

/**
 * FORMAT_NEWER's sentence, no full stop: what is newer and what `reader`
 * reads; the CLI's `reader` names this azine's version. A newer `g=` names
 * the Project, no resource.
 */
export function newerSentence(at: NewerFormat, reader = "this azine"): string {
  const { store, found, supported, resource } = at;

  if (at.generation === true) return `This Project was set up by a newer azine (setup generation ${found}; ${reader} knows up to ${supported})`;

  return newerSentences[store](found, supported, reader, store === "azine.json" ? (at.file ?? store) : nameOf(resource ?? "a resource"));
}

/**
 * FORMAT_NEWER for `store` holding format `found`, newer than `supported`
 * (the newest this azine reads, `newestOf` its formats): `details`
 * `{ store, found, supported }`, with `resource` for a tag or an env
 * record; the hint to update azine.
 */
export function formatNewer(at: { store: FormatStore; file?: string | undefined; found: number; supported: number; resource?: string | undefined }): AzineError {
  const { store, file, found, supported, resource } = at;

  return new AzineError("FORMAT_NEWER", newerSentence(at), {
    hint: updateAzine,
    details: { store, ...(file !== undefined && { file }), found, supported, ...(resource !== undefined && { resource }) },
  });
}

/**
 * FORMAT_NEWER for a Project whose resources are shape generation `found`,
 * newer than this azine knows: `details` `{ store: "tag", found,
 * supported, resource, generation: true }`, `resource` the one whose `g=`
 * was highest; the message names no resource.
 */
export function generationNewer(found: number, resource: string): AzineError {
  return new AzineError("FORMAT_NEWER", newerSentence({ store: "tag", found, supported: newestGeneration, generation: true }), {
    hint: updateAzine,
    details: { store: "tag", found, supported: newestGeneration, resource, generation: true },
  });
}

/** A well-formed version mark: a whole number from 1. Anything else is the store's own malformed case, not FORMAT_NEWER. */
export const versionMark = z.int().min(1);

/** An env record's well-formed `version` mark, or undefined when it has none or a malformed one. */
export function recordMarkOf(json: Json): number | undefined {
  return z.object({ version: versionMark }).safeParse(json).data?.version;
}

/**
 * azine.json's JSON, or its local file's, with the mark under
 * `formatVersion`: azine before 0.1.4 named it `version`, so a file with
 * a format under that key alone gets the new name, in the same place. Another
 * value there, a package.json's for one, is no format.
 */
export function withFormatKey(json: Json): Json {
  const link = z.record(z.string(), z.json()).safeParse(json).data;

  if (link === undefined || "formatVersion" in link || !versionMark.safeParse(link.version).success) return json;

  return Object.fromEntries(Object.entries(link).map(([key, value]) => [key === "version" ? "formatVersion" : key, value]));
}

/** azine.json's well-formed format mark, or its local file's, under either name (`withFormatKey`); undefined when it has none or a malformed one. */
export function linkMarkOf(json: Json): number | undefined {
  return z.object({ formatVersion: versionMark }).safeParse(withFormatKey(json)).data?.formatVersion;
}

/**
 * FORMAT_NEWER when `found`, azine.json's or an env record's well-formed
 * mark (undefined: none or malformed), is newer than `supported`, the
 * newest this azine reads; `resource` the App or env holder holding an
 * env record, `file` a Template's local file.
 */
export function refuseNewerFormat(at: { store: "azine.json" | "env-record"; file?: string; found: number | undefined; supported: number; resource?: string }): void {
  if (at.found === undefined || at.found <= at.supported) return;

  throw formatNewer({ store: at.store, file: at.file, found: at.found, supported: at.supported, resource: at.resource });
}
