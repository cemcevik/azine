import { printJson } from "./json-print.ts";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

import { ArmClient, AzineError, applyCi, applyCiPlan, applyHolder, ciRightsNeeded, asksPreviewAccess, asksPreviewRegistration, checkCiDeployed, checkCiPlanRights, ciGroupRights, ciIdentityName, ciWorkflowPath, defaultRunner, envScopes, environmentWildcard, graphClient, keyScopesFor, linkedPreviewGroup, missingRights, needsLogin, plain, planCi, planPreviewsEnv, previewGroupState, productionOnlyKeyNames, previewRegistrationsWanted, previewsRegistrationName, projectOf, readCi, readSignIn, registrationName, registryPushUnscoped, registryWidePushIn, runnerLabelProblem, signInModes } from "@azine/engine";

import { commandHelp } from "./help.ts";
import { commands } from "./commands.ts";
import { loginFlags } from "./commands/shared.ts";
import { armDeps, githubClient } from "./deps.ts";
import { describeEnvelope, envelopeFor, exitCodeFor, toAzineError } from "./envelope.ts";
import { writeAtomically } from "./files.ts";
import { stringValue } from "./flag-values.ts";
import { currentBranch, remoteRepository, repositoryRoot } from "./git.ts";
import { githubLogin, githubLoginFound, githubLoginFrom, githubOkQuestion, githubSources, isGitHubSource, loginHint, rememberedGithubLogin } from "./github-login.ts";
import { deployedAppOf, findLink, groupIdAt, writeLink } from "./link.ts";
import { previewGroupOf } from "./deploy.ts";
import { LogFeed } from "./deploy-log.ts";
import { whileReadingPlan } from "./deploy-screens.tsx";
import { loginForSubscription } from "./login/project.ts";
import { loginWriter } from "./login/token.ts";
import { askPreviewsKeys, githubActionsLine, previewsLine, printCiDone, printCiPlan, printCiSection, printCiUpdated, printWorkflowDiff, registryWidePushWhy, registryWidePushWords, roleDelayMessage, workflowNotCommitted } from "./ci-init-screens.tsx";
import { lineDiff, diffText } from "./text-diff.ts";
import { askNoByDefault, choose, confirmNoByDefault } from "./tui/questions.tsx";
import { Cancelled, printCancelled, whileWorking } from "./tui/look.tsx";
import { planLabelWidth } from "./tui/kinds.ts";
import { azineVersion } from "./version.ts";
import { askSignIn, signInChoices } from "./ci-sign-in-question.tsx";
import { previewAccessApps, previewAccessFlag, previewAccessLine, previewAccessOptions, previewAccessTitle, previewRegistrationFlag, previewRegistrationLine, previewRegistrationOptions, previewRegistrationTitle, previewRegistrationsOf, previewRegistrationsToMake, settlePreviewSide, withBrought } from "./preview-access.tsx";
import { clientIdPrompt } from "./deploy-logins.tsx";
import { previewRegistrationsStep } from "./ci-preview-registrations.ts";

import type { Access, AppEntry, CiIdentityIds, CiInput, CiProduction, CiPlan, CiPlanItem, CiRead, CiReading, CiSetup, GitHubRepository, GraphClient, HeldWrite, Link, PreviewAccessApp, PreviewRegistration, SignInRead, Tenant } from "@azine/engine";
import type { Option } from "./tui/choose.tsx";
import type { Prompt, Question } from "./tui/questions.tsx";
import type { CiSection, WorkflowOutcome } from "./ci-init-screens.tsx";
import type { Login } from "./login/logins.ts";
import type { GitHubLogin } from "./github-login.ts";
import type { Invocation } from "./cli.ts";
import type { GitHubRemote } from "./git.ts";

// `azine ci` and `azine ci init`: the Project deployed, its GitHub
// repository found, then the CI identities, the CI role, their assignments
// and trust rules after a rights check, the Plan and one confirm, and the
// workflow file the engine writes, its diff asked about before it replaces
// one there.

/** azine.json's `ci.signIn`: how Previews sign in. */
type SignIn = NonNullable<NonNullable<Link["ci"]>["signIn"]>;

/** azine.json's `ci.previews`: whether CI deploys Previews. */
type CiPreviews = NonNullable<NonNullable<Link["ci"]>["previews"]>;

/** `ci init --json`'s `identities`: production's CI identity, and the Previews' when it was set up. */
type CiIdentitiesJson = { production: CiIdentityIds | undefined; preview?: CiIdentityIds };

/** `azine ci`: its subcommands. */
export async function ci(invocation: Invocation): Promise<void> {
  if (invocation.json) throw new AzineError("INVALID_ARGUMENTS", "azine ci needs a subcommand: init or update", { hint: "run azine ci init --json --github-login gh" });

  invocation.io.stdout(commandHelp(commands.ci));
}

/** `azine ci init`: once production is on Azure, finds the Project's GitHub repository and sets CI up for it on Azure. */
export async function ciInit(invocation: Invocation): Promise<void> {
  await setUpCi(invocation, "ci init");
}

/**
 * `azine ci update`: run by a group Owner, `ci init` on a
 * Project CI is set up for, keeping azine.json's saved choices: the CI
 * role's actions brought to this version's list, and whatever was deleted
 * made again (CI identities, trust rules, assignments, the workflow file).
 * A Project whose azine.json has no `ci` is CI_NOT_SET_UP, before any read
 * of Azure.
 */
export async function ciUpdate(invocation: Invocation): Promise<void> {
  await setUpCi(invocation, "ci update");
}

/**
 * A first deploy's `ci init` after its deploy: the
 * deploy's login, so no second sign-in line, and the CI rows its Plan
 * showed before its one question. The same rows are applied with no
 * question; others (something changed while the deploy ran) are shown
 * under the `CI` heading and asked about.
 */
export type CiFromDeploy = { login: Login; shown: readonly CiPlanItem[] };

/** `ci init` and `ci update`: `key` is the one run, its key in the definitions and in its JSON output; `answered`, what a first deploy asked up front. */
async function setUpCi(invocation: Invocation, key: "ci init" | "ci update", answered?: CiAnswers, deploy?: CiFromDeploy): Promise<void> {
  const { io } = invocation;
  // The command as messages name it.
  const command = `azine ${key}` as const;
  const found = await findLink(io.cwd, io);

  if (found === null) throw new AzineError("NOT_LINKED", `No azine.json in this folder: ${command} sets up CI for the Project a folder is linked to`);

  const run = await planCiRun(invocation, command, { link: found.link, root: found.root, answered, login: deploy?.login });
  const { plan, holder, changes, planned, existing, groups } = run;
  // After a deploy whose Plan showed these rows: applied with no second Plan or question.
  const asShown = deploy !== undefined && sameCiRows(plan.items, deploy.shown);

  if (invocation.interactive && deploy === undefined) printCiPlan(io, reading(run).setup, plan, run.repository.defaultBranch, holder, reading(run).registryWidePush);

  // Rows the deploy's Plan didn't show: shown now under its heading, and asked about.
  if (invocation.interactive && deploy !== undefined && !asShown) printCiSection(io, ciSectionOf(run), planLabelWidth);

  // A first deploy's yes to "Set up GitHub Actions?" is the OK, for the rows its Plan showed.
  if (changes && invocation.values.yes !== true && (answered === undefined || (deploy !== undefined && !asShown))) {
    if (!invocation.interactive) {
      throw new AzineError("CONFIRM_REQUIRED", `${command} makes the CI identities, the CI role and their assignments in ${groups.join(" and ")}; it goes ahead only with --yes`, {
        hint: commands[key].errors.CONFIRM_REQUIRED,
        // The holder's rows and the keys whose values it gets, never the values.
        details: { plan, ...(holder.items.length > 0 && { envHolder: { items: holder.items, keys: Object.fromEntries(heldKeys(holder.set)) } }) },
      });
    }

    await confirmNoByDefault(io, "Apply?", new Cancelled("Aborted.", "Nothing was changed."));
  }

  // Off a terminal with nothing to change on Azure, a file that differs is replaced only with --yes.
  if (!changes && invocation.values.yes !== true && !invocation.interactive && existing !== null && planned.workflow !== null && existing !== planned.workflow) {
    throw new AzineError("CONFIRM_REQUIRED", `${command} replaces ${ciWorkflowPath}, which differs from the one azine writes; it goes ahead only with --yes`, {
      hint: commands[key].errors.CONFIRM_REQUIRED,
      details: { plan, diff: diffText(lineDiff(existing, planned.workflow)) },
    });
  }

  // A deploy's CI writes take a while after its outcome: a turning line meanwhile.
  const writing = applyCiRun(invocation, command, run);
  const done = invocation.interactive && deploy !== undefined ? await whileWorking(io, "Setting up GitHub Actions…", writing) : await writing;
  const { applied, outcome, notices } = done;

  if (invocation.json) {
    const { ids } = applied;
    const identities: CiIdentitiesJson = { production: ids.production };

    if (ids.preview !== undefined) identities.preview = ids.preview;

    const workflow = { path: ciWorkflowPath, written: outcome === "written" };
    const { role } = reading(run).setup;

    printJson(io, key, { ok: true, repository: run.repositoryIds, identities, role: { id: role.id, name: role.name }, workflow, notices });
  } else if (invocation.interactive) printCiDone(io, applied.azureChanged, outcome, ciWorkflowPath, applied.signInNotices, done.otherChanges);
}

