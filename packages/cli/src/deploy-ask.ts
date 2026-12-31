// A first deploy's questions at a terminal, and the build location asked on its own.

import { ArmClient, AzineError, environmentIdParts, namingOf, newNaming, registryIdParts, registryName, targetNamed, usesRegion } from "@azine/engine";
import { fromFlag, givenIdsHold } from "./azure-questions.tsx";
import { askBuildAlone } from "./build-question.tsx";
import { functionsBuildOf } from "./build/detect.ts";
import { atWorkspaceRoot, missingCommands } from "./build/route.ts";
import { tasksRefusalAt } from "./build/no-tasks.ts";
import { askContainerAppsShared, askFirstDeploy, printDetected, printDetectedApps, printLinkedApp, printLoginsLine, projectLine, proposedFrom } from "./deploy-screens.tsx";
import { isCopy, printCopyAlert } from "./deploy-copy.tsx";
import { proposedProjectName } from "./deploy-read-plan.ts";
import { armDeps } from "./deps.ts";
import { stringValue, stringValues } from "./flag-values.ts";
import { signedInLine } from "./login/screens.tsx";
import { machineConventions, unlinkedProjectId } from "./machine-state.ts";
import { printLines, whileWorking } from "./tui/look.tsx";
import { neededChoices, outsideEnvironment, regionNearTimeZone } from "./deploy-answers.ts";

import type { Link } from "@azine/engine";

import type { BuildDecision, ChosenBuild } from "./build/choice.ts";
import type { BuildAnswer } from "./build-question.tsx";
import type { Invocation } from "./cli.ts";
import type { FirstDeployAnswers, FirstDeployStart } from "./deploy-screens.tsx";
import type { Login } from "./login/logins.ts";
import type { Question, Trail, WentBack } from "./tui/questions.tsx";
import type { Settled } from "./deploy-settled.ts";

/** The name a flag gives a first deploy's one App, and which: `--name`, else the one `--app`, else `--project-name`, which names both; undefined for none. */
export function appFlagOf(invocation: Invocation): FirstDeployStart["appFlag"] {
  const name = stringValue(invocation.values, "name");
  const projectName = stringValue(invocation.values, "project-name");
  const [app, ...others] = stringValues(invocation.values, "app");

  if (name !== undefined) return { name, flag: "name" };

  if (app !== undefined && others.length === 0) return { name: app, flag: "app" };

  return projectName === undefined ? undefined : { name: projectName, flag: "project-name" };
}

/**
 * A person's first deploy at a terminal: the Detected summary, then the
 * questions flags didn't answer, `last` (the env files, once the Plan is
 * read: each App's, with several) among them; returns the login picked
 * and the answers, keeping them in `trail`. Asked `again` (no to the Plan), it starts from the
 * last question asked, what came before it already on the screen. A later
 * deploy, one off a terminal, or one whose flags answer every choice and
 * the network asks nothing here.
 */
