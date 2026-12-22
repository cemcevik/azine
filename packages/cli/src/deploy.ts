import { join } from "node:path";
import { ArmClient, AzineError, checkName, defaultTarget, nameRules, previewStage, productionStage, projectOf, stagePlace, targetNamed, isJob } from "@azine/engine";
import { detectBuild } from "./build/detect.ts";
import { decideBuild } from "./build/choice.ts";
import { appEntry, buildMethodOf, commandsFor, detectNone, missingCommands, routeTo, targetFlagOf, targetRefusal, versionRefusal, workspaceBuildOf, workspaceTargetRefusal } from "./build/route.ts";
import { tasksRefusalAt } from "./build/no-tasks.ts";
import { checkCiPin } from "./ci-pin.tsx";
import { appRequired } from "./app-choice.tsx";
import { appsAskedOf, checkAppNames, checkPreviewApps, firstDeployApps, librarySkippedNotice, linkedApps, settleApps, targetsHere } from "./deploy-apps.ts";
import { DeployLog, homeRelative, logFileOf } from "./deploy-log.ts";
import { accessFlagOf, appRegistrationFlagOf } from "./deploy-logins.tsx";
import { previewAccessFlag, previewRegistrationFlag } from "./preview-access.tsx";
import { askAboutRunning, askStage, printCancelledDeploy, printLinked, printLoginsLine, printDefaultBranchStage, usableLogins } from "./deploy-screens.tsx";
import { givenNetwork, networkFlagsOf, networkOf, refuseContainerAppsFlags } from "./deploy-network.ts";
import { givenCommands, settleMove, nameWithoutMove, settleRoute, lockfileToAsk, askedLockfileTarget } from "./deploy-route.ts";
import { inProgress, lastStopped, readDeploy, runningDeploy, runningStep, stoppedStep } from "./deploy-state.ts";
import { cancelDeploy } from "./deploy-watch.ts";
import { armDeps } from "./deps.ts";
import { checkCiRightsFor } from "./ci-run.ts";
import { chosenEnvFiles, envChoiceOf, findEnvFiles } from "./env-files.ts";
import { scopeFlag } from "./env-scopes.ts";
import { stringValue } from "./flag-values.ts";
import { findLink, readLink } from "./link.ts";
import { currentBranch, defaultBranch, namedOrCurrentBranch, noBranchReason } from "./git.ts";
import { hasLoginFlags } from "./login/login.ts";
import { listLogins } from "./login/logins.ts";
import { loginForSubscription } from "./login/project.ts";
import { readState, rememberedBuild } from "./machine-state.ts";
import { envCommandInProgress, envCommandRunning } from "./project-lock.ts";
import { printContinuing } from "./run-in-driver.ts";
import { followAtTerminal } from "./status.ts";
import { endedApps, PrComment } from "./pr-comment.ts";
import { whileWorking } from "./tui/look.tsx";
import { checkEnvironmentSubscription, isGuid, plain } from "@azine/engine";
import { ago } from "./tui/time.ts";
import { answersOf, linkedEnvironment } from "./deploy-answers.ts";
import { planAndApply } from "./deploy-apply.ts";
import { envFilesOf } from "./deploy-env.ts";

import type { BuildDecision } from "./build/choice.ts";
import type { Detected } from "./build/detect.ts";
import type { AppsPicked } from "./apps-question.tsx";
import type { AppRoute } from "./build/route.ts";
import type { Invocation } from "./cli.ts";
import type { CommandsGiven } from "./change-app.tsx";
import type { RoutedApp, SettledRoute } from "./deploy-route.ts";
import type { DeployNotice } from "./deploy-state.ts";
import type { BuildLocation } from "./machine-state.ts";
import type { Link, Stage } from "@azine/engine";
import type { DeployApp } from "./deploy-settled.ts";