/** The reading a CI run planned from. */
function reading(run: CiRun): CiReading {
  return run.planned.reading;
}

/**
 * Whether a Plan's rows are those a deploy's CI section showed: the same
 * kinds, actions and names, whatever their order. Rows kept, the
 * Preview group, which the deploy may have made since, and the wildcard
 * line's redirect URI, known once the deploy made the Environment and
 * shown before it by the Sign-in row, don't count.
 */
function sameCiRows(rows: readonly CiPlanItem[], shown: readonly CiPlanItem[]): boolean {
  const counted = (item: CiPlanItem) => item.action !== "keep" && item.kind !== "preview-group" && item.kind !== "redirect-uri";
  const keys = (items: readonly CiPlanItem[]) => items.flatMap((item) => (counted(item) ? [`${item.kind}|${item.action}|${item.name}`] : [])).toSorted();

  return keys(rows).join("\n") === keys(shown).join("\n");
}

/** Where a CI run starts: the Project, a first deploy's answers, and the login a deploy signed in with; `projected` before that deploy, its sign-in reading as its questions read it. */
type CiRunAt = { link: Link; root: string; answered?: CiAnswers | undefined; login?: Login | undefined; projected?: { signIn: CiSignInReading | null } };

/** Everything `ci init` read and planned before its question, which its writes go on from. */
type CiRun = Awaited<ReturnType<typeof planCiRun>>;

/**
 * `ci init`'s reads and Plan, up to its question: the flags, the login,
 * the Project deployed, its GitHub repository, the choices, the reads,
 * the Plan and the rights for it. `projected`, before a
 * first deploy: nothing of CI's or production's read but the Preview
 * group, and no rights check or env holder, which the run after the
 * deploy does.
 */
