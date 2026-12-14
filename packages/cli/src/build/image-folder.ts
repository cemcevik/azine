// A workspace Function App's folder built in Azure: the ACR Tasks run
// builds Railpack's
// plan of the workspace's root into an image whose final filesystem is
// Railpack's runtime base with the flat folder alone (`deploy.inputs`),
// pushed to the registry the build runs in; the folder is then read from
// the image's layers through the registry's API, from the top layer down,
// and the image deleted. Nothing but HTTP from this machine: no Docker.
import { cp, lstat, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, posix, relative, sep } from "node:path";

import { AzineError, functionAppFolder } from "@azine/engine";

import type { RegistryClient } from "./registry.ts";
import type { ImageStep, ImageTarget, Logger } from "@azine/engine";

/** One entry of a layer's tar, as far as the folder needs it. */
export type TarEntry = { path: string; type: "file" | "directory" | "symlink" | "hardlink" | "other"; mode: number; link: string; data: Uint8Array };

const decoder = new TextDecoder();

/** A NUL-ended field of a tar header. */
function field(header: Uint8Array, at: number, length: number): string {
  const bytes = header.subarray(at, at + length);
  const end = bytes.indexOf(0);

  return decoder.decode(end === -1 ? bytes : bytes.subarray(0, end));
}

/** A tar header's number: octal text, or base-256 when its first byte's high bit is set (GNU's form for large values). */
function numberField(header: Uint8Array, at: number, length: number): number {
  const bytes = header.subarray(at, at + length);

  if (((bytes[0] ?? 0) & 0x80) !== 0) return bytes.subarray(1).reduce((total, byte) => total * 256 + byte, (bytes[0] ?? 0) & 0x7f);

  const text = field(header, at, length).trim();

  return text === "" ? 0 : Number.parseInt(text, 8);
}

/** A pax extended header's records (`<length> <key>=<value>\n`, POSIX.1-2001 pax format). */
function paxRecords(data: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  let at = 0;

  while (at < data.length) {
    const space = data.indexOf(0x20, at);

    if (space === -1) break;

    const length = Number.parseInt(decoder.decode(data.subarray(at, space)), 10);

    if (!Number.isFinite(length) || length <= 0) break;

    const record = decoder.decode(data.subarray(space + 1, at + length - 1));
    const equals = record.indexOf("=");

    if (equals !== -1) records.set(record.slice(0, equals), record.slice(equals + 1));

    at += length;
  }

  return records;
}

/** What each tar type flag is: regular files (`0`, an old archive's empty flag, `7` contiguous), folders, symbolic and hard links. */
const typeOf = new Map<string, TarEntry["type"]>([
  ["0", "file"],
  ["", "file"],
  ["7", "file"],
  ["5", "directory"],
  ["2", "symlink"],
  ["1", "hardlink"],
]);

/**
 * The entries of a tar (ustar, with pax and GNU long names, as BuildKit
 * and docker write image layers), in order. A path keeps its form in the
 * archive (`app/…`, or `./app/…`).
 */
export function tarEntries(bytes: Uint8Array): TarEntry[] {
  const entries: TarEntry[] = [];
  let at = 0;
  let pax = new Map<string, string>();
  let longPath: string | null = null;
  let longLink: string | null = null;

  while (at + 512 <= bytes.length) {
    const header = bytes.subarray(at, at + 512);

    // Two zero blocks end the archive; one is enough to stop reading.
    if (header.every((byte) => byte === 0)) break;

    const flag = field(header, 156, 1);
    const paxSize = pax.get("size");
    const size = paxSize === undefined ? numberField(header, 124, 12) : Number(paxSize);
    const data = bytes.subarray(at + 512, at + 512 + size);

    at += 512 + Math.ceil(size / 512) * 512;

    if (flag === "x") {
      pax = paxRecords(data);

      continue;
    }

    if (flag === "g") continue;

    if (flag === "L" || flag === "K") {
      const end = data.indexOf(0);
      const text = decoder.decode(end === -1 ? data : data.subarray(0, end));

      if (flag === "L") longPath = text;
      else longLink = text;

      continue;
    }

    const prefix = field(header, 257, 5) === "ustar" ? field(header, 345, 155) : "";
    const name = field(header, 0, 100);

    entries.push({
      path: pax.get("path") ?? longPath ?? (prefix === "" ? name : `${prefix}/${name}`),
      type: typeOf.get(flag) ?? "other",
      mode: numberField(header, 100, 8),
      link: pax.get("linkpath") ?? longLink ?? field(header, 157, 100),
      data,
    });

    pax = new Map();
    longPath = null;
    longLink = null;
  }

  return entries;
}

