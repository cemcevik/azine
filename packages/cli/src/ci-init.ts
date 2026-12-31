import { printJson } from "./json-print.ts";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

import { ArmClient, AzineError, ciSecretNames, appPreviewsKey, applyCi, applyCiPlan, applyHolder, ciRightsNeeded, asksPreviewAccess, checkCiDeployed, checkCiPlanRights, ciGroupRights, ciRequiredTags, ciTaggable, tagItems, tagOn, tagRefusalSchema, tagsToSettle, withCiTags, writeTags, ciWorkflowPath, defaultRunner, envScopes, environmentWildcard, graphClient, keyScopesFor, linkedPreviewGroup, missingRights, needsLogin, plain, planCi, planPreviewsEnv, previewGroupState, productionOnlyKeyNames, previewRegistrationsWanted, projectOf, readCi, readSignIn, registryPushUnscoped, registryWidePushIn, runnerLabelProblem, signInModes, namingOf, ciIdentityChoice, withCiNames, withPlannedNames, previewAccessApps, previewRegistrationsOf, nothingLeft, planPreviewsLeft, copyAtRisk, copyIsGone, isSavedCopy, withoutSavedCopy } from "@azine/engine";

import { commandHelp } from "./help.ts";
import { commands } from "./commands.ts";
import { loginFlags } from "./commands/shared.ts";
import { armDeps, githubClient } from "./deps.ts";
import { describeEnvelope, envelopeFor, exitCodeFor, toAzineError } from "./envelope.ts";
import { writeAtomically } from "./files.ts";
import { stringValue } from "./flag-values.ts";
import { RefusedTags, withTagsSaved } from "./deploy-refused.ts";
import { askTagsAlone, tagsGiven, tagsNeeded, tagsToAsk, withAnswers } from "./deploy-tags.tsx";
import { currentBranch, remoteRepository, repositoryRoot } from "./git.ts";
import { githubLogin, githubLoginFound, githubLoginFrom, githubOkQuestion, githubSources, isGitHubSource, loginHint, rememberedGithubLogin, rememberGithubOk, settledGithubLogin } from "./github-login.ts";
import { checkCiPin, printBumped } from "./ci-pin.tsx";
import { pushable, shownRepository } from "./github-repository.ts";
import { repositoryPublic } from "./public-repo-notices.ts";
import { checkSecretFits, checkStillThere, clientIdSecrets, localFileSecret, replaceSecretsFlag, riskSaid, savedCopy, saveSecrets, secretsIn, tenantSecret } from "./ci-secrets.ts";
import { ciCopyGone } from "./link-notices.ts";
import { wholeLink } from "./local-details.tsx";
import { deployedAppOf, findProjectFiles, notDeployedHere, secretTextOf, writeLink } from "./link.ts";
import { rememberTags } from "./machine-state.ts";
import { previewGroupOf } from "./deploy.ts";
import { LogFeed } from "./deploy-log.ts";
import { planReading, whileReadingPlan } from "./deploy-screens.tsx";
import { loginForSubscription } from "./login/project.ts";
import { signedInLine } from "./login/screens.tsx";
import { loginWriter } from "./login/token.ts";
import { ciDoneText, githubActionsLine, previewsLine, previewsOptions, previewsQuestion, printCiDone, printCiPlan, printDeployEnd, printCiSection, printCiUpdated, printWorkflowDiff, registryWidePushWhy, registryWidePushWords, roleDelayMessage, sharedRegistrationWords, workflowNotCommitted } from "./ci-init-screens.tsx";
import { lineDiff, diffText } from "./text-diff.ts";
import { askCiQuestions } from "./ci-questions.tsx";
import { once, onceBy } from "./once.ts";
import { previewSideReads } from "./preview-questions.ts";
import { askedAny, askNoByDefault, chooseInFlow, confirmNoByDefault, confirmNoByDefaultOrBack, linesOfAnswers, newTrail, skip, wentBackLine } from "./tui/questions.tsx";
import { Cancelled, goBackOver, lineCount, printCancelled, printLines, whileWorking } from "./tui/look.tsx";
import { planLabelWidth } from "./tui/kinds.ts";
import { azineVersion } from "./version.ts";
import { signInChoices } from "./ci-sign-in-question.tsx";
import { previewAccessFlag, previewAccessLine, previewAccessOptions, previewAccessTitle, previewRegistrationFlag, previewRegistrationFor, registrationsAtRisk, previewRegistrationsToMake, previewRegistrationsToSetUp, withPreviewSide } from "./preview-access.tsx";
import { clientIdPrompt } from "./deploy-logins.tsx";
import { previewRegistrationsStep } from "./ci-preview-registrations.ts";
import { readPreviewApprovals } from "./sign-in-approval.ts";
import { registrationLeft } from "./ci-previews-left.ts";
import { previewPeopleFlag, previewPeopleLine, previewPeopleOptions, previewPeopleTitle, settlePreviewPeople } from "./preview-people.tsx";

import type { TemplateSettings, AppEntry, CiApplied, CiIdentityIds, CiInput, CiPlan, CiPlanItem, CiPlanned, CiProduction, CiRead, CiReading, CiSetup, GitHubRepository, GraphClient, CiTaggable, HeldWrite, GitHubSecretHeld, Link, Naming, PlanItem, PreviewAccess, PreviewAccessApp, PreviewRegistration, PreviewRegistrationWanted, ProjectTags, RegistrationNaming, SignInRead, Tenant } from "@azine/engine";
import type { Option } from "./tui/choose.tsx";
import type { Question } from "./tui/questions.tsx";
import type { CiPreviews, CiSection, TagsLater, WorkflowOutcome } from "./ci-init-screens.tsx";
import type { CiInitAnswers, CiQuestionReads } from "./ci-questions.tsx";
import type { AnsweredSide } from "./preview-access.tsx";
import type { PreviewPeople, ProductionPeople } from "./preview-people.tsx";
import type { Login } from "./login/logins.ts";
import type { GitHubLogin } from "./github-login.ts";
import type { CiIds, SecretsAt } from "./ci-secrets.ts";
import type { WholeLink } from "./local-details.tsx";
import type { Invocation } from "./cli.ts";
import type { GitHubRemote } from "./git.ts";

// `azine ci` and `azine ci init`: the Project deployed, its GitHub
// repository found, then the CI identities, the CI role, their assignments
// and trust rules after a rights check, the Plan and one confirm, and the
// workflow file the engine writes, its diff asked about before it replaces
// one there.

/** azine.json's `ci.signIn`: how Previews sign in. */
type SignIn = NonNullable<NonNullable<Link["ci"]>["signIn"]>;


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

/**
 * What a first deploy leaves for the end of its CI setup, which changes the
 * same files once more: the files to commit (`toCommit`) and why
 * (`commit`), and what to do with a new local file (`keep`, null without
 * one). `said`: the notices that aren't CI's to say again.
 */
export type DeployEnd = { toCommit: readonly string[]; commit: string; keep: { message: string } | null; said: readonly string[] };

/** `ci init` and `ci update`: `key` is the one run, its key in the definitions and in its JSON output; `answered`, what a first deploy asked up front. */
async function setUpCi(invocation: Invocation, key: "ci init" | "ci update", answered?: CiAnswers, deploy?: CiFromDeploy, end?: DeployEnd): Promise<void> {
  const { io } = invocation;
  // The command as messages name it.
  const command = `azine ${key}` as const;
  const found = await findProjectFiles(io.cwd, io);

  if (found === null) throw new AzineError("NOT_LINKED", `No azine.json in this folder: ${command} sets up CI for the Project a folder is linked to`);

  const { read, root } = found;

  if (read.link === null) throw notDeployedHere(io.env);

  const start = await startCi(invocation, command, { link: read.link, localApps: read.localApps, inherited: read.template?.ci, root, answered, login: deploy?.login });
  // At a terminal the questions, the Plan and its one question come in one go: esc under the Plan goes back to them.
  const run = invocation.interactive && answered === undefined ? await askedCiRun(start) : await planCiRun(start, answered === undefined ? { github: await githubLogin(invocation, start.githubNamed) } : await withTagsAsked(start, answered));
  const { plan, holder, changes, planned, existing, groups } = run;
  // After a deploy whose Plan showed these rows: applied with no second Plan or question.
  const asShown = deploy !== undefined && sameCiRows(plan.items, deploy.shown);

  // The Project's details become public with azine.json and the workflow: said before anyone commits them.
  const publicNotices = run.link.template === true || run.repository.private || answered?.publicSaid === true ? [] : [repositoryPublic(shownRepository(run.repository))];

  // What the caller hears before its yes.
  const saidFirst = [...run.secretsNotices, ...publicNotices];

  // Rows the deploy's Plan didn't show: shown now under its heading, and asked about.
  if (invocation.interactive && deploy !== undefined && !asShown) printCiSection(io, ciSectionOf(run), planLabelWidth);

  // Asked under the Plan already at a terminal. A first deploy's yes to "Set up GitHub Actions?" is the OK, for the rows its Plan showed.
  if (changes && invocation.values.yes !== true && (answered === undefined ? !invocation.interactive : deploy !== undefined && !asShown)) {
    if (!invocation.interactive) {
      throw new AzineError("CONFIRM_REQUIRED", `${command} makes the CI identities, the CI role and their assignments in ${groups.join(" and ")}; it goes ahead only with --yes`, {
        hint: commands[key].errors.CONFIRM_REQUIRED,
        // The holder's rows and the keys whose values it gets, never the values.
        details: { plan, ...(holder.items.length > 0 && { envHolder: { items: holder.items, keys: Object.fromEntries(heldKeys(holder.set)) } }), ...(saidFirst.length > 0 && { notices: saidFirst }) },
      });
    }

    await confirmNoByDefault(io, applyQuestion, nothingChanged());
  }

  // Off a terminal with nothing to change on Azure, a file that differs is replaced only with --yes.
  if (!changes && invocation.values.yes !== true && !invocation.interactive && existing !== null && planned.workflow !== null && existing !== planned.workflow) {
    throw new AzineError("CONFIRM_REQUIRED", `${command} replaces ${ciWorkflowPath}, which differs from the one azine writes; it goes ahead only with --yes`, {
      hint: commands[key].errors.CONFIRM_REQUIRED,
      details: { plan, diff: diffText(lineDiff(existing, planned.workflow)), ...(saidFirst.length > 0 && { notices: saidFirst }) },
    });
  }

  // A deploy's CI writes take a while after its outcome: a turning line meanwhile.
  const working: Working = invocation.interactive && deploy !== undefined ? (work) => whileWorking(io, "Setting up GitHub Actions…", work) : (work) => work;
  const done = await applyCiRun(invocation, command, run, working);
  const { applied, outcome } = done;
  const notices = [...done.notices, ...publicNotices];

  if (invocation.json) {
    const { ids } = applied;
    const identities: CiIdentitiesJson = { production: ids.production };

    if (ids.preview !== undefined) identities.preview = ids.preview;

    const workflow = { path: ciWorkflowPath, written: outcome === "written" };
    const { role } = reading(run).setup;

    printJson(io, key, { ok: true, repository: run.repositoryIds, identities, role: { id: role.id, name: role.name }, ...(done.secrets.length > 0 && { secrets: done.secrets }), workflow, notices });
  } else if (invocation.interactive) {
    // What the deploy said isn't said again, and what it left for the end is said now.
    const shared = done.shared.filter((notice) => end === undefined || !end.said.includes(notice.kind));

    printCiDone(io, {
      changed: applied.azureChanged,
      workflow: outcome,
      path: ciWorkflowPath,
      notices: [...applied.signInNotices, ...shared, ...publicNotices, ...(end?.keep == null ? [] : [end.keep])],
      otherChanges: done.otherChanges,
      tagsLater: done.tagsLater,
      toCommit: [...new Set([...(end?.toCommit ?? []), ...done.toCommit])],
      ofDeploy: end !== undefined,
    });
  } else {
    io.stdout(ciDoneText({ section: ciSectionOf(run), changed: applied.azureChanged, workflow: outcome, path: ciWorkflowPath, otherChanges: done.otherChanges, tagsLater: done.tagsLater, toCommit: done.toCommit, secrets: done.secrets, notices }));
  }
}

