
import { printJson } from "./json-print.ts";
import { ArmClient, AzineError, appObject, appResourceId, defaultTarget, groupDeleting, groupIdAt, linkedPreviewGroup, localTime, previewResourceName, previewStage, productionStage, projectOf, readAppHealth, readAppStatus, readProjectApps, runFailure, scheduleWords, subscriptionOf, targetOf, isJob, nameOf, namingOf, previewPlace, previewsSide } from "@azine/engine";
import { z } from "zod";

import { commands } from "./commands.ts";
import { homeRelative, isDeployId, logFileOf, LogTail, notADeployId } from "./deploy-log.ts";
import { printDeploy, printFinish, printFinishNotices, watchDeploy } from "./deploy-progress.tsx";
import { ago, runLength } from "./tui/time.ts";
import { errorOf, projectDeploys, readDeploy, runningStep, stoppedStep } from "./deploy-state.ts";
import { cancelDriver, endingOf, logCancelledFor } from "./deploy-watch.ts";
import { armDeps } from "./deps.ts";
import { envelopeFor, offTerminal } from "./envelope.ts";
import { findLink } from "./link.ts";
import { defaultBranch, namedOrCurrentBranch, noBranchReason } from "./git.ts";
import { stringValue } from "./flag-values.ts";
import { loginCell, loginStatusOf, readLoginStatus } from "./deploy-logins.tsx";
import { regionNames } from "./deploy-screens.tsx";
import { appPreviewLogin } from "./preview-access.tsx";
import { cancelledRun } from "./run-in-driver.ts";
import { shownPath } from "./tui/fit.ts";
import { loginForSubscription } from "./login/project.ts";
import { printDestroyed } from "./destroy-screens.tsx";
import { showsLinks } from "./tui/links.ts";
import { hued } from "./tui/look.tsx";
import { addressWords, internalWords } from "./app-address.ts";
import { plain } from "@azine/engine";

import type { AppEntry, AppHealth, JobRow, LastRun, Link, PreviewStage, ProjectApps, ShownIn, Stage, Target } from "@azine/engine";
import type { Invocation, Io } from "./cli.ts";
import type { DeployResult, DeployState, DeploySummary, DestroyResult, StepState } from "./deploy-state.ts";
import type { ErrorEnvelope } from "./envelope.ts";
import type { LoginStatus } from "./deploy-logins.tsx";
import type { Hue } from "./tui/look.tsx";

/** `azine status [deployId] [--follow]`. */
export async function status(invocation: Invocation): Promise<number> {
  const [deployId] = invocation.positionals;

  if (deployId !== undefined) return deployStatus(invocation, deployId);

  // The Project's whole view wherever in it this runs (azine.json sits at the repo's root).
  const found = await findLink(invocation.io.cwd, invocation.io);

  if (found === null) throw new AzineError("NOT_LINKED", "No azine.json in this folder, and no deployId given");

  await projectStatus(invocation, found.link, await statusStage(invocation, found.link, found.root));

  return 0;
}

/**
 * The Stage `status` shows: production with
 * `--prod`; with `--preview` the Preview of the branch `--branch` or git
 * names; else the checked-out branch's Preview, `fallback` saying to show
 * production when it has none, and production on the default branch or
 * where git names no branch. Refused before any read of Azure: `--prod`
 * with `--preview`, `--branch` without `--preview`, and `--preview` with
 * no branch to name (PREVIEW_NEEDS_BRANCH).
 */
