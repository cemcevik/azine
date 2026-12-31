// Showing a deploy's Plan, with its env and logins, and the confirmation it waits for.

import { apiVersions, ArmClient, askedScopesFor, AzineError, buildValuesOf, namedPreviewGroup, planEnvHolder, planTags, requiredTags, envMissing, heldWrites, isAppResource, isOnProduction, keyScopesFor, managedEnvironment, needsConfirmation, previewRegistrationsWanted, productionKeys, recreatedApps, recreatedReason, sharesKind, shellNameNotices, targetNamed, unchangedApps, isJob, projectPreviewGroup, whenRefused, withInternalApps, withRegistrations } from "@azine/engine";
import { genericNotice, routeSummary } from "./build/route.ts";
import { deployConfirmCase, deployConfirmError } from "./commands/deploy.ts";
import { jobsLeftOutNotice } from "./deploy-apps.ts";
import { answeredByTemplate, copyAlert, copyNetworkNotices, isCopy, newCopyNotice } from "./deploy-copy.tsx";
import { appRegistrationFlagOf, createRefusedReader, flaggedRegistration, graphOf, loginQuestions, makeRegistrations, makesRegistration, tenantReader, loginRows } from "./deploy-logins.tsx";
import { confirmDeploy, nothingCreated, planReading, printNoQuestion, printPlan, goneFromAzure, whileReadingPlan } from "./deploy-screens.tsx";
import { planSummary } from "./deploy-state.ts";
import { armDeps } from "./deps.ts";
import { hasEnvFiles, hintedEnvFiles, needsEnvChoice } from "./env-files.ts";
import { envFilesPrompt } from "./env-questions.tsx";
import { scopeFlag } from "./env-scopes.ts";
import { scopesInFlow, scopesLine, withoutLeftOut } from "./tui/scope-grid.tsx";
import { GroupsInTurn, QuestionGroup } from "./tui/question-groups.ts";
import { publicRepoQuestion } from "./public-repo.tsx";
import { visibilityNotices } from "./public-repo-notices.ts";
import { sectionAlone } from "./ci-init-screens.tsx";
import { ciOfferQuestions, ciPreviewLoginQuestions, ciRightsRefusal, ciSignInReading, plannedCiSection, plannedCiUpdate, previewsRefusal, registryPushRefusal } from "./ci-init.ts";
import { inCiMode } from "./login/github-actions.ts";
import { linkAfterDeploy } from "./deploy-apply.ts";
import { ownKeptForPreviews, previewDeployLogins, signsInByWildcard } from "./preview-access.tsx";
import { applyAddedPreviews, settleAddedPreviews } from "./deploy-previews.tsx";
import type { AddedPreviews, AddedReads } from "./deploy-previews.tsx";
import { madeByThisDeploy, readProductionPeople } from "./preview-people.tsx";
import { previewKeysMissingNotice, productionOnlyKeys } from "./preview-env.ts";
import { goBackOver, whileWorking } from "./tui/look.tsx";
import { askedAny, askQuestions, linesOfAnswers, newTrail, skip } from "./tui/questions.tsx";
import { askAtTerminal, buildAlone, decidedBuild } from "./deploy-ask.ts";
import { envAbout, envStoreOf, firstEnv, keyScopes, movedEnv } from "./deploy-env.ts";
import { envValuesQuestion, envValuesRequired, keysWithFileValue, keysWithout, namesEnvKeys, noValueNotices, wantedKeys, withGiven } from "./deploy-env-values.tsx";
import { runsInCi } from "./env-flags.ts";
import { readPlan, savedOf } from "./deploy-read-plan.ts";
import { otherAppsOf, refuseInternalOnFunctions, roleReader } from "./internal-access.ts";
import { askTagsAlone, tagQuestions, tagsToAsk, tagsWithoutAsking, withAnswers } from "./deploy-tags.tsx";
import { askConflicts, driftConflictError, hasConflicts } from "./deploy-conflicts.tsx";
import { addressedApps, addressesToAsk, addressNotices, addressQuestions, addressReading, answeredAddresses, localAddressNotices } from "./deploy-addresses.tsx";
import { addressScopes, addressValues, checkFirstEnv, planAddresses, withAddresses } from "@azine/engine";
import { join } from "node:path";

import type { EnvValueAnswers, ListAnswers, WantedKey } from "./deploy-env-values.tsx";
import type { PlacedKeys } from "./deploy-env.ts";
import type { AddressAnswers, AppAddresses } from "./deploy-addresses.tsx";
import type { LoginAnswers } from "./deploy-logins.tsx";
import type { CiAnswers, CiChecks, CiHeld, CiUpdate } from "./ci-init.ts";
import type { CiSection } from "./ci-init-screens.tsx";
import type { PreviewKeys } from "./preview-env.ts";
import type { ConflictPicks } from "./deploy-conflicts.tsx";
import type { TagAnswers } from "./deploy-tags.tsx";
import type { PreviewSideAnswers } from "./preview-questions.ts";
import type { BuildAnswer } from "./build-question.tsx";
import type { ChosenBuild } from "./build/choice.ts";
import type { Invocation } from "./cli.ts";
import type { LoginAsked } from "./deploy-logins.tsx";
import type { FirstDeployAnswers } from "./deploy-screens.tsx";
import type { DeployNotice } from "./deploy-state.ts";
import type { HeldWrite, KeyScopes } from "@azine/engine";
import type { Login } from "./login/logins.ts";
import type { Question, Trail } from "./tui/questions.tsx";
import type { Access, Link, PreviewAccessApp, AzureEnv, EnvFileText, EnvKey, EnvMissingKey, EnvStore, EnvValue, Plan, PlanAction, PlanItem, TagValues } from "@azine/engine";
import type { UntickedScopes } from "./tui/scope-grid.tsx";
import type { DeployApp, Settled } from "./deploy-settled.ts";
import type { FlagValues } from "./flag-values.ts";
import type { Planned, PlannedApp } from "./deploy-read-plan.ts";

/** What a person is asked once the Plan is read: among a first deploy's own questions, or in a flow of their own where flags answered those, or the Project is linked. */
export type LateAnswers = TagAnswers &
  LoginAnswers &
  CiHeld &
  AddressAnswers &
  EnvValueAnswers & {
    /** The env files ticked for each new App, by what it is asked as (`askedAs`). */
    envFiles?: Record<string, EnvFileText[]>;
    /** Each App's key scopes, by what it is asked as: absent where the grid wasn't asked. */
    scopes?: Record<string, KeyScopes>;
  };

/** A deploy's questions up to a yes to its Plan, and what they found: the same while a person goes back and forth between them. */
export type InFlow = {
  /** The groups of questions below, asked in this order: esc and a no to the Plan go back over them. */
  groups: GroupsInTurn;
  /** A first deploy's questions, or those on the Environment and registry of a linked Project's first Container App. */
  first: QuestionGroup<FirstDeployAnswers, Awaited<ReturnType<typeof askAtTerminal>>>;
  /** Where the image is built, where `first` didn't ask it. */
  build: QuestionGroup<BuildAnswer, ChosenBuild>;
  /** What is asked once the Plan is read, where it isn't among `first`. */
  late: QuestionGroup<LateAnswers>;
  /** The questions on the Previews of an App this deploy adds. */
  addedPreviews: QuestionGroup<PreviewSideAnswers, AddedPreviews | null>;
  /** The required tags of a Preview group this deploy makes. */
  previewTags: QuestionGroup<TagAnswers, Record<string, TagValues>>;
  /** The settings changed both in azine.json and in Azure, asked under the Plan. */
  conflicts: Trail<ConflictPicks>;
  planned: Planned | null;
  /** The answers `planned` was read with, where the Plan isn't read among the questions: read again when they change. */
  readWith: { asked: FirstDeployAnswers | null; build: ChosenBuild } | null;
  /** The Plan and its choices as read, before a showing's logins, tags and env holder went on them. */
  asRead: { planned: Planned; plan: Plan; choices: Planned["choices"] } | null;
  /** What was unticked in each App's scope grid, by what it is asked as: a grid gone back to shows it so. */
  unticked: Map<string, UntickedScopes>;
  /** The rows of the list of env values as they were left. */
  values: ListAnswers;
  /** What was read for `addedPreviews`. */
  previewsRead?: AddedReads;
  /** The CI questions' answers: undefined when they weren't asked, null at a no. */
  ci?: CiAnswers | null;
  /** CI's section of the Plan last shown: what a yes to GitHub Actions sets up after the deploy. */
  ciSection?: CiSection;
  /** A later deploy's CI rows to bring up to date after it. */
  ciUpdate?: CiUpdate;
};

