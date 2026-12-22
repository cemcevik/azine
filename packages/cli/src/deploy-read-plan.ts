// Reading Azure for a deploy's Plan: each App's plan, its image source and the infrastructure choices.

import { basename } from "node:path";
import { ArmClient, AzineError, appName, appObject, buildValuesOf, checkPreviewGroup, defaultRegion, defaultTarget, deployOrder, envHash, imageKey, imageParts, imageSources, jobArgs, jobSettingsOf, planProject, previewResourceName, projectRegistryName, readAppEnv, refuseGroupDeleting, settingsOf, sharesKind, stagePlace, targetNamed, targetOf, isJob, nameOf } from "@azine/engine";
import { remoteBuildPlan } from "./build/build-tools.ts";
import { buildFolderOf, detectBuild } from "./build/detect.ts";
import { buildMethodOf, routeTo, workspaceTargetRefusal } from "./build/route.ts";
import { tasksRefusalAt } from "./build/no-tasks.ts";
import { imageSourceHash } from "./build/source-hash.ts";
import { listChoices } from "./choices.ts";
import { deployableLink, jobsInPreview } from "./deploy-apps.ts";
import { answeredTarget, planNames } from "./deploy-screens.tsx";
import { askedNetwork } from "./deploy-network.ts";
import { settledByFlag } from "./deploy-conflicts.tsx";
import { armDeps } from "./deps.ts";
import { listEnvFiles, needsEnvChoice } from "./env-files.ts";
import { linkFile } from "./link.ts";
import { lastUsed, unlinkedProjectId } from "./machine-state.ts";
import { heldBuildEnv } from "./preview-env.ts";
import { inCiMode } from "./login/github-actions.ts";
import { checkEnvironmentSubscription } from "@azine/engine";
import { startingSchedule } from "./apps-question.tsx";
import { describeMissing, linkedEnvironment, missingEnv, neededChoices, outsideEnvironment, regionNearTimeZone, regionWithoutAzure } from "./deploy-answers.ts";

import type { ChosenBuild } from "./build/choice.ts";
import type { Invocation } from "./cli.ts";
import type { DetectedBuild, FirstDeployAnswers } from "./deploy-screens.tsx";
import type { AppEntry, AppSettings, Link } from "@azine/engine";
import type { Login } from "./login/logins.ts";
import type { AppSort, AppToPlan, AzureEnv, EnvValue, InfrastructureChoices, JobPlan, Plan, TargetName } from "@azine/engine";
import type { DeployApp, Settled } from "./deploy-settled.ts";
import type { Answers } from "./deploy-answers.ts";

/** One App of the Plan: what was detected, with its name as the person kept or changed it and where it builds, and its folder, env files and azine.json entry. */
export type PlannedApp = DeployApp & { plan: AppToPlan; imageFrom?: ImageFrom };

/** Where an App that builds nothing gets its image: the App of this deploy that builds it, or the image its `--from` App runs now. */
type ImageFrom = { app: string } | { repository: string; tag: string; digest: string | null };

/** What an App's own resource is read as: its Target, and its kind (a job is a Container Apps Job on the Container Apps Target). */
type AppOn = { target: TargetName; kind?: AppSort | undefined };

/**
 * A job's Plan settings from its azine.json entry: its cron or its
 * trigger, and its command as `args` for the image it is built into
 * (`jobArgs`). Undefined for an App that serves.
 */
function jobPlanOf(entry: AppEntry | undefined, build: DetectedBuild["recipe"]["method"]): JobPlan | undefined {
  if (entry === undefined || !isJob(entry)) return undefined;

  const args = jobArgs(entry.command, build === "railpack" ? "railpack" : "dockerfile", entry.name);

  return { ...(entry.schedule !== undefined && { schedule: entry.schedule }), ...(entry.trigger !== undefined && { trigger: entry.trigger }), ...(args !== undefined && { args }), ...jobSettingsOf(entry) };
}

/**
 * What an App is as its azine.json entry has it: the entry, or for a job a
 * first deploy's Change… made the entry `job add` would
 * write, in its key order (name, path, kind, schedule, trigger, command);
 * undefined for a new web App.
 */
export function savedOf(app: Pick<DeployApp, "linked" | "job" | "detected">): AppEntry | undefined {
  if (app.linked !== undefined || app.job === undefined) return app.linked;

  const { schedule, trigger, command } = app.job;

  return { name: app.detected.app, path: app.detected.path ?? ".", kind: "job", ...(schedule !== undefined && { schedule }), ...(trigger !== undefined && { trigger }), ...(command !== undefined && { command }) };
}

