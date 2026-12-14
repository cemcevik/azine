import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import { AzineError, envFileNames, envKeyNames, exampleEnvFileNames, localEnvFile, portKey } from "@azine/engine";

import { runCommand } from "./build/run.ts";
import { previewPlaceOf } from "./env-scopes.ts";
import { stringValue, stringValues } from "./flag-values.ts";

import type { Invocation } from "./cli.ts";
import type { EnvFileText, EnvPushChoices, EnvPushGiven, HeldPlace } from "@azine/engine";

// The CLI's half of env files: it finds and reads the Project's
// `.env` files and takes the user's choice of them; the engine parses
// them and decides what is written.

/** What a first deploy's env flags chose: exactly the files named (`--env-file`), or none (`--no-env`). Nothing is uploaded by default. */
export type EnvChoice = { kind: "named"; paths: string[] } | { kind: "none" };

/**
 * The env files in the App's folder: `.env`, `.env.production` and
 * `.env.production.local` in precedence order, `.env.local`, and the
 * example files, read for their key names only.
 */
export type FoundEnvFiles = { read: EnvFileText[]; local: EnvFileText | null; examples: EnvFileText[] };

/** A file found in the App's folder, as CHOICE_REQUIRED lists it: its key names, never values. */
type ListedEnvFile = { file: string; keys: string[] };

/** The env flags' choice, or null when none was given; two that contradict each other are INVALID_ARGUMENTS. */
export function envChoiceOf(invocation: Invocation): EnvChoice | null {
  const { values } = invocation;
  const paths = stringValues(values, "env-file");

  if (paths.length > 0 && values["no-env"] === true) {
    throw new AzineError("INVALID_ARGUMENTS", "--env-file and --no-env contradict each other: a first deploy uploads the files named, or none", {
      hint: "run azine deploy again with --env-file <path> (repeatable) or --no-env",
    });
  }

  if (values["no-env"] === true) return { kind: "none" };

  return paths.length > 0 ? { kind: "named", paths } : null;
}

/** A file's text (`file` relative to `folder`), or null when it doesn't exist. */
export async function readIfThere(folder: string, file: string): Promise<EnvFileText | null> {
  const text = await readFile(resolve(folder, file), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;

    throw error;
  });

  return text === null ? null : { file, text };
}

/** The env files in `folder`: `.env`, `.env.production` and `.env.production.local` that exist, `.env.local`, and the example files. Never `.env.development*` or `.env.test*`. */
export async function findEnvFiles(folder: string): Promise<FoundEnvFiles> {
  const [read, local, examples] = await Promise.all([Promise.all(envFileNames.map((file) => readIfThere(folder, file))), readIfThere(folder, localEnvFile), Promise.all(exampleEnvFileNames.map((file) => readIfThere(folder, file)))]);

  return { read: read.filter((found) => found !== null), local, examples: examples.filter((found) => found !== null) };
}

/**
 * The files a person is offered to tick, in the order the ticked ones
 * combine (`next build`'s): `.env`, `.env.production`, `.env.local`,
 * `.env.production.local`.
 */
export function offeredEnvFiles(found: FoundEnvFiles): EnvFileText[] {
  const local = found.local === null ? [] : [found.local];
  const productionLocal = found.read.filter((entry) => entry.file.endsWith(".local"));

  return [...found.read.filter((entry) => !productionLocal.includes(entry)), ...local, ...productionLocal];
}

/** A file in `folder` as a person and `--env-file` name it from `cwd`, with `/` between folders: `.env` there, `web/.env` from the root above it. */
function fromHere(cwd: string, folder: string, file: string): string {
  return relative(cwd, resolve(folder, file)).split(sep).join("/");
}

/** An App's env files where they were found: its folder (`path` from the Project's root), and the folder `from` the root they come from. */
type EnvFolder = { found: FoundEnvFiles; folder: string; from: string };

/** Where an App's env files come from: its own folder, else the Project's root when the App's folder has none and the root has some (`root.found` null when it wasn't read). */
export function envFolderOf(app: { path: string; folder: string; found: FoundEnvFiles }, root: { folder: string; found: FoundEnvFiles | null }): EnvFolder {
  if (app.path !== "." && !hasEnvFiles(app.found) && root.found !== null && hasEnvFiles(root.found)) return { found: root.found, folder: root.folder, from: "." };

  return { found: app.found, folder: app.folder, from: app.path };
}

/**
 * The env files `env push` offers for an App, as a first
 * deploy found them: those in the App's folder (`path`, from the Project's
 * `root`), or the root's when its folder has none, then each file its
 * first deploy uploaded (`saved`, azine.json's `envFiles`, from the root)
 * that is still there and not among them, a later one winning. Each named
 * from `cwd`, where the command runs.
 */
