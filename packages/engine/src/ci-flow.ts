import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { groupOf, nameOf } from "./arm/resources.ts";
import { applyCiPlan, ciRightsNeeded, ciRegistryIds, projectedCiSetup, readCiSetup, subscriptionTenant } from "./ci-apply.ts";
import { ciPlanChangesAzure, diffCiPlan, secretPlanItems, workflowPlanItem } from "./ci-plan.ts";
import { ciNames, ciSetup, registryWidePush } from "./ci-setup.ts";
import { applySignIn, environmentWildcard, grantRemovalRows, readSignIn, removeGrant, signInDroppedRow, signInOnAdded, signInPlan } from "./ci-sign-in.ts";
import { ciWorkflow } from "./ci-workflow.ts";
import { AzineError } from "./errors.ts";
import { checkPreviewGroup } from "./infrastructure.ts";
import { madeForProject } from "./plan.ts";
import { plain } from "./plain.ts";
import { productionDeployed } from "./project-status.ts";
import { requiredTags } from "./required-tags.ts";
import { checkRights } from "./rights.ts";
import { builtInRole } from "./roles.ts";

import type { ArmClient } from "./arm/client.ts";
import type { CiIdentityIds, CiRead } from "./ci-apply.ts";
import type { CiPlan, CiPlanItem } from "./ci-plan.ts";
import type { CiPlace, CiRepo, CiSetup, CiStage } from "./ci-setup.ts";
import type { SignInPlan, SignInRead } from "./ci-sign-in.ts";
import type { GraphClient } from "./graph/client.ts";
import type { SignIn } from "./login-plan.ts";
import type { ProjectTags } from "./project-tags.ts";
import type { PlanItem, PlanNotice, ResourceKind, Tags } from "./plan.ts";
import type { RequiredTags } from "./required-tags.ts";
import type { Naming } from "./resource-names.ts";
import type { AppToRead } from "./project-status.ts";
import type { RightNeeded } from "./rights.ts";
import type { CiRun } from "./next-step.ts";

// CI's setup as one flow: `ci init` and `ci update` run the same four calls.
// The gate first, then every read once (`readCi`), then the Plan (`planCi`),
// pure and cheap, so a caller that changes a choice plans again on the same
// reading, then the writes (`applyCi`). Callers keep their own flags,
// questions, confirms, azine.json, the repository lookup and the workflow file:
// this takes the file's text and hands back the one to write.

/** The ports the flow reads and writes through. */
export type CiPorts = { arm: ArmClient; graph: GraphClient };

/** Production as azine.json places it: where CI deploys, and the names of its Environment and registries. */
export type CiProduction = { subscription: string; resourceGroup: string; region: string; environment?: string | undefined; registry?: string | undefined; stagingRegistry?: string | undefined };

/** What `readCi` reads for. */
export type CiInput = {
  /** Which Project, and how its resources are named. */
  naming: Naming;
  production: CiProduction;
  /** The Preview group CI's Previews go in; null with Previews off. */
  previewGroup: { subscription: string; name: string } | null;
  repository: CiRepo;
  /** The Project's own tags, azine.json's: on whatever CI's setup makes, and on what is there. */
  tags?: ProjectTags | undefined;
  /** Whether Previews sign in (azine.json's `ci.signIn` or the default for Apps with a login): the sign-in reads are made only then. */
  signsIn: boolean;
  /**
   * As Previews go off on a setup that had them: the Preview
   * group the Previews' CI identity is in, and whether it holds the
   * `per-preview` sign-in grant (azine.json's `ci.signIn` before this run).
   */
  previewsOff?: { group: string; grant: boolean } | null | undefined;
  /** The registrations the Project's Apps sign in with, by client ID. */
  registrations: { clientId: string; name: string; apps: string[] }[];
  /** The registrations the Previews' CI identity holds the `per-preview` grant on and the Previews stop signing in with in this run, as they move to others: the grant comes off each. */
  left?: { clientId: string; name: string; apps: string[] }[] | undefined;
  /** The registrations the Previews will sign in with that `ci init` makes after its confirm, by name, for the sign-in question. */
  made?: { name: string; apps: string[] }[] | undefined;
  /** The tenant to name when ARM doesn't say the subscription's: the login's first. */
  tenantFallback: string | undefined;
  /**
   * Push and delete on a whole registry for the Previews' CI identity:
   * whether the Project's owner accepted it
   * (`--accept-registry-wide-push`, azine.json's `ci.registryWidePush`), and
   * the run REGISTRY_PUSH_UNSCOPED's ways out are given for. Every caller
   * says, so none plans the two assignments unasked.
   */
  registryWidePush: { accepted: boolean; run: CiRun };
};

