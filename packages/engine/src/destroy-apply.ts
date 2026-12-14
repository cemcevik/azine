import { containerApp, groupOf, resourceGroup, roleAssignment, sameId, tagsOnly, virtualNetworkLink, within } from "./arm/resources.ts";
import { isAppResource, targetOfKind } from "./target.ts";
import { AzineError } from "./errors.ts";
import { apiVersions } from "./api-versions.ts";
import { apiVersionOf, deleteResource, environmentHolds, runningIn, withoutGoing } from "./infrastructure.ts";
import { heldAssignment } from "./rights.ts";
import { grantId, listGrant, narrowPushGrant, pushGrant, widenPushGrant } from "./registry-access.ts";
import { builtInRole } from "./roles.ts";
import { pause } from "./deps.ts";
import { handedOver, ownerOf } from "./plan.ts";
import { changeTags } from "./shared-tags.ts";
import { purgeFailedReason, runPurge } from "./purge.ts";
import { resourceUsers } from "./shared-use.ts";
import { trackUntimedSteps, withArm } from "./steps.ts";
import { applyLoginDestroy, graphClient } from "./easy-auth.ts";
import { applyGrantDestroy } from "./ci-sign-in.ts";
import { appImagesPrefix, stageImagesPrefix, goneResource, isCiKind, isCiRow } from "./destroy.ts";
import { imageRepository, projectRepositories } from "./stage.ts";
import { removeBranchValues } from "./env-holder.ts";
import { nextOwnerIn, appsHandedTo, holds, serves, unseenReason, sharedReason, othersInZone, doorKinds, doorKeptReason, buildToolsKeptReason, followsEnvironment, withParentReason, wholeGroupDelete, wholePreviewGroup } from "./destroy-diff.ts";
import { named, nobody, pullingFrom, listJobs, pullersOf, subnetHolds, endpointsIn, othersIn } from "./destroy-reads.ts";

import type { ArmClient } from "./arm/client.ts";
import type { CloudProfile } from "./cloud.ts";
import type { EngineDeps } from "./deps.ts";
import type { KeptUri } from "./login-plan.ts";
import type { NextOwner } from "./plan.ts";
import type { PurgeOutcome } from "./purge.ts";
import type { UntimedSteps } from "./steps.ts";
import type { DestroyKind, DestroyItem, Contained, DestroyPlan, GoneResource } from "./destroy.ts";

// The destroy's apply: the Plan's steps, one resource at a time, each deciding at its turn what it finds.

/** What wiping the Project's images from a surviving registry removed: the repositories, each deleted whole, and how many manifests the registry said went, tagged or not. */
export type WipedImages = { registry: string; repositories: string[]; deleted: number };

/**
 * The wipe of the Project's images from a surviving registry, which the
 * caller runs (the engine has no registry client): every tag and the build
 * cache under `prefix`.
 */
export type ImagesWipe = (registry: { id: string; name: string; loginServer: string }, prefix: string) => Promise<WipedImages>;

export type DestroyRun = {
  cloud: CloudProfile;
  deployId: string;
  images: ImagesWipe;
  /** Aborted when the person cancels: no further request goes out, and the destroy rejects with the abort's reason. */
  signal?: AbortSignal;
};

/** A resource destroy left in Azure, and why. */
export type KeptResource = { kind: DestroyKind; id: string; name: string; reason: string };

/** A resource group whose one delete Azure accepted and goes on with, without this machine. */
export type DeletingGroup = { id: string; name: string };

export type DestroyApplied = {
  kept: KeptResource[];
  /** What a step found deleted by someone else since the Plan: a registry or Environment, or an assignment gone with its scope. */
  gone: GoneResource[];
  images: WipedImages | null;
  /** The purge of a private registry that survives: how its Job's execution ended; null when there was none. */
  purge: PurgeOutcome | null;
  /** The group deleted in one request (`wholeGroupDelete`), once Azure accepted its delete; null when the destroy went one resource at a time. */
  deleting: DeletingGroup | null;
  /** A Preview's removal: the redirect URIs it left on their registration. */
  redirectUrisKept?: KeptUri[];
};

/**
 * Whether Azure is still deleting a resource group a destroy sent its one
 * delete for: its `provisioningState` reads `Deleting`. Gone, or made
 * again since, it is done. What `azine status` (and the dashboard) shows
 * as `deleting`.
 */
export async function groupDeleting(arm: ArmClient, groupId: string): Promise<boolean> {
  const group = await arm.get(groupId, apiVersions.resourceGroup, resourceGroup);

  return group?.properties?.provisioningState.toLowerCase() === "deleting";
}

/**
 * Applies the destroy Plan one resource at a time, in its order. A
 * resource group or Environment is deleted only if it is empty when its
 * turn comes (otherwise it is kept, as is an Environment's Log Analytics);
 * a resource already gone counts as deleted. Each step's state is logged
 * as it changes, as a deploy's are.
 */
