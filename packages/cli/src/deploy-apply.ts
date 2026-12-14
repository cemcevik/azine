// Applying a confirmed Plan: the deploy that runs it, and azine.json and the result written after.

import { printJson } from "./json-print.ts";
import { z } from "zod";
import { AzineError, createdCounts, deletedCounts, existingChoices, needsLogin, portalLink, runningEnvHash, stagePlace, targetNamed, isJob } from "@azine/engine";
import { buildLocationLabels } from "./build/choice.ts";
import { buildMethodOf, routeSummary, savedRouteOf } from "./build/route.ts";
import { dockerStillThere } from "./build/docker.ts";
import { loginLine, tenantOf } from "./deploy-logins.tsx";
import { printFinish, printFinishApps, printFinishPreview, printPartialApps, printFinishNotices, projectSteps } from "./deploy-progress.tsx";
import { dockerVersion } from "./deploy-screens.tsx";
import { linkedNetwork } from "./deploy-network.ts";
import { deployDrift, deployNotice, inProgress, planSummary, runningDeploy } from "./deploy-state.ts";
import { stringValue } from "./flag-values.ts";
import { driftAnnotations, withTakenValues } from "./deploy-drift.ts";
import { planReason } from "./drift-words.ts";
import { linkWrittenAs, writeLink } from "./link.ts";
import { applyCiUpdate, ciOfferNotice, ciOffered, finishCiOffer } from "./ci-init.ts";
import { rememberGithubOk } from "./github-login.ts";
import { rememberProjectLogin } from "./login/logins.ts";
import { rememberBuild, rememberLastUsed } from "./machine-state.ts";
import { machineTelemetryOff } from "./telemetry.tsx";
import { runInDriver } from "./run-in-driver.ts";
import { deployFactOf } from "./telemetry-facts.ts";
import { writePreviewOutput } from "./pr-comment.ts";
import { inCiMode } from "./login/github-actions.ts";
import { plain } from "@azine/engine";
import { newTrail } from "./tui/questions.tsx";
import { jobWhen, triggerLines, triggersMade } from "./tui/kinds.ts";
import { linkedEnvironment } from "./deploy-answers.ts";
import { newProjectName, savedOf, sizingOf } from "./deploy-read-plan.ts";
import { appItemOf, showPlan } from "./deploy-show-plan.ts";

import type { CiHeld } from "./ci-init.ts";
import type { FailedContext } from "./run-in-driver.ts";
import type { TriggerMade } from "./tui/kinds.ts";
import type { BuildRecipe } from "./build/detect.ts";
import type { Invocation } from "./cli.ts";
import type { FirstDeployAnswers } from "./deploy-screens.tsx";
import type { DeployResult } from "./deploy-state.ts";
import type { Handover } from "./driver.ts";
import type { AppEntry, KeyScopes, Link } from "@azine/engine";
import type { Access, InfrastructureChoices, Plan, Portal, ResourceKind } from "@azine/engine";
import type { DeployApp, Settled } from "./deploy-settled.ts";
import type { InFlow } from "./deploy-show-plan.ts";

/** The Link with each App's entry as this deploy writes it back, an App moved to another Target marked with its new App's name, and the Apps it adds after them. */
function linkWith(link: Link, apps: NewEntryOf[]): Link {
  const added = apps.flatMap((app) => (app.linked === undefined ? [newEntry(app)] : []));

  const entryOf = (saved: AppEntry): AppEntry => {
    const moved = apps.find((app) => app.movedFrom?.name === saved.name);

    return moved === undefined ? (apps.find((app) => app.linked === saved)?.routed.entry ?? saved) : { ...saved, movedTo: moved.detected.app };
  };

  return { ...link, apps: [...link.apps.map(entryOf), ...added] };
}

/** An App as azine.json gets it, with the env files it uploaded once they are known. */
type NewEntryOf = DeployApp & { envFiles?: string[]; scopes?: KeyScopes | null };