/** A path in the image as a plain one from its root: no `./`, no leading or trailing `/`. */
function imagePath(path: string): string {
  return posix.normalize(`/${path}`).slice(1).replace(/\/$/, "");
}

/** Whether `path` is `folder` or inside it. */
function within(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

/** What a layer read so far hides from the layers below it: whiteouts (`.wh.<name>`) and opaque folders (`.wh..wh..opq`), as the OCI image spec's layer changesets mark them. */
type Hidden = { paths: Set<string>; opaque: Set<string> };

function hidden(path: string, by: Hidden): boolean {
  for (const gone of by.paths) if (within(path, gone)) return true;

  for (const folder of by.opaque) if (path.startsWith(`${folder}/`)) return true;

  return false;
}

/** A layer's bytes as a tar: gunzipped when gzip's magic opens them (BuildKit pushes gzip layers by default), else as they are. */
function layerTar(bytes: Uint8Array<ArrayBuffer>): Uint8Array {
  return bytes[0] === 0x1f && bytes[1] === 0x8b ? Bun.gunzipSync(bytes) : bytes;
}

/**
 * Writes `folder` (a path in the image) out of the image's layers into
 * `dest`, reading from the top layer down: a path an upper layer wrote or
 * hid is never taken from a lower one. Stops once a layer held the
 * folder's `package.json`: the plan's last step copies the folder into the
 * image whole (Railpack's `deploy.inputs`), so the runtime base's layers
 * below it are never downloaded. A link stays a link when it leads inside
 * the folder (written relative), and is left out otherwise; a path that
 * would land outside `dest` is left out. On Windows, where a link needs
 * Developer Mode, a link inside the folder is written as a copy of what it
 * leads to once every layer is read (`copiedLinks`). BUILD_FAILED when no
 * layer holds the package.
 */
async function readImageFolder(client: RegistryClient, image: { repository: string; digest: string }, folder: string, dest: string, logger: Logger): Promise<string> {
  const root = imagePath(folder);
  const links: HeldLink[] | null = process.platform === "win32" ? [] : null;
  const access = await client.pullToken(image.repository);
  const layers = await client.layersOf(access, image.repository, image.digest);
  const taken = new Set<string>();
  const above: Hidden = { paths: new Set(), opaque: new Set() };
  let found = false;
  let read = 0;

  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true, mode: 0o700 });

  for (const layer of layers.toReversed()) {
    const entries = tarEntries(layerTar(await client.blob(access, image.repository, layer)));
    const here: Hidden = { paths: new Set(), opaque: new Set() };
    const files = new Map<string, Uint8Array>();

    read += 1;

    for (const entry of entries) {
      const path = imagePath(entry.path);
      const base = posix.basename(path);

      // A whiteout hides what is below it, from the next layer down.
      if (base === ".wh..wh..opq") here.opaque.add(posix.dirname(path));
      else if (base.startsWith(".wh.")) here.paths.add(posix.join(posix.dirname(path), base.slice(4)));

      // A hard link may name any earlier file of the layer, in the folder or not.
      if (entry.type === "file") files.set(path, entry.data);

      if (base.startsWith(".wh.") || !within(path, root) || taken.has(path) || hidden(path, above)) continue;

      const kept = await written(entry, { path, root, dest, files, links, logger });

      if (kept) taken.add(path);

      if (path === `${root}/package.json` && kept) found = true;
    }

    for (const path of here.paths) above.paths.add(path);

    for (const path of here.opaque) above.opaque.add(path);

    if (found) break;
  }

  logger.log("info", "build.folder-read", { repository: image.repository, digest: image.digest, layers: read, of: layers.length, files: taken.size });

  if (!found) throw new AzineError("BUILD_FAILED", `The image built in Azure holds no package in ${folder}`, { details: { repository: image.repository, digest: image.digest } });

  if (links !== null) await copiedLinks(links, logger);

  return dest;
}