export async function applyDestroy(plan: DestroyPlan, deps: EngineDeps, run: DestroyRun): Promise<DestroyApplied> {
  // One tracker for the ARM steps and the registrations': two would each save their own copy of the run's progress over the other's.
  const steps = await trackUntimedSteps(deps, run.deployId, run.signal);
  // Each registration a step of its own. Its redirect URIs come off first, while the Apps' addresses that name them are still
  // there for a rerun to work them out from; a registration azine made is deleted last, once the Apps signing in with it are gone.
  const rows = plan.registrations ?? [];
  const logins = (action: "update" | "delete") => applyLoginDestroy(graphClient(deps, run.cloud, run.signal), deps, rows.filter((row) => row.action === action), steps);

  // The Previews' CI identity's sign-in grant first, while the identity is there.
  await applyGrantDestroy(graphClient(deps, run.cloud, run.signal), plan.signInGrants ?? [], steps);

  // The redirect URIs a Preview's removal keeps: those known while planning, then those Graph refused.
  const keptUris = [...(plan.redirectUrisKept ?? []), ...(await logins("update"))];
  const withKept = (applied: DestroyApplied): DestroyApplied => (keptUris.length === 0 ? applied : { ...applied, redirectUrisKept: keptUris });

  // The group is still being deleted: nothing to send to ARM, and the result says so.
  if (plan.deleting !== undefined) {
    await logins("delete");

    return withKept({ kept: [], gone: [], images: null, purge: null, deleting: plan.deleting });
  }

  const applied = await withArm(deps, run.cloud, run.signal, (arm) => destroySteps(arm, plan, deps, run, steps));

  await logins("delete");

  return withKept(applied);
}

/** Where the Environment went at its step: handed on, kept (still the Project's), or gone. Its Log Analytics follows it. */
export type EnvironmentOutcome = { to: NextOwner } | { kept: true } | { gone: true };

/** What a registry's or Environment's step finds at its turn. */
export type SharedFacts = {
  /** Its `azine-project` now; null once it is gone. */
  owner: string | null;
  /** The other Projects using it now, earliest first (`resourceUsers`). */
  others: NextOwner[];
  /** For a registry: the Container Apps and Jobs pulling from it now. */
  pulling: { id: string; name: string }[];
  /** How many identities holding azine's role on it this login can't see (`resourceUsers`). */
  unseen: number;
  /** How many of those are in another subscription (`resourceUsers`); none when absent. */
  elsewhere?: number;
};

/**
 * What a registry's or Environment's step does, from what it finds at its
 * turn rather than what the Plan saw. `proceed`: on to the "empty
 * afterwards" check and the delete. `wipeImages`: the registry survives a
 * Plan that deleted it, so the Project's images go first.
 */
export type SharedStep =
  | { act: "skip" }
  | { act: "gone" }
  | { act: "hand-over"; to: NextOwner; wipeImages: boolean }
  | { act: "keep"; reason: string; wipeImages: boolean }
  | { act: "proceed" };

const nobodyLeftReason = "no other Project uses it any more; destroying again deletes it";

/**
 * Decides a registry's or Environment's step. Gone: nothing to do. Kept by
 * the Plan as another Project's: left alone, unless that Project's destroy,
 * running at the same time, handed it to this one (its AcrPull or Reader
 * was still there); then it goes on, or is kept for the next destroy, as
 * nobody else would ever delete it. Handed over or deleted by the Plan: to
 * the planned Project while it still uses it, else the earliest; with
 * nobody left, a planned hand-over keeps it (deleting would be more than
 * the confirmed Plan said) and a delete still spares a registry something
 * pulls from.
 */
export function decideSharedStep(entry: DestroyItem, projectId: string, facts: SharedFacts): SharedStep {
  if (facts.owner === null) return entry.action === "keep" ? { act: "skip" } : { act: "gone" };

  const planned = facts.others.find((user) => user.projectId === entry.handTo?.projectId);
  const next = planned ?? facts.others[0];

  if (entry.action === "keep") {
    if (entry.ownership !== "shared" || facts.owner !== projectId) return { act: "skip" };

    if (next !== undefined) return { act: "hand-over", to: next, wipeImages: false };

    return { act: "keep", reason: facts.unseen > 0 ? unseenReason(facts.unseen, facts.elsewhere) : nobodyLeftReason, wipeImages: false };
  }

  const registryDeleted = entry.kind === "registry" && entry.action === "delete";

  if (next !== undefined) return { act: "hand-over", to: next, wipeImages: registryDeleted };

  if (facts.unseen > 0) return { act: "keep", reason: unseenReason(facts.unseen, facts.elsewhere), wipeImages: registryDeleted };

  if (entry.action === "hand-over") return { act: "keep", reason: nobodyLeftReason, wipeImages: false };

  return registryDeleted && facts.pulling.length > 0 ? { act: "keep", reason: serves(facts.pulling), wipeImages: true } : { act: "proceed" };
}

/** What the Log Analytics or VNet step does: `proceed` deletes it. */
export type LogsStep = { act: "skip" } | { act: "hand-over"; to: NextOwner } | { act: "keep"; reason: string } | { act: "proceed" };