/**
 * The Stage a deploy deploys: `--prod` production; `--preview` the Preview of the branch
 * `--branch` names, else git's current one; neither, production on a
 * Project's first deploy, outside git, on a detached HEAD and on git's
 * default branch (a line saying so at a terminal), else on another branch
 * the Stage question at a terminal, Preview first, and without one the
 * branch's Preview with notice `preview-default`. Refused before any read
 * of Azure: `--prod` with `--preview`, `--branch` without `--preview`, no
 * branch to name (PREVIEW_NEEDS_BRANCH), and a Preview of a Project never
 * deployed (NOT_DEPLOYED), in words that fit its Apps' Targets.
 */
async function stageOf(invocation: Invocation, link: Link | null, root: string, previewGroup: string | undefined): Promise<{ stage: Stage; notice: DeployNotice | null }> {
  const { io, values } = invocation;
  const named = stringValue(values, "branch");
  const production = { stage: productionStage, notice: null };

  if (values.prod === true && values.preview === true) throw new AzineError("INVALID_ARGUMENTS", "--prod and --preview each name a Stage, and a deploy deploys one", { hint: "run azine deploy again with --prod or with --preview, not both" });

  // Checked before any read of Azure.
  if (values["prefer-file"] === true && values["prefer-azure"] === true)
    throw new AzineError("INVALID_ARGUMENTS", "--prefer-file and --prefer-azure each settle every conflict, one way", { hint: "run azine deploy again with --prefer-file to keep azine.json's values or with --prefer-azure to keep Azure's, not both" });

  if (named !== undefined && values.preview !== true) throw new AzineError("INVALID_ARGUMENTS", "--branch names the branch of a Preview, and goes with --preview", { hint: "run azine deploy again with --preview --branch <name>, or without --branch" });

  if (values.prod === true) return production;

  if (values.preview !== true) {
    // A Project's first deploy is production whatever the branch: Previews run in its Environment and use its registry.
    if (link === null) return production;

    const current = await currentBranch(root, io.env);

    if ("reason" in current) return production;

    if (current.branch === (await defaultBranch(root, io.env))) {
      if (invocation.interactive) printDefaultBranchStage(invocation, current.branch);

      return production;
    }

    const stage = await previewStage(link.projectId, current.branch);

    if (!invocation.interactive) return { stage, notice: { kind: "preview-default", message: `Deploying ${plain(current.branch)}'s Preview: no terminal to ask. --prod deploys production instead.` } };

    return (await askStage(invocation, current.branch, stagePlace(link, stage, previewGroup).resourceGroup)) === "preview" ? { stage, notice: null } : production;
  }

  const read = await namedOrCurrentBranch(named, root, io.env);

  if ("reason" in read) {
    const why = noBranchReason(read.reason);

    throw new AzineError("PREVIEW_NEEDS_BRANCH", `${why}, so a Preview has nothing to belong to`, { hint: "run azine deploy again with --preview --branch <name> to name the branch", details: { reason: read.reason } });
  }

  if (link === null) {
    // What a Preview takes from production, by the Targets of the folder's Apps: detected from its files, before any sign-in.
    const { containerApps, functions } = await targetsHere(root, targetFlagOf(stringValue(values, "target")));

    const why =
      functions && containerApps
        ? ": a Preview runs in production's Environment and uses its registry, and a Function App's Preview takes its settings and network from production"
        : functions
          ? ", and a Preview takes its settings and network from production"
          : ", and a Preview runs in production's Environment and uses its registry";

    throw new AzineError("NOT_DEPLOYED", `This folder's Project isn't deployed yet${why}; nothing was changed`, {
      hint: "deploy production first (azine deploy on the default branch), then deploy the Preview",
    });
  }

  return { stage: await previewStage(link.projectId, read.branch), notice: null };
}

/**
 * The Preview group `--preview-group` names: taken on any deploy, used by the one that
 * first makes or finds the group, and refused before any read of Azure
 * when it isn't a group's name, is production's group (Previews are in a
 * group of their own), or isn't the one azine.json links already, as
 * `--address-range` is.
 */
