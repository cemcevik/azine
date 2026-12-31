// A deploy's Plan and outcome as text, for a run without a terminal: CI's
// job log, or an agent without `--json`. Of several Apps, each line that is
// about one starts with its name.

import { plain, portalLink, targetNamed } from "@azine/engine";

import { internalWords } from "./app-address.ts";
import { buildLocationLabels } from "./build/choice.ts";
import { driftAnnotations } from "./deploy-drift.ts";
import { oneAppEnd, partialEnd, severalAppsEnd, workedOn } from "./deploy-end-lines.ts";
import { dockerVersion } from "./deploy-screens.tsx";
import { planReason } from "./drift-words.ts";
import { kindColumn, triggerLines } from "./tui/kinds.ts";

import type { PlannedApp } from "./deploy-read-plan.ts";
import type { DetectedBuild } from "./deploy-screens.tsx";
import type { AppDone, AppResult, DeployResult } from "./deploy-state.ts";
import type { TriggerMade } from "./tui/kinds.ts";
import type { Plan, Portal } from "@azine/engine";

/** An App as the deploy planned it: what was detected, and whose image it runs in place of one of its own. */
type TextApp = Pick<PlannedApp, "detected" | "imageFrom">;

/** What the text is made of. `done`: what each App of several was left with, by its name. `commit`: what to commit and why; null for nothing. */
export type DeployText = { plan: Plan; apps: readonly TextApp[]; result: DeployResult; done: ReadonlyMap<string, AppDone>; log: string; commit: string | null; triggers: readonly TriggerMade[]; cloud: Portal };

/** The App whose image `app` runs, when that App is of the same Project. */
function imageOwner({ imageFrom }: TextApp): string | null {
  return imageFrom !== undefined && "app" in imageFrom ? imageFrom.app : null;
}

/** `Detected <app> · <how it is built> · hosted on <Target> · <why>`. */
function detectedLine(app: TextApp): string {
  const { detected } = app;
  const { recipe, route } = detected;
  const hosted = `hosted on ${targetNamed(route.target).label} · ${route.framework.reason}`;
  const owner = imageOwner(app);

  if (owner !== null) return `Detected ${detected.app} · runs ${owner}'s image · hosted on ${targetNamed(route.target).label}`;

  // A Function App: its code is uploaded and built on Azure, or built with its workspace first.
  if (!targetNamed(route.target).runsImage) {
    const how = isPrebuilt(detected) ? `built with its workspace ${buildLocationLabels[detected.location ?? "local"].inLine}${detected.location === "remote" ? " $" : ""}` : "built on Azure";

    return `Detected ${detected.app} · ${how} · ${hosted}`;
  }

  const build = recipe.method === "dockerfile" ? recipe.notice : "built with Railpack";

  return `Detected ${detected.app} · ${build} · ${detected.location === "local" ? `docker ${dockerVersion(detected.docker) ?? ""}` : `builds ${buildLocationLabels.remote.inLine} $`} · ${hosted}`;
}

/** Whether a Function App is a workspace's package, built with its workspace and uploaded prebuilt. */
function isPrebuilt({ recipe }: DetectedBuild): boolean {
  return recipe.method === "azure" && recipe.prebuilt !== null;
}

/** What the deploy did for one App, a line each; `whose` starts them, `<app>: ` for one of several; `internal`: only the other Apps reach it. */
function doneLines(plan: Plan, app: TextApp, done: AppDone, { internal, whose }: { internal: boolean; whose: string }): string[] {
  const { detected } = app;
  const { image } = done;
  const revision = plain(done.revision ?? "");

  if (image === null) {
    return [
      `✓ ${whose}code ${isPrebuilt(detected) ? "uploaded prebuilt with its dependencies" : "uploaded and built on Azure"} · deployment ${revision}`,
      `✓ ${whose}functions listed · URL answers · HTTP ${done.httpStatus ?? ""}`,
    ];
  }

  const digest = image.digest === null ? "" : ` · image ${image.digest}`;
  const imported = plan.items.some((entry) => entry.kind === "registry" && entry.private === true);
  // Not built: in a private registry, an image a revision ran (staging is never trusted for reuse), whatever digest it is pinned by; elsewhere, one with no digest.
  const imageDone = image.built ? (imported ? "pushed to staging and imported" : "pushed") : imported || image.digest === null ? "already running, build skipped" : "already pushed, build skipped";
  const owner = whose === "" ? null : imageOwner(app);
  const imageLine = `✓ ${whose}${owner === null ? `image ${imageDone}` : `runs ${plain(owner)}'s image`} · ${image.reference}`;

  // A job: made to run its new image, with no revision or URL.
  if (done.revision === null) return [imageLine, `✓ job ${plain(done.app)} made${digest}`];

  return [
    imageLine,
    `✓ ${whose}revision ${revision} healthy${digest}`,
    internal
      ? `○ ${whose}no public address, so azine sent it no request`
      : done.httpStatus === null
        ? `○ ${whose}URL not checked: the Environment is private, reachable only inside its virtual network`
        : `✓ ${whose}URL answers · HTTP ${done.httpStatus}`,
  ];
}

