import { ArmClient, AzineError, appResourceId, ciPreviewsPrincipal, destroyChangesAzure, grantDestroyRows, groupIdAt, imageSources, planDestroy, planLoginDestroy, plural, productionStage, projectOf, readSignIn, registryZoneName, removedCounts, targetOf, appResourceName, ciNames, namingOf, previewsToDestroy } from "@azine/engine";
import { printJson } from "./json-print.ts";

import { loginRegistrations } from "./ci-init.ts";
import { sectionAlone } from "./ci-init-screens.tsx";
import { checkCiPin } from "./ci-pin.tsx";
import { destroyConfirmHint } from "./commands/destroy.ts";
import { DeployLog } from "./deploy-log.ts";
import { graphOf } from "./deploy-logins.tsx";
import { destroySummary, inProgress, lastStopped, registrationDestroyReason, runningDeploy } from "./deploy-state.ts";
import { RegistryClient } from "./build/registry.ts";
import { armDeps } from "./deps.ts";
import { askConfirmName, describeDestroyed, destroySteps, printDestroyPlan, printDestroyed } from "./destroy-screens.tsx";
import { stringValue } from "./flag-values.ts";
import { readLink } from "./link.ts";
import { loginForSubscription } from "./login/project.ts";
import { envCommandInProgress, envCommandRunning } from "./project-lock.ts";
import { printContinuing, runInDriver } from "./run-in-driver.ts";
import { kindColumn } from "./tui/kinds.ts";

import type { Invocation } from "./cli.ts";
import type { DestroyResult } from "./deploy-state.ts";
import type { Removed } from "./destroy-screens.tsx";
import type { DestroyHandover } from "./driver.ts";
import type { DestroyPlan, Link } from "@azine/engine";

/**
 * `azine destroy`: in a linked folder, plans the removal of the Project's
 * resources, every App's and the shared ones, needs the Project's name
 * (typed at a terminal, `--confirm` for agents), then the background
 * driver deletes the Project's own resources one at a time, hands Shared
 * ones on, wipes its images from a registry that survives, and leaves
 * Borrowed ones. `azine.json` is left as it is, so the next deploy
 * recreates everything.
 *
 * `azine destroy --app <name>`
 * removes that App alone: its Container App, identity, role assignments
 * and images; the shared resources and the other Apps stay. It needs the
 * App's name, and once it is done `azine.json` no longer lists the App.
 */