async function statusStage(invocation: Invocation, link: Link, root: string): Promise<{ stage: Stage; fallback: boolean }> {
  const { io, values } = invocation;
  const named = stringValue(values, "branch");

  if (values.prod === true && values.preview === true) throw new AzineError("INVALID_ARGUMENTS", "--prod and --preview each name a Stage, and status shows one", { hint: "run azine status again with --prod or with --preview, not both" });

  if (named !== undefined && values.preview !== true) throw new AzineError("INVALID_ARGUMENTS", "--branch names the branch of a Preview, and goes with --preview", { hint: "run azine status again with --preview --branch <name>, or without --branch" });

  if (values.prod === true) return { stage: productionStage, fallback: false };

  const read = await namedOrCurrentBranch(named, root, io.env);

  if (values.preview === true) {
    if ("reason" in read) {
      const why = noBranchReason(read.reason);

      throw new AzineError("PREVIEW_NEEDS_BRANCH", `${why}, so a Preview has nothing to belong to`, { hint: "run azine status again with --preview --branch <name> to name the branch", details: { reason: read.reason } });
    }

    return { stage: await previewStage(link.projectId, read.branch), fallback: false };
  }

  if ("reason" in read || read.branch === (await defaultBranch(root, io.env))) return { stage: productionStage, fallback: false };

  return { stage: await previewStage(link.projectId, read.branch), fallback: true };
}

/** A deploy's status as `--json` prints it: `{deployId, state, steps[], error?}`, with its result once it succeeded. */
type StatusOutput = {
  deployId: string;
  projectId: string;
  app: string;
  /** Only for a destroy, which is logged and followed as a deploy is. */
  operation?: "destroy";
  state: DeployState;
  startedAt: string;
  endedAt: string | null;
  steps: { id: string; label: string; state: StepState }[];
  error?: ErrorEnvelope["error"];
  result?: DeployResult | DestroyResult;
  /** Azure couldn't be asked whether the destroy's group is still deleting: `state` is what the log says. */
  unchecked?: Unchecked;
};

function statusJson(summary: Checked): StatusOutput {
  const shown: StatusOutput = {
    deployId: summary.deployId,
    projectId: summary.projectId,
    app: summary.app,
    state: summary.state,
    startedAt: summary.startedAt,
    endedAt: summary.endedAt,
    steps: summary.stepStates.map(({ step, state }) => ({ id: step.id, label: step.label, state })),
  };

  if (summary.operation === "destroy") shown.operation = "destroy";

  if (summary.error !== undefined) shown.error = offTerminal(envelopeFor(errorOf(summary.error), commands[summary.operation])).error;

  if (summary.result !== undefined) shown.result = summary.result;

  if (summary.destroyed !== undefined) shown.result = summary.destroyed;

  if (summary.unchecked !== undefined) shown.unchecked = summary.unchecked;

  return shown;
}

async function readOrRefuse(invocation: Invocation, deployId: string): Promise<DeploySummary> {
  if (!isDeployId(deployId)) throw notADeployId(deployId);

  const summary = await readDeploy(invocation.io, deployId);

  if (summary === null) {
    throw new AzineError("INVALID_ARGUMENTS", `No deploy ${deployId} on this machine`, { hint: "run azine status in the Project's folder for its deploys on this machine" });
  }

  return summary;
}

/**
 * `azine status <deployId>`: the deploy's Checklist, its error and what to
 * run next; with `--follow`, until it ends (live at a terminal).
 */
async function deployStatus(invocation: Invocation, deployId: string): Promise<number> {
  const { io } = invocation;
  const follow = invocation.values.follow === true;
  let summary = await readOrRefuse(invocation, deployId);
  const logFile = logFileOf(io.configFolder, deployId);

  if (follow && summary.state === "running") {
    if (invocation.interactive) return followAtTerminal(invocation, summary);

    const tail = new LogTail(logFile, io);

    try {
      await endingOf(tail, io, deployId);
      summary = await readOrRefuse(invocation, deployId);
    } finally {
      tail.stop();
    }
  }

  const logged = summary;
  const shown = await withDeletion(logged, (groupId) => destroyArm(invocation, logged, groupId));

  if (invocation.json) printJson(io, "status", statusJson(shown));
  else {
    printDeploy(io, shown, homeRelative(logFile, io.env));

    const unchecked = uncheckedLine(shown);

    if (unchecked !== null) io.stdout(`    ${unchecked}\n`);
  }

  // Followed to its end, a deploy that didn't succeed fails the command, as the deploy itself would have; a destroy Azure goes on with succeeded.
  return follow && shown.state !== "succeeded" && shown.state !== "deleting" ? 1 : 0;
}

