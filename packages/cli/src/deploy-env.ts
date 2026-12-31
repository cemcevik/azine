// A deploy's env: the env files each App uploads on its first deploy, and their keys' scopes.

import { dirname, join, posix, relative, resolve, sep, win32 } from "node:path";
import { AzineError, buildValuesOf, defaultTarget, firstDeployEnv, keyScopesFor, plain, refuseMissingScopes, sameScopes, targetNamed, targetOf } from "@azine/engine";
import { shownPath } from "./tui/fit.ts";
import { envFolderOf, findEnvFiles, listEnvFiles, needsEnvChoice, readIfThere } from "./env-files.ts";
import { keySources } from "./env-questions.tsx";
import { scopeDefaultNotice, scopeFlag } from "./env-scopes.ts";
import { missingEnv } from "./deploy-answers.ts";

import type { Invocation } from "./cli.ts";
import type { ChosenApp } from "./deploy-apps.ts";
import type { EnvChoice, FoundEnvFiles } from "./env-files.ts";
import type { EnvFilesFor } from "./env-questions.tsx";
import type { DeployNotice } from "./deploy-state.ts";
import type { AppEntry, KeyScopes } from "@azine/engine";
import type { EnvFileText, EnvKey, EnvStore, EnvSummary, InfrastructureChoices } from "@azine/engine";
import type { DeployApp, EnvFilesState } from "./deploy-settled.ts";
import type { Planned } from "./deploy-read-plan.ts";

/** A path as this OS compares it: Windows names files and folders without regard to case (env file matching). */
function folded(path: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? path.toLowerCase() : path;
}

/** Whether the absolute `file` is inside the absolute `folder`. */
export function heldBy(folder: string, file: string, platform: NodeJS.Platform = process.platform): boolean {
  return folded(file, platform).startsWith(folded(`${folder}${platform === "win32" ? win32.sep : posix.sep}`, platform));
}

/** Whether two absolute paths name the same folder. */
export function sameFolder(one: string, other: string, platform: NodeJS.Platform = process.platform): boolean {
  return folded(one, platform) === folded(other, platform);
}

/** CHOICE_REQUIRED for the env choice alone. */
function envChoiceRequired(why: string, found: FoundEnvFiles): AzineError {
  return new AzineError("CHOICE_REQUIRED", `azine deploy needs --env-file or --no-env: ${why}`, { details: { missing: [missingEnv], env: { files: listEnvFiles(found) } } });
}

/** INVALID_ARGUMENTS for a file in the folder of several Apps, none of them named: which of them get it is for the person to say. */
function sharedFolder(path: string, names: string[], command: string): AzineError {
  return new AzineError("INVALID_ARGUMENTS", `--env-file ${path} is in the folder of ${names.join(", ")}, so azine can't tell which App it is for`, {
    hint: `run ${command} again with --app for each App that gets the file: ${names.map((name) => `--app ${name}`).join(" ")}`,
  });
}

/**
 * Each App's env files: those in its own
 * folder, or the root's when its folder has none. `--no-env` gives none to
 * every App; with several Apps each file `--env-file` names goes to the App
 * whose folder holds it, the deepest, and a file at the root to the Apps
 * whose env files come from the root too, so one App's secrets never reach
 * another; one that reaches no App is INVALID_ARGUMENTS. Where several Apps
 * have that folder, it goes to those `--app` names (`asked.names`); with none
 * named it is INVALID_ARGUMENTS too, as nothing says whose it is. One App
 * reads every file named, wherever it is. In a Template, azine.json's `envFiles` name
 * the author's files, which git ignores: those that are here are used, and
 * with none of them the App's own are asked about.
 */
