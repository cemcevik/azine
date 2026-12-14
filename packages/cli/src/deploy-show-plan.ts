// Showing a deploy's Plan, with its env and logins, and the confirmation it waits for.

import { apiVersions, ArmClient, askedScopesFor, AzineError, buildValuesOf, namedPreviewGroup, planEnvHolder, envMissing, heldWrites, isAppResource, keyScopesFor, managedEnvironment, asksPreviewAccess, needsConfirmation, needsLogin, previewGroup, previewLoginOf, previewsRegistrationKey, productionKeys, recreatedApps, recreatedReason, sharesKind, shellNameNotices, targetNamed, unchangedApps, isJob } from "@azine/engine";
import { genericNotice, routeSummary } from "./build/route.ts";
import { deployConfirmCase, deployConfirmError } from "./commands/deploy.ts";
import { jobsLeftOutNotice } from "./deploy-apps.ts";
import { appRegistrationFlagOf, askLoginsAlone, createRefusedReader, flaggedRegistration, loginQuestions, makeRegistrations, makesRegistration, tenantReader, withLogins } from "./deploy-logins.tsx";
import { confirmDeploy, nothingCreated, planReading, printNoQuestion, printPlan, goneFromAzure, whileReadingPlan } from "./deploy-screens.tsx";
import { planSummary } from "./deploy-state.ts";
import { armDeps } from "./deps.ts";
import { hasEnvFiles, hintedEnvFiles, needsEnvChoice } from "./env-files.ts";
import { envFilesPrompt } from "./env-questions.tsx";
import { scopeFlag } from "./env-scopes.ts";
import { scopesInFlow, scopesLine } from "./tui/scope-grid.tsx";
import { bumpSection } from "./ci-init-screens.tsx";
import { ciOfferQuestions, ciPreviewLoginQuestions, ciRightsRefusal, ciSignInReading, plannedCiSection, plannedCiUpdate, previewsRefusal, registryPushRefusal } from "./ci-init.ts";
import { inCiMode } from "./login/github-actions.ts";
import { linkAfterDeploy } from "./deploy-apply.ts";
import { ownKeptForPreviews, previewDeployLogins } from "./preview-access.tsx";
import { previewKeysMissingNotice, productionOnlyKeys } from "./preview-env.ts";
import { lineCount, whileWorking } from "./tui/look.tsx";
import { askedAny, askQuestions, linesOfAnswers, newTrail } from "./tui/questions.tsx";
import { askAtTerminal, buildAlone, decidedBuild } from "./deploy-ask.ts";
import { envAbout, envStoreOf, firstEnv, keyScopes, movedEnv } from "./deploy-env.ts";
import { newProjectName, readPlan, savedOf } from "./deploy-read-plan.ts";
import { askConflicts, driftConflictError, hasConflicts } from "./deploy-conflicts.tsx";

import type { LoginAnswers } from "./deploy-logins.tsx";
import type { CiAnswers, CiChecks, CiHeld, CiUpdate } from "./ci-init.ts";
import type { CiSection } from "./ci-init-screens.tsx";
import type { PreviewKeys } from "./preview-env.ts";
import type { ConflictPicks } from "./deploy-conflicts.tsx";
import type { ChosenBuild } from "./build/choice.ts";
import type { Invocation } from "./cli.ts";
import type { LoginAsked } from "./deploy-logins.tsx";
import type { FirstDeployAnswers } from "./deploy-screens.tsx";
import type { DeployNotice } from "./deploy-state.ts";
import type { HeldWrite, KeyScopes } from "@azine/engine";
import type { Login } from "./login/logins.ts";
import type { Question, Trail } from "./tui/questions.tsx";
import type { Access, PreviewAccessApp, AzureEnv, EnvFileText, EnvKey, EnvMissingKey, Plan, PlanAction, PlanItem } from "@azine/engine";
import type { ReactNode } from "react";
import type { DeployApp, Settled } from "./deploy-settled.ts";
import type { Planned, PlannedApp } from "./deploy-read-plan.ts";

/** What a person's questions found once they read the Plan: the Plan, and the env files ticked (null until the question is answered). */
export type InFlow = { planned: Planned | null; /** The Plan as `planned` was read, before a showing's logins and env holder went on it. */ asRead: { planned: Planned; plan: Plan } | null; files:EnvFileText[] | null; build: ChosenBuild | null; /** The login questions asked on their own: each App's access, and a registration given where the login may not create one. */ access: LoginAnswers | null; /** The CI questions' answers: undefined when they weren't asked, null at a no. */ ci?: CiAnswers | null; /** CI's section of the Plan last shown: what a yes to GitHub Actions sets up after the deploy. */ ciSection?: CiSection; /** A later deploy's CI rows to bring up to date after it. */ ciUpdate?: CiUpdate; /** The CI questions asked on their own, where flags answered every other question: where a no to the Plan goes back to, unless it goes back to the env files or the grid asked on their own after them, which keeps their answer (`kept`). */ ciAlone: { trail: Trail<CiHeld>; /** The Previews' login questions asked on their own, after the env files and the grid. */ login: Trail<CiHeld>; initial: CiHeld; kept?: { answer: CiAnswers | null | undefined } } };