/** What the sign-in choice reads: Graph's answers, the wildcard line, the Previews' CI identity's name, and the Apps that sign in. */
export type CiSignInReading = { read: SignInRead; line: string | null; identity: string; apps: string[] };

/** Everything `readCi` read: the setup and what exists of it, the tenant the workflow signs in to, and the sign-in reads (null when Previews don't sign in). */
export type CiReading = {
  place: CiPlace;
  repository: CiRepo;
  setup: CiSetup;
  read: CiRead;
  tenantId: string;
  signIn: CiSignInReading | null;
  /** The registry the Previews' CI identity gets push and delete on as a whole, by resource ID, accepted by the Project's owner; null when it gets none such. */
  registryWidePush: string | null;
  /** The `per-preview` grant the Previews' CI identity holds as Previews go off, as Graph answered; absent otherwise. */
  retiredGrant?: { read: SignInRead; identity: string } | undefined;
  /** The grant on the registrations the Previews leave (`CiInput.left`); absent without one. */
  leftGrant?: { read: SignInRead; identity: string } | undefined;
};

/** The choices a Plan is made from, which a caller may change and plan again. */
export type CiChoices = {
  /** How Previews sign in, as chosen now; undefined when they don't. */
  signIn: SignIn | undefined;
  /** How azine.json said they sign in before this run. */
  savedSignIn: SignIn | undefined;
  /** The workflow file: the text the repository holds (null for none), the runner label, the Project's folder in the repository, azine's version. */
  workflow: { existing: string | null; runner: string; folder: string; version: string };
  /** For a Template, whose workflow reads its deployment from GitHub secrets: the names of those the repository has. Absent for any other Project, whose workflow holds the IDs. */
  savedSecrets?: readonly string[] | undefined;
};

/** The CI Plan and what applying it needs. */
export type CiPlanned = {
  reading: CiReading;
  choices: CiChoices;
  /** The rows on Azure alone, which `applyCiPlan` carries out. */
  azurePlan: CiPlan;
  signIn: SignInPlan | null;
  /** The whole Plan as shown: Azure's rows, the sign-in rows, a Template's GitHub secrets and the workflow file's. */
  plan: CiPlan;
  /** Whether the Plan changes anything in Azure or Entra. */
  changesAzure: boolean;
  /** The rights the Plan's changing rows need, checked before any write. */
  rights: RightNeeded[];
  /** The groups the CI identities are in, by name. */
  groups: string[];
  /** Those groups and the ones holding the CI grants' scopes: where a login missing rights needs Owner. */
  owned: string[];
  /** The workflow file azine writes, once every CI identity it names has a client ID; null while one is still to be made. A Template's names none. */
  workflow: string | null;
};

/** What `applyCi` did. */
export type CiApplied = {
  ids: Record<CiStage, CiIdentityIds | undefined>;
  /** How Previews sign in now, for azine.json: a refused grant falls back to `wildcard`. */
  signIn: SignIn | undefined;
  signInNotices: ({ kind: string; message: string } | PlanNotice)[];
  /** Whether Azure was changed, so a new role may take minutes to work. */
  azureChanged: boolean;
  /** The workflow file to write. */
  workflow: string;
  /** The Preview group as azine.json links it (`existing` when someone else made it); null with Previews off. */
  previewGroup: { name: string; existing: boolean } | null;
};

/**
 * CI deploys to a Project a person deployed first, never its first deploy:
 * NOT_DEPLOYED unless an App of it runs in production's group, read from
 * Azure, since azine.json outlives a destroy.
 */
export async function checkCiDeployed(arm: ArmClient, project: { projectId: string; name: string; production: Pick<CiProduction, "subscription" | "resourceGroup">; apps: AppToRead[] }): Promise<void> {
  if (await productionDeployed(arm, { ...project.production, projectId: project.projectId }, project.apps)) return;

  throw new AzineError("NOT_DEPLOYED", `${plain(project.name)} has no App on Azure in production's resource group ${plain(project.production.resourceGroup)}; nothing was written`, {
    next: { kind: "deploy-before-ci" },
  });
}