/** Azure couldn't be asked whether a destroy's group is still deleting: the group's ID, and the error that stopped it. */
type Unchecked = { group: string; code: string; message: string };

/** A run's summary as `status` shows it: with `unchecked` when Azure couldn't be asked. */
type Checked = DeploySummary & { unchecked?: Unchecked };

/**
 * A destroy that deleted its resource group in one request reads
 * `deleting` while Azure says the group is `Deleting` (the engine reads
 * it), and `succeeded` once it is gone; any other run
 * reads as its log says, with nothing asked of Azure. When Azure can't be
 * asked (the Project's login is gone, as the platform team deletes its
 * service principal after a deploy, or the read is refused), it reads as
 * its log says too, `unchecked` saying why.
 */
async function withDeletion(summary: DeploySummary, arm: (groupId: string) => Promise<ArmClient>): Promise<Checked> {
  const deleting = summary.destroyed?.deleting;

  if (summary.state !== "succeeded" || deleting === undefined) return summary;

  try {
    return (await groupDeleting(await arm(deleting.id), deleting.id)) ? { ...summary, state: "deleting" } : summary;
  } catch (error) {
    if (!(error instanceof AzineError)) throw error;

    return { ...summary, unchecked: { group: deleting.id, code: error.code, message: error.message } };
  }
}

/** The line saying Azure couldn't be asked about the group, for the plain output. */
function uncheckedLine(summary: Checked): string | null {
  const name = summary.destroyed?.deleting?.name;

  return summary.unchecked === undefined || name === undefined ? null : `Couldn't check Azure whether the resource group ${plain(name)} is still deleting (${summary.unchecked.code}); shown as the log says`;
}

/** An ARM client for a destroy group's subscription, signed in as its Project's login. */
async function destroyArm(invocation: Invocation, summary: DeploySummary, groupId: string): Promise<ArmClient> {
  const login = await loginForSubscription(invocation, { projectId: summary.projectId, app: summary.app }, subscriptionOf(groupId) ?? undefined);

  return new ArmClient(armDeps(invocation, login.credential), invocation.cloud);
}

/**
 * A running deploy's live Checklist at a terminal, until it ends on its
 * finish block; d stops following, c cancels it. Returns the exit status.
 */
export async function followAtTerminal(invocation: Invocation, running: DeploySummary): Promise<number> {
  const { io } = invocation;
  const { deployId } = running;
  const logFile = logFileOf(io.configFolder, deployId);
  const tail = new LogTail(logFile, io);

  try {
    const ending = endingOf(tail, io, deployId);
    const links = showsLinks(io);

    const watched = await watchDeploy(io, {
      what: running.operation,
      steps: running.steps,
      subscribe: (listener) => tail.subscribe(listener),
      links,
      startedAt: Date.parse(running.startedAt),
      ending,
      cancel: () => cancelDriver(io, deployId, ending, () => logCancelledFor(io, deployId)),
    });

    if (watched.kind === "detached") {
      io.stdout(`\n  The ${running.operation} keeps running in the background on this machine.\n    follow it: azine status ${deployId} --follow\n`);

      return 0;
    }

    if (watched.kind === "cancelled") {
      throw cancelledRun(running.operation, homeRelative(logFile, io.env));
    }

    if (watched.kind === "failed" || watched.kind === "interrupted") throw watched.error;

    const ended = await readOrRefuse(invocation, deployId);
    const elapsedMs = Date.parse(ended.endedAt ?? ended.lastAt) - Date.parse(ended.startedAt);

    if (watched.kind === "destroyed") {
      printDestroyed(io, watched.result, { elapsedMs, log: homeRelative(logFile, io.env) });

      return 0;
    }

    printFinish(io, { result: watched.result, elapsedMs, toCommit: [], log: homeRelative(logFile, io.env), links, cloud: invocation.cloud });
    printFinishNotices(io, watched.result);

    return 0;
  } finally {
    tail.stop();
  }
}