/** A new App's azine.json entry: its name, path, Route, the commands set and env files uploaded; its Container App's name once the Plan names it. */
function newEntry(app: NewEntryOf, containerApp?: string): AppEntry {
  const { detected, routed, envFiles = [], scopes = null } = app;
  // Each uploaded key's scopes.
  const env = scopes === null ? {} : { env: scopes };

  // A job as `job add` writes one: no Target, framework or Railpack commands, which its folder's detection gives on every deploy.
  const job = isJob(app) ? savedOf(app) : undefined;

  if (job !== undefined) return { ...job, ...(envFiles.length > 0 && { envFiles }), ...env, ...(containerApp !== undefined && { containerApp }) };

  return { name: detected.app, path: detected.path ?? ".", target: detected.route.target, framework: detected.route.framework.slug, ...routed.commands, ...(envFiles.length > 0 && { envFiles }), ...env, ...(containerApp !== undefined && { containerApp }) };
}

/**
 * azine.json as a confirmed deploy writes it before its first write: a
 * first deploy's new Project, or the linked one with the Apps, the
 * Preview group and each App's access it settled. Also what a first
 * deploy's CI section is planned for before its question.
 */
export function linkAfterDeploy(settled: Settled, shown: Pick<Shown, "planned" | "apps" | "access">): Link {
  const { link, root } = settled;
  const { planned, apps, access } = shown;
  const { plan, projectId, choices } = planned;
  const { subscription, resourceGroup, registry } = choices;
  const names = apps.map((entry) => entry.detected.app);
  const environmentId = plan.items.find((entry) => entry.kind === "environment")?.id ?? "";
  const containerAppOf = (name: string) => appItemOf(plan, name)?.name ?? name;
  const networkFields = linkedNetwork(plan, choices);

  // Before the first write, so a deploy cut short still leaves the folder linked to what it made.
  // A linked folder's azine.json is written as it was, with each Container App's name once known.
  const written: Link =
    link === null
      ? {
          version: 1,
          projectId,
          // The Project is named after its App, or with several after the repo.
          name: newProjectName(root, planned),
          apps: apps.map((entry) => newEntry(entry, containerAppOf(entry.detected.app))),
          // A Project of Function Apps alone names no Environment or registry.
          stages: {
            production: {
              subscription,
              resourceGroup,
              ...(environmentId !== "" && { environment: environmentId }),
              region: plan.region.value,
              ...(registry !== "" && { registry }),
              ...networkFields,
              ...pickedAsExisting(plan),
            },
            // A key ticked for Preview or Development found or made the Preview group, or --preview-group named it.
            ...productionPreview(plan, settled.previewGroup),
          },
        }
      : (() => {
          const next = linkWith(link, apps);

          // A Preview deploy writes nothing of production's: only the Preview group it made or found, so the next deploy, from here or a clone, finds it.
          if (plan.stage.kind === "preview") return { ...next, stages: { ...link.stages, preview: link.stages.preview ?? previewLinked(plan) } };

          // The Preview group a key ticked for Preview or Development found or made, or --preview-group named, when none is linked yet; each first deploy's key scopes on its App.
          const preview = link.stages.preview ?? productionPreview(plan, settled.previewGroup).preview;
          const scopesOf = (name: string) => apps.find((entry) => entry.detected.app === name)?.scopes ?? null;

          return {
            ...next,
            stages: { ...link.stages, production: sharedAdded(link.stages.production, plan, choices), ...(preview !== undefined && { preview }) },
            apps: next.apps.map((entry) => {
              const scopes = scopesOf(entry.name);

              return names.includes(entry.name) ? { ...entry, containerApp: containerAppOf(entry.name), ...(scopes !== null && { env: scopes }) } : entry;
            }),
          };
        })();

  // Each App's access as the deploy left it (absent reads as public), and the registration the Project brought, azine.json's.
  const accessed = plan.stage.kind === "preview" ? written : withAccess(written, access, plan);

  return accessed;
}

/** What `showPlan` settled once its Plan is confirmed. */
type Shown = NonNullable<Awaited<ReturnType<typeof showPlan>>>;

