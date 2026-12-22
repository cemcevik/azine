import { dirname, join, relative, sep } from "node:path";

import { AzineError, buildOrderOf, defaultPort, defaultTarget, detect, entryInOrder, frameworkOf, frameworkOn, frameworkSlug, functionAppFolderCommand, isPackageOf, packageNameOf, packageSelector, rootBuildOf, savedDetection, serverEntryOf, targetNamed, targetNames, usesTurbo, workspaceAt, workspaceCommands, writesCommandsFor, yarnLineOf } from "@azine/engine";

import { folderFiles, nothingToBuild } from "./detect.ts";

import type { BuildMethod, RailpackCommands } from "./detect.ts";
import type { AppEntry, AppWorkspace, Detection, Framework, OuterWorkspace, PackageRef, TargetName } from "@azine/engine";

/**
 * The App's Route as a deploy uses it: where it goes, its Framework (the
 * slug `azine.json` saves,
 * its name, why it goes there, how it is built and run), the other Targets
 * it could go to, and whether it came from `azine.json`.
 */
export type AppRoute = { target: TargetName; framework: Framework; alternatives: TargetName[]; saved: boolean };

/** `route` in `deploy --json`: the Target, the Framework, why, the other Targets and whether `azine.json` saved it. */
export type RouteSummary = { target: TargetName; framework: string; reason: string; alternatives: TargetName[]; saved: boolean };

/** The Route to `target` of what detection found: its Framework, and the Framework's other Targets as the alternatives. */
function routeOf(detection: Detection, target: TargetName, saved: boolean): AppRoute {
  const framework = frameworkOf(detection);

  return { target, framework: frameworkOn(framework, target), alternatives: framework.targets.filter((other) => other !== target), saved };
}

/**
 * The Route sent to another of its Framework's Targets (`--target`, the Hosted on row, the lockfile question), the Framework as it
 * runs there. It is no Route `azine.json` saved (`saved` false), unless the caller sends it back to the one saved (`saved`).
 */
export function routeTo(app: AppRoute, target: TargetName, saved = false): AppRoute {
  const framework = frameworkOn(app.framework, target);

  return { ...app, target, framework, alternatives: framework.targets.filter((other) => other !== target), saved };
}

/**
 * What the folder's files say and what `azine.json` saved: detection's
 * Route (never saved), and the saved one when the App's entry names a
 * framework (detection's own reason kept while they agree).
 */
export type FolderRoute = { detected: AppRoute; saved: AppRoute | null };

/**
 * Detects the folder and routes it. A folder nothing builds is
 * DETECT_NONE, before anything is asked or created.
 */
export async function routeFolder(folder: string, saved: AppEntry | undefined): Promise<FolderRoute> {
  const detection = await detect(folderFiles(folder));

  if (detection === null) throw detectNone();

  return routeDetected(detection, saved);
}

/** The Route azine.json saves for an App, from its entry alone (an App moved to another Target, whose folder its new App has). */
export function savedRouteOf(entry: AppEntry): AppRoute {
  return routeOf(savedDetection(entry.framework ?? "railpack"), entry.target ?? defaultTarget, true);
}

/**
 * Routes what detection found in a folder (root detection's, for each
 * App): detection's Route, and the saved one when the App's entry names a
 * framework.
 */
export function routeDetected(detection: Detection, saved: AppEntry | undefined): FolderRoute {
  const detected = routeOf(detection, frameworkOf(detection).targets[0], false);

  if (saved?.framework === undefined) return { detected, saved: null };

  return { detected, saved: routeOf(frameworkSlug(detection) === saved.framework ? detection : savedDetection(saved.framework), saved.target ?? defaultTarget, true) };
}

/**
 * How a deploy goes on from what the folder says and `azine.json` saved:
 * `use` a Route as it is (`rewrite`: save
 * it, as `--redetect` asks or a Link without a framework gets once its
 * entry is written anyway); or `disagree`, a saved Route detection no
 * longer agrees with, which a person is asked about and an agent keeps.
 */
export type RouteDecision = { kind: "use"; route: AppRoute; rewrite: boolean } | { kind: "disagree"; saved: AppRoute; detected: AppRoute };