/** PRIVATE_ENDPOINT_PENDING's details as `status` reads them: the resource whose owner must approve. */
const pendingDetails = z.object({ resource: z.string() });

/**
 * `azine status` in a linked folder: the App's URL as Azure has it, the
 * last deploy and any in flight; a Preview's Apps as rows, or production
 * with a line saying the branch has none.
 */
async function projectStatus(invocation: Invocation, link: Link, wanted: { stage: Stage; fallback: boolean }): Promise<void> {
  const { io } = invocation;
  const stage = link.stages.production;
  const login = await loginForSubscription(invocation, projectOf(link), stage.subscription);
  const arm = new ArmClient(armDeps(invocation, login.credential), invocation.cloud);
  const deploys = await projectDeploys(io, link.projectId);

  // The last run that ended of the Stage shown, never another's: a Preview's removal isn't production's last destroy.
  const lastOf = async (shown: Stage): Promise<Checked | null> => {
    const ended = deploys.find((entry) => entry.state !== "running" && sameStage(entry.stage ?? productionStage, shown));

    return ended === undefined ? null : await withDeletion(ended, () => Promise.resolve(arm));
  };

  const inFlight = deploys.find((entry) => entry.state === "running") ?? null;

  if (wanted.stage.kind === "preview") {
    const preview = await readPreview(arm, link, wanted.stage, io.clock.now());

    // The branch's own Preview, unless it has none and status picked it alone: then production, saying so.
    if (!wanted.fallback || preview.rows.apps.some((row) => row.state !== "not-deployed")) {
      if (invocation.json) printJson(io, "status", await previewJson(link, preview, await lastOf(wanted.stage), inFlight));
      else await printSeveral(invocation, arm, link, preview.rows, inFlight, null, { stage: wanted.stage, noPreview: null });

      return;
    }
  }

  const noPreview = wanted.stage.kind === "preview" ? wanted.stage.branch : null;
  const app = link.apps[0];
  const running = app === undefined ? null : await readAppStatus(arm, { ...stage, projectId: link.projectId }, app);
  // The App's state and when its code was deployed, in its Target's words, for its `state` line (a Function App); a Container App's one-App view reads none.
  const words = app === undefined ? null : stateWordsOf(app);
  const health = app !== undefined && running !== null && link.apps.length <= 1 && words !== null ? { words, read: await readAppHealth(arm, app, running) } : null;
  // Several Apps, or any job (whose runs only the rows show), read as rows.
  const several = link.apps.length > 1 || link.apps.some((entry) => isJob(entry)) ? await readProjectApps(arm, { ...stage, projectId: link.projectId, naming: namingOf(link) }, link.apps, io.clock.now()) : null;
  // Each App's login, from Entra only when an App has one.
  const logins = await readLoginStatus(invocation, login, link);
  const last = await lastOf(productionStage);

  if (invocation.json) {
    const shown = {
      projectId: link.projectId,
      stage: productionStage,
      // The first App as every `--json` names it; null when azine.json lists none.
      app: app === undefined ? null : appObject(app.name, await appResourceId(namingOf(link), app, groupIdAt(stage))),
      url: running?.url ?? null,
      internalUrl: running?.internalUrl ?? null,
      revision: running?.revision ?? null,
      lastDeploy: lastDeployJson(last),
      inFlight: inFlightJson(inFlight),
      ...(app !== undefined && { target: app.target ?? defaultTarget, ...loginStatusOf(app, logins) }),
      // With several Apps, each App's row and what they share; the fields above stay the first App's, as a deploy's do.
      ...(several !== null && {
        ...several,
        apps: several.apps.map((row) => {
          const entry = link.apps.find((linked) => linked.name === row.name);

          return entry === undefined ? row : { ...row, target: entry.target ?? defaultTarget, ...loginStatusOf(entry, logins) };
        }),
      }),
    };

    printJson(io, "status", shown);

    return;
  }

  const now = invocation.io.clock.now();

  if (several !== null) {
    await printSeveral(invocation, arm, link, several, inFlight, logins, { stage: productionStage, noPreview });

    return;
  }

  const unchecked = last === null ? null : uncheckedLine(last);

  const name = app?.name ?? link.name;
  const destroyed = last?.operation === "destroy" && last.state !== "failed";
  const deletingGroup = last?.state === "deleting" ? last.destroyed?.deleting?.name : undefined;
  // A deploy that stopped before its Container App, for an endpoint its resource's owner hasn't approved yet.
  const waiting = last?.state === "failed" && last.error?.code === "PRIVATE_ENDPOINT_PENDING" ? pendingDetails.safeParse(last.error.details).data?.resource ?? "" : null;
  const waitingFor = waiting === null || waiting === "" ? "" : ` · the private endpoint to ${plain(nameOf(waiting))} needs its owner's approval`;

  // Not running: a destroy says so (Azure still deleting its group, or done), else nothing was deployed yet.
  const notRunning =
    deletingGroup === undefined
      ? destroyed
        ? `○ ${name} · destroyed`
        : waiting === null
          ? `○ ${name} · not deployed yet`
          : `○ ${name} · waiting for approval${waitingFor}`
      : `○ ${name} · being deleted · Azure is deleting ${plain(deletingGroup)}`;

  // While Azure deletes its group, the App still reads Succeeded for a while (observed 2026-12-01: its Container App's GET answered 200
  // Succeeded while the group read Deleting): the line says it is being deleted, not running.
  const shown = deletingGroup === undefined ? running : null;
  const shownHealth = deletingGroup === undefined ? health : null;

  const lines = [
    shown === null || (shown.url === null && internalWords(shown) === null)
      ? notRunning
      : `${shownHealth === null ? hued(io, "green", "✓") : hued(io, stateHue(shownHealth.read.state), shownHealth.words.states[shownHealth.read.state].mark)} ${name} · ${plain(addressWords(shown, "no URL"))}`,
    ...(shown?.revision === null || shown?.revision === undefined ? [] : [`    revision    ${plain(shown.revision)}`]),
    // A Function App's line in place of the revision's: `state       running · Functions · deployed 3m ago`.
    ...(shownHealth === null ? [] : [`    state       ${wordedCell(shownHealth.words, shownHealth.read.state, shownHealth.read.createdAt, now, io)}`]),
    // Its login (as one App's line): `Anyone in <tenant>`.
    ...(app === undefined || loginCell(app, logins) === null ? [] : [`    login       ${(loginCell(app, logins) ?? "").replace(/^login \(Easy Auth\): /, "")}`]),
    `    ${last?.operation === "destroy" ? "last destroy " : "last deploy "}${last === null ? "none on this machine" : `${last.deployId} · ${waiting === null ? last.state : "waiting for approval"}${last.state === "interrupted" || last.state === "cancelled" ? ` at ${stoppedStep(last)}` : ""} · ${ago(last.endedAt ?? last.lastAt, now)}`}`,
    ...(unchecked === null ? [] : [`                ${unchecked}`]),
    `    in flight   ${inFlight === null ? "none" : `${inFlight.deployId} · ${runningStep(inFlight) ?? "starting"} · started ${ago(inFlight.startedAt, now)} · azine status ${inFlight.deployId} --follow`}`,
    ...noPreviewLine(noPreview),
  ];

  io.stdout(`${lines.map((line) => `  ${line}`).join("\n")}\n`);

}

