import { AzineError } from "./errors.ts";
import { planInfrastructure } from "./infrastructure.ts";
import { registryBuildKinds } from "./plan.ts";
import { isAppKind, isAppResource, sharesKind, targetOf, targetOfKind } from "./target.ts";

import type { ArmClient } from "./arm/client.ts";
import type { InfrastructureChoices, PlanOptions } from "./infrastructure.ts";
import type { Plan, PlanItem } from "./plan.ts";
import type { PlannedAddress } from "./planned-addresses.ts";
import type { NamedProject } from "./resource-names.ts";
import type { JobPlan } from "./job-spec.ts";
import type { AppSettings } from "./app-settings.ts";
import type { Target, TargetName } from "./target.ts";

// One Plan for several Apps: the resources the Apps share (group,
// Environment, registry, VNet, the build tools…) once, then each App's own
// (its identity, AcrPull, Reader on a Shared Environment, Container App),
// marked with the App. A deploy applies it one App at a time (`appPlan`):
// the first App makes what they share, the next find it made.

/** One App the Plan deploys: its name, the Target it runs on (the default when absent), and what `azine.json` and the source tree already say of its own resource. */
export type AppToPlan = { app: string; target?: TargetName | undefined; containerApp?: string | undefined; imageTag?: string | undefined; job?: JobPlan | undefined; settings?: AppSettings | undefined; internal?: true | undefined; keepsKeys?: true | undefined; port?: number | undefined; registryBuild?: true | undefined; addresses?: PlannedAddress[] | undefined };

/** The kinds every Preview of a Project shares, though an App owns them in production: the Preview identity and its AcrPull. */
const previewSharedKinds = new Set<string>(["identity", "pull-grant"]);

/**
 * Whether the item is one App's own, its Target's `ownKinds`; every other kind is shared by the Project's Apps, and in a
 * Preview the Preview identity's too, but for a Function App Preview's identity, its own: in its App's
 * Plan, or marked with its App once merged.
 */
function ownedByApp(plan: Plan, item: PlanItem): boolean {
  if (!isAppKind(item.kind)) return false;

  if (plan.stage.kind !== "preview" || !previewSharedKinds.has(item.kind)) return true;

  return item.app !== undefined || (plan.apps === undefined && plan.items.some((entry) => entry.kind === "function-app"));
}

/**
 * The Plan for the Project's Apps, read from Azure one App at a time and
 * merged (`mergePlans`). Refuses before any write as `planInfrastructure`
 * does, for whichever App's reading finds it first.
 */
export async function planProject(arm: ArmClient, project: NamedProject, apps: AppToPlan[], choices: InfrastructureChoices, options: PlanOptions = {}): Promise<Plan> {
  const plans: Plan[] = [];
  // A Function App among them: every App's Plan picks from the regions where Flex Consumption runs too, so they agree on one.
  const withFunctions = choices.withFunctions === true || apps.some(({ target, job }) => !sharesKind(targetOf({ target, job }), "environment"));

  for (const { app, target, containerApp, imageTag, job, settings, internal, keepsKeys, port, registryBuild, addresses } of apps) {
    const { target: _target, containerApp: _linked, imageTag: _tag, job: _job, settings: _settings, internal: _internal, keepsKeys: _keepsKeys, port: _port, addresses: _addresses, ...shared } = choices;
    // A workspace Function App built in Azure plans the registry its build runs in.
    const appOptions: PlanOptions = registryBuild === true ? { ...options, registryBuild: true } : options;

    plans.push(
      await planInfrastructure(arm, { ...project, app }, { ...shared, ...(withFunctions && { withFunctions: true as const }), ...(target !== undefined && { target }), ...(containerApp !== undefined && { containerApp }), ...(imageTag !== undefined && { imageTag }), ...(job !== undefined && { job }), ...(settings !== undefined && { settings }), ...(internal !== undefined && { internal }), ...(keepsKeys !== undefined && { keepsKeys }), ...(port !== undefined && { port }), ...(addresses !== undefined && { addresses }) }, appOptions),
    );
  }

  return mergePlans(plans);
}

/**
 * Several Apps' Plans as one: the shared items once, in the first Plan's
 * order (an item only a later Plan has, after them), then each App's own
 * items in its order, each marked with its App; notices once each. One
 * Plan is returned with its App's items marked, and nothing else changed.
 */
