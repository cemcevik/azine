// The source a build in Azure builds from: the App's folder as a gzipped
// tar, written by azine itself so
// the user's machine needs neither Docker nor tar. It follows the ignore
// file a local build uses (the Dockerfile's own `<Dockerfile>.dockerignore`,
// else the folder's `.dockerignore`) with Docker's rules, then always
// leaves out env files, azine.local.json and `.git`, whatever that file says, and always
// keeps the Dockerfile, as docker does.
import { createWriteStream } from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";
import { join, win32 } from "node:path";
import { createGzip } from "node:zlib";

import { localFileName } from "@azine/engine";

import { runCommand } from "./run.ts";

/** What telling an archive entry's mode needs of the machine: its platform, and the environment git runs with; tests inject them. */
export type ModeHost = { platform: NodeJS.Platform; env: Record<string, string | undefined> };

/** This machine, for an archive's modes. */
export function modeHostOf(env: Record<string, string | undefined>): ModeHost {
  return { platform: process.platform, env };
}

/**
 * How an archive entry's mode is told, from the folder's `/`-separated path
 * and what `lstat` gave: the file's own bits where the OS keeps them; on
 * Windows, which keeps no
 * executable bit, `0755` where git's index records the file as `100755`,
 * else `0644`. Outside git, `0755` for a package manager's launcher under
 * any `node_modules/.bin/` (a prebuilt Function App's folder, which git
 * doesn't hold: npm on Windows writes a `#!/bin/sh` launcher there beside
 * its `.cmd` and `.ps1`, which Linux runs only with the bit), and `0644`
 * for every other file.
 */
export async function entryModes(folder: string, host: ModeHost): Promise<(path: string, mode: number) => number> {
  if (host.platform !== "win32") return (_path, mode) => mode & 0o777;

  // From the folder, git lists the paths under it relative to it, `/`-separated; -z leaves them unquoted.
  const listed = await runCommand(["git", "ls-files", "--stage", "-z", "--", "."], { cwd: folder, env: host.env });
  const lines = listed?.exitCode === 0 ? listed.stdout.split("\0") : [];
  // Each path git holds, with the mode its index records (`100644`, `100755`, `120000` for a link).
  const staged = new Map<string, string>();

  for (const line of lines) {
    const [, recorded, path] = /^(\d{6}) [0-9a-f]+ \d+\t(.+)$/s.exec(line) ?? [];

    if (recorded !== undefined && path !== undefined) staged.set(path, recorded);
  }

  return (path) => {
    const recorded = staged.get(path);

    if (recorded !== undefined) return recorded === "100755" ? 0o755 : 0o644;

    return /(^|\/)node_modules\/\.bin\/[^/]+$/.test(path) ? 0o755 : 0o644;
  };
}

/**
 * A link's target as an archive or hash holds it: on Windows, `/`-separated,
 * and relative to the link's folder when Windows gave it absolute;
 * elsewhere as `readlink` gave it.
 */
export function linkTarget(target: string, linkFolder: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return target;

  const relative = win32.isAbsolute(target) ? win32.relative(linkFolder, target) : target;

  return relative.split("\\").join("/");
}

/** What azine uploads at most for a build in Azure, packed (a starting value). */
export const uploadLimit = 500 * 1024 * 1024;

/** One line of an ignore file: the pattern as a regular expression, and whether it lets a path back in (`!`). */
type IgnoreRule = { pattern: RegExp; exception: boolean };

/** The env files no build sees, whatever the ignore file says, as its patterns: `.env`, `.env.production`, `.env.example`… anywhere in the App's folder. */
const envFilePatterns = [".env*", "**/.env*"];

/** What no build sees and no image holds, whatever the ignore file says: env files, and a Template's azine.local.json, which says where the Project is deployed. */
export const neverBuiltPatterns = [...envFilePatterns, localFileName, `**/${localFileName}`];

/** Whether a file's name is an env file's, as `envFilePatterns` match it. */
export function isEnvFileName(name: string): boolean {
  return name.startsWith(".env");
}

/**
 * The text of the ignore file a build follows, wherever it runs: the
 * Dockerfile's own `<Dockerfile>.dockerignore`, else the folder's
 * `.dockerignore`; a Railpack build (`dockerfile` null) reads the folder's.
 * Empty when there is none.
 */