/**
 * Every read CI's Plan needs, in order: the registries, the Preview group
 * (PREVIEW_GROUP_MISSING before any read in it, as a Preview deploy's),
 * what exists of the setup, the subscription's tenant, then the sign-in
 * reads (Graph only for a Project with a registration).
 */
export async function readCi(ports: CiPorts, input: CiInput, options: CiReadOptions = {}): Promise<CiReading> {
  const { arm } = ports;
  const { production, previewGroup } = input;
  // Production's CI identity too gets grants in an ABAC registry, so the registries are read with or without Previews.
  const registries = await ciRegistryIds(arm, production);

  const { naming } = input;
  const { projectId } = naming;

  const place: CiPlace = {
    projectId,
    names: await ciNames(arm, naming, { subscription: production.subscription, productionGroup: production.resourceGroup, previewGroup: previewGroup?.name ?? input.previewsOff?.group ?? null, registry: registries.registry }),
    subscription: production.subscription,
    productionGroup: production.resourceGroup,
    previewGroup: previewGroup?.name ?? null,
    location: production.region,
    environment: production.environment ?? null,
    ...registries,
    tags: input.tags,
    ...(previewGroup === null && input.previewsOff != null && { retiredPreviewGroup: input.previewsOff.group }),
  };

  // Before the Plan and any write: never the two assignments unasked.
  const widePush = registryWidePush(place);

  if (widePush !== null && !input.registryWidePush.accepted) throw registryPushUnscoped(widePush, input.registryWidePush.run);

  if (previewGroup !== null) await checkPreviewGroup(arm, previewGroup.subscription, previewGroup.name);

  const repository = options.savedBranch === true ? { ...input.repository, defaultBranch: await trustedBranch(arm, await ciSetup(place, input.repository)) } : input.repository;
  const setup = await ciSetup(place, repository);
  const read = options.projected === undefined ? await readCiSetup(arm, setup) : await projectedCiSetup(arm, setup);
  const tenantId = (await subscriptionTenant(arm, production.subscription)) ?? input.tenantFallback;

  if (tenantId === undefined) throw new AzineError("INTERNAL_ERROR", `azine found no Entra tenant for subscription ${plain(production.subscription)}, which the workflow signs in to`);

  const signIn = options.projected !== undefined ? (input.signsIn && withPreviews(setup) ? options.projected.signIn : null) : input.signsIn && withPreviews(setup) ? await readSignInChoice(ports, input, place, setup, read) : null;
  const retiredGrant = await readRetiredGrant(ports, input, setup, read);

  const leftGrant = await readLeftGrant(ports, input, setup, read);

  return { place, repository, setup, read, tenantId, signIn, registryWidePush: widePush, ...(retiredGrant !== null && { retiredGrant }), ...(leftGrant !== null && { leftGrant }) };
}

/**
 * The registry the Previews' CI identity would get push and delete on as
 * a whole were Previews on, by resource ID, else null:
 * read for the Previews question, before its answer is known, and for a
 * refusal ahead of a run's other questions. The registries as `readCi`
 * reads them (`ciRegistryIds`).
 */
export async function registryWidePushIn(arm: ArmClient, production: CiProduction): Promise<string | null> {
  return registryWidePush({ ...(await ciRegistryIds(arm, production)), previewGroup: production.resourceGroup });
}

/**
 * REGISTRY_PUSH_UNSCOPED: CI's
 * setup stops before any write where a pull request's run could push over
 * or delete an image production runs (`registryWidePush`), unless the
 * Project's owner accepted that. `command`: the run the ways out are given
 * for.
 */
export function registryPushUnscoped(registry: string, run: CiRun): AzineError {
  const name = plain(nameOf(registry));
  const roles = [builtInRole.acrPush.name, builtInRole.acrDelete.name];

  return new AzineError("REGISTRY_PUSH_UNSCOPED", `With a Preview for each pull request, the Previews' CI identity gets ${roles.join(" and ")} on the whole registry ${name}, which has no repository permissions: a pull request's run could push over or delete any image in ${name}, production's too; nothing was written`, {
    next: { kind: "ci-previews-unscoped", run },
    details: { registry, roles },
  });
}