/** Whether two Stages are one: production, or the Preview of one branch. */
function sameStage(a: Stage, b: Stage): boolean {
  return a.kind === "production" ? b.kind === "production" : b.kind === "preview" && a.branch === b.branch;
}

/** The last deploy (or destroy) of the Stage shown, as `status --json` gives it; null when this machine has none. */
function lastDeployJson(last: Checked | null) {
  return last === null
    ? null
    : {
        deployId: last.deployId,
        operation: last.operation ?? "deploy",
        state: last.state,
        startedAt: last.startedAt,
        endedAt: last.endedAt,
        unchecked: last.unchecked,
        // Why it failed, as its envelope said: an agent tells its user who must approve an endpoint.
        error: last.error === undefined ? undefined : offTerminal(envelopeFor(errorOf(last.error), commands[last.operation])).error,
      };
}

/** A deploy in flight as `status --json` gives it. */
function inFlightJson(inFlight: DeploySummary | null) {
  return inFlight === null ? null : { deployId: inFlight.deployId, state: inFlight.state, startedAt: inFlight.startedAt, step: runningStep(inFlight) };
}

/** A Preview as `status` reads it: its Apps (jobs have none in a Preview yet), each by its Preview name, and their rows. */
type PreviewRead = { stage: PreviewStage; apps: Link["apps"]; rows: ProjectApps; groupId: string };

