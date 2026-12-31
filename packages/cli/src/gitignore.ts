import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { runCommand } from "./build/run.ts";

// What git ignores and tracks of the files azine writes that must not be
// committed: a pulled env file, a Template's azine.local.json.

/**
 * Whether git ignores `path` (relative to `folder`), by `git check-ignore`:
 * null when there is nothing to ask, outside a git repository or without git.
 */
export async function gitIgnores(folder: string, path: string, env: Record<string, string | undefined>): Promise<boolean | null> {
  const result = await runCommand(["git", "check-ignore", "--quiet", "--", path], { cwd: folder, env });

  // 0 ignored, 1 not; anything else (128: not a repository) is nothing to check.
  if (result === null || result.exitCode > 1) return null;

  return result.exitCode === 0;
}

/** Whether git tracks the file at `path`; false where git can't say. */
export async function isTracked(folder: string, path: string, env: Record<string, string | undefined>): Promise<boolean> {
  const result = await runCommand(["git", "ls-files", "--error-unmatch", "--", path], { cwd: folder, env });

  return result?.exitCode === 0;
}

/** Whether the `.gitignore` in `folder` names its file `name` on a line of its own, for a folder git can't answer for. */
export async function gitignoreNames(folder: string, name: string): Promise<boolean> {
  const text = await readFile(join(folder, ".gitignore"), "utf8").catch(() => "");

  return text.split(/\r?\n/).some((line) => [name, `/${name}`].includes(line.trim()));
}

/** Adds `path`'s file to the `.gitignore` next to it, on a line of its own anchored there (`/.env.local`), so a file of the same name in a subfolder isn't ignored too. */
export async function addToGitignore(folder: string, path: string): Promise<void> {
  const target = resolve(folder, path);
  const gitignore = join(dirname(target), ".gitignore");
  const text = (await readFile(gitignore, "utf8").catch(() => null)) ?? "";

  await writeFile(gitignore, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}/${basename(target)}\n`);
}

/**
 * Makes git ignore `name` in `folder` on this machine alone, through the
 * repository's info/exclude (https://git-scm.com/docs/gitignore): for a file
 * azine writes into another checkout than the one it works in, whose
 * .gitignore it leaves as it is.
 */
export async function excludeHere(folder: string, name: string, env: Record<string, string | undefined>): Promise<void> {
  if ((await gitIgnores(folder, name, env)) !== false) return;

  const read = await runCommand(["git", "rev-parse", "--git-path", "info/exclude", "--show-prefix"], { cwd: folder, env });
  const [path = "", prefix = ""] = read?.exitCode === 0 ? read.stdout.split(/\r?\n/) : [];

  if (path === "") return;

  const file = resolve(folder, path);
  const text = await readFile(file, "utf8").catch(() => "");
  // A folder's name may hold characters that a pattern reads as more than themselves.
  const pattern = `/${`${prefix}${name}`.replaceAll(/[\\*?[\]]/g, (character) => `\\${character}`)}`;

  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${pattern}\n`);
}