/** What the Plan was read from and what it says. */
export type Planned = {
  plan: Plan;
  /** The subscription's and region's names for a person's Plan; null off a terminal. */
  names: { subscriptionName: string; regionName: string } | null;
  projectId: string;
  choices: InfrastructureChoices;
  /** What azine detected of the first App, with the App's name as the person kept or changed it. */
  detected: DetectedBuild;
  /** Every App the Plan deploys (those ticked, at a terminal), the first among them. */
  apps: PlannedApp[];
  /** The env an existing Container App runs with, read once: for the image key before the Plan, and as the build's env after it. */
  appEnvOf: (on: AppOn, id: string, app: string) => Promise<AzureEnv | null>;
  /** A Preview deploy's: the values each App's new Preview starts with, from the env holder, read once; null for production. */
  heldEnvOf: ((app: string) => Promise<EnvValue[]>) | null;
  /** Where the image is built, and whether that is remembered once the Plan is confirmed. */
  build: ChosenBuild;
  /** Every App goes to Functions, after the questions: no Environment or registry. */
  functionsOnly: boolean;
  /** The jobs a Preview deploy picked and left out, as Previews carry none; empty for production. */
  leftOut: string[];
};

/** CHOICE_REQUIRED's env files: the folder's, or with several Apps each App's, by its path from the root (`web/.env`, `.env` for the root's), each once. */
function listedEnvFiles(apps: DeployApp[]): ReturnType<typeof listEnvFiles> {
  if (apps.length <= 1) return listEnvFiles(apps[0]?.env.found ?? { read: [], local: null, examples: [] });

  const listed = apps.flatMap((app) => listEnvFiles(app.env.found).map((entry) => ({ ...entry, file: rootRelative(app.env.from, entry.file) })));

  return listed.filter((entry, index) => listed.findIndex((other) => other.file === entry.file) === index);
}

/** A file in a folder given from the Project's root, from the root: `web/.env`, `.env`. */
function rootRelative(folder: string, file: string): string {
  return folder === "." ? file : `${folder}/${file}`;
}

/**
 * An App a first deploy's questions sent to its other Target:
 * its Hosted on pick, else its lockfile answer. Its Route goes there, and
 * its build is worked out again as for that Target: Railpack's plan, here
 * when the build is placed here, or the build on Azure. Any other App as
 * it is.
 */
async function rerouted(invocation: Invocation, app: DeployApp, asked: FirstDeployAnswers | null, build: ChosenBuild): Promise<DeployApp> {
  const path = app.detected.path ?? ".";
  const target = answeredTarget(asked, path);
  const { route } = app.detected;

  if (target === undefined || target === route.target) return app;

  const to = routeTo(route, target);

  // A workspace's package goes to Functions only when azine writes the command that builds its flat folder.
  const refused = workspaceTargetRefusal({ name: app.detected.app, path }, app.inWorkspace, target);

  if (refused !== null) throw refused;

  const commands = targetNamed(target).runsImage ? (asked?.changes?.[path]?.commands ?? {}) : {};
  const found = await detectBuild(app.folder, invocation.io, build.choice.location, buildMethodOf(to, commands, app.inWorkspace));

  return {
    ...app,
    detected: { ...app.detected, route: to, recipe: found.recipe },
    routed: { ...app.routed, route: to, commands },
    recipeHere: () => Promise.resolve(),
  };
}

/**
 * Reads Azure for the Plan from the answers so far (flags, the Link, and
 * a person's `asked`): CHOICE_REQUIRED for every choice still missing, an
 * agent's env choice among them, then the Plan. Writes nothing, so a
 * person who goes back from the env question reads it again.
 */