/** The deploy from its choices on: CHOICE_REQUIRED, the Plan, CONFIRM_REQUIRED, azine.json, then `apply` with the image step. */
export async function planAndApply(invocation: Invocation, settled: Settled): Promise<number | void> {
  const { io, values } = invocation;
  const { link, log, continues, root } = settled;
  const place = link === null ? null : stagePlace(link, settled.stage, settled.previewGroup);
  // A person's answers so far: no to the Plan asks again from the last question asked, the earlier answers kept.
  const trail = newTrail<FirstDeployAnswers>();
  const inFlow: InFlow = { planned: null, asRead: null, files: null, build: null, access: null, ciAlone: { trail: newTrail<CiHeld>(), login: newTrail<CiHeld>(), initial: {} } };
  let shown = await showPlan(invocation, settled, inFlow, trail, false);

  while (shown === null) shown = await showPlan(invocation, settled, inFlow, trail, true);

  const { login, planned, notices, apps, access } = shown;
  const { plan, projectId, choices, detected } = planned;
  const { app } = detected;
  const { subscription, resourceGroup, environment, registry } = choices;
  const names = apps.map((entry) => entry.detected.app);

  // A person may read the Plan for a while: the Docker a build here needs is looked at again before anything is written.
  if (planned.build.choice.location === "local") dockerStillThere(await io.findDocker());

  // Confirmed: the next first deploy with this login starts from this subscription and region, however this one ends.
  await rememberLastUsed(io.configFolder, login.account, { subscription, region: plan.region.value });

  // And this machine builds each App where the person answered, from now on.
  if (planned.build.remember) {
    for (const name of names) await rememberBuild(io.configFolder, { projectId, app: name }, planned.build.choice.location);
  }

  const accessed = linkAfterDeploy(settled, shown);

  // A first production deploy from a folder whose remote is on github.com offers CI: at a terminal (never with --yes) its questions asked before the Plan, a notice off a terminal.
  const offersCi = link === null && plan.stage.kind !== "preview" && (await ciOffered(root, io.env));
  const asksCi = inFlow.ci !== undefined;
  const ciAnswers = inFlow.ci ?? null;

  // The GitHub login's OK given up front, kept once the production question is answered yes.
  if (ciAnswers?.okGiven === true && ciAnswers.github !== null) await rememberGithubOk(invocation, ciAnswers.github);

  // A deploy of the Project may have started while this one planned or asked: nothing is written then.
  const started = await runningDeploy(io, projectId);

  if (started !== null) throw inProgress(started, "deploy");

  // Each value the Plan took from Azure, written into azine.json now the Plan is confirmed, before the apply.
  // A new azine.json made on a machine whose telemetry is off says so, for the teammates who clone it; nothing else writes the key.
  const linked = { ...withTakenValues(accessed, plan), ...(link === null && (await machineTelemetryOff(io.configFolder)) && { telemetry: false }) };
  const wroteLink = !(await linkWrittenAs(root, linked, io.formats));

  await writeLink(root, linked, io.formats);
  // The workflow's bump the Plan showed goes with azine.json, now the deploy goes ahead.
  await settled.ciBump?.write();

  // The login this Project deploys with is its own from now on, on this machine.
  await rememberProjectLogin(invocation, { projectId, app: accessed.apps[0]?.name ?? app }, login);

  const outcome: Handover["outcome"] = {
    // Where the image is built, and why there. The Environment and registry are the Project's, on a deploy of its Function Apps alone too.
    choices: { subscription, resourceGroup, environment: planned.functionsOnly ? linkedEnvironment(place) : environment, registry: planned.functionsOnly && registry === "" ? (place?.registry ?? null) : registry, region: plan.region, build: planned.build.choice },
    detected: detectedSummary(detected),
    route: routeSummary(detected.route),
    plan: planSummary(plan),
  };

  if (offersCi && !invocation.interactive) notices.push(ciOfferNotice);

  if (notices.length > 0) outcome.notices = notices;

  if (continues !== null) outcome.continues = continues;

  // The Apps azine.json keeps beside the new App a Target change made, listed in the result until `destroy --app` drops them.
  const movedApps = linked.apps.flatMap((entry) => (entry.movedTo === undefined ? [] : [{ name: entry.name, path: entry.path, route: routeSummary(savedRouteOf(entry)), movedTo: entry.movedTo }]));
  const steps = projectSteps(plan, apps.map((entry) => entry.detected), invocation.cloud);
  const environmentItem = plan.items.find((entry) => entry.kind === "environment");
  // The jobs on a trigger set in Azure this deploy creates: its finish says where their trigger is set.
  const triggers = triggersMade(plan.items, detected.app, (id) => portalLink(invocation.cloud, id)).map((made) => ({ ...made, name: plain(made.name) }));

  // What this deploy is and what its Plan makes and removes, for its event, however it ends.
  io.telemetry?.(deployFactOf({ firstDeploy: link === null, plan, routes: apps.map((entry) => entry.detected.route).map((route) => ({ framework: route.framework.slug, target: route.target })), build: planned.build.choice.location, login: login.source }));
  io.telemetry?.({ kind: "resources", change: "created", counts: createdCounts(plan) });
  io.telemetry?.({ kind: "resources", change: "removed", counts: deletedCounts(plan) });

  let finished = false;

  // The deploy exists from here on: it has an ID and its own log, and a background driver runs it.
  const exitCode = await runInDriver(invocation, {
    operation: "deploy",
    succeeded: (ending) => (ending.kind === "done" ? ending.result : null),
    projectId,
    app: names.join(", "),
    stage: plan.stage,
    log,
    steps,
    continues,
    login,
    handover: (deployId, handedLogin) => ({
      deployId,
      cloud: stringValue(values, "cloud") ?? null,
      firstDeploy: link === null,
      plan,
      choices,
      login: handedLogin,
      outcome,
      root,
      apps: apps.map((entry) => ({
        name: entry.detected.app,
        path: entry.detected.path ?? ".",
        ...(entry.plan.containerApp !== undefined && { containerApp: entry.plan.containerApp }),
        ...(entry.plan.imageTag !== undefined && { imageTag: entry.plan.imageTag }),
        ...(entry.plan.port !== undefined && { port: entry.plan.port }),
        ...(entry.plan.job !== undefined && { job: entry.plan.job }),
        ...(entry.imageFrom !== undefined && { imageFrom: entry.imageFrom }),
        detected: detectedSummary(entry.detected),
        route: routeSummary(entry.detected.route),
        // The values reach the driver over its stdin, like a secret, and nowhere else.
        ...(entry.envKeys.length > 0 && { env: entry.envKeys.map(({ name, value }) => ({ name, value })) }),
        ...(entry.held.length > 0 && { held: entry.held.flatMap(({ name, value, place }) => (place.scope === "preview" || place.scope === "development" ? [{ name, value, scope: place.scope }] : [])) }),
        access: access.get(entry.detected.app) ?? "public",
        ...sizingOf(link, entry.detected.app),
        build: { env: entry.buildEnv, rebuild: values.rebuild === true, runningEnvHash: entry.running === null ? null : runningEnvHash(entry.running), how: buildMethodOf(entry.detected.route, entry.routed.commands, entry.inWorkspace) },
      })),
      ...(movedApps.length > 0 && { moved: movedApps }),
    }),
    plan: outcome.plan,
    notices,
    // An agent waits for a deploy with nothing slow; one that creates an Environment goes on in the background once Azure has accepted the create.
    // A GitHub runner ends its job's processes with the job, so CI waits for the end, and writes the comment then.
    slow: steps.some((step) => step.slow) && environmentItem !== undefined && !inCiMode(io.env) ? { method: "PUT", id: environmentItem.id } : null,
    finishAtTerminal: (result, elapsedMs, finish) => {
      (plan.stage.kind === "preview" ? printFinishPreview : apps.length > 1 ? printFinishApps : printFinish)(io, { result, elapsedMs, wroteLink, log: finish.log, links: finish.links, cloud: invocation.cloud, logins: loginLines(access, plan), jobs: Object.fromEntries(apps.flatMap((entry) => (entry.plan.job === undefined ? [] : [[entry.detected.app, jobWhen(entry.plan.job)]]))), triggers, leftOut: planned.leftOut });
      printFinishNotices(io, result);
      finished = true;
    },
    // One App of several failed: the error, then what became of each App.
    ...(apps.length > 1 && { failedAtTerminal: (error: AzineError, elapsedMs: number, finish: FailedContext) => printPartialApps(io, { error, elapsedMs, log: finish.log, links: finish.links, answered: finish.answered }) }),
    // CI's job log: the Drift warnings of what the failed deploy sent, before its error; `--json` has them in the error's details.
    failedOffTerminal: (error) => {
      const lines = failedDriftLines(error);

      if (!invocation.json && lines.length > 0) io.stdout(`${lines.join("\n")}\n`);
    },
    finishOffTerminal: async (result, finish) => {
      const { comment } = settled;
      const shown = comment === undefined || comment === null ? result : plan.stage.kind === "preview" ? await comment.deployed(result) : await comment.production(result);

      if (plan.stage.kind === "preview") await writePreviewOutput(io.env, result);

      if (invocation.json) printJson(io, "deploy", shown);
      else io.stdout(describeResult(plan, detected, shown, finish.log, triggers, invocation.cloud));
    },
  });

  // CI after the deploy's outcome: the rows its Plan showed, with the deploy's login.
  if (finished && asksCi) return finishCiOffer(invocation, ciAnswers, inFlow.ciSection === undefined ? undefined : { login, shown: inFlow.ciSection.items });

  // A later deploy's CI rows, its Plan's CI section, once it is done.
  if (finished && inFlow.ciUpdate !== undefined) {
    const ciExit = await applyCiUpdate(invocation, inFlow.ciUpdate);

    return ciExit === 0 ? exitCode : ciExit;
  }

  return exitCode;
}