/**
 * Decides the Log Analytics or VNet step (and a staging registry's, which
 * goes with its private registry as they go with theirs, `environment`
 * then being the registry's outcome): it goes with its Environment, to where
 * the Environment's step sent it (`environment`, null when that step hasn't
 * decided in this run or an earlier one). `takenBack`: the Environment the
 * Plan kept as another Project's became this one's while it was leaving.
 */
export function decideLogsStep(entry: DestroyItem, environment: EnvironmentOutcome | null, takenBack: boolean, environmentName: string): LogsStep {
  const kept: LogsStep = { act: "keep", reason: withParentReason(entry.kind, environmentName) };
  const follow = (outcome: EnvironmentOutcome): LogsStep => ("to" in outcome ? { act: "hand-over", to: outcome.to } : "kept" in outcome ? kept : { act: "proceed" });

  if (entry.action === "keep") return takenBack && environment !== null && !("gone" in environment) ? follow(environment) : { act: "skip" };

  if (entry.action === "hand-over") {
    const owner = environment === null ? entry.handTo : "to" in environment ? environment.to : undefined;

    return owner === undefined ? kept : { act: "hand-over", to: owner };
  }

  return (entry.withEnvironment === true || entry.withRegistry === true) && environment !== null ? follow(environment) : { act: "proceed" };
}