export async function readPlan(invocation: Invocation, settled: Settled, login: Login, asked: FirstDeployAnswers | null, build: ChosenBuild): Promise<Planned> {
  const { io, values } = invocation;
  const { link, regionFlag, linkedRegion, projectIdFlag, log } = settled;
  const place = link === null ? null : stagePlace(link, settled.stage, settled.previewGroup);
  const answers: Answers = { ...settled.answers, ...asked?.choices };

  const region: InfrastructureChoices["region"] = {};
  const timeZoneRegion = regionNearTimeZone(io.clock.timeZone);

  if (asked?.region !== undefined) region.given = { value: asked.region, source: "picked" };
  else if (regionFlag !== undefined) region.given = { value: regionFlag, source: "flag" };
  else if (linkedRegion !== undefined) region.given = { value: linkedRegion, source: "link" };

  if (timeZoneRegion !== undefined) region.timeZone = timeZoneRegion;

  // A Railpack App built here: Railpack has made its plan here before Azure is read (a no-op once it has).
  if (build.choice.location === "local") await settled.recipeHere(asked ?? undefined);

  // The Apps ticked, each where it builds once decided or answered; one App's name as the person kept or changed it, or with several, the name and commands "Change…" set.
  const ticked = asked?.ticked === undefined ? settled.apps : settled.apps.filter((app) => asked.ticked?.includes(app.detected.path ?? ".") === true);

  const named = ticked.map((app): DeployApp => {
    const change = asked?.changes?.[app.detected.path ?? "."];
    const name = change?.name ?? (settled.apps.length <= 1 && asked?.app !== undefined ? asked.app : app.detected.app);
    // An Nx or Rush package's commands its own questions named, with no Apps question.
    const named = asked?.packageCommands?.[app.detected.path ?? "."];
    const commands = change?.commands ?? (named === undefined ? undefined : { ...app.routed.commands, ...named });
    const recipe = commands === undefined || app.detected.recipe.method !== "railpack" ? app.detected.recipe : { ...app.detected.recipe, commands };

    // A job Change… made of the folder: its schedule (the Apps question asked one for every job ticked) or trigger, and its command.
    const job = change?.job === undefined ? undefined : change.job.runs === "azure" ? { trigger: "azure" as const } : { schedule: change.job.schedule ?? startingSchedule };

    return {
      ...app,
      detected: { ...app.detected, app: name, recipe, location: build.choice.location },
      ...(commands !== undefined && { routed: { ...app.routed, commands } }),
      ...(job !== undefined && { job: { ...job, ...(change?.job?.command !== undefined && { command: change.job.command }) } }),
    };
  });

  // An App the questions sent to its other Target (its Hosted on pick, or the lockfile answer): its build worked out again for that Target, where the build question placed it.
  const routedAll = await Promise.all(named.map((app) => rerouted(invocation, app, asked, build)));
  // A Preview carries no jobs: those picked are left out before anything is read for them, and the deploy says so once (notice jobs-not-in-preview).
  const leftOut = settled.stage.kind === "preview" ? routedAll.filter((app) => isJob(savedOf(app))).map((app) => app.detected.app) : [];
  const apps = routedAll.filter((app) => !leftOut.includes(app.detected.app));

  if (apps.length === 0 && leftOut.length > 0) throw jobsInPreview(leftOut);

  // A workspace's package on Functions built in Azure: the build runs in the Project's registry.
  const registryBuild = build.choice.location === "remote" && apps.some((app) => app.detected.recipe.method === "azure" && app.detected.recipe.prebuilt !== null);

  const functionsOnly = apps.every((app) => !sharesKind(targetNamed(app.detected.route.target), "environment"));
  // A Function App among them: the regions offered and defaulted to are those where Flex Consumption runs too.
  const withFunctions = apps.some((app) => !sharesKind(targetNamed(app.detected.route.target), "environment"));

  const [first] = apps;

  if (first === undefined) throw new AzineError("INTERNAL_ERROR", "A deploy needs an App");

  const { detected } = first;
  const deps = { ...armDeps(invocation, login.credential), logger: log.logger };
  const arm = new ArmClient(deps, invocation.cloud);
  const remembered = await lastUsed(io.configFolder, login.account);

  // The subscription azine took alone, as CHOICE_REQUIRED names it, so an agent can put it to its user.
  let tookSubscription: { id: string; name: string } | undefined;

  if (answers.subscription === undefined) {
    const visible = await listChoices(arm, "subscription", { lastUsed: remembered.subscription });

    // The one subscription the login can see is no choice.
    const only = visible.total === 1 ? visible.options[0] : undefined;

    if (only !== undefined) {
      answers.subscription = only.id;
      tookSubscription = { id: only.id, name: only.name };
    }
  }

  if (remembered.region !== undefined) region.lastUsed = remembered.region;

  const missing = neededChoices(functionsOnly).filter((choice) => answers[choice] === undefined);
  // An unlinked folder's deploy is a first one: an agent's env choice is asked for with the rest. A linked one's is known only once the Plan says the App is new.
  // A person is asked at the terminal instead, once the Plan says the App is new.
  const envChoiceMissing = !invocation.interactive && link === null && apps.some((app) => needsEnvChoice(app.env.choice, app.env.found));

  if (missing.length > 0 || envChoiceMissing) {
    const flags = [...missing.map((choice) => `--${choice}`), ...(envChoiceMissing ? ["--env-file or --no-env"] : [])];

    throw new AzineError("CHOICE_REQUIRED", `azine deploy needs ${flags.join(", ")}`, {
      details: {
        missing: [...(await Promise.all(missing.map((choice) => describeMissing(arm, choice, answers, remembered.subscription)))), ...(envChoiceMissing ? [missingEnv] : [])],
        // With a subscription, the default is checked against where the Apps run (Container Apps, and Flex Consumption with a Function App) and what the policy allows.
        region: answers.subscription === undefined ? regionWithoutAzure(region) : await defaultRegion(arm, answers.subscription, region, answers["resource-group"] ?? null, withFunctions),
        ...(envChoiceMissing && { env: { files: listedEnvFiles(apps) } }),
        // What azine settled alone, for the agent to put to its user with the choices: each App's name (--app renames a first deploy's one App) and the one subscription the login sees.
        apps: apps.map((app) => ({ name: app.detected.app, path: app.detected.path ?? "." })),
        ...(tookSubscription !== undefined && { subscription: tookSubscription }),
      },
    });
  }

  const { subscription = "", "resource-group": resourceGroup = "" } = answers;

  // The subscription picked at a terminal or remembered: an Environment ID in another one is refused before the Plan reads anything.
  if (answers.environment !== undefined) checkEnvironmentSubscription(answers.environment, subscription);
  const projectId = link?.projectId ?? projectIdFlag ?? (await unlinkedProjectId(io.configFolder, io.cwd));
  // A Project of Function Apps alone uses neither, whatever a flag names; they join a linked Environment's VNet.
  // A workspace Function App built in Azure gets the Project's registry: the one azine.json or --registry names, else one azine names after the Project.
  const { environment = "", registry = "" } = functionsOnly ? { environment: linkedEnvironment(place) ?? "", ...(registryBuild && { registry: answers.registry ?? projectRegistryName(projectId) }) } : answers;
  // What a notice names when a first Container App's existing Environment is outside the Project's VNet.
  const functionApps = outsideEnvironment(link?.apps ?? []);
  // A Preview runs in production's Environment, in production's group: named by its full ID, as the Preview group is another.
  const stagedEnvironment = settled.stage.kind === "preview" ? (place?.environment ?? environment) : environment;
  const choices: InfrastructureChoices = { subscription, resourceGroup, environment: stagedEnvironment, registry, region, ...settled.network, ...askedNetwork(asked), ...(functionApps.length > 0 && { functionApps }), ...(withFunctions && { withFunctions: true as const }), ...driftColumn(settled.stage, io.env) };
  const picked = place?.existing;

  if (picked !== undefined) choices.existing = picked;

  // A Function App Preview follows production's Function App: its region and the subnet it joined.
  if (settled.stage.kind === "preview" && link !== null) {
    const named = Object.fromEntries(link.apps.flatMap((app) => (app.containerApp === undefined ? [] : [[app.name, app.containerApp]])));

    choices.production = { resourceGroup: link.stages.production.resourceGroup, ...(Object.keys(named).length > 0 && { apps: named }) };
  }

  // A Preview group neither there nor one this login may make is refused for what it is, before its Apps are read.
  if (settled.stage.kind === "preview") await checkPreviewGroup(arm, subscription, resourceGroup);

  const appEnvs = new Map<string, Promise<AzureEnv | null>>();

  const appEnvOf = (on: AppOn, id: string, app: string): Promise<AzureEnv | null> => {
    const known = appEnvs.get(id) ?? readAppEnv(arm, targetOf(on), { id, name: nameOf(id) }, { projectId, stage: settled.stage, app });

    appEnvs.set(id, known);

    return known;
  };

  // A new Preview builds with what it starts with, the env holder's values for it, as its image key says.
  const heldEnvOf = settled.stage.kind === "preview" ? heldBuildEnv(arm, { subscription, previewGroup: resourceGroup, projectId, branch: settled.stage.branch }) : null;

  // A read of the Apps that failed in a group Azure is deleting is the Plan's refusal: Azure still answers for an App there, not for all it holds.
  const orGroupDeleting = async (error: Error): Promise<never> => {
    if (error instanceof AzineError) {
      await refuseGroupDeleting(arm, subscription, resourceGroup).catch((refused: Error) => {
        if (refused instanceof AzineError && refused.code === "RESOURCE_GROUP_DELETING") throw refused;
      });
    }

    throw error;
  };

  // The image each App runs is known before the Plan once azine.json names its Container App: azine.json is out of its key, which holds how
  // the App is built and the env the App has in Azure. --rebuild leaves it unknown, so the Container App changes for the image it builds.
  const eachAlone = await Promise.all(
    apps.map(async (app): Promise<PlannedApp> => {
      // A Preview's App is named for its branch, whatever production's is.
      const containerApp = settled.stage.kind === "preview" ? previewResourceName(settled.stage, app.detected.app) : app.linked?.containerApp;
      const name = app.detected.app;
      const { target } = app.detected.route;
      // A job a first deploy's Change… made of the folder reads as the entry `job add` would write.
      const saved = savedOf(app);
      const on: AppOn = { target, kind: saved?.kind };
      // A `--from` job's command goes as its App's image takes it: the App's build when this deploy has it.
      const from = saved?.from === undefined ? undefined : apps.find((other) => other.detected.app === saved.from);
      // A job's schedule or trigger and its command, as its image's entrypoint takes it.
      const job = jobPlanOf(saved, (from ?? app).detected.recipe.method);
      // The port its build serves on, which its forced target port and probes follow; a job serves none.
      const own = { app: name, target, ...(job !== undefined && { job }), ...sizingOf(link, name), ...(job === undefined && targetOf(on).serves && { port: app.detected.recipe.port }) };

      // A Function App has no image: its code goes up on every deploy. A workspace's package built in Azure plans the registry its build runs in.
      const inRegistry = registryBuild && app.detected.recipe.method === "azure" && app.detected.recipe.prebuilt !== null;

      if (containerApp === undefined || !targetOf(on).runsImage) return { ...app, plan: { ...own, ...(containerApp !== undefined && { containerApp }), ...(inRegistry && { registryBuild: true as const }) } };

      if (values.rebuild === true) return { ...app, plan: { ...own, containerApp } };

      const appId = targetOf(on).appId(`/subscriptions/${subscription}/resourceGroups/${resourceGroup}`, containerApp);
      const how = buildMethodOf(app.detected.route, app.routed.commands, app.inWorkspace);
      const [sourceHash, appEnv] = await Promise.all([imageSourceHash(buildFolderOf(app.folder, how), how, linkFile(settled.root), io.env), appEnvOf(on, appId, name)]);

      return { ...app, plan: { ...own, containerApp, imageTag: imageKey(sourceHash, await envHash(appEnv === null ? ((await heldEnvOf?.(name)) ?? []) : buildValuesOf(appEnv))) } };
    }),
  ).catch(orGroupDeleting);

  // Each App's image as it ends the deploy: one build for the Apps sharing a folder, a `--from` job on its App's.
  // In the order the deploy goes through them, so the Plan, the checklist and the driver agree: a `--from` job after its App.
  const planned = inDeployOrder(link, await withImageSources(arm, link, eachAlone, `/subscriptions/${subscription}/resourceGroups/${resourceGroup}`).catch(orGroupDeleting));

  // A build in Azure: the subscription's offer and the login's Tasks rights checked, the build tools a registry lacks copied into it.
  const plan = await planProject(arm, { projectId, stage: settled.stage }, planned.map((app) => app.plan), choices, build.choice.location === "remote" && (!functionsOnly || registryBuild) ? remoteBuildPlan({ arm, cloud: invocation.cloud, credential: login.credential, fetch: io.fetch }) : {}).catch(
    async (error: Error) => {
      // An offer that runs no Tasks, found before any write: remembered, so `azine settings build` greys Azure out too.
      if (error instanceof AzineError && error.code === "REMOTE_BUILD_UNSUPPORTED") await tasksRefusalAt(io.configFolder, arm, subscription).catch(() => null);

      throw error;
    },
  );

  const names = invocation.interactive ? await planNames(arm, subscription, plan.region.value, { subscriptionName: asked?.subscriptionName, regionNames: asked?.regionNames ?? new Map() }) : null;

  // --prefer-file / --prefer-azure settle every conflict before the Plan shows.
  return { plan: settledByFlag(plan, values), names, projectId, choices, detected, apps: planned, appEnvOf, heldEnvOf, build, functionsOnly, leftOut };
}