export function decideRoute(found: FolderRoute, redetect: boolean): RouteDecision {
  const { detected, saved } = found;

  if (saved === null || redetect) return { kind: "use", route: detected, rewrite: redetect };

  if (saved.framework.slug === detected.framework.slug) return { kind: "use", route: saved, rewrite: false };

  return { kind: "disagree", saved, detected };
}

/**
 * A saved Route detection disagrees with that can't be kept: one built
 * from a Dockerfile the folder no longer has (detection reads a Dockerfile
 * first, so any disagreement with a saved `dockerfile` means it is gone).
 */
export function unkeepable(app: string, saved: AppRoute, detected: AppRoute): AzineError | null {
  if (saved.framework.slug !== "dockerfile") return null;

  return new AzineError("DETECT_NONE", `azine.json saves ${app} as built from its Dockerfile, but this folder has no Dockerfile now; it looks like ${routeName(detected)}`, {
    hint: `put the Dockerfile back, or run azine deploy --app ${app} --redetect to deploy it as ${routeName(detected)} from now on`,
  });
}

/** What the Route is called in a sentence: `Next.js`, `Dockerfile`, `Express`, or `Railpack (no framework)` for Railpack's generic path. */
export function routeName(app: AppRoute): string {
  return app.framework.name ?? "Railpack (no framework)";
}

/** The notice an agent's deploy (or a person's with `--yes`) gets when it keeps a saved Route detection disagrees with. */
export function keptRouteNotice(app: string, saved: AppRoute, detected: AppRoute) {
  return {
    kind: "framework-disagrees" as const,
    message: `${app} is saved as ${routeName(saved)} but now looks like ${routeName(detected)}; deploying as ${routeName(saved)}. azine deploy --app ${app} --redetect switches it`,
    saved: saved.framework.slug,
    detected: detected.framework.slug,
  };
}

/**
 * The commands Railpack gets for the App: `--build-command` and
 * `--start-command` when given (an empty one clears the saved command),
 * else the ones `azine.json` saved, unless the Route was detected afresh
 * (`fresh`: `--redetect` or Switch), which drops them for Railpack's own.
 */
export function commandsFor(given: { buildCommand: string | undefined; startCommand: string | undefined }, saved: AppEntry | undefined, fresh: boolean): RailpackCommands {
  const pick = (flag: string | undefined, kept: string | undefined) => (flag === undefined ? (fresh ? undefined : kept) : flag === "" ? undefined : flag);
  const buildCommand = pick(given.buildCommand, saved?.buildCommand);
  const startCommand = pick(given.startCommand, saved?.startCommand);

  return { ...(buildCommand !== undefined && { buildCommand }), ...(startCommand !== undefined && { startCommand }) };
}

/**
 * How the Route builds the App, from its Framework's build and run args:
 * its Dockerfile, or Railpack with the commands set (else the Framework's
 * own, when it names one), on the Framework's port, with the settings
 * Railpack's `prepare` gets here and in Azure alike: the output folder
 * when the Framework names one (`RAILPACK_SPA_OUTPUT_DIR` for a Next.js
 * static export). A package of a JS workspace is built by
 * Railpack from the workspace's root with the commands azine writes for
 * its manager, the ones set winning over them.
 */