/** The question under CI's Plan. */
const applyQuestion = "Apply?";

function nothingChanged(): Cancelled {
  return new Cancelled("Aborted.", "Nothing was changed.");
}

/**
 * The questions, the Plan they lead to, and `Apply?` under it at a
 * terminal. Esc there takes the Plan off the screen and goes back to the
 * last question asked, every answer kept; the same answers again show the
 * same Plan, with nothing read anew. A Plan that changes nothing on Azure,
 * and --yes, ask nothing.
 */
async function askedCiRun(start: CiStart): Promise<CiRun> {
  const { invocation } = start;
  const { io } = invocation;
  const trail = newTrail<CiInitAnswers>();
  const known = await settledGithubLogin(invocation, start.githubNamed);
  const planned = onceBy((answers: CiInitAnswers) => JSON.stringify(answers), (answers) => planCiRun(start, answers));

  for (;;) {
    const answers = await askCiQuestions(invocation, start.questions, known, trail);

    // The OK given is remembered, so no later run asks for it.
    if (answers.github !== null && answers.github.source !== known?.source) await rememberGithubOk(invocation, answers.github);

    const run = await planned(answers);
    const { setup, registryWidePush } = reading(run);
    // With nothing to change no question follows, and the outcome says what a shared registration risks, with the command that ends it.
    const planLines = printCiPlan(io, setup, run.plan, run.repository.defaultBranch, run.holder, registryWidePush, run.changes ? run.atRisk : [], run.left.warnings);

    if (!run.changes || invocation.values.yes === true) return run;

    if (!askedAny(trail)) {
      await confirmNoByDefault(io, applyQuestion, nothingChanged());

      return run;
    }

    if (await confirmNoByDefaultOrBack(io, applyQuestion, nothingChanged())) return run;

    const went = goBackOver(io, linesOfAnswers(io, trail) + planLines + lineCount(io, wentBackLine(applyQuestion, "esc")), true);

    // On a cleared screen, the login's line is drawn again above the answers.
    if (went === "back cleared") printLines(io, signedInLine(start.login));

    trail.answersErased = went !== "back";
  }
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
 * shown before it by the Sign-in row, don't count; one taken off does.
 */
function sameCiRows(rows: readonly CiPlanItem[], shown: readonly CiPlanItem[]): boolean {
  const counted = (item: CiPlanItem) => item.action !== "keep" && item.kind !== "preview-group" && (item.kind !== "redirect-uri" || item.action === "delete");
  const keys = (items: readonly CiPlanItem[]) => items.flatMap((item) => (counted(item) ? [`${item.kind}|${item.action}|${item.name}`] : [])).toSorted();

  return keys(rows).join("\n") === keys(shown).join("\n");
}

/** The CI choices a Template's azine.json holds for a copy, which has no CI of its own yet. */
type InheritedCi = TemplateSettings["ci"];

/** Where a CI run starts: the Project and what its azine.json says of CI for a copy, a first deploy's answers, and the login a deploy signed in with; `projected` before that deploy, its sign-in reading as its questions read it. */
type CiRunAt = { link: Link; localApps?: readonly string[]; inherited?: InheritedCi; root: string; answered?: CiAnswers | undefined; login?: Login | undefined; projected?: { signIn: CiSignInReading | null } };

/** A CI run before the tags its Plan needs are known. */
type CiOpened = Awaited<ReturnType<typeof openCi>>;

/** What a CI run knows before any question: its flags, its login, the Project deployed, and the reads its questions and its Plan share, each made once. */
type CiStart = Awaited<ReturnType<typeof startCi>>;

/** Waits on a part of CI's writes, under a turning line where there is one: never on a part that asks. */
type Working = <T>(work: Promise<T>) => Promise<T>;

/** `openCi`, with the Plan before the tags are answered, read once for the answers before them: the tags to ask for come from it. */
async function startCi(invocation: Invocation, command: "azine ci init" | "azine ci update", at: CiRunAt) {
  const opened = await openCi(invocation, command, at);
  const { link, arm, log } = opened;
  const withoutTags = ({ tagsToAsk: _asked, tags: _given, ...answers }: CiInitAnswers): CiInitAnswers => answers;
  const untagged = onceBy((answers: CiInitAnswers) => JSON.stringify(withoutTags(answers)), (answers) => planUntagged(opened, withoutTags(answers)));

  const questions: CiQuestionReads = {
    ...opened.questions,
    tags: {
      saved: link.tags,
      reading: planReading(log),
      async toAsk(answers) {
        const { required } = await untagged(answers);

        return required === null ? [] : tagsToAsk(invocation.io.configFolder, arm, link.stages.production.subscription, required, link.tags);
      },
    },
  };

  return { ...opened, questions, untagged };
}

/** A first deploy's answers, with the values of the tags a rule requires on CI's own resources and the deploy didn't ask for: asked here at a terminal, as the deploy is done. */
async function withTagsAsked(start: CiStart, answered: CiAnswers): Promise<CiInitAnswers> {
  const { invocation, link, log, questions } = start;

  if (!invocation.interactive) return answered;

  const toAsk = await whileReadingPlan(invocation, log, questions.tags.toAsk(answered));

  if (toAsk.length === 0) return answered;

  return { ...answered, tags: await askTagsAlone(invocation, toAsk, link.tags, new Cancelled("Cancelled.", "GitHub Actions wasn't set up. Run azine ci init to do it later."), newTrail()) };
}

/** Everything `ci init` read and planned before its question, which its writes go on from. */
type CiRun = Awaited<ReturnType<typeof planCiRun>>;

/**
 * `ci init` up to its questions: the flags checked, the login, the Project
 * deployed, its git remote, and the reads after them. A Template's Link is
 * first completed from Azure, as this run saves it for CI (`wholeLink`). `projected`, before
 * a first deploy: nothing of CI's or production's read but the Preview
 * group.
 */
async function openCi(invocation: Invocation, command: "azine ci init" | "azine ci update", at: CiRunAt) {
  const { io, values } = invocation;
  const { root, answered, projected } = at;
  const named = stringValue(values, "github-login");

  if (named !== undefined && !isGitHubSource(named)) {
    throw new AzineError("INVALID_ARGUMENTS", `--github-login takes gh or env, not ${plain(named)}`, { hint: `run ${command} --github-login gh, or --github-login env for GH_TOKEN or GITHUB_TOKEN` });
  }

  const runner = stringValue(values, "runner") ?? at.link.ci?.runner ?? defaultRunner;
  const runnerProblem = runnerLabelProblem(runner);

  if (runnerProblem !== null) {
    throw new AzineError("INVALID_ARGUMENTS", `--runner takes ${runnerProblem}, not ${plain(runner)}`, { hint: `run ${command} --runner ubuntu-latest, or the label of your own runners such as --runner self-hosted` });
  }

  const previewsSaid = previewsOf(stringValue(values, "previews"), (at.link.ci ?? at.inherited)?.previews, command);
  // Checked before any read: the mode is settled once the repository is read.
  signInOf(stringValue(values, "sign-in"), at.link, previewsSaid, command);

  const accessFlag = previewAccessFlag(invocation, command);
  const registration = answered?.previewRegistration ?? previewRegistrationFlag(invocation, command);
  const peopleFlag = previewPeopleFlag(invocation, command);
  const previewGroupNamed = previewGroupOf(invocation, at.link, command);

  if (command === "azine ci update" && at.link.ci === undefined) {
    throw new AzineError("CI_NOT_SET_UP", `${plain(at.link.name)} has no CI to update: azine.json names no repository CI deploys from; nothing was read or written`, {
      hint: "run azine ci init to set CI up",
    });
  }

  // CI deploys to a Project a person deployed first, never its first deploy: the engine reads it from Azure. A deploy's own login goes on.
  const login = at.login ?? (await loginForSubscription(invocation, projectOf(at.link), at.link.stages.production.subscription));
  // After a deploy that has just written the local file there is nothing to look for.
  const whole: WholeLink = at.link.template !== true || answered !== undefined ? { link: at.link, others: [], notices: [] } : await wholeLink(invocation, login, { localApps: [...(at.localApps ?? [])] }, at.link, command);
  const { link } = whole;
  // What the Project says of its CI: its own, else the author's choices where this is a copy that sets CI up for the first time.
  const saved = link.ci ?? at.inherited;
  const production = link.stages.production;
  // The engine's entries followed, so the rights check's wait for a grant shows.
  const deps = armDeps(invocation, login.credential);
  const log = new LogFeed(deps.logger, io.clock);
  const arm = new ArmClient({ ...deps, logger: log.logger }, invocation.cloud);
  const ports = { arm, graph: graphClient(deps, invocation.cloud) };

  // Before the first deploy, nothing is deployed yet: it is, by the time the run after it checks.
  if (projected === undefined) await checkCiDeployed(arm, { projectId: link.projectId, name: link.name, production, apps: link.apps });

  const remote = await githubRemote(root, io.env, command);
  const shown = shownRepository(remote);
  const repository = onceBy((github: GitHubLogin) => github.token, (github) => githubClient(invocation, github.token).repository(remote.owner, remote.name));

  // A Template's: the secrets GitHub has, read once with each login.
  const secretsWith = onceBy(({ github, repository: from }: SecretsAt) => `${from.id} ${github?.token ?? ""}`, (from) => secretsIn(invocation, from));

  // The trust rules let the repository's runs change this Azure, so CI is set up only for one the person can push to: after a plain clone the remote is its author's.
  const repositoryToPush = async (github: GitHubLogin | null): Promise<GitHubRepository> => {
    if (github === null) {
      throw new AzineError("GITHUB_LOGIN_REQUIRED", `${command} needs a GitHub login, to check that you can push to ${shown}; nothing was written`, { hint: loginHint, details: { remote: remote.url } });
    }

    // CI moves to the repository the remote names, which may be another than azine.json has: no ID to hold it to.
    return pushable(await repository(github), {
      asked: remote,
      login: github,
      unseen: (why) =>
        new AzineError("GITHUB_REPO_NOT_FOUND", `${why}; nothing was written`, {
          hint: `check that git remote ${remote.remote} names the repository, and that the login from ${github.shown} can read it, then run ${command} again`,
          details: { remote: remote.url },
        }),
      refused: { rest: "", hint: commands["ci init"].errors.GITHUB_PUSH_REQUIRED },
    });
  };

  // The Previews' side: the Preview group azine.json links, else `--preview-group`, else the one named after the Project; none with `previews: off`.
  const previewGroup = once(() => linkedPreviewGroup(arm, link, previewGroupNamed));
  // Whether CI makes Previews: a first deploy's answer, else asked by ci init at a terminal when neither --previews nor azine.json says; ci update keeps the saved value.
  const asksPreviews = answered === undefined && command === "azine ci init" && invocation.interactive && stringValue(values, "previews") === undefined && saved?.previews === undefined;
  // Push and delete on a whole registry for the Previews' CI identity: accepted by the flag, or by a run before this one. Read here, where
  // Previews may be on and it isn't, for the question's Yes and to refuse ahead of the run's other questions; `readCi` refuses for every caller.
  const accepted = values["accept-registry-wide-push"] === true || link.ci?.registryWidePush === "accepted";

  // Why Yes is greyed out: the Preview group missing and this login not allowed to make it, or a pull request's run able to push to the whole registry.
  const refusedPreviews = once(async () => {
    if (!asksPreviews && (answered !== undefined || previewsSaid !== "pull-request")) return null;

    const widePush = accepted ? null : await registryWidePushIn(arm, production);

    if (asksPreviews) return (await previewsRefusal(arm, await previewGroup())) ?? (widePush === null ? null : registryWidePushWhy(widePush, "ci init"));

    if (widePush !== null) throw registryPushUnscoped(widePush, command === "azine ci init" ? "init" : "update");

    return null;
  });

  const modeOf = (answers: CiInitAnswers) => answers.previews ?? previewsSaid;

  // azine.json with the Previews' login as answered; the registrations it has no client ID for are made after the confirm.
  const sideOf = (answers: CiInitAnswers, from: GitHubRepository, brought = answers.previewBrought) =>
    withPreviewSide({ ...link, ci: { ...saved, provider: "github", repository: idsOf(from), previews: modeOf(answers) } }, { access: answers.previewAccess ?? accessFlag, registration, brought });

  // Previews turning on: which of each App's production keys they get, asked per App at a terminal; every key off one, said by a notice. A first deploy's grid asked it already.
  const candidates = (answers: CiInitAnswers) => (answered === undefined && modeOf(answers) === "pull-request" && link.ci?.previews !== "pull-request" ? previewsCandidates(link) : []);
  const people = { command, flag: peopleFlag };
  const sideReads = previewSideReads(ports.graph, link);
  const setUpOf = onceBy((side: AnsweredSide) => JSON.stringify(side), (side) => previewRegistrationsToSetUp(ports.graph, side));
  // What the Previews leave in Entra, taken back; before a first deploy, read by the run after it.
  const leftOf = onceBy((sided: Link) => JSON.stringify(sided), (sided) => (projected === undefined ? planPreviewsLeft(ports, link, sided) : Promise.resolve(nothingLeft)));
  const readOf = onceBy((input: CiInput) => JSON.stringify(input), (input) => readCi(ports, input, projected === undefined ? {} : { projected }));

  /** What the Plan is made from, as answered so far: "Sign-in on Previews" is drawn from it too. */
  const readsFor = async (answers: CiInitAnswers) => {
    const found = answers.repository ?? (await repositoryToPush(answers.github));

    await refusedPreviews();

    const previews = await previewGroup();
    const previewsMode = modeOf(answers);
    const side = sideOf(answers, found);
    const setUp = await setUpOf(side);
    const left = await leftOf(side.link);
    const signIn = signInOf(stringValue(values, "sign-in"), side.link, previewsMode, command);

    const ciInput = (from: Link): CiInput => ({
      naming: namingOf(link),
      production,
      previewGroup: previewsMode === "off" ? null : { subscription: previews.subscription, name: previews.name },
      repository: { ...idsOf(found), defaultBranch: found.defaultBranch },
      tags: link.tags,
      signsIn: signIn !== undefined,
      // Previews going off on a setup that had them: their CI identity and grants go; a run already off reads nothing more.
      previewsOff: previewsMode === "off" && link.ci !== undefined && link.ci.previews !== "off" ? { group: previews.name, grant: link.ci.signIn === "per-preview" } : null,
      // Previews going off: those their CI identity's grant is on, as azine.json had them, less those this run deletes.
      registrations: previewsMode !== "off" ? loginRegistrations(from) : loginRegistrations(link).filter((entry) => !left.deleted.has(entry.clientId)),
      left: previewsMode !== "off" && link.ci?.signIn === "per-preview" ? left.left : [],
      made: previewRegistrationsToMake(from).map((entry) => ({ name: entry.name, apps: entry.apps })),
      tenantFallback: login.tenants[0],
      registryWidePush: { accepted, run: command === "azine ci init" ? "init" : "update" },
    });

    return { repository: found, previews, previewsMode, sided: side.link, setUp, left, signIn, ciInput, read: await readOf(ciInput(side.link)) };
  };

  const signInSaid = stringValue(values, "sign-in") !== undefined || saved?.signIn !== undefined;

  const questions: Omit<CiQuestionReads, "tags"> = {
    remote: { shown, from: remote.remote },
    asksGitHub: named === undefined,
    repository,
    pushable: repositoryToPush,
    async secrets(answers) {
      if (link.template !== true || answers.repository === undefined) return { risk: null, gone: null };

      const held = await secretsWith({ repository: answers.repository, github: answers.github });
      const risk = values[replaceSecretsFlag] === true ? null : copyAtRisk(link, answers.repository.id, held);

      return { risk: risk === null ? null : riskSaid(risk, { command, project: link.name, repository: answers.repository }), gone: copyIsGone(link, answers.repository.id, held) ? ciCopyGone().message : null };
    },
    asksPreviews,
    previewsRefusal: refusedPreviews,
    candidates: (answers) => candidates(answers).map((entry) => ({ app: entry.app.name, keys: entry.keys })),
    linkOf: (answers) => (answers.repository === undefined || modeOf(answers) === "off" ? null : sideOf(answers, answers.repository).link),
    accessSaid: accessFlag !== undefined || saved?.previewAccess !== undefined,
    toMake: (answers) => (answers.repository === undefined ? [] : previewRegistrationsToMake(sideOf(answers, answers.repository, []).link)),
    setUp: async (answers) => (answers.repository === undefined ? [] : setUpOf(sideOf(answers, answers.repository))),
    peopleFlag,
    side: sideReads,
    // How Previews sign in: asked when neither --sign-in nor azine.json says, and an App uses a login.
    async signIn(answers) {
      if (signInSaid || modeOf(answers) === "off") return null;

      const { read, sided } = await readsFor(answers);

      // Previews with a login of their own follow up with the wildcard line or each Preview's URI: "production only" is dropped.
      const ownLogin = asksPreviewAccess(previewAccessApps(sided)) && needsLogin(sided.ci?.previewAccess ?? "public");

      return read.signIn === null || read.signIn.read.registrations.length === 0 ? null : { reading: read.signIn, withProduction: !ownLogin };
    },
  };

  return { invocation, command, link, secretsWith, others: whole.others, completed: whole.notices, root, login, log, arm, ports, projected, runner, githubNamed: named, questions, candidates, readsFor, people, peopleReads: sideReads.people };
}

/** The IDs azine.json keeps of a repository. */
function idsOf({ owner, ownerId, name, id }: GitHubRepository) {
  return { owner, ownerId, name, id };
}

/**
 * `ci init`'s reads and Plan for `answers`, with azine.json's tags as they
 * are: the repository, the choices, the reads, the Plan, the rights for it,
 * and the tags the organisation requires on CI's own resources. Before a
 * first deploy, no rights check, env holder or tags, which the run after
 * the deploy reads.
 */
async function planUntagged(opened: CiOpened, answers: CiInitAnswers) {
  const { invocation, command, link, others, root, arm, projected, runner } = opened;
  const { io } = invocation;
  const production = link.stages.production;
  const { repository, previews, previewsMode, sided, setUp, left, signIn, ciInput, read } = await opened.readsFor(answers);
  const chosen = opened.candidates(answers).map((entry) => ({ app: entry.app, keys: answers.keys?.[entry.app.name] ?? entry.keys }));
  const lists = await settlePreviewPeople(opened.peopleReads, sided, setUp, { ...opened.people, answers: answers.previewPeople });
  const approvals = await readPreviewApprovals(opened.ports.graph, read.tenantId, setUp);
  const registrations = previewRegistrationsStep(link, { link: sided, setUp, lists, approvals });

  const { file: workflowFile, folder, existing } = await workflowAt(root, io.env);

  const mode = answers.signIn ?? signIn;
  // Refused before the Plan's question where GitHub would refuse them: a login that may not see the secrets, or a local file too large for one.
  const savedSecrets = link.template === true ? (answers.savedSecrets ?? (await opened.secretsWith({ repository, github: answers.github }))) : undefined;
  const risk = savedSecrets === undefined ? null : copyAtRisk(link, repository.id, savedSecrets);

  if (risk !== null && answers.replaceSecrets !== true && invocation.values[replaceSecretsFlag] !== true) throw riskSaid(risk, { command, project: link.name, repository }).refusal;

  if (savedSecrets !== undefined) await checkLocalFileFits(invocation, { root, others }, { ...sided, ci: { ...sided.ci, provider: "github", repository: idsOf(repository), previews: previewsMode, runner } }, { repository, github: answers.github });

  const choices = { signIn: mode, savedSignIn: link.ci?.signIn, workflow: { existing, runner, folder, version: azineVersion }, savedSecrets: savedSecrets?.map((secret) => secret.name) };

  const planned = planCi(read, choices);
  const hint = `ask whoever owns ${planned.owned.join(" and ")} for Owner there (or a role with the actions in details.needed), then run ${command} again`;

  // Rights before any write; before a first deploy, the CI offer read them at its question.
  const checkPlanRights = (plan: CiPlanned) => (projected === undefined ? checkCiPlanRights(arm, plan, hint) : Promise.resolve());

  await checkPlanRights(planned);

  // The env holder made or written with production's values for the keys Previews get, as rows of this Plan.
  const asked = await Promise.all(chosen.map(async (entry) => ({ target: await deployedAppOf(arm, link, entry.app), keys: entry.keys })));
  const holder = await planPreviewsEnv(arm, namingOf(link), { subscription: previews.subscription, region: production.region, previewGroup: previews.name, environment: production.environment ?? null, tags: link.tags }, asked);
  // A first deploy's own rules were read with its Plan.
  const required = projected === undefined ? await ciRequiredTags(arm, production.subscription, ciTaggable(read, holder.items)) : null;

  return { repository, savedSecrets, risk, previewsMode, sided, ciInput, read, registrations, left, choices, planned, holder, required, checkPlanRights, existing, workflowFile };
}

/**
 * `ci init`'s Plan, up to its question, for `answers`, the tags' values
 * among them: on everything its Plan makes, and on what is there of CI's.
 * CHOICE_REQUIRED for a tag the organisation requires there that has no
 * value, before any write.
 */
async function planCiRun(start: CiStart, answers: CiInitAnswers) {
  const { invocation, command, link, others, completed, root, login, log, arm, ports, projected, runner } = start;
  const before = await whileReadingPlan(invocation, log, start.untagged(answers));
  const { repository, savedSecrets = [], risk, previewsMode, sided, registrations, left, choices, existing, workflowFile } = before;
  const repositoryIds = idsOf(repository);
  const tags = withAnswers(link.tags, answers.tags);
  const tagsMissing = before.required === null ? [] : tagsToSettle(before.required, tags ?? {});

  if (tagsMissing.length > 0) throw tagsNeeded(tagsMissing, tags ?? {}, command);

  const planned = answers.tags === undefined ? before.planned : planCi(await withCiTags(before.read, tags), choices);

  // The tags given add writes on what is there.
  if (answers.tags !== undefined) await whileReadingPlan(invocation, log, before.checkPlanRights(planned));

  const { groups } = planned;
  const holder = { ...before.holder, items: tagItems(before.holder.items, tags, "production") };
  const ciInput = (from: Link): CiInput => ({ ...before.ciInput(from), tags });
  // The Previews' registrations made, deleted or shared with production, on rows of their own after CI's.
  const plan = { items: [...planned.plan.items, ...registrations.rows, ...left.rows] };
  const changes = choices.savedSecrets !== undefined || planned.changesAzure || registrations.changes || left.changes || holder.set.length > 0;

  // Production's registrations a Preview can receive a sign-in for, as the person chose to share them: said with the Plan and after it.
  const atRisk = registrationsAtRisk(sided, choices.signIn);

  const secretsNotices = choices.savedSecrets !== undefined && copyIsGone(link, repository.id, savedSecrets) ? [ciCopyGone()] : [];

  return { link, others, completed, savedSecrets, risk, secretsNotices, tags, root, login, github: answers.github, arm, ports, ciInput, atRisk, projected: projected !== undefined, repository, repositoryIds, previewsMode, registrations, left, choices, planned, plan, groups, holder, changes, existing, workflowFile, runner };
}

/**
 * `ci init`'s writes once its Plan stands confirmed: the Previews'
 * registrations, CI on Azure, the env holder, azine.json, the workflow
 * file; what they did, for the summary or `--json`.
 */
async function applyCiRun(invocation: Invocation, command: "azine ci init" | "azine ci update", run: CiRun, working: Working) {
  const { io } = invocation;
  const { link, others, root, login, ports, ciInput, registrations, left, choices, planned, holder, previewsMode, repositoryIds, runner, existing, workflowFile, projected } = run;

  if (projected) throw new AzineError("INTERNAL_ERROR", "A CI Plan read before the deploy is applied once read again after it");

  // The tag values just given are offered in the next Project, however this run ends.
  await rememberTags(io.configFolder, tagsGiven(run.tags, link.tags));

  const template = link.template === true;

  // The one value known before CI is made is saved before anything else: a login that may not save secrets stops here, with Azure, the files and what CI had as they were.
  if (template) await working(checkStillThere(invocation, run, link, { passed: run.risk, command }));

  if (template) await working(saveSecrets(invocation, run, [tenantSecret(reading(run).tenantId)]));

  // The Previews' registrations before the CI writes: once made, the Plan is read again so the sign-in rows name them by client ID.
  const { link: done, made: registrationsMade, notices: unapproved } = await working(registrations.apply(invocation, { graph: ports.graph, logger: armDeps(invocation, login.credential).logger }, reading(run).tenantId));
  const { applied, final, tags } = await writeCi(invocation, command, run, { planned: registrationsMade ? planCi(await working(readCi(ports, ciInput(done))), choices) : planned, link: done }, working);

  const held = heldKeys(holder.set);
  // The whole registry the Previews' CI identity may now push to and delete from, as accepted.
  const widePush = final.reading.registryWidePush;

  // What becomes of the workflow is settled before azine.json is written, so a file CI's azine can't read never sits beside a workflow someone kept.
  const workflow = await settleWorkflow(invocation, { command: command === "azine ci init" ? "ci init" : "ci update", root, file: workflowFile, existing, written: applied.workflow, azureChanged: applied.azureChanged, template });

  // Last in Entra, once nothing can stop the run and the Previews' new registrations are set up: cut short here, a rerun from the same azine.json goes on.
  const cleared = await working(left.apply(ports.graph, done));
  const settled = cleared.link;
  const leftNotices = [...cleared.notices, ...cleared.kept.map(registrationLeft)];

  // azine.json after the writes, so a refused or cancelled run leaves it as it was. The Preview group as a Preview deploy links it once made
  // or found (`existing` when someone else made it), so deploys and destroy find it.
  const made = applied.previewGroup;
  const previewStage = made === null || link.stages.preview !== undefined ? link.stages.preview : { resourceGroup: made.name, ...(made.existing && { existing: ["resourceGroup" as const] }) };

  // With the names CI's setup and the holder took that their conventions don't give.
  const named = await withCiNames({ ...done, stages: { ...link.stages, ...(previewStage !== undefined && { preview: previewStage }) } }, final.reading.place.names);
  const { stages } = await withPlannedNames(named, { stage: { kind: "production" }, items: holder.items });

  const written: Link = {
    ...settled,
    // The keys whose values went to the holder take the Preview scope.
    apps: settled.apps.map((app) => withPreviewScope(app, held.get(app.name) ?? [])),
    stages,
    // With Previews off nothing signs in on a Preview: `signIn` goes. The repository keeps what this azine doesn't know of it.
    // `registryWidePush` only while the Previews' CI identity has it: so the repository shows it, and a later run doesn't refuse.
    ci: { ...withoutChoices(settled.ci), provider: "github", repository: { ...settled.ci?.repository, ...repositoryIds }, previews: previewsMode, ...(applied.signIn !== undefined && { signIn: applied.signIn }), runner, ...(widePush !== null && { registryWidePush: "accepted" as const }) },
  };

  let saved = tags === undefined ? written : withTagsSaved(written, tags);
  // The secrets the Plan named, less one that GitHub has as it would be saved.
  let secrets = run.plan.items.flatMap((item) => (item.kind === "github-secret" ? [item.name] : []));

  // Before azine.json and the workflow, which reads them: a push of the workflow finds its secrets.
  if (template) {
    const { production, preview } = applied.ids;
    const text = await secretTextOf(root, saved, io, others);
    const isThere = await isSavedCopy(link, run.savedSecrets, text);

    await working(saveSecrets(invocation, run, [...clientIdSecrets({ production: production?.clientId ?? null, preview: previewsMode === "off" ? null : (preview?.clientId ?? null) }), ...(isThere ? [] : [localFileSecret(text)])]));

    if (isThere) secrets = secrets.filter((name) => name !== ciSecretNames.localFile);
    else saved = withSavedCopy(saved, await working(savedCopy(invocation, run, text, copyTimeIn(run.savedSecrets))));
  }

  const { toCommit, notices: linkSaid } = await writeLink(root, saved, io, { secretSaved: true, others });
  const { outcome } = workflow;

  await workflow.write();

  // `ci update` says how a Project still sharing stops, here alone.
  const switching = "azine ci update --preview-registration separate";
  const how = command === "azine ci update" ? { said: ` To give the Previews registrations of their own, run ${switching}.`, field: { command: switching } } : { said: "", field: {} };
  const shared = run.atRisk.length === 0 ? [] : [{ kind: "preview-registration-shared", message: `${sharedRegistrationWords(run.atRisk)}.${how.said}`, registrations: run.atRisk, ...how.field }];

  const people = await working(registrations.notices(ports.graph));

  const notices = [
    ...run.secretsNotices,
    ...run.completed,
    ...(applied.azureChanged ? [{ kind: "role-delay", message: roleDelayMessage }] : []),
    ...(outcome === "written" ? [{ kind: "workflow-not-committed", message: workflowNotCommitted(ciWorkflowPath, toCommit) }] : []),
    ...applied.signInNotices,
    ...(widePush === null ? [] : [{ kind: "registry-wide-push", message: `${registryWidePushWords(widePush)}.`, registry: widePush }]),
    ...shared,
    ...leftNotices,
    ...people,
    ...unapproved,
    ...linkSaid,
    // Off a terminal every key went to Previews: said, with the command that takes one off.
    ...(invocation.interactive ? [] : previewsEnvNotices(held, link.apps.length > 1)),
  ];

  return { applied, outcome, notices, secrets, toCommit, shared: [...shared, ...leftNotices, ...people, ...unapproved, ...linkSaid], otherChanges: secrets.length > 0 || registrations.changes || left.changes || holder.set.length > 0, tagsLater: tagsLaterOf(tags, link.tags) };
}

/** GITHUB_SECRETS_REFUSED where the local file is larger than GitHub takes, near enough as this run will write it: what CI's setup adds is a few names more, checked again as it is saved. */
async function checkLocalFileFits(invocation: Invocation, { root, others }: Pick<CiRun, "root" | "others">, value: Link, at: SecretsAt): Promise<void> {
  await checkSecretFits(at, localFileSecret(await secretTextOf(root, value, invocation.io, others)));
}

/** The workflow of the Project in `root`: its file at the repository's root, the Project's folder in the repository, where azine runs, and the text there, null for none. */
export async function workflowAt(root: string, env: Record<string, string | undefined>): Promise<{ file: string; folder: string; existing: string | null }> {
  const top = await repositoryRoot(root, env);
  const projectFolder = await realpath(root);
  const file = join(top ?? projectFolder, ciWorkflowPath);
  const existing = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : Promise.reject(error)));

  return { file, folder: top === null ? "" : relative(top, projectFolder).split(sep).join("/"), existing };
}