async function destroySteps(arm: ArmClient, plan: DestroyPlan, deps: EngineDeps, destroyRun: DestroyRun, steps: UntimedSteps): Promise<DestroyApplied> {
  const kept: KeptResource[] = plan.items.flatMap((entry) => (entry.symbol === "=" ? [{ kind: entry.kind, id: entry.id, name: entry.name, reason: entry.reason ?? entry.ownership }] : []));
  let images: WipedImages | null = null;
  // What its step found gone, deleted by someone else since the Plan.
  const goneHere: GoneResource[] = [];
  let purge: PurgeOutcome | null = null;
  // Not being deleted while these steps run: an earlier delete of it leaves nothing to plan. What is in another group Azure is deleting uses nothing.
  const ownGroup = `/subscriptions/${plan.subscription}/resourceGroups/${plan.resourceGroup}`;
  const staying = { staying: [ownGroup] };
  // The Preview group a whole destroy deletes in one request (`wholePreviewGroup`), when nothing came into it since the Plan (decided below).
  const previewGroup = wholePreviewGroup(plan.items);
  let previewsWhole = false;

  /** Deletes the Preview group in one request and waits until Azure has; what was in it went with it. A run cut short sends it again: a group gone counts as deleted. */
  const deleteWholeGroup = async (whole: DestroyItem): Promise<void> => {
    await steps.run(whole.id, async () => {
      deps.logger.log("info", "apply.step", { kind: whole.kind, id: whole.id, action: "delete-group" });

      await arm.delete(whole.id, apiVersions.resourceGroup);
    });

    for (const entry of plan.items) if (entry !== whole && entry.action === "delete" && within(entry.id, whole.id) && !steps.done(entry.id)) await steps.run(entry.id, () => Promise.resolve());
  };

  /** Replaces the kept reason the Plan gave a resource with the one its step found; null: it is gone. */
  const keptInstead = (entry: DestroyItem, reason: string | null) => {
    const index = kept.findIndex((resource) => resource.id === entry.id);

    if (index !== -1) kept.splice(index, 1);

    if (reason === null) return;

    kept.push({ kind: entry.kind, id: entry.id, name: entry.name, reason });
    deps.logger.log("info", "destroy.kept", { kind: entry.kind, id: entry.id, reason });
  };

  /** Whether this destroy, or an earlier interrupted run of it, deleted the resource or the one it is under (a VNet's subnet): Azure's lists can still name it for a moment. */
  const deletedHere = (id: string) =>
    plan.items.some((item) => item.action === "delete" && item.kind !== "resource-group" && [item.id, ...(item.parts ?? [])].some((deleted) => within(id, deleted)) && steps.done(item.id)) &&
    !kept.some((resource) => sameId(resource.id, id));

  /** What is still in a resource group or Environment, besides itself and what this destroy deleted. */
  const stillHolds = async (entry: DestroyItem): Promise<Contained[]> => {
    const found =
      entry.kind === "environment"
        ? await environmentHolds(arm, plan.subscription, entry.id, staying)
        : entry.kind === "dns-zone"
          ? await othersIn(arm, entry.id, null)
          : entry.kind === "subnet"
            ? await subnetHolds(arm, entry.id)
            : await arm.list(`${entry.id}/resources`, apiVersions.resourceGroup, named).catch((error: Error) => {
            // A group gone already holds nothing.
            if (error instanceof AzineError && error.details?.status === 404) return [];

            throw error;
          });

    return found.filter((resource) => resource.id.toLowerCase() !== entry.id.toLowerCase() && !deletedHere(resource.id));
  };

  /**
   * What uses a part of the VNet's door now, besides what this destroy
   * deleted: an endpoint's, what in the Environment pulls from the
   * registry; a link's, the VNet's endpoints to registries; a zone's, the
   * records and links in it.
   */
  const doorUsersNow = async (entry: DestroyItem): Promise<Contained[]> => {
    if (entry.kind === "dns-zone") return othersIn(arm, entry.id, null);

    if (entry.kind === "dns-zone-link") {
      const vnet = (await arm.get(entry.id, apiVersions.privateDns, virtualNetworkLink))?.properties?.virtualNetwork?.id;

      return vnet === undefined ? [] : endpointsIn(arm, vnet, groupOf(environmentStep?.id ?? entry.id));
    }

    if (environmentStep === undefined) return [];

    const [apps, jobs] = await Promise.all([arm.list(`/subscriptions/${plan.subscription}/providers/Microsoft.App/containerApps`, apiVersions.containerApp, containerApp), listJobs(arm, plan.subscription)]);

    return withoutGoing(arm, pullingFrom(runningIn([...apps, ...jobs], environmentStep.id), plan.registry?.loginServer ?? null), staying);
  };

  /** The Project's images wiped from a registry that survives a Plan that deleted it (a private one's leftovers, from its staging registry). */
  const wipeImages = async () => {
    const from = wipedFrom(plan);
    const loginServer = from?.loginServer;

    if (from !== null && loginServer !== undefined && loginServer !== null) {
      const prefix = projectRepositories(plan.projectId);

      images = await withWipeRights(arm, deps, destroyRun.signal, { registryId: from.id, abac: from.abac === true, projectId: plan.projectId, prefix, whole: true }, () => destroyRun.images({ ...from, loginServer }, prefix));
    }
  };

  /** Hands a resource on to `owner`, unless an earlier run of this destroy did. Returns the kept reason, null when it is gone. */
  const handOn = async (entry: DestroyItem, owner: NextOwner): Promise<string | null> => {
    const { kind } = entry;

    // Nothing of CI's is handed on: it is the Project's alone.
    if (kind === "images" || kind === "env-values" || isCiKind(kind)) return null;

    const outcome = await changeTags(arm, entry.id, apiVersionOf(kind), (tags) => (ownerOf(tags) === plan.projectId ? handedOver(tags, owner) : null));

    return outcome === "gone" ? null : sharedReason(owner.app, owner.projectId);
  };

  /** What a registry's or Environment's step finds now; only what its decision needs is read. */
  const sharedFacts = async (entry: DestroyItem, kind: "registry" | "environment"): Promise<SharedFacts> => {
    const found = await arm.get(entry.id, apiVersionOf(kind), tagsOnly);
    // Gone: null; azine's tag missing: nobody's, so not this Project's.
    const owner = found === null ? null : (ownerOf(found.tags ?? {}) ?? "");

    // Another Project's, still: nothing more to read.
    if (owner === null || (entry.action === "keep" && owner !== plan.projectId)) return { owner, others: [], pulling: [], unseen: 0 };

    const { users, unseen, elsewhere } = await resourceUsers(arm, plan.subscription, entry.id).catch((error: Error) => {
      if (error instanceof AzineError && error.details?.status === 404) return nobody;

      throw error;
    });

    const others = users.filter((user) => user.projectId !== plan.projectId);

    if (kind !== "registry" || entry.action !== "delete" || others.length > 0 || unseen > 0) return { owner, others, pulling: [], unseen, elsewhere };

    // Whatever pulls from it now keeps it, the Project's own App too: one still there wasn't deleted first (the group's one delete deletes it after the registry).
    // One this destroy deleted doesn't: Azure lists a deleted Container App for about 8 s after its delete's 202 (observed on real Azure).
    const pullers = pullingFrom(await pullersOf(arm, plan.subscription, entry.id), plan.registry?.loginServer ?? null).filter((user) => !deletedHere(user.id));

    return { owner, others, pulling: await withoutGoing(arm, pullers, staying), unseen };
  };

  const environmentStep = plan.items.find((item) => item.kind === "environment");
  const environmentName = environmentStep?.name ?? "the Environment";
  const registryStep = plan.items.find((item) => item.kind === "registry");
  // Where the Environment and the registry went, once their steps decided in this run.
  const went: Partial<Record<"environment" | "registry", EnvironmentOutcome>> = {};

  /** Where the Environment or registry went: decided in this run, or read from Azure when an earlier, interrupted run took its step. */
  const outcomeOf = async (kind: "environment" | "registry"): Promise<EnvironmentOutcome | null> => {
    const step = kind === "environment" ? environmentStep : registryStep;
    const decided = went[kind];

    if (decided !== undefined) return decided;

    if (step === undefined || !steps.done(step.id)) return null;

    const found = await arm.get(step.id, apiVersionOf(kind), tagsOnly);
    const tags = found === null ? null : (found.tags ?? {});
    const owner = tags === null ? null : ownerOf(tags);
    // Its tags carry the Project alone: the App is the one the Plan handed it to, when it went there.
    const app = step.handTo?.projectId === owner ? step.handTo.app : null;
    const outcome: EnvironmentOutcome = tags === null ? { gone: true } : owner === plan.projectId || owner === null ? { kept: true } : { to: { projectId: owner, app } };

    went[kind] = outcome;

    return outcome;
  };

  /** One item of the Plan, applied as its turn comes. */
  const applyItem = async (entry: DestroyItem): Promise<void> => {
    if (steps.done(entry.id)) return;

    // The Preview group azine made goes in one request at its turn, everything in it along.
    if (previewsWhole && previewGroup !== null && within(entry.id, previewGroup.id)) {
      if (entry === previewGroup) await deleteWholeGroup(previewGroup);

      return;
    }

    // `destroy --app` keeps what it keeps as it is: the shared resources and the other Apps stay the Project's, and nothing is handed on.
    if (plan.only !== undefined && entry.action === "keep") return;

    // The build tools go with their registry, and nothing deletes them on their own: kept when the registry was kept at its turn after all.
    if (entry.kind === "build-tools") {
      if (entry.action !== "delete") return;

      // A staging registry's (a private registry's builds run there): kept when its step kept it, or never ran.
      const staging = plan.items.find((item) => item.kind === "staging-registry" && within(entry.id, item.id));

      if (staging !== undefined) {
        if (!steps.done(staging.id) || kept.some((resource) => sameId(resource.id, staging.id))) keptInstead(entry, buildToolsKeptReason);
        else await steps.run(entry.id, () => Promise.resolve());

        return;
      }

      const registryOutcome = await outcomeOf("registry");

      if (registryOutcome !== null && !("gone" in registryOutcome)) keptInstead(entry, buildToolsKeptReason);
      else await steps.run(entry.id, () => Promise.resolve());

      return;
    }

    if (entry.kind === "registry" || entry.kind === "environment") {
      const decision = decideSharedStep(entry, plan.projectId, await sharedFacts(entry, entry.kind));

      if (decision.act === "skip") return;

      if (decision.act === "gone") {
        keptInstead(entry, null);
        went[entry.kind] = { gone: true };

        // Deleted by someone else since the Plan: already gone, as the Plan says of one gone before it.
        if (entry.action !== "keep") goneHere.push(goneResource(entry));

        return;
      }

      if (decision.act !== "proceed") {
        await steps.run(entry.id, async () => {
          deps.logger.log("info", "apply.step", { kind: entry.kind, id: entry.id, action: decision.act });

          if (decision.wipeImages) await wipeImages();

          keptInstead(entry, decision.act === "keep" ? decision.reason : await handOn(entry, decision.to));
        });

        went[entry.kind] = decision.act === "keep" ? { kept: true } : { to: decision.to };

        return;
      }
    }

    if (followsEnvironment.has(entry.kind) || entry.kind === "staging-registry") {
      // The Environment's (or registry's) step came first: kept by the Plan, it ran only when it was taken back.
      const parent = entry.kind === "staging-registry" || entry.withRegistry === true ? "registry" : "environment";
      const parentStep = parent === "registry" ? registryStep : environmentStep;
      const takenBack = parentStep?.action === "keep" && steps.done(parentStep.id);
      const decision = decideLogsStep(entry, await outcomeOf(parent), takenBack, parentStep?.name ?? environmentName);

      if (decision.act === "skip") return;

      if (decision.act === "keep" && entry.action === "delete") {
        keptInstead(entry, decision.reason);

        return;
      }

      if (decision.act !== "proceed") {
        await steps.run(entry.id, async () => {
          deps.logger.log("info", "apply.step", { kind: entry.kind, id: entry.id, action: decision.act });
          keptInstead(entry, decision.act === "keep" ? decision.reason : await handOn(entry, decision.to));
        });

        return;
      }
    }

    if (entry.action === "keep") return;

    // A private registry's images: a Job in the Environment deletes them from inside its network; one that fails leaves them, and the destroy goes on.
    if (entry.kind === "images" && entry.purge !== undefined) {
      const { job, environment, location } = entry.purge;
      const registry = plan.registry;

      if (registry === null) return;

      // The group's one delete takes a Job inside it along; otherwise the Job goes now, or it would keep the Environment.
      const deleteJob = !oneRequest || group === null || !within(job, group.id);

      const ended = await steps.run(entry.id, () => {
        deps.logger.log("info", "apply.step", { kind: entry.kind, id: entry.id, action: "purge", job });

        return runPurge(arm, { project: { projectId: plan.projectId, stage: plan.stage, app: plan.app }, repositories: removedRepositories(plan), jobId: job, environmentId: environment, location, registry, deleteJob }, deps, destroyRun.signal);
      });

      purge = ended;

      if (ended.status === "failed") {
        keptInstead(entry, purgeFailedReason(registry.name, ended.failure ?? "the purge failed"));
        // The checklist's row says why, in the Job's words when its log could be read; after the kept entry, so the row ends failed.
        deps.logger.log("warn", "destroy.purge.failed-step", { id: entry.id, reason: ended.reason ?? ended.failure ?? "the purge failed" });
      }

      return;
    }

    // A part of the VNet's door: read again at its turn, handed to a Project now using it, kept for what else uses it, deleted once nothing does.
    if (doorKinds.has(entry.kind)) {
      const left = (await doorUsersNow(entry)).filter((resource) => !sameId(resource.id, entry.id) && !deletedHere(resource.id));

      if (left.length > 0) {
        const next = entry.ownership === "owned" ? nextOwnerIn(left, plan.projectId, appsHandedTo(plan.items)) : undefined;

        if (next === undefined) keptInstead(entry, doorKeptReason(entry.kind, left, []));
        else
          await steps.run(entry.id, async () => {
            deps.logger.log("info", "apply.step", { kind: entry.kind, id: entry.id, action: "hand-over" });
            keptInstead(entry, await handOn(entry, next));
          });

        return;
      }
    }

    // A group azine made: read again at its turn, handed to a Project still in it, deleted once empty.
    if (entry.kind === "resource-group") {
      const left = await stillHolds(entry);
      const next = nextOwnerIn(left, plan.projectId, appsHandedTo(plan.items));

      if (left.length > 0) {
        if (next === undefined) keptInstead(entry, holds(left.map((resource) => resource.name)));
        else
          await steps.run(entry.id, async () => {
            deps.logger.log("info", "apply.step", { kind: entry.kind, id: entry.id, action: "hand-over" });
            keptInstead(entry, await handOn(entry, next));
          });

        return;
      }
    }

    if (entry.ifEmpty === true && entry.kind !== "resource-group") {
      const left = await stillHolds(entry);

      if (left.length > 0) {
        keptInstead(entry, entry.kind === "dns-zone" ? othersInZone(left) : holds(left.map((resource) => resource.name)));

        if (entry.kind === "environment") went.environment = { kept: true };

        return;
      }
    }

    const ended = await steps.run(entry.id, () => {
      deps.logger.log("info", "apply.step", { kind: entry.kind, id: entry.id, action: entry.action });

      return destroyOne(arm, plan, entry, destroyRun, deps);
    });

    // An assignment whose scope was deleted meanwhile went with it: already gone.
    if (ended.ended === "scope-gone") goneHere.push(goneResource(entry));
    else if (ended.ended === "wiped") images = ended.images;

    if (entry.kind === "environment" || entry.kind === "registry") went[entry.kind] = { gone: true };
  };

  /**
   * Whether the group may still go in one request: nobody put anything in
   * it, started running something in its Environment, or started using its
   * registry or Environment since the Plan (each is read again now, as the
   * per-resource steps read theirs at their turn).
   */
  const stillWhole = async (group: DestroyItem): Promise<boolean> => {
    // A resource under one the Plan deletes (a VNet's subnet) goes with it.
    const deleted = (id: string) => plan.items.some((item) => item.action === "delete" && item.kind !== "resource-group" && [item.id, ...(item.parts ?? [])].some((gone) => within(id, gone)));
    const foreign = (found: Contained[]) => found.some((resource) => !sameId(resource.id, group.id) && !deleted(resource.id));

    if (foreign(await stillHolds(group))) return false;

    for (const entry of plan.items) {
      if ((entry.kind !== "registry" && entry.kind !== "environment") || !within(entry.id, group.id)) continue;

      const facts = await sharedFacts(entry, entry.kind);
      // The Project's own Container App still pulls from its registry: it goes with the group.
      const decision = decideSharedStep(entry, plan.projectId, { ...facts, pulling: facts.pulling.filter((app) => !deleted(app.id)) });

      if (decision.act !== "proceed" && decision.act !== "gone") return false;

      if (entry.kind === "environment" && foreign(await environmentHolds(arm, plan.subscription, entry.id, staying))) return false;
    }

    return true;
  };

  // CI's rows go first, one at a time, however the group goes: the CI role is PUT at the group yet isn't in it, so the group's one
  // delete would leave it, and Azure won't delete a role still assigned (Learn, "Troubleshoot Azure RBAC", "Unable to delete a custom role", read 2026-11-21).
  for (const entry of plan.items) if (isCiRow(entry)) await applyItem(entry);

  // The Preview group azine made goes in one request too, once what CI had in it is gone. Its delete is awaited, unlike the own
  // group's: production's Environment, which its Previews run in, can't be deleted while they are there, nor can the own group's delete take it.
  if (previewGroup !== null) {
    previewsWhole = steps.done(previewGroup.id) || (await stillWhole(previewGroup));

    if (!previewsWhole) deps.logger.log("info", "destroy.one-at-a-time", { id: previewGroup.id, reason: "something in the Preview group is no longer the Project's alone" });
  }

  const group = wholeGroupDelete(plan.items, ownGroup);
  // Whether the group goes in one request, taking a purge Job inside it along.
  const oneRequest = group !== null && (steps.done(group.id) || (await stillWhole(group)));

  if (group !== null && oneRequest) {
    // Nothing is deleted under a running App: an owned registry outside the group (one in another subscription, handed to this Project) waits for the Project's own Container App, which pulls from it, to go first, on its own and awaited. Should that delete fail, the registry and the group stay.
    const app = plan.items.find((item) => isAppResource(item.kind) && item.action === "delete" && within(item.id, group.id));

    if (app !== undefined && plan.items.some((item) => item.kind === "registry" && item.action === "delete" && !within(item.id, group.id))) await applyItem(app);

    // What lies outside the group goes on its own first; then the group, with everything in it, in one request Azure finishes.
    for (const entry of plan.items) if (!within(entry.id, group.id)) await applyItem(entry);

    // A run cut short by a sleep, its group delete already accepted, sends nothing more.
    const sent = steps.done(group.id) ? "accepted" : await steps.run(group.id, async () => {
      deps.logger.log("info", "apply.step", { kind: group.kind, id: group.id, action: "delete-group" });

      return arm.startDelete(group.id, apiVersions.resourceGroup);
    });

    // What was in the group went with it.
    for (const entry of plan.items) if (entry !== group && entry.action === "delete" && within(entry.id, group.id) && !steps.done(entry.id)) await steps.run(entry.id, () => Promise.resolve());

    const deleting = sent === "accepted" ? { id: group.id, name: group.name } : null;

    if (deleting !== null) deps.logger.log("info", "destroy.deleting", deleting);

    await narrowKeptPushGrants(arm, plan, deps);

    return { kept, gone: goneHere, images, purge, deleting };
  }

  if (group !== null) deps.logger.log("info", "destroy.one-at-a-time", { id: group.id, reason: "something in the group is no longer the Project's alone" });

  for (const entry of plan.items) await applyItem(entry);

  await narrowKeptPushGrants(arm, plan, deps);

  return { kept, gone: goneHere, images, purge, deleting: null };
}