export function buildMethodOf(app: AppRoute, commands: RailpackCommands, inWorkspace: WorkspaceBuild | null = null): BuildMethod {
  const { build, run } = app.framework;
  // Any package is built from its workspace's root: with azine's commands, or (Nx, Rush) with those named for it, refused before it is built without them (WORKSPACE_APP_UNSUPPORTED).
  // An App at the workspace's root is built in its own folder, as before, with azine's build command alone.
  const workspace = atWorkspaceRoot(inWorkspace) ? null : inWorkspace;

  // A Function App is built on Azure by Flex's own build, a Hono or Express App's with the entry file azine adds;
  // a workspace's package is built by Railpack from the workspace's root into a flat folder that goes up prebuilt.
  if (!targetNamed(app.target).runsImage) {
    const functionsEntry = app.framework.functionsEntry ?? null;
    const buildCommand = inWorkspace?.functionsCommand ?? null;

    return inWorkspace === null || buildCommand === null ? { method: "azure", functionsEntry } : { method: "azure", functionsEntry, prebuilt: { root: inWorkspace.root, buildCommand, manager: inWorkspace.workspace.manager } };
  }

  // A package's Dockerfile is built with its workspace's root as the context, as Turborepo's and pnpm's Docker guides do.
  if (build.builder === "dockerfile") return workspace === null ? { method: "dockerfile" } : { method: "dockerfile", root: workspace.root };

  const written = inWorkspace?.commands ?? null;
  const buildCommand = commands.buildCommand ?? written?.buildCommand ?? null;
  const startCommand = commands.startCommand ?? written?.startCommand ?? null;
  // Railpack's output folder is read from the folder it builds: the workspace's root for a package.
  const outputFolder = build.outputFolder === null ? null : workspace === null ? build.outputFolder : `${workspace.at}/${build.outputFolder}`;

  return {
    method: "railpack",
    commands: { ...(buildCommand !== null && { buildCommand }), ...(startCommand !== null && { startCommand }) },
    settings: outputFolder === null ? {} : { RAILPACK_SPA_OUTPUT_DIR: outputFolder },
    port: run.port === "exposed" ? defaultPort : run.port,
    // A start command set for the App wins over azine's server entry.
    serverEntry: startCommand === null ? serverEntryOf(app.framework, app.target) : null,
    ...(workspace !== null && { root: workspace.root }),
  };
}

/**
 * The App's `azine.json` entry once this deploy saves it: as it was when
 * nothing changed (so an older Link keeps its bytes), else in azine.json's
 * key order with the Route and the commands set, and every other field
 * kept as it was: sizing, a job's settings, whatever a later release adds.
 */
export function appEntry(entry: AppEntry, app: AppRoute, commands: RailpackCommands, rewrite: boolean): AppEntry {
  // A `--from` job's Route is its App's: its entry saves none of its own.
  if (entry.from !== undefined) return entry;

  if (!rewrite && entry.buildCommand === commands.buildCommand && entry.startCommand === commands.startCommand) return entry;

  return entryInOrder({ ...entry, target: app.target, framework: app.framework.slug, buildCommand: commands.buildCommand, startCommand: commands.startCommand });
}

/**
 * What the App is, in the words of a sentence about where it can run:
 * `a Next.js server`,
 * `static files served by Caddy`, `an Express App`, `built by Railpack`,
 * `built from its Dockerfile`, `a Functions project with its own host.json`.
 */
function appPhrase(app: AppRoute): string {
  const { slug, name, reason } = app.framework;

  if (slug === "dockerfile") return "built from its Dockerfile";

  if (slug === "azure-functions") return "a Functions project with its own host.json";

  if (name === null) return "built by Railpack";

  if (reason.startsWith("static files")) return "static files served by Caddy";

  if (slug === "nextjs") return "a Next.js server";

  return `${/^[aeiou]/i.test(name) ? "an" : "a"} ${name} App`;
}

/** The Target `--target` names, checked as the other arguments are: container-apps or functions. */
export function targetFlagOf(value: string | undefined): TargetName | undefined {
  if (value === undefined) return undefined;

  const target = targetNames.find((name) => name === value);

  if (target === undefined) throw new AzineError("INVALID_ARGUMENTS", `--target ${value} is not a Target: it is container-apps or functions`, { hint: "run azine deploy again with --target container-apps or --target functions" });

  return target;
}

/** The Change screen's Hosted on row: the Target's label, and the dim note after it. */
export type HostedOn = { value: string; note: string };

/**
 * The Change screen's Hosted on row: the Target's label,
 * and for an App with one possible Target, that it is the only one; with
 * two, `recommended · or <other>` on the recommended one and `or
 * <recommended> (recommended)` on the other; on a deployed App picked to
 * another Target, the new App it makes (`moving`).
 */
export function hostedOn(app: AppRoute, moving?: { app: string; name: string }): HostedOn {
  const value = targetNamed(app.target).label;
  const [recommended] = app.framework.targets;

  if (moving !== undefined) return { value, note: `moves ${moving.app}: a new App ${moving.name}` };

  // `built from its Dockerfile` and `built by Railpack` read as an App's: `the only Target for an App built from its Dockerfile`.
  const phrase = appPhrase(app);

  if (app.alternatives.length === 0) return { value, note: `the only Target for ${phrase.startsWith("built ") ? `an App ${phrase}` : phrase}` };

  const others = app.alternatives.map((name) => targetNamed(name).label).join(" or ");

  return app.target === recommended ? { value, note: `recommended · or ${others}` } : { value, note: `or ${targetNamed(recommended).label} (recommended)` };
}