/** Whether a workflow reads the deployment from the GitHub secrets, as a Template's does: a run of it fails without them. */
export function readsSecrets(workflow: string): boolean {
  return Object.values(ciSecretNames).some((name) => workflow.includes(`secrets.${name}`));
}

/** When CI's copy of the local file was last saved, as GitHub says; null for none. */
export const copyTimeIn = (held: readonly GitHubSecretHeld[]): string | null => held.find((secret) => secret.name === ciSecretNames.localFile)?.updatedAt ?? null;

/** The Link whose local file goes with the save of CI's copy just made; with none, where GitHub didn't say which that is. */
export function withSavedCopy(link: Link, savedCopy: NonNullable<Link["ci"]>["savedCopy"]): Link {
  const { ci, ...rest } = withoutSavedCopy(link);

  return ci === undefined ? link : { ...rest, ci: { ...ci, ...(savedCopy !== undefined && { savedCopy }) } };
}

/**
 * CI's writes on Azure, then the env holder's. A write Azure refuses over a
 * tag no rule named before is asked about at a terminal, as in a deploy:
 * what is there by then is read again, and the rest is made with the answer.
 */
async function writeCi(invocation: Invocation, command: "azine ci init" | "azine ci update", run: CiRun, first: { planned: CiPlanned; link: Link }, working: Working): Promise<{ applied: CiApplied; final: CiPlanned; tags: ProjectTags | undefined }> {
  const { io } = invocation;
  const { arm, ports, login, holder, choices, ciInput } = run;
  const refusedTags = new RefusedTags(invocation, login);
  const { subscription, region, environment } = run.link.stages.production;
  let { tags } = run;
  let final = first.planned;

  const write = async (items: PlanItem[]): Promise<CiApplied> => {
    const applied = await applyCi(ports, final);

    // After the Preview group CI's Plan made.
    if (holder.set.length > 0) {
      const { items: rest } = await writeTags(arm, { items }, untracked);

      await applyHolder(arm, { items: rest, region, now: io.clock.now(), inEnvironment: environment ?? null }, { set: holder.set, by: await loginWriter(invocation.cloud, login.credential) }, untracked);
    }

    return applied;
  };

  for (;;) {
    const items = tagItems(holder.items, tags, "production");

    try {
      return { applied: await working(write(items)), final, tags };
    } catch (error) {
      if (!(error instanceof AzineError)) throw error;

      const from = { ...refusedIn(error, ciTaggable(final.reading, items)), tags, subscription };

      if (!refusedTags.asks(error, from)) throw error;

      const answers = await refusedTags.ask(error, from, new Cancelled("Cancelled.", leftAsTheyWere(command, true, run.link.template === true)));

      if (Object.keys(answers).length === 0) throw error;

      tags = withAnswers(tags, answers);
      await rememberTags(io.configFolder, tagsGiven(tags, run.link.tags));
      final = planCi(await working(readCi(ports, { ...ciInput(first.link), tags })), choices);
    }
  }
}