/** Before anything is asked; `earlier`, one left for a question before all of these: each starts on what was answered and typed there. */
export function newInFlow(invocation: Invocation, link: Link | null, earlier: InFlow | null): InFlow {
  const conflicts = newTrail<ConflictPicks>();

  for (const [id, pick] of earlier?.conflicts.memory ?? []) conflicts.memory.set(id, pick);

  return {
    groups: new GroupsInTurn(invocation.io, invocation.askedBefore === true),
    // A first deploy's questions draw the login, Detected and every answer again themselves.
    first: new QuestionGroup<FirstDeployAnswers, Awaited<ReturnType<typeof askAtTerminal>>>({ drawsAll: link === null }).startingOn(earlier?.first),
    build: new QuestionGroup<BuildAnswer, ChosenBuild>().startingOn(earlier?.build),
    late: new QuestionGroup<LateAnswers>().startingOn(earlier?.late),
    addedPreviews: new QuestionGroup<PreviewSideAnswers, AddedPreviews | null>().startingOn(earlier?.addedPreviews),
    previewTags: new QuestionGroup<TagAnswers, Record<string, TagValues>>().startingOn(earlier?.previewTags),
    conflicts,
    planned: null,
    readWith: null,
    asRead: null,
    unticked: earlier?.unticked ?? new Map(),
    values: earlier?.values ?? new Map(),
  };
}

/** An App's own resource in the Plan (its Container App, job or Function App): the one App resource with one App, the App's own with several. */
export function appItemOf(plan: Plan, app: string): PlanItem | undefined {
  return plan.items.find((entry) => isAppResource(entry.kind) && (entry.app === undefined || entry.app === app));
}

/** `--scope` where the deploy uploads no key it could place: refused, as `--env-file` is, so no one believes a later deploy or a Preview's moved a key. */
function refuseLateScope(values: FlagValues, plan: Plan, apps: readonly string[]): void {
  const preview = plan.stage.kind === "preview";

  if (scopeFlag(values) === undefined || (!preview && apps.some((app) => createsApp(plan, app)))) return;

  const why = preview ? "production's first deploy: a Preview gets the keys that apply to Preview" : "a first deploy: this deploy makes no new App, and a later deploy never changes where keys apply";

  throw new AzineError("INVALID_ARGUMENTS", `--scope is read only on ${why}; nothing was deployed`, {
    hint: "run azine deploy again without --scope; azine env set with --prod, --preview or --development writes a key's value for that scope and adds the scope to the key",
  });
}

/** Whether the Plan creates the App's own resource: its first deploy, whose env is chosen now. */
function createsApp(plan: Plan, app: string): boolean {
  return appItemOf(plan, app)?.action === "create";
}

/** Whether every file `--env-file` names for `app` also goes to a new App of its folder: the files are for that one's first deploy, so `app`, in Azure already, isn't refused for them. */
function namedForNew(plan: Plan, apps: readonly PlannedApp[], app: PlannedApp): boolean {
  const { choice, recorded } = app.env;

  if (recorded !== undefined || choice?.kind !== "named" || choice.paths.length === 0) return false;

  const given = apps.filter((other) => other.folder === app.folder && other.movedFrom === undefined && createsApp(plan, other.detected.app)).flatMap((other) => (other.env.recorded === undefined && other.env.choice?.kind === "named" ? other.env.choice.paths : []));

  return choice.paths.every((path) => given.includes(path));
}

/** One App as the deploy goes ahead with it: its keys a first deploy uploads (none on a later one) and the files they are from, from the Project's root, the env its build gets, and the env its existing Container App runs with (null for a new one). */
type ShownApp = PlannedApp & { envKeys: EnvValue[]; envFiles: string[]; buildEnv: { name: string; value: string }[]; running: AzureEnv | null; /** Each uploaded key's scopes, null when none was uploaded; and the values for the env holder. */ scopes: KeyScopes | null; held: HeldWrite[]; /** The keys that stand for another App's address, on a first deploy. */ addresses: AppAddresses };

/** What a deploy goes ahead with once its Plan is shown, and confirmed where it asks. */
type Shown = {
  login: Login;
  planned: Planned;
  /** Every App the Plan deploys, the first among them. */
  apps: ShownApp[];
  notices: DeployNotice[];
  /** Who may visit each App once deployed, by its name. */
  access: Map<string, Access>;
  /** Whether a public repository keeps the Azure details out; undefined where that wasn't asked. */
  keepsDetails: boolean | undefined;
  /** azine.json with the Previews' registrations this deploy made or was given. */
  saved: (link: Link) => Link;
};

/** Each App's name and the Target it goes to. */
const targetsOf = (apps: readonly PlannedApp[]) => apps.map(({ detected }) => ({ name: detected.app, target: detected.route.target }));

/**
 * The questions, the Plan, and its question: what the deploy goes ahead
 * with. Run by `inFlow.groups`, which runs it again from the top when a
 * person goes back, by esc at a group's first question or by no to the
 * Plan: what was answered before the question gone back to isn't asked again.
 */