/** The name a Target change suggests for the new App: the App's with its new Target's suffix (`<app>-ca` on Container Apps, `<app>-fn` on Functions), cut to fit 32 characters. */
export function movedName(app: string, target: TargetName): string {
  const suffix = targetNamed(target).movedSuffix;

  return `${app.slice(0, 32 - suffix.length).replace(/-+$/, "")}${suffix}`;
}

/** What `? Host <app> on` offers: each Target the App can run on, the recommended first, with what it means there; one that isn't recommended with why to pick it, where its Target says. */
export function hostOptions(app: AppRoute): { value: TargetName; label: string; detail: string }[] {
  const [recommended] = app.framework.targets;
  const name = app.framework.name ?? "this App";

  return app.framework.targets.map((target) => {
    const first = target === recommended ? `recommended for ${name} · ` : "";
    const { alternativePitch } = targetNamed(target);
    const pitch = target !== recommended && alternativePitch !== undefined ? ` · ${alternativePitch}` : "";

    return { value: target, label: targetNamed(target).label, detail: `${first}${targetNamed(target).buildDetail}${pitch}` };
  });
}

/**
 * TARGET_UNSUPPORTED for a Route to a Target its Framework
 * can't run on, asked for or saved, before anything is written, or null.
 * With Functions asked for or saved, an App its Framework refuses there
 * gives the Framework's reason (`functionsRefusal`): a Hono App whose
 * app export azine can't find is `details.reason: "hono-entry-not-found"`,
 * an Express App that uses websockets `"websockets"`, one whose start
 * azine can't read `"express-entry-not-found"`; any other is
 * `"framework"`, its hint naming what the App is. The App by its name and
 * its folder from the Project's root.
 */
export function targetRefusal(app: { name: string; path: string }, route: AppRoute): AzineError | null {
  const { targets } = route.framework;

  if (targets.includes(route.target)) return null;

  const folder = app.path === "." ? "./" : `${app.path}/`;
  const details = { app: app.name, target: route.target, supported: [...targets] };

  // Why it can't go to Functions, when Functions is the Target asked for or saved.
  switch (targetNamed(route.target).runsImage ? undefined : route.framework.functionsRefusal) {
    case "hono-entry-not-found":
      return new AzineError("TARGET_UNSUPPORTED", `Couldn't find the Hono app in ${folder}`, {
        hint: "azine looks for a default export of a Hono app from package.json's main or exports, or in the usual entry files (index, server, app, then the same in src/; JavaScript or TypeScript). Export it there, or pass --target container-apps",
        details: { ...details, reason: "hono-entry-not-found" },
      });
    case "websockets":
      return new AzineError("TARGET_UNSUPPORTED", `${app.name} uses websockets, which Azure Functions doesn't serve`, {
        hint: "the Functions host's HTTP proxy carries no websockets, so an App that depends on ws, socket.io or express-ws runs on Azure Container Apps. Leave out --target, or pass --target container-apps",
        details: { ...details, reason: "websockets" },
      });
    case "express-entry-not-found":
      return new AzineError("TARGET_UNSUPPORTED", `Couldn't find the file that starts the Express App in ${folder}`, {
        hint: "on Azure Functions azine imports the file the start script runs, a plain node, tsx or ts-node <file>, else package.json's main, else index, as Railpack starts it; with none of these, the first of app, index or server (then in src/) that imports express and calls listen. Make the start script node <file>, or pass --target container-apps",
        details: { ...details, reason: "express-entry-not-found" },
      });
    case undefined:
      return new AzineError("TARGET_UNSUPPORTED", `${app.name} can't run on ${targetNamed(route.target).label}`, {
        hint: `${app.name} is ${appPhrase(route)}; it runs on ${targets.map((name) => targetNamed(name).label).join(" or ")}. Leave out --target, or pass ${targets.map((name) => `--target ${name}`).join(" or ")}`,
        details: { ...details, reason: "framework" },
      });
  }
}

