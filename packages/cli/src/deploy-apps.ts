import { stat } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";

import { appName, appNameProblem, appNameRule, AzineError, detect, findApps, imageSources, targetNamed, withCompanions, isJob } from "@azine/engine";

import { appOfFolder, appRequired } from "./app-choice.tsx";
import { folderFiles, functionsBuildIn } from "./build/detect.ts";
import { atWorkspaceRoot, detectNone, missingCommands, packageRefusal, routeDetected, routeFolder, workspaceAbove, workspaceBuildOf, workspaceRefused } from "./build/route.ts";
import { findEnvFiles, listEnvFiles } from "./env-files.ts";
import { givenCommands } from "./deploy-route.ts";
import { stringValues } from "./flag-values.ts";
import { askLaterApps, askNewFolder, askPackageCommands } from "./later-deploy-screens.tsx";
import { appNameOf } from "./link.ts";
import { shownPath } from "./tui/fit.ts";
import { Cancelled } from "./tui/look.tsx";

import type { FolderRoute } from "./build/route.ts";
import type { CommandsGiven } from "./change-app.tsx";
import type { Invocation } from "./cli.ts";
import type { EarlyQuestions } from "./deploy-early.ts";
import type { DeployNotice } from "./deploy-state.ts";
import type { RailpackCommands } from "./build/detect.ts";
import type { AppEntry, AppWorkspace, FoundApp, FoundLibrary, Link, TargetName } from "@azine/engine";

// Which Apps a deploy works on, before Azure is read: what the command line names (`--app`,
// `--all`, a folder), the Apps root detection finds on a first deploy, and
// in a linked Project the ones azine.json lists, the Apps question's pick
// and the folders it doesn't list yet. How each App builds, and where it
// runs, is settled after this (deploy.ts).

/** What the command line says about which Apps: each `--app` once, in order, `--all`, and the folder named, from where azine runs. */
type AppsAsked = { names: string[]; all: boolean; folder: string | undefined };

/**
 * `--app` (repeatable), `--all` and the folder: `--app` with `--all`, or
 * either with a folder, is INVALID_ARGUMENTS (each says which Apps on its
 * own), as is a folder that isn't one.
 */
export async function appsAskedOf(invocation: Invocation): Promise<AppsAsked> {
  const { io, values, positionals } = invocation;
  const names = [...new Set(stringValues(values, "app"))];
  const all = values.all === true;
  const [named] = positionals;

  if (all && names.length > 0) {
    throw new AzineError("INVALID_ARGUMENTS", "--app and --all each say which Apps to deploy; give one of them", {
      hint: "run azine deploy again with --app <name> for each App to deploy, or with --all for every App in azine.json",
    });
  }

  if (named === undefined) return { names, all, folder: undefined };

  if (all || names.length > 0) {
    throw new AzineError("INVALID_ARGUMENTS", `azine deploy ${named} names the App by its folder, so ${all ? "--all" : "--app"} says it twice`, {
      hint: `run azine deploy ${named} without ${all ? "--all" : "--app"}, or azine deploy ${all ? "--all" : "--app <name>"} without the folder`,
    });
  }

  const folder = resolve(io.cwd, named);

  if (!(await isFolder(folder))) {
    throw new AzineError("INVALID_ARGUMENTS", `${named} is not a folder`, { hint: "run azine deploy again with the path of an App's folder, from where you run it" });
  }

  return { names, all, folder };
}

async function isFolder(path: string): Promise<boolean> {
  return stat(path).then(
    (found) => found.isDirectory(),
    () => false,
  );
}

/**
 * One App a deploy works on, before anything is asked: its name, its
 * folder from the Project's root, what its files and azine.json say of its
 * Route, its entry in azine.json once linked, whether it looks like a web
 * server, and the JS workspace it is a package of.
 * `movedFrom`: the azine.json entry of the App it is a new App beside, on another Target.
 */
export type ChosenApp = { name: string; path: string; found: FolderRoute; linked: AppEntry | undefined; web: boolean; workspace: AppWorkspace | null; movedFrom?: AppEntry };

/** What the Apps of a deploy are chosen among: those azine.json lists, of a linked Project or of a Template's copy, which has no Link yet. */
export type Listed = Pick<Link, "apps">;