export function previewGroupOf(invocation: Invocation, link: Link | null, command = "azine deploy"): string | undefined {
  const named = stringValue(invocation.values, "preview-group");

  if (named === undefined) return undefined;

  const rules = nameRules["resource-group"];

  if (named.length < rules.minLength || named.length > rules.maxLength || !new RegExp(rules.pattern).test(named)) {
    throw new AzineError("INVALID_ARGUMENTS", `--preview-group ${named} is not a valid name: ${rules.description}`, { hint: `run ${command} again with --preview-group set to a name of ${rules.description}` });
  }

  const production = link?.stages.production.resourceGroup ?? stringValue(invocation.values, "resource-group");

  if (production !== undefined && production.toLowerCase() === named.toLowerCase()) {
    throw new AzineError("INVALID_ARGUMENTS", `--preview-group ${named} is production's group, and Previews are listed in a group of their own`, { hint: `run ${command} again with --preview-group set to another group, or without it for <group>-preview` });
  }

  const linked = link?.stages.preview?.resourceGroup;

  if (linked !== undefined && linked.toLowerCase() !== named.toLowerCase()) {
    throw new AzineError("INVALID_ARGUMENTS", `This folder is linked to the Preview group ${linked} in azine.json; --preview-group ${named} would move every Preview`, {
      hint: `run ${command} again without --preview-group; another Preview group is azine destroy, then azine deploy`,
    });
  }

  return linked ?? named;
}

/**
 * `azine deploy`: computes the Plan,
 * asks for every missing choice at once (CHOICE_REQUIRED), needs `--yes`
 * for a Plan that creates or deletes, writes azine.json before the first
 * write, then applies the Plan: infrastructure, image, Container App, URL.
 * At a repo's root with no azine.json, every App root detection finds is
 * deployed as one Project.
 */