/**
 * A Preview's Apps read from the Preview group: each App by the name a
 * Preview gives it, with production's Environment and
 * registry, the registry named in production's group.
 */
async function readPreview(arm: ArmClient, link: Link, stage: PreviewStage, now: number): Promise<PreviewRead> {
  const production = link.stages.production;
  const group = await linkedPreviewGroup(arm, link);
  const place = previewPlace(link, group.name);
  const { registry } = place;
  const registryId = registry === undefined || registry.startsWith("/") ? registry : `/subscriptions/${production.subscription}/resourceGroups/${production.resourceGroup}/providers/Microsoft.ContainerRegistry/registries/${registry}`;
  const naming = namingOf(link);
  const apps = await Promise.all(link.apps.filter((app) => !isJob(app)).map(async (app) => ({ ...app, containerApp: await previewResourceName(naming, stage, app.name) })));
  const rows = await readProjectApps(arm, { ...place, projectId: link.projectId, registry: registryId }, apps, now);

  return { stage, apps, rows, groupId: group.id };
}

/** `status --json` for a Preview: production's shape, its `stage` the Preview's and its Apps' fields those of their Preview resources. */
async function previewJson(link: Link, preview: PreviewRead, last: Checked | null, inFlight: DeploySummary | null) {
  const app = preview.apps[0];
  const first = preview.rows.apps[0];
  // Each App's login on its Previews: production's where it has one, else ci.previewAccess; from azine.json, no Entra read.
  const side = previewsSide(link);
  const accessOf = (entry: AppEntry) => appPreviewLogin(entry, side).access;

  return {
    projectId: link.projectId,
    stage: preview.stage,
    app: app === undefined ? null : appObject(app.name, await appResourceId(namingOf(link), app, preview.groupId)),
    url: first?.url ?? null,
    internalUrl: first?.internalUrl ?? null,
    revision: first?.revision ?? null,
    lastDeploy: lastDeployJson(last),
    inFlight: inFlightJson(inFlight),
    ...(app !== undefined && { target: app.target ?? defaultTarget, access: accessOf(app) }),
    ...preview.rows,
    apps: preview.rows.apps.map((row) => {
      const entry = preview.apps.find((linked) => linked.name === row.name);

      return entry === undefined ? row : { ...row, target: entry.target ?? defaultTarget, access: accessOf(entry) };
    }),
  };
}

/** How `status` words the health of the App `azine.json` puts on its Target, when the Target words it (a Function App); null otherwise. */
function stateWordsOf(app: Pick<AppEntry, "target">): StateWords | null {
  return targetOf(app).stateWords ?? null;
}

type StateWords = NonNullable<Target["stateWords"]>;