async function planCiRun(invocation: Invocation, command: "azine ci init" | "azine ci update", at: CiRunAt) {
  const { io, values } = invocation;
  const { link, root, answered, projected } = at;
  const named = stringValue(values, "github-login");

  if (named !== undefined && !isGitHubSource(named)) {
    throw new AzineError("INVALID_ARGUMENTS", `--github-login takes gh or env, not ${plain(named)}`, { hint: `run ${command} --github-login gh, or --github-login env for GH_TOKEN or GITHUB_TOKEN` });
  }

  const runner = stringValue(values, "runner") ?? link.ci?.runner ?? defaultRunner;
  const runnerProblem = runnerLabelProblem(runner);

  if (runnerProblem !== null) {
    throw new AzineError("INVALID_ARGUMENTS", `--runner takes ${runnerProblem}, not ${plain(runner)}`, { hint: `run ${command} --runner ubuntu-latest, or the label of your own runners such as --runner self-hosted` });
  }

  const production = link.stages.production;
  const previewsSaid = previewsOf(stringValue(values, "previews"), link.ci?.previews, command);
  // Checked before any read: the mode is settled once the repository is read.
  signInOf(stringValue(values, "sign-in"), link, previewsSaid, command);
  const previewNamed = { access: answered?.previewAccess ?? previewAccessFlag(invocation, command), registration: answered?.previewRegistration ?? previewRegistrationFlag(invocation, command) };
  const previewGroupNamed = previewGroupOf(invocation, link, command);

  if (command === "azine ci update" && link.ci === undefined) {
    throw new AzineError("CI_NOT_SET_UP", `${plain(link.name)} has no CI to update: azine.json names no repository CI deploys from; nothing was read or written`, {
      hint: "run azine ci init to set CI up",
    });
  }

  // CI deploys to a Project a person deployed first, never its first deploy: the engine reads it from Azure. A deploy's own login goes on.
  const login = at.login ?? (await loginForSubscription(invocation, projectOf(link), production.subscription));
  // The engine's entries followed, so the rights check's wait for a grant shows.
  const deps = armDeps(invocation, login.credential);
  const log = new LogFeed(deps.logger, io.clock);
  const arm = new ArmClient({ ...deps, logger: log.logger }, invocation.cloud);
  const ports = { arm, graph: graphClient(deps, invocation.cloud) };

  // Before the first deploy, nothing is deployed yet: it is, by the time the run after it checks.
  if (projected === undefined) await checkCiDeployed(arm, { name: link.name, production, apps: link.apps });

  const remote = await githubRemote(root, io.env, command);
  const github = answered === undefined ? await githubLogin(invocation, named) : answered.github;
  const client = githubClient(invocation, github?.token ?? null);
  const repository = await client.repository(remote.owner, remote.name);

  if (repository === null && github === null) {
    throw new AzineError("GITHUB_LOGIN_REQUIRED", `GitHub shows no repository ${plain(remote.owner)}/${plain(remote.name)} without a login: it is private, or not there; nothing was written`, {
      hint: loginHint,
      details: { remote: remote.url },
    });
  }

  if (repository === null) {
    throw new AzineError("GITHUB_REPO_NOT_FOUND", `GitHub shows the login from ${github?.shown ?? "gh"} no repository ${plain(remote.owner)}/${plain(remote.name)}; nothing was written`, {
      hint: `check that git remote ${remote.remote} names the repository, and that the login from ${github?.shown ?? "gh"} can read it, then run ${command} again`,
      details: { remote: remote.url },
    });
  }

  const repositoryIds = { owner: repository.owner, ownerId: repository.ownerId, name: repository.name, id: repository.id };

  // A deploy's Plan names the repository in its CI heading.
  if (invocation.interactive && at.login === undefined) io.stdout(`  Repository   ${plain(repository.owner)}/${plain(repository.name)}  (from git remote ${plain(remote.remote)})\n`);

  // Whether CI makes Previews: a first deploy's answer, else asked by ci init at a terminal when neither --previews nor azine.json says; ci update keeps the saved value.
  // The Previews' side: the Preview group azine.json links, else `--preview-group`, else `<group>-preview`; none with `previews: off`.
  const previews = linkedPreviewGroup(link.stages.preview === undefined && previewGroupNamed !== undefined ? { ...link, stages: { ...link.stages, preview: { resourceGroup: previewGroupNamed } } } : link);
  const asksPreviews = answered === undefined && command === "azine ci init" && invocation.interactive && stringValue(values, "previews") === undefined && link.ci?.previews === undefined;
  // Push and delete on a whole registry for the Previews' CI identity: accepted by the flag, or by a run before this one. Read here, where
  // Previews may be on and it isn't, for the question's Yes and to refuse ahead of the run's other questions; `readCi` refuses for every caller.
  const accepted = values["accept-registry-wide-push"] === true || link.ci?.registryWidePush === "accepted";
  const widePush = answered === undefined && !accepted && (asksPreviews || previewsSaid === "pull-request") ? await registryWidePushIn(arm, production) : null;
  // Yes greyed out where the Preview group is missing and this login may not make it, or where a pull request's run could push to the whole registry.
  const previewsMode = answered?.previews ?? (asksPreviews ? await askPreviews(io, new Cancelled("Cancelled.", "Nothing was changed."), (await previewsRefusal(arm, previews)) ?? (widePush === null ? null : registryWidePushWhy(widePush, "ci init"))) : previewsSaid);

  if (previewsMode === "pull-request" && widePush !== null) throw registryPushUnscoped(widePush, command === "azine ci init" ? "init" : "update");

  // Previews turning on: which of each App's production keys they get, asked per App at a terminal; every key off one, said by a notice. A first deploy's grid asked it already.
  const turnsOn = answered === undefined && previewsMode === "pull-request" && link.ci?.previews !== "pull-request";
  const offered = turnsOn ? previewsCandidates(link) : [];
  const chosen = invocation.interactive ? await askEachApp(io, offered) : offered;
  // Who may open the Previews, after the keys: a first deploy's answers, else asked here; the registrations azine.json has no client ID for are made after the confirm.
  const settledSide = await settlePreviewSide(invocation, ports.graph, { ...link, ci: { ...link.ci, provider: "github", repository: repositoryIds, previews: previewsMode } }, previewNamed, answered === undefined && invocation.interactive);
  // A first deploy's client ID for the registration the Previews need, given in its questions where the login may not create one.
  const sided = answered?.previewBrought === undefined ? settledSide : withBrought(settledSide, answered.previewBrought.key, answered.previewBrought.clientId);
  const registrations = previewRegistrationsStep(link, sided);
  const signIn = signInOf(stringValue(values, "sign-in"), sided, previewsMode, command);

  const ciInput = (from: Link): CiInput => ({
    projectId: link.projectId,
    production,
    previewGroup: previewsMode === "off" ? null : { subscription: previews.subscription, name: previews.name },
    repository: { ...repositoryIds, defaultBranch: repository.defaultBranch },
    signsIn: signIn !== undefined,
    // Previews going off on a setup that had them: their CI identity and grants go; a run already off reads nothing more.
    previewsOff: previewsMode === "off" && link.ci !== undefined && link.ci.previews !== "off" ? { group: previews.name, grant: link.ci.signIn === "per-preview" } : null,
    registrations: loginRegistrations(from),
    made: previewRegistrationsToMake(from).map((entry) => ({ name: entry.name, apps: entry.apps })),
    tenantFallback: login.tenants[0],
    registryWidePush: { accepted, run: command === "azine ci init" ? "init" : "update" },
  });

  const read = await readCi(ports, ciInput(sided), projected === undefined ? {} : { projected });

  // The workflow at the repository's root; azine runs in the Project's folder of it.
  const top = await repositoryRoot(root, io.env);
  const projectFolder = await realpath(root);
  const folder = top === null ? "" : relative(top, projectFolder).split(sep).join("/");
  const workflowFile = join(top ?? projectFolder, ciWorkflowPath);
  const existing = await readFile(workflowFile, "utf8").catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : Promise.reject(error)));

  // How Previews sign in: asked at a terminal when neither --sign-in nor azine.json says.
  const ask = invocation.interactive && stringValue(values, "sign-in") === undefined && link.ci?.signIn === undefined;
  const signInRead = read.signIn;
  const asksNow = answered === undefined && ask && signInRead !== null && signInRead.read.registrations.length > 0;
  // Previews with a login of their own follow up with the wildcard line or each Preview's URI; "production only" is dropped.
  const ownLogin = asksPreviewAccess(previewAccessApps(sided)) && needsLogin(sided.ci?.previewAccess ?? "public");
  const mode = asksNow ? await askSignIn(io, signInRead.read, signInRead.line, signInRead.identity, signInRead.apps, !ownLogin) : (answered?.signIn ?? signIn);
  const choices = { signIn: mode, savedSignIn: link.ci?.signIn, workflow: { existing, runner, folder, version: azineVersion } };

  const planned = planCi(read, choices);
  const { groups } = planned;

  // The Previews' registrations made, deleted or shared with production, on rows of their own after CI's.
  const plan = { items: [...planned.plan.items, ...registrations.rows] };
  const hint = `ask whoever owns ${planned.owned.join(" and ")} for Owner there (or a role with the actions in details.needed), then run ${command} again`;

  // Rights before any write; before a first deploy, the CI offer read them at its question.
  if (projected === undefined) await whileReadingPlan(invocation, log, checkCiPlanRights(arm, planned, hint));

  // The env holder made or written with production's values for the keys Previews get, as rows of this Plan.
  const groupId = groupIdAt(production);
  const asked = chosen.map((entry) => ({ target: deployedAppOf(entry.app, groupId), keys: entry.keys }));
  const holder = await whileReadingPlan(invocation, log, planPreviewsEnv(arm, { subscription: previews.subscription, projectId: link.projectId, region: production.region, previewGroup: previews.name, environment: production.environment ?? null }, asked));
  const changes = planned.changesAzure || registrations.changes || holder.set.length > 0;

  return { link, root, login, arm, ports, ciInput, projected: projected !== undefined, repository, repositoryIds, previewsMode, registrations, choices, planned, plan, groups, holder, changes, existing, workflowFile, runner };
}

/**
 * `ci init`'s writes once its Plan stands confirmed: the Previews'
 * registrations, CI on Azure, the env holder, azine.json, the workflow
 * file; what they did, for the summary or `--json`.
 */