export async function appEnvFiles(cwd: string, root: string, path: string, saved: string[]): Promise<EnvFileText[]> {
  const own = resolve(root, path);
  const ownFound = await findEnvFiles(own);
  const rootFound = own === root || hasEnvFiles(ownFound) ? null : await findEnvFiles(root);
  const { folder, found } = envFolderOf({ path, folder: own, found: ownFound }, { folder: root, found: rootFound });
  const offered = offeredEnvFiles(found).map((entry) => ({ ...entry, file: fromHere(cwd, folder, entry.file) }));
  const named = new Set(offered.map((entry) => entry.file));
  const kept = await Promise.all(saved.map((file) => (named.has(fromHere(cwd, root, file)) ? null : readIfThere(cwd, fromHere(cwd, root, file)))));

  return [...offered, ...kept.filter((entry) => entry !== null)];
}

/** The frameworks whose dev servers read `.env.local`: every other App reads `.env`. */
const localEnvFrameworks: readonly string[] = ["nextjs", "vite"];

/**
 * The file `env pull` writes when `--env-file` names none, in the App's
 * folder (`path`, from the Project's `root`), named from `cwd`:
 * `.env.local` for a Next.js or Vite App by its framework in
 * azine.json, `.env` for any other or none.
 */
export function appPulledEnvFile(cwd: string, root: string, path: string, framework: string | undefined): string {
  return fromHere(cwd, resolve(root, path), framework !== undefined && localEnvFrameworks.includes(framework) ? localEnvFile : ".env");
}

/**
 * The files a deploy's hint names keys from: `.env`, `.env.production`,
 * `.env.production.local` and the example files. Not `.env.local`: it
 * holds this machine's values, and env pull writes it.
 */
export function hintedEnvFiles(found: FoundEnvFiles): EnvFileText[] {
  return [...found.read, ...found.examples];
}

/** The files `--env-file` names, in order, each as given; one that doesn't exist is INVALID_ARGUMENTS. */
export async function readNamedEnvFiles(folder: string, paths: string[], command = "azine deploy"): Promise<EnvFileText[]> {
  return Promise.all(
    paths.map(async (path) => {
      const text = await readFile(resolve(folder, path), "utf8").catch(() => null);

      if (text === null) {
        throw new AzineError("INVALID_ARGUMENTS", `--env-file ${path} names no file azine can read`, {
          hint: `run ${command} again with --env-file set to an env file's path, relative to this folder`,
        });
      }

      return { file: path, text };
    }),
  );
}

/** The files found, as CHOICE_REQUIRED's `details.env.files` lists them; `PORT` is never a key to upload. */
export function listEnvFiles(found: FoundEnvFiles): ListedEnvFile[] {
  return [...found.read, ...(found.local === null ? [] : [found.local])].map((entry) => ({ file: entry.file, keys: envKeyNames(entry.text).filter((key) => key !== portKey) }));
}

/** The env files a choice reads: none for `--no-env`. */
export async function chosenEnvFiles(folder: string, choice: EnvChoice): Promise<EnvFileText[]> {
  return choice.kind === "none" ? [] : readNamedEnvFiles(folder, choice.paths);
}

/** Whether the folder has any env file a first deploy uploads from (examples aside). */
export function hasEnvFiles(found: FoundEnvFiles): boolean {
  return found.read.length > 0 || found.local !== null;
}

/** Whether the folder has env files a first deploy must be told about with an env flag. */
export function needsEnvChoice(choice: EnvChoice | null, found: FoundEnvFiles): boolean {
  return choice === null && hasEnvFiles(found);
}

/** Key names a comma-separated list gives, blanks left out. */
function namesIn(value: string): string[] {
  return value.split(",").flatMap((key) => (key.trim() === "" ? [] : [key.trim()]));
}

/** The keys a choice covers: every conflict (`--flag` alone), the keys listed (`--flag=A,B`), or none (flag absent). */
function keysOf(value: string | undefined): EnvPushChoices["keepRemote"] {
  if (value === undefined) return [];

  return value === "" ? "all" : namesIn(value);
}

/** What a push or a pull says when it isn't told which keys, and its hint. */
const keysAsked = {
  push: {
    needed: "azine env push needs the keys to push: --keys A,B or --all; nothing was written",
    both: "--keys and --all contradict each other: a push writes the keys named, or every difference",
    hint: "name the keys to push with --keys A,B (only those keys' differences are written), or push every difference with --all",
  },
  pull: {
    needed: "azine env pull needs the keys to pull: --keys A,B or --all; nothing was written",
    both: "--keys and --all contradict each other: a pull writes the keys named, or every key",
    hint: "name the keys to pull with --keys A,B, or pull every key the file lacks or has otherwise with --all",
  },
} as const;

/**
 * The keys `--keys A,B` or `--all` select, null when neither is given;
 * both, or `--keys` naming none, is INVALID_ARGUMENTS.
 */
