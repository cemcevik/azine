import { useEffect, useState } from "react";

import { appPlan, appSteps, approvalStepId, armRetryReasons, functionSteps, isAssignmentKind, isLoginGrant, portalLink, pullWaitEvent, registryName, targetNamed, nameOf } from "@azine/engine";
import { Box, Text, useInput, useWindowSize } from "ink";
import { z } from "zod";

import { outputText } from "./build/steps.ts";
import { sizeOf } from "./tui/count.ts";
import { cut, linesOf } from "./tui/fit.ts";
import { lineLines, roomFor, RowsInView, textLines } from "./tui/in-view.tsx";
import { columnsNow, Dim, Fact, Line, Styled, WholeRow, ask, frames, lastColumnFrom, printHeld, printLines } from "./tui/look.tsx";
import { hyperlink } from "./tui/links.ts";
import { internalWords } from "./app-address.ts";
import { plain, plural } from "@azine/engine";
import { filesNamed } from "./link-notices.ts";
import { grantedOn, jobWhen, newRegistryName, planLabels, pullDetail, rowLabel, rowLabels, triggerLines } from "./tui/kinds.ts";
import { noValueWords } from "./deploy-env-values.tsx";
import { ago, duration, runLength } from "./tui/time.ts";

import type { HostClock, Io } from "./cli.ts";
import type { LogEntry } from "./deploy-log.ts";
import { buildToolsDetail, grantWaitLine, grantWaitOf } from "./deploy-screens.tsx";
import { oneAppEnd, partialEnd, severalAppsEnd, workedOn } from "./deploy-end-lines.ts";
import { appResult } from "./deploy-state.ts";
import { commitTaken } from "./deploy-drift.ts";
import { planReason } from "./drift-words.ts";
import { approvalLabel, approvalLeft } from "./sign-in-approval.ts";

import type { SubState } from "./build/steps.ts";
import type { DetectedBuild } from "./deploy-screens.tsx";
import type { FunctionsRecipe } from "./build/detect.ts";
import type { Hue } from "./tui/look.tsx";
import type { TriggerMade } from "./tui/kinds.ts";
import type { AppResult, DeployNotice, DeployResult, DeploySummary, DestroyResult, Step } from "./deploy-state.ts";
import type { ArmRetryReason, AzineError, Plan, PlanItem, Portal, ResourceKind } from "@azine/engine";
import type { ReactNode } from "react";

// What a person watches once the deploy runs: one row per step with its elapsed
// time only, never an estimate, then the finish block once the URL
// answers. The rows follow the deploy log's entries, the same ones `azine
// status` reads.

/** The engine's progress IDs of the steps that aren't a Plan item. */
const imageStep = "image";
const healthStep = "health";
const urlStep = "url";

/**
 * The checklist's rows for a Plan of several Apps, deployed one after
 * another: the first App's rows with what the
 * Apps share, then each other App's own. One App: `progressSteps`.
 */
export function projectSteps(plan: Plan, apps: DetectedBuild[], cloud: Portal): Step[] {
  const [first] = apps;

  if (first === undefined) return [];

  if (apps.length === 1) return progressSteps(plan, first, cloud);

  // Each App after the first finds made what the Apps before it made of what they share (a Function App makes no Environment).
  return apps.flatMap((detected, index) => progressSteps(appPlan(plan, detected.app, apps.slice(0, index).map((earlier) => earlier.app)), detected, cloud, true));
}

/** A workspace Function App's build (`prebuild`, or `prebuild:<app>`), whose output and sub-steps show under it as an image's do. */
const prebuildStep = "prebuild";

/** Whether a step is an App's build (`image`, or `image:<app>` for one App of several; a workspace Function App's `prebuild`). */
function isImageStep(id: string): boolean {
  return [imageStep, prebuildStep].some((kind) => id === kind || id.startsWith(`${kind}:`));
}

/** What each kind's row waits for, nearest first: the first of these the deploy has a row for. */
const before: Record<ResourceKind | "image" | "approval" | "health" | "url", (ResourceKind | "image" | "approval" | "health")[]> = {
  provider: [],
  "resource-group": ["provider"],
  "preview-group": ["resource-group", "provider"],
  "virtual-network": ["resource-group", "provider"],
  subnet: ["virtual-network", "resource-group", "provider"],
  "log-analytics": ["subnet", "virtual-network", "resource-group", "provider"],
  environment: ["log-analytics", "subnet", "virtual-network", "resource-group", "provider"],
  registry: ["log-analytics", "resource-group", "provider"],
  "staging-registry": ["registry", "log-analytics", "resource-group", "provider"],
  // The VNet's door runs alongside staging, the build and the import: the endpoint needs the registry, the link its zone and the VNet.
  "private-endpoint": ["registry", "subnet", "virtual-network", "resource-group", "provider"],
  "dns-zone": ["resource-group", "provider"],
  "dns-zone-link": ["dns-zone", "virtual-network", "resource-group", "provider"],
  identity: ["staging-registry", "registry", "log-analytics", "resource-group", "provider"],
  "pull-grant": ["identity", "registry", "log-analytics", "resource-group", "provider"],
  // The login's rights where it pushes, after the registry or staging registry they sit on.
  "push-grant": ["staging-registry", "registry", "log-analytics", "resource-group", "provider"],
  "list-grant": ["push-grant", "staging-registry", "registry", "log-analytics", "resource-group", "provider"],
  reader: ["pull-grant", "identity", "registry", "log-analytics", "resource-group", "provider"],
  // The holder Environment of a Project whose Apps all run on Functions, in the Preview group.
  "holder-environment": ["preview-group", "resource-group", "provider"],
  // The env holder is written once the Environment it runs in is there.
  "env-holder": ["environment", "holder-environment", "preview-group", "resource-group", "provider"],
  "build-tools": ["list-grant", "push-grant", "reader", "pull-grant", "identity", "staging-registry", "registry", "log-analytics", "resource-group", "provider"],
  image: ["build-tools", "list-grant", "push-grant", "reader", "pull-grant", "identity", "registry", "log-analytics", "resource-group", "provider"],
  "container-app": ["environment", "image"],
  job: ["environment", "image"],
  // A Function App's own rows go one after another (functionsSteps): none waits on a Container App's.
  "storage-account": ["identity", "resource-group", "provider"],
  "functions-plan": ["storage-account", "identity", "resource-group", "provider"],
  "function-app": ["functions-plan", "storage-account", "identity", "resource-group", "provider"],
  approval: ["container-app", "environment", "image"],
  health: ["approval", "container-app", "environment", "image"],
  url: ["health"],
};

function itemDetail(plan: Plan, item: PlanItem): string {
  const named = (kind: ResourceKind) => plan.items.find((entry) => entry.kind === kind)?.name ?? "";

  if (item.action === "delete") return `delete ${item.name}`;

  const newRegistry = newRegistryName(item);

  const name =
    item.kind === "provider"
      ? `${item.name} · one-time`
      : newRegistry !== null
        ? newRegistry
        : item.kind === "pull-grant"
          ? pullDetail(item, named("identity"), named("registry"))
          : isLoginGrant(item.kind)
            ? `${item.name} for your login on ${grantedOn(item.id)}`
          : item.kind === "reader"
            ? `access to ${named("environment")} for ${named("identity")}`
            : (item.kind === "virtual-network" || item.kind === "subnet") && item.addressRange !== undefined
              ? `${item.name} · ${item.addressRange}`
              : item.job !== undefined
                ? `${item.name} · ${jobWhen(item.job)}`
                : item.name;

  if (item.reason === undefined) return name;

  return item.reason === "failed" && item.retag === undefined ? `${name} · failed before, sent again` : `${name} · ${planReason(item) ?? item.reason}`;
}

/**
 * The checklist's rows for a Plan: every item it changes, the build and
 * push, the health check and the URL check, in the order a person reads
 * them, the Environment after the build it runs alongside.
 */
function progressSteps(plan: Plan, detected: DetectedBuild, cloud: Portal, several = false): Step[] {
  if (detected.recipe.method === "azure") return functionsSteps(plan, detected, detected.recipe, cloud, several);

  const changing = plan.items.filter((item) => item.action !== "keep");
  // One App of several: its build, health and URL rows are its own, and say whose they are.
  const ids = several ? appSteps(detected.app) : { image: imageStep, approval: approvalStepId, health: healthStep, url: urlStep };
  const whose = several ? `${plain(detected.app)} · ` : "";
  const rows: { key: ResourceKind | "image" | "approval" | "health" | "url"; step: Omit<Step, "waitsFor"> }[] = [];

  const add = (kinds: ResourceKind[], deletes: boolean) => {
    for (const item of changing.filter((entry) => kinds.includes(entry.kind) && (entry.action === "delete") === deletes)) {
      const linked = item.kind !== "provider" && !isAssignmentKind(item.kind) && item.action !== "delete";
      // A new Environment (or one sent whole again) takes minutes.
      const slow = item.kind === "environment" && (item.action === "create" || item.reason === "failed");
      const step: Omit<Step, "waitsFor"> = { id: item.id, label: item.action === "delete" ? `Delete ${rowLabel(item).toLowerCase()}` : rowLabel(item), detail: plain(itemDetail(plan, item)), slow, tail: false };

      rows.push({ key: item.kind, step: linked ? { ...step, link: portalLink(cloud, item.id) } : step });
    }
  };

  add(["provider", "resource-group", "virtual-network", "subnet", "log-analytics", "registry", "staging-registry", "private-endpoint", "dns-zone", "dns-zone-link", "identity", "pull-grant", "push-grant", "list-grant", "reader"], false);
  // A private registry's image goes to its staging registry, then Azure imports it.
  const imports = plan.items.some((entry) => entry.kind === "registry" && entry.private === true);

  // A build in Azure copies its tools into the registry first.
  for (const tools of changing.filter((entry) => entry.kind === "build-tools")) {
    rows.push({ key: "build-tools", step: { id: tools.id, label: rowLabels["build-tools"], detail: buildToolsDetail(tools, "copying"), doneDetail: buildToolsDetail(tools, "copied"), slow: false, tail: false } });
  }

  const method = `${detected.recipe.method === "dockerfile" ? "Dockerfile" : "Railpack"} · linux/amd64`;

  rows.push({
    key: "image",
    step:
      detected.location === "remote"
        ? { id: ids.image, label: "Build in Azure $", detail: `${whose}${method}`, slow: false, tail: true, whose }
        : { id: ids.image, label: imports ? "Build, push, import" : "Build and push", detail: `${whose}${method}`, slow: false, tail: true },
  });
  add(["environment"], false);
  add(["container-app", "job", "environment", "reader", "pull-grant", "identity", "staging-registry", "registry", "log-analytics", "virtual-network", "resource-group"], true);
  add(["container-app", "job"], false);

  // A job serves nothing: no revision to wait for, no URL to ask.
  if (!plan.items.some((entry) => entry.kind === "job" && entry.action !== "delete")) {
    rows.push(...approvalSteps(plan, detected.app, ids.approval, whose).map((step) => ({ key: "approval" as const, step })));
    rows.push({ key: "health", step: { id: ids.health, label: "Health check", detail: `${whose}new revision provisioned and healthy`, slow: false, tail: false } });

    // An App with no public address can't be asked from here: no row says it answered.
    if (!plan.items.some((entry) => entry.internal === true)) rows.push({ key: "url", step: { id: ids.url, label: "URL answers", detail: `${whose}GET / answers below HTTP 500`, slow: false, tail: false } });
  }

  return rows.map(({ key, step }) => {
    const earlier = before[key].map((kind) => rows.findLast((row) => row.key === kind)).find((row) => row !== undefined);

    return earlier === undefined ? step : { ...step, waitsFor: earlier.step.label };
  });
}