export async function envFilesOf(cwd: string, root: string, apps: Pick<ChosenApp, "name" | "path" | "linked">[], choice: EnvChoice | null, named: EnvFileText[] | null, template: boolean, asked: { command: string; names: readonly string[] }): Promise<EnvFilesState[]> {
  const rootFound = apps.some((app) => app.path !== ".") ? await findEnvFiles(root) : null;

  const states = await Promise.all(
    apps.map(async (app): Promise<EnvFilesState> => {
      const folder = join(root, app.path);
      // The root's files when the App's folder has none of its own.
      const used = envFolderOf({ path: app.path, folder, found: await findEnvFiles(folder) }, { folder: root, found: rootFound });
      const state = { choice, ...used, files: named, cwd };
      const recorded = app.linked?.envFiles;

      // With no env flag, the env files azine.json records for the App are its first deploy's, nothing asked.
      if (choice !== null || recorded === undefined) return state;

      const read = await Promise.all(recorded.map((file) => readIfThere(root, file)));

      const files = read.filter((file) => file !== null);

      if (template) return files.length === 0 ? state : { ...state, choice: { kind: "named", paths: files.map((entry) => entry.file) }, files, cwd: root, recorded: { app: app.name, missing: [] } };

      return { ...state, choice: { kind: "named", paths: recorded }, files, cwd: root, recorded: { app: app.name, missing: recorded.filter((_file, at) => read[at] === null) } };
    }),
  );

  if (apps.length === 1 || choice === null || choice.kind === "none" || named === null) return states;

  const folders = apps.map((app) => join(root, app.path));

  const recipientsOf = choice.paths.map((path) => {
    const file = resolve(cwd, path);
    const holding = folders.flatMap((folder, index) => (heldBy(folder, file) ? [{ folder, index }] : []));
    const deepest = Math.max(...holding.map((entry) => entry.folder.length));
    // The Apps of the deepest folder that holds the file: several can have one folder.
    const inFolder = holding.flatMap(({ folder, index }) => (folder.length === deepest ? [index] : []));
    const owners = inFolder.length === 1 ? inFolder : inFolder.filter((index) => asked.names.includes(apps[index]?.name ?? ""));
    // A file at the root is also the env of each App whose files come from the root.
    const atRoot = sameFolder(dirname(file), root) ? states.flatMap((state, index) => (state.from === "." && apps[index]?.path !== "." ? [index] : [])) : [];
    const recipients = [...new Set([...owners, ...atRoot])];

    if (inFolder.length > 1 && owners.length === 0 && (asked.names.length === 0 || recipients.length === 0)) throw sharedFolder(path, inFolder.map((index) => apps[index]?.name ?? ""), asked.command);

    if (recipients.length === 0) {
      throw new AzineError("INVALID_ARGUMENTS", `--env-file ${path} is in no App's folder, so azine can't tell which App it is for: ${apps.map((app) => shownPath(app.path)).join(", ")}`, {
        hint: `run ${asked.command} again with --env-file naming files inside the Apps' folders, or with --no-env`,
      });
    }

    return recipients;
  });

  return states.map((state, index) => {
    const paths = choice.paths.filter((_path, at) => recipientsOf[at]?.includes(index) === true);

    return { ...state, choice: { kind: "named", paths }, files: named.filter((_file, at) => recipientsOf[at]?.includes(index) === true) };
  });
}

/** Each uploaded key's scopes, and what to say of them. */
export type PlacedKeys = { scopes: KeyScopes; notice: DeployNotice | null };

/**
 * Each key's scopes at a first deploy where no grid asked them: `--scope`'s
 * (those the App's keys take, refused when that leaves none), or Production
 * alone with the notice, with `--yes` or off a terminal.
 */
export function keyScopes(invocation: Invocation, keys: string[], app: Parameters<typeof refuseMissingScopes>[0]): PlacedKeys {
  const flag = scopeFlag(invocation.values);
  const columns = keyScopesFor(app);

  if (flag !== undefined) {
    // `--scope` naming a scope the App's keys don't take is trimmed to theirs without a word; naming no other, it would leave the values
    // nowhere to go and azine.json a key with no scope, which it can't hold.
    const taken = flag.filter((scope) => columns.includes(scope));

    if (taken.length === 0) refuseMissingScopes({ ...app, name: plain(app.name) }, flag);

    return { scopes: sameScopes(keys, taken), notice: null };
  }

  if (!invocation.interactive || invocation.values.yes === true) return { scopes: sameScopes(keys, ["production"]), notice: scopeDefaultNotice(keys, invocation.interactive ? "yes" : "no-terminal", columns) };

  throw new AzineError("INTERNAL_ERROR", "Where each key applies is asked before the Plan is shown");
}

