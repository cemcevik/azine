// A Function App's code as it goes up: the App's folder as a zip, written
// by azine itself so the
// user's machine needs no zip tool, with its source and not its
// `node_modules` (the build on Azure installs them). Env files, git's
// history and `local.settings.json` (the Functions tools' local secrets)
// never go up. A workspace package's flat folder goes up with its
// `node_modules`, each file stored
// as the file a link leads to, never as a link.
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import { AzineError, localFileName } from "@azine/engine";

import { otherLockfiles } from "./detect.ts";
import { entryModes, isEnvFileName, modeHostOf, uploadLimit } from "./pack.ts";

import type { ModeHost } from "./pack.ts";
import type { AddedFile } from "@azine/engine";

/** What never goes up, by a path part's name: installed packages, git's history, the Functions tools' local settings, a Template's azine.local.json, and other package managers' lockfiles, which Azure's npm build doesn't use. */
const leftOut = new Set(["node_modules", ".git", "local.settings.json", localFileName, ...otherLockfiles]);

/** What a prebuilt folder leaves out: as `leftOut`, but its installed packages go up. */
const leftOutPrebuilt = new Set([...leftOut].filter((name) => name !== "node_modules"));

/**
 * How the folder is zipped: its source for a build on Azure (symbolic
 * links left out), or a prebuilt folder with its dependencies, each link
 * followed (never into a folder it is already in, so a loop ends).
 */
export type ZipMode = "source" | "prebuilt";

/** The folder's files to zip, `/`-separated from the folder, sorted so the same folder always zips the same. */
async function filesOf(folder: string, mode: ZipMode, at = "", within: ReadonlySet<string> = new Set()): Promise<string[]> {
  const here = join(folder, at);
  const real = mode === "prebuilt" ? await realpath(here) : here;

  if (within.has(real)) return [];

  const inside = new Set([...within, real]);

  const entries = await readdir(here, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name, "en"))) {
    if ((mode === "source" ? leftOut : leftOutPrebuilt).has(entry.name) || isEnvFileName(entry.name)) continue;

    const path = at === "" ? entry.name : `${at}/${entry.name}`;
    // A prebuilt folder's link stands for what it leads to; one that leads nowhere is left out.
    const kind = entry.isSymbolicLink() && mode === "prebuilt" ? await stat(join(folder, path)).catch(() => null) : entry;

    if (kind?.isDirectory() === true) files.push(...(await filesOf(folder, mode, path, inside)));
    else if (kind?.isFile() === true) files.push(path);
  }

  return files;
}

/** A DOS date and time for the zip's headers (1980-01-01 00:00, so a zip says nothing of when it was made). */
const dosTime = 0;
const dosDate = (0 << 9) | (1 << 5) | 1;

/**
 * Zips the folder (APPNOTE 6.3: local headers, deflated data, a central
 * directory). A package over the upload limit is refused before anything
 * is sent.
 */
export async function zipFolder(folder: string, added: readonly AddedFile[] = [], mode: ZipMode = "source", host: ModeHost = modeHostOf(process.env)): Promise<Uint8Array<ArrayBuffer>> {
  const modeOf = await entryModes(folder, host);
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  // The files azine adds (a Hono App's entry file, host.json and package.json) in place of the folder's own of the same path, which stay as they are on disk.
  const adding = new Map(added.map((file) => [file.path, new TextEncoder().encode(file.text)]));
  const paths = [...new Set([...(await filesOf(folder, mode)), ...adding.keys()])].toSorted((a, b) => a.localeCompare(b, "en"));

  for (const path of paths) {
    const own = adding.get(path);
    const data = own ?? (await readFile(join(folder, path)));
    const packed = deflateRawSync(data);
    const name = new TextEncoder().encode(path);
    const crc = Bun.hash.crc32(data);
    // A link's file: the mode of the file it leads to.
    const permissions = own === undefined ? modeOf(path, (await (mode === "prebuilt" ? stat : lstat)(join(folder, path))).mode) : 0o644;

    const local = new DataView(new ArrayBuffer(30));

    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, 8, true);
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, packed.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);

    const central = new DataView(new ArrayBuffer(46));

    central.setUint32(0, 0x02014b50, true);
    // Made by Unix (3), so the file's mode in the external attributes is read.
    central.setUint16(4, (3 << 8) | 20, true);
    central.setUint16(6, 20, true);
    central.setUint16(8, 0x0800, true);
    central.setUint16(10, 8, true);
    central.setUint16(12, dosTime, true);
    central.setUint16(14, dosDate, true);
    central.setUint32(16, crc, true);
    central.setUint32(20, packed.length, true);
    central.setUint32(24, data.length, true);
    central.setUint16(28, name.length, true);
    central.setUint32(38, ((0o100000 | permissions) << 16) >>> 0, true);
    central.setUint32(42, offset, true);

    locals.push(new Uint8Array(local.buffer), name, packed);
    centrals.push(new Uint8Array(central.buffer), name);
    offset += 30 + name.length + packed.length;

    if (offset > uploadLimit) {
      // As a build in Azure refuses a source over the limit (build/remote.ts).
      throw new AzineError("BUILD_FAILED", `The App's folder packs to over ${uploadLimit / 1024 / 1024} MB, the most azine uploads for a build in Azure`, {
        hint: "move what the Function App doesn't need (build output, large data files) out of its folder, then run azine deploy again",
      });
    }
  }

  const directorySize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  const count = centrals.length / 2;

  // The end record counts files in 16 bits (APPNOTE 6.3, without Zip64): a prebuilt folder's dependencies can hold more.
  if (count > 0xff_ff) {
    throw new AzineError("BUILD_FAILED", `The App's folder holds ${count} files, more than the 65535 a zip azine writes can hold`, {
      hint: "leave out of its production dependencies what the Function App doesn't need, then run azine deploy again",
    });
  }

  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, count, true);
  end.setUint16(10, count, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);

  const parts = [...locals, ...centrals, new Uint8Array(end.buffer)];
  const zip = new Uint8Array(new ArrayBuffer(parts.reduce((sum, part) => sum + part.length, 0)));
  let at = 0;

  for (const part of parts) {
    zip.set(part, at);
    at += part.length;
  }

  return zip;
}
