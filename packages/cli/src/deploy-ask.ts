// A first deploy's questions at a terminal, and the build location asked on its own.

import { ArmClient, AzineError, registryName, stagePlace, targetNamed } from "@azine/engine";
import { askBuildAlone } from "./build-question.tsx";
import { functionsBuildOf } from "./build/detect.ts";
import { atWorkspaceRoot, missingCommands } from "./build/route.ts";
import { tasksRefusalAt } from "./build/no-tasks.ts";
import { askContainerAppsShared, askFirstDeploy, printDetected, printDetectedApps, printLinkedApp, printLoginsLine } from "./deploy-screens.tsx";
import { armDeps } from "./deps.ts";
import { stringValues } from "./flag-values.ts";
import { signedInLine } from "./login/screens.tsx";
import { readState } from "./machine-state.ts";
import { printLines, whileWorking } from "./tui/look.tsx";
import { neededChoices, outsideEnvironment, regionNearTimeZone } from "./deploy-answers.ts";

import type { Link } from "@azine/engine";

import type { BuildDecision, ChosenBuild } from "./build/choice.ts";
import type { Invocation } from "./cli.ts";
import type { FirstDeployAnswers, FirstDeployStart } from "./deploy-screens.tsx";
import type { Login } from "./login/logins.ts";
import type { Question, Trail } from "./tui/questions.tsx";
import type { Settled } from "./deploy-settled.ts";

/** The one `--app` given, for a first deploy's App question; none for none or several. */
function oneName(names: string[]): string | undefined {
  return names.length === 1 ? names[0] : undefined;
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
export async function askAtTerminal(invocation: Invocation, settled: Settled, last: Question<FirstDeployAnswers>[], trail: Trail<FirstDeployAnswers>, again: boolean): Promise<{ login: Login; asked: FirstDeployAnswers | null }> {
  const { link, answers, login, loginChoice, detected, regionFlag } = settled;

  if (!invocation.interactive || link !== null) {
    if (login === null) throw new AzineError("INTERNAL_ERROR", "A deploy that asks nothing has no login");

    // A later deploy at a terminal: a one-line Detected under the linked line, in place of questions.
    if (link !== null && invocation.interactive && !again) for (const app of settled.apps) printLinkedApp(invocation, app.detected);

    // The first Container App of a Functions-only Project: its Environment and registry are asked as a first deploy asks them, in the linked group.
    if (link !== null && invocation.interactive && !settled.functionsOnly && (answers.environment === undefined || answers.registry === undefined)) {
      const asked = await askContainerAppsShared(invocation, sharedStart(invocation, settled, login, link), trail);

      return { login, asked };
    }

    return { login, asked: null };
  }

  // Asked again on a cleared screen, the login's line and Detected are drawn again above the answers.
  if (again && trail.screenCleared) {
    if (login === null) printLoginsLine(invocation, loginChoice.logins.length);
    else printLines(invocation.io, signedInLine(login));
  }

  // Not twice: the lockfile question drew it above itself already.
  if ((!again && !settled.detectedShown) || trail.screenCleared) {
    // The shared build and Hosted on lines only when every App goes to Container Apps.
    if (settled.apps.length > 1) printDetectedApps(invocation, detected, settled.apps.every((app) => targetNamed(app.detected.route.target).runsImage));
    else printDetected(invocation, detected);
  }

  trail.screenCleared = false;

  // Flags that answer every choice ask nothing, when the network is settled too, by a network flag or by --yes (which takes the default network, as --json does): an Environment can't join or leave a VNet later, so a person who confirms the Plan themselves is asked that once, Function Apps alone too.
  const networkGiven = invocation.values.yes === true || settled.network.privateRegistry === true || settled.networkFlags.flag !== undefined || settled.networkFlags.subnet;

  // Several Apps found are asked about all the same, unless --yes takes them all: no flag ticks them.
  const appsGiven = settled.apps.length <= 1 || invocation.values.yes === true;

  // An Nx or Rush package deployed without the Apps question is asked its missing commands right after Detected.
  const packageCommands =
    settled.apps.length === 1 && invocation.values.yes !== true
      ? settled.apps.flatMap((app) => {
          const missing = missingCommands(app.workspace, app.detected.route, app.routed.commands);

          return missing.length === 0 ? [] : [{ path: app.detected.path ?? ".", app: app.detected.app, missing }];
        })
      : [];

  // A lockfile question is always asked; a Functions-only first deploy is asked the network too.
  if (login !== null && networkGiven && appsGiven && packageCommands.length === 0 && settled.lockfiles.size === 0 && neededChoices(settled.functionsOnly).every((choice) => answers[choice] !== undefined)) return { login, asked: null };

  const { timeZone } = invocation.io.clock;

  const asked = await askFirstDeploy(invocation, {
    logins: login === null ? loginChoice.logins : [login],
    inUse: loginChoice.inUse,
    choices: { ...answers },
    regionFlag,
    privateRegistry: settled.network.privateRegistry === true,
    network: settled.networkFlags,
    timeZone: { name: timeZone, region: regionNearTimeZone(timeZone) },
    app: { detected: detected.app, flag: oneName(stringValues(invocation.values, "app")) },
    packageCommands,
    ...(settled.apps.length > 1 && { apps: settled.apps.map((app) => ({ name: app.detected.app, path: app.detected.path ?? ".", route: app.detected.route, port: app.detected.recipe.port, commands: app.routed.commands, functionsBuild: app.inWorkspace?.functionsCommand ?? functionsBuildOf(app.detected.recipe), web: app.web, workspace: app.workspace, workspaceCommands: app.inWorkspace?.commands ?? null, rootBuild: atWorkspaceRoot(app.inWorkspace) })), appsKept: settled.appsKept }),
    projectId: settled.projectIdFlag ?? (await readState(invocation.io.configFolder)).unlinkedProjects?.[invocation.io.cwd],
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
  }, last, trail);

  return { login: asked.login, asked };
}

/** What the Environment's and registry's questions start from on a linked Project's later deploy: the Link's subscription and group, the flags, and the Project's network. */
function sharedStart(invocation: Invocation, settled: Settled, login: Login, link: Link): FirstDeployStart {
  const { timeZone } = invocation.io.clock;

  return {
    logins: [login],
    inUse: undefined,
    choices: { ...settled.answers },
    regionFlag: settled.regionFlag,
    privateRegistry: settled.network.privateRegistry === true,
    network: settled.networkFlags,
    timeZone: { name: timeZone, region: regionNearTimeZone(timeZone) },
    app: { detected: settled.detected.app, flag: undefined },
    projectId: link.projectId,
    build: settled.build,
    recipeHere: settled.recipeHere,
    linkedNetwork: stagePlace(link, settled.stage, settled.previewGroup).network ?? "default",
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
export async function buildAlone(invocation: Invocation, settled: Settled, login: Login, askedRegistry?: string): Promise<ChosenBuild> {
  const { build } = settled;

  if ("decided" in build) return decidedBuild(build);

  // `In Azure` greyed out where the subscription is known to run no ACR Tasks.
  const { subscription } = settled.answers;
  const arm = new ArmClient(armDeps(invocation, login.credential), invocation.cloud);
  const refusal = subscription === undefined ? null : await whileWorking(invocation.io, "Reading where the image can be built…", tasksRefusalAt(invocation.io.configFolder, arm, subscription));
  const location = await askBuildAlone(invocation, build.ask.docker, registryName(askedRegistry ?? settled.answers.registry ?? ""), refusal);

  return { choice: { location, reason: "asked" }, remember: build.ask.remember };
}