/** A folder root detection finds that azine.json doesn't list: as a new App, named after its folder. */
type Unlisted = ChosenApp;

/**
 * A linked Project's Apps for this deploy, before anything is asked:
 * `apps` deployed as they are, or (`ask`) the ones a person picks among;
 * `unlisted`, the folders that look like Apps and aren't in azine.json,
 * found when the deploy is about the whole Project.
 */
type LinkedSelection = { apps: ChosenApp[]; ask: boolean; unlisted: Unlisted[] };

/** A linked App as a deploy works on it: its folder detected again, and its saved Route. */
async function chosenLinked(root: string, entry: AppEntry, link: Listed): Promise<ChosenApp> {
  if (entry.from === undefined) return { name: entry.name, path: entry.path, found: await routeFolder(join(root, entry.path), entry), linked: entry, web: true, workspace: null };

  // A `--from` job runs its App's image: its Route is the App's, saved or detected, never asked about again.
  const source = link.apps.find((app) => app.name === entry.from) ?? entry;
  const routed = await routeFolder(join(root, entry.path), source);

  return { name: entry.name, path: entry.path, found: { detected: routed.saved ?? routed.detected, saved: null }, linked: entry, web: true, workspace: null };
}

/**
 * The Apps a linked deploy works on with those that go with them: the Apps and jobs sharing a build with one
 * chosen, and the `--from` jobs of one chosen, in azine.json's order, so
 * the App that builds comes before those that run its image; the new Apps
 * chosen after them.
 */
async function withCompanionApps(link: Listed, root: string, chosen: ChosenApp[]): Promise<ChosenApp[]> {
  const deployable = deployableLink(link);
  const names = withCompanions(deployable.apps, chosen.map((app) => app.name));

  if (names.every((name) => chosen.some((app) => app.name === name))) return chosen;

  const listed = await Promise.all(
    names.map((name) => {
      const entry = deployable.apps.find((app) => app.name === name);
      const picked = chosen.find((app) => app.name === name);

      if (picked !== undefined || entry === undefined) return picked ?? Promise.reject(new AzineError("INTERNAL_ERROR", `${name} isn't in azine.json`));

      return chosenLinked(root, entry, deployable);
    }),
  );

  return [...listed, ...chosen.filter((app) => !names.includes(app.name))];
}

/**
 * Which of a linked Project's Apps this deploy works on. `--app` names them (wherever it
 * runs), and adds a folder root detection finds that azine.json doesn't
 * list by its new App's name, `--all` takes them all. Without either: inside an App's folder
 * (or naming it), that App; a folder in no App's that holds something
 * deployable, a new App, and one that holds nothing, DETECT_NONE; at the
 * root, the one App of a Project of one, and with several a person's
 * pick at a terminal (every App with `--yes`), APP_REQUIRED elsewhere,
 * before any write. `linked` is azine.json as read, an App moved to
 * another Target in it (`deployableLink` leaves those out).
 */