/**
 * A first deploy's env: when the Plan creates the App's Container App
 * (`creates`), the keys of the files chosen, checked before any write, and
 * their summary for the App's Plan item. A folder with env files and no env
 * flag is a question at a terminal, answered with the files `ticked`, and
 * CHOICE_REQUIRED elsewhere, about the App `about` names. `envFiles` are the files uploaded, from the Project's `root`,
 * as `azine.json` saves them. Null when the App exists: a
 * later deploy changes no env.
 */
export async function firstEnv(creates: boolean, env: EnvFilesState, ticked: EnvFileText[] | null, about: EnvFilesFor, root: string, store: EnvStore): Promise<{ keys: EnvKey[]; summary: EnvSummary; envFiles: string[]; sources: Record<string, string> } | null> {
  const app = about?.several === true ? about.app : null;
  // The files found are in the App's env folder; those --env-file names, where it says from here.
  const saved = (files: EnvFileText[], folder: string) => files.map((entry) => relative(root, resolve(folder, entry.file)).split(sep).join("/"));
  // The App's own resource as the sentences name it, by its Target.
  const resource = store === "app-settings" ? "Function App" : "Container App";

  if (!creates) {
    // So an agent never believes a deploy updated env: a later deploy leaves it as Azure has it.
    if (env.recorded === undefined && env.choice?.kind === "named" && env.choice.paths.length > 0) {
      throw new AzineError("INVALID_ARGUMENTS", `--env-file is read only on a first deploy: this deploy's ${resource} exists, and a later deploy never changes its env; nothing was deployed`, {
        hint: `run azine deploy again without --env-file, and azine env push ${env.choice.paths.map((path) => `--env-file ${path}`).join(" ")} --keys <keys> to change env`,
      });
    }

    return null;
  }

  // An env file `app add --env-file` recorded, gone since: refused before any write.
  const missing = env.recorded?.missing[0];

  if (env.recorded !== undefined && missing !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `azine.json names ${missing} as an env file of ${env.recorded.app}'s first deploy, and it isn't there; nothing was deployed`, {
      hint: `put ${missing} back, or run azine deploy again with --env-file naming the App's env files, or --no-env`,
    });
  }

  if (!needsEnvChoice(env.choice, env.found)) return { ...(await firstDeployEnv(env.files ?? [], store)), envFiles: saved(env.files ?? [], env.cwd), sources: keySources(env.files ?? [], store) };

  if (ticked !== null) return { ...(await firstDeployEnv(ticked, store)), envFiles: saved(ticked, env.folder), sources: keySources(ticked, store) };

  throw envChoiceRequired(`this deploy creates ${app === null ? `the ${resource}` : `${app}'s ${resource}`}, and the folder has env files`, env.found);
}

/**
 * The env of a new App made beside one moved to another Target: the keys and values the old App runs with,
 * read from Azure, and its env files as azine.json saved them. The Plan
 * says `env from <old>`. A key whose value azine can't read (a
 * Key Vault reference) is left out, as a build leaves it out.
 */
export async function movedEnv(old: AppEntry, choices: InfrastructureChoices, appEnvOf: Planned["appEnvOf"]): Promise<{ keys: EnvKey[]; summary: EnvSummary; envFiles: string[]; sources: Record<string, string> }> {
  const target = old.target ?? defaultTarget;
  const running = old.containerApp === undefined ? null : await appEnvOf({ target, kind: old.kind }, targetOf({ target, kind: old.kind }).appId(`/subscriptions/${choices.subscription}/resourceGroups/${choices.resourceGroup}`, old.containerApp), old.name);
  const keys = (running === null ? [] : buildValuesOf(running)).map((key) => ({ ...key, file: old.name }));

  return { keys, summary: { files: [], add: keys.map((key) => key.name), change: [], remove: [], fromApp: old.name }, envFiles: old.envFiles ?? [], sources: {} };
}

/** Whose env files a first deploy asks about: with several Apps, each App's own; with one, said only when they are the root's. */
export function envAbout(app: DeployApp, several: boolean): EnvFilesFor {
  const path = app.detected.path ?? ".";

  return several || app.env.from !== path ? { app: app.detected.app, path, from: app.env.from, several } : null;
}

/** Where an App's Target keeps its env: a Container App's secrets, a Function App's app settings. */
export function envStoreOf(app: DeployApp): EnvStore {
  return targetNamed(app.detected.route.target).env.store;
}