/** DETECT_NONE for a folder nothing builds. */
export function detectNone(): AzineError {
  return new AzineError("DETECT_NONE", `${nothingToBuild}: no project file it builds from, such as package.json, requirements.txt or go.mod`);
}

/** The App line's framework part in a row of several Apps: the Route's reason for an adapter (`Next.js server`, `Dockerfile`), else `Express · built by Railpack`. */
export function appRowLabel(app: AppRoute): string {
  return app.framework.adapter ? app.framework.reason : frameworkLabel(app);
}

/** What an App is, in a word or two, as the answered Apps line names it: `Next.js server`, `Express`, `Railpack`. */
export function appShortLabel(app: AppRoute): string {
  return app.framework.adapter ? app.framework.reason : (app.framework.name ?? "Railpack");
}

/**
 * The Route as `--json` reports it. A saved Route's reason says why the App
 * is on its Target, from what `azine.json` saved (`Express, built by
 * Railpack · saved in azine.json on Azure Container Apps`), rather than
 * why detection wouldn't send it elsewhere: a saved Route may have no folder
 * to read (an App moved to another Target).
 */
export function routeSummary(app: AppRoute): RouteSummary {
  const reason = app.saved ? `${savedReason(app)} · saved in azine.json on ${targetNamed(app.target).label}` : app.framework.reason;

  return { target: app.target, framework: app.framework.slug, reason, alternatives: app.alternatives, saved: app.saved };
}

/** What a saved Route's App is, as its reason starts: an adapter's reason (`Next.js server`, `Dockerfile`, `Express` on Functions), else `<framework>, built by Railpack`. */
function savedReason(app: AppRoute): string {
  const { name, adapter, reason } = app.framework;

  if (adapter) return reason;

  return name === null ? "built by Railpack" : `${name}, built by Railpack`;
}

/** The App line's framework part: `Next.js`, `Dockerfile`, `Express · built by Railpack`, or `built by Railpack` for Railpack's generic path. */
export function frameworkLabel(app: AppRoute): string {
  const { name, adapter } = app.framework;

  if (name === null) return "built by Railpack";

  return adapter ? name : `${name} · built by Railpack`;
}

/** The notice for Railpack's generic path: no framework named, so Railpack decides how the App is built and started. */
export function genericNotice(app: AppRoute): { kind: "framework-unknown"; message: string } | null {
  return app.framework.name === null ? { kind: "framework-unknown", message: "no framework azine knows in this folder; Railpack works out how to build and start it" } : null;
}

/** A path as `azine.json` and `--json` write it: `/`-separated, `.` for the folder itself. */
function slashed(path: string): string {
  return path === "" ? "." : path.split(sep).join("/");
}

/**
 * The JS workspace whose root is above the folder a first deploy runs in
 * (a deploy in `packages/admin` of a pnpm workspace), looked for from its
 * parent up to the repository's root (the folder holding `.git`) or the
 * disk's; null when the folder is a repository's root or none is found.
 */
export async function workspaceAbove(folder: string): Promise<OuterWorkspace | null> {
  for await (const { at, found } of workspacesAbove(folder)) return { ...found, path: slashed(relative(folder, at)), at: slashed(relative(at, folder)) };

  return null;
}

/**
 * Each JS workspace whose root is above `folder`, nearest first: its
 * folder, files and workspace, from the folder's parent up to the
 * repository's root (the folder holding `.git`) or the disk's; none when
 * the folder is a repository's root.
 */
async function* workspacesAbove(folder: string) {
  if (await folderFiles(folder).hasPath(".git")) return;

  for (let at = dirname(folder); ; at = dirname(at)) {
    const files = folderFiles(at);
    const found = await workspaceAt(files);

    if (found !== null) yield { at, files, found };

    if (dirname(at) === at || (await files.hasPath(".git"))) return;
  }
}