export async function destroy(invocation: Invocation): Promise<number | void> {
  const { io, values } = invocation;
  const link = await readLink(io.cwd, io);

  if (link === null) throw new AzineError("NOT_LINKED", "No azine.json in this folder: azine destroy removes the Project a folder is linked to");

  const stage = link.stages.production;
  const removed = removedApp(link, stringValue(values, "app"));
  const only = removed?.app;
  // What the destroy is called by: the App it removes, the Project's one App, or the Project.
  const named = only ?? (link.apps.length === 1 ? (link.apps[0]?.name ?? link.name) : link.name);
  const project = { projectId: link.projectId, stage: productionStage, app: named };

  // One deploy or destroy of a Project at a time on this machine, checked before anything else.
  const running = await runningDeploy(io, link.projectId);

  if (running !== null) throw inProgress(running, "destroy");

  const holder = await envCommandRunning(io, link.projectId);

  if (holder !== null) throw envCommandInProgress(holder, "destroy", project.app);

  // Where the Project's last destroy stopped, if it did: the destroy's opening line.
  const continues = await lastStopped(io, link.projectId, "destroy");

  printContinuing(invocation, "destroy", continues);

  const login = await loginForSubscription(invocation, projectOf(link), stage.subscription);
  const log = new DeployLog(invocation);
  const arm = new ArmClient({ ...armDeps(invocation, login.credential), logger: log.logger }, invocation.cloud);

  // One client per registry, so its images and its build tools are looked for with one catalog read.
  const clients = new Map<string, RegistryClient>();

  const registryClient = (loginServer: string): RegistryClient => {
    const client = clients.get(loginServer) ?? new RegistryClient(loginServer, invocation.cloud, login.credential, io.fetch, "destroy");

    clients.set(loginServer, client);

    return client;
  };

  const sources = imageSources(link.apps);
  const naming = namingOf(link);

  const plan = await planDestroy(arm, { ...project, naming }, {
    subscription: stage.subscription,
    resourceGroup: stage.resourceGroup,
    environment: stage.environment,
    registry: stage.registry,
    ...(stage.stagingRegistry !== undefined && { stagingRegistry: stage.stagingRegistry }),
    // An App whose build other Apps share keeps its images for them.
    apps: await Promise.all(link.apps.map(async (entry) => ({ name: entry.name, resourceName: await appResourceName(naming, entry), target: entry.target, kind: entry.kind, sharesImages: [...sources.values()].some((source) => "runs" in source && source.runs === entry.name) }))),
    ...(only !== undefined && { only }),
    endpointSubnet: stage.endpointSubnet,
    functionsSubnet: stage.functionsSubnet,
    subnet: stage.subnet,
    dnsZone: stage.dnsZones?.[registryZoneName],
    // Every Preview goes with production; a Preview group someone else made is kept.
    preview: link.stages.preview === undefined ? undefined : { resourceGroup: link.stages.preview.resourceGroup, borrowed: link.stages.preview.existing?.includes("resourceGroup") === true },
    // What ci init made goes too; with azine.json's `ci`, a piece missing is "already gone".
    ci: link.ci === undefined ? undefined : { previews: link.ci.previews !== "off" },
    tags: link.tags,
  },(registry, prefix) => registryClient(registry.loginServer).taggedUnder(prefix));

  // The registrations the Apps' logins sign in with: when Entra is read is the engine's rule.
  const groupId = groupIdAt(stage);

  const graph = graphOf(invocation, login, log.logger);

  const registrations = await planLoginDestroy(
    arm,
    graph,
    { projectId: link.projectId, naming, brought: link.appRegistration, environment: stage.environment ?? null, staying: plan.staying?.map((id) => ({ appId: id, target: targetOf(/\/sites\/[^/]+$/i.test(id) ? { target: "functions" } : {}) })) },
    await Promise.all(link.apps.map(async (entry) => ({ app: entry.name, access: entry.access ?? "public", target: targetOf(entry), appId: await appResourceId(naming, entry, groupId), brought: entry.appRegistration }))),
    only,
    await previewsToDestroy(arm, link, only),
  );

  if (registrations.length > 0) plan.registrations = registrations;

  // The Previews' sign-in grant, removed before the CI identities: read only when ci.signIn is per-preview.
  if (only === undefined && link.ci?.signIn === "per-preview") {
    const previewGroup = link.stages.preview?.resourceGroup ?? null;
    const groups = { subscription: stage.subscription, productionGroup: stage.resourceGroup, previewGroup };
    const holder = await ciPreviewsPrincipal(arm, { projectId: link.projectId, ...groups, names: await ciNames(arm, naming, groups) });

    if (holder !== null) {
      const read = await readSignIn(graph, { registrations: loginRegistrations(link), principalId: holder.principalId });
      const grants = grantDestroyRows(read, holder.name);

      if (grants.length > 0) plan.signInGrants = grants;
    }
  }

  // A whole destroy is confirmed with the Project's name; `--app`'s with the App's.
  const confirmName = only ?? link.name;
  const given = stringValue(values, "confirm");
  const confirmed = given === confirmName;
  const changes = destroyChangesAzure(plan);

  // `--app` writes azine.json without the App: the CI-pin check before the confirmation.
  const bump = only === undefined ? null : await checkCiPin(invocation, { command: "destroy", root: io.cwd, writes: ["azine.json"] });

  if (invocation.interactive) {
    // The bump answered: a row of the Plan's CI section, written once the destroy goes ahead.
    printDestroyPlan(io, plan, removed, bump === null ? undefined : sectionAlone(link.ci, { bump }));

    if (changes && !confirmed) await askConfirmName(io, confirmName, removed === null ? "project" : "app");
  } else if (changes && !confirmed) {
    throw confirmRequired(plan, link, removed, given);
  }

  // A deploy of the Project may have started while this one planned or asked: nothing is deleted then.
  const started = await runningDeploy(io, link.projectId);

  if (started !== null) throw inProgress(started, "destroy");

  // Confirmed: the workflow's bump goes before the driver takes the App out of azine.json.
  await bump?.write();

  // What the Plan removes, for the command's event, however it ends.
  io.telemetry?.({ kind: "resources", change: "removed", counts: removedCounts(plan) });

  const environment = plan.items.find((entry) => entry.kind === "environment" && entry.action === "delete");

  await runInDriver(invocation, {
    operation: "destroy",
    succeeded: (ending) => (ending.kind === "destroyed" ? ending.result : null),
    projectId: link.projectId,
    app: project.app,
    stage: plan.stage,
    log,
    steps: destroySteps(plan),
    continues,
    login,
    handover: (deployId, handedLogin) => {
      const handover: DestroyHandover = { operation: "destroy", deployId, cloud: stringValue(values, "cloud") ?? null, plan, login: handedLogin };

      if (continues !== null) handover.continues = continues;

      // The driver takes the App out of azine.json once it is removed.
      if (only !== undefined) handover.root = io.cwd;

      return handover;
    },
    plan: destroySummary(plan),
    // An agent waits for a destroy with nothing slow; one that deletes an Environment goes on in the background once Azure accepted the delete.
    slow: environment === undefined ? null : { method: "DELETE", id: environment.id },
    finishAtTerminal: (result, elapsedMs, finish) => printDestroyed(io, result, { elapsedMs, log: finish.log, removed }),
    finishOffTerminal: (result, finish) => {
      if (invocation.json) printJson(io, "destroy", result);
      else io.stdout(plainResult(plan, result, finish.log, removed));
    },
  });
}