/** The lines of each App this deploy changed, in the deploy's order; none for one it left as it was. */
function changedLines(plan: Plan, apps: readonly TextApp[], results: readonly AppResult[], done: ReadonlyMap<string, AppDone>): string[] {
  return apps.flatMap((app) => {
    const { app: name } = app.detected;
    const own = done.get(name);
    const ended = results.find((entry) => entry.name === name);

    return own === undefined || ended?.outcome !== "deployed" ? [] : doneLines(plan, app, own, { internal: internalWords(ended) !== null, whose: `${plain(name)}: ` });
  });
}

/** Each notice of `result` as a `!` line, but `azine-version`, which stands above the deploy already; `drift-ci` as CI's `::warning` annotations, one per field, which GitHub shows on the run's summary. */
function noticeLines(result: DeployResult): string[] {
  return (result.notices ?? []).filter((notice) => notice.kind !== "azine-version").flatMap((notice) => (notice.kind === "drift-ci" ? driftAnnotations(result.drift ?? []) : [`! ${notice.message}`]));
}

/** The Plan and its outcome as a person reads them where there is no terminal. */
export function deployText({ plan, apps, result, done, log, commit, triggers, cloud }: DeployText): string {
  const notes = (entry: Plan["items"][number]) => [...(entry.ownership === null || entry.ownership === "owned" ? [] : [entry.ownership]), ...(entry.reason === undefined ? [] : [planReason(entry) ?? entry.reason])];
  const rows = plan.items.map((entry) => `  ${entry.symbol} ${kindColumn(entry.kind)}${[entry.name, ...(entry.addressRange === undefined ? [] : [entry.addressRange]), ...notes(entry)].join(" · ")}`);
  const results = workedOn(result.apps ?? []);
  const [first] = apps;
  // The only App's address is the result's own, as its revision and image are.
  const only = { name: result.app.name, url: result.url, internalUrl: results.find((app) => app.name === result.app.name)?.internalUrl ?? null };

  const outcome =
    apps.length === 1 && first !== undefined
      ? { lines: doneLines(plan, first, { app: only.name, revision: result.revision, httpStatus: result.httpStatus, image: result.image }, { internal: internalWords(only) !== null, whose: "" }), end: [oneAppEnd(plan.stage, only)], portal: portalLink(cloud, result.app.id) }
      : { lines: changedLines(plan, apps, results, done), end: severalAppsEnd(plan.stage, results), portal: result.portal.resourceGroup };

  return [
    ...apps.map(detectedLine),
    ...rows,
    ...noticeLines(result),
    `✓ infrastructure ready in ${plan.resourceGroup} · ${plan.region.value}`,
    ...outcome.lines,
    ...outcome.end,
    `  portal: ${outcome.portal}`,
    ...(commit === null ? [] : [`  commit ${commit}`]),
    `  log: ${log}`,
    // Where the trigger of each job this deploy created on a trigger set in Azure is set, with its portal link.
    ...triggerLines(triggers),
    "",
  ].join("\n");
}

/** What a deploy of several Apps that one failed did all the same, printed before its error: the lines of each App deployed, then every App with its address or why it has none. */
export function partialText(plan: Plan, apps: readonly TextApp[], results: readonly AppResult[], done: ReadonlyMap<string, AppDone>): string {
  return [...changedLines(plan, apps, results, done), ...partialEnd(plan.stage, results), ""].join("\n");
}