export async function showPlan(invocation: Invocation, settled: Settled, inFlow: InFlow): Promise<Shown> {
  const { io, values } = invocation;
  const { groups } = inFlow;
  const { link, template, listed, env } = settled;
  const copy = isCopy(template);
  // The scopes a Template's azine.json gives an App's keys, a copy's or its first deploy's run again: nothing asks them.
  const savedScopes = (app: DeployApp): KeyScopes => (namesEnvKeys(settled) ? (app.linked?.env ?? {}) : {});
  // The ARM client a login reads Azure with, its requests in the deploy's log.
  const loggedArm = (signedIn: Login) => new ArmClient({ ...armDeps(invocation, signedIn.credential), logger: settled.log.logger }, invocation.cloud);

  // A person's first deploy reads the Plan once the questions before it are answered, asking nothing: the login questions and the env
  // files after it hang on what it found, kept in inFlow. Going back past it and on again reads the Plan again.
  const planQuestion: Question<FirstDeployAnswers> = {
    id: "plan",
    reading: planReading(settled.log),
    async ask(answers) {
      inFlow.planned = await readPlan(invocation, settled, answers.login, answers, answers.build ?? decidedBuild(settled.build));

      // The tags to ask right after: how many there are is known only now.
      const { tagsToAsk } = inFlow.planned;

      return { auto: { answers: tagsToAsk.length === 0 ? answers : { ...answers, tagsToAsk }, line: null } };
    },
  };

  // An App as the Plan read last has it, by the answers so far; undefined for one unticked.
  const plannedOf = ({ askedAs }: DeployApp) => inFlow.planned?.apps.find((entry) => entry.askedAs === askedAs);

  const several = settled.apps.length > 1;

  // What App `planned` uploads by the answers so far: the keys of its env files, or of the App whose place it takes; null where it exists already, or on a Preview, whose env comes with the env holder.
  const envOf = async (planned: PlannedApp, answers: LateAnswers) => {
    if (settled.stage.kind === "preview" || inFlow.planned === null) return null;

    const { plan, choices, appEnvOf } = inFlow.planned;

    // A new App beside one moved to another Target gets the env that App runs with, not its files.
    if (planned.movedFrom !== undefined) return movedEnv(planned.movedFrom, choices, appEnvOf);

    const creates = createsApp(plan, planned.detected.app);

    // A file named for this App and a new one of its folder goes to the new one: this App, in Azure already, keeps its env.
    if (!creates && namedForNew(plan, inFlow.planned.apps, planned)) return null;

    return firstEnv(creates, planned.env, answers.envFiles?.[planned.askedAs] ?? null, envAbout(planned, several), settled.root, envStoreOf(planned));
  };

  // Which env files to upload, each new App's one after another.
  const envQuestions = <T extends LateAnswers,>() => settled.apps.map((app): Question<T> => {
    const { askedAs } = app;

    return {
      id: `env:${askedAs}`,
      reading: planReading(settled.log),
      ask(answers) {
        const planned = plannedOf(app);

        // An App unticked, one whose Container App exists, or one whose env the flags or its old App chose: nothing to ask.
        if (settled.stage.kind === "preview" || inFlow.planned === null || planned === undefined || planned.movedFrom !== undefined || !createsApp(inFlow.planned.plan, planned.detected.app) || !needsEnvChoice(planned.env.choice, planned.env.found)) return Promise.resolve(skip(answers));

        // A new answers object: the scope grid after it reads the files ticked, and is asked anew when they change.
        return Promise.resolve({ tick: envFilesPrompt(planned.env.found, envAbout(planned, several), (files) => ({ ...answers, envFiles: { ...answers.envFiles, [askedAs]: files } }), envStoreOf(planned)) });
      },
    };
  });

  // Whether Previews are on: the CI questions' answer where they were asked, else azine.json's, a Template's own choice among them.
  // Off, a grid has no Preview column at all.
  const previewsOn = (ci: CiAnswers | null | undefined) => (ci === undefined ? (link ?? template)?.ci?.previews === "pull-request" : ci?.previews === "pull-request");
  const columnsOf = (planned: PlannedApp, ci: CiAnswers | null | undefined) => askedScopesFor({ target: planned.detected.route.target, kind: savedOf(planned)?.kind }, previewsOn(ci));

  // What an App's grid keeps from one asking to the next.
  const untickedOf = (askedAs: string): UntickedScopes => {
    const kept = inFlow.unticked.get(askedAs) ?? new Map();

    inFlow.unticked.set(askedAs, kept);

    return kept;
  };

  // The Apps as this deploy leaves them, for the keys that may be another App's address.
  const addressed = () => addressedApps(listed, (inFlow.planned?.apps ?? []).map((app) => ({ ...savedOf(app), name: app.detected.app, target: app.detected.route.target, movedFrom: app.movedFrom?.name })));
  const roleOf = roleReader();

  const roleOfApp = (name: string) => {
    const path = listed.find((entry) => entry.name === name)?.path;
    const folder = inFlow.planned?.apps.find((app) => app.detected.app === name)?.folder ?? (path === undefined ? null : join(settled.root, path));

    return folder === null ? Promise.resolve(null) : roleOf(folder);
  };

  const toAddress = (planned: PlannedApp, keys: readonly EnvKey[]) => addressesToAsk(keys, { ...savedOf(planned), name: planned.detected.app, target: planned.detected.route.target }, addressed(), planned.env.choice?.kind === "named" ? "." : planned.env.from, roleOfApp);

  // Before each App's grid, its keys that hold a local URL, one question each: the App it is, whose address the key then stands for.
  const addressesOf = <T extends LateAnswers,>(app: DeployApp): Question<T> => {
    const { askedAs } = app;

    return addressReading(askedAs, planReading(settled.log), async (answers) => {
      const planned = plannedOf(app);

      if (settled.stage.kind === "preview" || inFlow.planned === null || planned === undefined || planned.movedFrom !== undefined || values.yes === true) return [];

      const first = await envOf(planned, answers);

      return toAddress(planned, first?.keys ?? []);
    });
  };

  const addressesAsked = <T extends LateAnswers,>(answers: T) => settled.apps.flatMap((app) => {
    const { askedAs } = app;

    return [addressesOf<T>(app), ...addressQuestions<T>({ app: plannedOf(app)?.detected.app ?? app.detected.app, askedAs, several }, answers.addressesToAsk?.[askedAs] ?? [], planReading(settled.log))];
  });

  // Each App's key scopes, after the env files and after the Previews answer, which the grid's Preview column follows. Where the grid
  // isn't asked (a flag, --yes), its keys' scopes are settled before the Plan.
  const scopeQuestions = <T extends LateAnswers,>() => settled.apps.map((app): Question<T> => {
    const { askedAs } = app;

    return {
      id: `scopes:${askedAs}`,
      reading: planReading(settled.log),
      async ask(answers) {
        const planned = plannedOf(app);

        if (settled.stage.kind === "preview" || inFlow.planned === null || planned === undefined || scopeFlag(values) !== undefined || values.yes === true) return skip(answers);

        const name = planned.detected.app;
        const first = await envOf(planned, answers);
        const columns = columnsOf(planned, answers.ci);

        // A key that stands for another App's address applies to production and Previews: no row of the grid, nor has one whose scopes a Template's azine.json says.
        const own = { ...savedScopes(planned), ...planned.linked?.addresses, ...answeredAddresses(answers.addresses?.[askedAs]) };
        const keys = (first?.keys ?? []).map((key) => key.name).filter((key) => own[key] === undefined);

        if (first === null || keys.length === 0 || columns.length === 0) return skip(answers);

        const named = several ? name : undefined;

        return {
          screen: ({ back, settle }) => scopesInFlow({ keys, sources: first.sources, app: named, columns, unticked: untickedOf(askedAs), back, done: (scopes) => settle({ answers: { ...answers, scopes: { ...answers.scopes, [askedAs]: scopes } }, line: scopesLine(scopes, named, columns) }) }),
        };
      },
    };
  });

  // The keys azine.json names for an App this deploy makes that its uploaded files and addresses leave without a value.
  const wantedFor = (planned: PlannedApp, uploaded: readonly EnvValue[], answered: AppAddresses): Promise<WantedKey[]> =>
    wantedKeys({ app: planned.detected.app, askedAs: planned.askedAs, store: envStoreOf(planned), env: planned.env, scopes: savedScopes(planned), uploaded, addresses: { ...planned.linked?.addresses, ...answered } }, settled.skippedEnv);

  // After them, one list of those values for every App.
  const valuesQuestion = <T extends LateAnswers,>() => envValuesQuestion<T>(planReading(settled.log), inFlow.values, async (answers) => {
    if (settled.stage.kind === "preview" || inFlow.planned === null) return [];

    const wanted = await Promise.all(
      inFlow.planned.apps.map(async (planned) => {
        const first = planned.movedFrom !== undefined ? null : await envOf(planned, answers);

        return first === null ? [] : wantedFor(planned, first.keys, answeredAddresses(answers.addresses?.[planned.askedAs]));
      }),
    );

    return wanted.flat();
  });

  // The env files, then the scopes: several Apps each their files, then each their grid. Then the values no file gave.
  const envAndScopes = <T extends LateAnswers,>(answers: T) => [...envQuestions<T>(), ...addressesAsked<T>(answers), ...scopeQuestions<T>(), valuesQuestion<T>()];

  // Who may visit an App in production: --access, else the answer given, else azine.json's, else the App's on its old Target, else anyone.
  const productionAccessOf = (app: DeployApp, answered: Access | undefined): Access => {
    const access = settled.accessFlag ?? answered ?? app.linked?.access ?? app.movedFrom?.access ?? "public";

    // A job serves nobody: `--access internal` over every App says nothing of it.
    return access === "internal" && isJob(savedOf(app)) ? "public" : access;
  };

  // Each new App's login questions, before the env files'.
  const loginAsked = (app: DeployApp): LoginAsked => {
    const { askedAs } = app;

    return {
      askedAs,
      name: () => plannedOf(app)?.detected.app ?? app.detected.app,
      asked: () => {
        const planned = plannedOf(app);

        // Asked for a Function App as for a Container App: both Targets take the login. Not for a new App beside a moved one: it takes that App's access. Never for a job, which no one visits.
        // Not again after a deploy that stopped before it made the App: azine.json names the App's resource once a Plan is accepted, and no `access` beside it is the No given then. An App gone from Azure since is asked about as a new one.
        return settled.accessFlag === undefined && settled.stage.kind !== "preview" && values.yes !== true && inFlow.planned !== null && planned !== undefined && planned.linked?.access === undefined && !answeredByTemplate(template, planned) && (planned.linked?.containerApp === undefined || recreatedApps(inFlow.planned.plan).includes(planned.detected.app)) && !isJob(savedOf(planned)) && planned.movedFrom === undefined && createsApp(inFlow.planned.plan, planned.detected.app);
      },
      others: async () => {
        const planned = plannedOf(app);

        return inFlow.planned === null || planned === undefined ? null : otherAppsOf(planned, inFlow.planned, { listed, root: settled.root }, roleOf);
      },
    };
  };

  const tenant = tenantReader(invocation);
  const readRefused = createRefusedReader(invocation, tenant);
  // Not where a registration is already at hand: --app-registration's, or the Project's (a `people` App's own left to the ask after the confirm).
  const createRefused = (login: Login) => (appRegistrationFlagOf(invocation) !== undefined || link?.appRegistration !== undefined ? Promise.resolve(null) : readRefused(login));
  // Where the login may not create an app registration, its client ID is asked at the yes to the login question, before the Plan.
  const loginQs = <T extends LateAnswers,>(loginOf: (answers: T) => Login) => loginQuestions<T>(settled.apps.map(loginAsked), (answers) => tenant(loginOf(answers)), several, (answers) => createRefused(loginOf(answers)));

  // A first production deploy at a terminal asks the CI questions after the login questions and before the env files, its Yes greyed out when CI cannot be set up:
  // every check read before its question, from the Plan as read and the login answers.
  const offersCi = link === null && settled.stage.kind !== "preview" && invocation.interactive && values.yes !== true;

  const ciChecks = <T extends CiHeld,>(loginOf: (answers: T) => Login, accessOf: (answers: T, askedAs: string) => Access | undefined, givenOf: (answers: T, askedAs: string) => string | undefined): CiChecks<T> => {
    const planned = () => {
      if (inFlow.planned === null) throw new AzineError("INTERNAL_ERROR", "The CI questions come after the Plan is read");

      return inFlow.planned;
    };

    const armOf = (answers: T) => loggedArm(loginOf(answers));

    return {
      offered: () => inFlow.planned !== null && needsConfirmation(withoutRecreated(inFlow.planned.plan)),
      azure: (answers) => {
        const { choices, plan } = planned();
        const { subscription, resourceGroup } = choices;
        // ci init's rights in production's group, read at the subscription while this deploy makes the group.
        const groupThere = plan.items.some((item) => item.kind === "resource-group" && item.action !== "create");

        return ciRightsRefusal(armOf(answers), { subscription, name: resourceGroup, id: `/subscriptions/${subscription}/resourceGroups/${resourceGroup}` }, groupThere);
      },
      // A Preview group this login can neither find nor make greys the Previews question's Yes out, before the deploy rather than failing after it.
      // So does a registry in which a pull request's run would get push and delete on the whole: the one this deploy pushes to, as its Plan places it.
      previews: async (answers) => {
        const { choices, plan } = planned();
        const staging = plan.items.find((entry) => entry.kind === "staging-registry")?.name;
        const production = { subscription: choices.subscription, resourceGroup: choices.resourceGroup, region: plan.region.value, ...(choices.registry !== "" && { registry: choices.registry }), ...(staging !== undefined && { stagingRegistry: staging }) };

        return (await previewsRefusal(armOf(answers), await projectPreviewGroup(armOf(answers), planned().naming, choices, settled.previewGroup))) ?? (await registryPushRefusal(armOf(answers), production));
      },
      inherited: template?.ci,
      apps: settled.apps.length,
      // An App's list as this deploy leaves it: a registration given in the flow has one already.
      productionPeople: (answers, app) => readProductionPeople(graphOf(invocation, loginOf(answers)), planned(), { name: app.app, ...(app.clientId === undefined ? { made: madeByThisDeploy } : { brought: app.clientId }) }),
      // Who may open the Previews: each App with its production access.
      previewLogin: async (answers) => {
        const apps = productionAccess(answers);
        const refused = await createRefused(loginOf(answers));

        return { naming: planned().naming, clientId: tenantClientId(apps), apps, tenant: refused?.tenant ?? (await tenant(loginOf(answers))), refused };
      },
      signIn: (answers) => {
        const { plan } = planned();
        const side = answers.ci ?? undefined;
        const given = (key: string) => side?.previewBrought?.find((entry) => entry.key === key);
        const apps = productionAccess(answers);

        // The registrations the Previews sign in with, each by the client ID given in the flow, for production or for them.
        const registrations = previewRegistrationsWanted({ naming: planned().naming, clientId: tenantClientId(apps) }, apps, side).map((entry) => ({ ...entry, ...(entry.clientId === undefined && given(entry.key)) }));

        const environment = plan.items.find((item) => item.kind === "environment" && item.action !== "create");

        return ciSignInReading(invocation, loginOf(answers).credential, { naming: planned().naming, environmentId: environment?.id ?? null }, registrations);
      },
    };

    /** The client ID given for the Project's registration, its `tenant` Apps': in the flow, else by --app-registration. */
    function tenantClientId(apps: PreviewAccessApp[]): string | undefined {
      return apps.find((app) => app.access === "tenant" && app.clientId !== undefined)?.clientId ?? appRegistrationFlagOf(invocation);
    }

    function productionAccess(answers: T): PreviewAccessApp[] {
      return planned().apps.map((app) => {
        const { askedAs } = app;

        return { app: app.detected.app, access: productionAccessOf(app, accessOf(answers, askedAs)), web: !isJob(savedOf(app)), clientId: givenOf(answers, askedAs) };
      });
    }
  };

  // Whether a public repository keeps the Azure details out, right before CI, whose setup for a Template needs more of the GitHub login.
  const publicQ = <T extends CiHeld,>(): Question<T>[] => {
    if (!offersCi || settled.seen === null) return [];

    return [
      publicRepoQuestion<T>({
        root: settled.root,
        io,
        seen: settled.seen,
        projectId: () => {
          if (inFlow.planned === null) throw new AzineError("INTERNAL_ERROR", "The question on a public repository comes after the Plan is read");

          return inFlow.planned.projectId;
        },
      }),
    ];
  };

  // What is asked once the Plan is read. How Previews sign in comes after the env files and the grid: Previews, the keys they get, then their login.
  const lateQuestions = <T extends LateAnswers,>(loginOf: (answers: T) => Login, afterLogins: readonly Question<T>[] = []) => {
    const checks = ciChecks<T>(loginOf, (answers, askedAs) => answers.access?.[askedAs], (answers, askedAs) => answers.registrations?.[askedAs]?.clientId);
    const offer = offersCi ? ciOfferQuestions<T>(invocation, settled.root, checks) : [];
    const previewLogin = offersCi ? ciPreviewLoginQuestions<T>(invocation, checks) : [];

    return (answers: T): Question<T>[] => [...tagQuestions<T>(answers.tagsToAsk ?? [], link?.tags, planReading(settled.log)), ...loginQs<T>(loginOf), ...afterLogins, ...publicQ<T>(), ...offer, ...envAndScopes<T>(answers), ...previewLogin];
  };

  const inFirst = lateQuestions<FirstDeployAnswers>((answers) => answers.login);
  const { login, asked } = await groups.ask(inFlow.first, (trail, leave) => askAtTerminal(invocation, settled, (answers) => [planQuestion, ...inFirst(answers)], trail, askedAny(trail), leave));
  // No other question asked: the build question on its own, before the Plan.
  const build = asked?.build ?? (await groups.ask(inFlow.build, (trail, leave) => buildAlone(invocation, settled, login, asked?.choices.registry, trail, leave)));

  // Placed here by that answer: Railpack runs here now, with Detected's line.
  if (build.choice.location === "local" && invocation.interactive) await whileWorking(io, "Working out how to build this folder…", settled.recipeHere(asked ?? undefined));

  // Read among a first deploy's questions; else here, and again after another answer to those before it.
  const isReadInFirst = asked !== null && link === null;

  // At a terminal, seconds of reads before the Plan shows, with its names: a turning line meanwhile. Shown again with the same answers, it isn't read again.
  if (inFlow.planned === null || (!isReadInFirst && (inFlow.readWith?.asked !== asked || inFlow.readWith.build !== build))) {
    inFlow.planned = await whileReadingPlan(invocation, settled.log, readPlan(invocation, settled, login, asked, build));
    inFlow.readWith = { asked, build };
  }

  // Shown again without reading it anew: this time's logins, tags, scopes and env holder go on the Plan as it was read, not on the one shown last.
  if (inFlow.asRead?.planned === inFlow.planned) {
    inFlow.planned.plan = { ...inFlow.asRead.plan, items: [...inFlow.asRead.plan.items] };
    inFlow.planned.choices = inFlow.asRead.choices;
  } else inFlow.asRead = { planned: inFlow.planned, plan: { ...inFlow.planned.plan, items: [...inFlow.planned.plan.items] }, choices: inFlow.planned.choices };

  const { apps: plannedApps, plan: planRead, tagsToAsk: requiredAsked } = inFlow.planned;

  const accessWith = (answers: LateAnswers) => plannedApps.map((app) => [app.detected.app, productionAccessOf(app, answers.access?.[app.askedAs])] as const);

  // What the flags ask that can't be, before anything more is asked.
  refuseLateScope(values, planRead, plannedApps.map((app) => app.detected.app));

  if (settled.accessFlag !== undefined && planRead.stage.kind !== "preview") refuseInternalOnFunctions(targetsOf(plannedApps), new Map(accessWith({})));

  // A Preview's logins follow `ci.previewAccess`: its Apps' access is their Previews', which the result and the driver carry.
  const previewSide = planRead.stage.kind === "preview" && link !== null ? previewDeployLogins(link) : null;
  const accessByNameWith = (answers: LateAnswers) => new Map(accessWith(answers).map(([name, access]) => [name, previewSide?.apps.get(name)?.access ?? access] as const));
  const plannedNow = inFlow.planned;
  const loginsRead = new Map<string, ReturnType<typeof loginRows>>();

  // The Plan's login rows by the answers so far: read once for the same ones.
  const loginsWith = (answers: LateAnswers) => {
    const accessByName = accessByNameWith(answers);
    const key = JSON.stringify([[...accessByName], answers.registrations]);
    const logins = loginsRead.get(key) ?? readLogins(plannedNow, accessByName, answers);

    loginsRead.set(key, logins);

    return logins;
  };

  const readLogins = (planned: Planned, accessByName: Map<string, Access>, answers: LateAnswers) => {
    const arm = loggedArm(login);

    // --app-registration: the Project's for its `tenant` Apps, or one `people` App's own, replacing what azine.json had.
    // A client ID given in the flow goes where --app-registration would: a `tenant` App's is the Project's, a `people` App's its own.
    const given = answers.registrations ?? {};
    const givenFor = (app: DeployApp, access: Access) => (accessByName.get(app.detected.app) === access ? given[app.askedAs]?.clientId : undefined);
    const givenProject = planned.apps.map((app) => givenFor(app, "tenant")).find((clientId) => clientId !== undefined);
    const flagged = flaggedRegistration(appRegistrationFlagOf(invocation), accessByName);
    const replaced = (before: string | undefined, now: string | undefined) => (now !== undefined && before !== undefined && before !== now ? before : undefined);
    const newHost = newHostOf(arm, planned.plan);
    // A Preview's logins follow `ci.previewAccess`: an App public in production may sign in on its Previews, with production's
    // registration or the Previews' own, which goes as one brought (`replaced` the same, so nothing is taken off another). Production keeps
    // the own registration of an App public there whose Previews sign in with it.
    const keptForPreviews = planned.plan.stage.kind === "preview" ? new Set<string>() : ownKeptForPreviews(link);
    const projectBrought = previewSide === null ? (flagged.project ?? givenProject ?? link?.appRegistration) : previewSide.brought;

    return loginRows(
      invocation,
      arm,
      login,
      {
        projectId: planned.projectId,
        naming: planned.naming,
        brought: projectBrought,
        replaced: previewSide === null ? replaced(link?.appRegistration, flagged.project) : projectBrought,
        flagged: flagged.project !== undefined || givenProject !== undefined,
        made: link?.madeAppRegistration,
        preview: planned.plan.stage.kind === "preview",
        signIn: link?.ci?.signIn,
        wildcardLine: signsInByWildcard(link, planned.plan.stage.kind),
      },
      planned.apps.map((app) => {
        const item = appItemOf(planned.plan, app.detected.app);
        const own = flagged.app?.name === app.detected.app ? flagged.app.clientId : givenFor(app, "people");
        const onPreview = previewSide?.apps.get(app.detected.app);

        if (onPreview !== undefined) {
          return {
            app: app.detected.app,
            access: onPreview.access,
            had: onPreview.access,
            target: app.detected.route.target,
            appId: item === undefined || item.action === "create" ? null : item.id,
            brought: onPreview.brought,
            replaced: onPreview.brought,
            made: onPreview.made,
          };
        }

        return {
          app: app.detected.app,
          access: accessByName.get(app.detected.app) ?? "public",
          ...(keptForPreviews.has(app.detected.app) && { keepsOwn: true }),
          // The original's App has that login, this copy's none yet.
          had: copy ? "public" : (app.linked?.access ?? "public"),
          target: app.detected.route.target,
          appId: item === undefined || item.action === "create" ? null : item.id,
          brought: own ?? app.linked?.appRegistration,
          replaced: replaced(app.linked?.appRegistration, own),
          flagged: own !== undefined,
          made: app.linked?.madeAppRegistration,
          newHost: item?.action === "create" && sharesKind(targetNamed(app.detected.route.target), "environment") ? () => newHost(item.name) : undefined,
        };
      }),
    );
  };

  // A registration the Apps can't sign in with is refused once their access is known, before the questions after it.
  const loginsCheck: Question<LateAnswers> = {
    id: "logins",
    reading: planReading(settled.log),
    async ask(answers) {
      await loginsWith(answers);

      return skip(answers);
    },
  };

  // A Plan that makes no App, needs no tag and offers no CI has nothing to ask.
  const asksLate = invocation.interactive && !isReadInFirst && (requiredAsked.length > 0 || offersCi || (planRead.stage.kind !== "preview" && plannedApps.some((app) => createsApp(planRead, app.detected.app))));

  const late: LateAnswers = isReadInFirst ? asked : asksLate ? await groups.ask(inFlow.late, (trail, leave) => askQuestions<LateAnswers>(io, { tagsToAsk: requiredAsked }, lateQuestions<LateAnswers>(() => login, [loginsCheck]), nothingCreated(), trail, leave)) : {};

  const tags = withAnswers(settled.tags, late.tags);

  if (invocation.interactive && tags !== undefined) {
    inFlow.planned.plan = await planTags(loggedArm(login), inFlow.planned.plan, tags);
    inFlow.planned.choices = { ...inFlow.planned.choices, tags };
  }

  const accessByName = accessByNameWith(late);

  refuseInternalOnFunctions(targetsOf(inFlow.planned.apps), accessByName);
  inFlow.planned.plan = withInternalApps(inFlow.planned.plan, new Set([...accessByName].flatMap(([name, access]) => (access === "internal" ? [name] : []))));
  inFlow.planned.plan = withRegistrations(inFlow.planned.plan, await whileReadingPlan(invocation, settled.log, loginsWith(late)));

  const { plan, names, projectId, naming, detected, appEnvOf, heldEnvOf } = inFlow.planned;
  const notices: DeployNotice[] = [];
  const apps: ShownApp[] = [];
  // Whether the deploy creates an App with its env files: their keys left out are the person's choice, not a gap to warn of.
  let created = false;
  // A Preview deploy's Apps and the keys each has once it is done: what production has beyond them is said.
  const previewKeys: (PreviewKeys & { isThere: boolean; store: EnvStore; scopes: KeyScopes })[] = [];

  type ReadEnv = { planned: PlannedApp; read: Awaited<ReturnType<typeof firstEnv>>; addresses: AppAddresses; scoped: PlacedKeys | null };

  const readEnvs: ReadEnv[] = [];

  // Each App's env, addresses and scopes, by the answers or the flags; then the values azine.json names that no file gave.
  for (const planned of inFlow.planned.apps) {
    const name = planned.detected.app;
    const { askedAs } = planned;
    const read = await envOf(planned, late);

    // Nobody was asked about the uploaded local URLs: said, and uploaded as they are.
    if (late.addressesToAsk?.[askedAs] === undefined && read !== null && planned.movedFrom === undefined) notices.push(...localAddressNotices(name, await toAddress(planned, read.keys)));

    // The keys that stand for another App's address: those azine.json has, and the uploaded local URLs answered with an App, which aren't uploaded.
    const addresses = { ...(read !== null && planned.linked?.addresses), ...answeredAddresses(late.addresses?.[askedAs]) };
    const first = read === null ? null : { ...read, keys: read.keys.filter((key) => addresses[key.name] === undefined), summary: { ...read.summary, add: read.summary.add.filter((key) => addresses[key] === undefined) } };
    // Each key's scopes where an App's first deploy uploads them: its App gets those ticked for Production, the env holder those for Preview or Development; a job's keys take Production and Development.
    const scopedApp = { name, target: planned.detected.route.target, kind: savedOf(planned)?.kind };
    const fromGrid = late.scopes?.[askedAs];
    const saved = savedScopes(planned);
    const unsaved = (first?.keys ?? []).map((key) => key.name).filter((key) => saved[key] === undefined);
    const placed = first !== null && first.keys.length > 0 && keyScopesFor(scopedApp).length > 0;

    readEnvs.push({ planned, read: first, addresses, scoped: !placed ? null : fromGrid !== undefined ? { scopes: fromGrid, notice: null } : unsaved.length === 0 ? { scopes: {}, notice: null } : keyScopes(invocation, unsaved, scopedApp) });
  }

  const wanted = late.envValues !== undefined ? [] : (await Promise.all(readEnvs.map(({ planned, read, addresses }) => (read === null || planned.movedFrom !== undefined ? [] : wantedFor(planned, read.keys, addresses))))).flat();

  // CI has no one to ask and no file to give: its deploy goes on, and names the keys.
  if (wanted.length > 0 && !invocation.interactive && !runsInCi(io.env)) throw envValuesRequired(wanted);

  const givenValues = late.envValues ?? new Map(wanted.map((key) => [key.askedAs, new Map(wanted.filter((other) => other.askedAs === key.askedAs).map((other) => [other.name, null]))]));

  for (const { planned, read, addresses, scoped: asScoped } of readEnvs) {
    const name = planned.detected.app;
    const store = envStoreOf(planned);
    const scopedApp = { name, target: planned.detected.route.target, kind: savedOf(planned)?.kind };
    const saved = savedScopes(planned);
    const filled = read === null || planned.movedFrom !== undefined ? null : withGiven(read.keys, givenValues.get(planned.askedAs), settled.skippedEnv.get(name));
    // A file's keys and those given, checked together before anything is written.
    const first = read === null || filled === null ? read : { ...read, keys: filled.keys, summary: { ...read.summary, add: filled.keys.map((key) => key.name), ...(filled.given.length > 0 && { given: filled.given }) } };

    if (first !== null && filled !== null && filled.given.length > 0) await checkFirstEnv(first.keys, store);

    const placed = first !== null && first.keys.length > 0 && keyScopesFor(scopedApp).length > 0;
    const scoped = placed ? (asScoped ?? { scopes: {}, notice: null }) : null;
    // Those azine.json has for the keys uploaded.
    const kept = placed ? Object.fromEntries(first.keys.flatMap((key) => (saved[key.name] === undefined ? [] : [[key.name, saved[key.name] ?? []]]))) : {};

    // The keys no scope was ticked for are left out: neither uploaded nor recorded.
    const { scopes: ticks, leftOut } = withoutLeftOut(scoped?.scopes ?? {});
    const addressPlaced = Object.fromEntries(Object.entries(addressScopes(scopedApp, Object.keys(addresses))).map(([key, scopes]) => [key, saved[key] ?? scopes]));
    const chosen = { ...kept, ...ticks, ...addressPlaced };
    const uploaded = (first?.keys ?? []).filter((key) => !leftOut.includes(key.name));
    const envKeys = scoped === null ? uploaded : productionKeys(uploaded, chosen);
    const appItem = appItemOf(plan, name);

    if (first !== null && appItem !== undefined && Object.keys(addresses).length > 0) appItem.addresses = await planAddresses(null, await addressValues(naming, plan.stage, addressed().map((app) => ({ ...app, containerApp: appItemOf(plan, app.name)?.name ?? app.containerApp })), { addresses }));
    else if (first !== null) delete appItem?.addresses;

    if (first !== null && appItem !== undefined) appItem.env = scoped === null ? first.summary : { ...first.summary, add: first.summary.add.filter((key) => envKeys.some((entry) => entry.name === key)) };

    if (scoped?.notice !== undefined && scoped.notice !== null) notices.push(scoped.notice);

    if (first !== null) created = true;

    // What the build gets: the values the App has after this deploy. A new App's are the files'; an existing one's, Azure's.
    const running = first !== null || appItem === undefined ? null : await appEnvOf({ target: planned.detected.route.target, kind: savedOf(planned)?.kind }, appItem.id, name);
    // A new Preview's are the env holder's.
    const buildEnv = withAddresses(first !== null || appItem === undefined ? envKeys.map(({ name: key, value }) => ({ name: key, value })) : running === null ? ((await heldEnvOf?.(name)) ?? []) : buildValuesOf(running), appItem?.addresses);
    const addressKeys = (appItem?.addresses ?? []).map((entry) => entry.name);

    if (plan.stage.kind === "preview") previewKeys.push({ app: name, isThere: running !== null, store, scopes: saved, has: [...Object.keys(planned.linked?.addresses ?? {}), ...(running === null ? buildEnv.map((key) => key.name) : running.keys.map((key) => key.name)), ...addressKeys] });
    // The keys the env files name that Azure lacks once this deploy is done: a first deploy's uploads count as in Azure.
    const inAzure = [...(first !== null ? envKeys.map((key) => key.name) : (running?.keys.map((key) => key.name) ?? [])), ...addressKeys];
    // A key given to other scopes alone isn't missing in production, nor is one just left out.
    const keyScopesNow = { ...planned.linked?.env, ...chosen };
    // The keys azine.json names that production goes without: those nobody gave a new App, and those an App that is there doesn't have.
    const isUnknown = plan.stage.kind === "preview" || (first === null && running === null);
    const without = isUnknown ? [] : filled !== null ? filled.without.filter((key) => addresses[key] === undefined) : keysWithout(saved, "production", [...inAzure, ...leftOut, ...Object.keys(planned.linked?.addresses ?? {})], store);
    // A key both notices could name is told of once: with `env push` where a file has the value an App lacks, else with `env set`.
    const fileValues = first === null ? keysWithFileValue(planned.env, store) : [];
    const noValue = without.filter((key) => !fileValues.includes(key));

    notices.push(...noValueNotices(name, noValue, store, "production"));
    // A first deploy's keys an app started through sh won't see are uploaded as any other, and said.
    const generic = genericNotice(planned.detected.route);

    // The notice of a saved Route kept over what detection found now (keptRouteNotice).
    const keptRoute = planned.routed.notice;

    const { recipe } = planned.detected;
    // Another package manager's lockfile on a Function App: built with npm all the same, and said.
    const lockfile = recipe.method === "azure" && recipe.otherLockfile !== null ? [{ kind: "lockfile-not-used" as const, message: `${name} has ${recipe.otherLockfile}; ${targetNamed(planned.detected.route.target).label} builds it with npm from package.json's versions`, lockfile: recipe.otherLockfile, app: name }] : [];

    notices.push(...(keptRoute === null ? [] : [keptRoute]), ...(generic === null ? [] : [generic]), ...lockfile, ...(plan.stage.kind === "preview" ? [] : envNotices(several ? name : null, envMissing(hintedEnvFiles(planned.env.found), inAzure, envStoreOf(planned)).filter((key) => isOnProduction(keyScopesNow, key.name) && !leftOut.includes(key.name) && !noValue.includes(key.name)))), ...shellNameNotices(envKeys.map((key) => key.name), planned.detected.recipe.method === "railpack"));
    apps.push({ ...planned, envKeys, envFiles: first?.envFiles ?? [], buildEnv, running, scopes: Object.keys(chosen).length === 0 ? null : chosen, held: scoped === null ? [] : heldWrites(name, uploaded, chosen), addresses });
  }

  const { ci, keepsDetails } = late;

  delete inFlow.ci;

  if (ci !== undefined) inFlow.ci = ci;

  // The Project as this deploy links it, the registrations it makes as made: their client IDs, unknown yet, go unread before the deploy.
  const linkPlanned = () => {
    const registrations = (plan.registrations ?? []).map((row) => (row.madeByAzine && row.clientId === undefined ? { ...row, clientId: madeByThisDeploy } : row));

    return linkAfterDeploy(settled, { planned: { ...plannedNow, plan: { ...plan, registrations } }, apps, access: accessByName, keepsDetails });
  };

  // A person's or an agent's production deploy of a Project CI deploys Previews of: the registrations its Apps' Previews lack. CI can't ask.
  const previews = link?.ci !== undefined && plan.stage.kind === "production" && !inCiMode(io.env) ? await groups.ask(inFlow.addedPreviews, async (trail, leave) => settleAddedPreviews(invocation, graphOf(invocation, login), await linkPlanned(), apps.map((entry) => entry.detected.app), inFlow.previewsRead, trail, leave)) : null;

  if (previews !== null) inFlow.previewsRead = previews.read;

  notices.push(...(previews?.notices ?? []));

  // A key ticked for Preview or Development: the Preview group, found or made, and the env holder in it join a production deploy's Plan.
  if (plan.stage.kind === "production" && apps.some((entry) => entry.held.length > 0) && !plan.items.some((entry) => entry.kind === "env-holder")) {
    const arm = loggedArm(login);
    // Production's Environment when the Plan has none of its own, for a Function App's apply to write the holder in; none in a Project whose Apps all run on Functions, whose holder gets an Environment of its own.
    const added = await whileReadingPlan(invocation, settled.log, projectPreviewGroup(arm, naming, plan, link?.stages.preview?.resourceGroup ?? settled.previewGroup).then((group) => planEnvHolder(arm, naming, plan, group.name, link?.stages.production.environment ?? null, plannedNow.choices.tags)));
    // The rules on what this adds, a new Preview group above all: read only now, as the Plan had none of it before.
    const required = await whileReadingPlan(invocation, settled.log, requiredTags(arm, { subscription: plan.subscription, stage: plan.stage, items: added }, inFlow.planned.assignments));
    const own = inFlow.planned.choices.tags;
    const toAsk = invocation.interactive ? await tagsToAsk(io.configFolder, arm, plan.subscription, required, own) : [];

    const previewTags = toAsk.length === 0 ? undefined : await groups.ask(inFlow.previewTags, (trail, leave) => askTagsAlone(invocation, toAsk, link?.tags, nothingCreated(), trail, leave));
    const withPreviews = invocation.interactive ? withAnswers(own, previewTags) : tagsWithoutAsking(required, own);

    const networkSaid = plan.notices;
    const at = plan.items.findIndex((entry) => entry.kind === "resource-group");

    plan.items.splice(at + 1, 0, ...added.filter((entry) => entry.kind === "preview-group"));
    // After the Environment it runs in: the Plan's own, else the Preview group.
    const environment = plan.items.findIndex((entry) => entry.kind === "environment");
    const after = environment === -1 ? plan.items.findIndex((entry) => entry.kind === "preview-group") : environment;

    plan.items.splice(after + 1, 0, ...added.filter((entry) => entry.kind === "holder-environment" || entry.kind === "env-holder"));

    if (withPreviews !== undefined) {
      inFlow.planned.choices = { ...inFlow.planned.choices, tags: withPreviews };
      // The Plan is the one shown and applied: changed in place.
      delete plan.notices;
      Object.assign(plan, await planTags(arm, { ...plan, ...(networkSaid !== undefined && { notices: networkSaid }) }, withPreviews));
    }
  }

  // --preview-group on a production deploy whose Plan needs no Preview group is never dropped: one that is there is its kept row, linked; else its name is saved, and the first Preview deploy makes it.
  const named = plan.stage.kind === "production" && link?.stages.preview === undefined && !plan.items.some((entry) => entry.kind === "preview-group") ? settled.previewGroup : undefined;

  if (named !== undefined) {
    const found = await namedPreviewGroup(loggedArm(login), plan, named);

    if (found === null) notices.push({ kind: "preview-group-saved", message: `${named} is saved as the Preview group; the first Preview deploy makes it` });
    else plan.items.splice(plan.items.findIndex((entry) => entry.kind === "resource-group") + 1, 0, found);
  }

  // Every Preview deploy names production's keys its Previews go without, never their values.
  const productionsOwn = plan.stage.kind === "preview" && link !== null ? await productionOnlyKeys(loggedArm(login), link, previewKeys) : [];
  const keysMissing = previewKeysMissingNotice(productionsOwn, previewKeys.length > 1);

  if (keysMissing !== null) notices.push(keysMissing);

  // And the keys azine.json gives to Previews that have no value there, but for those just named.
  for (const { app, isThere, store, scopes, has } of previewKeys) {
    const without = keysWithout(scopes, "preview", [...has, ...productionsOwn.flatMap((key) => (key.app === app ? [key.name] : []))], store);
    // A Preview that is there may lack a key the env holder has. One this login may not read says nothing.
    const held = without.length === 0 || !isThere ? [] : await whenRefused(heldEnvOf?.(app) ?? Promise.resolve([]), null);

    if (held !== null) notices.push(...noValueNotices(app, without.filter((name) => !held.some((key) => key.name === name)), store, "preview"));
  }

  notices.push(...(await addressNotices(loggedArm(login), plan)));

  // Of several Apps, those whose image and resources are as Azure has them: nothing built or sent for them.
  const unchanged = (plan.apps?.length ?? 1) > 1 ? unchangedApps(plan) : [];

  if (unchanged.length > 0) notices.push({ kind: "apps-unchanged", message: `Nothing changed for ${unchanged.join(", ")}: not built and not sent again`, apps: unchanged });

  if (copy) notices.push(...(invocation.interactive ? [] : [newCopyNotice()]), ...copyNetworkNotices(template, plan, inFlow.planned.choices));

  // Asked, the person knows; else it is said, before anything is written.
  if (settled.seen !== null && keepsDetails === undefined) notices.push(...visibilityNotices(await settled.seen));

  notices.push(...settled.notices, ...(inFlow.planned.leftOut.length > 0 ? [jobsLeftOutNotice(inFlow.planned.leftOut)] : []), ...networkNotices(invocation, plan));

  // Said once each, though several Apps may each give it.
  const unique = notices.filter((notice, index) => notices.findIndex((other) => other.kind === notice.kind && other.message === notice.message) === index);
  const envFound = apps.some((entry) => hasEnvFiles(entry.env.found));

  if (names !== null) {
    // A deploy that creates the App uploads every key of the files ticked: the files left unticked are the person's choice, not a gap to warn of (agents still get it, choosing by flags).
    // The range question said what the login couldn't see: the Plan doesn't say it again.
    const shownNotices = unique.filter((notice) => !(created && notice.kind === "env-missing") && !(asked?.network?.rangeAsked === true && notice.kind === "networks-unseen"));
    const ports = Object.fromEntries(apps.map((entry) => [entry.detected.app, entry.detected.recipe.port]));

    const planContext = {
      first: link === null,
      ...names,
      port: detected.recipe.port,
      ...(apps.length > 1 && { ports }),
      // Each Function App's Node version, for its row.
      nodes: Object.fromEntries(apps.flatMap((entry) => (entry.detected.recipe.method === "azure" ? [[entry.detected.app, entry.detected.recipe.node]] : []))),
      // A workspace's package on Functions, which goes up built with its dependencies.
      prebuilt: apps.flatMap((entry) => (entry.detected.recipe.method === "azure" && entry.detected.recipe.prebuilt !== null ? [entry.detected.app] : [])),
      sharedWith: asked?.sharedWith ?? {},
      notices: shownNotices,
      envLine: envFound || env.choice?.kind === "named" || plan.items.some((item) => item.env?.given !== undefined),
      railpack: detected.recipe.method === "railpack",
    };

    // CI set up after the deploy at a yes: its rows, read for the Project as this deploy links it, a section of the Plan before its one question.
    delete inFlow.ciSection;
    delete inFlow.ciUpdate;

    if (ci !== undefined && ci !== null) {
      inFlow.ciSection = await whileReadingPlan(invocation, settled.log, plannedCiSection(invocation, { link: await linkPlanned(), root: settled.root, answered: ci, login }));
    } else if (link?.ci !== undefined && plan.stage.kind === "production" && !inCiMode(io.env)) {
      // A later production deploy by a person: what `ci update` would change, a section of its Plan, applied after it; CI deploying itself keeps its CI_ROLE_OUTDATED refusal.
      const update = await whileReadingPlan(invocation, settled.log, plannedCiUpdate(invocation, link, login));

      if (update !== null) {
        inFlow.ciUpdate = update;
        inFlow.ciSection = update.section;
      }
    }

    // The workflow's bump the CI-pin question answered: a row of CI's section, one of its own where there is none.
    const bump = settled.ciBump ?? undefined;
    const withBump = bump === undefined ? inFlow.ciSection : inFlow.ciSection === undefined ? sectionAlone(link?.ci, { bump }) : { ...inFlow.ciSection, bump };
    // The Previews' registrations this deploy makes, on rows of CI's section too.
    const ciShown = previews === null ? withBump : withBump === undefined ? sectionAlone(link?.ci, { registrations: previews.rows }) : { ...withBump, registrations: previews.rows };
    const shownContext = ciShown === undefined ? planContext : { ...planContext, ci: ciShown };
    let planLines = printPlan(invocation, plan, shownContext);
    let made: Exclude<Awaited<ReturnType<typeof makeRegistrations>>, "back"> = { plan, brought: null };
    const gone = productionGone(plan);
    // --yes alone is no consent to make a production App again: the question asks it unless --confirm-prod, as off a terminal.
    const asksDeploy = values.yes !== true || (gone.length > 0 && values["confirm-prod"] !== true);
    // A setting changed both in azine.json and in Azure, which no flag settled: asked under the Plan, before its question.
    let asking = hasConflicts(plan);
    let shown = plan;

    for (;;) {
      if (asking) {
        const { leave } = groups;

        // Esc at the first one takes the Plan off the screen with it.
        shown = await askConflicts(io, plan, inFlow.conflicts, leave).catch((error: Error) => (error === leave ? groups.goBack(planLines) : Promise.reject(error)));
      }

      // Conflicts asked are always followed by the deploy question, whatever the Plan, so their last answer never writes production at once.
      if (asking && asksDeploy) {
        // No goes back to the last conflict, its answers' lines taken off the screen and drawn again; the Plan stays.
        const answer = await confirmDeploy(invocation, plan.stage, gone, (asked) => goBackOver(io, linesOfAnswers(io, inFlow.conflicts) + asked, false));

        inFlow.conflicts.answersErased = answer === "back in place";

        if (answer !== "deploy") continue;
      }
      // A person's yes stands for --yes; a Plan that creates and deletes nothing needs neither.
      // A production App gone from Azure is asked about at the deploy question; a Preview makes it again with no question.
      else if (!confirmable(shown) && previews === null && gone.length === 0) printNoQuestion(invocation, recreatedApps(shown).length > 0);
      else if (asksDeploy) await confirmDeploy(invocation, plan.stage, gone, groups.leave !== undefined ? (asked) => groups.goBack(planLines + asked) : null);

      // The registration made right after the confirm, before any ARM write; one the tenant refuses is asked for, then the Plan shown with its row brought and confirmed once
      const tried = await makeRegistrations(invocation, login, shown);

      if (tried !== "back") {
        made = tried;
        break;
      }

      // The conflicts stay as answered: the Plan's question is asked again.
      asking = false;
      planLines = printPlan(invocation, shown, shownContext);
    }

    inFlow.planned.plan = made.plan;

    if (made.brought !== null) {
      printPlan(invocation, made.plan, shownContext);
      await confirmDeploy(invocation, plan.stage, gone, null);
    }
  } else {
    const details = {
      projectId,
      ...(link === null && { project: { name: naming.project } }),
      ...(copy && { copy: true }),
      region: plan.region,
      route: routeSummary(detected.route),
      ...(apps.length > 1 && { apps: apps.map((entry) => ({ name: entry.detected.app, path: entry.detected.path ?? ".", route: routeSummary(entry.detected.route) })) }),
      plan: planSummary(plan),
      ...(previews !== null && { previewRegistrations: previews.rows.map(({ kind, symbol, name, apps: on, reason }) => ({ kind, symbol, name, apps: on ?? [], ...(reason !== undefined && { reason }) })) }),
      ...(unique.length > 0 && { notices: unique }),
    };

    const gone = productionGone(plan);
    const confirm = deployConfirmCase({ stage: plan.stage.kind, confirmProd: values["confirm-prod"] === true, yes: values.yes === true, planNeedsYes: confirmable(plan) || previews !== null, recreates: gone.length > 0 });

    if (confirm !== undefined) throw deployConfirmError(confirm, { gone, goneWorded: goneFromAzure(gone), changes: describeChanges(plan), ...(copy && { alert: copyAlert }) }, details);

    // A conflict no flag settled, once the deploy stands confirmed: before any write (DRIFT_CONFLICT). Only production off CI plans one.
    if (hasConflicts(plan)) throw driftConflictError(plan);
  }

  // An agent's registration: made once the Plan stands confirmed (--yes, or nothing to confirm), before any ARM write; refused, APP_REGISTRATION_REFUSED.
  if (names === null) {
    // No terminal: a refusal is APP_REGISTRATION_REFUSED, never "back".
    const made = await makeRegistrations(invocation, login, plan);

    if (made !== "back") inFlow.planned.plan = made.plan;
  }

  // The Previews' registrations after production's, before any ARM write too.
  const addedPreviews = previews === null || link?.ci === undefined ? null : await applyAddedPreviews(invocation, { login, arm: loggedArm(login), graph: graphOf(invocation, login) }, previews, plan);

  return { login, planned: inFlow.planned, apps, notices: [...unique, ...(addedPreviews?.notices ?? [])], access: accessByName, keepsDetails, saved: addedPreviews?.saved ?? ((after) => after) };
}