export async function deploy(invocation: Invocation): Promise<number | void> {
  const { io, values } = invocation;
  // Which Apps the command line names: --app, --all, or a folder; checked before anything else.
  const asked = await appsAskedOf(invocation);
  // The folder the deploy is about: the one named, else where it runs.
  const here = asked.folder ?? io.cwd;
  // azine.json sits at the Project's root, found from here up.
  const located = await findLink(here, io);
  const link = located?.link ?? null;
  const root = located?.root ?? here;
  // The Stage the deploy deploys: production, or with --preview the Preview of the branch git or --branch names, before any read of Azure.
  const previewGroup = previewGroupOf(invocation, link);
  const { stage, notice: stageNotice } = await stageOf(invocation, link, root, previewGroup);

  // --scope checked before any read of Azure.
  scopeFlag(invocation.values);
  const place = link === null ? null : stagePlace(link, stage, previewGroup);
  const answers = answersOf(invocation, place);
  const regionFlag = stringValue(values, "region");
  const linkedRegion = place?.region;

  if (regionFlag !== undefined && linkedRegion !== undefined && regionFlag.toLowerCase() !== linkedRegion.toLowerCase()) {
    throw new AzineError("INVALID_ARGUMENTS", `This folder is linked to region ${linkedRegion} in azine.json; --region ${regionFlag} would move the Project`, {
      hint: "run azine deploy again without --region; moving a Project is azine destroy, then azine deploy",
    });
  }

  // Checked with the other arguments, before a login: a wrong one is refused with or without one.
  const given = givenNetwork(invocation);
  const network = networkOf(given, link, stringValue(values, "registry"));
  const networkFlags = networkFlagsOf(given, network);
  await checkAppNames(asked, link, root);
  checkPreviewApps(asked, link, stage.kind === "preview");
  const accessFlag = accessFlagOf(invocation);
  appRegistrationFlagOf(invocation);
  // Checked before any read, as ci init would after the deploy.
  previewAccessFlag(invocation, "azine deploy");
  previewRegistrationFlag(invocation, "azine deploy");
  const targetFlag = targetFlagOf(stringValue(values, "target"));
  const newName = stringValue(values, "name");

  // --name names the new App of a Target change; a first deploy has no App to move.
  if (newName !== undefined && link === null) throw nameWithoutMove();

  for (const choice of ["resource-group", "environment", "registry"] as const) {
    const value = answers[choice];

    if (value !== undefined && link === null) checkName(choice, value);
  }

  // An Environment named by its ID in another subscription, before a login when --subscription is given.
  if (answers.environment !== undefined && answers.subscription !== undefined) checkEnvironmentSubscription(answers.environment, answers.subscription);

  const projectIdFlag = projectIdOf(invocation, link);
  const flag = buildFlagOf(invocation);

  // The env files --env-file names are read before anything else happens: one that isn't there is refused at once.
  const envChoice = envChoiceOf(invocation);
  const named = envChoice === null ? null : await chosenEnvFiles(io.cwd, envChoice);

  // One deploy of a Project at a time on this machine: a person watches the running one, or cancels it and goes on.
  const knownProjectId = link?.projectId ?? projectIdFlag ?? (await readState(io.configFolder)).unlinkedProjects?.[io.cwd];

  if (knownProjectId !== undefined) {
    const watched = await oneAtATime(invocation, knownProjectId);

    if (watched !== null) return watched;
  }

  // Where the Project's last deploy stopped, if it did: the deploy's opening line.
  const continues = knownProjectId === undefined ? null : await lastStopped(io, knownProjectId, "deploy");

  printContinuing(invocation, "deploy", continues);

  // The CI-pin check before any write and the deploy's own question: azine.json, the resources' tags and the env records.
  const ciBump = await checkCiPin(invocation, { command: "deploy", root, writes: ["azine.json", "tag", "env-record"] });

  // A person's first deploy with several logins and none named asks which one, after the Detected summary.
  const loginChoice =
    invocation.interactive && link === null && !hasLoginFlags(invocation) && stringValue(values, "account") === undefined
      ? usableLogins(await listLogins(invocation), await readState(io.configFolder))
      : { logins: [], inUse: undefined };

  // Only once the arguments hold: a wrong one is refused with or without a login.
  const login = loginChoice.logins.length > 1 ? null : await loginForSubscription(invocation, projectOf(link), answers.subscription);

  if (login === null) printLoginsLine(invocation, loginChoice.logins.length);

  // In CI, its role and assignment checked against this version's before anything is read for the Plan.
  if (login !== null && link !== null && place !== null) await checkCiRightsFor(invocation, login, link, place, stage.kind);

  // Which Apps, what each folder is and where it goes, from their files alone: a folder nothing builds is DETECT_NONE before Railpack runs or Azure is read for the Plan.
  // After the login, so a deploy without one is AUTH_REQUIRED wherever it runs.
  // A workspace's package chosen without the Apps question to leave it out is WORKSPACE_APP_UNSUPPORTED here, before anything is written; in a linked Project, once its Apps are settled.
  const firstFound = link === null ? await firstDeployApps(here, asked, invocation.interactive && values.yes !== true, commandsFor(givenCommands(values), undefined, true)) : null;
  const selection = link === null ? { apps: firstFound?.apps ?? [], ask: false, unlisted: [] } : await linkedApps(invocation, here, link, root, asked);
  // The workspace libraries a first deploy skipped: a line each under Detected, a notice each for an agent; a later deploy says nothing of them.
  const libraries = (firstFound?.libraries ?? []).map((library) => library.path);

  // A later deploy at a terminal: where azine.json points, before the Apps question, the saved-Route question and the one-line Detected.
  if (place !== null && invocation.interactive && login !== null) await printLinked(invocation, new ArmClient(armDeps(invocation, login.credential), invocation.cloud), place);

  // At the root of a Project of several, a person picks the Apps, then is asked about each folder azine.json doesn't list; elsewhere such a folder is a notice.
  const { chosen, commands: changed, notices: listedNotices } = link === null ? { chosen: selection.apps, commands: new Map<string, CommandsGiven>(), notices: [] } : await settleApps(invocation, link, root, selection);

  // --access says who may visit the Apps the deploy names: at the root of several with no terminal, it names none.
  if (accessFlag !== undefined && !invocation.interactive && chosen.length > 1 && asked.names.length === 0 && !asked.all) throw appRequired(chosen, "deploy");

  // Each App's Route: a saved one detection disagrees with is the saved-Route question at a terminal, kept with a notice elsewhere, one App after another, after the Apps question.
  const routedApps: RoutedApp[] = [];
  // The Detected block drawn already, above the lockfile question.
  let detectedShown = false;
  // A first deploy's lockfile questions, by the App's folder from the root: asked among its questions.
  const lockfiles = new Map<string, string>();

  for (const chosenApp of chosen) {
    const given = changed.get(chosenApp.name) ?? {};
    // The Target asked for: the Hosted on row's pick, else --target; once chosen, the lockfile question doesn't ask it again.
    const target = given.target ?? targetFlag;
    const routed = await settleRoute(invocation, chosenApp.name, chosenApp.found, chosenApp.linked, await findEnvFiles(join(root, chosenApp.path)), given, target);
    // A Target the App can't run on, asked for or saved, is refused before anything is written.
    const refused = targetRefusal(chosenApp, routed.route);

    if (refused !== null) throw refused;

    // A package of a JS workspace is built from the workspace's root, read from the files on every deploy.
    const inWorkspace = await workspaceBuildOf(root, chosenApp.path);
    // A Yarn 1 package without a version, the App's or one it builds first, is ignored by Yarn: refused before anything is written.
    const unversioned = versionRefusal(inWorkspace);

    if (unversioned !== null) throw unversioned;

    const refuseOnTarget = (route: AppRoute) => {
      const refused = workspaceTargetRefusal(chosenApp, inWorkspace, route.target);

      if (refused !== null) throw refused;
    };

    // A deployed App sent to another Target: a new App beside it, or (No) the App kept where it is.
    const moved = await settleMove(invocation, chosenApp, routed, link, newName);

    // No: the App stays on the Target azine.json saves, with the commands it has there; the saved-Route answer stands.
    if (moved === "kept") {
      const savedTarget = chosenApp.linked?.target ?? defaultTarget;
      const commands = !targetNamed(savedTarget).runsImage ? {} : commandsFor(givenCommands(values, given), chosenApp.linked, routed.rewrite);
      const kept: SettledRoute = { ...routed, route: routeTo(routed.route, savedTarget, !routed.rewrite && chosenApp.linked?.framework !== undefined), commands };

      refuseOnTarget(kept.route);
      routedApps.push({ ...chosenApp, routed: kept, how: buildMethodOf(kept.route, kept.commands, inWorkspace), inWorkspace });
      continue;
    }

    const app = moved ?? chosenApp;

    // A first deploy asks it among its questions; a later deploy's new App on its own.
    if (link === null && target === undefined) {
      const lockfile = await lockfileToAsk(invocation, app, join(root, app.path), routed.route);

      if (lockfile !== null) lockfiles.set(app.path, lockfile);
    }

    const answered = target === undefined && link !== null ? await askedLockfileTarget(invocation, app, join(root, app.path), routed, chosen.length === 1) : { routed, shown: false };

    if (answered.shown) detectedShown = true;

    refuseOnTarget(answered.routed.route);
    routedApps.push({ ...app, routed: answered.routed, how: buildMethodOf(answered.routed.route, answered.routed.commands, inWorkspace), inWorkspace });
  }

  // --name only beside a Target change: an App this deploy moves from the Target azine.json saves.
  if (newName !== undefined && !routedApps.some((app) => app.movedFrom !== undefined)) throw nameWithoutMove();

  const functionApp = routedApps.find((app) => app.how.method === "azure");
  // A workspace's package on Functions: built on this machine into a flat folder, so where it builds matters.
  const prebuiltApp = routedApps.find((app) => app.how.method === "azure" && app.how.prebuilt !== undefined);

  // Apps all on Functions: no Environment or registry, and no image built anywhere.
  const functionsOnly = routedApps.length > 0 && routedApps.every((app) => app.how.method === "azure");

  // A Project with no Container App has no Environment or registry for these flags to shape: refused before Azure is read.
  if (functionsOnly && linkedEnvironment(place) === null) refuseContainerAppsFlags(given);

  // Function Apps alone are built on Azure: --local is refused before anything is written. Beside a Container App it places that App's image, and the Function Apps are built on Azure all the same.
  if (functionsOnly && functionApp !== undefined && prebuiltApp === undefined && flag === "local") {
    throw new AzineError("INVALID_ARGUMENTS", `--local doesn't apply to ${functionApp.name}`, { hint: `Function Apps are built on Azure. Leave out --local for ${functionApp.name}` });
  }

  // What azine detected comes before any choice: without a way to build, nothing is asked or created.
  // Railpack reads each whole folder, which takes seconds on a large one.
  // Where it builds comes first: a flag, this machine's remembered choice, the Docker found, or a question for a person. A build in Azure needs no Docker here.
  // Asked once for every App.
  const detecting = (async () => {
    const docker = await io.findDocker();
    const remembered = knownProjectId === undefined ? undefined : await rememberedBuild(io.configFolder, { projectId: knownProjectId, app: chosen[0]?.name ?? "" });
    // Only a person's remembered build in Azure is asked again when the subscription is known to run no Tasks.
    const { subscription } = answers;

    const tasksRefused =
      flag === null && remembered === "remote" && invocation.interactive && login !== null && subscription !== undefined
        ? (await tasksRefusalAt(io.configFolder, new ArmClient(armDeps(invocation, login.credential), invocation.cloud), subscription)) !== null
        : false;

    // Function Apps alone are built on Azure whatever this machine has or remembers: nothing is asked.
    // A first deploy's questions may still send an App to Container Apps: where its image is built is decided, or asked, as for any Container App.
    const containerAppsBuild = decideBuild({ flag, docker, remembered, person: invocation.interactive, tasksRefused });
    // A workspace's package alone builds where an agent's image would, nothing asked: --local or --remote, else this machine's choice, else this machine when its Docker works and Azure when it doesn't.
    const prebuiltBuild = (): BuildDecision => decideBuild({ flag, docker, remembered, person: false, tasksRefused: false });
    const build: BuildDecision = functionsOnly ? (prebuiltApp === undefined ? { decided: { location: "remote", reason: "target" } } : prebuiltBuild()) : containerAppsBuild;
    const location = "decided" in build ? build.decided.location : null;
    const founds: Detected[] = [];

    try {
      // Railpack runs here only for a build here.
      // An Nx or Rush package still without its commands is prepared once they are asked: Railpack doesn't run on the workspace's root without them.
      for (const app of routedApps) founds.push(await detectBuild(join(root, app.path), io, missingCommands(app.workspace, app.routed.route, app.routed.commands).length > 0 ? null : location, app.how));
    } catch (error) {
      await Promise.all(founds.map((found) => found.dispose()));

      throw error;
    }

    return { docker, build, containerAppsBuild, founds, remembered };
  })();

  const { docker, build, containerAppsBuild, founds, remembered } = invocation.interactive ? await whileWorking(io, "Working out how to build this folder…", detecting) : await detecting;
  const location = "decided" in build ? build.decided.location : null;

  // A choice to build on this machine, remembered for a Function App, is left as it is and not used: a line at a terminal, a notice otherwise, both in the same words.
  const localBuildIgnored = functionsOnly && prebuiltApp === undefined && remembered === "local" ? functionApp : undefined;
  const localBuildIgnoredWords = localBuildIgnored === undefined ? "" : `${localBuildIgnored.name} builds on Azure: Function Apps don't use this machine's build setting`;

  if (localBuildIgnored !== undefined && invocation.interactive) io.stdout(`  ${localBuildIgnoredWords}\n`);

  const ignoredNotices: DeployNotice[] = localBuildIgnored === undefined || invocation.interactive ? [] : [{ kind: "local-build-ignored", app: localBuildIgnored.name, message: localBuildIgnoredWords }];
  const notices: DeployNotice[] = [...(stageNotice === null ? [] : [stageNotice]), ...(firstFound?.libraries ?? []).map((library) => librarySkippedNotice(library)), ...listedNotices, ...ignoredNotices];

  try {
    const envs = await envFilesOf(io.cwd, root, chosen, envChoice, named);

    const apps = routedApps.map((app, index): DeployApp => {
      const folder = join(root, app.path);
      const found = founds[index];

      if (found === undefined) throw new AzineError("INTERNAL_ERROR", `No build was worked out for ${app.name}`);

      // Railpack's plan here, once for each set of commands: those detection ran with have one already when the build was placed here from the start.
      const preparedHere = new Map<string, Promise<void>>();

      if (found.recipe.method === "railpack" && found.recipe.planFile !== null) preparedHere.set(JSON.stringify(found.recipe.commands), Promise.resolve());

      return {
        detected: { app: app.name, docker, location, recipe: found.recipe, route: app.routed.route, ...(app.path !== "." && { path: app.path }) },
        folder,
        env: envs[index] ?? { choice: null, found: { read: [], local: null, examples: [] }, folder, from: app.path, files: null, cwd: io.cwd },
        linked: app.linked,
        web: app.web,
        workspace: app.workspace,
        inWorkspace: app.inWorkspace,
        ...(app.movedFrom !== undefined && { movedFrom: app.movedFrom }),
        routed: { ...app.routed, entry: app.linked === undefined ? null : appEntry(app.linked, app.routed.route, app.routed.commands, app.routed.rewrite) },
        // A Railpack App the question places on this machine: Railpack runs once, after the answer and before Azure is read, so DETECT_NONE still comes before anything is created.
        // With the commands "Change…" set, when it set some; a workspace's package from its root with azine's commands for the rest.
        recipeHere: (commands) => {
          const how = buildMethodOf(app.routed.route, commands, app.inWorkspace);

          if (found.recipe.method !== "railpack" || how.method !== "railpack") return Promise.resolve();

          const key = JSON.stringify(how.commands);
          const known = preparedHere.get(key) ?? detectBuild(folder, io, "local", how).then((here) => here.dispose());

          preparedHere.set(key, known);

          return known;
        },
      };
    });

    const [first] = apps;

    if (first === undefined) throw detectNone();

    // The Apps ticked alone, each with the commands "Change…" left it with.
    const recipeHere = async (picked?: AppsPicked) => {
      for (const app of apps) {
        const path = app.detected.path ?? ".";

        if (picked?.ticked === undefined || picked.ticked.includes(path)) await app.recipeHere(picked?.changes?.[path]?.commands ?? { ...app.routed.commands, ...picked?.packageCommands?.[path] });
      }
    };

    // In CI, the pull request's comment: a Preview's Apps 🔄 before the Plan (a Preview carries no jobs), the Production row once the merge's deploy ends.
    const comment = stage.kind === "preview" ? await PrComment.forPullRequest(invocation, stage.branch) : PrComment.forProduction(invocation);
    const commented = apps.flatMap((app) => (stage.kind === "preview" && isJob(app.linked) ? [] : [app.detected.app]));

    if (stage.kind === "preview") await comment?.deploying(commented);

    try {
      return await planAndApply(invocation, { link, stage, previewGroup, functionsOnly, root, answers, network, networkFlags, regionFlag, linkedRegion, projectIdFlag, build, containerAppsBuild, lockfiles, recipeHere, appsKept: { ticked: null, changes: {}, at: 0 }, login, loginChoice, detected: { ...first.detected, ...(libraries.length > 0 && { libraries }) }, detectedShown, apps, env: first.env, log: new DeployLog(invocation), continues, notices, accessFlag, comment, ciBump });
    } catch (error) {
      if (comment !== null) {
        await (stage.kind === "preview" ? comment.deployFailed(commented, error instanceof AzineError ? endedApps.safeParse(error.details?.["apps"]).data : undefined) : comment.production(null));

        // The error is what the run prints; a comment GitHub refused is said beside it.
        if (comment.failed !== null) io.stderr(`! ${comment.failed.message}\n`);
      }

      throw error;
    }
  } finally {
    await Promise.all(founds.map((found) => found.dispose()));
  }
}

