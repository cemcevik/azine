// The copies azine keeps of a Template's azine.local.json, in its config
// folder on this machine. git ignores the file, so a clean-up of ignored
// files deletes the one thing that says where the Project is deployed. Each
// write of the file writes a copy here too, by the folder it is in, readable
// by its owner alone.
//
// One folder may have had more than one Project, a copy of its own set up
// after the original's file was lost, so each Project's file is kept apart:
// a new one never replaces the only copy of another.

import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { localFilePlace, parseJson } from "@azine/engine";
import { z } from "zod";

import { writeAtomically } from "./files.ts";

import type { LocalFilePlace } from "@azine/engine";

/** A kept copy as it is on disk: the folder its file was in, the Project's name, when it was written, and the file's text. */
const keptSchema = z.looseObject({ folder: z.string(), name: z.string(), savedAt: z.iso.datetime(), text: z.string() });

/** A copy azine kept: what it was kept from, and the Project its text names. */
export type KeptLocalFile = z.infer<typeof keptSchema> & { project: LocalFilePlace };

/** The copies kept for some folders, the last written first, and the paths of those that are there and can't be read. */
export type KeptLocalFiles = { kept: KeptLocalFile[]; unread: string[] };

const nameOf = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 32);

/** The folder's one path, whatever symbolic links it was reached through. */
const onePath = (folder: string) => realpath(folder).catch(() => folder);

const keptIn = (config: string, folder: string) => join(config, "local-files", nameOf(folder));

/** A kept copy's file, by the ID of the Project it is of: a copy whose text can't be read is still known to be of that Project or of another. */
const fileOf = (projectId: string) => `${nameOf(projectId)}.json`;

/** The mark beside a kept copy that a person set aside: the folder, a git worktree, goes on with the main checkout's Project. */
const asideOf = (file: string) => `${file}.aside`;

/** The names in a folder of kept copies: none where it isn't there, null where it can't be read. */
async function namesIn(at: string): Promise<string[] | null> {
  return readdir(at).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];

    return null;
  });
}

const isKept = (name: string) => name.endsWith(".json");

/** Keeps `text`, the local file azine wrote in `folder` for the Project called `name`. A text that names no Project isn't kept. */
export async function keepLocalFile(config: string, folder: string, { name, text, now }: { name: string; text: string; now: number }): Promise<void> {
  const project = localFilePlace(text);

  if (project === null) return;

  const at = await onePath(folder);
  const kept: z.infer<typeof keptSchema> = { folder: at, name, savedAt: new Date(now).toISOString(), text };

  // Its folder is made for its owner alone, as the file is.
  await mkdir(join(config, "local-files"), { recursive: true, mode: 0o700 });
  const file = join(keptIn(config, at), fileOf(project.projectId));

  await writeAtomically(file, `${JSON.stringify(kept, null, 2)}\n`, 0o600);
  // The folder deploys this Project now, whatever was chosen there before.
  await rm(asideOf(file), { force: true });
}

/** Whether azine keeps a copy for `folder` of the Project `projectId`. */
export async function keepsProject(config: string, folder: string, projectId: string): Promise<boolean> {
  return ((await namesIn(keptIn(config, await onePath(folder)))) ?? []).includes(fileOf(projectId));
}

/**
 * Whether azine keeps a copy for `folder` of a Project other than
 * `projectId` (null: any), which nobody set aside. Copies that can't be
 * listed count as one: a caller that took them for none would work on the
 * wrong Project.
 */
export async function keepsAnother(config: string, folder: string, projectId: string | null): Promise<boolean> {
  const names = await namesIn(keptIn(config, await onePath(folder)));

  return names === null || names.some((name) => isKept(name) && (projectId === null || name !== fileOf(projectId)) && !names.includes(asideOf(name)));
}

/** Sets aside what azine keeps for `folder` of Projects other than `projectId`. The copies stay, and each counts again once its file is written there. */
export async function setOthersAside(config: string, folder: string, projectId: string): Promise<void> {
  const at = keptIn(config, await onePath(folder));
  const others = ((await namesIn(at)) ?? []).filter((name) => isKept(name) && name !== fileOf(projectId));

  await Promise.all(others.map((name) => writeFile(join(at, asideOf(name)), "", { mode: 0o600 })));
}

/** Whether the kept copy's file was in `folder` itself. */
export async function wasIn(folder: string, kept: Pick<KeptLocalFile, "folder">): Promise<boolean> {
  return (await onePath(folder)) === kept.folder;
}

/** What azine kept for `folder` of Projects other than `projectId` (null: any). */
export async function keptOfOthers(config: string, folder: string, projectId: string | null): Promise<KeptLocalFiles> {
  const { kept, unread } = await keptLocalFiles(config, [folder]);

  return { kept: kept.filter((entry) => entry.project.projectId !== projectId), unread: unread.filter((path) => projectId === null || basename(path) !== fileOf(projectId)) };
}

/**
 * What azine kept for these folders. One that is there and can't be read
 * isn't the same as none: a caller that took it for none would set up a
 * second Project.
 */
export async function keptLocalFiles(config: string, folders: readonly string[]): Promise<KeptLocalFiles> {
  const read = await Promise.all((await Promise.all(folders.map(onePath))).map((folder) => keptFor(config, folder)));
  const newest = read.flatMap((entry) => entry.kept).toSorted((one, other) => other.savedAt.localeCompare(one.savedAt));

  // One Project once, from the folder that had it last.
  return { kept: newest.filter((entry, index) => newest.findIndex((other) => other.project.projectId === entry.project.projectId) === index), unread: read.flatMap((entry) => entry.unread) };
}

async function keptFor(config: string, folder: string): Promise<KeptLocalFiles> {
  const at = keptIn(config, folder);

  const names = await namesIn(at);

  if (names === null) return { kept: [], unread: [at] };

  const files = names.filter(isKept).map((name) => join(at, name));
  const read = await Promise.all(files.map(async (file) => ({ file, kept: keptOf(await readFile(file, "utf8").catch(() => "")) })));

  return { kept: read.flatMap(({ kept }) => kept ?? []), unread: read.flatMap(({ file, kept }) => (kept === null ? [file] : [])) };
}

function keptOf(text: string): KeptLocalFile | null {
  const read = keptSchema.safeParse(parseJson(text));
  const project = read.success ? localFilePlace(read.data.text) : null;

  return read.success && project !== null ? { ...read.data, project } : null;
}