/**
 * The Link with each App's access the deploy settled (`public` left out:
 * absent reads as it), the registrations a person brought (the
 * shared one for the Project, a `people` App's own on the App), and the
 * client IDs of those azine made (`madeAppRegistration`),
 * so a later deploy as a login Graph refuses still knows them; a `people`
 * App's own deleted takes its ID off.
 */
function withAccess(link: Link, access: Map<string, Access>, plan: Plan): Link {
  const rows = plan.registrations ?? [];
  const broughtRows = rows.filter((row) => !row.madeByAzine);
  const madeRows = rows.filter((row) => row.madeByAzine && row.clientId !== undefined);
  const brought = broughtRows.find((row) => row.access === "tenant" && row.apps.length > 0)?.clientId ?? link.appRegistration;
  const made = madeRows.find((row) => row.access === "tenant")?.clientId ?? link.madeAppRegistration;

  const apps = link.apps.map((entry) => {
    const wanted = access.get(entry.name);

    if (wanted === undefined) return entry;

    const { access: _before, madeAppRegistration: madeBefore, ...rest } = entry;
    const own = broughtRows.find((row) => row.access === "people" && row.apps.includes(entry.name))?.clientId;
    const ownRow = madeRows.find((row) => row.access === "people" && (row.apps.includes(entry.name) || row.remove.includes(entry.name)));
    const ownMade = ownRow === undefined ? madeBefore : ownRow.action === "delete" ? undefined : ownRow.clientId;
    const kept = { ...rest, ...(own !== undefined && { appRegistration: own }), ...(ownMade !== undefined && { madeAppRegistration: ownMade }) };

    return needsLogin(wanted) ? { ...kept, access: wanted } : kept;
  });

  return { ...link, apps, ...(brought !== undefined && { appRegistration: brought }), ...(made !== undefined && { madeAppRegistration: made }) };
}