/**
 * A whole destroy takes the Project's prefix out of the login's push grant on
 * each ABAC registry that stays (a Shared or staging one), deleting the grant
 * with its last prefix.
 * The wipe narrows only the registry it wipes, and only when it runs; a
 * second narrow finds the prefix gone and sends nothing. A failure leaves
 * the grant as a warning: the registry's images are gone either way.
 */
async function narrowKeptPushGrants(arm: ArmClient, plan: DestroyPlan, deps: EngineDeps): Promise<void> {
  if (plan.only !== undefined || plan.stage.kind === "preview") return;

  const kept = [plan.registry, plan.staging ?? null].filter((registry) => registry !== null && registry.abac === true && !plan.items.some((entry) => entry.action === "delete" && sameId(entry.id, registry.id)));

  if (kept.length === 0) return;

  const signedIn = await arm.login();

  if (signedIn === null) return;

  const { objectId: login, principalType } = signedIn;
  const prefix = projectRepositories(plan.projectId);

  for (const registry of kept) {
    if (registry === null) continue;

    const id = await grantId(registry.id, login, pushGrant(prefix));
    const subscription = registry.id.split("/")[2] ?? "";
    const roleDefinitionId = `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${builtInRole.repositoryContributor.id}`;

    await narrowPushGrant(arm, { id, roleDefinitionId, principal: login, principalType, prefix }).catch((error: Error) => deps.logger.log("warn", "destroy.push-grant-left", { id, message: error.message }));
  }
}