/** The resource of CI's own a refusal is about, with the Stage whose values it takes: none for a part of one, which carries no tags. */
function refusedIn(error: AzineError, taggable: CiTaggable): { items: PlanItem[]; stage: "production" | "preview" } {
  const resource = tagRefusalSchema.safeParse(error.details).data?.resource.toLowerCase();
  const own = (stage: "production" | "preview") => taggable[stage].filter((item) => item.id.toLowerCase() === resource);
  const [production, preview] = [own("production"), own("preview")];

  return production.length > 0 ? { items: production, stage: "production" } : { items: preview, stage: "preview" };
}

/** The tags this run gave a value azine.json didn't have, and what is on Azure already that only its own next deploy puts them on; null for none. */
function tagsLaterOf(tags: ProjectTags | undefined, saved: ProjectTags | undefined): TagsLater | null {
  const given = tagsGiven(tags, saved);
  const names = Object.keys(given);
  const isNew = (stage: "production" | "preview") => names.some((name) => tagOn(given, name, stage) !== tagOn(saved ?? {}, name, stage));

  return names.length === 0 ? null : { names, production: isNew("production"), previews: isNew("preview") };
}

/** What a run stopped after CI's writes on Azure leaves; a Template's has saved its first secret by then too. */
function leftAsTheyWere(command: "azine ci init" | "azine ci update", azureChanged: boolean, template: boolean): string {
  const stays = [...(azureChanged ? ["What was set up in Azure stays"] : []), ...(template ? [`${azureChanged ? "the" : "The"} GitHub secret ${ciSecretNames.tenantId} stays`] : [])].join(", and ");

  return `azine.json and ${ciWorkflowPath} were left as they were.${stays === "" ? "" : ` ${stays}; ${command} goes on from it.`}`;
}