/** The App's cell in its Target's words: `running · Functions · deployed 3m ago`, the last part only when Azure said when. */
function wordedCell(words: StateWords, state: AppHealth["state"], deployedAt: string | null, now: number, io: Pick<Io, "env" | "tty">): string {
  return [hued(io, stateHue(state), plain(words.states[state].word)), plain(words.short), ...(deployedAt === null ? [] : [`deployed ${ago(deployedAt, now)}`])].join(" · ");
}

/** A state's hue at a terminal: green when healthy, yellow while updating, red when unhealthy or failed. */
const stateHues = { healthy: "green", updating: "yellow", unhealthy: "red", failed: "red" } as const satisfies Partial<Record<AppHealth["state"], Hue>>;

function stateHue(state: string): Hue | null {
  return Object.entries(stateHues).find(([known]) => known === state)?.[1] ?? null;
}

/**
 * `azine status` in a Project of several Apps: the
 * Project, its stage, region and group; one row per App; what they share;
 * and a deploy in flight, when one is.
 */
async function printSeveral(invocation: Invocation, arm: ArmClient, link: Link, several: ProjectApps, inFlight: DeploySummary | null, logins: LoginStatus | null, view: { stage: Stage; noPreview: string | null }): Promise<void> {
  const { io } = invocation;
  const now = io.clock.now();
  const { shared } = several;
  const regions = await regionNames(arm, link.stages.production.subscription).catch((error: Error) => (error instanceof AzineError ? new Map<string, string>() : Promise.reject(error)));

  const shownIn: ShownIn = { now, timeZone: io.clock.timeZone };

  const cells = several.apps.map((app) => {
    if (app.kind === "job") return jobCells(app, shownIn, io);

    const deployed = app.deployedAt === null ? [] : [`deployed ${ago(app.deployedAt, now)}`];
    const entry = link.apps.find((linked) => linked.name === app.name);
    const login = entry === undefined || app.state === "not-deployed" ? null : loginCell(entry, logins);
    const words = entry === undefined ? null : stateWordsOf(entry);

    const shown =
      words !== null && app.state !== "not-deployed"
        ? [wordedCell(words, app.state, app.deployedAt, now, io)]
        : [hued(io, stateHue(app.state), plain(app.state)), ...(app.revision === null ? [] : [plain(app.revision)]), ...deployed];

    // Each part made plain before it is coloured: the last column, padded by no other.
    const detail = app.state === "not-deployed" ? "" : [...shown, ...(login === null ? [] : [plain(login)])].join(" · ");
    const url = addressWords(app, app.state === "not-deployed" ? (view.stage.kind === "preview" ? "not in this Preview" : "not deployed") : "no URL");

    return [plain(app.name), plain(shownPath(app.path)), plain(url), detail];
  });

  const widths = [0, 1, 2].map((column) => Math.max(...cells.map((row) => row[column]?.length ?? 0)) + 3);
  const rows = cells.map((row) => row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("").trimEnd());
  const { environment, registry, vnet } = shared;
  const sku = registry === null || registry.sku === null ? "" : ` (${plain(registry.sku)})`;

  const lines = [
    `${plain(link.name)} · ${view.stage.kind === "preview" ? `Preview of ${plain(view.stage.branch)}` : "production"} · ${plain(regions.get(shared.region) ?? shared.region)} · resource group ${plain(shared.resourceGroup)}`,
    "",
    ...rows,
    // A Preview uses production's Environment and registry.
    ...(environment === null || registry === null ? [] : [`Shared  Environment ${plain(environment.name)} (${environment.network === "vnet" ? "VNet" : "public"}) · Registry ${plain(registry.name)}${sku}${view.stage.kind === "preview" ? " · production's" : ""}`]),
    // A Project of Function Apps alone shares no Environment or registry: a Shared line only for its VNet, by its range, else (one someone else made) its name.
    ...(environment !== null || vnet === null ? [] : [`Shared  VNet ${plain(vnet.addressRange ?? vnet.name)}`]),
    // Once, when a deployed job's Environment keeps no logs (a borrowed one).
    ...(keepsNoLogs(several) ? ["Jobs' output isn't kept: the Environment sends logs nowhere"] : []),
    ...(inFlight === null ? [] : [`in flight  ${inFlight.deployId} · ${runningStep(inFlight) ?? "starting"} · started ${ago(inFlight.startedAt, now)} · azine status ${inFlight.deployId} --follow`]),
    ...(view.stage.kind === "preview" ? ["Production: azine status --prod"] : []),
    ...noPreviewLine(view.noPreview),
  ];

  io.stdout(`${lines.map((line) => (line === "" ? "" : `  ${line}`)).join("\n")}\n`);
}