/**
 * The host a new Container App will have, for the Redirect URI a brought registration's owner is asked to add: its name under
 * the Environment's default domain, when the Environment exists already
 * (Learn, "Ingress in Azure Container Apps": `<app>.<defaultDomain>`); null
 * when the Plan makes the Environment, whose domain isn't known yet.
 */
function newHostOf(arm: ArmClient, plan: Plan): (name: string) => Promise<string | null> {
  const environment = plan.items.find((entry) => entry.kind === "environment");

  return async (name) => {
    if (environment === undefined || environment.action === "create") return null;

    const domain = (await arm.get(environment.id, apiVersions.environment, managedEnvironment))?.properties?.defaultDomain;

    return domain === undefined ? null : `${name}.${domain}`;
  };
}

/** The Plan's items but the App resources it makes again: those need no yes of their own (`--confirm-prod` covers them on production, a Preview makes them with no question). */
function withoutRecreated(plan: Plan): PlanItem[] {
  return plan.items.filter((item) => item.reason !== recreatedReason);
}

/** The Apps a production Plan makes again, which its question names, or its CONFIRM_REQUIRED off a terminal; none on a Preview. */
function productionGone(plan: Plan): string[] {
  return plan.stage.kind === "production" ? recreatedApps(plan) : [];
}