async function applyCiRun(invocation: Invocation, command: "azine ci init" | "azine ci update", run: CiRun) {
  const { io } = invocation;
  const { link, root, login, arm, ports, ciInput, registrations, choices, planned, holder, previewsMode, repositoryIds, runner, existing, workflowFile, projected } = run;
  const production = link.stages.production;

  if (projected) throw new AzineError("INTERNAL_ERROR", "A CI Plan read before the deploy is applied once read again after it");

  // The Previews' registrations before the CI writes: once made, the Plan is read again so the sign-in rows name them by client ID.
  const { link: done, made: registrationsMade } = await registrations.apply(ports.graph, reading(run).tenantId);
  const final = !registrationsMade ? planned : planCi(await readCi(ports, ciInput(done)), choices);
  const applied = await applyCi(ports, final);

  // After the Preview group CI's Plan made.
  if (holder.set.length > 0) {
    await applyHolder(arm, { items: holder.items, region: production.region, now: io.clock.now(), inEnvironment: production.environment ?? null }, { set: holder.set, by: await loginWriter(invocation.cloud, login.credential) }, untracked);
  }

  const held = heldKeys(holder.set);
  // The whole registry the Previews' CI identity may now push to and delete from, as accepted.
  const widePush = final.reading.registryWidePush;

  // azine.json after the writes, so a refused or cancelled run leaves it as it was (decided during the run, 5).
  // The Preview group as a Preview deploy links it once made or found (`existing` when someone else made it), so deploys and destroy find it.
  const made = applied.previewGroup;
  const previewStage = made === null || link.stages.preview !== undefined ? link.stages.preview : { resourceGroup: made.name, ...(made.existing && { existing: ["resourceGroup" as const] }) };

  await writeLink(root, {
    ...done,
    // The keys whose values went to the holder take the Preview scope.
    apps: done.apps.map((app) => withPreviewScope(app, held.get(app.name) ?? [])),
    stages: { ...link.stages, ...(previewStage !== undefined && { preview: previewStage }) },
    // With Previews off nothing signs in on a Preview: `signIn` goes. The repository keeps what this azine doesn't know of it.
    // `registryWidePush` only while the Previews' CI identity has it: so the repository shows it, and a later run doesn't refuse.
    ci: { ...withoutChoices(done.ci), provider: "github", repository: { ...done.ci?.repository, ...repositoryIds }, previews: previewsMode, ...(applied.signIn !== undefined && { signIn: applied.signIn }), runner, ...(widePush !== null && { registryWidePush: "accepted" as const }) },
  }, io.formats);

  const outcome = await placeWorkflow(invocation, workflowFile, existing, applied.workflow);

  const notices = [
    ...(applied.azureChanged ? [{ kind: "role-delay", message: roleDelayMessage }] : []),
    ...(outcome === "written" ? [{ kind: "workflow-not-committed", message: workflowNotCommitted(ciWorkflowPath) }] : []),
    ...applied.signInNotices,
    ...(widePush === null ? [] : [{ kind: "registry-wide-push", message: `${registryWidePushWords(widePush)}.`, registry: widePush }]),
    // Off a terminal every key went to Previews: said, with the command that takes one off.
    ...(invocation.interactive ? [] : previewsEnvNotices(held, link.apps.length > 1)),
  ];

  return { applied, outcome, notices, otherChanges: registrations.changes || holder.set.length > 0 };
}

/**
 * A first deploy's CI section: `ci init`'s Plan read
 * before the deploy, for the Project as the deploy will link it, at the
 * answers its questions gave, shown under the deploy's rows.
 */
export async function plannedCiSection(invocation: Invocation, at: { link: Link; root: string; answered: CiAnswers; login: Login }): Promise<CiSection> {
  const run = await planCiRun(ciInvocation(invocation), "azine ci init", { link: at.link, root: at.root, answered: at.answered, login: at.login, projected: { signIn: at.answered.signInRead ?? null } });

  return ciSectionOf(run);
}

/** A CI run's Plan as the deploy's `CI` section draws it. */
function ciSectionOf(run: CiRun): CiSection {
  const widePush = reading(run).registryWidePush;

  return { repository: `${run.repository.owner}/${run.repository.name}`, previews: run.previewsMode === "pull-request", setup: reading(run).setup, items: run.plan.items, holder: run.holder, branch: run.repository.defaultBranch, ...(widePush !== null && { registryWidePush: widePush }) };
}


/** One App's keys on production its Previews may get, as Previews turn on. */
type PreviewsCandidate = { app: AppEntry; keys: string[] };

/**
 * Each App's keys Previews may get as they turn on: those
 * azine.json has on production and not for Preview, of an App that runs in
 * Previews (a job runs in none).
 */
function previewsCandidates(link: Link): PreviewsCandidate[] {
  return link.apps.flatMap((app) => {
    if (!keyScopesFor(app).includes("preview")) return [];

    const keys = productionOnlyKeyNames(app.env);

    return keys.length === 0 ? [] : [{ app, keys }];
  });
}

/** The keys Previews get, asked App by App at a terminal; an App's name shown where there are several. */
async function askEachApp(io: Invocation["io"], offered: PreviewsCandidate[]): Promise<PreviewsCandidate[]> {
  const chosen: PreviewsCandidate[] = [];

  for (const entry of offered) chosen.push({ app: entry.app, keys: await askPreviewsKeys(io, entry.keys, offered.length > 1 ? entry.app.name : null) });

  return chosen;
}


/** The keys written to the holder, by App. */
function heldKeys(set: readonly HeldWrite[]): Map<string, string[]> {
  const keys = new Map<string, string[]>();

  for (const value of set) keys.set(value.app, [...(keys.get(value.app) ?? []), value.name]);

  return keys;
}

/** The App with `keys` ticked for Preview in azine.json. */
function withPreviewScope(app: AppEntry, keys: readonly string[]): AppEntry {
  if (keys.length === 0 || app.env === undefined) return app;

  return { ...app, env: Object.fromEntries(Object.entries(app.env).map(([name, scopes]) => [name, keys.includes(name) && !scopes.includes("preview") ? envScopes.filter((scope) => scope === "preview" || scopes.includes(scope)) : scopes])) };
}