/** The Apps of the Plan in the order the deploy goes through them: each after the App whose image it runs; a first deploy has no `--from` job. */
function inDeployOrder(link: Link | null, apps: PlannedApp[]): PlannedApp[] {
  if (link === null) return apps;

  const order = deployOrder(
    apps.map((app) => app.detected.app),
    imageSources(deployableLink(link).apps),
  );

  return order.flatMap((name) => apps.filter((app) => app.detected.app === name));
}

/**
 * The Apps of the Plan with where each gets its image: an App or job
 * sharing a build with one before it in this
 * deploy runs that App's image, with its image key; a `--from` job runs its
 * App's, the image the App ends this deploy with, or else the one it runs
 * now, read from Azure (NOT_DEPLOYED when it never ran one).
 */
async function withImageSources(arm: ArmClient, link: Link | null, apps: PlannedApp[], groupId: string): Promise<PlannedApp[]> {
  if (link === null) return apps;

  const sources = imageSources(deployableLink(link).apps);

  return Promise.all(
    apps.map(async (app): Promise<PlannedApp> => {
      const name = app.detected.app;
      const source = sources.get(name);

      if (source === undefined || "builds" in source) return app;

      const { imageTag: _alone, ...plan } = app.plan;
      const runs = apps.find((other) => other.detected.app === source.runs);

      if (runs !== undefined) return { ...app, plan: { ...plan, ...(runs.plan.imageTag !== undefined && { imageTag: runs.plan.imageTag }) }, imageFrom: { app: source.runs } };

      // The Apps sharing a build are deployed together (`withCompanionApps`): only a `--from` job goes without its App.
      if (source.why === "folder") return app;

      const ran = await runningImage(arm, link, { from: source.runs, job: name }, groupId);

      return { ...app, plan: { ...plan, imageTag: ran.tag }, imageFrom: ran };
    }),
  );
}