/** How a step of the destroy ended: done, a role assignment found gone with its scope (`deleteResource`'s `"scope-gone"`), or the images' wipe with what it removed. */
type StepEnded = { ended: "done" } | { ended: "scope-gone" } | { ended: "wiped"; images: WipedImages };

const stepDone: StepEnded = { ended: "done" };

/** One step of the destroy. */
async function destroyOne(arm: ArmClient, plan: DestroyPlan, entry: DestroyItem, destroyRun: DestroyRun, deps: EngineDeps): Promise<StepEnded> {
  if (entry.kind === "images") {
    const from = wipedFrom(plan);

    if (from === null) return stepDone;

    const { loginServer } = from;

    if (loginServer === null) throw new AzineError("AZURE_OPERATION_FAILED", `The registry ${from.name} has no login server, so azine can't reach its images`, { retryable: true });

    // A Preview's go under its own prefix (`preview rm`); production's whole destroy takes every one of the Project's.
    const prefix = plan.only === undefined ? stageImagesPrefix(plan.projectId, plan.stage) : appImagesPrefix(plan.projectId, plan.only);
    const whole = plan.only === undefined && plan.stage.kind !== "preview";

    const images = await withWipeRights(arm, deps, destroyRun.signal, { registryId: from.id, abac: from.abac === true, projectId: plan.projectId, prefix, whole }, () => destroyRun.images({ ...from, loginServer }, prefix));

    return { ended: "wiped", images };
  }

  // A Preview's own values come off the env holder, which stays for the other Previews (`preview rm`).
  if (entry.kind === "env-values") {
    if (plan.stage.kind === "preview") await removeBranchValues(arm, entry.id, plan.stage.branch);

    return stepDone;
  }

  // CI's role definition goes by its ID at the group it was PUT at, as ci init reads it there (that real Azure deletes it there is not yet checked).
  if (entry.kind === "ci-role") {
    await arm.delete(entry.id, apiVersions.permissions);

    return stepDone;
  }

  // Only deletes are left: a hand-over is its own step. A Target removes its own App.
  // CI's assignments and identities are deleted as the Apps' are.
  const kind = entry.kind === "ci-assignment" ? "pull-grant" : entry.kind === "ci-identity" ? "identity" : entry.kind;
  const target = targetOfKind(kind);

  if (target !== undefined) {
    await target.destroy(arm, entry.id);

    return stepDone;
  }

  return (await deleteResource(arm, kind, entry.id)) === "scope-gone" ? { ended: "scope-gone" } : stepDone;
}