export async function askAtTerminal(invocation: Invocation, settled: Settled, last: (answers: FirstDeployAnswers) => Question<FirstDeployAnswers>[], trail: Trail<FirstDeployAnswers>, again: boolean, leave: WentBack | undefined): Promise<{ login: Login; asked: FirstDeployAnswers | null }> {
  const { link, answers, login, loginChoice, detected, regionFlag } = settled;

  if (!invocation.interactive || link !== null) {
    if (login === null) throw new AzineError("INTERNAL_ERROR", "A deploy that asks nothing has no login");

    // A later deploy at a terminal: a one-line Detected under the linked line, in place of questions.
    if (link !== null && invocation.interactive && !again) for (const app of settled.apps) printLinkedApp(invocation, app.detected);

    // The first Container App of a Functions-only Project: its Environment and registry are asked as a first deploy asks them, in the linked group.
    // One a flag names by an ID that can't be used is asked about again.
    if (link !== null && invocation.interactive && !settled.functionsOnly && (answers.environment === undefined || answers.registry === undefined || (link.stages.production.environment === undefined && !(await flagIdsHold(invocation, login, answers))))) {
      const asked = await askContainerAppsShared(invocation, sharedStart(invocation, settled, login, link), trail, leave);

      return { login, asked };
    }

    return { login, asked: null };
  }

  // Asked again on a cleared screen, the login's line and Detected are drawn again above the answers.
  if (again && trail.screenCleared) {
    if (isCopy(settled.template)) printCopyAlert(invocation);

    if (login === null) printLoginsLine(invocation, loginChoice.logins.length, answers.subscription !== undefined);
    else printLines(invocation.io, signedInLine(login));
  }

  // Not twice: the lockfile question drew it above itself already.
  if ((!again && !settled.detectedShown) || trail.screenCleared) {
    // The shared build and Hosted on lines only when every App goes to Container Apps.
    if (settled.apps.length > 1) printDetectedApps(invocation, detected, settled.apps.every((app) => targetNamed(app.detected.route.target).runsImage), isCopy(settled.template) ? settled.apps.map((app) => app.detected.app) : []);
    else printDetected(invocation, detected);
  }

  const drawn = !again || trail.screenCleared;

  trail.screenCleared = false;

  // Flags that answer every choice ask nothing, when the network is settled too, by a network flag or by --yes (which takes the default network, as --json does): an Environment can't join or leave a VNet later, so a person who confirms the Plan themselves is asked that once, Function Apps alone too.
  const networkGiven = invocation.values.yes === true || settled.network.privateRegistry === true || settled.networkFlags.flag !== undefined || settled.networkFlags.subnet;

  // Several Apps found are asked about all the same, unless --yes takes them all: no flag ticks them.
  // A copy's are azine.json's.
  const appsGiven = settled.apps.length <= 1 || invocation.values.yes === true || isCopy(settled.template);

  // An Nx or Rush package deployed without the Apps question is asked its missing commands right after Detected.
  const packageCommands =
    settled.apps.length === 1 && invocation.values.yes !== true
      ? settled.apps.flatMap((app) => {
          const missing = missingCommands(app.workspace, app.detected.route, app.routed.commands);

          return missing.length === 0 ? [] : [{ path: app.detected.path ?? ".", app: app.detected.app, missing }];
        })
      : [];

  // A Template's azine.json suggests the name.
  const inherited = settled.projectName === undefined && settled.template !== null;
  const proposed = proposedProjectName(settled, settled.apps.map((app) => app.detected.app));

  // A lockfile question is always asked; a Functions-only first deploy is asked the network too.
  if (login !== null && networkGiven && appsGiven && packageCommands.length === 0 && settled.lockfiles.size === 0 && neededChoices(settled.functionsOnly).every((choice) => answers[choice] !== undefined) && (settled.functionsOnly || (await flagIdsHold(invocation, login, answers)))) {
    // No question names the Project then: said here, where the first of them would.
    if (drawn) printLines(invocation.io, settled.projectName === undefined ? projectLine(proposed, proposedFrom(inherited)) : projectLine(settled.projectName, fromFlag("project-name")));

    return { login, asked: null };
  }

  const { timeZone } = invocation.io.clock;
  // The ID the Plan is read with, so a taken name has the same hash here.
  const projectId = settled.projectIdFlag ?? (await unlinkedProjectId(invocation.io.configFolder, invocation.io.cwd, settled.template !== null));
  const conventions = await machineConventions(invocation.io.configFolder);

  const asked = await askFirstDeploy(invocation, {
    logins: login === null ? loginChoice.logins : [login],
    inUse: loginChoice.inUse,
    choices: { ...answers },
    asksAgain: invocation.values.yes !== true,
    regionFlag,
    privateRegistry: settled.network.privateRegistry === true,
    network: settled.networkFlags,
    timeZone: { name: timeZone, region: regionNearTimeZone(timeZone) },
    project: { proposed, flag: settled.projectName, inherited },
    appsListed: isCopy(settled.template),
    appFlag: appFlagOf(invocation),
    packageCommands,
    ...(settled.apps.length > 1 && !isCopy(settled.template) && { apps: settled.apps.map((app) => ({ name: app.detected.app, path: app.detected.path ?? ".", route: app.detected.route, port: app.detected.recipe.port, commands: app.routed.commands, functionsBuild: app.inWorkspace?.functionsCommand ?? functionsBuildOf(app.detected.recipe), web: app.web, workspace: app.workspace, workspaceCommands: app.inWorkspace?.commands ?? null, rootBuild: atWorkspaceRoot(app.inWorkspace) })), appsKept: settled.appsKept }),
    projectId,
    naming: (answers) => newNaming(projectId, answers.project ?? proposed, conventions, regionFlag ?? answers.namesRegion),
    // Its name is asked before the region is, and a name typed over stays for that resource alone.
    regionFirst: regionFlag === undefined && ((answers["resource-group"] === undefined && usesRegion(conventions, "resourceGroup")) || (!settled.functionsOnly && answers.environment === undefined && usesRegion(conventions, "environment"))),
    // The build as for a Container App: the questions ask it only once an App goes there.
    build: settled.containerAppsBuild,
    recipeHere: settled.recipeHere,
    functionsOnly: settled.functionsOnly,
    // A workspace's package on Functions builds where the deploy decided, here unless refused.
    ...("decided" in settled.build && settled.apps.some((app) => app.detected.recipe.method === "azure" && app.detected.recipe.prebuilt !== null) && { functionsBuild: settled.build.decided }),
    routes: settled.apps.map((app) => {
      const path = app.detected.path ?? ".";

      return { path, name: app.detected.app, route: app.detected.route, lockfile: settled.lockfiles.get(path) ?? null };
    }),
  }, last, trail, leave);

  return { login: asked.login, asked };
}