function selectionOf(invocation: Invocation, command: keyof typeof keysAsked): EnvPushChoices["keys"] | null {
  const { values } = invocation;
  const asked = keysAsked[command];
  const named = stringValue(values, "keys");

  if (named !== undefined && values.all === true) throw new AzineError("INVALID_ARGUMENTS", asked.both, { hint: asked.hint });

  if (values.all === true) return "all";

  if (named === undefined) return null;

  const keys = namesIn(named);

  if (keys.length === 0) throw new AzineError("INVALID_ARGUMENTS", asked.needed, { hint: asked.hint });

  return keys;
}

/**
 * What a push's flags answer: the keys (`--keys`/`--all`, null when
 * neither is given, for a checklist to ask), whether to prune
 * (`--prune-env`), and the conflicts kept or overwritten. Both of the
 * last two for every conflict, or one key named in both, contradict each
 * other: INVALID_ARGUMENTS.
 */
export function pushFlagsOf(invocation: Invocation): EnvPushGiven {
  const { values } = invocation;
  const keepRemote = keysOf(stringValue(values, "env-keep-remote"));
  const overwrite = keysOf(stringValue(values, "env-overwrite"));
  const both = Array.isArray(keepRemote) && Array.isArray(overwrite) ? keepRemote.filter((key) => overwrite.includes(key)) : [];

  if ((keepRemote === "all" && overwrite === "all") || both.length > 0) {
    throw new AzineError("INVALID_ARGUMENTS", `--env-keep-remote and --env-overwrite contradict each other${both.length > 0 ? ` for ${both.join(", ")}` : ""}: a conflicting key keeps Azure's value or takes the files'`, {
      hint: "give each conflicting key to one of them (--env-keep-remote=KEY1 --env-overwrite=KEY2), or use one of them alone for every conflict",
    });
  }

  const prune = values["prune-env"] === true;

  return { keys: selectionOf(invocation, "push"), prune: prune ? "all" : [], keepRemote, overwrite };
}

/**
 * An agent's push choices: `--keys A,B` or `--all`, exactly one of
 * them, so no local value goes up because a checkout happened to have
 * it; a push that only prunes (`--prune-env`, neither flag) selects none.
 */
export function pushChoicesOf(invocation: Invocation): EnvPushChoices {
  const { keys, ...rest } = pushFlagsOf(invocation);

  if (keys === null && rest.prune !== "all") throw new AzineError("INVALID_ARGUMENTS", keysAsked.push.needed, { hint: keysAsked.push.hint });

  return { keys: keys ?? [], ...rest };
}

/** Whose values a pull writes: production's App's (`--prod`), or the env holder's for Development (the default), every Preview (`--preview`) or one branch's Preview (`--preview <branch>`). */
export type PullScope = { scope: "production" } | HeldPlace;

/** What a pull's flags answer: the keys (null when neither `--keys` nor `--all` is given, for a checklist to ask), the scope pulled, the file to write, and whether to update it when it exists. */
export type PullFlags = { keys: EnvPushChoices["keys"] | null; scope: PullScope; file: string | null; update: boolean };

/** A pull's flags; the file is the one `--env-file` names, null for the App's own (`appPulledEnvFile`). */
export function pullFlagsOf(invocation: Invocation): PullFlags {
  return { keys: selectionOf(invocation, "pull"), scope: pullScopeOf(invocation), file: stringValue(invocation.values, "env-file") ?? null, update: invocation.values.update === true };
}

/** The scope `--prod` or `--preview [branch]` names, Development without either; both is INVALID_ARGUMENTS before anything is read. */
function pullScopeOf(invocation: Invocation): PullScope {
  const { values } = invocation;
  const preview = previewPlaceOf(values);

  if (values.prod === true && preview !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", "--prod and --preview contradict each other: a pull writes one scope's values; nothing was written", {
      hint: "run azine env pull again with --prod for production's values, or --preview [branch] for a Preview's",
    });
  }

  if (values.prod === true) return { scope: "production" };

  if (preview === undefined) return { scope: "development" };

  return preview.kind === "preview" ? { scope: "preview" } : { scope: "branch", branch: preview.branch };
}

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

/** Adds `path`'s file to the `.gitignore` next to it, on a line of its own anchored there (`/.env.local`), so a file of the same name in a subfolder isn't ignored too. */
export async function addToGitignore(folder: string, path: string): Promise<void> {
  const target = resolve(folder, path);
  const gitignore = join(dirname(target), ".gitignore");
  const text = (await readFile(gitignore, "utf8").catch(() => null)) ?? "";

  await writeFile(gitignore, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}/${basename(target)}\n`);
}

/** An agent's pull keys: `--keys A,B` or `--all`, required, so no production value lands in a file because it happened to be in Azure. */
export function pullKeysOf(flags: PullFlags): EnvPushChoices["keys"] {
  if (flags.keys === null) throw new AzineError("INVALID_ARGUMENTS", keysAsked.pull.needed, { hint: keysAsked.pull.hint });

  return flags.keys;
}