/** An App's own resource in the Plan (its Container App, job or Function App): the one App resource with one App, the App's own with several. */
export function appItemOf(plan: Plan, app: string): PlanItem | undefined {
  return plan.items.find((entry) => isAppResource(entry.kind) && (entry.app === undefined || entry.app === app));
}

/** Whether the Plan creates the App's own resource: its first deploy, whose env is chosen now. */
function createsApp(plan: Plan, app: string): boolean {
  return appItemOf(plan, app)?.action === "create";
}

/** One App as the deploy goes ahead with it: its keys a first deploy uploads (none on a later one) and the files they are from, from the Project's root, the env its build gets, and the env its existing Container App runs with (null for a new one). */
type ShownApp = PlannedApp & { envKeys: EnvKey[]; envFiles: string[]; buildEnv: { name: string; value: string }[]; running: AzureEnv | null; /** Each uploaded key's scopes, null when none was uploaded; and the values for the env holder. */ scopes: KeyScopes | null; held: HeldWrite[] };

/** What a deploy goes ahead with once its Plan is shown, and confirmed where it asks. */
type Shown = {
  login: Login;
  planned: Planned;
  /** Every App the Plan deploys, the first among them. */
  apps: ShownApp[];
  notices: DeployNotice[];
  /** Who may visit each App once deployed, by its name. */
  access: Map<string, Access>;
};

/**
 * The questions, the Plan, and its question: what the deploy goes ahead
 * with, or null when a person said no to the Plan and goes back to the
 * last question asked (in `trail`, or the env files asked on their own).
 */
