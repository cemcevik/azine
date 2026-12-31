// What `azine template` finds in a folder that isn't deployed from here, with
// no login and no request: the Apps, as a deploy detects them, against those
// azine.json lists, and the env files each App's key names come from.

import { stat } from "node:fs/promises";
import { join } from "node:path";

import { detect, parseEnvFiles, portIsAzines, targetNamed } from "@azine/engine";

import { detectBuild, folderFiles } from "./build/detect.ts";
import { buildMethodOf, commandsFor, packageRefusal, targetFlagOf, targetRefusal, versionRefusal, workspaceBuildOf, workspaceTargetRefusal } from "./build/route.ts";
import { firstDeployApps, linkedApps, unlistedFolders } from "./deploy-apps.ts";
import { envFilesOf } from "./deploy-env.ts";
import { EarlyQuestions } from "./deploy-early.ts";
import { givenCommands, lockfileToAsk, settleRoute } from "./deploy-route.ts";
import { chosenEnvFiles, envChoiceOf, envFolderOf, findEnvFiles, offeredEnvFiles } from "./env-files.ts";
import { stringValue, stringValues } from "./flag-values.ts";

import type { AppEntry, EnvFileText, EnvKey, FoundLibrary, TargetName, TemplateSettings } from "@azine/engine";
import type { BuildRecipe } from "./build/detect.ts";
import type { WorkspaceBuild } from "./build/route.ts";
import type { ChosenApp, Listed } from "./deploy-apps.ts";
import type { SettledRoute } from "./deploy-route.ts";
import type { EnvChoice } from "./env-files.ts";
import type { Invocation } from "./cli.ts";

/** An App this run may put into azine.json: what a first deploy would know of it, and the env files its key names come from. */
export type NewApp = ChosenApp & { routed: SettledRoute; inWorkspace: WorkspaceBuild | null; recipe: BuildRecipe; lockfile: string | null; envFiles: EnvFileText[] };

/** An App azine.json lists, with the env files here, which may name keys it doesn't. */
export type ListedApp = { entry: AppEntry; envFiles: EnvFileText[] };

/** What the folder holds: `added`, the Apps to put into azine.json or to ask about; `left`, folders that look like Apps and that nobody asked for; `named`, the listed Apps `--app` names; `gone`, the Apps azine.json lists whose folder holds none any more. */
export type FoundApps = { added: NewApp[]; left: ChosenApp[]; libraries: FoundLibrary[]; listed: ListedApp[]; named: string[]; gone: { path: string; names: string[] }[]; envChoice: EnvChoice | null };

/** The keys of an App's env files, as its Target takes them. A value is read to tell a URL on this computer, and goes nowhere. */
export function envKeysIn(files: EnvFileText[], target: TargetName): EnvKey[] {
  return parseEnvFiles(files, { keepPort: !portIsAzines(targetNamed(target).env.store) }).keys;
}

/** The Apps in `root`, whose azine.json holds `template` (null for none). */
export async function appsFound(invocation: Invocation, root: string, template: TemplateSettings | null): Promise<FoundApps> {
  const { io, values } = invocation;
  const names = [...new Set(stringValues(values, "app"))];
  const asks = invocation.interactive && values.yes !== true;
  const envChoice = envChoiceOf(invocation);
  const files = envChoice === null ? null : await chosenEnvFiles(io.cwd, envChoice);
  const entries = template?.apps ?? [];
  const { chosen, left, libraries } = entries.length === 0 ? await firstApps(invocation, root, names, asks) : await laterApps(invocation, root, { apps: entries }, names, asks);
  const added = await Promise.all(chosen.map((app) => asNewApp(invocation, root, app)));
  const listed = entries.map((entry) => ({ name: entry.name, path: entry.path, linked: entry }));
  // With an env flag, each App's files as a deploy shares them out.
  const given = envChoice === null ? null : await envFilesOf(io.cwd, root, [...added, ...listed], envChoice, files, true, { command: "azine template", names });
  const filesOf = async (path: string, at: number) => (given === null ? envFilesAround(root, path) : (given[at]?.files ?? []));

  return {
    added: await Promise.all(added.map(async (app, at) => ({ ...app, envFiles: await filesOf(app.path, at) }))),
    left,
    libraries,
    listed: await Promise.all(entries.map(async (entry, at) => ({ entry, envFiles: await filesOf(entry.path, added.length + at) }))),
    named: names,
    gone: await goneFolders(root, entries),
    envChoice,
  };
}

