
import { appNameProblem, appNameRule, AzineError, defaultTarget, targetNamed } from "@azine/engine";

import { functionsRecipe, otherLockfileIn } from "./build/detect.ts";
import { buildMethodOf, commandsFor, decideRoute, keptRouteNotice, movedName, routeTo, unkeepable } from "./build/route.ts";
import { askTargetChange } from "./later-deploy-screens.tsx";
import { askLockfileTarget, askSavedRoute, printDetected, printRedetected } from "./deploy-screens.tsx";
import { listEnvFiles } from "./env-files.ts";
import { stringValue } from "./flag-values.ts";

import type { RailpackCommands } from "./build/detect.ts";
import type { AppRoute, FolderRoute, WorkspaceBuild } from "./build/route.ts";
import type { Invocation } from "./cli.ts";
import type { FlagValues } from "./flag-values.ts";
import type { CommandsGiven } from "./change-app.tsx";
import type { ChosenApp } from "./deploy-apps.ts";
import type { EarlyQuestions } from "./deploy-early.ts";
import type { FoundEnvFiles } from "./env-files.ts";
import type { DeployNotice } from "./deploy-state.ts";
import type { AppEntry, Link, TargetName } from "@azine/engine";

// The Route each App of a deploy goes with: detection's or
// the saved one, the Target `--target` or the Hosted on row asks for, the
// lockfile question, and the new App a Target change makes beside the old.

/** One App with its Route settled, how that Route builds it, and its JS workspace's build when it is a package of one. */
export type RoutedApp = ChosenApp & { routed: SettledRoute; how: ReturnType<typeof buildMethodOf>; inWorkspace: WorkspaceBuild | null };

/** The Route a deploy goes with, the commands Railpack gets, whether `azine.json` saves them afresh, and the notice for a saved Route kept over detection's. */
export type SettledRoute = { route: AppRoute; commands: RailpackCommands; rewrite: boolean; notice: DeployNotice | null };

/**
 * A Target change: an App azine.json saves on one Target,
 * sent to the other by `--target` or the Hosted on row. azine can't move
 * an App, so a new one is made beside it, named by the question at a
 * terminal (the suggestion `<app>-ca`/`<app>-fn`, or `--name`'s) and by
 * `--name` or the suggestion elsewhere; the old App keeps running and its
 * entry stays. Returns the new App, with `movedFrom` its old entry;
 * `kept` for No; null when the App isn't moved.
 */
export async function settleMove(invocation: Invocation, app: ChosenApp, routed: SettledRoute, link: Link | null, newName: string | undefined, early: EarlyQuestions): Promise<ChosenApp | "kept" | null> {
  const saved = app.linked;
  const from = saved?.target ?? defaultTarget;
  const to = routed.route.target;

  if (link === null || saved === undefined || to === from) return null;

  const taken = new Set(link.apps.map((entry) => entry.name));
  const problem = (name: string): string | null => appNameProblem(name) ?? (taken.has(name) ? `azine.json has an App named ${name}` : null);

  if (newName !== undefined) {
    const refused = problem(newName);

    if (refused !== null) throw new AzineError("INVALID_ARGUMENTS", `--name ${newName} can't name the new App: ${refused}`, { hint: `run azine deploy again with another --name: ${appNameRule}, not one azine.json lists` });
  }

  const suggested = newName ?? movedName(saved.name, to);

  if (invocation.interactive && invocation.values.yes !== true) {
    const name = await early.turns.ask(early.moves.of(saved.name), (turn) => askTargetChange(invocation, { app: saved.name, framework: routed.route.framework, from, to, suggested, problem }, turn));

    return name === null ? "kept" : { ...app, name, linked: undefined, movedFrom: saved };
  }

  const refused = problem(suggested);

  if (refused !== null) {
    throw new AzineError("INVALID_ARGUMENTS", `${suggested}, the name azine gives ${saved.name}'s new App on ${targetNamed(to).label}, can't be used: ${refused}`, {
      hint: `run azine deploy again with --name <new> beside --target ${to}`,
    });
  }

  return { ...app, name: suggested, linked: undefined, movedFrom: saved };
}

/** INVALID_ARGUMENTS for `--name` on a deploy that moves no App to another Target. */
export function nameWithoutMove(): AzineError {
  return new AzineError("INVALID_ARGUMENTS", "--name names the new App when --target moves an App to another Target, and this deploy moves none", {
    hint: "run azine deploy again without --name; it otherwise names the one App of a first deploy",
  });
}

/** The build and start commands given for an App, each undefined when none is. */
type CommandFlags = { buildCommand: string | undefined; startCommand: string | undefined };

/** The build and start commands given for an App: a "Change…" answer's (`changed`), else `--build-command`'s and `--start-command`'s; undefined where neither gives one, so azine.json's saved one can stand. */
export function givenCommands(values: FlagValues, changed: CommandsGiven = {}): CommandFlags {
  return { buildCommand: changed.buildCommand ?? stringValue(values, "build-command"), startCommand: changed.startCommand ?? stringValue(values, "start-command") };
}

/**
 * Settles the App's Route: detection's on a first deploy or with
 * `--redetect`; the saved one while detection agrees; otherwise, at a
 * terminal, the question whether to keep it (Keep first), and
 * elsewhere (or with `--yes`, or in a `copy`, whose azine.json answers it)
 * the saved one with a notice naming `--redetect`. A saved Dockerfile Route whose Dockerfile is gone can't
 * be kept: DETECT_NONE. `--build-command` and `--start-command` set
 * Railpack's commands; a Dockerfile App refuses them. The Route goes to
 * `target` when one is asked for (`--target`, or the Hosted on row's
 * pick): a Target its Framework can't run on is refused by
 * `targetRefusal` before any write, a deployed App's other
 * Target is a Target change.
 */