export async function linkedApps(invocation: Invocation, here: string, linked: Listed, root: string, asked: AppsAsked): Promise<LinkedSelection> {
  const at = relative(root, here).split(sep).join("/");
  const whole = (apps: Listed["apps"]) => Promise.all(apps.map((entry) => chosenLinked(root, entry, linked)));
  // An App moved to another Target is kept in azine.json, running, and never deployed again.
  const link = deployableLink(linked);

  if (asked.names.length > 0) {
    const listed = link.apps.map((entry) => entry.name).join(", ");
    // The folders azine.json doesn't list, read when one is named or the deploy runs at the root (for their notices).
    const unnamed = asked.names.some((name) => !linked.apps.some((app) => app.name === name));
    const { unlisted, libraries } = unnamed || at === "" ? await unlistedFolders(root, linked) : { unlisted: [], libraries: [] };
    const added: Unlisted[] = [];

    const picked = asked.names.flatMap((name) => {
      const entry = link.apps.find((app) => app.name === name);

      if (entry !== undefined) return [entry];

      const moved = linked.apps.find((app) => app.name === name)?.movedTo;

      if (moved !== undefined) {
        throw new AzineError("INVALID_ARGUMENTS", `${name} moved to ${moved}; azine.json keeps it until it is deleted`, { hint: `run azine deploy --app ${moved}, or azine destroy --app ${name} to delete it` });
      }

      // A folder azine.json doesn't list, by its new App's name: added as a new App, saved once the deploy succeeds.
      const folder = unlisted.find((app) => app.name === name);

      if (folder !== undefined) {
        added.push(folder);

        return [];
      }

      const library = libraryNamed(libraries, name);

      if (library !== undefined) throw libraryRefused(library);

      if (listed === "") throw new AzineError("INVALID_ARGUMENTS", `--app ${name} names no App in azine.json, which lists none`, { hint: "run azine deploy without --app to add the folders found as Apps, or azine deploy <folder> for one" });

      throw new AzineError("INVALID_ARGUMENTS", `--app ${name} names no App in azine.json, which lists ${listed}`, {
        hint: `run azine deploy again with --app set to one of ${listed}; azine deploy <folder> adds a folder's App`,
      });
    });

    return { apps: [...(await whole(link.apps.filter((entry) => picked.includes(entry)))), ...added], ask: false, unlisted: at === "" ? unlisted.filter((folder) => !added.includes(folder)) : [] };
  }

  if (asked.all && link.apps.length === 0) throw new AzineError("INVALID_ARGUMENTS", "--all deploys the Apps azine.json lists, and it lists none", { hint: "run azine deploy without --all to add the folders found as Apps, or azine deploy <folder> for one" });

  if (asked.all) return { apps: await whole(link.apps), ask: false, unlisted: await unlistedApps(root, linked) };

  if (at !== "") {
    const inside = appOfFolder(link, root, here);

    if (inside !== undefined) return { apps: await whole([inside]), ask: false, unlisted: [] };

    const detection = await detect(folderFiles(here));

    if (detection === null) throw detectNone();

    // A library is no App, wherever it is named.
    const library = (await findApps(folderFiles(root))).libraries.find((entry) => entry.path === at);

    if (library !== undefined) throw libraryRefused(library);

    return { apps: [{ name: newAppName(at, root, link.apps.map((entry) => entry.name)), path: at, found: routeDetected(detection, undefined), linked: undefined, web: true, workspace: null }], ask: false, unlisted: [] };
  }

  const unlisted = await unlistedApps(root, linked);

  // A Project whose last App `destroy --app` removed (`apps: []`): the folders found are offered as new Apps, into the stage kept for them.
  // A person is asked about each; an agent, or --yes, takes them all, as a first deploy does.
  if (link.apps.length === 0) {
    if (unlisted.length === 0) throw detectNone();

    return invocation.interactive && invocation.values.yes !== true ? { apps: [], ask: false, unlisted } : { apps: unlisted, ask: false, unlisted: [] };
  }

  if (link.apps.length === 1) return { apps: await whole(link.apps), ask: false, unlisted };

  if (!invocation.interactive) throw appRequired(link.apps, "deploy");

  return { apps: await whole(link.apps), ask: invocation.values.yes !== true, unlisted };
}

/** The Link with the Apps a deploy may deploy: those moved to another Target left out. */
export function deployableLink<T extends Listed>(link: T): T {
  return { ...link, apps: link.apps.filter((entry) => entry.movedTo === undefined) };
}

/** The folders root detection finds that azine.json doesn't list, each as a new App named after its folder (`.` after the repo's), each name once. */
async function unlistedApps(root: string, link: Listed): Promise<Unlisted[]> {
  return (await unlistedFolders(root, link)).unlisted;
}

/** The folders root detection finds that azine.json doesn't list, as `unlistedApps` names them, and the workspace libraries it skipped. */
export async function unlistedFolders(root: string, link: Listed): Promise<{ unlisted: Unlisted[]; libraries: FoundLibrary[] }> {
  const { apps: found, libraries } = await findApps(folderFiles(root));
  const fresh = found.filter((entry) => !link.apps.some((app) => app.path === entry.path));
  const unlisted = asNewApps(fresh, root, link.apps.map((entry) => entry.name));

  return { unlisted, libraries };
}

/** The folders found as new Apps, each named after its folder (`newAppName`, from `root`) and never by a name `taken` or one before it got. */
function asNewApps(found: FoundApp[], root: string, taken: readonly string[]): Unlisted[] {
  const names = [...taken];

  return found.map((entry) => {
    const name = newAppName(entry.path, root, names);

    names.push(name);

    return { name, path: entry.path, found: routeDetected(entry.detection, undefined), linked: undefined, web: entry.web, workspace: entry.workspace };
  });
}

