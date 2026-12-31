// Applying a confirmed Plan: the deploy that runs it, and azine.json and the result written after.

import { printJson } from "./json-print.ts";
import { z } from "zod";
import { AzineError, createdCounts, deletedCounts, everyConvention, existingChoices, newestOf, portalLink, releaseFormats, runningEnvHash, isJob, linkFileName, withPlannedNames, namingOf, rebuilt } from "@azine/engine";
import { buildMethodOf, routeSummary, savedRouteOf } from "./build/route.ts";
import { dockerStillThere } from "./build/docker.ts";
import { loginLine, tenantOf } from "./deploy-logins.tsx";
import { commitWords, printFinish, printFinishApps, printFinishPreview, printPartialApps, printFinishNotices, projectSteps } from "./deploy-progress.tsx";
import { dockerVersion } from "./deploy-screens.tsx";
import { deployText, partialText } from "./deploy-text.ts";
import { linkedNetwork } from "./deploy-network.ts";
import { isCopy, newLocalFile } from "./deploy-copy.tsx";
import { appResult, deployDrift, deployNotice, inProgress, planSummary, runningDeploy } from "./deploy-state.ts";
import { stringValue } from "./flag-values.ts";
import { driftAnnotations, withTakenValues } from "./deploy-drift.ts";
import { inMainCheckout } from "./git.ts";
import { hadAnother, writeLink } from "./link.ts";
import { linkNoticesIn } from "./link-notices.ts";
import { printLinkNotices } from "./link-notices-printed.tsx";
import { applyCiUpdate, ciOfferNotice, ciOffered, finishCiOffer } from "./ci-init.ts";
import { rememberGithubOk } from "./github-login.ts";
import { rememberProjectLogin } from "./login/logins.ts";
import { RefusedTags, withTagsSaved } from "./deploy-refused.ts";
import { tagsGiven } from "./deploy-tags.tsx";
import { forgetMintedCopy, rememberBuild, rememberLastUsed, rememberTags } from "./machine-state.ts";
import { machineTelemetryOff } from "./telemetry.tsx";
import { runInDriver } from "./run-in-driver.ts";
import { deployFactOf } from "./telemetry-facts.ts";
import { writePreviewOutput } from "./pr-comment.ts";
import { inCiMode } from "./login/github-actions.ts";
import { plain } from "@azine/engine";
import { jobWhen, triggersMade } from "./tui/kinds.ts";
import { azineVersion } from "./version.ts";
import { linkedEnvironment } from "./deploy-answers.ts";
import { savedOf, sizingOf } from "./deploy-read-plan.ts";
import { appItemOf, newInFlow, showPlan } from "./deploy-show-plan.ts";

import type { DeployEnd } from "./ci-init.ts";
import type { LinkNotice } from "./link-notices.ts";
import type { FailedContext } from "./run-in-driver.ts";

import type { BuildRecipe } from "./build/detect.ts";
import type { Invocation } from "./cli.ts";
import type { EarlyQuestions } from "./deploy-early.ts";
import type { Handover } from "./driver.ts";
import type { AppEntry, KeyScopes, Link } from "@azine/engine";
import type { Access, InfrastructureChoices, Plan, ResourceKind } from "@azine/engine";
import type { Going } from "./deploy-refused.ts";
import type { AppAddresses } from "./deploy-addresses.tsx";
import type { DeployApp, Settled } from "./deploy-settled.ts";

/** azine.json's Apps with each one's entry as this deploy writes it back, an App moved to another Target marked with its new App's name, and the Apps it adds after them. */
function entriesWith(listed: readonly AppEntry[], apps: (DeployApp & NewEntryOf)[]): AppEntry[] {
  const added = apps.flatMap((app) => (app.linked === undefined ? [newEntry(app)] : []));

  const entryOf = (saved: AppEntry): AppEntry => {
    const moved = apps.find((app) => app.movedFrom?.name === saved.name);

    return moved === undefined ? (apps.find((app) => app.linked === saved)?.routed.entry ?? saved) : { ...saved, movedTo: moved.detected.app };
  };

  return [...listed.map(entryOf), ...added];
}

/** An App as azine.json gets it, with the env files it uploaded once they are known. */
type NewEntryOf = Pick<DeployApp, "linked" | "job"> & { detected: Pick<DeployApp["detected"], "app" | "path" | "route">; routed: Pick<DeployApp["routed"], "commands"> } & { envFiles?: string[]; scopes?: KeyScopes | null; addresses?: AppAddresses };