/**
 * How a package of a JS workspace is built:
 * the workspace (its root by path from the Project's root, its manager),
 * Railpack's folder by path from the App's (`root`, `../..`), the App's
 * folder by path from the workspace's root (`at`, `apps/api`), and the
 * commands azine writes for it, null for a manager it writes none for.
 * Read from the files on every deploy, never saved.
 * `functionsCommand`: the command that builds it into a flat folder when
 * it is a Function App, null for a manager azine writes none for.
 * `unversioned`: in a Yarn 1 workspace, the folder (from the workspace's
 * root) of the first package of the build, the App's own first, whose
 * package.json has no `version`, which Yarn 1 ignores; else null. An App
 * at the workspace's root itself (`at` and `root` `.`) has only a build
 * command, which builds the packages it depends on first, and no
 * Functions command.
 */
export type WorkspaceBuild = { workspace: AppWorkspace; root: string; at: string; commands: RailpackCommands | null; functionsCommand: string | null; unversioned: string | null };

/** Whether the App is its workspace's root, which builds its packages first and starts as Railpack's own, not a package. */
export function atWorkspaceRoot(found: WorkspaceBuild | null): boolean {
  return found?.at === ".";
}

/**
 * The workspace build of the App at `path` from the Project's `root` (as
 * azine.json writes it), or null when its folder is no package: checked
 * against each workspace whose root holds its folder, nearest first, from
 * its parent up to the repository's root (the folder holding `.git`) or
 * the disk's. A folder that is a repository's root is no package.
 */
export async function workspaceBuildOf(root: string, path: string): Promise<WorkspaceBuild | null> {
  const folder = join(root, path);
  const own = await workspaceAt(folderFiles(folder));

  // An App at a workspace's root whose package.json depends on the workspace's packages builds them first.
  if (own !== null) {
    const built = await rootBuildOf(folderFiles(folder), own);

    if (built !== null) {
      const line = own.manager.slug === "yarn" ? await yarnLineOf(folderFiles(folder)) : undefined;

      return {
        workspace: { path: slashed(path), manager: own.manager.name, slug: own.manager.slug },
        root: ".",
        at: ".",
        commands: { buildCommand: built.buildCommand },
        functionsCommand: null,
        unversioned: line === "classic" ? (built.order.find((entry) => !entry.version)?.at ?? null) : null,
      };
    }
  }

  for await (const { at, files, found } of workspacesAbove(folder)) {
    const inside = slashed(relative(at, folder));

    if (isPackageOf(found, inside)) {
      const name = await packageNameOf(folderFiles(folder));
      const slug = found.manager.slug;
      const line = slug === "yarn" ? await yarnLineOf(files) : undefined;
      // npm's `-w` list and Yarn 1's chain need the build order azine reads itself (pnpm, Yarn 2+ and Turborepo follow the dependencies on their own).
      const order = slug === "npm" || slug === "yarn" ? await buildOrderOf(files, found, inside) : undefined;
      // Yarn 1 ignores a package without a version, the App's own and those it builds first.
      const unversioned = line === "classic" ? (order ?? []).toSorted((one, other) => Number(other.at === inside) - Number(one.at === inside)).find((entry) => !entry.version)?.at ?? null : null;

      const ref: PackageRef = {
        selector: packageSelector(name, inside),
        at: inside,
        name,
        ...(line !== undefined && { yarn: line }),
        ...((await usesTurbo(files)) && { turbo: true }),
        ...(order !== undefined && { order }),
      };

      return {
        workspace: { path: slashed(relative(root, at)), manager: found.manager.name, slug },
        root: slashed(relative(folder, at)),
        at: inside,
        commands: workspaceCommands(slug, ref),
        functionsCommand: functionAppFolderCommand(slug, ref),
        unversioned,
      };
    }
  }

  return null;
}

/**
 * WORKSPACE_APP_UNSUPPORTED for a linked Project's App whose folder is a
 * package of a JS workspace azine writes no commands for, or null.
 */
export async function packageRefusal(root: string, path: string, route: AppRoute, commands: RailpackCommands): Promise<AzineError | null> {
  const found = await workspaceBuildOf(root, path);
  const missing = found === null ? [] : missingCommands(found.workspace, route, commands);

  if (found === null || missing.length === 0) return null;

  // The Project's root itself a package: named by its path from the workspace's root, as a first deploy in its folder names it.
  return workspaceRefused({ path, workspace: found.workspace }, path === "." ? { at: found.at } : null, missing);
}

/** A command a package of an Nx or Rush workspace needs named. */
export type CommandField = "buildCommand" | "startCommand";