/** The library whose folder gives the App name `name`, as a new App would be named after it. */
function libraryNamed(libraries: FoundLibrary[], name: string): FoundLibrary | undefined {
  return libraries.find((library) => appName(basename(library.path)) === name);
}

/**
 * The folder azine.json doesn't list that `name` names, as a new App
 *, or undefined; a workspace library by that folder name
 * is refused. `app set` adds it with its sizing.
 */
export async function unlistedNamed(root: string, link: Listed, name: string): Promise<Unlisted | undefined> {
  const { unlisted, libraries } = await unlistedFolders(root, link);
  const folder = unlisted.find((app) => app.name === name);

  if (folder !== undefined) return folder;

  const library = libraryNamed(libraries, name);

  if (library !== undefined) throw libraryRefused(library);

  return undefined;
}

/** A new App's name: its folder's (the root's, for `.`), with `-2`, `-3` while `taken` has it. */
function newAppName(path: string, root: string, taken: string[]): string {
  const wanted = appName(basename(path === "." ? root : path));
  let name = wanted;

  for (let count = 2; taken.includes(name); count += 1) name = appName(`${wanted.slice(0, 29)}-${count}`);

  return name;
}

/**
 * A linked deploy's Apps once a person answered: the Apps
 * question at the root of a Project of several, with the commands its
 * Change screen set; then each folder azine.json doesn't list, offered
 * when the deploy didn't name its Apps (Add saves it, Not now asks again
 * next time), and named in a notice otherwise. `asks` false, for a copy:
 * the author left that folder out, so it is named, never offered.
 */
export async function settleApps(invocation: Invocation, link: Listed, root: string, selection: LinkedSelection, early: EarlyQuestions, asks = true): Promise<{ chosen: ChosenApp[]; commands: Map<string, CommandsGiven>; notices: DeployNotice[] }> {
  const { values } = invocation;
  const commands = new Map<string, CommandsGiven>();
  let chosen = selection.apps;

  if (selection.ask) {
    const envFiles = await Promise.all(selection.apps.map(async (app) => listEnvFiles(await findEnvFiles(join(root, app.path))).map((entry) => `${shownPath(app.path)}${entry.file}`)));
    const workspaceBuilds = await Promise.all(selection.apps.map((app) => workspaceBuildOf(root, app.path)));
    // A workspace's package on Functions is built by azine's command from its workspace's root.
    const functionsBuilds = await Promise.all(selection.apps.map((app, index) => ((app.found.saved ?? app.found.detected).framework.targets.some((target) => !targetNamed(target).runsImage) ? (workspaceBuilds[index]?.functionsCommand ?? functionsBuildIn(join(root, app.path), (app.found.saved ?? app.found.detected).framework.functionsEntry ?? null)) : null)));

    const listed = selection.apps.map((app, index) => ({
        name: app.name,
        path: app.path,
        route: app.found.saved ?? app.found.detected,
        detected: app.found.detected,
        commands: { ...(app.linked?.buildCommand !== undefined && { buildCommand: app.linked.buildCommand }), ...(app.linked?.startCommand !== undefined && { startCommand: app.linked.startCommand }) },
        functionsBuild: functionsBuilds[index] ?? null,
        workspaceCommands: workspaceBuilds[index]?.commands ?? null,
        rootBuild: atWorkspaceRoot(workspaceBuilds[index] ?? null),
        envFiles: envFiles[index] ?? [],
      }));

    const answer = await early.turns.ask(early.apps, (turn) => askLaterApps(invocation, listed, turn));

    chosen = selection.apps.filter((app) => answer.ticked.includes(app.name));

    for (const [name, given] of answer.commands) commands.set(name, given);
  }

  // Offered only to a person who didn't name the Apps: --app, --all and --yes deploy what they say, and name the folder instead.
  const offer = asks && invocation.interactive && values.yes !== true && stringValues(values, "app").length === 0 && values.all !== true;
  const notices: DeployNotice[] = [];

  for (const folder of selection.unlisted) {
    if (offer && (await early.turns.ask(early.folders.of(folder.path), (turn) => askNewFolder(invocation, { name: folder.name, path: folder.path, route: folder.found.detected }, link.apps.length > 0, turn))) === "add") {
      // A workspace's package added here is asked its missing commands, or refused, at once, before the next folder is asked about.
      await settlePackages(invocation, link, root, [folder], commands, early);
      chosen = [...chosen, folder];
    } else if (!offer) notices.push(notListedNotice(folder.path));
  }

  // Every folder left for later in a Project that lists no App: nothing to deploy.
  if (chosen.length === 0 && link.apps.length === 0) throw new Cancelled("Nothing to deploy.", "azine.json lists no App, and no folder was added.");

  if (chosen.length === 0) throw new AzineError("INTERNAL_ERROR", "A deploy needs an App");

  // The Apps and jobs that go with those chosen: sharing their build, or running their image.
  chosen = await withCompanionApps(link, root, chosen);

  await settlePackages(invocation, link, root, chosen, commands, early);

  return { chosen, commands, notices };
}