/** Whether the Environment and registry the flags name by ID can be used; with --yes, left to the Plan, which refuses one that can't. */
async function flagIdsHold(invocation: Invocation, login: Login, answers: Settled["answers"]): Promise<boolean> {
  if (invocation.values.yes === true || (environmentIdParts(answers.environment ?? "") === null && registryIdParts(answers.registry ?? "") === null)) return true;

  return whileWorking(invocation.io, "Reading the Environment and registry…", givenIdsHold(answers, new ArmClient(armDeps(invocation, login.credential), invocation.cloud)));
}

/** What the Environment's and registry's questions start from on a linked Project's later deploy: the Link's subscription and group, the flags, and the Project's network. */
function sharedStart(invocation: Invocation, settled: Settled, login: Login, link: Link): FirstDeployStart {
  const { timeZone } = invocation.io.clock;

  return {
    logins: [login],
    inUse: undefined,
    choices: { ...settled.answers },
    asksAgain: invocation.values.yes !== true,
    regionFlag: settled.regionFlag,
    privateRegistry: settled.network.privateRegistry === true,
    network: settled.networkFlags,
    timeZone: { name: timeZone, region: regionNearTimeZone(timeZone) },
    project: { proposed: link.name, flag: link.name },
    appFlag: undefined,
    projectId: link.projectId,
    naming: () => namingOf(link),
    build: settled.build,
    recipeHere: settled.recipeHere,
    linkedNetwork: link.stages.production.network ?? "default",
    functionApps: outsideEnvironment(link.apps),
  };
}

/** A location decided without the question: nothing to remember. */
export function decidedBuild(build: BuildDecision): ChosenBuild {
  if ("decided" in build) return { choice: build.decided, remember: false };

  throw new AzineError("INTERNAL_ERROR", "The build question was never asked");
}

/**
 * Where the deploy builds when no other question was asked: decided, or
 * the build question on its own (a linked Project's first deploy from this
 * machine, or flags that answer every other question). The `In Azure` row
 * names the Project's registry, never its staging one: the
 * one just asked for, when its first Container App brings one.
 */
export async function buildAlone(invocation: Invocation, settled: Settled, login: Login, askedRegistry: string | undefined, trail: Trail<BuildAnswer>, leave: WentBack | undefined): Promise<ChosenBuild> {
  const { build } = settled;

  if ("decided" in build) return decidedBuild(build);

  // `In Azure` greyed out where the subscription is known to run no ACR Tasks.
  const { subscription } = settled.answers;
  const arm = new ArmClient(armDeps(invocation, login.credential), invocation.cloud);
  const refusal = subscription === undefined ? null : await whileWorking(invocation.io, "Reading where the image can be built…", tasksRefusalAt(invocation.io.configFolder, arm, subscription));
  const location = await askBuildAlone(invocation, build.ask.docker, registryName(askedRegistry ?? settled.answers.registry ?? ""), refusal, trail, leave);

  return { choice: { location, reason: "asked" }, remember: build.ask.remember };
}