/**
 * When the Project's deploy already runs on this machine: an agent gets
 * `DEPLOY_IN_PROGRESS`; a person watches it (returns the exit status) or
 * cancels it and goes on (returns null). Null too when none runs.
 */
async function oneAtATime(invocation: Invocation, projectId: string): Promise<number | null> {
  const { io } = invocation;
  // An env command runs in the foreground for a minute at most: nothing to watch or cancel from here.
  const holder = await envCommandRunning(io, projectId);

  if (holder !== null) throw envCommandInProgress(holder, "deploy", (await readLink(io.cwd, io))?.apps[0]?.name ?? "the App");

  const running = await runningDeploy(io, projectId);

  if (running === null) return null;

  if (!invocation.interactive) throw inProgress(running, "deploy");

  const step = runningStep(running) ?? "starting";
  const answer = await askAboutRunning(invocation, { operation: running.operation, app: running.app, step, started: ago(running.startedAt, io.clock.now()) });

  if (answer === "watch") return followAtTerminal(invocation, running);

  const ending = await cancelDeploy(io, running.deployId);
  const after = await readDeploy(io, running.deployId);

  if (ending.kind === "cancelled" && after !== null) {
    const next = after.operation === "destroy" ? "What it deleted is gone; this deploy plans from what is left." : "What it made is kept, and this deploy reuses it.";

    printCancelledDeploy(io, { operation: after.operation, step: stoppedStep(after), log: homeRelative(logFileOf(io.configFolder, running.deployId), io.env), next });
  }

  return null;
}