/**
 * The commands still to be named for a package of a workspace azine
 * writes none for (Nx, Rush), build first: none for any
 * other App, a package built from its own Dockerfile, or one on a Target that runs no image (refused there).
 */
export function missingCommands(workspace: AppWorkspace | null, route: AppRoute, commands: RailpackCommands): CommandField[] {
  if (workspace === null || writesCommandsFor(workspace.slug) || route.framework.build.builder === "dockerfile" || !targetNamed(route.target).runsImage) return [];

  return (["buildCommand", "startCommand"] as const).filter((field) => commands[field] === undefined || commands[field] === "");
}

/**
 * WORKSPACE_APP_UNSUPPORTED for
 * an App that is a package of a JS workspace azine writes no build and
 * start commands for, before anything is written. The App by its path
 * from the root (`packages/admin`; from the workspace's root when that is
 * above the folder azine runs in), the workspace at `/` when it is the
 * root.
 */
export function workspaceRefused(app: { path: string; workspace: AppWorkspace }, outer: Pick<OuterWorkspace, "at"> | null, missing: CommandField[] = ["buildCommand", "startCommand"]): AzineError {
  const shown = app.path === "." ? (outer?.at ?? "/") : app.path;
  const workspace = app.workspace.path === "." ? "/" : app.workspace.path;
  // Only the one missing is named when the other was given.
  const only = missing.length === 1 ? missing[0] : undefined;
  const unknown = only === undefined ? "the commands that build and start it" : only === "buildCommand" ? "the command that builds it" : "the command that starts it";
  const hint = only === undefined ? 'name its commands: --build-command "…" --start-command "…"' : only === "buildCommand" ? 'name its build command: --build-command "…"' : 'name its start command: --start-command "…"';

  return new AzineError("WORKSPACE_APP_UNSUPPORTED", `${shown} is a package of the ${app.workspace.manager} workspace at ${workspace}; azine doesn't know ${unknown}`, {
    hint,
    details: { path: app.path, workspace: app.workspace.path },
  });
}

/**
 * WORKSPACE_VERSION_MISSING for an App of a Yarn 1
 * workspace whose own package, or one it builds first, has no `version`:
 * Yarn 1 ignores such a package and its build fails on `Unknown
 * workspace`. Refused before anything is written; null otherwise.
 */
export function versionRefusal(found: WorkspaceBuild | null): AzineError | null {
  if (found?.unversioned == null) return null;

  const file = `${found.unversioned}/package.json`;

  return new AzineError("WORKSPACE_VERSION_MISSING", `${found.unversioned} has no version: Yarn 1 ignores workspace packages without one`, {
    hint: `add "version" to ${file}, e.g. "version": "1.0.0", then run azine deploy again`,
    details: { path: file, workspace: found.workspace.path },
  });
}

/**
 * WORKSPACE_APP_UNSUPPORTED for a package of a JS workspace routed to a
 * Target that doesn't run an image (Functions) whose manager azine writes
 * no flat-folder command for (no build command: Nx and Rush), before
 * anything is written; null for any
 * other App, the workspace's root among them.
 */
export function workspaceTargetRefusal(app: { name: string; path: string }, found: WorkspaceBuild | null, target: TargetName): AzineError | null {
  if (found === null || atWorkspaceRoot(found) || targetNamed(target).runsImage || found.functionsCommand !== null) return null;

  const workspace = found.workspace.path === "." ? "/" : found.workspace.path;
  const shown = app.path === "." ? found.at : app.path;

  return new AzineError("WORKSPACE_APP_UNSUPPORTED", `${shown} is a package of the ${found.workspace.manager} workspace at ${workspace}; azine can't build a workspace package for ${targetNamed(target).label} yet`, {
    hint: `deploy ${app.name} with --target container-apps, or leave it out (untick it, or name the other Apps with --app)`,
    details: { path: app.path, workspace: found.workspace.path },
  });
}

/** The Start command row's value when no command is set: azine's server entry for a Hono App it adds one to, else Railpack's own. */
export function defaultStartShown(app: AppRoute): string {
  return serverEntryOf(app.framework, app.target) === null ? "Railpack's default" : "azine's server entry";
}