/**
 * WORKSPACE_APP_UNSUPPORTED for the first of a linked deploy's chosen Apps
 * whose folder is a package of a JS workspace azine writes no commands
 * for, before anything is written: a folder `azine deploy <folder>` adds or the deploy runs
 * in, one the new-folder question adds, one an agent's deploy of a Project
 * that lists no App takes, and an App azine.json already lists.
 */
async function settlePackages(invocation: Invocation, link: Listed, root: string, apps: ChosenApp[], commands: Map<string, CommandsGiven>, early: EarlyQuestions): Promise<void> {
  const { values } = invocation;
  const sources = imageSources(deployableLink(link).apps);

  for (const app of apps) {
    const set = commands.get(app.name) ?? {};
    const commandsGiven = givenCommands(values, set);
    const buildCommand = commandsGiven.buildCommand ?? app.linked?.buildCommand;
    const startCommand = commandsGiven.startCommand ?? app.linked?.startCommand;
    const given = { ...(buildCommand !== undefined && { buildCommand }), ...(startCommand !== undefined && { startCommand }) };
    const route = app.found.saved ?? app.found.detected;

    // At a terminal without --yes, each missing command is asked in turn, as the first deploy asks it.
    if (invocation.interactive && values.yes !== true) {
      const found = await workspaceBuildOf(root, app.path);
      const missing = found === null ? [] : missingCommands(found.workspace, route, given);

      // Jobs that share one build share the commands it is built with: asked once, for the App or job that builds. A second web App of the folder builds its own, with its own.
      const source = sources.get(app.name);
      const builder = source !== undefined && "runs" in source ? source.runs : app.name;

      if (missing.length > 0) commands.set(app.name, { ...set, ...(await early.turns.ask(early.packages.of(builder), (turn) => askPackageCommands(invocation, app.name, missing, turn))) });

      continue;
    }

    const refused = await packageRefusal(root, app.path, route, given);

    if (refused !== null) throw refused;
  }
}

/** The notice for a folder azine.json doesn't list, without a terminal. */
function notListedNotice(path: string): DeployNotice {
  const folder = shownPath(path);

  return { kind: "app-not-listed", message: `${folder} looks like an App and isn't in azine.json; run azine deploy ${path} to add it`, path };
}

/**
 * Whether the Apps a first deploy here would take run on Container Apps,
 * on Functions, or both, from the folder's files alone (`target`, the
 * `--target` flag, over what detection gives): what a Preview of a Project
 * not deployed yet would take from production. Nothing is
 * asked and Azure isn't read.
 */
export async function targetsHere(here: string, target: TargetName | undefined): Promise<{ containerApps: boolean; functions: boolean }> {
  const { apps } = await findApps(folderFiles(here), await workspaceAbove(here));
  const targets = apps.map((app) => target ?? routeDetected(app.detection, undefined).detected.target);

  return { containerApps: targets.some((name) => targetNamed(name).runsImage), functions: targets.some((name) => !targetNamed(name).runsImage) };
}