export async function settleRoute(invocation: Invocation, app: string, found: FolderRoute, saved: AppEntry | undefined, envFound: FoundEnvFiles, changed: CommandsGiven, target: TargetName | undefined, copy: boolean, early: EarlyQuestions): Promise<SettledRoute> {
  const { values } = invocation;
  const given = givenCommands(values, changed);
  const decision = decideRoute(found, values.redetect === true);

  const settled = async (): Promise<Omit<SettledRoute, "commands"> & { fresh: boolean }> => {
    if (decision.kind === "use") {
      if (decision.rewrite && invocation.interactive && found.saved !== null && found.saved.framework.slug !== decision.route.framework.slug) printRedetected(invocation, found.saved, decision.route);

      return { route: decision.route, rewrite: decision.rewrite, fresh: decision.rewrite, notice: null };
    }

    const refused = unkeepable(app, decision.saved, decision.detected);

    if (refused !== null) throw refused;

    if (!invocation.interactive || values.yes === true || copy) return { route: decision.saved, rewrite: false, fresh: false, notice: keptRouteNotice(app, decision.saved, decision.detected) };

    const disagreement = {
      app,
      saved: decision.saved,
      detected: decision.detected,
      commands: { saved: commandsFor({ buildCommand: undefined, startCommand: undefined }, saved, false), switched: commandsFor(given, saved, true) },
      envFiles: listEnvFiles(envFound).map((entry) => `/${entry.file}`),
    };

    const answer = await early.turns.ask(early.routes.of(app), (turn) => askSavedRoute(invocation, disagreement, turn));

    return answer === "switch" ? { route: decision.detected, rewrite: true, fresh: true, notice: null } : { route: decision.saved, rewrite: false, fresh: false, notice: null };
  };

  const { fresh, ...settledRoute } = await settled();
  const chosen = target === undefined || target === settledRoute.route.target ? settledRoute : { ...settledRoute, route: routeTo(settledRoute.route, target) };
  // The command flags given, as a refusal names them: `--build-command and --start-command`.
  const flags = [...(given.buildCommand === undefined ? [] : ["--build-command"]), ...(given.startCommand === undefined ? [] : ["--start-command"])].join(" and ");

  if (chosen.route.framework.build.builder === "dockerfile" && flags !== "") {
    throw new AzineError("INVALID_ARGUMENTS", `${flags} ${flags.includes(" and ") ? "are" : "is"} for an App Railpack builds, and ${app} is built from its Dockerfile, which says how it is built and started`, {
      hint: `run azine deploy again without ${flags}, and change the Dockerfile instead`,
    });
  }

  // A Function App is built by npm install and its build script, and started by the Functions host: --local is refused for it.
  if (!targetNamed(chosen.route.target).runsImage) {
    if (flags !== "") {
      throw new AzineError("INVALID_ARGUMENTS", `${flags} ${flags.includes(" and ") ? "don't" : "doesn't"} apply to ${app}`, {
        hint: `Function Apps are built on Azure with npm install and their build script, and started by the Functions host. Leave out ${flags} for ${app}`,
      });
    }

    return { ...chosen, commands: {} };
  }

  return { ...chosen, commands: commandsFor(given, saved, fresh) };
}

/**
 * The lockfile the lockfile question asks about for a new App at a terminal
 * without --yes, going to Functions as recommended, which could go to
 * Container Apps; null when it isn't asked. An App on Functions only
 * because a person picked it there (an Express App's `--target
 * functions`) isn't asked: its Build line names the lockfile as not used.
 */
export async function lockfileToAsk(invocation: Invocation, app: ChosenApp, folder: string, route: AppRoute): Promise<string | null> {
  const asks = invocation.interactive && invocation.values.yes !== true && app.linked === undefined && !targetNamed(route.target).runsImage && route.framework.targets[0] === route.target && route.alternatives.some((other) => targetNamed(other).runsImage);

  return asks ? otherLockfileIn(folder) : null;
}

/**
 * The lockfile question: a new App going
 * to Functions only as recommended (no Target saved), which could go to
 * Container Apps, with another package manager's lockfile and no npm one,
 * at a terminal without --yes: Functions built with npm, or Container Apps
 * built by Railpack with that lockfile. A deploy of that App alone draws
 * its Detected block above the question (`shown`). Anywhere else it stays
 * on Functions, built with npm, and the Build line and a notice say so.
 */
export async function askedLockfileTarget(invocation: Invocation, app: ChosenApp, folder: string, routed: SettledRoute, alone: boolean, early: EarlyQuestions): Promise<{ routed: SettledRoute; shown: boolean }> {
  const { route } = routed;
  const lockfile = await lockfileToAsk(invocation, app, folder, route);

  if (lockfile === null) return { routed, shown: false };

  if (alone) {
    const recipe = await functionsRecipe(folder, route.framework.functionsEntry ?? null);

    printDetected(invocation, { app: app.name, docker: await invocation.io.findDocker(), location: "remote", recipe, route, ...(app.path !== "." && { path: app.path }) });
  }

  const target = await early.turns.ask(early.lockfiles.of(app.path), (turn) => askLockfileTarget(invocation, app.name, lockfile, turn));

  return { routed: target === route.target ? routed : { ...routed, route: routeTo(route, target), commands: {} }, shown: alone };
}