/**
 * A first deploy's CI section: `ci init`'s Plan read
 * before the deploy, for the Project as the deploy will link it, at the
 * answers its questions gave, shown under the deploy's rows.
 */
export async function plannedCiSection(invocation: Invocation, at: { link: Link; root: string; answered: CiAnswers; login: Login }): Promise<CiSection> {
  const inherited = at.link.template === true ? (await findProjectFiles(at.root, invocation.io))?.read.template?.ci : undefined;
  const start = await startCi(ciInvocation(invocation), "azine ci init", { link: at.link, inherited, root: at.root, answered: at.answered, login: at.login, projected: { signIn: at.answered.signInRead ?? null } });

  return ciSectionOf(await planCiRun(start, at.answered));
}

/** A CI run's Plan as the deploy's `CI` section draws it. */
function ciSectionOf(run: CiRun): CiSection {
  const widePush = reading(run).registryWidePush;

  return { repository: `${run.repository.owner}/${run.repository.name}`, previews: run.previewsMode === "pull-request", setup: reading(run).setup, items: run.plan.items, holder: run.holder, branch: run.repository.defaultBranch, ...(widePush !== null && { registryWidePush: widePush }), ...(run.atRisk.length > 0 && { atRisk: run.atRisk }), ...(run.left.warnings.length > 0 && { warnings: run.left.warnings }) };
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

/** The workflow as a CI run leaves it: what became of it, and the write that does it, after azine.json's. */
type SettledWorkflow = { outcome: WorkflowOutcome; write(): Promise<void> };

/**
 * What becomes of the workflow: written unless the repository holds it
 * already; one that differs is replaced at a yes to its diff at a terminal,
 * or with --yes. A no keeps it; where the azine it pins can't read the
 * azine.json this run writes, the CI-pin question then moves its pin alone,
 * or stops with both files as they were.
 */
async function settleWorkflow(invocation: Invocation, at: { command: "ci init" | "ci update"; root: string; file: string; existing: string | null; written: string; azureChanged: boolean; template: boolean }): Promise<SettledWorkflow> {
  const { file, existing, written } = at;

  if (existing === written) return { outcome: "same", write: () => Promise.resolve() };

  if (existing !== null && invocation.values.yes !== true && invocation.interactive) {
    const leftAlone = leftAsTheyWere(`azine ${at.command}`, at.azureChanged, at.template);

    printWorkflowDiff(invocation.io, ciWorkflowPath, lineDiff(existing, written));

    if (!(await askNoByDefault(invocation.io, `Replace ${ciWorkflowPath}?`, new Cancelled("Aborted.", leftAlone)))) {
      const bump = await checkCiPin(invocation, { command: at.command, root: at.root, writes: ["azine.json"] }, new Cancelled("Cancelled.", leftAlone));

      if (bump === null) return { outcome: "kept", write: () => Promise.resolve() };

      return {
        outcome: "bumped",
        write: async () => {
          await bump.write();
          printBumped(invocation, bump);
        },
      };
    }
  }

  return {
    outcome: "written",
    write: async () => {
      await mkdir(dirname(file), { recursive: true });
      await writeAtomically(file, written);
    },
  };
}

/** The `ci-offer` notice: an agent's first deploy names the command, as nothing can ask. */
export const ciOfferNotice = { kind: "ci-offer", message: "Set up GitHub Actions for this Project with azine ci init.", command: "azine ci init" } as const;

/** Whether a first deploy names `azine ci init`: the Project's folder has a git remote on github.com, and it isn't known to be someone else's repository. */
export async function ciOffered(invocation: Invocation, root: string): Promise<boolean> {
  return "owner" in (await remoteRepository(root, invocation.io.env)) && !(await someoneElses(invocation, root));
}

/** How long a first deploy's CI questions wait for GitHub, each time they read it: they are on the way to a deploy, which goes on without an answer. */
const offerReadMs = 3_000;

/** `read` of GitHub with a login, for the CI questions of a first deploy: its answer, or why there is none, which never ends the deploy. */
async function onTheWay<T>(login: GitHubLogin, read: (signal: AbortSignal) => Promise<T>): Promise<{ answer: T } | { unread: string }> {
  const signal = AbortSignal.timeout(offerReadMs);

  try {
    return { answer: await read(signal) };
  } catch (error) {
    if (error instanceof AzineError && (error.code === "AUTH_FAILED" || error.details?.["githubSso"] === true)) return { unread: `GitHub refused the login from ${login.shown}` };

    if (error instanceof AzineError || signal.aborted) return { unread: "GitHub gave no answer" };

    throw error;
  }
}

/** The repository the git remote names, as `login` sees it: `answer` null where GitHub shows it none. */
const offerRepository = (invocation: Invocation, { owner, name }: GitHubRemote, login: GitHubLogin) => onTheWay(login, (signal) => githubClient(invocation, login.token, signal).repository(owner, name));

/**
 * Whether `root`'s remote is a repository the GitHub login already OK'd on
 * this machine can't push to, as after a plain clone of someone else's: CI
 * isn't offered there. False when azine can't tell, with no login OK'd or
 * GitHub not answering within `offerReadMs`: `ci init` checks it again.
 */
async function someoneElses(invocation: Invocation, root: string): Promise<boolean> {
  const login = await rememberedGithubLogin(invocation);
  const remote = await remoteRepository(root, invocation.io.env);

  if (login === null || !("owner" in remote)) return false;

  const read = await offerRepository(invocation, remote, login);

  return "answer" in read && read.answer !== null && !read.answer.push;
}

/**
 * Why `ci init` can't be set up from `root` on this machine, as the CI
 * offer's greyed-out Yes names it, or null when it can. Checked in the order a person fixes them: a git
 * repository, its remote, the remote on github.com, a GitHub login (OK'd
 * or not: the OK is asked at a yes). Reads only.
 */
async function ciRefusal(invocation: Invocation, root: string): Promise<string | null> {
  const { env } = invocation.io;

  const branch = await currentBranch(root, env);

  if ("reason" in branch && branch.reason === "no-git") return "not a git repository";

  const remote = await remoteRepository(root, env);

  if (!("owner" in remote)) return remote.reason === "no-remote" ? "no git remote" : `${plain(remote.remote)} isn't on github.com`;

  return (await githubLoginFound(invocation)) ? null : noGithubLogin;
}

const noGithubLogin = "no GitHub login (gh auth login or GH_TOKEN)";

/** What GitHub says of CI with a login: why it can't be set up there, or the repository with, for a Template, the secrets it has; so the Plan before the deploy reads GitHub no second time. */
type OnGitHub = { refused: string } | { refused: null; repository?: GitHubRepository; savedSecrets?: GitHubSecretHeld[] };

/**
 * Why `ci init`'s GitHub side would be refused with `login`, or null when
 * it wouldn't: GitHub shows the login no repository at `root`'s remote, or
 * one it can't push to, or for a Template (`isTemplate`) one it can't save
 * secrets in, or whose secrets deploy a Project already, which a first
 * deploy's isn't: the author's, after a plain clone; or GitHub gives no answer, which stops CI's setup and never
 * the deploy. With it, the repository as read, whose default branch the
 * workflow deploys production on (`ciWorkflow`).
 */
async function githubRefusal(invocation: Invocation, root: string, login: GitHubLogin, isTemplate: boolean): Promise<OnGitHub> {
  const remote = await remoteRepository(root, invocation.io.env);

  if (!("owner" in remote)) return { refused: null };

  const where = `${plain(remote.owner)}/${plain(remote.name)}`;
  const read = await offerRepository(invocation, remote, login);

  if ("unread" in read) return { refused: read.unread };

  const repository = read.answer;

  if (repository === null) return { refused: `GitHub shows the login from ${login.shown} no repository ${where}` };

  if (!repository.push) return { refused: `you can't push to ${where}` };

  if (!isTemplate) return { refused: null, repository };

  const saved = await onTheWay(login, (signal) => secretsIn(invocation, { repository, github: login }, signal).catch((error: Error) => (error instanceof AzineError && error.code === "GITHUB_SECRETS_REFUSED" ? null : Promise.reject(error))));

  if ("unread" in saved) return { refused: saved.unread };

  if (saved.answer === null) return { refused: `the login from ${login.shown} can't save secrets in ${where}` };

  if (copyAtRisk({}, repository.id, saved.answer) !== null) return { refused: `the secrets of ${where} already deploy a Project: give a copy a repository of its own` };

  return { refused: null, repository, savedSecrets: saved.answer };
}

/** What `githubRefusal` read, as the CI answers carry it. */
const readOnGitHub = (github: OnGitHub): Pick<CiAnswers, "repository" | "savedSecrets"> => (github.refused !== null ? {} : { ...(github.repository !== undefined && { repository: github.repository }), ...(github.savedSecrets !== undefined && { savedSecrets: github.savedSecrets }) });

/** `githubRefusal` for a yes with no GitHub login OK'd: `ci init` needs one, so the yes can't stand. */
async function withoutLogin(invocation: Invocation): Promise<{ refused: string }> {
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

/** What a first deploy's person answered up front for `ci init`: the GitHub login they OK'd, whether CI deploys Previews, and how Previews sign in when it was asked; `okGiven` when the login's OK was given in these questions, remembered once the deploy is confirmed; `repository`, and for a Template `savedSecrets`, as the questions read them. */
export type CiAnswers = {
  github: GitHubLogin | null;
  previews: CiPreviews;
  signIn: SignIn | undefined;
  okGiven?: boolean;
  repository?: GitHubRepository | undefined;
  savedSecrets?: GitHubSecretHeld[] | undefined;
  /** The person was asked about the public repository, and lets it have the Azure details. */
  publicSaid?: boolean;
  /** A first deploy's `--preview-access` and `--preview-registration`. */
  previewAccess?: PreviewAccess | undefined;
  previewRegistration?: PreviewRegistration | undefined;
  /** The client ID the person gave for each registration the Previews need, where the login may not create one: its key as `previewRegistrationsWanted` gives it. */
  previewBrought?: { key: string; clientId: string }[] | undefined;
  /** Who may open the Previews of each App limited to people, by its name. */
  previewPeople?: Record<string, PreviewPeople> | undefined;
  /** What "Sign-in on Previews" was drawn from, for the CI section a first deploy's Plan shows. */
  signInRead?: CiSignInReading | undefined;
};

/** What the questions on the Previews' login are drawn from before a first deploy: the Project's name and the client ID of its registration given in the flow, each App with its production access, the tenant, and the Graph client where the login may not create registrations (null where it may). */
export type PreviewLoginReading = { naming: RegistrationNaming; clientId: string | undefined; apps: PreviewAccessApp[]; tenant: Tenant; refused: { graph: GraphClient } | null };

/** A flow's answers that hold the CI questions': `ci` undefined where they weren't asked, null at a no. `keepsDetails`: the answer on a public repository (public-repo.tsx), which makes the Project a Template. */
export type CiHeld = { ci?: CiAnswers | null; keepsDetails?: boolean };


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
  /** What a copy's azine.json says of CI, as its author chose it: taken where it can be, never asked again. */
  inherited: InheritedCi;
  /** How many Apps the deploy may have: as many as there can be registrations to ask about. */
  apps: number;
  previewLogin: (answers: T) => Promise<PreviewLoginReading>;
  /** Production's list of an App limited to people, as the deploy leaves it. */
  productionPeople: (answers: T, app: PreviewAccessApp) => Promise<ProductionPeople>;
  signIn: (answers: T) => Promise<CiSignInReading | null>;
};

const offerQuestion = "Set up GitHub Actions?";

/** Where an answer nobody was asked for came from. */
const fromAzineJson = "from azine.json";

/** `value` where a question's `options` have it and it isn't refused; else null. */
function pickable<V extends string>(options: readonly Option<V>[], value: V | undefined): V | null {
  return options.find((option) => option.value === value && option.refused === undefined)?.value ?? null;
}


/**
 * The CI questions of a first production deploy at a terminal, in the
 * question flow before the Plan: each an ordinary question,
 * esc going back to the one before it, and a no to "Deploy to
 * production?" coming back to the last one asked. None is asked in a
 * repository known to be someone else's (`someoneElses`).
 *
 * "Set up GitHub Actions?": No and Yes, starting on No, Yes greyed out
 * with the reason when `root` and this machine can't set CI up
 * (`ciRefusal`, then `checks.azure`, then `githubRefusal` with a login
 * already OK'd: every check before the question, never after the deploy).
 * At a yes: the GitHub login's OK for each source found when this machine
 * has none, and the repository read with it (refused, or no OK given: the
 * answer turns to no, with why); "Make a Preview for each pull
 * request?", Yes greyed out where `checks.previews` says why; with
 * Previews on and an App that uses a login, "Sign-in on Previews", its
 * per-preview answer only for a login that can make the grant. What a
 * copy's azine.json says of Previews isn't asked, unless it can't be had.
 */
export function ciOfferQuestions<T extends CiHeld>(invocation: Invocation, root: string, checks: CiChecks<T>): Question<T>[] {
  const theirs = once(() => someoneElses(invocation, root));
  // A Template's CI needs a login that can save secrets: the folder's already, or the Project the answers make one.
  const onGitHub = async (answers: T, login: GitHubLogin) => githubRefusal(invocation, root, login, answers.keepsDetails === true || ((await findProjectFiles(root, invocation.io))?.read.template ?? null) !== null);

  const offer: Question<T> = {
    id: "ci-offer",
    reading: "Checking whether GitHub Actions can be set up…",
    async ask(answers) {
      if (!checks.offered(answers) || (await theirs())) return skip(answers);

      const remembered = await rememberedGithubLogin(invocation);
      const local = (await ciRefusal(invocation, root)) ?? (await checks.azure(answers));
      const github = local === null && remembered !== null ? await onGitHub(answers, remembered) : null;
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
              answer: () => ({ answers: { ...answers, ci: { github: remembered, previews: "pull-request", signIn: undefined, ...(github !== null && readOnGitHub(github)) } }, line: null }),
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
              { key: "no", label: "No", detail: "GitHub Actions can't be set up without it", answer: () => ({ answers, line: null }) },
            ],
            start: "yes",
          },
        };
      },
    }),
  );

  // The OK just given: GitHub read with it now, still before the deploy; refused, or with no OK given, the yes turns to no with why. Draws the
  // choice's one row.
  const read: Question<T> = {
    id: "ci-github-read",
    reading: "Reading the GitHub repository…",
    async ask(answers) {
      const ci = yesOf(answers);

      if (ci === null) return skip(answers);

      const github = ci.github === null ? await withoutLogin(invocation) : ci.okGiven === true ? await onGitHub(answers, ci.github) : null;

      if (github !== null && github.refused !== null) return { auto: { answers: { ...answers, ci: null }, line: githubActionsLine(false, github.refused) } };

      const settled = { ...ci, ...(github !== null && readOnGitHub(github)) };

      return { auto: { answers: { ...answers, ci: settled }, line: githubActionsLine(true, undefined, settled.repository?.defaultBranch) } };
    },
  };

  const previews: Question<T> = {
    id: "ci-previews",
    reading: "Reading the Preview group…",
    async ask(answers) {
      const ci = yesOf(answers);

      if (ci === null) return skip(answers);

      const said = checks.inherited?.previews;
      const refused = said === "off" ? null : await checks.previews(answers);

      if (said !== undefined && refused === null) return { auto: { answers: { ...answers, ci: { ...ci, previews: said } }, line: previewsLine(said, fromAzineJson) } };

      return chooseInFlow({ title: previewsQuestion, options: previewsOptions(refused), start: refused === null ? "pull-request" : "off", answered: (value) => previewsLine(value, refused ?? undefined) }, (value) => ({ ...answers, ci: { ...ci, previews: value } }));
    },
  };

  return [offer, ...oks, read, previews];
}