/** The `previews-env` notices off a terminal: per App, the keys its Previews got and the command that takes one off. */
function previewsEnvNotices(held: Map<string, string[]>, several: boolean): { kind: "previews-env"; message: string; command: string; app: string; keys: string[] }[] {
  return [...held].map(([app, keys]) => {
    const command = `azine env rm <KEY> --preview${several ? ` --app ${app}` : ""}`;

    return { kind: "previews-env", message: `${several ? `${app}'s Previews` : "Previews"} get production's ${keys.join(", ")}; take a key off them with ${command}`, command, app, keys };
  });
}

/** Runs a holder step every time, tracking nothing: `ci init` applies the holder once, so no step can have run before. */
function untracked(_id: string, change: () => Promise<void>): Promise<void> {
  return change();
}

/**
 * Writes the workflow unless the repository holds it already; one that
 * differs is replaced at a yes to its diff at a terminal, or with --yes.
 */
async function placeWorkflow(invocation: Invocation, file: string, existing: string | null, written: string): Promise<WorkflowOutcome> {
  if (existing === written) return "same";

  if (existing !== null && invocation.values.yes !== true && invocation.interactive) {
    printWorkflowDiff(invocation.io, ciWorkflowPath, lineDiff(existing, written));

    const replace = await askNoByDefault(invocation.io, `Replace ${ciWorkflowPath}?`, new Cancelled("Aborted.", `${ciWorkflowPath} was left as it was.`));

    if (!replace) return "kept";
  }

  await mkdir(dirname(file), { recursive: true });
  await writeAtomically(file, written);

  return "written";
}

/** The `ci-offer` notice: an agent's first deploy names the command, as nothing can ask. */
export const ciOfferNotice = { kind: "ci-offer", message: "Set up GitHub Actions for this Project with azine ci init.", command: "azine ci init" } as const;

/** Whether a first deploy offers CI: the Project's folder has a git remote on github.com. */
export async function ciOffered(root: string, env: Record<string, string | undefined>): Promise<boolean> {
  return "owner" in (await remoteRepository(root, env));
}

/**
 * Why `ci init` can't be set up from `root` on this machine, as the CI
 * offer's greyed-out Yes names it, or null when it can. Checked in the order a person fixes them: a git
 * repository, its remote, the remote on github.com, a GitHub login (OK'd
 * or not: the OK is asked at a yes) unless the repository is public.
 * Reads only.
 */
async function ciRefusal(invocation: Invocation, root: string): Promise<string | null> {
  const { env } = invocation.io;

  const branch = await currentBranch(root, env);

  if ("reason" in branch && branch.reason === "no-git") return "not a git repository";

  const remote = await remoteRepository(root, env);

  if (!("owner" in remote)) return remote.reason === "no-remote" ? "no git remote" : `${plain(remote.remote)} isn't on github.com`;

  if (!(await githubLoginFound(invocation)) && (await publicRepository(invocation, root)) === null) return noGithubLogin;

  return null;
}

/** How long the CI offer waits for GitHub to show a repository without a login: it is a question on the way to a deploy. */
const publicReadMs = 3_000;

const noGithubLogin = "no GitHub login (gh auth login or GH_TOKEN)";

/**
 * The repository at `root`'s remote as GitHub shows it to anyone, or null
 * when it shows none: private, not there, or GitHub not answering within
 * `publicReadMs` (its limit on reads without a login, no network, a
 * firewall that drops the request). A login is then the way in, so the
 * offer asks for one, and never stops the deploy or holds it up.
 */
async function publicRepository(invocation: Invocation, root: string): Promise<GitHubRepository | null> {
  const remote = await remoteRepository(root, invocation.io.env);

  if (!("owner" in remote)) return null;

  const signal = AbortSignal.timeout(publicReadMs);

  return githubClient(invocation, null, signal)
    .repository(remote.owner, remote.name)
    .catch((error: Error) => {
      if (error instanceof AzineError || signal.aborted) return null;

      throw error;
    });
}

/**
 * Why `ci init`'s GitHub side would be refused with `login`, or null when
 * it wouldn't: GitHub shows the login no repository at `root`'s remote.
 * With it, the repository's default branch as GitHub names it, the one the
 * workflow deploys production on (`ciWorkflow`), where it was read.
 */
async function githubRefusal(invocation: Invocation, root: string, login: GitHubLogin): Promise<{ refused: string | null; defaultBranch?: string }> {
  const remote = await remoteRepository(root, invocation.io.env);

  if (!("owner" in remote)) return { refused: null };

  const where = `${plain(remote.owner)}/${plain(remote.name)}`;
  const client = githubClient(invocation, login.token);
  const repository = await client.repository(remote.owner, remote.name);

  if (repository === null) return { refused: `GitHub shows the login from ${login.shown} no repository ${where}` };

  return { refused: null, defaultBranch: repository.defaultBranch };
}

/** `githubRefusal` for a yes with no GitHub login: a public repository's default branch, else why the yes can't stand. */
async function withoutLogin(invocation: Invocation, root: string): Promise<{ refused: string | null; defaultBranch?: string }> {
  const repository = await publicRepository(invocation, root);

  if (repository !== null) return { refused: null, defaultBranch: repository.defaultBranch };

  return { refused: (await githubLoginFound(invocation)) ? "GitHub login not approved" : noGithubLogin };
}

/**
 * Why this login can't set CI up in `group`, or null when it can: it lacks what `ci init` writes there
 * (`ciGroupRights`), read at the group, or at its subscription while
 * `exists` is false. Rights that can't be read are let through: ci init's
 * own check before any write stays.
 */
export async function ciRightsRefusal(arm: ArmClient, group: { subscription: string; name: string; id: string }, exists: boolean): Promise<string | null> {
  const missing = await missingRights(arm, ciGroupRights(group.id, exists ? group.id : `/subscriptions/${group.subscription}`));

  return missing.length === 0 ? null : `needs Owner on ${plain(group.name)}`;
}

/** What a first deploy's person answered up front for `ci init`: the GitHub login they OK'd, whether CI deploys Previews, and how Previews sign in when it was asked; `okGiven` when the login's OK was given in these questions, remembered once the deploy is confirmed; `defaultBranch` as GitHub gave it with a remembered login, for the GitHub Actions row. */
export type CiAnswers = {
  github: GitHubLogin | null;
  previews: CiPreviews;
  signIn: SignIn | undefined;
  okGiven?: boolean;
  defaultBranch?: string;
  /** A first deploy's `--preview-access` and `--preview-registration`. */
  previewAccess?: Access | undefined;
  previewRegistration?: PreviewRegistration | undefined;
  /** The client ID the person gave for the registration the Previews need, where the login may not create one: its key as `previewRegistrationsWanted` gives it. */
  previewBrought?: { key: string; clientId: string } | undefined;
  /** What "Sign-in on Previews" was drawn from, for the CI section a first deploy's Plan shows. */
  signInRead?: CiSignInReading | undefined;
};

/** What "Who may open the Previews?" is drawn from before a first deploy: the Project's name and the client ID of its registration given in the flow, each App with its production access, the tenant, and the Graph client where the login may not create registrations (null where it may). */
export type PreviewLoginReading = { name: string; clientId: string | undefined; apps: PreviewAccessApp[]; tenant: Tenant; refused: { graph: GraphClient } | null };

/** A flow's answers that hold the CI questions': `ci` undefined where they weren't asked, null at a no. */
export type CiHeld = { ci?: CiAnswers | null };

/** A CI question passed over: the answers as they are, no line on the screen. */
function skip<T>(answers: T): Prompt<T> {
  return { auto: { answers, line: null } };
}

/** The CI answers so far: null where CI wasn't asked or got a no. */
function yesOf(answers: CiHeld): CiAnswers | null {
  return answers.ci ?? null;
}

/** What "Sign-in on Previews" is drawn from, read before the deploy: the registrations as the deploy will make or bring them, the Environment's wildcard line once it is there, the Previews' CI identity's name, and the Apps that use a login. */
export type CiSignInReading = { read: SignInRead; line: string | null; identity: string; apps: string[] };

/**
 * What the CI questions read, which the deploy knows how to place:
 * whether they are asked at all, ci init's rights in
 * production's group, the Preview group at a yes, and the sign-in
 * reading where an App uses a login (null where none does).
 */
export type CiChecks<T> = {
  offered: (answers: T) => boolean;
  azure: (answers: T) => Promise<string | null>;
  previews: (answers: T) => Promise<string | null>;
  /** Null where no App serving requests is public in production: the Previews' login is production's. */
  previewLogin: (answers: T) => Promise<PreviewLoginReading | null>;
  signIn: (answers: T) => Promise<CiSignInReading | null>;
};

const offerQuestion = "Set up GitHub Actions?";

const previewsQuestion = "Make a Preview for each pull request?";

/** The Previews question's answers: Yes (`pull-request`), greyed out with `refused` when it says why, and No (`off`). */
function previewsOptions(refused: string | null): Option<CiPreviews>[] {
  return [
    { value: "pull-request", label: "Yes", detail: "each pull request deploys to a Preview of its own, removed when it closes", ...(refused !== null && { refused }) },
    { value: "off", label: "No", detail: "CI deploys production alone" },
  ];
}

/**
 * The CI questions of a first production deploy at a terminal, in the
 * question flow before the Plan: each an ordinary question,
 * esc going back to the one before it, and a no to "Deploy to
 * production?" coming back to the last one asked.
 *
 * "Set up GitHub Actions?": No and Yes, starting on No, Yes greyed out
 * with the reason when `root` and this machine can't set CI up
 * (`ciRefusal`, then `checks.azure`, then `githubRefusal` with a login
 * already OK'd: every check before the question, never after the deploy).
 * At a yes: the GitHub login's OK for each source found when this machine
 * has none, the repository read with it once given, or without a login
 * (refused, or no OK given for a repository that isn't public: the answer
 * turns to no, with why); "Make a Preview for each pull
 * request?", Yes greyed out where `checks.previews` says why; with
 * Previews on and an App that uses a login, "Sign-in on Previews", its
 * per-preview answer only for a login that can make the grant.
 */
export function ciOfferQuestions<T extends CiHeld>(invocation: Invocation, root: string, checks: CiChecks<T>): Question<T>[] {

  const offer: Question<T> = {
    id: "ci-offer",
    reading: "Checking whether GitHub Actions can be set up…",
    async ask(answers) {
      if (!checks.offered(answers)) return skip(answers);

      const remembered = await rememberedGithubLogin(invocation);
      const local = (await ciRefusal(invocation, root)) ?? (await checks.azure(answers));
      const github = local === null && remembered !== null ? await githubRefusal(invocation, root, remembered) : null;
      const refused = local ?? github?.refused ?? null;

      return {
        choose: {
          title: offerQuestion,
          options: [
            { key: "no", label: "No", detail: "set it up later with azine ci init", answer: () => ({ answers: { ...answers, ci: null }, line: githubActionsLine(false, refused ?? undefined) }) },
            {
              key: "yes",
              label: "Yes",
              detail: "a GitHub Actions workflow deploys production on each push",
              ...(refused !== null && { refused }),
              // No row yet: the GitHub login's OK, and the repository read, settle it (`read` below draws the one row).
              answer: () => ({ answers: { ...answers, ci: { github: remembered, previews: "pull-request", signIn: undefined, ...(github?.defaultBranch !== undefined && { defaultBranch: github.defaultBranch }) } }, line: null }),
            },
          ],
          start: "no",
        },
      };
    },
  };

  // One for each source a login may come from, asked in order until one is OK'd (github-login.ts).
  const oks = githubSources.map(
    (source): Question<T> => ({
      id: `ci-github-${source}`,
      reading: "Looking for your GitHub login…",
      async ask(answers) {
        const ci = yesOf(answers);

        if (ci === null || ci.github !== null) return skip(answers);

        const login = await githubLoginFrom(invocation, source);

        if (login === null) return skip(answers);

        const question = githubOkQuestion(login);

        return {
          choose: {
            title: question,
            options: [
              // The OK never stays in the history: it folds into the GitHub Actions row `read` draws.
              { key: "yes", label: "Yes", detail: "remembered on this machine", answer: () => ({ answers: { ...answers, ci: { ...ci, github: login, okGiven: true } }, line: null }) },
              { key: "no", label: "No", detail: "a private repository needs it", answer: () => ({ answers, line: null }) },
            ],
            start: "yes",
          },
        };
      },
    }),
  );

  // The OK just given: GitHub read with it now, still before the deploy; refused, the yes turns to no with why. With no OK given, GitHub is read
  // without a login, as ci init does, and the yes stands for a public repository alone. Draws the choice's one row.
  const read: Question<T> = {
    id: "ci-github-read",
    reading: "Reading the GitHub repository…",
    async ask(answers) {
      const ci = yesOf(answers);

      if (ci === null) return skip(answers);

      const github = ci.github === null ? await withoutLogin(invocation, root) : ci.okGiven === true ? await githubRefusal(invocation, root, ci.github) : null;
      const why = github?.refused ?? null;

      return why === null ? { auto: { answers, line: githubActionsLine(true, undefined, github?.defaultBranch ?? ci.defaultBranch) } } : { auto: { answers: { ...answers, ci: null }, line: githubActionsLine(false, why) } };
    },
  };

  const previews: Question<T> = {
    id: "ci-previews",
    reading: "Reading the Preview group…",
    async ask(answers) {
      const ci = yesOf(answers);

      if (ci === null) return skip(answers);

      const refused = await checks.previews(answers);

      return {
        choose: {
          title: previewsQuestion,
          options: previewsOptions(refused).map((option) => ({
            key: option.value,
            label: option.label,
            ...(option.detail !== undefined && { detail: option.detail }),
            ...(option.refused !== undefined && { refused: option.refused }),
            answer: () => ({ answers: { ...answers, ci: { ...ci, previews: option.value } }, line: previewsLine(option.value, refused ?? undefined) }),
          })),
          start: refused === null ? "pull-request" : "off",
        },
      };
    },
  };

  return [offer, ...oks, read, previews];
}

/**
 * The questions on how Previews sign in, at a first deploy's yes to the CI
 * offer with Previews on, after the env files (the order the
 * user set, 2026-12-02: Previews, the keys they get, then their login):
 * "Who may open the Previews?" where an App serving requests is public in
 * production, unless --preview-access says; "Should production and
 * Previews share one app registration?" where an App has the same login
 * in production, unless --preview-registration says; the client ID of the
 * registration they need where the login may not create one, "People you
 * choose" greyed out; then "Sign-in on Previews" where an App's Previews
 * use a login, its "Production only" dropped where the Previews have a
 * login of their own.
 */
export function ciPreviewLoginQuestions<T extends CiHeld>(invocation: Invocation, checks: CiChecks<T>): Question<T>[] {
  const command = "azine deploy";
  const flagged = { access: previewAccessFlag(invocation, command), registration: previewRegistrationFlag(invocation, command) };
  const withCi = (answers: T, ci: CiAnswers): T => ({ ...answers, ci });

  const access: Question<T> = {
    id: "ci-preview-access",
    reading: "Reading your tenant…",
    async ask(answers) {
      const ci = yesOf(answers);

      if (ci === null || ci.previews === "off") return skip(answers);

      if (flagged.access !== undefined) return skip(withCi(answers, { ...ci, previewAccess: flagged.access }));

      const reading = await checks.previewLogin(answers);

      if (reading === null) return skip(answers);

      const refused = reading.refused === null ? null : `${plain(reading.tenant.name)} doesn't let your login create app registrations`;

      return {
        choose: {
          title: previewAccessTitle,
          options: previewAccessOptions(reading.tenant, refused).map((option) => ({
            key: option.value,
            label: option.label,
            ...(option.detail !== undefined && { detail: option.detail }),
            ...(option.refused !== undefined && { refused: option.refused }),
            answer: () => ({ answers: withCi(answers, { ...ci, previewAccess: option.value }), line: previewAccessLine(option.value, reading.tenant) }),
          })),
          start: "public",
        },
      };
    },
  };

  const registration: Question<T> = {
    id: "ci-preview-registration",
    reading: "Reading the Apps' logins…",
    async ask(answers) {
      const ci = yesOf(answers);

      if (ci === null || ci.previews === "off" || ci.previewAccess === undefined) return skip(answers);

      if (flagged.registration !== undefined) return skip(withCi(answers, { ...ci, previewRegistration: flagged.registration }));

      const reading = await checks.previewLogin(answers);

      if (reading === null || !asksPreviewRegistration(reading.apps, ci.previewAccess)) return skip(answers);

      return {
        choose: {
          title: previewRegistrationTitle,
          options: previewRegistrationOptions.map((option) => ({
            key: option.value,
            label: option.label,
            ...(option.detail !== undefined && { detail: option.detail }),
            answer: () => ({ answers: withCi(answers, { ...ci, previewRegistration: option.value }), line: previewRegistrationLine(option.value) }),
          })),
          start: "shared",
        },
      };
    },
  };

  const clientId: Question<T> = {
    id: "ci-preview-client-id",
    reading: "Reading what your login may do in Entra…",
    async ask(answers) {
      const ci = yesOf(answers);

      if (ci === null) return skip(answers);

      const { previewBrought: _given, ...rest } = ci;
      const without = withCi(answers, rest);

      if (ci.previews === "off" || ci.previewAccess === undefined || !needsLogin(ci.previewAccess)) return skip(without);

      const reading = await checks.previewLogin(answers);

      if (reading === null || reading.refused === null) return skip(without);

      const side = { previewAccess: ci.previewAccess, previewRegistration: ci.previewRegistration };
      const [missing] = previewRegistrationsWanted({ name: reading.name, clientId: reading.clientId }, reading.apps, side).filter((entry) => entry.clientId === undefined);

      if (missing === undefined) return skip(without);

      return {
        name: clientIdPrompt<T>(reading.refused.graph, reading.tenant, (given) => withCi(answers, { ...rest, previewBrought: { key: missing.key, clientId: given.clientId } }), `${plain(reading.tenant.name)} doesn't let your login create app registrations · ask your platform team for one`),
      };
    },
  };

  const signIn: Question<T> = {
    id: "ci-sign-in",
    reading: "Reading who may change the app registration…",
    async ask(answers) {
      const ci = yesOf(answers);

      if (ci === null || ci.previews === "off") return skip(answers);

      const reading = await checks.signIn(answers);

      if (reading === null) return skip(answers);

      // Previews with a login of their own follow up with the wildcard line or each Preview's URI: "Production only" is dropped.
      const ownLogin = ci.previewAccess !== undefined && needsLogin(ci.previewAccess) && (await checks.previewLogin(answers)) !== null;
      const shown = signInChoices(reading.read, reading.line, reading.identity, reading.apps, !ownLogin);

      return {
        choose: {
          title: shown.title,
          subtitle: shown.subtitle,
          options: shown.options.map((option) => ({
            key: option.value,
            label: option.label,
            ...(option.detail !== undefined && { detail: option.detail }),
            ...(option.more !== undefined && { more: option.more }),
            answer: () => ({ answers: { ...answers, ci: { ...ci, signIn: option.value, signInRead: reading } }, line: shown.answered(option.value) }),
          })),
          start: "wildcard",
        },
      };
    },
  };

  return [access, registration, clientId, signIn];
}

/**
 * The reading "Sign-in on Previews" is drawn from before a first deploy
 * for `logins`, each App that uses a login with the client ID
 * of the registration it brings (none: the deploy makes it, named as
 * `registrationName` names it, the person its owner); null where no App
 * uses a login. The Environment's wildcard line where it is there
 * already (`environmentId`); the Previews' CI identity isn't made yet.
 */
export async function ciSignInReading(
  invocation: Invocation,
  credential: Parameters<typeof armDeps>[1],
  project: { projectId: string; name: string; environmentId: string | null },
  logins: { app: string; access: "tenant" | "people"; clientId: string | undefined; separate?: boolean }[],
): Promise<CiSignInReading | null> {
  if (logins.length === 0) return null;

  const tenantApps = logins.filter((entry) => entry.access === "tenant" && entry.separate !== true);
  const shared = tenantApps.find((entry) => entry.clientId !== undefined)?.clientId;
  const brought: { clientId: string; name: string; apps: string[] }[] = [];
  const made: { name: string; apps: string[] }[] = [];

  if (tenantApps.length > 0) {
    const apps = tenantApps.map((entry) => entry.app);

    if (shared === undefined) made.push({ name: registrationName(project.name), apps });
    else brought.push({ clientId: shared, name: shared, apps });
  }

  // The Previews' own registration, separate: one for every App whose Previews sign in with it.
  const separateApps = logins.filter((entry) => entry.separate === true);
  const separateId = separateApps.find((entry) => entry.clientId !== undefined)?.clientId;

  if (separateApps.length > 0) {
    const apps = separateApps.map((entry) => entry.app);

    if (separateId === undefined) made.push({ name: previewsRegistrationName(project.name), apps });
    else brought.push({ clientId: separateId, name: separateId, apps });
  }

  for (const entry of logins.filter((login) => login.access === "people" && login.separate !== true)) {
    if (entry.clientId === undefined) made.push({ name: registrationName(project.name, entry.app), apps: [entry.app] });
    else brought.push({ clientId: entry.clientId, name: entry.clientId, apps: [entry.app] });
  }

  const deps = armDeps(invocation, credential);
  const read = await readSignIn(graphClient(deps, invocation.cloud), { registrations: brought, principalId: null, made });
  const line = await environmentWildcard(new ArmClient(deps, invocation.cloud), project.environmentId);
  const identity = await ciIdentityName(project.projectId, "preview");

  return { read, line, identity, apps: logins.map((entry) => entry.app) };
}

/**
 * Why CI can't make Previews in `group`, or null when it can: the Preview group isn't there and this login may
 * not create resource groups, as a platform team's login; or it lacks
 * what ci init writes there (`ciRightsRefusal`). Read before the deploy,
 * so a yes never ends in PREVIEW_GROUP_MISSING after it.
 */
export async function previewsRefusal(arm: ArmClient, group: { subscription: string; name: string; id: string }): Promise<string | null> {
  const state = await previewGroupState(arm, group.subscription, group.name);

  if (state === "missing") return `${plain(group.name)} missing · ask your platform team`;

  return ciRightsRefusal(arm, group, state);
}

/**
 * Why a first deploy's CI can't make Previews on production's registry, or
 * null when it can: a pull request's run would get push
 * and delete on the whole of it (`registryWidePushIn`). A first deploy has
 * no flag that accepts it: `azine ci update` does, after it.
 */
export async function registryPushRefusal(arm: ArmClient, production: CiProduction): Promise<string | null> {
  const widePush = await registryWidePushIn(arm, production);

  return widePush === null ? null : registryWidePushWhy(widePush, "deploy");
}

/**
 * Whether CI makes a Preview for each pull request (`ci.previews`): Yes (`pull-request`, where it starts) or
 * No (`off`), as `--previews` answers it. Asked at a first deploy's yes to
 * the CI offer, and by `ci init` at a terminal when neither `--previews`
 * nor azine.json says. `refused` greys Yes out with why (`previewsRefusal`),
 * starting on No. ctrl+c is `cancelled`.
 */
async function askPreviews(io: Invocation["io"], cancelled: Cancelled, refused: string | null = null): Promise<CiPreviews> {
  return choose<CiPreviews>(
    io,
    {
      title: previewsQuestion,
      options: previewsOptions(refused),
      start: refused === null ? 0 : 1,
      answered: (previews) => previewsLine(previews, refused ?? undefined),
    },
    cancelled,
  );
}

/**
 * The end of a first deploy at a terminal that offered CI: at a no, the
 * command for later; at a yes, `ci init` with the deploy's login flags and
 * the answers given up front, its Plan applied with no second question;
 * its failure is told as ci init's, the deploy done.
 */
export async function finishCiOffer(invocation: Invocation, answers: CiAnswers | null, deploy?: CiFromDeploy): Promise<number> {
  const { io } = invocation;
  const command = commands["ci init"];

  if (answers === null) {
    io.stdout("  Run azine ci init to set up GitHub Actions later.\n");

    return 0;
  }

  // ci init's part, set off from the deploy's end; under a deploy that showed its rows, the outcome follows the deploy's.
  if (deploy === undefined) io.stdout("\n");

  try {
    await setUpCi(ciInvocation(invocation), "ci init", answers, deploy);

    return 0;
  } catch (cause) {
    if (cause instanceof Cancelled) {
      printCancelled(io, cause);

      return 130;
    }

    const error = toAzineError(cause, io.env);

    io.stderr(describeEnvelope(envelopeFor(error, command), io));

    return exitCodeFor(error.code);
  }
}

/** A deploy's invocation as `ci init` runs within it: the login flags, and the Previews' login's, carried over. */
function ciInvocation(invocation: Invocation): Invocation {
  const loginNames = new Set([...loginFlags.map((flag) => flag.name), "preview-access", "preview-registration"]);
  const values = Object.fromEntries(Object.entries(invocation.values).filter(([name]) => loginNames.has(name)));

  return { ...invocation, command: commands["ci init"], positionals: [], values };
}

/**
 * Whether CI deploys Previews: `--previews`, else what
 * azine.json saved (a later run keeps it), else `pull-request`. Any other
 * value is INVALID_ARGUMENTS, before any read of Azure.
 */
function previewsOf(named: string | undefined, saved: CiPreviews | undefined, command: string): CiPreviews {
  if (named === undefined) return saved ?? "pull-request";

  if (named === "pull-request" || named === "off") return named;

  throw new AzineError("INVALID_ARGUMENTS", `--previews takes pull-request or off, not ${plain(named)}`, { hint: `run ${command} --previews pull-request (the default), or --previews off for production alone` });
}

/**
 * How Previews sign in (`ci.signIn`): `--sign-in`, else what
 * azine.json saved, else `wildcard` for a Project with Previews on whose
 * Apps use a login; none for any other, nor with Previews off, whatever
 * azine.json saved. Any other value is INVALID_ARGUMENTS,
 * before any read of Azure.
 */
function signInOf(named: string | undefined, link: Link, previews: CiPreviews, command: string): SignIn | undefined {
  if (named !== undefined) {
    const mode = signInModes.find((entry) => entry === named);

    if (mode === undefined) throw new AzineError("INVALID_ARGUMENTS", `--sign-in takes wildcard, production or per-preview, not ${plain(named)}`, { hint: `run ${command} --sign-in wildcard (the default), production, or per-preview` });

    // Previews off sign nothing in: the mode is checked, then dropped.
    return previews === "off" ? undefined : mode;
  }

  if (previews === "off") return undefined;

  if (link.ci?.signIn !== undefined) return link.ci.signIn;

  return previewRegistrationsOf(link).length > 0 ? "wildcard" : undefined;
}

/** azine.json's `ci` without `signIn`, which a run sets again where Previews sign in, and without `registryWidePush`, set again where the Previews' CI identity has it. */
function withoutChoices(ci: Link["ci"]): Omit<NonNullable<Link["ci"]>, "signIn" | "registryWidePush"> | undefined {
  if (ci === undefined) return undefined;

  const { signIn: _dropped, registryWidePush: _accepted, ...kept } = ci;

  return kept;
}

/**
 * The registrations the Project's Apps sign in with, by the client IDs
 * azine.json records: the shared one of its `tenant` Apps, and each
 * `people` App's own. A registration azine made goes
 * by the name it gave it until Graph names it.
 */
export function loginRegistrations(link: Link): { clientId: string; name: string; apps: string[] }[] {
  // Those the Previews sign in with: an App public in production signs in on its Previews where `ci.previewAccess` says.
  return previewRegistrationsOf(link).flatMap((entry) => (entry.clientId === undefined ? [] : [{ clientId: entry.clientId, name: entry.name, apps: entry.apps }]));
}

/** The GitHub repository the git remote names; GITHUB_REPO_NOT_FOUND when there is no remote, or it isn't on github.com. */
async function githubRemote(root: string, env: Record<string, string | undefined>, command: string): Promise<GitHubRemote> {
  const read = await remoteRepository(root, env);

  if ("owner" in read) return read;

  if (read.reason === "no-remote") {
    throw new AzineError("GITHUB_REPO_NOT_FOUND", `This folder has no git remote: ${command} sets up CI for the GitHub repository the remote origin names; nothing was written`, {
      hint: `push the Project to GitHub (git remote add origin https://github.com/<owner>/<repo>.git), then run ${command} again`,
      details: { remote: null },
    });
  }

  throw new AzineError("GITHUB_REPO_NOT_FOUND", `git remote ${plain(read.remote)} is ${plain(read.url)}, not a repository on github.com: ${command} sets up GitHub Actions; nothing was written`, {
    hint: `point origin at the Project's GitHub repository (git remote set-url origin https://github.com/<owner>/<repo>.git), then run ${command} again`,
    details: { remote: read.url },
  });
}

/**
 * A later production deploy's CI: what `azine ci update`
 * would change on Azure (the CI role's actions, a CI identity's tag, a
 * trust rule or assignment gone), read with the deploy's login and no
 * GitHub, the default branch as production's trust rule names it. Null
 * where CI is as this azine sets it up; `section.hint` instead of rows
 * where the deploy doesn't make the change and `ci update` does: a CI
 * identity made anew (its client ID goes into the workflow file), the
 * Preview group gone, production's trust rule gone, or rights the login
 * lacks.
 */
export async function plannedCiUpdate(invocation: Invocation, link: Link, login: Login): Promise<CiUpdate | null> {
  const ci = link.ci;

  if (ci?.repository === undefined) return null;

  const production = link.stages.production;
  const deps = armDeps(invocation, login.credential);
  const arm = new ArmClient(deps, invocation.cloud);
  const ports = { arm, graph: graphClient(deps, invocation.cloud) };
  const previews = linkedPreviewGroup(link);

  const input: CiInput = {
    projectId: link.projectId,
    production,
    previewGroup: ci.previews === "off" ? null : { subscription: previews.subscription, name: previews.name },
    repository: { ...ci.repository, defaultBranch: "" },
    // How Previews sign in is `ci update`'s, which reads Entra: the deploy reads Azure alone.
    signsIn: false,
    previewsOff: null,
    registrations: loginRegistrations(link),
    made: [],
    tenantFallback: login.tenants[0],
    // Read as accepted, and refused below once the deploy has CI rows to apply: a deploy that changes nothing of CI's goes on.
    registryWidePush: { accepted: true, run: "update" },
  };

  const reading = await readCi(ports, input, { savedBranch: true });
  const planned = planCi(reading, { signIn: ci.signIn, savedSignIn: ci.signIn, workflow: { existing: null, runner: ci.runner ?? defaultRunner, folder: "", version: azineVersion } });
  const items = planned.azurePlan.items.filter((item) => item.action !== "keep");

  if (items.length === 0) return null;

  const widePush = reading.registryWidePush;

  if (widePush !== null && ci.registryWidePush !== "accepted") throw registryPushUnscoped(widePush, "update");

  // The line under the rows only where one of them is an assignment on that registry.
  const shownWide = widePush !== null && items.some((item) => item.kind === "ci-grant" && item.stage === "preview" && item.scope?.toLowerCase() === widePush.toLowerCase());
  const section: CiSection = { repository: `${ci.repository.owner}/${ci.repository.name}`, previews: ci.previews === "pull-request", setup: reading.setup, items, holder: { items: [], set: [] }, branch: reading.repository.defaultBranch, ...(shownWide && { registryWidePush: widePush }) };
  const remade = items.some((item) => item.kind === "preview-group" || (item.kind === "ci-identity" && item.action === "create"));
  const lacking = remade || reading.repository.defaultBranch === "" ? [] : await missingRights(arm, ciRightsNeeded(reading.setup, { items }));

  if (remade || reading.repository.defaultBranch === "") return { section: { ...section, items: [], hint: "CI is out of date: run azine ci update" }, planned: null };

  if (lacking.length > 0) return { section: { ...section, items: [], hint: `CI is out of date and your login may not update it: ask whoever owns ${planned.owned.join(" and ")} to run azine ci update` }, planned: null };

  return { section, planned: { arm, setup: reading.setup, plan: { items }, read: reading.read } };
}

/** A later deploy's CI to bring up to date: its section of the Plan, and the writes (null where the section only says to run `azine ci update`). */
export type CiUpdate = { section: CiSection; planned: { arm: ArmClient; setup: CiSetup; plan: CiPlan; read: CiRead } | null };

/** A later deploy's CI rows, applied after its outcome; a failure is said, the deploy standing. */
export async function applyCiUpdate(invocation: Invocation, update: CiUpdate): Promise<number> {
  const { io } = invocation;
  const { planned } = update;

  if (planned === null) return 0;

  try {
    await whileWorking(io, "Bringing GitHub Actions up to date…", applyCiPlan(planned.arm, planned.setup, planned.plan, planned.read));
    printCiUpdated(io);

    return 0;
  } catch (cause) {
    const error = toAzineError(cause, io.env);

    io.stderr(describeEnvelope(envelopeFor(error, commands.deploy), io));

    return exitCodeFor(error.code);
  }
}