/** The repositories a purge deletes: each removed App's in the Plan's Stage (an older Plan names its one App as `app`), and each Preview's App the Plan removes. */
function removedRepositories(plan: DestroyPlan): string[] {
  const previews = plan.items.flatMap(({ kind, action, preview, app }) =>
    kind === "container-app" && action === "delete" && preview?.branch !== undefined && preview.name !== undefined && app !== undefined ? [imageRepository(plan.projectId, { kind: "preview", branch: preview.branch, name: preview.name }, app)] : [],
  );

  return [...new Set([...(plan.apps ?? [plan.app]).map((app) => imageRepository(plan.projectId, plan.stage, app)), ...previews])];
}

/** The registry the Project's images are wiped from: its own, or a private one's staging registry. */
function wipedFrom(plan: DestroyPlan): DestroyPlan["registry"] {
  return plan.staging === undefined ? plan.registry : plan.staging;
}

/** How long a registry may still refuse a wipe after azine gave the login a role there: the Catalog Lister took about 75 s (observed). */
const grantSettles = { every: 15_000, within: 180_000 };

/**
 * Runs a wipe of the images under `at.prefix` with the rights it needs in a
 * registry in ABAC mode: Repository Contributor on
 * the Project's repositories and the Catalog Lister, which a login that
 * never deployed doesn't hold. It adds the Project's prefix to the login's
 * one push grant (`widenPushGrant`) and gives itself the Lister when
 * missing, waits out a refusal while they take effect, and takes them back
 * after, as the purge Job does with AcrDelete. A whole destroy also takes
 * the Project's prefix out of the push grant its deploys gave the login,
 * deleting it when it was the last, the registry staying. A grant Azure
 * refuses leaves the wipe to say what it lacks. A classic registry, or a
 * login whose token names no object ID, wipes as it is.
 */