/** The App `--app` names among the Link's, with its folder; null without `--app`. INVALID_ARGUMENTS when the Link lists no App of that name. */
function removedApp(link: Link, flag: string | undefined): Removed | null {
  if (flag === undefined) return null;

  const entry = link.apps.find((app) => app.name === flag);

  // A `--from` job runs the App's image: the App goes after it, so azine.json never names a `from` it lacks.
  const followers = link.apps.filter((app) => app.from === flag).map((app) => app.name);

  if (entry !== undefined && followers.length > 0) {
    const [one = ""] = followers;
    const runs = followers.length === 1 ? `${one} runs` : `${followers.join(", ")} run`;

    throw new AzineError("INVALID_ARGUMENTS", `${runs} ${flag}'s image (from ${flag} in azine.json), so ${flag} can't go before ${followers.length === 1 ? "it" : "them"}`, {
      hint: `${followers.length === 1 ? `run azine destroy --app ${one}` : `run azine destroy --app for each of ${followers.join(", ")}`} first, then azine destroy --app ${flag}; azine destroy without --app removes the whole Project`,
    });
  }

  if (entry !== undefined) return { app: entry.name, path: entry.path, last: link.apps.length === 1 };

  const names = link.apps.map((app) => app.name);

  throw new AzineError("INVALID_ARGUMENTS", names.length === 0 ? `--app ${flag} names no App: azine.json lists none` : `--app ${flag} names no App of this Project: azine.json lists ${names.join(", ")}`, {
    hint: names.length === 0 ? "run azine destroy without --app to remove the Project's shared resources" : `run azine destroy --app again with one of ${names.join(", ")}, or without --app to remove the whole Project`,
  });
}

/** CONFIRM_REQUIRED off a terminal: a whole destroy names the Project, `--app` the App. */
function confirmRequired(plan: DestroyPlan, link: Link, removed: Removed | null, given: string | undefined): AzineError {
  const summary = destroySummary(plan);
  // What it deletes: the rows `--json` marks `-`, as details.plan lists them.
  const count = summary.filter((row) => row.symbol === "-").length;
  const details = { details: { project: link.name, projectId: link.projectId, plan: summary } };

  if (removed === null) {
    return new AzineError(
      "CONFIRM_REQUIRED",
      given === undefined ? `azine destroy deletes ${plural(count, "resource")} of ${link.name}; it goes ahead only with --confirm ${link.name}` : `--confirm ${given} doesn't name this Project, ${link.name}; nothing was deleted`,
      details,
    );
  }

  const { app } = removed;

  return new AzineError(
    "CONFIRM_REQUIRED",
    given === undefined ? `azine destroy --app ${app} deletes ${plural(count, "resource")} of ${app}; it goes ahead only with --confirm ${app}` : `--confirm ${given} doesn't name the App this removes, ${app}; nothing was deleted`,
    { ...details, hint: destroyConfirmHint(app) },
  );
}

/** The Plan and the finish, off a terminal and without `--json`. */
function plainResult(plan: DestroyPlan, result: DestroyResult, log: string, removed: Removed | null): string {
  const rows = [
    ...plan.items.map((entry) => `  ${entry.symbol} ${kindColumn(entry.kind)}${entry.name}${entry.reason === undefined ? "" : ` · ${entry.reason}`}`),
    ...(plan.signInGrants ?? []).map((entry) => `  - ${kindColumn(entry.kind)}${entry.name}${entry.registration === undefined ? "" : ` on ${entry.registration}`}`),
    ...(plan.registrations ?? []).map((entry) => (entry.notOwned === true ? `  ! ${entry.name} ${registrationDestroyReason(entry)}` : `  ${entry.symbol} ${kindColumn("app-registration")}${entry.name} · ${registrationDestroyReason(entry)}`)),
  ];

  return `${rows.join("\n")}${rows.length === 0 ? "" : "\n"}${describeDestroyed(result, { elapsedMs: null, log, removed })}`;
}