/**
 * The Apps of a first deploy: what root detection finds from here
 * (DETECT_NONE for nothing), named from its folder (the root by the
 * repo's name, or as one App by its package.json, or `--app`), each name
 * once. `--app` names those to deploy among several. A package of an Nx
 * or Rush workspace without both commands (`given`, the flags) is
 * WORKSPACE_APP_UNSUPPORTED when it is chosen and nobody is there to name them (`asks`: a terminal without
 * `--yes`, where the Apps question or the first deploy's questions ask).
 */
export async function firstDeployApps(here: string, asked: AppsAsked, asks: boolean, given: RailpackCommands): Promise<{ apps: ChosenApp[]; libraries: FoundLibrary[] }> {
  const outer = await workspaceAbove(here);
  const { apps: found, libraries } = await findApps(folderFiles(here), outer);
  // A deploy in a library's own folder, or `--app` naming one by its folder's name, is refused; a library's path from its workspace's root when it is this folder.
  const shownLibrary = (library: FoundLibrary) => (library.path === "." ? { ...library, path: outer?.at ?? library.path } : library);
  const own = libraries.find((library) => library.path === ".");

  if (own !== undefined && found.length === 0) throw libraryRefused(shownLibrary(own));

  const namedLibrary = libraries.find((library) => library.path !== "." && asked.names.includes(appName(basename(library.path))) && !found.some((app) => app.path !== "." && appName(basename(app.path)) === appName(basename(library.path))));

  if (namedLibrary !== undefined) throw libraryRefused(namedLibrary);

  if (found.length === 0) throw detectNone();

  // A package whose commands azine doesn't know, with none to ask them of.
  type Candidate = { path: string; workspace: AppWorkspace | null; found: FolderRoute };

  const missingOf = (app: Candidate) => (asks ? [] : missingCommands(app.workspace, app.found.detected, given));

  const refusedOf = (apps: Candidate[]) => {
    const refused = apps.find((app) => missingOf(app).length > 0);

    return refused?.workspace == null ? null : workspaceRefused({ path: refused.path, workspace: refused.workspace }, outer, missingOf(refused));
  };

  const candidates = found.map((entry) => ({ path: entry.path, workspace: entry.workspace, found: routeDetected(entry.detection, undefined) }));

  if (candidates.every((app) => missingOf(app).length > 0)) throw refusedOf(candidates) ?? detectNone();

  if (found.length === 1) {
    const [only] = found;

    if (only === undefined) throw detectNone();

    if (asked.names.length > 1) {
      throw new AzineError("INVALID_ARGUMENTS", `--app names this folder's one App, so it is given once: ${asked.names.join(", ")}`, { hint: "run azine deploy again with --app given once, or without it" });
    }

    const name = asked.names[0] ?? (only.path === "." ? await appNameOf(here) : appName(basename(only.path)));

    return { apps: [{ name, path: only.path, found: routeDetected(only.detection, undefined), linked: undefined, web: only.web, workspace: only.workspace }], libraries };
  }

  const named = asNewApps(found, here, []);
  const picked = asked.names.length === 0 ? named : pickedByFlag(named, asked.names);
  // Without a terminal every App found is chosen (or those --app names); an Nx or Rush package among them without its commands is refused.
  const refused = refusedOf(picked);

  if (refused !== null) throw refused;

  return { apps: picked, libraries };
}

/** What makes the folder a library, as a sentence says it (`a library of the pnpm workspace (no start script)`), and what makes it an App. */
function libraryWords({ path, language, workspace }: FoundLibrary) {
  if (language === "dotnet") return { what: "a .NET library", fix: path === "." ? "add a Dockerfile to deploy it" : `add a Dockerfile to ${path}/ to deploy it` };

  return { what: `a library${workspace === null ? "" : ` of the ${workspace.manager} workspace`} (no start script)`, fix: `add a "start" script to ${path === "." ? "" : `${path}/`}package.json to deploy it` };
}

/** INVALID_ARGUMENTS for a deploy that names a library, before any write: its path from the Project's root, or from its workspace's root in its own folder. */
export function libraryRefused(library: FoundLibrary): AzineError {
  const { what, fix } = libraryWords(library);

  return new AzineError("INVALID_ARGUMENTS", `${library.path === "." ? "the folder" : library.path} is ${what}, not an App`, {
    hint: fix,
    details: { path: library.path, ...(library.workspace !== null && { workspace: library.workspace.path }) },
  });
}