async function withWipeRights<T>(arm: ArmClient, deps: EngineDeps, signal: AbortSignal | undefined, at: { registryId: string; abac: boolean; projectId: string; prefix: string; whole: boolean }, wipe: () => Promise<T>): Promise<T> {
  const signedIn = at.abac ? await arm.login() : null;

  if (signedIn === null) return wipe();

  const { objectId: login, principalType } = signedIn;

  const prefix = projectRepositories(at.projectId);
  const [pushId, listId] = await Promise.all([grantId(at.registryId, login, pushGrant(prefix)), grantId(at.registryId, login, listGrant)]);

  const [pushHeld, listHeld] = await Promise.all([
    heldAssignment(arm, at.registryId, login, builtInRole.repositoryContributor.id, pushId, at.registryId, at.prefix),
    heldAssignment(arm, at.registryId, login, builtInRole.catalogLister.id, listId),
  ]);

  const subscription = at.registryId.split("/")[2] ?? "";
  const roleDefinitionId = (role: string) => `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${role}`;

  const edit = { id: pushId, roleDefinitionId: roleDefinitionId(builtInRole.repositoryContributor.id), principal: login, principalType, prefix };

  const refused = (id: string, role: string) => (error: Error) => {
    deps.logger.log("warn", "destroy.wipe.grant-refused", { id, role, message: error.message });

    return false;
  };

  const widened = pushHeld === null && (await widenPushGrant(arm, { ...edit, operation: "destroy" }).then(() => true, refused(pushId, builtInRole.repositoryContributor.name)));

  const listed =
    listHeld === null && (await arm.put(listId, apiVersions.roleAssignment, { properties: { roleDefinitionId: roleDefinitionId(builtInRole.catalogLister.id), principalId: login, principalType } }, roleAssignment).then(() => true, refused(listId, listGrant.role.name)));

  // A role just given takes a while to reach the registry: a refusal then is waited out.
  const settled = async (): Promise<T> => {
    for (let waited = 0; ; waited += grantSettles.every) {
      try {
        return await wipe();
      } catch (error) {
        if (!(widened || listed) || waited >= grantSettles.within || !(error instanceof AzineError) || error.details?.["status"] !== 401) throw error;

        deps.logger.log("info", "destroy.wipe.waiting-for-grant", { waited });
        await pause(deps.clock, grantSettles.every, signal);
      }
    }
  };

  const left = (id: string) => (error: Error) => deps.logger.log("warn", "destroy.wipe.grant-left", { id, message: error.message });

  try {
    return await settled();
  } finally {
    if (widened || (at.whole && pushHeld !== null && pushHeld.id.toLowerCase() === pushId.toLowerCase())) await narrowPushGrant(arm, edit).catch(left(pushId));

    if (listed) await arm.delete(listId, apiVersions.roleAssignment).catch(left(listId));
  }
}