/**
 * The questions on how Previews sign in, at a first deploy's yes to the CI
 * offer with Previews on, after the env files (first Previews, then the keys
 * they get, then their login): "Who may open the Previews?" where an App
 * serving requests is public in production, unless --preview-access says; the
 * client ID of each registration they need where the login may not create one,
 * "People you choose" greyed out; "Who may open <app>'s Previews?" for each App
 * limited to people, unless --preview-people says; then "Sign-in on Previews"
 * where an App's Previews use a login, its "Production only" dropped where the
 * Previews have a login of their own. What a copy's azine.json says of them
 * isn't asked, unless this login or these Apps can't have it.
 */
export function ciPreviewLoginQuestions<T extends CiHeld>(invocation: Invocation, checks: CiChecks<T>): Question<T>[] {
  const command = "azine deploy";
  const flagged = { access: previewAccessFlag(invocation, command), registration: previewRegistrationFlag(invocation, command), people: previewPeopleFlag(invocation, command) };
  const withCi = (answers: T, ci: CiAnswers): T => ({ ...answers, ci });

  const access: Question<T> = {
    id: "ci-preview-access",
    reading: "Reading your tenant…",
    async ask(answers) {
      const yes = yesOf(answers);

      if (yes === null || yes.previews === "off") return skip(answers);

      // --preview-registration, which nothing asks for: the questions after this one name the registration it picks.
      const registration = flagged.registration ?? checks.inherited?.previewRegistration;
      const ci: CiAnswers = { ...yes, ...(registration !== undefined && { previewRegistration: registration }) };

      if (flagged.access !== undefined) return skip(withCi(answers, { ...ci, previewAccess: flagged.access }));

      const reading = await checks.previewLogin(answers);

      if (!asksPreviewAccess(reading.apps)) return skip(withCi(answers, ci));

      const refused = reading.refused === null ? null : `${plain(reading.tenant.name)} doesn't let your login create app registrations`;

      const options = previewAccessOptions(reading.tenant, refused);
      const said = pickable(options, checks.inherited?.previewAccess);

      if (said !== null) return { auto: { answers: withCi(answers, { ...ci, previewAccess: said }), line: previewAccessLine(said, reading.tenant, fromAzineJson) } };

      return chooseInFlow({ title: previewAccessTitle, options, start: "public", answered: (value) => previewAccessLine(value, reading.tenant) }, (value) => withCi(answers, { ...ci, previewAccess: value }));
    },
  };

  // The registrations the Previews need that the deploy leaves to be made, as the answers so far have them.
  const toMake = (reading: PreviewLoginReading, ci: CiAnswers) =>
    previewRegistrationsWanted({ naming: reading.naming, clientId: reading.clientId }, reading.apps, { previewAccess: ci.previewAccess, previewRegistration: ci.previewRegistration }).filter((entry) => entry.clientId === undefined);

  // One per registration: as many as the Apps, each limited to people, or one fewer and the one the others share. The first drops the answers before it.
  const clientIds = Array.from(
    { length: checks.apps },
    (_, index): Question<T> => ({
      id: `ci-preview-client-id:${String(index)}`,
      reading: "Reading what your login may do in Entra…",
      async ask(answers) {
        const ci = yesOf(answers);

        if (ci === null) return skip(answers);

        const { previewBrought, ...rest } = ci;
        const before = (previewBrought ?? []).slice(0, index);
        const kept = withCi(answers, { ...rest, ...(before.length > 0 && { previewBrought: before }) });

        if (ci.previews === "off") return skip(kept);

        const reading = await checks.previewLogin(answers);
        const missing = reading.refused === null ? undefined : toMake(reading, ci)[index];

        if (reading.refused === null || missing === undefined) return skip(kept);

        return {
          name: clientIdPrompt<T>(
            reading.refused.graph,
            reading.tenant,
            (given) => withCi(answers, { ...rest, previewBrought: [...before, { key: missing.key, clientId: given.clientId }] }),
            `${plain(reading.tenant.name)} doesn't let your login create app registrations · ask your platform team for one`,
            previewRegistrationFor(missing, { production: [reading.clientId, ...reading.apps.map((app) => app.clientId)], previews: before.map((given) => given.clientId) }),
          ),
        };
      },
    }),
  );

  // Who may open the Previews of each App limited to people, one App after another.
  const people = Array.from(
    { length: checks.apps },
    (_, index): Question<T> => ({
      id: `ci-preview-people:${String(index)}`,
      reading: "Reading who can sign in…",
      async ask(answers) {
        const ci = yesOf(answers);

        if (ci === null || ci.previews === "off" || flagged.people !== undefined) return skip(answers);

        const reading = await checks.previewLogin(answers);
        const limited = reading.apps.filter((app) => app.access === "people" && toMake(reading, ci).some((entry) => entry.key === appPreviewsKey(app.app)));
        const app = limited[index];

        if (app === undefined) return skip(answers);

        const production = await checks.productionPeople(answers, app);

        return chooseInFlow(
          { title: previewPeopleTitle(app.app), options: previewPeopleOptions(app.app, production), start: "refused" in production ? "me" : "production", answered: (value) => previewPeopleLine(app.app, value) },
          (value) => withCi(answers, { ...ci, previewPeople: { ...ci.previewPeople, [app.app]: value } }),
        );
      },
    }),
  );

  const signIn: Question<T> = {
    id: "ci-sign-in",
    reading: "Reading who may change the app registration…",
    async ask(answers) {
      const ci = yesOf(answers);

      if (ci === null || ci.previews === "off") return skip(answers);

      const reading = await checks.signIn(answers);

      if (reading === null) return skip(answers);

      // Previews with a login of their own follow up with the wildcard line or each Preview's URI: "Production only" is dropped.
      const ownLogin = ci.previewAccess !== undefined && needsLogin(ci.previewAccess) && asksPreviewAccess((await checks.previewLogin(answers)).apps);
      const shown = signInChoices(reading.read, reading.line, reading.identity, reading.apps, !ownLogin);

      const settle = (value: SignIn) => ({ ...answers, ci: { ...ci, signIn: value, signInRead: reading } });
      const said = pickable(shown.options, checks.inherited?.signIn);

      return said === null ? chooseInFlow({ ...shown, start: "wildcard" }, settle) : { auto: { answers: settle(said), line: shown.answered(said, fromAzineJson) } };
    },
  };

  return [access, ...clientIds, ...people, signIn];
}