/** The `login:` line under each App's URL at the end of a deploy, by its name: a `people` App's list this deploy made `(you)` when it put the person on it, `(nobody yet)` for a service principal's login. */
function loginLines(access: Map<string, Access>, plan: Plan): Record<string, string> {
  const tenant = tenantOf(plan);

  return Object.fromEntries(
    [...access].flatMap(([app, value]) => {
      const own = (plan.registrations ?? []).find((row) => row.access === "people" && row.apps.includes(app));
      const line = loginLine(value, tenant, { app, assigned: own?.action === "create" ? (own.assignsLogin === true ? "you" : "nobody yet") : own?.assigned });

      return line === null ? [] : [[app, line]];
    }),
  );
}

/**
 * A linked stage with the Environment and registry its Project's first
 * Container App brings: a Functions-only Project's Link
 * names neither, and gains both, the private registry's fields and which
 * of them someone else made. The network it had stays. A Functions-only
 * Project whose workspace Function App first builds in Azure gains the
 * registry alone. Any other stage is kept as it is.
 */
function sharedAdded(stage: Link["stages"]["production"], plan: Plan, choices: InfrastructureChoices): Link["stages"]["production"] {
  const environment = plan.items.find((entry) => entry.kind === "environment");

  if (environment === undefined && stage.registry === undefined && choices.registry !== "" && plan.items.some((entry) => entry.kind === "registry")) {
    const picked = (pickedAsExisting(plan).existing ?? []).filter((field) => field === "registry" && !(stage.existing ?? []).includes(field));
    const existing = [...(stage.existing ?? []), ...picked];

    return { ...stage, registry: choices.registry, ...(existing.length > 0 && { existing }) };
  }

  if (stage.environment !== undefined || environment === undefined || choices.registry === "") return stage;

  const { registryPrivate, stagingRegistry } = linkedNetwork(plan, choices);
  const existing = [...(stage.existing ?? []), ...(pickedAsExisting(plan).existing ?? []).filter((field) => field !== "resourceGroup" && !(stage.existing ?? []).includes(field))];

  return {
    ...stage,
    environment: environment.id,
    registry: choices.registry,
    ...(registryPrivate !== undefined && { registryPrivate }),
    ...(stagingRegistry !== undefined && { stagingRegistry }),
    ...(existing.length > 0 && { existing }),
  };
}