/**
 * `--project-id`: the Project ID CONFIRM_REQUIRED showed, for a `--yes`
 * run where machine.json doesn't remember it. It must be a UUID and agree
 * with azine.json.
 */
function projectIdOf(invocation: Invocation, link: Link | null): string | undefined {
  const value = stringValue(invocation.values, "project-id");

  if (value === undefined) return undefined;

  if (!isGuid(value)) {
    throw new AzineError("INVALID_ARGUMENTS", `--project-id ${value} is not a Project ID, which is a UUID`, {
      hint: "run azine deploy again with --project-id set to details.projectId from CONFIRM_REQUIRED, or without it",
    });
  }

  if (link !== null && link.projectId.toLowerCase() !== value.toLowerCase()) {
    throw new AzineError("INVALID_ARGUMENTS", `This folder is linked to Project ${link.projectId} in azine.json; --project-id ${value} names another`, {
      hint: "run azine deploy again without --project-id; azine.json already names the Project",
    });
  }

  return value.toLowerCase();
}

/**
 * The location `--local` or `--remote` chooses for this deploy; null for
 * neither. Both together are `INVALID_ARGUMENTS`.
 */
function buildFlagOf(invocation: Invocation): BuildLocation | null {
  const local = invocation.values.local === true;
  const remote = invocation.values.remote === true;

  if (local && remote) {
    throw new AzineError("INVALID_ARGUMENTS", "--local and --remote each choose where this deploy builds the image; give one of them", {
      hint: "run azine deploy again with --local to build on this machine's Docker, --remote to build in Azure, or without either flag",
    });
  }

  return local ? "local" : remote ? "remote" : null;
}