export function mergePlans(plans: Plan[]): Plan {
  const [first] = plans;

  if (first === undefined) throw new AzineError("INTERNAL_ERROR", "A Plan needs an App");

  const shared: PlanItem[] = [];
  const seen = new Set<string>();

  for (const plan of plans) {
    for (const item of plan.items) {
      const key = `${item.kind} ${item.id.toLowerCase()}`;

      if (ownedByApp(plan, item) || seen.has(key)) continue;

      seen.add(key);
      shared.push(item);
    }
  }

  // Providers before anything they make: a Container App after a Function App brings providers the Function App's Plan lacks.
  shared.sort((one, other) => Number(other.kind === "provider") - Number(one.kind === "provider"));

  const own = plans.flatMap((plan) => plan.items.filter((item) => ownedByApp(plan, item)).map((item): PlanItem => ({ ...item, app: plan.app })));
  const notices = plans.flatMap((plan) => plan.notices ?? []).filter((notice, index, all) => all.findIndex((other) => other.kind === notice.kind && other.message === notice.message) === index);
  const merged: Plan = { ...first, items: [...shared, ...own] };
  const registryBuilds = plans.flatMap((plan) => plan.registryBuilds ?? []);

  delete merged.notices;
  delete merged.registryBuilds;

  if (registryBuilds.length > 0) merged.registryBuilds = registryBuilds;

  if (plans.length > 1) merged.apps = plans.map((plan) => plan.app);

  if (notices.length > 0) merged.notices = notices;

  return merged;
}

/**
 * The jobs a new Environment is made for: those of the Plan when it creates
 * the Environment and no Container App of it runs there, as a
 * Functions-only Project's first job brings the Environment;
 * empty otherwise. What the Plan's Environment row gives as its reason.
 */
export function environmentForJobs(plan: Plan): string[] {
  const creates = plan.items.some((item) => item.kind === "environment" && item.action === "create");

  if (!creates || plan.items.some((item) => item.kind === "container-app")) return [];

  return plan.items.flatMap((item) => (item.kind === "job" ? [item.app ?? item.name] : []));
}

/** The Target of the App `app` in the Plan, read from its own resource's kind; undefined when the Plan holds none of its. */
function targetIn(plan: Plan, app: string): Target | undefined {
  const own = plan.items.find((item) => isAppResource(item.kind) && (item.app === undefined || item.app === app));

  return own === undefined ? undefined : targetOfKind(own.kind);
}

/**
 * Whether the App's apply makes or uses a shared item: every one for a
 * Container App, only the providers and the group for a Function App (its
 * Target's `sharedKinds`), and the registry its build runs in for a
 * workspace Function App built in Azure. An env holder running in the
 * Plan's own Environment is only for a Target that makes that Environment.
 */
function usesShared(plan: Plan, app: string, item: PlanItem): boolean {
  const target = targetIn(plan, app);

  if (target !== undefined && item.kind === "env-holder" && item.runsIn === undefined && !sharesKind(target, "environment")) return false;

  if (target === undefined || sharesKind(target, item.kind)) return true;

  return plan.registryBuilds?.includes(app) === true && registryBuildKinds.includes(item.kind);
}

/**
 * The part of a Project's Plan one App's apply runs: what the Apps share
 * that its Target uses, and that App's own items. `before` says what an
 * earlier App's apply in this deploy made of what they share, which is kept
 * as it is now (nothing sent again): `"all"` everything, or
 * the Apps applied before it, each of which made the shared items its own
 * Target uses (a Function App makes no Environment, so a Container App
 * after it still does).
 */
export function appPlan(plan: Plan, app: string, before: "all" | readonly string[]): Plan {
  const madeBefore = (item: PlanItem) => (before === "all" || before.some((earlier) => usesShared(plan, earlier, item)));

  const items = plan.items.flatMap((item): PlanItem[] => {
    if (ownedByApp(plan, item)) return item.app === undefined || item.app === app ? [item] : [];

    if (!usesShared(plan, app, item)) return [];

    if (!madeBefore(item) || item.action === "keep") return [item];

    // Made or changed by the App before: why it changed (`failed`, sent again, or its tags) is done with.
    const { reason: _done, retag: _written, ...made } = item;

    return [{ ...made, action: "keep", symbol: "=" }];
  });

  const { apps: _apps, ...rest } = plan;

  return { ...rest, app, items };
}

/**
 * The Apps of the Plan that a deploy builds, sends and changes nothing for: an App on a
 * Target that runs an image whose own items (its App resource, identity, role assignments…) are all kept, its image
 * key unchanged, and whose login's registration nothing changes. A Function App, whose code goes up on every deploy,
 * is never one.
 */
export function unchangedApps(plan: Plan): string[] {
  return (plan.apps ?? [plan.app]).filter((app) => {
    const own = plan.items.filter((item) => ownedByApp(plan, item) && (item.app === undefined || item.app === app));
    const resource = own.find((item) => isAppResource(item.kind));

    if (resource === undefined || targetOfKind(resource.kind)?.runsImage !== true) return false;

    const registrationChanges = (plan.registrations ?? []).some((entry) => (entry.action !== "keep" && [...entry.apps, ...entry.add, ...entry.remove].includes(app)) || (entry.approval?.action === "grant" && entry.apps[0] === app));

    return !registrationChanges && own.every((item) => item.action === "keep");
  });
}