/** `stages.preview` as the deploy that first makes or finds the Preview group writes it: `existing` when someone else made the group, so it is never deleted. */
function previewLinked(plan: Plan): NonNullable<Link["stages"]["preview"]> {
  // A production deploy finds or makes it for the env holder: its own row.
  const group = plan.stage.kind === "production" ? plan.items.find((entry) => entry.kind === "preview-group") : plan.items.find((entry) => entry.kind === "resource-group");
  const found = group !== undefined && group.ownership !== "owned";

  return { resourceGroup: group?.name ?? plan.resourceGroup, ...(found && { existing: ["resourceGroup"] }) };
}

/**
 * `stages.preview` as a production deploy writes it when none is linked:
 * its Plan's Preview group row (a key ticked for Preview or Development,
 * or `--preview-group` naming a group that is there), else
 * the name `--preview-group` gave, saved for the first Preview deploy to
 * make; nothing without either.
 */
function productionPreview(plan: Plan, named: string | undefined): Pick<Link["stages"], "preview"> {
  if (plan.items.some((entry) => entry.kind === "preview-group")) return { preview: previewLinked(plan) };

  return named === undefined ? {} : { preview: { resourceGroup: named } };
}

function pickedAsExisting(plan: Plan):{ existing?: NonNullable<Link["stages"]["production"]["existing"]> } {
  const kinds = { resourceGroup: "resource-group", environment: "environment", registry: "registry" } satisfies Record<(typeof existingChoices)[number], ResourceKind>;
  const picked = existingChoices.filter((field) => plan.items.some((entry) => entry.kind === kinds[field] && entry.ownership !== "owned"));
  // The Environment's subnet someone else made (`--subnet`), or the Function Apps' (`--functions-subnet`).
  const existing = plan.items.some((entry) => (entry.kind === "environment" && entry.subnet !== undefined) || (entry.kind === "subnet" && entry.ownership === "borrowed")) ? [...picked, "subnet" as const] : picked;

  return existing.length === 0 ? {} : { existing };
}

/** What azine detected, as `--json` reports it: the App, how it is built, and the Docker it builds on. */
function detectedSummary(detected: Settled["detected"]): { app: string; build: BuildRecipe["method"]; docker: string | null; notice?: string } {
  // A Function App is built on Azure: no Docker is used, so none is named; a workspace's package is built on this machine's Docker.
  const summary = { app: detected.app, build: detected.recipe.method, docker: detected.recipe.method === "azure" && detected.recipe.prebuilt === null ? null : dockerVersion(detected.docker) };

  return detected.recipe.method === "dockerfile" ? { ...summary, notice: detected.recipe.notice } : summary;
}

/** Each notice of `result` as a `!` line; `drift-ci` as CI's `::warning` annotations, one per field, which GitHub shows on the run's summary. */
function noticeLines(result: DeployResult): string[] {
  return (result.notices ?? []).flatMap((notice) => (notice.kind === "drift-ci" ? driftAnnotations(result.drift ?? []) : [`! ${notice.message}`]));
}

/** What a failed deploy's details hold of its Drift: `drift[]` always, the `drift-ci` notice in CI. */
const failedDrift = z.object({ drift: z.array(deployDrift), notices: z.array(deployNotice).optional() });