/** A new App's azine.json entry: its name, path, Route, the commands set and env files uploaded; its Container App's name once the Plan names it. */
export function newEntry(app: NewEntryOf, containerApp?: string): AppEntry {
  const { detected, routed, envFiles = [], scopes = null, addresses = {} } = app;
  // Each uploaded key's scopes.
  const env = { ...(scopes !== null && { env: scopes }), ...(Object.keys(addresses).length > 0 && { addresses }) };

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
export async function linkAfterDeploy(settled: Settled, shown: Pick<Shown, "planned" | "apps" | "access" | "keepsDetails">): Promise<Link> {
  const { link, template, listed } = settled;
  const { planned, apps, access, keepsDetails } = shown;
  const { plan, projectId, choices } = planned;
  const { subscription, resourceGroup, registry } = choices;
  const environmentId = plan.items.find((entry) => entry.kind === "environment")?.id ?? "";
  const containerAppOf = (name: string) => appItemOf(plan, name)?.name ?? name;
  const networkFields = linkedNetwork(plan, choices);

  // The Apps the deploy makes or changes, each with its Container App's name, and on its first deploy its key scopes and addresses.
  const settledEntries = (entries: readonly AppEntry[]) =>
    entries.map((entry): AppEntry => {
      const shownApp = apps.find((app) => app.detected.app === entry.name);

      if (shownApp === undefined) return entry;

      const scopes = shownApp.scopes ?? null;
      const addresses = { ...entry.addresses, ...shownApp.addresses };
      // A Template's azine.json names keys this deploy may have no value for: they stay for the next copy.
      const env = scopes !== null && (template !== null || link?.template === true) ? { ...entry.env, ...scopes } : scopes;

      return { ...entry, containerApp: containerAppOf(entry.name), ...(env !== null && { env }), ...(Object.keys(addresses).length > 0 && { addresses }) };
    });

  // What a Template's azine.json holds, kept as it is: its CI choices stay there for the CI a copy may set up (`linkFilesOf`).
  const { stages: templateStages, ci: _choices, ...inherited } = template ?? {};

  // Before the first write, so a deploy cut short still leaves the folder linked to what it made.
  // A linked folder's azine.json is written as it was, with each Container App's name once known.
  const written: Link =
    link === null
      ? {
          ...inherited,
          // Asked before the first write, so azine.json never holds the details.
          ...(keepsDetails === true && { template: true as const }),
          formatVersion: newestOf(releaseFormats, "azine.json"),
          // The azine that makes azine.json: a Template's is there already, and says it itself.
          ...(template === null && { azineVersion }),
          projectId,
          name: planned.naming.project,
          // Every kind's, of the machine that made it and azine's own, so the file says how the Project is named and everyone on it gets the same names.
          names: everyConvention(planned.naming.conventions ?? {}),
          apps: listed.length === 0 ? apps.map((entry) => newEntry(entry, containerAppOf(entry.detected.app))) : settledEntries(entriesWith(listed, apps)),
          // A Project of Function Apps alone names no Environment or registry.
          stages: {
            ...templateStages,
            production: {
              ...templateStages?.production,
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
          const next = { ...link, apps: entriesWith(link.apps, apps) };

          // A Preview deploy writes nothing of production's: only the Preview group it made or found, so the next deploy, from here or a clone, finds it.
          if (plan.stage.kind === "preview") return { ...next, stages: { ...link.stages, preview: link.stages.preview ?? previewLinked(plan) } };

          // The Preview group a key ticked for Preview or Development found or made, or --preview-group named, when none is linked yet.
          const preview = link.stages.preview ?? productionPreview(plan, settled.previewGroup).preview;

          return {
            ...next,
            stages: { ...link.stages, production: sharedAdded(link.stages.production, plan, choices), ...(preview !== undefined && { preview }) },
            apps: settledEntries(next.apps),
          };
        })();

  // Each App's access as the deploy left it (absent reads as public), and the registration the Project brought, azine.json's.
  const accessed = plan.stage.kind === "preview" ? written : withAccess(written, access, plan);

  // The names the Plan gives that the conventions don't.
  const named = await withPlannedNames(accessed, plan);

  // The tags the resources are made with, those just asked for among them: after the Project's name in an azine.json that had none.
  return choices.tags === undefined ? named : withTagsSaved(named, choices.tags);
}

/** What `showPlan` settled once its Plan is confirmed. */
type Shown = Awaited<ReturnType<typeof showPlan>>;

/** The deploy from its choices on: CHOICE_REQUIRED, the Plan, CONFIRM_REQUIRED, azine.json, then `apply` with the image step. */
export async function planAndApply(invocation: Invocation, settled: Settled, early: EarlyQuestions): Promise<number | void> {
  const { io, values } = invocation;
  const { link, log, continues, root } = settled;
  const place = link === null ? null : link.stages.production;
  const inFlow = newInFlow(invocation, link, early.later);

  early.later = inFlow;

  const shown = await inFlow.groups.untilAnswered(() => showPlan(invocation, settled, inFlow));

  const { login, planned, notices, apps, access } = shown;
  const { plan, projectId, choices, detected } = planned;
  const refusedTags = new RefusedTags(invocation, login);
  const { app } = detected;
  const { subscription, resourceGroup, environment, registry } = choices;
  const names = apps.map((entry) => entry.detected.app);

  // A person may read the Plan for a while: the Docker a build here needs is looked at again before anything is written.
  if (planned.build.choice.location === "local") dockerStillThere(await io.findDocker());

  // Confirmed: the next first deploy with this login starts from this subscription and region, however this one ends.
  await rememberLastUsed(io.configFolder, login.account, { subscription, region: plan.region.value });

  // The tag values just given are offered in the next Project.
  await rememberTags(io.configFolder, tagsGiven(choices.tags, link?.tags));

  // And this machine builds each App where the person answered, from now on.
  if (planned.build.remember) {
    for (const name of names) await rememberBuild(io.configFolder, { projectId, app: name }, planned.build.choice.location);
  }

  const accessed = shown.saved(await linkAfterDeploy(settled, shown));

  // A first production deploy from a folder whose remote is on github.com offers CI: at a terminal (never with --yes) its questions asked before the Plan, a notice off a terminal.
  const saysCiOffer = link === null && plan.stage.kind !== "preview" && !invocation.interactive && (await ciOffered(invocation, root));
  const asksCi = inFlow.ci !== undefined;
  // A person who said no to keeping the details out of a public repository isn't told of it again by CI's setup.
  const ciAnswers = inFlow.ci == null ? null : { ...inFlow.ci, ...(shown.keepsDetails === false && { publicSaid: true }) };

  // The GitHub login's OK given up front, kept once the production question is answered yes.
  if (ciAnswers?.okGiven === true && ciAnswers.github !== null) await rememberGithubOk(invocation, ciAnswers.github);

  // A deploy of the Project may have started while this one planned or asked: nothing is written then.
  const started = await runningDeploy(io, projectId);

  if (started !== null) throw inProgress(started, "deploy");

  // Each value the Plan took from Azure, written into azine.json now the Plan is confirmed, before the apply.
  // A new azine.json made on a machine whose telemetry is off says so, for the teammates who clone it; nothing else writes the key.
  const linked = { ...withTakenValues(accessed, plan), ...(link === null && (await machineTelemetryOff(io.configFolder)) && { telemetry: false }) };
  // A copy, or a new Project where another's local file was lost, is this folder's alone: in a git worktree it never becomes the main checkout's.
  const apart = link === null && (isCopy(settled.template) || (await hadAnother(root, io)));
  const { toCommit: linkFiles, notices: linkSaid } = await writeLink(root, linked, io, { apart });
  const toCommit = new Set(linkFiles);

  if (link === null && settled.template !== null) await forgetMintedCopy(io.configFolder, projectId);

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

  if (saysCiOffer) notices.push(ciOfferNotice);

  // A first deploy's local file is new, and nowhere else.
  const newLocal = link === null && linked.template === true ? newLocalFile(apart && (await inMainCheckout(root, io.env)) !== null) : null;

  // What the Link's writes had to say, each once: the first, and those of a refused tag's answers. A new local file that changes again is still nobody else's.
  const sayLink = (said: readonly LinkNotice[]) => {
    notices.push(...said.filter((notice) => !(newLocal !== null && notice.kind === "local-file-changed") && !notices.some((other) => other.kind === notice.kind)));

    if (notices.length > 0) outcome.notices = notices;
  };

  sayLink(linkSaid);

  if (newLocal !== null) {
    notices.push(newLocal);
    outcome.notices = notices;
  }

  // CI set up after the deploy changes the files once more: what to commit and to keep is said after it.
  const setsUpCi = asksCi && ciAnswers !== null;

  if (continues !== null) outcome.continues = continues;

  // The Apps azine.json keeps beside the new App a Target change made, listed in the result until `destroy --app` drops them.
  const movedApps = linked.apps.flatMap((entry) => (entry.movedTo === undefined ? [] : [{ name: entry.name, path: entry.path, route: routeSummary(savedRouteOf(entry)), movedTo: entry.movedTo }]));
  // The checklist's rows: what is still to be made or changed.
  const stepsOf = (left: Plan, made: ReadonlySet<string>) => projectSteps({ ...left, items: left.items.map((entry) => (made.has(entry.id) ? { ...entry, action: "keep", symbol: "=" } : entry)) }, apps.map((entry) => entry.detected), invocation.cloud);
  const environmentItem = plan.items.find((entry) => entry.kind === "environment");
  // The jobs on a trigger set in Azure this deploy creates: its finish says where their trigger is set.
  const triggers = triggersMade(plan.items, detected.app, (id) => portalLink(invocation.cloud, id)).map((made) => ({ ...made, name: plain(made.name) }));

  // What this deploy is and what its Plan makes and removes, for its event, however it ends.
  io.telemetry?.(deployFactOf({ firstDeploy: link === null, plan, routes: apps.map((entry) => entry.detected.route).map((route) => ({ framework: route.framework.slug, target: route.target })), build: planned.build.choice.location, login: login.source }));
  io.telemetry?.({ kind: "resources", change: "created", counts: createdCounts(plan) });
  io.telemetry?.({ kind: "resources", change: "removed", counts: deletedCounts(plan) });

  // What a run without a terminal says to commit. Nothing in CI when azine.json came with the commit: the Project is found already, and nobody commits from a runner.
  const toldToCommit = (): string | null => {
    if (link !== null && inCiMode(io.env)) return null;

    if (linked.template === true) return toCommit.size > 0 ? commitWords([...toCommit], true, "") : null;

    return commitWords(toCommit.size === 0 ? [linkFileName] : [...toCommit], false, plan.stage.kind === "preview" ? plain(plan.resourceGroup) : "this Project");
  };

  let finished = false;

  // The deploy exists from here on: it has an ID and its own log, and a background driver runs it. One that goes on after a refused tag is a run of its own, for what is left.
  const run = (going: Going, made: Set<string>) => {
    const steps = stepsOf(going.plan, made);

    return runInDriver(invocation, {
      operation: "deploy",
      succeeded: (ending) => (ending.kind === "done" ? ending.result : null),
      projectId,
      app: names.join(", "),
      stage: plan.stage,
      log,
      steps,
      continues: going.made.length === 0 ? continues : null,
      login,
      made: (id) => made.add(id),
      goesOn: (error) => refusedTags.settles(error, going),
      handover: (deployId, handedLogin) => ({
        deployId,
        cloud: stringValue(values, "cloud") ?? null,
        firstDeploy: link === null,
        naming: namingOf(linked),
        plan: going.plan,
        choices: going.choices,
        login: handedLogin,
        outcome: { ...outcome, plan: planSummary(going.plan) },
        ...(going.made.length > 0 && { made: going.made }),
        root,
        apps: apps.map((entry) => ({
          name: entry.detected.app,
          path: entry.detected.path ?? ".",
          ...(entry.plan.containerApp !== undefined && { containerApp: entry.plan.containerApp }),
          ...(entry.plan.imageTag !== undefined && { imageTag: entry.plan.imageTag }),
          ...(entry.plan.port !== undefined && { port: entry.plan.port }),
          ...(entry.plan.keepsKeys !== undefined && { keepsKeys: entry.plan.keepsKeys }),
          ...(entry.plan.job !== undefined && { job: entry.plan.job }),
          ...(entry.imageFrom !== undefined && { imageFrom: entry.imageFrom }),
          detected: detectedSummary(entry.detected),
          route: routeSummary(entry.detected.route),
          // The values reach the driver over its stdin, like a secret, and nowhere else.
          ...(entry.envKeys.length > 0 && { env: entry.envKeys.map(({ name, value }) => ({ name, value })) }),
          ...(entry.held.length > 0 && { held: entry.held.flatMap(({ name, value, place }) => (place.scope === "preview" || place.scope === "development" ? [{ name, value, scope: place.scope }] : [])) }),
          access: access.get(entry.detected.app) ?? "public",
          ...sizingOf(settled.listed, entry.detected.app),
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
        (plan.stage.kind === "preview" ? printFinishPreview : apps.length > 1 ? printFinishApps : printFinish)(io, { result, elapsedMs, toCommit: setsUpCi ? [] : [...toCommit], template: linked.template === true, log: finish.log, links: finish.links, cloud: invocation.cloud, logins: loginLines(access, plan), jobs: Object.fromEntries(apps.flatMap((entry) => (entry.plan.job === undefined ? [] : [[entry.detected.app, jobWhen(entry.plan.job)]]))), triggers, leftOut: planned.leftOut });
        printFinishNotices(io, result, setsUpCi ? ["local-file-keep"] : []);
        finished = true;
      },
      // One App of several failed: the error, then what became of each App.
      ...(apps.length > 1 && { failedAtTerminal: (error: AzineError, elapsedMs: number, finish: FailedContext) => printPartialApps(io, { error, elapsedMs, log: finish.log, links: finish.links, answered: finish.answered }) }),
      // CI's job log: the Drift warnings of what the failed deploy sent, before its error; `--json` has them in the error's details.
      // And of several Apps, what was done for each, as the error is of the first that failed.
      failedOffTerminal: (error, { done }) => {
        if (invocation.json) return;

        const lines = failedDriftLines(error);
        const ended = z.array(appResult).safeParse(error.details?.["apps"]);

        if (lines.length > 0) io.stdout(`${lines.join("\n")}\n`);

        if (ended.success) io.stdout(partialText(plan, apps, ended.data, done));
      },
      finishOffTerminal: async (result, finish) => {
        const { comment } = settled;
        const shown = comment === undefined || comment === null ? result : plan.stage.kind === "preview" ? await comment.deployed(result) : await comment.production(result);

        if (plan.stage.kind === "preview") await writePreviewOutput(io, result);

        if (invocation.json) printJson(io, "deploy", shown);
        else io.stdout(deployText({ plan, apps, result: shown, done: finish.done, log: finish.log, commit: toldToCommit(), triggers, cloud: invocation.cloud }));
      },
    });
  };

  let going: Going = { plan, choices, made: [] };
  let exitCode: number | void;

  for (;;) {
    // What Azure has made by the end of the run, the runs before it among them.
    const made = new Set(going.made);

    try {
      exitCode = await run(going, made);
      break;
    } catch (error) {
      if (!(error instanceof AzineError)) throw error;

      if (!refusedTags.settles(error, going)) throw failedSaying(invocation, error, linkNoticesIn(notices));

      const settledTag = await refusedTags.settle(error, going, { root, link: linked }, made);

      going = settledTag.going;

      for (const file of settledTag.toCommit) toCommit.add(file);

      sayLink(settledTag.notices);
    }
  }

  // Failed or stopped at a terminal, after its error: the files changed all the same.
  if (!finished && invocation.interactive) printLinkNotices(invocation, linkNoticesIn(notices));

  // CI after the deploy's outcome: the rows its Plan showed, with the deploy's login.
  if (finished && asksCi) {
    const said = [...linkNoticesIn(notices).map((notice) => notice.kind), ...(newLocal === null ? [] : ["local-file-changed"])];
    const end: DeployEnd = { toCommit: [...toCommit], commit: commitWords([...toCommit], linked.template === true, "this Project"), keep: newLocal, said };

    return finishCiOffer(invocation, ciAnswers, end, inFlow.ciSection === undefined ? undefined : { login, shown: inFlow.ciSection.items });
  }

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
    const madeNow = ownRow === undefined ? madeBefore : ownRow.action === "delete" ? undefined : ownRow.clientId;
    // Recorded as azine's by a login that couldn't read Entra ID, and given after all.
    const ownMade = madeNow === (own ?? entry.appRegistration) ? undefined : madeNow;
    const kept = { ...rest, ...(own !== undefined && { appRegistration: own }), ...(ownMade !== undefined && { madeAppRegistration: ownMade }) };

    return wanted === "public" ? kept : { ...kept, access: wanted };
  });

  const { madeAppRegistration: _made, ...project } = link;

  return { ...project, apps, ...(brought !== undefined && { appRegistration: brought }), ...(made !== undefined && made !== brought && { madeAppRegistration: made }) };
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

/** What a failed deploy's details hold of its Drift: `drift[]` always, the `drift-ci` notice in CI. */
const failedDrift = z.object({ drift: z.array(deployDrift), notices: z.array(deployNotice).optional() });

/** CI's `::warning` annotations for a failed deploy: those of the success, for what it sent; none without the `drift-ci` notice. */
function failedDriftLines(error: AzineError): string[] {
  const read = failedDrift.safeParse(error.details);

  if (!read.success || read.data.notices?.some((notice) => notice.kind === "drift-ci") !== true) return [];

  return driftAnnotations(read.data.drift);
}

/** A failed deploy's error with what its writes of the Link had to say, as the files changed all the same: in `--json`'s details, or printed before it. */
function failedSaying(invocation: Invocation, error: AzineError, notices: readonly LinkNotice[]): AzineError {
  if (notices.length === 0) return error;

  if (!invocation.json) {
    printLinkNotices(invocation, notices);

    return error;
  }

  const others = z.object({ notices: z.array(deployNotice) }).safeParse(error.details).data?.notices ?? [];

  return rebuilt(error, error.code, error.message, { retryable: error.retryable, details: { ...error.details, notices: [...others, ...notices] }, cause: error });
}