/**
 * How `readCi` reads. `projected`: before a first
 * deploy, production's group not there yet: nothing of CI's is read but
 * the Preview group, the sign-in choice's reading as the deploy's
 * questions read it. `savedBranch`: a later deploy's, which reads no
 * GitHub: the default branch is the one production's trust rule names
 * (`ci update` reads GitHub's); an empty branch when the rule is gone.
 */
export type CiReadOptions = { projected?: { signIn: CiSignInReading | null }; savedBranch?: boolean };

/** The branch production's trust rule trusts pushes to, as `ciSubjects` writes it; empty when the rule is gone or names none. */
async function trustedBranch(arm: ArmClient, setup: CiSetup): Promise<string> {
  const identity = setup.identities.find((entry) => entry.stage === "production");
  const rule = identity === undefined ? null : await arm.get(identity.trustRule.id, apiVersions.identity, trustRuleSubject);

  return /:ref:refs\/heads\/(.+)$/.exec(rule?.properties.subject ?? "")?.[1] ?? "";
}

const trustRuleSubject = z.object({ properties: z.object({ subject: z.string() }) });

/** The `per-preview` grant the Previews' CI identity holds as Previews go off: read only where azine.json said Previews signed in `per-preview`, and the identity is there. */
async function readRetiredGrant(ports: CiPorts, input: CiInput, setup: CiSetup, read: CiRead): Promise<{ read: SignInRead; identity: string } | null> {
  const principalId = read.found.retired?.identity?.principalId ?? null;

  if (setup.retired === undefined || input.previewsOff?.grant !== true || principalId === null) return null;

  return { read: await readSignIn(ports.graph, { registrations: input.registrations, principalId }), identity: setup.retired.identity.name };
}

/** The grant the Previews' CI identity holds on the registrations the Previews leave, read only where there are some and the identity is there. */
async function readLeftGrant(ports: CiPorts, input: CiInput, setup: CiSetup, read: CiRead): Promise<{ read: SignInRead; identity: string } | null> {
  const identity = setup.identities.find((entry) => entry.stage === "preview");
  const principalId = read.found.identities.preview?.principalId ?? null;

  if (identity === undefined || principalId === null || (input.left ?? []).length === 0) return null;

  return { read: await readSignIn(ports.graph, { registrations: input.left ?? [], principalId }), identity: identity.name };
}

/** The rows taking the grant off the registrations the Previews leave: each owner entry or role assignment there; the OwnedBy permission stays for those they move to. */
function leftGrantRows(reading: CiReading): CiPlanItem[] {
  return reading.leftGrant === undefined ? [] : grantRemovalRows(reading.leftGrant.read, reading.leftGrant.identity).filter((row) => row.kind !== "graph-permission");
}

/** The sign-in choice's reads: none for a Project with no registration. */
async function readSignInChoice(ports: CiPorts, input: CiInput, place: CiPlace, setup: CiSetup, read: CiRead): Promise<CiSignInReading> {
  const wanted = input.registrations;
  const made = input.made ?? [];
  const identity = setup.identities.find((entry) => entry.stage === "preview")?.name ?? "";
  const principalId = read.found.identities.preview?.principalId ?? null;
  const none: SignInRead = { registrations: [], path: "owned-by", offer: false, grant: { ownedBy: null, role: null, roleAssignments: {} }, principalId };
  const any = wanted.length + made.length > 0;
  const signInRead = any ? await readSignIn(ports.graph, { registrations: wanted, principalId, made }) : none;
  const line = any ? await environmentWildcard(ports.arm, place.environment ?? null) : null;

  return { read: signInRead, line, identity, apps: [...wanted, ...made].flatMap((entry) => entry.apps) };
}

/**
 * Sign-in on registrations a production deploy made for its Apps' Previews
 * after CI was set up (`input.registrations`, those alone), as `mode`
 * (`ci.signIn`) says, so their first Preview signs in without `ci update`.
 * CI's identities are read only for `per-preview`, whose grant names one.
 */