export async function ignoreFileOf(folder: string, dockerfile: string | null): Promise<string> {
  const folders = () => Bun.file(join(folder, ".dockerignore")).text().catch(() => "");

  return dockerfile === null ? folders() : Bun.file(`${dockerfile}.dockerignore`).text().catch(folders);
}

/** What azine never uploads, after the ignore file's own rules: what no build sees, and git's history. */
const alwaysOut = [...neverBuiltPatterns, ".git", "**/.git"];

/**
 * A pattern of Docker's ignore files as a regular expression over a path
 * relative to the folder, `/`-separated (Docker's patternmatcher, as
 * docs.docker.com "Build context", ".dockerignore files" describes it):
 * `*` any run of characters but `/`, `?` one such character, `**` any
 * number of folders, `[…]` a class, `\` escapes the next character; a
 * leading or trailing `/` is dropped, and `.`/`..` parts are cleaned.
 */
function patternOf(text: string): RegExp {
  const parts: string[] = [];

  for (const part of text.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }

  const cleaned = parts.join("/");

  let source = "";

  for (let index = 0; index < cleaned.length; index += 1) {
    const char = cleaned[index] ?? "";

    if (char === "*") {
      if (cleaned[index + 1] === "*") {
        index += 1;

        // `**/` matches no folder too.
        if (cleaned[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "[") {
      const end = cleaned.indexOf("]", index + 1);

      if (end === -1) {
        source += "\\[";
      } else {
        const inner = cleaned.slice(index + 1, end).replace(/^!/, "^").replaceAll("\\", "\\\\");

        source += `[${inner}]`;
        index = end;
      }
    } else if (char === "\\") {
      index += 1;
      source += (cleaned[index] ?? "").replaceAll(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    } else {
      source += char.replaceAll(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    }
  }

  return new RegExp(`^${source}$`);
}

/** An ignore file's rules, in order, then azine's own; blank lines and `#` comments skipped. */
export function ignoreRules(text: string): IgnoreRule[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

  return [...lines, ...alwaysOut].flatMap((line) => {
    const exception = line.startsWith("!");
    const body = (exception ? line.slice(1) : line).trim();

    return body === "" ? [] : [{ pattern: patternOf(body), exception }];
  });
}

/**
 * Whether a path is left out: the last rule that matches it, or one of
 * its parent folders, decides (Docker's `MatchesOrParentMatches`).
 */
export function ignored(rules: readonly IgnoreRule[], path: string): boolean {
  const parts = path.split("/");
  const prefixes = parts.map((_part, index) => parts.slice(0, index + 1).join("/"));
  let out = false;

  for (const rule of rules) {
    if (prefixes.some((prefix) => rule.pattern.test(prefix))) out = !rule.exception;
  }

  return out;
}

/** The packed source: its gzipped tar on disk, how many files it holds, and its size. */
export type PackedSource = { file: string; files: number; size: number };

/** Why packing stopped: the tar outgrew the upload limit. */
export class SourceTooLarge extends Error {
  constructor(readonly size: number) {
    super(`The packed source is over ${uploadLimit} bytes`);
  }
}

/**
 * Packs `folder` into the gzipped tar at `file`, following `ignoreText`
 * (the ignore file's content, empty for none) and always keeping
 * `dockerfile` (relative to the folder). Stops with SourceTooLarge as soon
 * as the gzipped output passes `limit`.
 */
export async function packSource(folder: string, ignoreText: string, dockerfile: string, file: string, limit = uploadLimit, host: ModeHost = modeHostOf(process.env)): Promise<PackedSource> {
  const rules = ignoreRules(ignoreText);
  const modeOf = await entryModes(folder, host);
  // With no rule that lets a path back in, a folder left out is never read.
  const exceptions = rules.some((rule) => rule.exception);
  const gzip = createGzip();
  const out = createWriteStream(file, { mode: 0o600 });
  let size = 0;
  let files = 0;
  let tooLarge = false;

  gzip.on("data", (chunk: Buffer) => {
    size += chunk.length;

    if (size > limit) tooLarge = true;
  });
  gzip.pipe(out);

  const closed = new Promise<void>((resolve, reject) => {
    out.on("close", resolve);
    out.on("error", reject);
    gzip.on("error", reject);
  });

  const write = async (chunk: Uint8Array) => {
    if (tooLarge) throw new SourceTooLarge(size);

    if (!gzip.write(chunk)) await new Promise<void>((resolve) => gzip.once("drain", () => resolve()));
  };

  const walk = async (relative: string): Promise<void> => {
    const entries = (await readdir(join(folder, relative), { withFileTypes: true })).toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      const full = join(folder, path);
      const out = ignored(rules, path) && path !== dockerfile;

      if (entry.isDirectory()) {
        // A folder left out is still read when a later `!` rule may let something in it back in; azine's own rules can't be undone.
        if (!out || (exceptions && !ignored(rules.slice(rules.length - alwaysOut.length), path))) await walk(path);

        continue;
      }

      if (out) continue;

      const stats = await lstat(full);

      if (stats.isSymbolicLink()) {
        await write(tarHeader(path, { type: "symlink", mode: 0o777, size: 0, link: linkTarget(await readlink(full), join(full, ".."), host.platform) }));
        files += 1;
      } else if (stats.isFile()) {
        // Streamed, so a large file never sits in memory whole, and the limit stops the pack partway through it.
        let written = 0;

        await write(tarHeader(path, { type: "file", mode: modeOf(path, stats.mode), size: stats.size }));

        for await (const chunk of Bun.file(full).stream()) {
          // A file that grew while being packed keeps the size its header gave.
          const part = chunk.subarray(0, Math.max(0, stats.size - written));

          written += part.length;
          await write(part);
        }

        // A file that shrank while being packed is filled up to its header's size.
        await write(new Uint8Array(stats.size - written + padding(stats.size)));
        files += 1;
      }
    }
  };

  try {
    await walk("");
    // Two empty blocks end the archive.
    await write(new Uint8Array(1024));
    gzip.end();
    await closed;
  } catch (error) {
    // What gzip still holds goes nowhere: the file is left half-written, and its folder goes with the build.
    gzip.unpipe(out);
    gzip.destroy();
    out.destroy();
    await closed.catch(() => undefined);

    throw error;
  }

  if (tooLarge) throw new SourceTooLarge(size);

  return { file, files, size };
}

/** The zeros after an entry's content up to the next 512-byte block. */
function padding(length: number): number {
  return (512 - (length % 512)) % 512;
}

const encoder = new TextEncoder();

/**
 * A ustar header (POSIX.1-1988, as GNU tar documents it), preceded by a
 * PAX extended header (`x`) holding the path, or the link, when either is
 * longer than ustar's fields or not ASCII. Times are zero, so the same
 * folder packs to the same bytes.
 */
function tarHeader(path: string, entry: { type: "file" | "symlink"; mode: number; size: number; link?: string }): Uint8Array {
  const link = entry.link ?? "";
  const long = encoder.encode(path).length > 100 || encoder.encode(link).length > 100 || /[^\x20-\x7e]/.test(path + link);

  if (!long) return ustar(path, entry.type === "file" ? "0" : "2", entry.mode, entry.size, link);

  const records = [`path=${path}`, ...(link === "" ? [] : [`linkpath=${link}`])].map(paxRecord).join("");
  const body = encoder.encode(records);
  const pax = ustar("PaxHeader", "x", 0o644, body.length, "");
  const short = ustar(path.slice(-100).replace(/^\/+/, ""), entry.type === "file" ? "0" : "2", entry.mode, entry.size, link.slice(0, 100));
  const whole = new Uint8Array(pax.length + body.length + padding(body.length) + short.length);

  whole.set(pax, 0);
  whole.set(body, pax.length);
  whole.set(short, pax.length + body.length + padding(body.length));

  return whole;
}

/** A PAX record, `<length> <key>=<value>\n`, its length in UTF-8 bytes counting itself. */
function paxRecord(field: string): string {
  const rest = ` ${field}\n`;
  const bytes = (text: string) => encoder.encode(text).length;
  let length = bytes(rest);

  while (bytes(`${length}${rest}`) !== length) length = bytes(`${length}${rest}`);

  return `${length}${rest}`;
}

function ustar(name: string, type: string, mode: number, size: number, link: string): Uint8Array {
  const block = new Uint8Array(512);
  const put = (offset: number, length: number, value: string) => block.set(encoder.encode(value).slice(0, length), offset);
  const octal = (offset: number, length: number, value: number) => put(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);

  put(0, 100, name);
  octal(100, 8, mode);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, 0);
  // The checksum is summed with its own field as spaces.
  put(148, 8, "        ");
  put(156, 1, type);
  put(157, 100, link);
  put(257, 6, "ustar\0");
  put(263, 2, "00");

  const sum = block.reduce((total, byte) => total + byte, 0);

  put(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);

  return block;
}