/**
 * The reading "Sign-in on Previews" is drawn from before a first deploy
 * for the registrations the Previews sign in with, each with the client ID
 * of one brought (none: the deploy or its CI step makes it, the person its
 * owner); null where no App uses a login. The Environment's wildcard line where it is there
 * already (`environmentId`); the Previews' CI identity isn't made yet.
 */
export async function ciSignInReading(
  invocation: Invocation,
  credential: Parameters<typeof armDeps>[1],
  project: { naming: Naming; environmentId: string | null },
  registrations: PreviewRegistrationWanted[],
): Promise<CiSignInReading | null> {
  if (registrations.length === 0) return null;

  const brought = registrations.flatMap((entry) => (entry.clientId === undefined ? [] : [{ clientId: entry.clientId, name: entry.clientId, apps: entry.apps }]));
  const made = registrations.flatMap((entry) => (entry.clientId === undefined ? [{ name: entry.name, apps: entry.apps }] : []));

  const deps = armDeps(invocation, credential);
  const read = await readSignIn(graphClient(deps, invocation.cloud), { registrations: brought, principalId: null, made });
  const line = await environmentWildcard(new ArmClient(deps, invocation.cloud), project.environmentId);
  const identity = (await ciIdentityChoice(project.naming, "preview")).name;

  return { read, line, identity, apps: registrations.flatMap((entry) => entry.apps) };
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
 * The end of a first deploy at a terminal that offered CI: at a no, the
 * command for later; at a yes, `ci init` with the deploy's login flags and
 * the answers given up front, its Plan applied with no second question;
 * its failure is told as ci init's, the deploy done, and what the deploy
 * left for the end (`end`) is said after it, also when ctrl+c stops it.
 */
export async function finishCiOffer(invocation: Invocation, answers: CiAnswers | null, end: DeployEnd, deploy?: CiFromDeploy): Promise<number> {
  const { io } = invocation;
  const command = commands["ci init"];

  if (answers === null) {
    io.stdout("  Run azine ci init to set up GitHub Actions later.\n");

    return 0;
  }

  // ci init's part, set off from the deploy's end; under a deploy that showed its rows, the outcome follows the deploy's.
  if (deploy === undefined) io.stdout("\n");

  const stopListening = io.processes.onStop(() => io.stdout(`\n  Stopped. GitHub Actions may be half set up: run azine ci init to go on.\n  Next: commit ${end.commit}.\n${end.keep === null ? "" : `  ! ${end.keep.message}\n`}`));

  try {
    // GitHub is read again: the deploy may have taken a while.
    const { repository: _read, savedSecrets: _saved, ...answered } = answers;

    await setUpCi(ciInvocation(invocation), "ci init", answered, deploy, end);

    return 0;
  } catch (cause) {
    if (cause instanceof Cancelled) {
      printCancelled(io, cause);
      printDeployEnd(io, end);

      return 130;
    }

    const error = toAzineError(cause, io.env);

    io.stderr(describeEnvelope(envelopeFor(error, command), io));
    printDeployEnd(io, end);

    return exitCodeFor(error.code);
  } finally {
    stopListening();
  }
}

/** A deploy's invocation as `ci init` runs within it: the login flags, and the Previews' login's, carried over. */
function ciInvocation(invocation: Invocation): Invocation {
  const loginNames = new Set([...loginFlags.map((flag) => flag.name), "preview-access", "preview-registration", "preview-people"]);
  const values = Object.fromEntries(Object.entries(invocation.values).filter(([name]) => loginNames.has(name)));

  return { ...invocation, command: commands["ci init"], positionals: [], values };
}

/**
 * Whether CI deploys Previews: `--previews`, else what
 * azine.json saved (a later run keeps it), else `pull-request`. Any other
 * value is INVALID_ARGUMENTS, before any read of Azure.
 */
export function previewsOf(named: string | undefined, saved: CiPreviews | undefined, command: string): CiPreviews {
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
  // One that several Apps' Previews share is given once, with all of them.
  const byId = new Map<string, { clientId: string; name: string; apps: string[] }>();

  for (const { clientId, name, apps } of previewRegistrationsOf(link)) {
    if (clientId === undefined) continue;

    const had = byId.get(clientId);

    byId.set(clientId, had === undefined ? { clientId, name, apps } : { ...had, apps: [...had.apps, ...apps] });
  }

  return [...byId.values()];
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

/** The CI azine.json says is set up: `ci` with its repository. */
type SavedCi = NonNullable<Link["ci"]>;

function ciPorts(invocation: Invocation, login: Login) {
  const deps = armDeps(invocation, login.credential);

  return { arm: new ArmClient(deps, invocation.cloud), graph: graphClient(deps, invocation.cloud) };
}

/** What `readCi` reads of CI as it was set up, for a command that changes nothing of it: a registry-wide push counts as accepted. How Previews sign in is `ci update`'s, which reads Entra: this reads Azure alone. */
async function savedCiInput(arm: ArmClient, link: Link, ci: SavedCi, login: Login, defaultBranch: string): Promise<CiInput> {
  const previews = await linkedPreviewGroup(arm, link);

  return {
    naming: namingOf(link),
    production: link.stages.production,
    previewGroup: ci.previews === "off" ? null : { subscription: previews.subscription, name: previews.name },
    repository: { ...ci.repository, defaultBranch },
    tags: link.tags,
    signsIn: false,
    previewsOff: null,
    registrations: loginRegistrations(link),
    made: [],
    tenantFallback: login.tenants[0],
    registryWidePush: { accepted: true, run: "update" },
  };
}

/** The two workflows of a Project whose CI is set up, the one that names the GitHub secrets and the one that holds the IDs, and those IDs. */
export type CiWorkflows = { withSecrets: string; withIds: string; ids: CiIds };

/**
 * Both workflows, from Azure as it is now, which is only read: `azine
 * template` writes one in the other's place. CI_NOT_SET_UP where a CI
 * identity is gone, which `azine ci update` makes again.
 */
export async function ciWorkflowsOf(invocation: Invocation, login: Login, at: { link: Link; ci: SavedCi; repository: GitHubRepository; folder: string; command: string }): Promise<CiWorkflows> {
  const { link, ci, repository, folder, command } = at;
  const ports = ciPorts(invocation, login);
  const reading = await readCi(ports, { ...(await savedCiInput(ports.arm, link, ci, login, repository.defaultBranch)) });
  const choices = { signIn: ci.signIn, savedSignIn: ci.signIn, workflow: { existing: null, runner: ci.runner ?? defaultRunner, folder, version: azineVersion } };
  const withIds = planCi(reading, choices).workflow;
  const withSecrets = planCi(reading, { ...choices, savedSecrets: [] }).workflow;
  const { production, preview } = reading.read.ids;

  if (withIds === null || withSecrets === null || production == null) {
    throw new AzineError("CI_NOT_SET_UP", `A CI identity of ${plain(link.name)} isn't in Azure any more, so its workflow can't sign in; nothing was changed`, { hint: `run azine ci update, which makes it again. Then run ${command} again` });
  }

  return { withSecrets, withIds, ids: { tenantId: reading.tenantId, production: production.clientId, preview: preview?.clientId ?? null } };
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

  const ports = ciPorts(invocation, login);
  const { arm } = ports;
  // The registry-wide push is refused below once the deploy has CI rows to apply: a deploy that changes nothing of CI's goes on.
  const reading = await readCi(ports, await savedCiInput(arm, link, ci, login, ""), { savedBranch: true });
  const planned = planCi(reading, { signIn: ci.signIn, savedSignIn: ci.signIn, workflow: { existing: null, runner: ci.runner ?? defaultRunner, folder: "", version: azineVersion } });
  const items = planned.azurePlan.items.filter((item) => item.action !== "keep");

  if (items.length === 0) return null;

  const widePush = reading.registryWidePush;

  if (widePush !== null && ci.registryWidePush !== "accepted") throw registryPushUnscoped(widePush, "update");

  // The line under the rows only where one of them is an assignment on that registry.
  const shownWide = widePush !== null && items.some((item) => item.kind === "ci-grant" && item.stage === "preview" && item.scope?.toLowerCase() === widePush.toLowerCase());
  const section: CiSection = { repository: `${ci.repository.owner}/${ci.repository.name}`, previews: ci.previews === "pull-request", setup: reading.setup, items, holder: { items: [], set: [] }, branch: reading.repository.defaultBranch, ...(shownWide && { registryWidePush: widePush }) };
  const remade = items.some((item) => (item.kind === "preview-group" || item.kind === "ci-identity") && item.action === "create");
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