export async function signInAddedRegistrations(ports: CiPorts, input: CiInput, mode: SignIn): Promise<({ kind: string; message: string } | PlanNotice)[]> {
  if (mode === "production" || input.registrations.length === 0) return [];

  if (mode === "per-preview") {
    const { signIn } = await readCi(ports, { ...input, signsIn: true }, { savedBranch: true });

    return signIn === null ? [] : signInOnAdded(ports.graph, mode, signIn.read, signIn.line, signIn.identity);
  }

  const read = await readSignIn(ports.graph, { registrations: input.registrations, principalId: null });

  return signInOnAdded(ports.graph, mode, read, await environmentWildcard(ports.arm, input.production.environment ?? null), "");
}

/** Pull requests get a Preview when the Previews' CI identity is set up. */
function withPreviews(setup: CiSetup): boolean {
  return setup.identities.some((identity) => identity.stage === "preview");
}

/** The group a resource ID or group ID names, by name. */
function groupName(id: string): string {
  return nameOf(id);
}

/**
 * The CI Plan from a reading and the choices, without a read: the Azure
 * rows, the sign-in rows after the assignments, and the workflow file's
 * last.
 */
export function planCi(reading: CiReading, choices: CiChoices): CiPlanned {
  const { setup, read } = reading;
  const azurePlan = diffCiPlan(setup, read.found);
  const signing = reading.signIn === null || choices.signIn === undefined ? null : signInPlan(choices.signIn, choices.savedSignIn, reading.signIn.read, reading.signIn.line, reading.signIn.identity);
  // As Previews go off: `ci.signIn` dropped, and the grant taken off.
  const dropped = choices.signIn === undefined && choices.savedSignIn !== undefined ? [signInDroppedRow(choices.savedSignIn)] : [];
  const retiredGrant = reading.retiredGrant === undefined ? [] : grantRemovalRows(reading.retiredGrant.read, reading.retiredGrant.identity);
  const signInRows = [...(signing?.rows ?? []), ...dropped, ...retiredGrant, ...leftGrantRows(reading)];
  const workflow = workflowOf(reading, choices, read.ids);
  const secretRows = choices.savedSecrets === undefined ? [] : secretPlanItems(choices.savedSecrets, withPreviews(setup));
  const plan = { items: [...azurePlan.items, ...signInRows, ...secretRows, workflowPlanItem(choices.workflow.existing, workflow)] };
  const groups = setup.identities.map((identity) => groupName(identity.group));
  // The groups production's Environment and registries are in too, where the CI grants go.
  const owned = [...new Set([...groups, ...setup.grants.map((grant) => groupName(groupOf(grant.scope)))])];

  return {
    reading,
    choices,
    azurePlan,
    signIn: signing,
    plan,
    changesAzure: ciPlanChangesAzure({ items: [...azurePlan.items, ...signInRows] }),
    // For the rows the Plan changes alone: a rerun with nothing to change needs none.
    rights: ciRightsNeeded(setup, plan),
    groups,
    owned,
    workflow,
  };
}

/** The workflow file, once every CI identity it names has a client ID; a Template's at once. */
function workflowOf(reading: CiReading, choices: CiChoices, ids: Partial<Record<CiStage, { clientId: string } | null | undefined>>): string | null {
  const previews = withPreviews(reading.setup);
  const production = ids.production ?? null;
  const preview = ids.preview ?? null;
  const { runner, folder, version } = choices.workflow;
  const written = { version, defaultBranch: reading.repository.defaultBranch, repositoryId: reading.repository.id, runner, folder };

  // A Template's names secrets, never an ID, so nothing has to be made before it is known.
  if (choices.savedSecrets !== undefined) return ciWorkflow({ ...written, secrets: true, previews });

  if (production === null || (previews && preview === null)) return null;

  return ciWorkflow({ ...written, tenantId: reading.tenantId, production, previews: previews ? preview : null });
}

/** The reading with the Project's tags as they are now: nothing is read again, as the tags only change what is written. */
export async function withCiTags(reading: CiReading, tags: ProjectTags | undefined): Promise<CiReading> {
  const place = { ...reading.place, tags };

  return { ...reading, place, setup: await ciSetup(place, reading.repository) };
}

/** What CI's setup has that takes the Project's tags, by the Stage whose values it takes: made by this run, or there already. */
export type CiTaggable = Record<CiStage, PlanItem[]>;