/** The notice for a library a first deploy skipped, for an agent: what the Detected block's `○ skipped` line says at a terminal. */
export function librarySkippedNotice(library: FoundLibrary): DeployNotice {
  const { what, fix } = libraryWords(library);

  return {
    kind: "library-skipped",
    message: `${library.path === "." ? "the folder" : `${library.path}/`} is ${what}, so it isn't deployed; ${fix}`,
    path: library.path,
  };
}

/** The Apps `--app` names among several, in the order found; INVALID_ARGUMENTS for a name none is called. */
function pickedByFlag<T extends { name: string }>(apps: T[], wanted: string[]): T[] {
  const names = apps.map((app) => app.name).join(", ");
  const unknown = wanted.find((name) => !apps.some((app) => app.name === name));

  if (unknown !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `--app ${unknown} names no App here: azine found ${names}`, {
      hint: `run azine deploy again with --app set to one of ${names}, or without --app to deploy them all`,
    });
  }

  return apps.filter((app) => wanted.includes(app.name));
}

/**
 * `--app` as azine.json and the App name rule allow it, checked with the
 * other arguments before a login: in a Project of one App it names that
 * App or a folder azine.json doesn't list (a new App),
 * never another name (a rename), and each name follows the rule.
 */
export async function checkAppNames(asked: AppsAsked, link: Link | null, root: string): Promise<void> {
  const linkedApp = link?.apps.length === 1 ? link.apps[0]?.name : undefined;
  const others = link === null || linkedApp === undefined ? [] : asked.names.filter((name) => name !== linkedApp);
  let renamed: string | undefined;

  for (const name of others) {
    if (link !== null && (await unlistedNamed(root, link, name)) !== undefined) continue;

    renamed = name;
    break;
  }

  if (renamed !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `This folder is linked to App ${linkedApp ?? ""} in azine.json; --app ${renamed} would rename it`, {
      hint: "run azine deploy again without --app; renaming an App is azine destroy, then azine deploy --app",
    });
  }

  for (const name of asked.names) {
    if (appNameProblem(name) === null) continue;

    throw new AzineError("INVALID_ARGUMENTS", `--app ${name} is not a valid App name: ${appNameRule}`, {
      hint: `run azine deploy again with --app set to a name of ${appNameRule}`,
    });
  }
}

/**
 * `--name` in a copy, whose Apps azine.json names already: the names are
 * what the author's updates go by, so the flag is refused before a login.
 */
export function checkCopyName(name: string | undefined, apps: readonly AppEntry[]): void {
  if (name === undefined) return;

  throw new AzineError("INVALID_ARGUMENTS", `--name ${name} names a first deploy's one App, and this repo's azine.json names its Apps already: ${apps.map((app) => app.name).join(", ")}`, {
    hint: "run azine deploy again without --name; --project-name names the Project of your copy",
  });
}

/** The jobs a Preview deploy left out, as the deploy says it once: `seed is a job; jobs are left out of Previews.` */
export function jobsLeftOutNotice(jobs: string[]): DeployNotice {
  const named = jobs.length === 1 ? `${jobs.join("")} is a job` : `${jobs.slice(0, -1).join(", ")} and ${jobs.at(-1) ?? ""} are jobs`;

  return { kind: "jobs-not-in-preview", message: `${named}; jobs are left out of Previews.` };
}

/** A Preview deploy whose Apps are a job (named with `--app`, or all it picked): INVALID_ARGUMENTS, as Previews carry no jobs. */
export function jobsInPreview(jobs: string[]): AzineError {
  const [job = ""] = jobs;

  return new AzineError("INVALID_ARGUMENTS", `${job} is a job, and jobs are left out of Previews`, {
    hint: `run azine deploy --preview again without --app ${job}, to deploy the Preview of the Project's web Apps; azine deploy --prod --app ${job} deploys the job to production`,
    details: { app: job },
  });
}

/** `--app` naming a job on a Preview deploy: refused with the other arguments, before a login. */
export function checkPreviewApps(asked: AppsAsked, link: Link | null, preview: boolean): void {
  if (!preview || link === null) return;

  const jobs = asked.names.filter((name) => link.apps.some((entry) => entry.name === name && isJob(entry)));

  if (jobs.length > 0) throw jobsInPreview(jobs);
}