/** The row of the approval this deploy gives `app`'s sign-in for the tenant, once, with the first App on its registration; none where the Plan gives none. */
function approvalSteps(plan: Plan, app: string, id: string, whose: string): Omit<Step, "waitsFor">[] {
  return (plan.registrations ?? []).flatMap(({ approval, apps, tenant }) => (approval?.action === "grant" && apps[0] === app ? [{ id, label: approvalLabel, detail: `${whose}for all of ${plain(tenant.name)}`, slow: false, tail: false, whose }] : []));
}

/** What the build on Azure runs, as its row names it: `npm run build` only when `package.json` has a build script; another package manager's lockfile named as not used. */
function functionsBuildLine(recipe: FunctionsRecipe): string {
  return `on Azure · npm install${recipe.buildScript ? ", npm run build" : ""}${recipe.otherLockfile === null ? "" : ` · ${recipe.otherLockfile} not used, versions from package.json`}`;
}

/**
 * A Function App's checklist: each resource its Plan
 * changes, one after another, then its code's upload, its build on Azure
 * and the wait for its functions, each naming the App; a Preview's rows
 * name its Function App, and its timers turned off after it started.
 */
function functionsSteps(plan: Plan, detected: DetectedBuild, recipe: FunctionsRecipe, cloud: Portal, several: boolean): Step[] {
  const ids = functionSteps(several ? detected.app : undefined);
  const { stage } = plan;
  const own = plan.items.find((item) => item.kind === "function-app" && item.app === detected.app);
  const app = plain(stage.kind === "preview" ? (own?.name ?? detected.app) : detected.app);
  // Built in Azure, the registry the build runs in and its tools come before the build, after the group; the Preview group,
  // the holder Environment and the env holder right after the group, as the apply writes them.
  const beforeBuild: ResourceKind[] = ["provider", "resource-group", "preview-group", "holder-environment", "env-holder", "registry", "staging-registry", "build-tools"];
  const order: ResourceKind[] = [...beforeBuild, "identity", "storage-account", "functions-plan", "function-app"];
  const changing = plan.items.filter((item) => item.action !== "keep" && order.includes(item.kind)).toSorted((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  const inAzure = recipe.prebuilt !== null && detected.location === "remote";

  // A workspace's package is built on this machine first, before anything is sent to Azure; in Azure once the registry it runs in is made,
  // its row then as a Container App's image built there: `Build in Azure $`, the run's ID added once queued; no platform
  // there, where the image only carries the folder out, so the run's ID fits a 100-column terminal.
  const prebuild: Omit<Step, "waitsFor">[] =
    recipe.prebuilt === null
      ? []
      : [
          inAzure
            ? { id: ids.prebuild, label: "Build in Azure $", detail: `${app}  Railpack · with its ${recipe.prebuilt.manager} workspace`, slow: false, tail: true, whose: `${app}  ` }
            : { id: ids.prebuild, label: "Building", doneLabel: "Built", detail: `${app}  Railpack · linux/amd64 · with its ${recipe.prebuilt.manager} workspace`, slow: false, tail: true },
        ];

  const resourceRow = (item: PlanItem): Omit<Step, "waitsFor"> => {
    if (item.kind === "build-tools") return { id: item.id, label: rowLabels["build-tools"], detail: buildToolsDetail(item, "copying"), doneDetail: buildToolsDetail(item, "copied"), slow: false, tail: false };

    const step = { id: item.id, label: rowLabel(item), detail: plain(itemDetail(plan, item)), slow: false, tail: false };

    return item.kind === "provider" ? step : { ...step, link: portalLink(cloud, item.id) };
  };

  const rows: Omit<Step, "waitsFor">[] = [
    ...(inAzure ? [] : prebuild),
    ...changing.filter((item) => beforeBuild.includes(item.kind)).map(resourceRow),
    ...(inAzure ? prebuild : []),
    ...changing.filter((item) => !beforeBuild.includes(item.kind)).map(resourceRow),
    ...approvalSteps(plan, detected.app, ids.approval, several ? `${app} · ` : ""),
    { id: ids.upload, label: "Uploading", doneLabel: "Uploaded", detail: app, slow: false, tail: false },
    // A workspace's package goes up built: Azure deploys it as it is.
    recipe.prebuilt === null
      ? { id: ids.build, label: "Building", doneLabel: "Built", detail: `${app}  ${functionsBuildLine(recipe)}`, slow: false, tail: false }
      : { id: ids.build, label: "Deploying", doneLabel: "Deployed", detail: `${app}  on Azure · prebuilt with its dependencies`, slow: false, tail: false },
    { id: ids.start, label: "Starting", doneLabel: "Started", detail: `${app}  waiting for its functions`, doneDetail: `${app}  functions listed, URL answers`, slow: false, tail: false },
    ...(stage.kind === "preview" ? [{ id: ids.timers, label: "Turning timers off", doneLabel: "Timers off", detail: `${app}  reading its functions`, slow: false, tail: false }] : []),
  ];

  return rows.map((step, index) => {
    const earlier = rows[index - 1];

    return earlier === undefined ? step : { ...step, waitsFor: earlier.label };
  });
}

type RowState = "waiting" | "running" | "done" | "failed" | "skipped" | "kept";

/**
 * A row's wait before its step tries again (the build tools' copy through a
 * rate limit; a Function App's upload through Azure's passing storage
 * failure): what it waits on, when it tries next, and which
 * try that is of how many, when the step counts them.
 */
type RowWait = { text: string; until: number; tries?: { next: number; of: number } };

/**
 * How a stopped row ends: `ending` after its detail in place of `stopped`
 * (`cancelled in Azure`), or no ending and a `note` on a `│` line under it
 * (a refused cancel).
 */
type RowStop = { ending: string } | { note: string };

/** A row's state as the log tells it; `label` in place of its step's when the row says something else (`Purge failed`); `left` on one that is done with what it was for left to someone else (an approval an administrator has to give): its mark is `!`. */
type Row = { state: RowState; left?: true; startedAt?: number; endedAt?: number; label?: string; detail?: string; wait?: RowWait; stopped?: RowStop };

/** A sub-step of a build in Azure, as its `build.step` entries tell it. */
type SubRow = { step: string; label: string; detail: string; state: SubState; cached: boolean; startedAt?: number; endedAt?: number; excerpt?: string[] };

/** The deploy log's entries the checklist shows; anything else logged is left to the log. */
const shownEntry = z.discriminatedUnion("event", [
  z.object({ event: z.literal("step"), id: z.string(), state: z.enum(["pending", "running", "done", "failed"]) }),
  z.object({ event: z.literal("build.output"), line: z.string() }),
  z.object({ event: z.literal("build.skipped") }),
  z.object({ event: z.literal("build.run"), runId: z.string() }),
  z.object({ event: z.literal("build.waiting"), reason: z.literal("registry-lookup"), retryAt: z.string() }),
  z.object({ event: z.literal("build.cancelled"), runId: z.string() }),
  z.object({ event: z.literal("build.cancel-failed"), runId: z.string(), code: z.string().optional() }),
  z.object({ event: z.literal("build-tools.waiting"), id: z.string(), source: z.string(), reason: z.enum(["rate-limit", "failed"]), retryAt: z.string() }),
  z.object({ event: z.literal("build-tools.trying"), id: z.string() }),
  z.object({ event: z.literal("build.step"), step: z.string(), label: z.string(), detail: z.string(), state: z.enum(["waiting", "running", "done", "failed"]), cached: z.boolean().optional() }),
  z.object({ event: z.literal("build.excerpt"), step: z.string(), lines: z.string() }),
  z.object({ event: z.literal("health.ready"), revision: z.string() }),
  z.object({ event: z.literal("url.answered"), status: z.number() }),
  z.object({ event: z.literal("functions.uploaded"), step: z.string(), bytes: z.number() }),
  z.object({ event: z.literal("functions.upload-waiting"), step: z.string(), try: z.number(), of: z.number(), retryAt: z.string(), cause: z.enum(["storage", "service", "role", "subnet"]) }),
  z.object({ event: z.literal("functions.upload-trying"), step: z.string() }),
  z.object({ event: z.literal("functions.timers-off"), step: z.string(), functions: z.string() }),
  z.object({ event: z.literal("environment.waiting"), step: z.string(), try: z.number(), of: z.number(), retryAt: z.string() }),
  z.object({ event: z.literal("environment.trying"), step: z.string() }),
  z.object({ event: z.literal("arm.waiting"), resource: z.string(), reason: z.enum(armRetryReasons), status: z.number().optional(), azureCode: z.string().optional(), try: z.number().optional(), of: z.number().optional(), retryAt: z.string() }),
  z.object({ event: z.literal("arm.trying"), resource: z.string() }),
  // The engine's own schema for its waits to pull.
  ...pullWaitEvent.options,
  z.object({ event: z.literal("url.skipped"), environment: z.string() }),
  z.object({ event: z.literal("approval.refused"), app: z.string(), tenant: z.string() }),
  z.object({ event: z.literal("destroy.kept"), id: z.string(), reason: z.string() }),
  z.object({ event: z.literal("destroy.purge.failed-step"), id: z.string(), reason: z.string() }),
  z.object({ event: z.literal("entra.waiting"), since: z.string() }),
  z.object({ event: z.literal("entra.landed") }),
]);

/** The row a wait for Entra shows while it lasts: a row of its own. */
const entraWaitStep: Step = { id: "entra-wait", label: "Waiting for Entra", detail: "ownership can take a few minutes to apply", slow: false, tail: false };

/** What the deploy log has said so far, as the checklist shows it. */
export class Watched {
  readonly rows = new Map<string, Row>();
  /** Since when a write to a brought registration waits for its ownership to apply; null when nothing waits. */
  entraSince: number | null = null;
  /** The group the rights check waits at for a grant Azure hasn't applied yet (a driver's Plan again after a sleep), and since when; null when nothing waits. */
  grantWait: { group: string; since: number } | null = null;
  tail = "";
  /** Each build's latest output line, by its row: a failed App's stays under its row while the next App builds. */
  readonly tails = new Map<string, string>();
  /** The build in Azure's sub-steps, in the order they began. */
  readonly subs: SubRow[] = [];
  /** The build's latest output line as shown under a sub-step: BuildKit's prefixes dropped. */
  subTail = "";
  readonly #details = new Map<string, string>();
  /** Each row's `whose`, by its ID. */
  readonly #whose = new Map<string, string>();
  /** Each ARM request waiting to go again, by its resource: the row it shows under and the wait it put there. */
  readonly #armWaits = new Map<string, { id: string; wait: RowWait }>();
  /** The build, health and URL rows the log's entries without a step ID are for. */
  readonly #ids = { image: imageStep, health: healthStep, url: urlStep };

  constructor(steps: readonly Step[]) {
    for (const step of steps) {
      this.rows.set(step.id, { state: "waiting" });
      this.#details.set(step.id, step.detail);
      this.#whose.set(step.id, step.whose ?? "");
    }
  }

  take(logged: LogEntry): void {
    const grant = grantWaitOf(logged);

    // The driver's Plan again after a sleep waits for a grant: the waiting line while it lasts.
    if (grant !== undefined) {
      this.grantWait = grant === null ? null : { group: grant, since: Date.parse(logged.time) };

      return;
    }

    const parsed = shownEntry.safeParse(logged);

    if (!parsed.success) return;

    const entry = parsed.data;
    const at = Date.parse(logged.time);

    switch (entry.event) {
      case "entra.waiting":
        this.entraSince = Date.parse(entry.since);

        return;
      case "entra.landed":
        this.entraSince = null;

        return;
      case "step": {
        // The next step, or a failed one, ends any wait for Entra.
        if (entry.state !== "pending") this.entraSince = null;

        const found = this.rows.get(entry.id);

        if (found === undefined || entry.state === "pending") return;

        found.startedAt ??= at;

        if (entry.state === "running") this.#began(entry.id);

        // A skipped check stays skipped once its step is done.
        if (found.state !== "skipped") found.state = entry.state;

        if (entry.state !== "running") found.endedAt = at;

        return;
      }

      case "build.output":
        if (entry.line.trim() !== "") {
          this.tail = plain(entry.line);
          this.tails.set(this.#ids.image, this.tail);
        }

        this.subTail = plain(outputText(entry.line) ?? this.subTail);

        return;
      case "build.step": {
        // The next run's first sub-step ends a wait for the registry's name.
        delete this.rows.get(this.#ids.image)?.wait;

        let sub = this.subs.find((found) => found.step === entry.step);

        if (sub === undefined) {
          sub = { step: entry.step, label: plain(entry.label), detail: plain(entry.detail), state: entry.state, cached: false };
          this.subs.push(sub);
        }

        sub.label = plain(entry.label);
        sub.detail = plain(entry.detail);
        sub.state = entry.state;
        sub.cached = entry.cached === true;

        if (entry.state !== "waiting") sub.startedAt ??= at;

        if (entry.state === "done" || entry.state === "failed") sub.endedAt = at;

        return;
      }

      case "build.excerpt": {
        const sub = this.subs.find((found) => found.step === entry.step);

        if (sub !== undefined) sub.excerpt = entry.lines.split("\n").map((line) => plain(line));

        return;
      }

      case "build.skipped":
        this.#detail(this.#ids.image, "already pushed, build skipped");

        return;
      case "build.run":
        // The run's ID once Azure has queued it.
        this.#detail(this.#ids.image, `${this.#details.get(this.#ids.image) ?? ""} · run ${plain(entry.runId)}`);

        return;
      case "build.waiting": {
        // A run that failed because Azure can't look up the new registry's name yet runs again: the row says so and when, its sub-steps cleared for the next run's.
        const found = this.rows.get(this.#ids.image);

        if (found !== undefined) found.wait = { text: `${this.#whose.get(this.#ids.image) ?? ""}the registry's name is pending`, until: Date.parse(entry.retryAt) };

        this.subs.length = 0;
        this.tail = "";
        this.tails.delete(this.#ids.image);
        this.subTail = "";

        return;
      }

      case "build.cancelled":
      case "build.cancel-failed": {
        // A run azine stopped following: whether Azure took its cancel; a refused one says so under the row, naming a login without the cancel right.
        const found = this.rows.get(this.#ids.image);

        if (found !== undefined) {
          found.stopped =
            entry.event === "build.cancelled" ? { ending: "cancelled in Azure" } : { note: `may still run in Azure${entry.code === "REMOTE_BUILD_FORBIDDEN" ? " · your login can't cancel ACR Tasks runs" : ""}` };
        }

        return;
      }

      case "build-tools.waiting": {
        // A copy refused for now: the row says what it waits on and when it tries next.
        const found = this.rows.get(entry.id);
        const source = plain(entry.source);

        if (found !== undefined) found.wait = { text: entry.reason === "rate-limit" ? `waiting out ${source}'s rate limit` : `Azure couldn't copy from ${source}`, until: Date.parse(entry.retryAt) };

        return;
      }

      case "build-tools.trying": {
        const found = this.rows.get(entry.id);

        if (found !== undefined) delete found.wait;

        return;
      }

      case "health.ready":
        this.#detail(this.#ids.health, `revision ${plain(entry.revision)} healthy`);

        return;
      case "functions.uploaded":
        // A Function App's upload says how much went up.
        this.#detail(entry.step, `${this.#details.get(entry.step) ?? ""}  ${sizeOf(entry.bytes)}`);

        return;
      case "functions.timers-off": {
        // A Preview's timer functions, by name, as its row says them.
        const timers = entry.functions === "" ? [] : entry.functions.split(",");
        const said = timers.length === 0 ? "no timer functions" : `${timers.length} timer function${timers.length === 1 ? "" : "s"}: ${timers.map(plain).join(", ")}`;

        this.#detail(entry.step, `${(this.#details.get(entry.step) ?? "").split("  ")[0] ?? ""}  ${said}`);

        return;
      }

      case "functions.upload-waiting": {
        // Azure's storage or upload service refused the upload for now, the storage role this deploy gave isn't in effect yet, or the subnet this deploy joined can't reach the storage yet: the row keeps the App's name and says what didn't answer and that it waits for the next try.
        const found = this.rows.get(entry.step);
        const cause = { storage: "Azure's storage didn't answer", service: "Azure's upload service is busy", role: "its storage right is pending", subnet: "subnet can't reach storage yet" }[entry.cause];

        if (found !== undefined) found.wait = { text: `${this.#details.get(entry.step) ?? ""}  ${cause}`, until: Date.parse(entry.retryAt), tries: { next: entry.try, of: entry.of } };

        return;
      }

      case "environment.waiting": {
        // Container Apps can't see the subnet of the VNet this deploy just made: the row keeps the Environment's name and says so until the next try.
        const found = this.rows.get(entry.step);

        if (found !== undefined) found.wait = { text: `${this.#details.get(entry.step) ?? ""}  subnet not visible yet`, until: Date.parse(entry.retryAt), tries: { next: entry.try, of: entry.of } };

        return;
      }

      case "arm.waiting": {
        // Azure answered for now only (throttled, failing, busy) or the connection broke: the step's row keeps its name and says why until the request goes again. A request no running step is for (the Plan's reads) shows nothing.
        const id = this.#rowFor(entry.resource);
        const found = id === undefined ? undefined : this.rows.get(id);

        if (id === undefined || found === undefined) return;

        const wait: RowWait = { text: `${this.#details.get(id) ?? ""}  ${armWaitWords(entry)}`, until: Date.parse(entry.retryAt) };

        // A wait within a window (another operation, the App Service lock) has no count of tries.
        if (entry.try !== undefined && entry.of !== undefined) wait.tries = { next: entry.try, of: entry.of };

        found.wait = wait;
        this.#armWaits.set(entry.resource, { id, wait });

        return;
      }

      case "arm.trying": {
        const held = this.#armWaits.get(entry.resource);
        const found = held === undefined ? undefined : this.rows.get(held.id);

        this.#armWaits.delete(entry.resource);

        // Only the wait this request put there: another kind of wait on the row stays.
        if (found !== undefined && found.wait === held?.wait) delete found.wait;

        return;
      }

      case "pull.waiting": {
        // Azure can't pull the App's image yet: the identity's new pull right hasn't taken effect, or the registry's name doesn't resolve inside Azure yet. The row keeps the App's name and says which until the next try.
        const found = this.rows.get(entry.step);
        const cause = entry.cause === "pull-right" ? "its pull right is pending" : "the registry's name is pending";

        if (found !== undefined) found.wait = { text: `${this.#details.get(entry.step) ?? ""}  ${cause}`, until: Date.parse(entry.retryAt) };

        return;
      }

      case "pull.trying":
      case "functions.upload-trying":
      case "environment.trying": {
        const found = this.rows.get(entry.step);

        if (found !== undefined) delete found.wait;

        return;
      }

      case "url.answered":
        this.#detail(this.#ids.url, `HTTP ${entry.status}`);

        return;
      case "url.skipped": {
        const found = this.rows.get(this.#ids.url);

        if (found === undefined) return;

        found.state = "skipped";
        found.detail = `skipped: ${plain(entry.environment)} is private`;

        return;
      }

      case "approval.refused": {
        // Graph refused the login the approval: the deploy goes on, and the row says who has to give it.
        const id = [approvalStepId, appSteps(entry.app).approval].find((step) => this.rows.has(step));
        const found = id === undefined ? undefined : this.rows.get(id);

        if (id === undefined || found === undefined) return;

        found.left = true;
        found.detail = `${this.#whose.get(id) ?? ""}${approvalLeft(entry.tenant)}`;

        return;
      }

      case "destroy.kept": {
        // A destroy that found it still in use at its turn: the row says so, not what it waited for.
        const found = this.rows.get(entry.id);

        if (found === undefined) return;

        found.state = "kept";
        found.endedAt = at;
        found.detail = `kept · ${plain(entry.reason)}`;

        return;
      }

      case "destroy.purge.failed-step": {
        // A purge whose Job failed: `✗ Purge failed  <the Job's reason>`.
        const found = this.rows.get(entry.id);

        if (found === undefined) return;

        found.state = "failed";
        found.endedAt = at;
        found.label = "Purge failed";
        found.detail = plain(entry.reason);
      }
    }
  }

  /**
   * Which App's build, health and URL rows the log's next build, health and
   * URL entries are for: in a deploy of several Apps, one after another,
   * the last of each to start (`image:api`). A new build starts its
   * sub-steps afresh.
   */
  #began(id: string): void {
    const [kind] = id.split(":");

    if (isImageStep(id) && this.#ids.image !== id) {
      this.#ids.image = id;
      this.subs.length = 0;
      this.tail = "";
      this.subTail = "";
    } else if (kind === healthStep) this.#ids.health = id;
    else if (kind === urlStep) this.#ids.url = id;
  }

  /**
   * The running row an ARM request's wait shows under: the step whose
   * resource it is or is inside (the longest such ID, any case), else the
   * only step running; none when several run and none owns it.
   */
  #rowFor(resource: string): string | undefined {
    const path = (resource.split("?")[0] ?? resource).toLowerCase();
    const running = [...this.rows].flatMap(([id, row]) => (row.state === "running" ? [id] : []));
    const owning = running.filter((id) => path === id.toLowerCase() || path.startsWith(`${id.toLowerCase()}/`)).toSorted((one, other) => other.length - one.length);

    return owning[0] ?? (running.length === 1 ? running[0] : undefined);
  }

  #detail(id: string, detail: string): void {
    const found = this.rows.get(id);

    if (found !== undefined) found.detail = detail;
  }
}

/** The lines of a wait for a grant, as wide as the label and detail columns together. */
function grantWaitLines(group: string, labelWidth: number, columns: number | undefined): string[] {
  return linesOf(grantWaitLine(group), labelWidth + stepDetailWidth(labelWidth, columns));
}

/**
 * The row of a wait for a grant: the waiting line whole, the group never cut
 * as a row's detail would be, then how long it has waited, in the label and
 * detail columns together; a line longer than them goes on under it.
 */
function GrantWaitRow({ group, since, now, spinner, labelWidth, columns }: { group: string; since: number; now: number; spinner: string; labelWidth: number; columns: number | undefined }) {
  const detailWidth = stepDetailWidth(labelWidth, columns);
  const [first = "", ...rest] = grantWaitLines(group, labelWidth, columns);
  const under = " ".repeat(rowLead);

  return (
    <Box flexDirection="column">
      <Box>
        <Box width={rowTextWidth(labelWidth, detailWidth)}>
          <Text wrap="truncate">
            {"  "}
            <Styled hue="blue">{spinner}</Styled>
            {"  "}
            {first}
          </Text>
        </Box>
        <Styled hue="blue">{duration(now - since).padStart(timeWidth)}</Styled>
      </Box>
      {rest.map((line, index) => (
        <Text key={`${String(index)} ${line}`} wrap="truncate">
          {`${under}${line}`}
        </Text>
      ))}
    </Box>
  );
}

/** The index of the last step that has begun: the one a wait for Entra shows under. */
function lastBegun(steps: readonly Step[], watched: Watched): number {
  return steps.findLastIndex((step) => (watched.rows.get(step.id)?.state ?? "waiting") !== "waiting");
}

/** How wide a checklist row is at most, its label and detail together: a longer label leaves the detail less. */
const rowWidth = 74;

/** A terminal narrower than this shows a checklist row's label and time alone. */
const detailFrom = lastColumnFrom;

/** The columns before a row's label: `  ✓  `. */
const rowLead = 5;

/** The gap between a row's detail and its time. */
const rowGap = 2;

/** How wide a row's time is, right-aligned. */
const timeWidth = 8;

/** The columns around a row's label and detail: the lead before them, the gap and the time after, and one column spare. */
const rowFrame = rowLead + rowGap + timeWidth + 1;

/** How wide a row is up to its time: the lead, the label and the detail, and the gap when there is a detail. */
function rowTextWidth(labelWidth: number, detailWidth: number): number {
  return rowLead + labelWidth + detailWidth + (detailWidth > 0 ? rowGap : 0);
}

/** What starts a note line under a row: the bar under the row's icon. */
const noteLead = "       │ ";

/** How wide a note line under a row can be: to the terminal's last column, else unbounded. */
function noteWidth(columns: number | undefined): number {
  return columns === undefined ? Infinity : columns - noteLead.length;
}

/**
 * How wide a checklist's detail column is: what the terminal leaves after
 * the label and the time, at most `rowWidth` with the label; none below
 * `detailFrom` columns. Every row shares it, so label, detail and time each
 * start at the same column. Off a terminal (no columns),
 * as wide as it can be.
 */
function stepDetailWidth(labelWidth: number, columns: number | undefined): number {
  if (columns === undefined) return rowWidth - labelWidth;

  if (columns < detailFrom) return 0;

  return Math.max(0, Math.min(rowWidth - labelWidth, columns - rowFrame - labelWidth));
}

/** How wide a line under a row can be after `indent`: to the terminal's last column but one, else `width`. */
function underWidth(columns: number | undefined, indent: number, width: number): number {
  return columns === undefined ? width : Math.min(width, columns - 1 - indent);
}

/** How wide a checklist's label column is: 16, or wider for a longer label, which keeps a two-space gap before its detail. */
export function stepLabelWidth(steps: readonly Step[]): number {
  return Math.max(16, ...steps.map((step) => step.label.length + 2));
}

/** A row that says why it failed in its own words (`Purge failed`) is read whole: its detail's lines, the first in the row and the others under it (with no detail column, every one); none for any other row. */
function saidLines(row: Row, labelWidth: number, columns: number | undefined): string[] {
  if (row.state !== "failed" || row.label === undefined) return [];

  const detailWidth = stepDetailWidth(labelWidth, columns);

  return detailWidth > 0 ? linesOf(row.detail ?? "", detailWidth) : ["", ...linesOf(row.detail ?? "", underWidth(columns, rowLead, rowWidth))];
}

/** How many lines a running deploy's row takes: its own, and those `StepRow` draws under it. */
function stepLines({ step, row, tail, subs, subTail, labelWidth, columns }: { step: Step; row: Row; tail: string; subs: readonly SubRow[]; subTail: string; labelWidth: number; columns: number | undefined }): number {
  const said = Math.max(1, saidLines(row, labelWidth, columns).length);
  const notes = row.state === "running" && step.slow ? linesOf(slowNote, noteWidth(columns)).length + linesOf(detachNote, noteWidth(columns)).length : 0;

  if (row.state !== "running" && row.state !== "failed") return said;

  if (subs.length === 0) return said + notes + (step.tail && tail !== "" ? 1 : 0);

  const { shown, earlier } = subsShown(subs, row.state === "failed");
  const excerpts = row.state === "failed" ? shown.reduce((sum, sub) => sum + (sub.excerpt?.length ?? 0), 0) : 0;

  return said + notes + shown.length + (earlier > 0 ? 1 : 0) + excerpts + (subTail === "" ? 0 : 1);
}

function StepRow({ step, row, tail, now, spinner, links, ended, labelWidth, columns, subs = [], subTail = "" }: { step: Step; row: Row; tail: string; now: number; spinner: string; links: boolean; ended: boolean; labelWidth: number; columns: number | undefined; subs?: readonly SubRow[]; subTail?: string }) {
  const detailWidth = stepDetailWidth(labelWidth, columns);
  // Where the lines under the row start: under the detail, or under the label when the terminal leaves no detail.
  const underAt = detailWidth > 0 ? rowLead + labelWidth : rowLead;
  // A deploy cancelled mid-step leaves the step not done: shown as stopped, never as running.
  const state = ended && row.state === "running" ? "stopped" : row.state;
  const label = row.label ?? (state === "done" ? (step.doneLabel ?? step.label) : step.label);

  const icons: Record<typeof state, { symbol: string; hue?: Hue; dim?: boolean }> = {
    waiting: { symbol: "○", dim: true },
    running: { symbol: spinner, hue: step.slow ? "yellow" : "blue" },
    done: { symbol: "✓", hue: "green" },
    failed: { symbol: "✗", hue: "red" },
    skipped: { symbol: "○", dim: true },
    kept: { symbol: "=", dim: true },
    stopped: { symbol: "○", dim: true },
  };

  const icon = state === "done" && row.left === true ? { symbol: "!", hue: "yellow" as const, dim: false } : icons[state];
  const waiting = state === "waiting";

  const [firstLine = "", ...moreLines] = saidLines(row, labelWidth, columns);

  const shownDetail = detailWidth === 0 ? "" : firstLine !== "" ? firstLine : cut(
    waiting && step.waitsFor !== undefined
      ? `waits for ${step.waitsFor}`
      : state === "running" && row.wait !== undefined
        ? row.wait.tries === undefined
          ? `${row.wait.text} · next try in ${duration(row.wait.until - now)}`
          : `${row.wait.text} · try ${row.wait.tries.next} of ${row.wait.tries.of} in ${runLength(row.wait.until - now)}`
        : state === "stopped"
          ? stoppedDetail(row.detail ?? step.detail, row.stopped)
          : (row.detail ?? (state === "done" ? (step.doneDetail ?? step.detail) : step.detail)),
    detailWidth,
  );

  // Only the resource's own name is the link, and only once there is something to open.
  const linkedDetail = links && step.link !== undefined && !waiting && shownDetail.startsWith(stepName(step)) ? `${hyperlink(stepName(step), step.link)}${shownDetail.slice(stepName(step).length)}` : shownDetail;
  const elapsed = row.startedAt === undefined || state === "skipped" ? "" : duration((row.endedAt ?? now) - row.startedAt);

  return (
    <Box flexDirection="column">
      <Box>
        <Box width={rowTextWidth(labelWidth, detailWidth)}>
          <Text wrap="truncate">
            {"  "}
            <Styled {...(icon.hue === undefined ? {} : { hue: icon.hue })} dim={icon.dim === true}>
              {icon.symbol}
            </Styled>
            {"  "}
            {billed(label) ? (
              <>
                <Styled dim={waiting}>{label.slice(0, -1)}</Styled>
                <Styled hue="green" dim={waiting}>
                  $
                </Styled>
                {" ".repeat(Math.max(0, labelWidth - label.length))}
              </>
            ) : (
              <Styled dim={waiting}>{label.padEnd(labelWidth)}</Styled>
            )}
            <Dim>{linkedDetail}</Dim>
          </Text>
        </Box>
        <Styled {...(state === "running" ? { hue: step.slow ? "yellow" : "blue" } : { dim: true })}>{elapsed.padStart(timeWidth)}</Styled>
      </Box>
      {moreLines.map((line, index) => (
        <Text key={`${String(index)} ${line}`} wrap="truncate">
          <Dim>{`${" ".repeat(underAt)}${line}`}</Dim>
        </Text>
      ))}
      {state === "running" && step.slow ? (
        <Box flexDirection="column">
          {/* Each note goes on under its own text where the terminal is narrower, a whole line reaching its last column. */}
          {linesOf(slowNote, noteWidth(columns)).map((line) => (
            <Text key={line}>
              <Dim>{noteLead}</Dim>
              <Styled hue="yellow">{line}</Styled>
            </Text>
          ))}
          {linesOf(detachNote, noteWidth(columns)).map((line) => (
            <Text key={line}>
              <Dim>{`${noteLead}${line}`}</Dim>
            </Text>
          ))}
        </Box>
      ) : null}
      {state === "stopped" && row.stopped !== undefined && "note" in row.stopped ? (
        <Text wrap="truncate">
          <Dim>{`${noteLead}${cut(row.stopped.note, underWidth(columns, noteLead.length, 76))}`}</Dim>
        </Text>
      ) : null}
      {/* A build in Azure's sub-steps while it runs or once it failed; done or stopped, they fold into the row. */}
      {(state === "running" || state === "failed") && subs.length > 0 ? <SubSteps subs={subs} tail={subTail} spinner={spinner} failed={state === "failed"} columns={columns} /> : null}
      {(state === "running" || state === "failed") && step.tail && tail !== "" && subs.length === 0 ? (
        <Text wrap="truncate">
          <Dim>{`${noteLead}${cut(tail, underWidth(columns, noteLead.length, 76))}`}</Dim>
        </Text>
      ) : null}
    </Box>
  );
}

/** The notes under a new Environment's running row. */
const slowNote = "New Environments can take a while, sometimes 20+ min, depending on Azure.";
const detachNote = "Safe to leave: ctrl+c → detach, the deploy keeps running in the background on this machine.";

/** A stopped row's detail: its own, then how it stopped (`stopped` unless the log says more); none when a note under the row says it. */
function stoppedDetail(detail: string, stop: RowStop | undefined): string {
  if (stop === undefined) return `${detail} · stopped`;

  return "ending" in stop ? `${detail} · ${stop.ending}` : detail;
}

/** How many sub-steps show at once; earlier ones are counted on a line above them. */
const shownSubs = 8;

/** Where a sub-step's detail, and the output under it, starts. */
const subIndent = 7;
const subLabelWidth = 21;

/** The sub-steps every build in Azure has, waiting until they start: `queued` and `push image`. */
const waitingSubs: SubRow[] = [
  { step: "queued", label: "queued", detail: "", state: "waiting", cached: false },
  { step: "push", label: "push image", detail: "", state: "waiting", cached: false },
];

/** The sub-steps in their order, the last of them that show, and how many earlier ones don't. */
function subsShown(subs: readonly SubRow[], failed: boolean) {
  const beforePush = subs.filter((sub) => sub.step !== "push");
  const all = [...beforePush, ...waitingSubs.filter((waiting) => !subs.some((sub) => sub.step === waiting.step) && (waiting.step === "push" || !failed)), ...subs.filter((sub) => sub.step === "push")];
  // A waiting `queued` belongs right after the upload.
  const ordered = all.toSorted((a, b) => order(a) - order(b));
  const shown = ordered.slice(-shownSubs);

  return { ordered, shown, earlier: ordered.length - shown.length };
}

/**
 * A build in Azure's sub-steps: each with its state,
 * label, detail and,
 * once done, its time or `cached`; the latest output line under the
 * running step, or the last one started; after a failure BuildKit's
 * excerpt under the step that failed; at most 8, the earlier ones counted.
 */
function SubSteps({ subs, tail, spinner, failed, columns }: { subs: readonly SubRow[]; tail: string; spinner: string; failed: boolean; columns: number | undefined }) {
  const { ordered, shown, earlier } = subsShown(subs, failed);
  const started = ordered.filter((sub) => sub.state !== "waiting");
  const under = started.findLast((sub) => sub.state === "running") ?? started.at(-1);
  const pad = " ".repeat(subIndent + 2 + subLabelWidth);
  const lineWidth = underWidth(columns, pad.length, 76);

  const icons: Record<SubState, { symbol: string; hue?: Hue; dim?: boolean }> = {
    waiting: { symbol: " " },
    running: { symbol: spinner, hue: "blue" },
    done: { symbol: "✓", hue: "green" },
    failed: { symbol: "✗", hue: "red" },
  };

  return (
    <Box flexDirection="column">
      {earlier > 0 ? <Text>{" ".repeat(subIndent + 2)}<Dim>{`… ${plural(earlier, "earlier step")}`}</Dim></Text> : null}
      {shown.map((sub) => {
        const icon = icons[sub.state];
        // `recipe` shows what Railpack found, never a time.
        const time = sub.step === "recipe" ? "" : sub.state === "done" ? (sub.cached ? "cached" : sub.startedAt === undefined || sub.endedAt === undefined ? "" : duration(sub.endedAt - sub.startedAt)) : sub.state === "failed" && sub.startedAt !== undefined && sub.endedAt !== undefined ? duration(sub.endedAt - sub.startedAt) : "";
        const detail = [sub.detail, time].filter((part) => part !== "").join("  ");
        const excerpt = failed && sub.state === "failed" ? (sub.excerpt ?? []) : [];

        return (
          <Box key={sub.step} flexDirection="column">
            <Text wrap="truncate">
              {" ".repeat(subIndent)}
              <Styled {...(icon.hue === undefined ? {} : { hue: icon.hue })} dim={icon.dim === true}>
                {icon.symbol}
              </Styled>{" "}
              <Styled dim={sub.state === "waiting"}>{sub.label.padEnd(subLabelWidth)}</Styled>
              <Dim>{cut(detail, underWidth(columns, pad.length, 76 - subLabelWidth))}</Dim>
            </Text>
            {excerpt.map((line, index) => (
              // A line may repeat in the excerpt; its place keeps it apart.
              <Text key={`${String(index)}:${line}`} wrap="truncate">
                {pad}
                {cut(line, lineWidth)}
              </Text>
            ))}
            {sub === under && excerpt.length === 0 && !(failed && subs.some((found) => found.excerpt !== undefined)) && tail !== "" ? (
              <Text wrap="truncate">
                <Dim>{`${pad}${cut(tail, lineWidth)}`}</Dim>
              </Text>
            ) : null}
          </Box>
        );
      })}
    </Box>
  );
}

/** Where a sub-step goes: the upload, `queued`, `recipe`, the plan's steps as they began, `push image`. */
function order(sub: SubRow): number {
  return sub.step === "upload" ? 0 : sub.step === "queued" ? 1 : sub.step === "recipe" ? 2 : sub.step === "push" ? 4 : 3;
}

/** Whether a row's label ends in the `$` of a build in Azure, which is green. */
function billed(label: string): boolean {
  return label.endsWith(" $");
}

/**
 * Why an ARM request waits to go again, as its row says it: Azure's
 * status or code
 * when that is the reason, else what holds the resource.
 */
function armWaitWords(entry: { reason: ArmRetryReason; status?: number | undefined; azureCode?: string | undefined }): string {
  switch (entry.reason) {
    case armRetryReasons.throttled:
    case armRetryReasons.serverError:
    case armRetryReasons.operationTemporary:
      return `Azure answered ${entry.azureCode ?? entry.status ?? entry.reason}`;
    case armRetryReasons.busy:
    case armRetryReasons.operationBusy:
      return "another operation in progress";
    case armRetryReasons.appServiceLocked:
      return "another App Service operation holds it";
    case armRetryReasons.nestedResource:
      return "a nested resource is still going";
    case armRetryReasons.principalNotReplicated:
      return "identity not in Entra yet";
    case armRetryReasons.pendingDelete:
      return "Azure is still deleting the old one";
    case armRetryReasons.network:
      return "connection lost";
  }
}

/** The name a row's detail starts with: the resource's, which links to its portal page. */
function stepName(step: Step): string {
  return step.detail.split(" ")[0] ?? "";
}

/** How the deploy ended, as the checklist learns it, or how the person left it. */
export type Ending =
  | { kind: "done"; result: DeployResult }
  | { kind: "destroyed"; result: DestroyResult }
  | { kind: "failed"; error: AzineError }
  | { kind: "cancelled" }
  /** The person left; the deploy runs on in the background. */
  | { kind: "detached" }
  /** The background driver is gone without an end (shut down or killed). */
  | { kind: "interrupted"; error: AzineError };

type ScreenProps = {
  /** What runs: a deploy, or a destroy, which the dialog names. */
  what: "deploy" | "destroy";
  steps: readonly Step[];
  watched: Watched;
  links: boolean;
  startedAt: number;
  ending: Promise<Ending>;
  finish: (ending: Ending) => void;
  cancel: () => void;
  clock: Pick<HostClock, "now">;
};

function ProgressScreen({ what, steps, watched, links, startedAt, ending, finish, cancel, clock }: ScreenProps) {
  const [now, setNow] = useState(clock.now());
  const [ended, setEnded] = useState<Ending | null>(null);
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    // Ink's redraws keep to real time; the times they show are the host's.
    const timer = setInterval(() => setNow(clock.now()), 80);

    void ending.then((settled) => {
      clearInterval(timer);
      setNow(clock.now());
      setEnded(settled);
      finish(settled);
    });

    return () => clearInterval(timer);
  }, [ending, finish, clock]);

  useInput((input, key) => {
    if (ended !== null) return;

    if (key.ctrl && input === "c") {
      // A second ctrl+c is the answer.
      if (asking) cancel();
      else setAsking(true);

      return;
    }

    if (!asking) return;

    if (input === "c") cancel();
    else if (input === "d") {
      setEnded({ kind: "detached" });
      finish({ kind: "detached" });
    } else if (key.escape) setAsking(false);
  });

  const spinner = frames[Math.floor(now / 80) % frames.length] ?? "•";
  // Detaching leaves the deploy running: its rows keep their state, never `stopped`.
  const stopped = ended !== null && ended.kind !== "detached";

  const { columns, rows: windowRows } = useWindowSize();
  const { entraSince, grantWait } = watched;
  // A wait for Entra widens every row's label column while it shows: the columns stay aligned.
  const labelWidth = Math.max(stepLabelWidth(steps), entraSince !== null && !stopped ? entraWaitStep.label.length + 2 : 0);

  const rowOf = (step: Step): Row => watched.rows.get(step.id) ?? { state: "waiting" };
  const tailOf = (step: Step) => (step.tail ? (watched.tails.get(step.id) ?? "") : "");
  const begun = lastBegun(steps, watched);
  const running = steps.findIndex((step) => rowOf(step).state === "running");
  const waitLines = (entraSince === null ? 0 : 1) + (grantWait === null ? 0 : grantWaitLines(grantWait.group, labelWidth, columns).length);
  const lines = steps.map((step, index) => stepLines({ step, row: rowOf(step), tail: tailOf(step), subs: isImageStep(step.id) ? watched.subs : [], subTail: watched.subTail, labelWidth, columns }) + (index === begun ? waitLines : 0));
  const elapsed = `  elapsed ${duration(now - startedAt)} · `;
  const question = `Leave the ${what}? `;
  const answers = what === "deploy" ? "Detach keeps it running on this machine; cancel keeps what exists." : "Detach keeps it running on this machine; cancel stops it, and what is deleted stays deleted.";
  // Besides the rows: an empty line over them and one under, then the keys or the question.
  const others = 2 + (asking ? lineLines(question + answers, columns) + textLines(`      [d] detach · [c] cancel ${what} · [esc] back`, columns) : textLines(`${elapsed}ctrl+c detach or cancel`, columns));
  // The last frame stays in the scrollback, so it has every row; one still running keeps the step at work in the window.
  const room = ended === null ? roomFor({ windowRows, others, rows: lines }).rows : Infinity;

  return (
    <Box flexDirection="column">
      <Line> </Line>
      <RowsInView rows={steps} lines={lines} at={running === -1 ? Math.max(0, begun) : running} room={room}>
        {(step, index) => {
          const shown = <StepRow key={step.id} step={step} row={rowOf(step)} tail={tailOf(step)} now={now} spinner={spinner} links={links} ended={stopped} labelWidth={labelWidth} columns={columns} {...(isImageStep(step.id) ? { subs: watched.subs, subTail: watched.subTail } : {})} />;

          // A wait for Entra, or for a grant: its row under the last step begun (the App's, on a deploy).
          return (entraSince !== null || grantWait !== null) && stopped === false && index === begun ? (
            <Box key={step.id} flexDirection="column">
              {shown}
              {entraSince === null ? null : <StepRow step={entraWaitStep} row={{ state: "running", startedAt: entraSince }} tail="" now={now} spinner={spinner} links={false} ended={false} labelWidth={labelWidth} columns={columns} />}
              {grantWait === null ? null : <GrantWaitRow group={grantWait.group} since={grantWait.since} now={now} spinner={spinner} labelWidth={labelWidth} columns={columns} />}
            </Box>
          ) : (
            shown
          );
        }}
      </RowsInView>
      <Line> </Line>
      {ended === null ? (
        <Box flexDirection="column">
          {asking ? (
            <Box flexDirection="column">
              <Line mark="ask">
                {question}
                <Dim>{answers}</Dim>
              </Line>
              <Text>
                {"      "}
                <Styled hue="blue" bold>
                  [d]
                </Styled>
                {" detach · "}
                <Styled hue="red" bold>
                  [c]
                </Styled>
                {` cancel ${what} · `}
                <Styled bold>[esc]</Styled>
                {" back"}
              </Text>
            </Box>
          ) : (
            <Text>
              <Dim>{elapsed}</Dim>
              <Styled hue="blue">ctrl+c</Styled>
              <Dim>{" detach or cancel"}</Dim>
            </Text>
          )}
        </Box>
      ) : null}
    </Box>
  );
}

/**
 * Shows the checklist of a deploy its background driver runs, drawn from
 * the deploy's log, until `ending` settles; ctrl+c asks whether to detach
 * (the deploy runs on) or cancel (`cancel` stops the driver and settles
 * with how it ended). Returns how it ended; the last frame stays in the
 * scrollback.
 */
export async function watchDeploy(
  io: Io,
  watch: { what?: "deploy" | "destroy"; steps: readonly Step[]; subscribe: (listener: (entry: LogEntry) => void) => () => void; links: boolean; startedAt: number; ending: Promise<Ending>; cancel: () => Promise<Ending> },
): Promise<Ending> {
  const watched = new Watched(watch.steps);
  const stop = watch.subscribe((entry) => watched.take(entry));
  let cancelling: Promise<Ending> | null = null;
  let cancelled: (ending: Ending) => void = () => undefined;

  const asked = new Promise<Ending>((resolve) => {
    cancelled = resolve;
  });

  const ending = Promise.race([watch.ending, asked]);

  // A Plan held for a question is printed above the progress, not drawn in it.
  printHeld(io);

  try {
    return await ask<Ending>(io, (finish) => (
      <ProgressScreen
        what={watch.what ?? "deploy"}
        steps={watch.steps}
        watched={watched}
        links={watch.links}
        startedAt={watch.startedAt}
        clock={io.clock}
        ending={ending}
        finish={finish.done}
        cancel={() => {
          cancelling ??= watch.cancel().then((settled) => {
            cancelled(settled);

            return settled;
          });
        }}
      />
    ));
  } finally {
    stop();
  }
}

/** What the finish block lists: only what Azure confirmed, and where to look. */
type Finished = {
  result: DeployResult;
  elapsedMs: number;
  /** The files this deploy changed that want committing, by name: none also where the end of the command names them later. */
  toCommit: readonly string[];
  /** Whether the Project is a Template, whose azine.json doesn't say where it is deployed. */
  template?: boolean;
  log: string;
  links: boolean;
  /** The cloud the deploy ran in, whose portal the finish block's links name. */
  cloud: Portal;
  /** Each App's `login:` line under its URL, by its name; none for an App without a login. */
  logins?: Record<string, string>;
  /** When each job runs (`jobWhen`), by its name, said where an App's URL goes; none for an App that serves. */
  jobs?: Record<string, string>;
  /** The jobs on a trigger set in Azure this deploy created: after the block, where their trigger is set, with each one's portal link (`triggerLines`). */
  triggers?: TriggerMade[];
  /** The jobs a Preview deploy left out: its finish names them on a `Left out` line. */
  leftOut?: string[];
};

/** After a finish block: where the trigger of each job this deploy created on a trigger set in Azure is set. */
function printTriggers(io: Io, finished: Finished): void {
  const lines = triggerLines(finished.triggers ?? []);

  // In the finish block's margin; printed as they are, not laid out, so a terminal's width never breaks the link.
  if (lines.length > 0) io.stdout(lines.map((line) => `  ${line}\n`).join(""));
}

/**
 * The portal page of the registry a build in Azure ran in, where its run
 * is listed: the staging registry for a private registry (the run goes
 * where a local build's push goes), otherwise
 * the App's registry. Null when no run built the image.
 *
 * The page is the registry's Tasks page, which lists its runs (Learn,
 * "View task run logs", 2026-06-12: "In Services, select Tasks > Runs",
 * then a Run Id for its status and log). Learn documents no link to one run,
 * nor the `/tasks` blade name in the portal's `#resource<id>/<blade>` form.
 */
export function buildRunUrl(result: Pick<DeployResult, "build" | "plan"> & { infrastructure: { registry: { id: string } } }, cloud: Portal): string | null {
  if (result.build.runId === undefined) return null;

  const ranIn = result.plan.find((entry) => entry.kind === "staging-registry")?.id ?? result.infrastructure.registry.id;

  return portalLink(cloud, ranIn, "tasks");
}

/** Under a finish, each App a Target change left beside its new App: `api on Azure Functions is still running. To delete it: azine destroy --app api`. */
function MovedLines({ result }: { result: DeployResult }) {
  return (
    <>
      {(result.apps ?? [])
        .filter((app) => app.outcome === "moved")
        .map((app) => (
          <Text key={app.name}>{`    ${plain(app.name)} on ${targetNamed(app.route.target).label} is still running. To delete it: azine destroy --app ${plain(app.name)}`}</Text>
        ))}
    </>
  );
}

/**
 * What a deploy's finish says of each notice: its `message` on a line, lines
 * of its `own` in `printFinishNotices`, or nothing (`elsewhere`): the Plan,
 * the apply or the finish block has said it, only `--json` has it, or no
 * deploy gives it. Every kind is here, so a new one can't go unsaid unseen.
 */
const atFinish: Record<DeployNotice["kind"], "message" | "own" | "elsewhere"> = {
  "address-changed-in-azure": "elsewhere",
  "address-not-deployed": "elsewhere",
  "address-range-overlap": "elsewhere",
  "app-not-listed": "elsewhere",
  "apps-unchanged": "elsewhere",
  "azure-details-removed": "message",
  "ci-offer": "elsewhere",
  "ci-update-needed": "elsewhere",
  "ci-workflow-left": "elsewhere",
  "copy-network": "elsewhere",
  "drift-ci": "elsewhere",
  "drift-taken": "elsewhere",
  "endpoint-approval": "elsewhere",
  "env-local-address": "elsewhere",
  "env-missing": "elsewhere",
  "env-no-value": "own",
  "env-not-shell-name": "elsewhere",
  "env-scope-default": "elsewhere",
  "environment-name-taken": "elsewhere",
  "environment-outside-vnet": "elsewhere",
  "framework-disagrees": "elsewhere",
  "framework-unknown": "elsewhere",
  "image-tag-moved": "own",
  "jobs-not-in-preview": "elsewhere",
  "library-skipped": "elsewhere",
  "local-build-ignored": "elsewhere",
  "local-file-changed": "message",
  "local-file-completed": "elsewhere",
  "local-file-keep": "message",
  "local-file-tracked": "message",
  "lockfile-not-used": "elsewhere",
  "network-default": "elsewhere",
  "networks-unseen": "elsewhere",
  "new-copy": "elsewhere",
  "pr-comment-failed": "elsewhere",
  "preview-default": "elsewhere",
  "preview-group-saved": "elsewhere",
  "preview-images-unreachable": "elsewhere",
  "preview-keys-missing": "elsewhere",
  "preview-people": "elsewhere",
  "prune-skipped-recent": "elsewhere",
  "redirect-uri-kept": "elsewhere",
  "redirect-uri-needed": "own",
  "repository-public": "elsewhere",
  "sign-in-approval-needed": "own",
  "sign-in-grant-refused": "elsewhere",
  "sign-in-keys-refused": "message",
  "staging-image-kept": "elsewhere",
  "tag-replaced": "elsewhere",
  "tags-not-set": "elsewhere",
  "azine-version": "elsewhere",
  "timers-off": "elsewhere",
  "visibility-unknown": "elsewhere",
};

/**
 * Under a deploy's finish, each notice `redirect-uri-needed`: the sign-in
 * that waits on a line on its registration, then the line
 * and the command its owner runs, printed as they are (a URL wrapped at the
 * terminal's width can't be copied). Then each notice
 * `sign-in-approval-needed`: who waits for an administrator's approval, with
 * its page and command the same way. Then each notice `env-no-value`: an
 * App's keys left without a value, and the command that sets them, whole to
 * copy. Then each notice `image-tag-moved`:
 * what was seen, the tag and the two digests on lines of
 * their own for the same reason, that the deploy runs the image it pushed,
 * and what to check. `later`: kinds the end of the command says.
 */
export function printFinishNotices(io: Io, given: DeployResult, later: readonly DeployNotice["kind"][] = []): void {
  const result = { ...given, notices: (given.notices ?? []).filter((notice) => !later.includes(notice.kind)) };

  for (const notice of result.notices) {
    if (notice.kind !== "redirect-uri-needed") continue;

    const on = notice.stage.kind === "preview" ? "this Preview" : notice.apps.map(plain).join(", ");

    printLines(io, <Line mark="notice">{`Sign-in on ${on} needs one line on the app registration ${plain(notice.registration.name)} (client ${notice.registration.clientId}):`}</Line>);
    io.stdout(`      ${notice.line}\n    Its owner can run: ${notice.command}\n`);
  }

  for (const notice of result.notices) {
    // One for the Previews' registration a production deploy made is said as it is made.
    if (notice.kind !== "sign-in-approval-needed" || (notice.stage === "preview" && result.stage?.kind !== "preview")) continue;

    const apps = notice.apps.map(plain).join(", ");
    const waiting = notice.access === "people" ? `The people you add to ${apps} can't sign in` : `People in your tenant can't sign in to ${apps}`;

    printLines(io, <Line mark="notice">{`${waiting} until an administrator approves the app registration ${plain(notice.registration.name)} (client ${notice.registration.clientId}).`}</Line>);
    io.stdout(notice.link === null ? `    They can run: ${notice.command}\n` : `    They can approve it here:\n      ${notice.link}\n    Or run: ${notice.command}\n`);
  }

  for (const notice of result.notices) {
    if (atFinish[notice.kind] === "message") printLines(io, <Line mark="notice">{plain(notice.message)}</Line>);
  }

  for (const notice of result.notices) {
    if (notice.kind !== "env-no-value") continue;

    printLines(io, <Line mark="notice">{noValueWords(plain(notice.app), notice.keys.map((key) => plain(key.name)), result.stage?.kind ?? "production")}</Line>);
    io.stdout(`      ${notice.command}\n`);
  }

  for (const notice of result.notices) {
    if (notice.kind !== "image-tag-moved") continue;

    printLines(io, <Line mark="notice">{`Another image was under ${plain(notice.app)}'s tag right after this deploy pushed it:`}</Line>);
    io.stdout(`      tag     ${notice.tag}\n      pushed  ${notice.pushed}\n      holds   ${notice.holds}\n    The deploy runs the image it pushed. Check who can push to ${notice.registry}.\n`);
  }
}

/** The `Commit` line: the values taken from Azure, when the deploy took some, else why azine.json is worth committing. */
function commitLine({ result, template, toCommit }: Finished): string {
  return commitTaken(result.drift, toCommit) ?? commitWords(toCommit, template === true, "this Project");
}

/** What to commit and why: azine.json leads a clone to `found`, and a Template's gives a copy the same setup. */
export function commitWords(files: readonly string[], template: boolean, found: string): string {
  return `${filesNamed(files)}, so ${template ? "a copy of this repo gets the same setup" : `the next deploy, from here or a clone, finds ${found}`}`;
}

/** The first App's address when only the other Apps reach it, as the finish says it in its URL's place; null for any other. */
function internalAddress(result: DeployResult): string | null {
  const app = result.apps?.find((entry) => entry.name === result.app.name);

  return app === undefined ? null : internalWords(app);
}

/**
 * The finish block, printed once the URL answered: `✓ Deployed to
 * production in <time>`, the URL as its title, then the revision, the
 * image's digest and the HTTP status, the portal pages, the azine.json
 * reminder and the deploy log. Portal pages a terminal can't link are
 * printed as `name: url` lines of their own, as long as they are.
 */
export function printFinish(io: Io, finished: Finished): void {
  const { result } = finished;
  const { environment, registry } = result.infrastructure;
  const { image } = result;

  // A Preview's finish names its URLs and how it goes (a deploy `azine status` watched to its end too).
  if (result.stage?.kind === "preview") {
    printFinishPreview(io, finished);

    return;
  }

  // A Function App: no revision, image or Environment to name; a job: no URL or revision.
  const address = internalAddress(result);

  if (environment === null || registry === null || image === null || (result.url === null && address === null) || result.revision === null) {
    printFinishWithoutRevision(io, finished);

    return;
  }

  const groupId = result.infrastructure.resourceGroup;
  const groupName = nameOf(groupId);

  const environmentId = environment.id;
  const buildRun = buildRunUrl({ ...result, infrastructure: { registry } }, finished.cloud);

  // Each page says what it is (a bare name doesn't tell the App from its group); only the name is the link.
  const pages = [
    { kind: planLabels["container-app"], name: plain(nameOf(result.app.id)), url: portalLink(finished.cloud, result.app.id) },
    { kind: planLabels.environment, name: plain(nameOf(environmentId)), url: portalLink(finished.cloud, environmentId) },
    { kind: planLabels["resource-group"], name: plain(groupName), url: portalLink(finished.cloud, groupId) },
    ...(buildRun === null || result.build.runId === undefined ? [] : [{ kind: "Build run", name: plain(result.build.runId), url: buildRun }]),
  ];

  const fact = (label: string, value: ReactNode, whole = false) => (
    <Fact label={label} width={10} whole={whole}>
      {value}
    </Fact>
  );

  printLines(
    io,
    <Box flexDirection="column">
      <Line mark="ok">
        <Styled bold>Deployed to production</Styled>
        <Dim>{` in ${duration(finished.elapsedMs)}`}</Dim>
      </Line>
      {/* The URL is never cut: it goes on under itself. */}
      <WholeRow head="    " lead={4} under={4}>
        <Styled hue="blue" bold>
          {result.url === null ? plain(address ?? "") : finished.links ? hyperlink(plain(result.url), result.url) : plain(result.url)}
        </Styled>
      </WholeRow>
      {finished.logins?.[result.detected.app] === undefined ? null : (
        <WholeRow head="    " lead={4} under={4}>
          {finished.logins[result.detected.app] ?? ""}
        </WholeRow>
      )}
      <MovedLines result={result} />
      {fact("Revision", `${plain(result.revision)} · healthy`)}
      {/* The tag shortened as git shortens a hash; --json keeps the full reference and digest. */}
      {fact("Image", `${plain(result.detected.app)}:${image.sourceHash.slice(0, 12)} · in ${plain(registryName(result.choices.registry ?? ""))}${result.build.runId === undefined ? "" : ` · built in Azure, run ${plain(result.build.runId)}`}`)}
      {result.url === null
        ? null
        : result.httpStatus === null
        ? fact("URL", <Styled hue="yellow">{`not checked: ${plain(result.choices.environment ?? "")} is private, reachable only inside its virtual network`}</Styled>)
        : fact("URL", `answered HTTP ${result.httpStatus}`)}
      {finished.links
        ? fact(
            "Portal",
            pages.map((page, index) => (
              <Text key={page.url}>
                {index === 0 ? "" : <Dim> · </Dim>}
                {`${page.kind}: `}
                {hyperlink(page.name, page.url)}
              </Text>
            )),
            true,
          )
        : null}
    </Box>,
  );

  // Printed as they are, not laid out: a URL wrapped at the terminal's width can't be opened.
  if (!finished.links) io.stdout(pages.map((page, index) => `    ${(index === 0 ? "Portal" : "").padEnd(10)}${page.kind}: ${page.name}  ${page.url}\n`).join(""));

  printLines(
    io,
    <Box flexDirection="column">
      {finished.toCommit.length > 0 ? fact("Commit", <Dim>{commitLine(finished)}</Dim>, true) : null}
      {fact("Log", finished.log, true)}
    </Box>,
  );
  printTriggers(io, finished);
}

/**
 * The finish block of an App with no revision to name: a Function App's
 * and a job's. `✓ Deployed <app> to production in <time>`,
 * beside the App's name its URL, or a job's schedule or trigger; its login,
 * the azine.json reminder when this deploy wrote it, and the deploy log;
 * then a job's triggers. No line says how other Apps reach it: a Function
 * App isn't in the Environment, and a job serves no requests.
 */
function printFinishWithoutRevision(io: Io, finished: Finished): void {
  const { result } = finished;
  const app = plain(result.detected.app);
  const width = Math.max(app.length, finished.toCommit.length > 0 ? "Commit".length : "Log".length) + 3;

  const fact = (label: string, value: ReactNode, whole = false) => (
    <Fact label={label} width={width} whole={whole}>
      {value}
    </Fact>
  );

  printLines(
    io,
    <Box flexDirection="column">
      <Line mark="ok">
        <Styled bold>{`Deployed ${app} to production`}</Styled>
        <Dim>{` in ${duration(finished.elapsedMs)}`}</Dim>
      </Line>
      {result.url === null
        ? fact(app, finished.jobs?.[result.detected.app] ?? "")
        : fact(
            app,
            <Styled hue="blue" bold>
              {finished.links ? hyperlink(plain(result.url), result.url) : plain(result.url)}
            </Styled>,
            true,
          )}
      {/* Its login under the URL. */}
      {finished.logins?.[result.detected.app] === undefined ? null : fact("", finished.logins[result.detected.app] ?? "")}
      <MovedLines result={result} />

      {finished.toCommit.length > 0 ? fact("Commit", <Dim>{commitLine(finished)}</Dim>, true) : null}
      {fact("Log", finished.log, true)}
    </Box>,
  );
  printTriggers(io, finished);
}

/**
 * The finish block of a deploy of several Apps: `✓
 * Deployed 2 Apps to production in <time>`, then each App's URL and the
 * address the Environment's other Apps reach it at, the azine.json
 * reminder when this deploy wrote it, and the deploy log.
 */
export function printFinishApps(io: Io, finished: Finished): void {
  const apps = (finished.result.apps ?? []).filter((app) => app.outcome !== "moved");
  const width = Math.max(...apps.map((app) => plain(app.name).length), finished.toCommit.length > 0 ? "Commit".length : "Log".length) + 3;

  const fact = (label: string, value: ReactNode, whole = false) => (
    <Fact label={label} width={width} whole={whole}>
      {value}
    </Fact>
  );

  printLines(
    io,
    <Box flexDirection="column">
      <Line mark="ok">
        <Styled bold>{`Deployed ${apps.length} Apps to production`}</Styled>
        <Dim>{` in ${duration(finished.elapsedMs)}`}</Dim>
      </Line>
      {apps.map((app) => (
        <Box key={app.name} flexDirection="column">
          {app.url === null && finished.jobs?.[app.name] !== undefined
            ? fact(plain(app.name), finished.jobs[app.name] ?? "")
            : fact(
                plain(app.name),
                <Styled hue="blue" bold>
                  {app.url === null ? plain(internalWords(app) ?? "") : finished.links ? hyperlink(plain(app.url), app.url) : plain(app.url)}
                </Styled>,
                true,
              )}
          {finished.logins?.[app.name] === undefined ? null : fact("", finished.logins[app.name] ?? "")}
          {app.internalUrl === null || app.url === null ? null : fact("", <Dim>{`other Apps reach it at ${plain(app.internalUrl)}`}</Dim>, true)}
        </Box>
      ))}
      <MovedLines result={finished.result} />
      {finished.toCommit.length > 0 ? fact("Commit", <Dim>{commitLine(finished)}</Dim>, true) : null}
      {fact("Log", finished.log, true)}
    </Box>,
  );
  printTriggers(io, finished);
}

/**
 * A Preview deploy's finish block: `✓ Deployed the Preview of <branch> in
 * <time>`, each App's URL, how to remove it, the azine.json reminder
 * naming the Preview group when this deploy wrote it, and the deploy log.
 */
export function printFinishPreview(io: Io, finished: Finished): void {
  const { result } = finished;
  const branch = result.stage?.kind === "preview" ? plain(result.stage.branch) : "";
  const apps = (result.apps ?? []).filter((app) => app.outcome !== "moved");
  const group = plain(result.choices.resourceGroup);
  const leftOut = finished.leftOut ?? [];
  // The timer functions turned off, of every Function App of the Preview.
  const timers = (result.notices ?? []).flatMap((notice) => (notice.kind === "timers-off" ? notice.functions : []));
  // Three spaces after an App's name or Remove, two after Left out.
  const width = Math.max(Math.max(...apps.map((app) => plain(app.name).length), "Remove".length, "Commit".length) + 3, leftOut.length > 0 ? "Left out".length + 2 : 0);

  const fact = (label: string, value: ReactNode, whole = false) => (
    <Fact label={label} width={width} whole={whole}>
      {value}
    </Fact>
  );

  printLines(
    io,
    <Box flexDirection="column">
      <Line mark="ok">
        <Styled bold>{`Deployed the Preview of ${branch}`}</Styled>
        <Dim>{` in ${duration(finished.elapsedMs)}`}</Dim>
      </Line>
      {apps.map((app) => (
        <Box key={app.name} flexDirection="column">
          {fact(
            plain(app.name),
            <Styled hue="blue" bold>
              {app.url === null ? plain(internalWords(app) ?? "") : finished.links ? hyperlink(plain(app.url), app.url) : plain(app.url)}
            </Styled>,
            true,
          )}
        </Box>
      ))}
      {leftOut.length > 0 ? fact("Left out", <Dim>{`${leftOut.map(plain).join(", ")} · jobs don't run in Previews`}</Dim>) : null}
      {timers.length > 0 ? fact("Timers", <Dim>{`off in this Preview: ${timers.map(plain).join(", ")}`}</Dim>) : null}
      {fact("Remove", <Dim>{`azine preview rm, once ${branch} is merged`}</Dim>, true)}
      {finished.toCommit.length > 0 ? fact("Commit", <Dim>{commitWords(finished.toCommit, finished.template === true, group)}</Dim>, true) : null}
      {fact("Log", finished.log, true)}
    </Box>,
  );
}

/** A deploy of several Apps that one or more failed, as its finish reads it: the error (the first App's to fail), its log, and the status each URL answered with. */
type PartlyFailed = { error: AzineError; elapsedMs: number; log: string; links: boolean; answered: ReadonlyMap<string, number> };

/**
 * The finish of a deploy of several Apps that one failed,
 * under its error: `✗ Deployed 1 of 2 Apps to production in <time>`, each
 * App deployed with its URL and the status it answered with, each one that
 * failed with why (the first's error is the one above), each skipped, and
 * the command that tries the failed ones again.
 */
export function printPartialApps(io: Io, failed: PartlyFailed): void {
  const parsed = z.array(appResult).safeParse(failed.error.details?.["apps"]);
  const apps = parsed.success ? parsed.data : [];
  const deployed = apps.filter((app) => app.deployed === true);
  const retry = apps.filter((app) => app.deployed !== true);
  const [firstFailed] = apps.filter((app) => app.outcome === "failed");
  const width = Math.max(...apps.map((app) => plain(app.name).length), "Next".length) + 3;

  const fact = (label: string, value: ReactNode, whole = false) => (
    <Fact key={label} label={label} width={width} whole={whole}>
      {value}
    </Fact>
  );

  const why = (app: AppResult): string => {
    // Why, as the driver gave it.
    if (app.outcome === "skipped") return `not deployed: ${plain(app.error?.message ?? "")}`;

    const what = app.error?.code === "BUILD_FAILED" ? "build failed" : "failed";

    return app === firstFailed ? `${what} (the error is above)` : `${what}: ${plain(app.error?.message ?? "")}`;
  };

  printLines(
    io,
    <Box flexDirection="column">
      <Line> </Line>
      <Line mark="failed">
        <Styled bold>{`Deployed ${deployed.length} of ${apps.length} Apps to production`}</Styled>
        <Dim>{` in ${duration(failed.elapsedMs)}`}</Dim>
      </Line>
      {apps.map((app) => {
        const internal = internalWords(app);

        if (app.deployed === true && internal !== null) return fact(plain(app.name), <Styled hue="blue" bold>{plain(internal)}</Styled>, true);

        // A job, which serves nobody.
        if (app.deployed === true && app.url === null) return fact(plain(app.name), "deployed");

        if (app.deployed !== true || app.url === null) return fact(plain(app.name), <Styled hue="red">{why(app)}</Styled>);

        const status = failed.answered.get(app.url);

        return fact(
          plain(app.name),
          <>
            <Styled hue="blue" bold>
              {failed.links ? hyperlink(plain(app.url), app.url) : plain(app.url)}
            </Styled>
            <Dim>{status === undefined ? "" : `  answered HTTP ${status}`}</Dim>
          </>,
          true,
        );
      })}
      {retry.length === 0 ? null : fact("Next", `azine deploy ${retry.map((app) => `--app ${plain(app.name)}`).join(" ")} tries ${retry.length === 1 ? plain(retry[0]?.name ?? "") : "them"} again`, true)}
    </Box>,
  );
}

/** How a deploy that succeeded ended: its App's address, or each of several Apps with its own. */
function deployedLines(result: DeployResult): string[] {
  const apps = workedOn(result.apps ?? []);
  const only = { name: result.app.name, url: result.url, internalUrl: apps.find((app) => app.name === result.app.name)?.internalUrl ?? null };

  return (apps.length > 1 ? severalAppsEnd(result.stage, apps) : [oneAppEnd(result.stage, only)]).map((line) => `  ${line}`);
}

/** What became of each App of a deploy of several that one failed, as its error's details list them; none for any other failure. */
function partialLines(summary: DeploySummary): string[] {
  const apps = z.array(appResult).safeParse(summary.error?.details?.["apps"]);

  return apps.success && summary.operation === "deploy" ? partialEnd(summary.stage, apps.data).map((line) => `  ${line}`) : [];
}

/**
 * A deploy's Checklist as `azine status <deployId>` prints it once: each
 * step done, failed, stopped or not started, then how the deploy ended,
 * its error and what to run next.
 */
export function printDeploy(io: Io, summary: DeploySummary, log: string): void {
  const running = summary.state === "running";
  const now = running ? io.clock.now() : Date.parse(summary.endedAt ?? summary.lastAt);
  const { error, result } = summary;

  printLines(
    io,
    <Box flexDirection="column">
      <Line>
        <Styled bold>{`${summary.operation === "deploy" ? "Deploy" : "Destroy"} ${summary.deployId}`}</Styled>
        <Dim>{` · ${plain(summary.app)} · ${summary.state} · started ${ago(summary.startedAt, io.clock.now())}`}</Dim>
      </Line>
      <Line> </Line>
      {summary.steps.map((step) => (
        <StepRow key={step.id} step={step} row={summary.watched.rows.get(step.id) ?? { state: "waiting" }} tail="" now={now} spinner="•" links={false} ended={!running} labelWidth={stepLabelWidth(summary.steps)} columns={columnsNow(io)} {...(isImageStep(step.id) ? { subs: summary.watched.subs } : {})} />
      ))}
    </Box>,
  );

  // Printed as they are, not laid out: a message, URL or path wrapped at the terminal's width reads worse.
  const lines = [
    ...(result === undefined ? [] : deployedLines(result)),
    ...(summary.destroyed === undefined ? [] : [`  ✓ Destroyed ${plain(summary.app)} · kept ${summary.destroyed.kept.length}`]),
    ...(summary.state === "deleting" && summary.destroyed?.deleting !== undefined ? [`    Azure is still deleting the resource group ${plain(summary.destroyed.deleting.name)}`] : []),
    ...(error === undefined ? [] : [`  ✗ ${plain(error.message)} (${error.code})`, `    ${plain(error.hint ?? `run azine ${summary.operation}`)}`, ...partialLines(summary)]),
    ...(running ? [`    follow it: azine status ${summary.deployId} --follow`] : []),
    `    log ${log}`,
  ];

  io.stdout(`\n${lines.join("\n")}\n`);
}