/**
 * The image a `--from` job's App runs now, for a deploy without the App:
 * its serving revision's, as a registry names it; NOT_DEPLOYED
 * when the App never ran an image azine built.
 */
async function runningImage(arm: ArmClient, link: Link, names: { from: string; job: string }, groupId: string): Promise<{ repository: string; tag: string; digest: string | null }> {
  const { from, job } = names;
  const entry = link.apps.find((app) => app.name === from);
  const target = targetOf({ target: entry?.target ?? defaultTarget });
  const id = target.appId(groupId, entry?.containerApp ?? from);
  const served = entry?.containerApp === undefined ? null : await target.servedImage(arm, { id });
  const parts = served === null ? null : imageParts(served);

  if (parts === null) {
    throw new AzineError("NOT_DEPLOYED", `${from} hasn't run an image azine built yet, so ${job}, which runs ${from}'s image, has none to run`, {
      hint: `run azine deploy --app ${from}: it builds ${from}'s image and deploys ${job} with it`,
      details: { app: appObject(from, id) },
    });
  }

  return parts;
}

/**
 * The Drift column a deploy settles its Apps' fingerprinted fields in:
 * a Preview's whoever deploys it,
 * CI's on production (its GitHub Actions detection), else a person's
 * machine.
 */
function driftColumn(stage: Settled["stage"], env: Record<string, string | undefined>): Pick<InfrastructureChoices, "drift"> {
  if (stage.kind === "preview") return { drift: "preview" };

  return { drift: inCiMode(env) ? "ci" : "machine" };
}

/** The sizing azine.json holds for the App `name`, as its driver takes it: none for an App it doesn't list yet, or one with none. */
export function sizingOf(link: Link | null, name: string): { settings?: AppSettings } {
  const entry = link?.apps.find((app) => app.name === name);
  const settings = entry === undefined ? {} : settingsOf(entry);

  return Object.keys(settings).length === 0 ? {} : { settings };
}

/** The name a first deploy gives its Project: its one App's, or with several the repo's, as an App name. */
export function newProjectName(root: string, planned: Pick<Planned, "apps" | "detected">): string {
  return planned.apps.length > 1 ? appName(basename(root)) : planned.detected.app;
}