export async function showPlan(invocation: Invocation, settled: Settled, inFlow: InFlow, trail: Trail<FirstDeployAnswers>, again: boolean): Promise<Shown | null> {
  const { io, values } = invocation;
  const { link, env } = settled;
  // The ARM client a login reads Azure with, its requests in the deploy's log.
  const loggedArm = (signedIn: Login) => new ArmClient({ ...armDeps(invocation, signedIn.credential), logger: settled.log.logger }, invocation.cloud);

  // A person's first deploy reads the Plan once the questions before it are answered, asking nothing: the login questions and the env
  // files after it hang on what it found, kept in inFlow. Going back past it and on again reads the Plan again.
  const planQuestion: Question<FirstDeployAnswers> = {
    id: "plan",
    reading: planReading(settled.log),
    async ask(answers) {
      inFlow.planned = await readPlan(invocation, settled, answers.login, answers, answers.build ?? decidedBuild(settled.build));
      inFlow.files = null;

      return { auto: { answers, line: null } };
    },
  };

  // After the login questions, which env files to upload, so the files, where each key applies and the Plan come one after another:
  // esc there goes back to the question before it. Several Apps are each asked theirs, one after another, in the flow:
  // esc goes back to the App before.
  const envQuestion: Question<FirstDeployAnswers> = {
    id: "env",
    reading: planReading(settled.log),
    ask(answers) {
      inFlow.files = null;

      if (inFlow.planned === null || settled.stage.kind === "preview" || settled.apps.length > 1 || !createsApp(inFlow.planned.plan, inFlow.planned.detected.app) || !needsEnvChoice(env.choice, env.found)) return Promise.resolve({ auto: { answers, line: null } });

      const [only] = inFlow.planned.apps;

      return Promise.resolve({
        tick: envFilesPrompt(
          env.found,
          only === undefined ? null : envAbout(only, false),
          (files) => {
            inFlow.files = files;

            // A new answers object: the scope grid after it reads the files ticked, and is asked anew when they change.
            return { ...answers };
          },
          only === undefined ? "secrets" : envStoreOf(only),
        ),
      });
    },
  };

  // The App the Plan as read holds in folder `path`.
  const plannedAt = (path: string) => inFlow.planned?.apps.find((entry) => (entry.detected.path ?? ".") === path);

  const appEnvQuestions = settled.apps.length > 1
    ? settled.apps.map((app): Question<FirstDeployAnswers> => {
        const path = app.detected.path ?? ".";

        return {
          id: `env:${path}`,
          reading: planReading(settled.log),
          ask(answers) {
            const planned = plannedAt(path);

            // An App unticked, one whose Container App exists, or one whose env the flags chose: nothing to ask.
            if (settled.stage.kind === "preview" || inFlow.planned === null || planned === undefined || !createsApp(inFlow.planned.plan, planned.detected.app) || !needsEnvChoice(planned.env.choice, planned.env.found)) return Promise.resolve({ auto: { answers, line: null } });

            return Promise.resolve({ tick: envFilesPrompt(planned.env.found, envAbout(planned, true), (files) => ({ ...answers, envFiles: { ...answers.envFiles, [path]: files } }), envStoreOf(planned)) });
          },
        };
      })
    : [];

  // Whether Previews are on: the CI questions' answer where they were asked, else azine.json's.
  // Off, a grid has no Preview column at all.
  const previewsOn = (ci: CiAnswers | null | undefined) => (ci === undefined ? link?.ci?.previews === "pull-request" : ci?.previews === "pull-request");
  const columnsOf = (planned: PlannedApp, ci: CiAnswers | null | undefined) => askedScopesFor({ target: planned.detected.route.target, kind: savedOf(planned)?.kind }, previewsOn(ci));

  // Each App's key scopes right after its env files, in the flow, so the CI questions, the files, where each key applies and the Plan come
  // one after another, after the Previews answer, which the grid's Preview column
  // follows: esc goes back to the env files. Where the grid isn't asked here (a flag, --yes, an App moved to another Target), it is asked,
  // or settled, before the Plan as before.
  const scopeQuestions = settled.apps.map((app): Question<FirstDeployAnswers> => {
    const path = app.detected.path ?? ".";

    return {
      id: `scopes:${path}`,
      reading: planReading(settled.log),
      async ask(answers) {
        const skip = { auto: { answers, line: null } };
        const planned = plannedAt(path);

        if (settled.stage.kind === "preview" || inFlow.planned === null || planned === undefined || planned.movedFrom !== undefined || scopeFlag(values) !== undefined || values.yes === true) return skip;

        const several = settled.apps.length > 1;
        const ticked = several ? (answers.envFiles?.[path] ?? null) : inFlow.files;

        // Files not chosen yet would be asked here: left to the deploy, as before.
        if (ticked === null && needsEnvChoice(planned.env.choice, planned.env.found)) return skip;

        const name = planned.detected.app;
        const first = await firstEnv(invocation, createsApp(inFlow.planned.plan, name), planned.env, ticked, envAbout(planned, several), settled.root, envStoreOf(planned));
        const columns = columnsOf(planned, answers.ci);

        if (first === null || first.keys.length === 0 || columns.length === 0) return skip;

        const keys = first.keys.map((key) => key.name);
        const named = several ? name : undefined;

        return {
          screen: ({ back, settle }) => scopesInFlow({ keys, sources: first.sources, app: named, columns, back, done: (scopes) => settle({ answers: { ...answers, scopes: { ...answers.scopes, [path]: scopes } }, line: scopesLine(scopes, named, columns) }) }),
        };
      },
    };
  });

  // The env files, then the scopes: several Apps each their files, then each their grid, as before the grid joined the flow.
  const envAndScopes = [...appEnvQuestions, ...scopeQuestions];

  // Who may visit an App in production: --access, else the answer given, else azine.json's, else the App's on its old Target, else anyone.
  const productionAccessOf = (app: DeployApp, answered: Access | undefined): Access => settled.accessFlag ?? answered ?? app.linked?.access ?? app.movedFrom?.access ?? "public";

  // Each new App's login questions, before the env files'.
  const loginAsked = (app: DeployApp): LoginAsked => {
    const path = app.detected.path ?? ".";

    return {
      path,
      name: () => plannedAt(path)?.detected.app ?? app.detected.app,
      asked: () => {
        const planned = plannedAt(path);

        // Asked for a Function App as for a Container App: both Targets take the login. Not for a new App beside a moved one: it takes that App's access. Never for a job, which no one visits.
        return settled.accessFlag === undefined && values.yes !== true && inFlow.planned !== null && planned !== undefined && planned.linked?.access === undefined && !isJob(savedOf(planned)) && planned.movedFrom === undefined && createsApp(inFlow.planned.plan, planned.detected.app);
      },
    };
  };

  const tenant = tenantReader(invocation);
  const readRefused = createRefusedReader(invocation, tenant);
  // Not where a registration is already at hand: --app-registration's, or the Project's (a `people` App's own left to the ask after the confirm).
  const createRefused = (login: Login) => (appRegistrationFlagOf(invocation) !== undefined || link?.appRegistration !== undefined ? Promise.resolve(null) : readRefused(login));
  // Where the login may not create an app registration, its client ID is asked at the yes to the login question, before the Plan.
  const loginQs = link === null ? loginQuestions<FirstDeployAnswers>(settled.apps.map(loginAsked), (answers) => tenant(answers.login), settled.apps.length > 1, (answers) => createRefused(answers.login)) : [];

  // A first production deploy at a terminal asks the CI questions after the login questions and before the env files, its Yes greyed out when CI cannot be set up:
  // every check read before its question, from the Plan as read and the login answers.
  const offersCi = link === null && settled.stage.kind !== "preview" && invocation.interactive && values.yes !== true;

  const ciChecks = <T extends CiHeld,>(loginOf: (answers: T) => Login, accessOf: (answers: T, path: string) => Access | undefined, givenOf: (answers: T, path: string) => string | undefined): CiChecks<T> => {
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

        return (await previewsRefusal(armOf(answers), previewGroup(choices, settled.previewGroup))) ?? (await registryPushRefusal(armOf(answers), production));
      },
      // Who may open the Previews: each App with its production access, asked only where one serving requests is public.
      previewLogin: async (answers) => {
        const apps = productionAccess(answers);

        if (!asksPreviewAccess(apps)) return null;

        const refused = await createRefused(loginOf(answers));
        const clientId = apps.find((app) => app.access === "tenant" && app.clientId !== undefined)?.clientId ?? appRegistrationFlagOf(invocation);

        return { name: newProjectName(settled.root, planned()), clientId, apps, tenant: refused?.tenant ?? (await tenant(loginOf(answers))), refused };
      },
      signIn: (answers) => {
        const { plan, projectId } = planned();
        const flagged = appRegistrationFlagOf(invocation);
        const side = answers.ci ?? undefined;
        const preview = side?.previewBrought;

        // Each App's login on its Previews: production's, else the Previews' access; the registration it signs in with as given in the flow.
        const logins = productionAccess(answers).flatMap((app) => {
          const login = previewLoginOf(app.access, side);

          if (!app.web || !needsLogin(login.access)) return [];

          const clientId = login.separate ? (preview?.key === previewsRegistrationKey ? preview.clientId : undefined) : needsLogin(app.access) ? (app.clientId ?? flagged) : preview?.clientId;

          return [{ app: app.app, access: login.access, clientId, separate: login.separate }];
        });

        const environment = plan.items.find((item) => item.kind === "environment" && item.action !== "create");

        return ciSignInReading(invocation, loginOf(answers).credential, { projectId, name: newProjectName(settled.root, planned()), environmentId: environment?.id ?? null }, logins);
      },
    };

    function productionAccess(answers: T): PreviewAccessApp[] {
      return planned().apps.map((app) => {
        const path = app.detected.path ?? ".";

        return { app: app.detected.app, access: productionAccessOf(app, accessOf(answers, path)), web: !isJob(savedOf(app)), clientId: givenOf(answers, path) };
      });
    }
  };

  const firstDeployChecks = ciChecks<FirstDeployAnswers>((answers) => answers.login, (answers, path) => answers.access?.[path], (answers, path) => answers.registrations?.[path]?.clientId);
  const ciQs = offersCi ? ciOfferQuestions<FirstDeployAnswers>(invocation, settled.root, firstDeployChecks) : [];
  // How Previews sign in, after the env files and the grid: Previews, the keys they get, then their login.
  const ciLoginQs = offersCi ? ciPreviewLoginQuestions<FirstDeployAnswers>(invocation, firstDeployChecks) : [];
  const { login, asked } = await askAtTerminal(invocation, settled, [planQuestion, ...loginQs, ...ciQs, envQuestion, ...envAndScopes, ...ciLoginQs], trail, again);
  // No other question asked: the build question on its own, before the Plan, once.
  const build = asked?.build ?? (inFlow.build ??= await buildAlone(invocation, settled, login, asked?.choices.registry));

  // Placed here by that answer: Railpack runs here now, with Detected's line.
  if (build.choice.location === "local" && invocation.interactive) await whileWorking(io, "Working out how to build this folder…", settled.recipeHere(asked ?? undefined));

  const reading = () => readPlan(invocation, settled, login, asked, build);

  // At a terminal, seconds of reads before the Plan shows, with its names: a turning line meanwhile. Shown again with the same answers, it isn't read again.
  inFlow.planned ??= await whileReadingPlan(invocation, settled.log, reading());

  // Shown again after no to the Plan without reading it anew (back to the env files or a login question): this time's logins, scopes and
  // env holder go on the Plan as it was read, not on the one shown last.
  if (inFlow.asRead?.planned === inFlow.planned) inFlow.planned.plan = { ...inFlow.asRead.plan, items: [...inFlow.asRead.plan.items] };
  else inFlow.asRead = { planned: inFlow.planned, plan: { ...inFlow.planned.plan, items: [...inFlow.planned.plan.items] } };

  // Asked on their own when no other question was (a later deploy's new App, or flags that answered the rest); never with --access or --yes.
  if (inFlow.access === null) {
    // A Preview takes production's access: nothing to ask.
    const alone = (asked === null || link !== null) && settled.stage.kind !== "preview" && invocation.interactive && values.yes !== true && settled.accessFlag === undefined ? settled.apps.map(loginAsked).filter((app) => app.asked()) : [];

    inFlow.access = alone.length === 0 ? {} : await askLoginsAlone(invocation, login, alone, settled.apps.length > 1, nothingCreated(), createRefused);
  }

  // A Preview's logins follow `ci.previewAccess`: its Apps' access is their Previews', which the result and the driver carry.
  const previewSide = inFlow.planned.plan.stage.kind === "preview" && link !== null ? previewDeployLogins(link) : null;
  const accessByName = new Map(inFlow.planned.apps.map((app) => [app.detected.app, previewSide?.apps.get(app.detected.app)?.access ?? productionAccessOf(app, asked?.access?.[app.detected.path ?? "."] ?? inFlow.access?.access?.[app.detected.path ?? "."])] as const));

  {
    const { planned } = inFlow;
    const projectName = link?.name ?? newProjectName(settled.root, planned);
    const arm = loggedArm(login);

    // --app-registration: the Project's for its `tenant` Apps, or one `people` App's own, replacing what azine.json had.
    // A client ID given in the flow goes where --app-registration would: a `tenant` App's is the Project's, a `people` App's its own.
    const given = { ...inFlow.access?.registrations, ...asked?.registrations };
    const givenFor = (app: DeployApp, access: Access) => (accessByName.get(app.detected.app) === access ? given[app.detected.path ?? "."]?.clientId : undefined);
    const givenProject = planned.apps.map((app) => givenFor(app, "tenant")).find((clientId) => clientId !== undefined);
    const flagged = flaggedRegistration(appRegistrationFlagOf(invocation), accessByName);
    const replaced = (before: string | undefined, now: string | undefined) => (now !== undefined && before !== undefined && before !== now ? before : undefined);
    const newHost = newHostOf(arm, planned.plan);
    // A Preview's logins follow `ci.previewAccess`: an App public in production may sign in on its Previews, with production's
    // registration or the Previews' own, which goes as one brought (`replaced` the same, so nothing is taken off another). Production keeps
    // the own registration of an App public there whose Previews sign in with it.
    const keptForPreviews = planned.plan.stage.kind === "preview" ? new Set<string>() : ownKeptForPreviews(link);
    const projectBrought = previewSide === null ? (flagged.project ?? givenProject ?? link?.appRegistration) : previewSide.brought;

    const logins = withLogins(
      invocation,
      arm,
      login,
      planned.plan,
      {
        projectId: planned.projectId,
        name: projectName,
        brought: projectBrought,
        replaced: previewSide === null ? replaced(link?.appRegistration, flagged.project) : projectBrought,
        flagged: flagged.project !== undefined || givenProject !== undefined,
        made: link?.madeAppRegistration,
        preview: planned.plan.stage.kind === "preview",
        signIn: link?.ci?.signIn,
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
          had: app.linked?.access ?? "public",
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

    planned.plan = (await whileReadingPlan(invocation, settled.log, logins)).plan;
  }

  const { plan, names, projectId, detected, appEnvOf, heldEnvOf } = inFlow.planned;
  // Flags answered every other question, so the env files are asked on their own: no to the Plan goes back to them.
  const filesAlone = invocation.interactive && plan.stage.kind !== "preview" && settled.apps.length <= 1 && inFlow.files === null && createsApp(plan, detected.app) && needsEnvChoice(env.choice, env.found) && inFlow.planned.apps[0]?.movedFrom === undefined;
  const notices: DeployNotice[] = [];
  const apps: ShownApp[] = [];
  let filesLine: ReactNode = null;
  // The lines the scope grids left, taken off the screen with the Plan on n.
  let gridLines = 0;
  // Whether the deploy creates an App with its env files: their keys left out are the person's choice, not a gap to warn of.
  let created = false;
  // A Preview deploy's Apps and the keys each has once it is done: what production has beyond them is said.
  const previewKeys: PreviewKeys[] = [];
  // Flags answered every other question: the CI questions asked on their own, before the env files and the grid asked on their own, so
  // the grid follows the Previews answer; a no to the Plan that goes back to the files or the grid keeps their answers.
  const ciAlone = offersCi && asked === null && names !== null;
  const kept = inFlow.ciAlone.kept;

  delete inFlow.ciAlone.kept;

  const aloneChecks = () => ciChecks<CiHeld>(() => login, (_answers, path) => inFlow.access?.access?.[path], (_answers, path) => inFlow.access?.registrations?.[path]?.clientId);
  // The CI offer's answer, before the Previews' login questions: the grid's columns follow its Previews answer.
  const offered = !ciAlone ? asked?.ci : kept !== undefined ? kept.answer : (await askQuestions<CiHeld>(io, inFlow.ciAlone.initial, ciOfferQuestions<CiHeld>(invocation, settled.root, aloneChecks()), nothingCreated(), inFlow.ciAlone.trail)).ci;

  for (const planned of inFlow.planned.apps) {
    const name = planned.detected.app;
    const ticked = settled.apps.length > 1 ? (asked?.envFiles?.[planned.detected.path ?? "."] ?? null) : inFlow.files;
    // A new App beside one moved to another Target gets the env that App runs with, not its files.
    const fromFiles = () => firstEnv(invocation, createsApp(plan, name), planned.env, ticked, envAbout(planned, settled.apps.length > 1), settled.root, envStoreOf(planned));
    // A Preview uploads no env files: its env comes with the env holder.
    const first = plan.stage.kind === "preview" ? null : planned.movedFrom === undefined ? await fromFiles() : await movedEnv(planned.movedFrom, inFlow.planned.choices, appEnvOf);
    // Each key's scopes where an App's first deploy uploads them: its App gets those ticked for Production, the env holder those for Preview or Development; a job's keys take Production and Development.
    const columns = keyScopesFor({ target: planned.detected.route.target, kind: savedOf(planned)?.kind });
    const fromFlow = asked?.scopes?.[planned.detected.path ?? "."];
    // The grid's columns follow the Previews answer; `--scope` and the notice off a terminal keep the App's.
    const asking = { several: settled.apps.length > 1, columns, grid: columnsOf(planned, offered), sources: first?.sources ?? {} };
    const scoped = fromFlow !== undefined ? { scopes: fromFlow, notice: null, lines: 0 } : first === null || first.keys.length === 0 || columns.length === 0 ? null : await keyScopes(invocation, first.keys.map((key) => key.name), name, asking);

    gridLines += scoped?.lines ?? 0;
    const envKeys = scoped === null ? (first?.keys ?? []) : productionKeys(first?.keys ?? [], scoped.scopes);
    const appItem = appItemOf(plan, name);

    if (first !== null && appItem !== undefined) appItem.env = scoped === null ? first.summary : { ...first.summary, add: first.summary.add.filter((key) => envKeys.some((entry) => entry.name === key)) };

    if (scoped?.notice !== undefined && scoped.notice !== null) notices.push(scoped.notice);

    filesLine ??= first?.filesLine ?? null;

    if (first !== null) created = true;

    // What the build gets: the values the App has after this deploy. A new App's are the files'; an existing one's, Azure's.
    const running = first !== null || appItem === undefined ? null : await appEnvOf({ target: planned.detected.route.target, kind: savedOf(planned)?.kind }, appItem.id, name);
    // A new Preview's are the env holder's.
    const buildEnv = first !== null || appItem === undefined ? envKeys.map(({ name: key, value }) => ({ name: key, value })) : running === null ? ((await heldEnvOf?.(name)) ?? []) : buildValuesOf(running);

    if (plan.stage.kind === "preview") previewKeys.push({ app: name, has: running === null ? buildEnv.map((key) => key.name) : running.keys.map((key) => key.name) });
    // The keys the env files name that Azure lacks once this deploy is done: a first deploy's uploads count as in Azure.
    const inAzure = first !== null ? envKeys.map((key) => key.name) : (running?.keys.map((key) => key.name) ?? []);
    // A first deploy's keys an app started through sh won't see are uploaded as any other, and said.
    const generic = genericNotice(planned.detected.route);

    // The notice of a saved Route kept over what detection found now (keptRouteNotice).
    const keptRoute = planned.routed.notice;

    const { recipe } = planned.detected;
    // Another package manager's lockfile on a Function App: built with npm all the same, and said.
    const lockfile = recipe.method === "azure" && recipe.otherLockfile !== null ? [{ kind: "lockfile-not-used" as const, message: `${name} has ${recipe.otherLockfile}; ${targetNamed(planned.detected.route.target).label} builds it with npm from package.json's versions`, lockfile: recipe.otherLockfile, app: name }] : [];

    notices.push(...(keptRoute === null ? [] : [keptRoute]), ...(generic === null ? [] : [generic]), ...lockfile, ...(plan.stage.kind === "preview" ? [] : envNotices(envMissing(hintedEnvFiles(planned.env.found), inAzure, envStoreOf(planned)))), ...shellNameNotices(envKeys.map((key) => key.name), planned.detected.recipe.method === "railpack"));
    apps.push({ ...planned, envKeys, envFiles: first?.envFiles ?? [], buildEnv, running, scopes: scoped?.scopes ?? null, held: scoped === null ? [] : heldWrites(name, first?.keys ?? [], scoped.scopes) });
  }

  // Asked on their own, the Previews' login questions come after the env files and the grid, as in the flow.
  const ci = !ciAlone || offered === undefined || offered === null ? offered : (await askQuestions<CiHeld>(io, { ci: offered }, ciPreviewLoginQuestions<CiHeld>(invocation, aloneChecks()), nothingCreated(), inFlow.ciAlone.login)).ci;

  delete inFlow.ci;

  if (ci !== undefined) inFlow.ci = ci;

  // A key ticked for Preview or Development: the Preview group, found or made, and the env holder in it join a production deploy's Plan.
  if (plan.stage.kind === "production" && apps.some((entry) => entry.held.length > 0) && !plan.items.some((entry) => entry.kind === "env-holder")) {
    const arm = loggedArm(login);
    // Production's Environment when the Plan has none of its own, for a Function App's apply to write the holder in; none in a Project whose Apps all run on Functions, whose holder gets an Environment of its own.
    const added = await whileReadingPlan(invocation, settled.log, planEnvHolder(arm, plan, previewGroup(plan, link?.stages.preview?.resourceGroup ?? settled.previewGroup).name, link?.stages.production.environment ?? null));
    const at = plan.items.findIndex((entry) => entry.kind === "resource-group");

    plan.items.splice(at + 1, 0, ...added.filter((entry) => entry.kind === "preview-group"));
    // After the Environment it runs in: the Plan's own, else the Preview group.
    const environment = plan.items.findIndex((entry) => entry.kind === "environment");
    const after = environment === -1 ? plan.items.findIndex((entry) => entry.kind === "preview-group") : environment;

    plan.items.splice(after + 1, 0, ...added.filter((entry) => entry.kind === "holder-environment" || entry.kind === "env-holder"));
  }

  // --preview-group on a production deploy whose Plan needs no Preview group is never dropped: one that is there is its kept row, linked; else its name is saved, and the first Preview deploy makes it.
  const named = plan.stage.kind === "production" && link?.stages.preview === undefined && !plan.items.some((entry) => entry.kind === "preview-group") ? settled.previewGroup : undefined;

  if (named !== undefined) {
    const found = await namedPreviewGroup(loggedArm(login), plan, named);

    if (found === null) notices.push({ kind: "preview-group-saved", message: `${named} is saved as the Preview group; the first Preview deploy makes it` });
    else plan.items.splice(plan.items.findIndex((entry) => entry.kind === "resource-group") + 1, 0, found);
  }

  // Every Preview deploy names production's keys its Previews go without, never their values.
  const keysMissing = plan.stage.kind === "preview" && link !== null ? previewKeysMissingNotice(await productionOnlyKeys(loggedArm(login), link, previewKeys), previewKeys.length > 1) : null;

  if (keysMissing !== null) notices.push(keysMissing);

  // Of several Apps, those whose image and resources are as Azure has them: nothing built or sent for them.
  const unchanged = (plan.apps?.length ?? 1) > 1 ? unchangedApps(plan) : [];

  if (unchanged.length > 0) notices.push({ kind: "apps-unchanged", message: `Nothing changed for ${unchanged.join(", ")}: not built and not sent again`, apps: unchanged });

  notices.push(...settled.notices, ...(inFlow.planned.leftOut.length > 0 ? [jobsLeftOutNotice(inFlow.planned.leftOut)] : []), ...networkNotices(invocation, plan));

  // Said once each, though several Apps may each give it.
  const unique = notices.filter((notice, index) => notices.findIndex((other) => other.kind === notice.kind && other.message === notice.message) === index);
  const envFound = apps.some((entry) => hasEnvFiles(entry.env.found));

  if (names !== null) {
    // A deploy that creates the App uploads every key of the files ticked: the files left unticked are the person's choice, not a gap to warn of (agents still get it, choosing by flags).
    // The range question said what the login couldn't see: the Plan doesn't say it again.
    // Railpack's generic path is said under Detected, not again under the Plan.
    // A lockfile not used is said on the Build line and the Building row a person sees, not under the Plan.
    // Unchanged Apps are their Plan rows, each kept.
    const shownNotices = unique.filter((notice) => notice.kind !== "framework-unknown" && notice.kind !== "lockfile-not-used" && notice.kind !== "apps-unchanged" && !(created && notice.kind === "env-missing") && !(asked?.network?.rangeAsked === true && notice.kind === "networks-unseen"));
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
      envLine: envFound || env.choice?.kind === "named",
      railpack: detected.recipe.method === "railpack",
    };

    // CI set up after the deploy at a yes: its rows, read for the Project as this deploy links it, a section of the Plan before its one question.
    delete inFlow.ciSection;
    delete inFlow.ciUpdate;

    if (ci !== undefined && ci !== null) {
      // The registrations this deploy makes as made, so CI's rows don't make them again; their client IDs, unknown yet, go unread before the deploy.
      const registrations = (plan.registrations ?? []).map((row) => (row.madeByAzine && row.clientId === undefined ? { ...row, clientId: madeByThisDeploy } : row));
      const ciLink = linkAfterDeploy(settled, { planned: { ...inFlow.planned, plan: { ...plan, registrations } }, apps, access: accessByName });

      inFlow.ciSection = await whileReadingPlan(invocation, settled.log, plannedCiSection(invocation, { link: ciLink, root: settled.root, answered: ci, login }));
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
    const ciShown = bump === undefined ? inFlow.ciSection : inFlow.ciSection === undefined ? bumpSection(bump, link?.ci) : { ...inFlow.ciSection, bump };
    const shownContext = ciShown === undefined ? planContext : { ...planContext, ci: ciShown };
    let planLines = printPlan(invocation, plan, shownContext);
    let made: Exclude<Awaited<ReturnType<typeof makeRegistrations>>, "back"> = { plan, brought: null };
    const gone = productionGone(plan);
    // --yes alone is no consent to make a production App again: the question asks it unless --confirm-prod, as off a terminal.
    const asksDeploy = values.yes !== true || (gone.length > 0 && values["confirm-prod"] !== true);
    // A setting changed both in azine.json and in Azure, which no flag settled: asked under the Plan, before its question.
    let asking = hasConflicts(plan);
    let shown = plan;
    const conflictTrail = newTrail<ConflictPicks>();

    for (;;) {
      if (asking) shown = await askConflicts(io, plan, conflictTrail);

      // Conflicts asked are always followed by the deploy question, whatever the Plan, so their last answer never writes production at once.
      if (asking && asksDeploy) {
        // No goes back to the last conflict, its answers' lines taken off the screen and drawn again; the Plan stays.
        const answer = await confirmDeploy(invocation, plan.stage, true, linesOfAnswers(io, conflictTrail), false, gone);

        conflictTrail.answersErased = answer === "back in place";

        if (answer !== "deploy") continue;
      }
      // A person's yes stands for --yes; a Plan that creates and deletes nothing needs neither.
      // A production App gone from Azure is asked about at the deploy question; a Preview makes it again with no question.
      else if (!confirmable(shown) && gone.length === 0) printNoQuestion(invocation, recreatedApps(shown).length > 0);
      else if (asksDeploy) {
        // The env files or the grid asked on their own after the CI questions asked on their own: no goes back to them, the CI answers kept above.
        // The Previews' login questions asked on their own after them: no goes back to them too, their lines drawn again, the CI offer's answer kept above.
        const loginAsked = ciAlone && askedAny(inFlow.ciAlone.login);
        const envAlone = ciAlone && (filesAlone || gridLines > 0);
        const keepsOffer = envAlone || loginAsked;
        const ciLines = (ciAlone && !keepsOffer ? linesOfAnswers(io, inFlow.ciAlone.trail) : 0) + (loginAsked ? linesOfAnswers(io, inFlow.ciAlone.login) : 0);
        const ciAsked = ciAlone && (askedAny(inFlow.ciAlone.trail) || loginAsked);

        // No goes back in place: the Plan comes off the screen with the questions' answers, which they draw again, or the env files' line, asked again on its own.
        const answer = await confirmDeploy(invocation, plan.stage, askedAny(trail) || filesAlone || ciAsked, (filesAlone ? lineCount(io, filesLine) : linesOfAnswers(io, trail)) + gridLines + ciLines + planLines, !filesAlone, gone);
        const erased = answer === "back in place" || answer === "back cleared";

        trail.answersErased = erased && !filesAlone;
        trail.screenCleared = answer === "back cleared";
        inFlow.ciAlone.trail.answersErased = erased && !keepsOffer;
        inFlow.ciAlone.login.answersErased = erased;

        if (erased && keepsOffer) inFlow.ciAlone.kept = { answer: offered };

        if (answer !== "deploy") return null;
      }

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
      await confirmDeploy(invocation, plan.stage, false, 0, false, gone);
    }
  } else {
    const details = {
      projectId,
      region: plan.region,
      route: routeSummary(detected.route),
      ...(apps.length > 1 && { apps: apps.map((entry) => ({ name: entry.detected.app, path: entry.detected.path ?? ".", route: routeSummary(entry.detected.route) })) }),
      plan: planSummary(plan),
      ...(unique.length > 0 && { notices: unique }),
    };

    const gone = productionGone(plan);
    const confirm = deployConfirmCase({ stage: plan.stage.kind, confirmProd: values["confirm-prod"] === true, yes: values.yes === true, planNeedsYes: confirmable(plan), recreates: gone.length > 0 });

    if (confirm !== undefined) throw deployConfirmError(confirm, { gone, goneWorded: goneFromAzure(gone), changes: describeChanges(plan) }, details);

    // A conflict no flag settled, once the deploy stands confirmed: before any write (DRIFT_CONFLICT). Only production off CI plans one.
    if (hasConflicts(plan)) throw driftConflictError(plan);
  }

  // An agent's registration: made once the Plan stands confirmed (--yes, or nothing to confirm), before any ARM write; refused, APP_REGISTRATION_REFUSED.
  if (names === null) {
    // No terminal: a refusal is APP_REGISTRATION_REFUSED, never "back".
    const made = await makeRegistrations(invocation, login, plan);

    if (made !== "back") inFlow.planned.plan = made.plan;
  }

  return { login, planned: inFlow.planned, apps, notices: unique, access: accessByName };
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

/** The client ID a registration the deploy makes stands in with, for the CI section planned before it; nothing reads it. */
const madeByThisDeploy = "made-by-this-deploy";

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
 * The deploy's hint: the keys the env files name that Azure
 * lacks, by name and file, never a value; none when nothing is missing.
 */
function envNotices(missing: EnvMissingKey[]): DeployNotice[] {
  if (missing.length === 0) return [];

  return [{ kind: "env-missing", message: `env · not in Azure: ${missing.map((key) => `${key.name} (${key.file})`).join(" · ")} — azine env push`, keys: missing }];
}