/** Whether the Plan needs a yes: it creates or deletes a resource, or makes an Entra registration (the login's `+` row). */
function confirmable(plan: Plan): boolean {
  return needsConfirmation(withoutRecreated(plan)) || makesRegistration(plan);
}

function describeChanges(plan: Plan): string {
  // The build tools are no resource, as the image isn't.
  const count = (action: PlanAction) => plan.items.filter((entry) => entry.kind !== "build-tools" && entry.action === action).length;

  return [`creates ${count("create")}`, `updates ${count("update")}`, `deletes ${count("delete")}`].join(", ");
}

/**
 * The Plan's notices (an overlapping range, VNets the login couldn't see,
 * an endpoint that needs its owner's approval, a new Environment on Azure's
 * default network as nothing chose one). The last is an agent's
 * (`--json`, or `--yes` off a terminal): a person at a terminal is asked
 * instead.
 */
function networkNotices(invocation: Invocation, plan: Plan): DeployNotice[] {
  return (plan.notices ?? []).filter((notice) => !(invocation.interactive && notice.kind === "network-default"));
}

/**
 * The deploy's hint: the keys the env files name that production
 * lacks, by name and file, never a value; none when nothing is missing.
 * `app`: whose they are, in a deploy of several Apps; null for one.
 */
function envNotices(app: string | null, missing: EnvMissingKey[]): DeployNotice[] {
  if (missing.length === 0) return [];

  const keys = missing.map((key) => `${key.name} (${key.file})`).join(" · ");

  return [{ kind: "env-missing", message: app === null ? `env · not in Azure: ${keys} — azine env push` : `env · not in Azure for ${app}: ${keys} — azine env push --app ${app}`, ...(app !== null && { app }), keys: missing }];
}
