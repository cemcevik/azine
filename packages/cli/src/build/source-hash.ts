import { createHash } from "node:crypto";
import { copyFile, lstat, mkdtemp, readdir, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { projectPathOf } from "../link.ts";
import { isEnvFileName, linkTarget } from "./pack.ts";
import { runCommand } from "./run.ts";

import type { BuildMethod } from "./detect.ts";
import type { FunctionsEntry, HonoEntry } from "@azine/engine";

/**
 * The image's source hash, which names it so the same code built the same
 * way reuses it: a SHA-256 of the source tree's hash, with
 * the Project's own files (`leftOut`: `azine.json`) left out as the image
 * never reads them, and of how the Route builds it (`how`: the build and start commands,
 * Railpack's settings, the port, the server entry azine adds, the folder
 * built from), the part of `azine.json` the build does read. A sizing or
 * job setting changes neither; a changed build command changes the second.
 */
export async function imageSourceHash(folder: string, how: BuildMethod, leftOut: readonly string[], env: Record<string, string | undefined>): Promise<string> {
  const tree = await sourceTreeHash(folder, env, leftOut);

  return createHash("sha256").update(`${tree}\0${buildText(how)}`).digest("hex");
}

/**
 * The build method as text, each field in a set place, so the Plan's copy
 * and the driver's (read back through its own schema, in its key order)
 * give the same text. A field added to `BuildMethod` the build reads goes
 * here too.
 */
function buildText(how: BuildMethod): string {
  const entry = (hono: HonoEntry | null) => (hono === null ? null : [hono.module, hono.serves, hono.compile ?? null]);

  if (how.method === "dockerfile") return JSON.stringify(["dockerfile", how.root ?? null]);

  if (how.method === "azure") return JSON.stringify(["azure", functionsEntryText(how.functionsEntry), how.prebuilt === undefined ? null : [how.prebuilt.root, how.prebuilt.buildCommand, how.prebuilt.manager]]);

  const settings = Object.entries(how.settings).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  return JSON.stringify(["railpack", how.commands.buildCommand ?? null, how.commands.startCommand ?? null, settings, how.port, entry(how.serverEntry), how.root ?? null]);
}

/**
 * The source tree's hash, without the files of `leftOut` that the folder
 * holds: `HEAD^{tree}` (of the folder, inside its repository) on a clean
 * checkout that leaves nothing out; otherwise the tree `git write-tree`
 * gives from a throwaway index, so the user's own index is never touched;
 * without git, a SHA-256 of the build context, which never holds an env
 * file: a copy without them, as on another machine, reuses the image.
 */
async function sourceTreeHash(folder: string, env: Record<string, string | undefined>, leftOut: readonly string[]): Promise<string> {
  const left = leftOut.flatMap((file) => projectPathOf(folder, file) ?? []);

  return (await gitTreeHash(folder, env, left)) ?? contextHash(folder, left);
}

/** The folder's git tree, without the files at `left` (from the folder), or null when it isn't in a git checkout git can read. */
async function gitTreeHash(folder: string, env: Record<string, string | undefined>, left: readonly string[]): Promise<string | null> {
  const git = async (args: string[], extra: Record<string, string> = {}) => {
    const result = await runCommand(["git", ...args], { cwd: folder, env: { ...env, ...extra } });

    return result?.exitCode === 0 ? result.stdout.trim() : null;
  };

  const prefix = await git(["rev-parse", "--show-prefix"]);

  if (prefix === null) return null;

  const status = await git(["status", "--porcelain", "--untracked-files=all", "--", "."]);
  const head = await git(["rev-parse", "--verify", "--quiet", `HEAD:${prefix}`]);

  if (status === "" && head !== null && left.length === 0) return head;

  const scratch = await mkdtemp(join(tmpdir(), "azine-index-"));

  try {
    const index = join(scratch, "index");
    const realIndex = await git(["rev-parse", "--git-path", "index"]);

    // Starting from the user's index only saves git rehashing unchanged files; `add -A` makes the folder match the working tree.
    if (realIndex !== null) await copyFile(isAbsolute(realIndex) ? realIndex : join(folder, realIndex), index).catch(() => undefined);

    const throwaway = { GIT_INDEX_FILE: index };

    if ((await git(["add", "--all", "--", "."], throwaway)) === null) return null;

    if (left.length > 0 && (await git(["rm", "--cached", "--quiet", "--ignore-unmatch", "--", ...left.map((path) => `:(literal)${path}`)], throwaway)) === null) return null;

    return await git(["write-tree", ...(prefix === "" ? [] : [`--prefix=${prefix}`])], throwaway);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * A SHA-256 over every file in the folder but env files (`.env*`, as no
 * build sees them) and those at `left`: its `/`-separated path, whether
 * it is executable, and its content (a link's target, `/`-separated). On
 * Windows, which keeps no executable bit, every file counts as git counts a
 * file outside its index, not executable, so the same tree hashes as on
 * Linux.
 */
export async function contextHash(folder: string, left: readonly string[], platform: NodeJS.Platform = process.platform): Promise<string> {
  const hash = createHash("sha256");
  const entries = await readdir(folder, { recursive: true });

  // Windows' separator is `\`; elsewhere `\` is part of a file's name, as git keeps it.
  const named = entries.map((entry) => ({ entry, name: platform === "win32" ? entry.split("\\").join("/") : entry }));

  for (const { entry, name } of named.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const path = join(folder, entry);
    const stats = await lstat(path);

    if (stats.isDirectory() || isEnvFile(name) || left.includes(name)) continue;

    const content = stats.isSymbolicLink() ? Buffer.from(linkTarget(await readlink(path), dirname(path), platform)) : Buffer.from(await Bun.file(path).arrayBuffer());
    const kind = stats.isSymbolicLink() ? "link" : platform === "win32" || (stats.mode & 0o111) === 0 ? "file" : "exec";

    hash.update(`${name}\0${kind}\0${content.length}\0`);
    hash.update(content);
  }

  return hash.digest("hex");
}

/** Whether a path in the folder is an env file (`.env`, `.env.production`, `.env.example`…), which the build leaves out of its context. */
function isEnvFile(path: string): boolean {
  return isEnvFileName(path.split("/").at(-1) ?? "");
}

/** What azine's entry for Functions imports, each field in a set place: its kind first. */
function functionsEntryText(entry: FunctionsEntry | null): unknown[] | null {
  if (entry === null) return null;

  return entry.kind === "hono" ? ["hono", entry.module, entry.serves, entry.compile ?? null, entry.built ?? null] : ["express", entry.module, entry.compile ?? null];
}