type Chosen = { chosen: ChosenApp[]; left: ChosenApp[]; libraries: FoundLibrary[] };

/** The Apps of a folder whose azine.json lists none, as a first deploy finds them. */
async function firstApps(invocation: Invocation, root: string, names: string[], asks: boolean): Promise<Chosen> {
  const { apps, libraries } = await firstDeployApps(root, { names, all: false, folder: undefined }, asks, commandsFor(givenCommands(invocation.values), undefined, true));
  const [only] = apps;
  const projectName = stringValue(invocation.values, "project-name");

  // One App goes by the name a flag gives it, or the Project's.
  if (apps.length === 1 && only !== undefined && names.length === 0 && projectName !== undefined) return { chosen: [{ ...only, name: projectName }], left: [], libraries };

  return { chosen: apps, left: [], libraries };
}

/** The Apps beside those azine.json lists: a person is asked about each, `--app` adds one by its name, and any other is left out. */
async function laterApps(invocation: Invocation, root: string, listed: Listed, names: string[], asks: boolean): Promise<Chosen> {
  if (names.length === 0) {
    const { unlisted } = await unlistedFolders(root, listed);

    return asks ? { chosen: unlisted, left: [], libraries: [] } : { chosen: [], left: unlisted, libraries: [] };
  }

  const { apps, unlisted } = await linkedApps(invocation, root, listed, root, { names, all: false, folder: undefined });
  const chosen = apps.filter((app) => app.linked === undefined);

  for (const app of asks ? [] : chosen) {
    const refused = await packageRefusal(root, app.path, app.found.detected, commandsFor(givenCommands(invocation.values), undefined, true));

    if (refused !== null) throw refused;
  }

  return { chosen, left: unlisted, libraries: [] };
}

/** An App as a first deploy settles it before its questions: its Route, how it is built, and the lockfile it would ask about. */
async function asNewApp(invocation: Invocation, root: string, app: ChosenApp): Promise<Omit<NewApp, "envFiles">> {
  const folder = join(root, app.path);
  const target = targetFlagOf(stringValue(invocation.values, "target"));
  const routed = await settleRoute(invocation, app.name, app.found, undefined, await findEnvFiles(folder), {}, target, false, new EarlyQuestions(invocation.io, false));
  const inWorkspace = await workspaceBuildOf(root, app.path);
  const refused = targetRefusal(app, routed.route) ?? versionRefusal(inWorkspace) ?? workspaceTargetRefusal(app, inWorkspace, routed.route.target);

  if (refused !== null) throw refused;

  // Nothing is built: what is found is the port, and what a build on Azure runs.
  const { recipe, dispose } = await detectBuild(folder, invocation.io, null, buildMethodOf(routed.route, routed.commands, inWorkspace));

  await dispose();

  return { ...app, routed, inWorkspace, recipe, lockfile: target === undefined ? await lockfileToAsk(invocation, app, folder, routed.route) : null };
}

/** The env files that name an App's keys, each named from the Project's root, the later winning: the example files, then those a deploy offers, the App folder's own or else the root's. */
async function envFilesAround(root: string, path: string): Promise<EnvFileText[]> {
  const folder = join(root, path);
  const own = await findEnvFiles(folder);
  const atRoot = path === "." ? null : await findEnvFiles(root);
  const used = envFolderOf({ path, folder, found: own }, { folder: root, found: atRoot });
  const examples = own.examples.length > 0 || atRoot === null ? { from: path, files: own.examples } : { from: ".", files: atRoot.examples };
  const fromRoot = (from: string, files: EnvFileText[]) => files.map(({ file, text }) => ({ file: from === "." ? file : `${from}/${file}`, text }));

  return [...fromRoot(examples.from, examples.files), ...fromRoot(used.from, offeredEnvFiles(used.found))];
}

/** The listed Apps whose folder isn't there, or holds nothing azine can deploy any more, by folder: a job that runs an App's image is in that App's. */
async function goneFolders(root: string, entries: readonly AppEntry[]): Promise<FoundApps["gone"]> {
  const paths = [...new Set(entries.map((entry) => entry.path))];

  const isThere = await Promise.all(
    paths.map(async (path) => {
      const folder = join(root, path);
      const isFolder = await stat(folder).then((found) => found.isDirectory(), () => false);

      return isFolder && (await detect(folderFiles(folder))) !== null;
    }),
  );

  return paths.flatMap((path, at) => (isThere[at] === true ? [] : [{ path, names: entries.flatMap((entry) => (entry.path === path ? [entry.name] : [])) }]));
}