/** Production's view on a branch with no Preview ends saying so. */
function noPreviewLine(branch: string | null): string[] {
  return branch === null ? [] : [`${plain(branch)} has no Preview · azine deploy --preview makes one`];
}

/** Whether a deployed job's Environment sends its logs nowhere, as the rows' one read of it says (`keepsLogs`); false when it can't be read. */
function keepsNoLogs(several: ProjectApps): boolean {
  return several.apps.some((row) => row.kind === "job" && row.state !== "not-deployed") && several.shared.environment?.keepsLogs === false;
}

/**
 * A job's row: its cron and English where an App's URL
 * goes (or `trigger set in Azure`), then `paused in the portal`, or its last
 * run and next run: `last run successful at 03:00 CET · took 41 s · next Sat
 * 21 Nov 03:00 CET`. Its last column alone is coloured, as no other is
 * padded after it.
 */
function jobCells(row: JobRow, shown: ShownIn, io: Pick<Io, "env" | "tty">): string[] {
  if (row.state === "not-deployed") return [plain(row.name), plain(shownPath(row.path)), "not deployed", ""];

  const words = row.schedule === undefined ? null : scheduleWords(row.schedule, shown);
  const when = words === null ? "trigger set in Azure" : [words.cron, ...(words.english === null ? [] : [words.english])].join(" · ");
  const [last] = row.lastRuns;
  const state = row.state === "healthy" ? [] : [hued(io, stateHue(row.state), plain(row.state))];
  const next = words?.next ?? null;
  const detail = row.paused ? ["paused in the portal"] : [...state, ...(last === undefined ? [] : [runWords(last, shown, io)]), ...(next === null ? [] : [plain(next)])];

  return [plain(row.name), plain(shownPath(row.path)), plain(when), detail.join(" · ")];
}

/**
 * A run as the job's row shows it (words, not marks): `last run
 * successful at 03:00 CET
 * · took 41 s`, `last run failed at 09:12 CET · exit 3`, `· killed (137)`,
 * `· timeout`, its length only when Azure gave an end (a failed run has
 * none); a run still going,
 * `running since 09:12 CET`. At a terminal successful is green, failed red.
 */
function runWords(run: LastRun, shown: ShownIn, io: Pick<Io, "env" | "tty">): string {
  const started = run.start === null ? "" : ` ${plain(localTime(new Date(run.start), shown))}`;

  if (run.status === "Running") return `${hued(io, "yellow", "running")}${run.start === null ? "" : ` since${started}`}`;

  const succeeded = run.status === "Succeeded";
  const length = run.end === null || run.start === null ? "" : ` · took ${runLength(Date.parse(run.end) - Date.parse(run.start))}`;
  const why = succeeded ? null : failedBecause(run);

  return `last run ${succeeded ? hued(io, "green", "successful") : hued(io, "red", "failed")}${started === "" ? "" : ` at${started}`}${length}${why === null ? "" : ` · ${why}`}`;
}

/** Why a run failed (`runFailure`), as briefly as the row says it; null when Azure says nothing that tells. */
function failedBecause(run: LastRun): string | null {
  const failure = runFailure(run);

  if (failure === null) return null;

  return failure.kind === "timeout" ? "timeout" : failure.kind === "killed" ? "killed (137)" : `exit ${failure.code}`;
}
