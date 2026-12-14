import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import { appName, appResourceId, linkFileName, linkTextOf, readLinkText, targetOf } from "@azine/engine";
import { z } from "zod";

import { writeAtomically } from "./files.ts";

import type { DeployedApp, Formats, Link, TelemetrySink } from "@azine/engine";

// azine.json on disk: the engine reads and writes its text;
// the CLI finds the file and keeps it.

/** The Project's azine.json in its root folder. */
export const linkFile = (folder: string) => join(folder, linkFileName);

/** The folder's azine.json text, or null when it has none. */
async function linkTextIn(folder: string): Promise<string | null> {
  const file = Bun.file(linkFile(folder));

  return (await file.exists()) ? file.text() : null;
}

/** What reads azine.json: the formats it reads (`Io.formats`), and the sink the format it read goes to (`Io.telemetry`). */
export type LinkReader = { formats: Formats; telemetry?: TelemetrySink | undefined };

/** The folder's Link, or null when it has no azine.json; upgraded to the newest of `reader.formats` as the engine reads it. */
export async function readLink(folder: string, reader: LinkReader): Promise<Link | null> {
  const text = await linkTextIn(folder);

  return text === null ? null : readLinkText(text, reader.formats, reader.telemetry);
}

/**
 * The Link that holds the folder: the nearest azine.json in it or a
 * folder above it (it sits at the repo's root),
 * and the folder it is in, the Project's root. Null when none is.
 */
export async function findLink(folder: string, reader: LinkReader): Promise<{ link: Link; root: string } | null> {
  const root = await linkFolderOf(folder);
  const found = root === null ? null : await readLink(root, reader);

  return root === null || found === null ? null : { link: found, root };
}

/** The Project's root around `folder`: the nearest folder, it or one above it, that holds an azine.json; null when none does. */
export async function linkFolderOf(folder: string): Promise<string | null> {
  for (let at = folder; ; at = dirname(at)) {
    if (await Bun.file(linkFile(at)).exists()) return at;

    if (dirname(at) === at) return null;
  }
}

/** Writes the Link over the folder's azine.json at the newest of `formats`, keeping what this azine doesn't know in it (`linkTextOf`). */
export async function writeLink(folder: string, value: Link, formats: Formats): Promise<void> {
  await writeAtomically(linkFile(folder), linkTextOf(value, await linkTextIn(folder), formats));
}

/** Whether the folder's azine.json is what writing `value` gives, line endings aside (git may check it out with CRLF), so writing it again leaves the source tree as it is. */
export async function linkWrittenAs(folder: string, value: Link, formats: Formats): Promise<boolean> {
  const text = await linkTextIn(folder).catch(() => null);
  const lf = (written: string) => written.replaceAll("\r\n", "\n");

  return text !== null && lf(text) === lf(linkTextOf(value, text, formats));
}

const packageName = z.object({ name: z.string().min(1) });

/** The App's name: its package.json `name`, else the folder's name, as a valid Container App name. */
export async function appNameOf(folder: string): Promise<string> {
  const parsed = packageName.safeParse(await Bun.file(join(folder, "package.json")).json().catch(() => null));

  return appName(parsed.success ? parsed.data.name : basename(folder));
}

/**
 * A path from the Project's root as azine.json keeps it: `/`-separated,
 * `.` for the root; null for one outside the Project. A folder whose name
 * starts with `..` (`..cache`) is inside it.
 */
export function projectPathOf(root: string, at: string): string | null {
  const from = relative(root, at);

  if (from === ".." || from.startsWith(`..${sep}`) || isAbsolute(from)) return null;

  return from === "" ? "." : from.split(sep).join("/");
}

/** A Stage's resource group as an ID, from where azine.json places it (`stagePlace`): `/subscriptions/<id>/resourceGroups/<name>`. */
export function groupIdAt(place: { subscription: string; resourceGroup: string }): string {
  return `/subscriptions/${place.subscription}/resourceGroups/${place.resourceGroup}`;
}

/** An App of azine.json as env commands, app set and ci init reach its resource in the group `groupId`: its Target, the resource's ID and name, and the App's name. */
export function deployedAppOf(app: Parameters<typeof appResourceId>[0], groupId: string): DeployedApp {
  return { target: targetOf(app).name, id: appResourceId(app, groupId), name: app.containerApp ?? app.name, app: app.name };
}