/**
 * The resources whose tags are the CI setup's to write: the CI identities,
 * the Preview group and the Preview identity, with `holder`, the env
 * holder's rows. One azine didn't make for the Project is left out, as it
 * gets none of the Project's tags.
 */
export function ciTaggable({ setup, read, place }: CiReading, holder: readonly PlanItem[]): CiTaggable {
  const { previews } = setup;
  const { found } = read;

  /** `has`: the tags of the one there, null where there is none. */
  const item = (kind: ResourceKind, { id, name, tags }: { id: string; name: string; tags: Tags }, has: Tags | null): PlanItem[] => {
    const own = { kind, id, name, ownership: "owned", tags } as const;

    if (has === null) return [{ ...own, action: "create", symbol: "+" }];

    return madeForProject(has, place.projectId) ? [{ ...own, action: "keep", symbol: "=", has }] : [];
  };

  const identity = (stage: CiStage) => setup.identities.filter((entry) => entry.stage === stage).flatMap((entry) => item("identity", entry, found.identities[stage]?.tags ?? null));
  const there = found.previews;

  return {
    production: identity("production"),
    preview: [
      ...(previews === null ? [] : item("preview-group", previews.group, there?.group === true ? (there.groupTags ?? {}) : null)),
      ...(previews === null || previews.identity === null ? [] : item("identity", previews.identity, there === undefined || there.identity === null ? null : (there.identityTags ?? {}))),
      ...identity("preview"),
      ...holder,
    ],
  };
}

/** The tags the organisation's rules require on the CI setup's own resources: production's CI identity with production's values, the rest with the Previews'. Settled as a Preview deploy's are: a tag needed on the Previews alone is asked for both where the Project has no value at all, so production's next deploy has one. */
export async function ciRequiredTags(arm: ArmClient, subscription: string, taggable: CiTaggable): Promise<RequiredTags> {
  const required = (stage: CiStage) => requiredTags(arm, { subscription, stage: { kind: stage }, items: taggable[stage] });
  const [production, previews] = await Promise.all([required("production"), required("preview")]);

  return { stage: "preview", tags: production.tags, previews: previews.previews, complete: production.complete && previews.complete };
}

/** The rights check before any write, each missing right's error carrying `hint`. */
export async function checkCiPlanRights(arm: ArmClient, planned: CiPlanned, hint: string): Promise<void> {
  await checkRights(
    arm,
    planned.rights.map((need) => ({ ...need, hint })),
  );
}

/**
 * Carries the Plan out on Azure and Entra: the CI setup, then the sign-in
 * rows after the CI identities, whose principal a grant names (a grant
 * refused falls back to the wildcard line). The file in `workflow` names
 * the CI identities' client IDs.
 */
export async function applyCi(ports: CiPorts, planned: CiPlanned): Promise<CiApplied> {
  const { reading, choices } = planned;
  // The grant off first as Previews go off: it names the Previews' CI identity, which goes next.
  const kept = reading.retiredGrant === undefined ? [] : await removeGrant(ports.graph, planned.plan.items, reading.retiredGrant.identity);
  const ids = await applyCiPlan(ports.arm, reading.setup, planned.azurePlan, reading.read);
  const signIn = reading.signIn;
  const signed = planned.signIn === null || signIn === null ? null : await applySignIn(ports.graph, planned.signIn, signIn.read, ids.preview?.principalId ?? null, signIn.line, signIn.identity);
  // Off those the Previews leave once the new ones have it.
  const keptOnLeft = reading.leftGrant === undefined ? [] : await removeGrant(ports.graph, leftGrantRows(reading), reading.leftGrant.identity);
  const workflow = workflowOf(reading, choices, ids);

  if (workflow === null) throw new AzineError("INTERNAL_ERROR", "azine set up CI on Azure but has no client ID for a CI identity the workflow names");

  const previews = reading.setup.previews;
  const tags = reading.read.previewGroupTags;

  return {
    ids,
    signIn: signed?.signIn ?? choices.signIn,
    signInNotices: [...kept, ...(signed?.notices ?? []), ...keptOnLeft],
    azureChanged: ciPlanChangesAzure(planned.azurePlan),
    workflow,
    previewGroup: previews === null ? null : { name: previews.group.name, existing: tags != null && !madeForProject(tags, reading.place.projectId) },
  };
}