/** CI's `::warning` annotations for a failed deploy: those of the success, for what it sent; none without the `drift-ci` notice. */
function failedDriftLines(error: AzineError): string[] {
  const read = failedDrift.safeParse(error.details);

  if (!read.success || read.data.notices?.some((notice) => notice.kind === "drift-ci") !== true) return [];

  return driftAnnotations(read.data.drift);
}

/** The Plan and its outcome as a person reads them; at a terminal, which has shown Detected and the Plan already, only the outcome. */
function describeResult(plan: Plan, detected: Settled["detected"], result: DeployResult, log: string, triggers: readonly TriggerMade[], cloud: Portal): string {
  const build = detected.recipe.method === "dockerfile" ? `${detected.recipe.notice}` : "built with Railpack";
  const notes = (entry: Plan["items"][number]) => [...(entry.ownership === null || entry.ownership === "owned" ? [] : [entry.ownership]), ...(entry.reason === undefined ? [] : [planReason(entry) ?? entry.reason])];
  const lines = plan.items.map((entry) => `  ${entry.symbol} ${entry.kind.padEnd(15)}${[entry.name, ...(entry.addressRange === undefined ? [] : [entry.addressRange]), ...notes(entry)].join(" · ")}`);
  const { image } = result;
  const hosted = targetNamed(detected.route.target);

  const ending = [
    `✓ Deployed ${plan.stage.kind === "preview" ? `the Preview of ${plain(plan.stage.branch)}` : "to production"} · ${plain(result.url ?? result.app.name)}`,
    `  portal: ${portalLink(cloud, result.app.id)}`,
    `  commit azine.json, so the next deploy, from here or a clone, finds ${plan.stage.kind === "preview" ? plain(plan.resourceGroup) : "this Project"}`,
    `  log: ${log}`,
    // Where the trigger of each job this deploy created on a trigger set in Azure is set, with its portal link.
    ...triggerLines(triggers),
    "",
  ];

  // A Target that runs no image (a Function App): its code uploaded and built on Azure.
  if (!hosted.runsImage || image === null) {
    // A workspace's package: built with its workspace on this machine or in Azure, and uploaded prebuilt.
    const prebuilt = detected.recipe.method === "azure" && detected.recipe.prebuilt !== null;

    return [
      `Detected ${detected.app} · ${prebuilt ? `built with its workspace ${buildLocationLabels[detected.location ?? "local"].inLine}${detected.location === "remote" ? " $" : ""}` : "built on Azure"} · hosted on ${hosted.label} · ${detected.route.framework.reason}`,
      ...lines,
      ...noticeLines(result),
      `✓ infrastructure ready in ${plan.resourceGroup} · ${plan.region.value}`,
      `✓ code ${prebuilt ? "uploaded prebuilt with its dependencies" : "uploaded and built on Azure"} · deployment ${plain(result.revision ?? "")}`,
      `✓ functions listed · URL answers · HTTP ${result.httpStatus ?? ""}`,
      ...ending,
    ].join("\n");
  }

  const imported = plan.items.some((entry) => entry.kind === "registry" && entry.private === true);
  // Not built: in a private registry, an image a revision ran (staging is never trusted for reuse), whatever digest it is pinned by; elsewhere, one with no digest.
  const imageDone = image.built ? (imported ? "pushed to staging and imported" : "pushed") : imported || image.digest === null ? "already running, build skipped" : "already pushed, build skipped";

  return [
    `Detected ${detected.app} · ${build} · ${detected.location === "local" ? `docker ${dockerVersion(detected.docker) ?? ""}` : `builds ${buildLocationLabels.remote.inLine} $`} · hosted on ${hosted.label} · ${detected.route.framework.reason}`,
    ...lines,
    ...noticeLines(result),
    `✓ infrastructure ready in ${plan.resourceGroup} · ${plan.region.value}`,
    `✓ image ${imageDone} · ${image.reference}`,
    // A job: made to run its new image, with no revision or URL.
    ...(result.revision === null
      ? [`✓ job ${plain(result.app.name)} made${image.digest === null ? "" : ` · image ${image.digest}`}`]
      : [
          `✓ revision ${plain(result.revision)} healthy${image.digest === null ? "" : ` · image ${image.digest}`}`,
          result.httpStatus === null ? "○ URL not checked: the Environment is private, reachable only inside its virtual network" : `✓ URL answers · HTTP ${result.httpStatus}`,
        ]),
    ...ending,
  ].join("\n");
}