/** Writes one entry of the folder under `dest`; false when it is left out (a link leading outside the folder, a path outside `dest`, a device). */
async function written(entry: TarEntry, at: { path: string; root: string; dest: string; files: Map<string, Uint8Array>; links: HeldLink[] | null; logger: Logger }): Promise<boolean> {
  const inside = at.path === at.root ? "" : at.path.slice(at.root.length + 1);
  const target = join(at.dest, inside);

  // Never written outside the folder, whatever the archive says.
  if (relative(at.dest, target).split(sep).includes("..")) return false;

  if (entry.type === "directory") {
    await mkdir(target, { recursive: true });

    return true;
  }

  await mkdir(dirname(target), { recursive: true });

  // A path already on disk came from this layer's earlier entry for it; the later one stands.
  if (await lstat(target).then(() => true, () => false)) await rm(target, { recursive: true, force: true });

  if (entry.type === "file" || entry.type === "hardlink") {
    // A hard link names an earlier entry of the same archive.
    const data = entry.type === "file" ? entry.data : at.files.get(imagePath(entry.link));

    if (data === undefined) return false;

    await writeFile(target, data, { mode: entry.mode & 0o755 });

    return true;
  }

  if (entry.type !== "symlink") return false;

  const leadsTo = posix.normalize(entry.link.startsWith("/") ? entry.link : posix.join(posix.dirname(`/${at.path}`), entry.link)).slice(1);

  if (!within(leadsTo, at.root) || leadsTo === at.path) {
    at.logger.log("warn", "build.link-left-out", { path: at.path, link: entry.link });

    return false;
  }

  if (at.links !== null) {
    at.links.push({ path: target, leadsTo: join(at.dest, leadsTo === at.root ? "" : leadsTo.slice(at.root.length + 1)) });

    return true;
  }

  await symlink(posix.relative(posix.dirname(at.path), leadsTo), target);

  return true;
}

/** A link the folder holds on Windows, to be written as a copy: where it goes, and the path in the folder it leads to. */
export type HeldLink = { path: string; leadsTo: string };

/** Whether `path` is `folder` or inside it, as this OS writes paths. */
function inside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}${sep}`);
}

/**
 * Writes each link as a copy of what it leads to (on Windows a link needs
 * Developer Mode, and the zip stores a link's file
 * on Windows a link needs Developer Mode, and the zip stores a link's file
 * anyway). A link is copied once what it leads to is there and holds no
 * link still to copy, so a link to a link, or to a folder holding one,
 * copies whole; one that leads nowhere, or into a folder it is in, is left
 * out, as a link leading outside the folder is.
 */
export async function copiedLinks(links: readonly HeldLink[], logger: Logger): Promise<void> {
  let pending = [...links];

  for (;;) {
    const ready: HeldLink[] = [];

    for (const link of pending) {
      const there = await lstat(link.leadsTo).then(() => true, () => false);

      if (there && !pending.some((other) => inside(other.path, link.leadsTo))) ready.push(link);
    }

    if (ready.length === 0) break;

    for (const link of ready) await cp(link.leadsTo, link.path, { recursive: true });

    pending = pending.filter((link) => !ready.includes(link));
  }

  for (const link of pending) logger.log("warn", "build.link-left-out", { path: link.path, link: link.leadsTo });
}

/** What the folder's build in Azure runs with: the image step that builds and pushes it, the registry client for where it went, and the deploy's folder its copy goes in. */
export type FolderInAzure = {
  image: ImageStep;
  client: (loginServer: string) => RegistryClient;
  scratch: string;
  signal: AbortSignal;
  logger: Logger;
};

/**
 * Builds a workspace Function App's flat folder in Azure and returns where
 * its copy is on this machine: the image built and pushed where `target`
 * says (the Project's registry, or a private one's staging registry), the
 * folder read out of it, then the image deleted, whether the read went
 * through or not; a delete that fails is logged and the deploy goes on.
 * The build cache beside it (`:buildcache`, never in a staging registry)
 * stays, so the next build reuses it.
 */
export async function folderBuiltInAzure(target: ImageTarget, run: FolderInAzure): Promise<string> {
  const pushed = await run.image(target, run.signal);

  if (pushed.digest === null) throw new AzineError("INTERNAL_ERROR", `The build in ${target.loginServer} left no digest to read ${pushed.repository} by`);

  const image = { repository: pushed.repository, digest: pushed.digest };
  const client = run.client(target.loginServer);

  try {
    return await readImageFolder(client, image, functionAppFolder, join(run.scratch, "function-folder"), run.logger);
  } finally {
    await client.deleteManifest(image.repository, image.digest).then(
      () => run.logger.log("info", "image.deleted", { registry: target.loginServer, image: `${image.repository}@${image.digest}` }),
      (error: Error) => run.logger.log("warn", "image.delete-failed", { registry: target.loginServer, image: `${image.repository}@${image.digest}`, error: error.message }),
    );
  }
}
