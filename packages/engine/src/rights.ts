import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { groupOf, nameOf, parentOf, permissions, registry, roleAssignment, roleDefinition, vnetOfSubnet } from "./arm/resources.ts";
import { AzineError, whenRefused } from "./errors.ts";
import { isPrivateRegistry } from "./import.ts";
import { isLoginGrant } from "./plan.ts";
import { conditionCovers, isAbacRegistry } from "./registry-access.ts";
import { builtInRole, catalogListAction, repositoryDeleteDataAction, repositoryWriteDataAction, roleGuid } from "./roles.ts";
import { remoteBuildActions, remoteBuildForbidden } from "./remote-build.ts";
import { assignmentScope } from "./role-refusal.ts";

import type { ArmClient } from "./arm/client.ts";
import type { Logger } from "./deps.ts";
import type { RoleAssignment } from "./arm/resources.ts";
import type { BuiltInRole } from "./roles.ts";
import type { PlanItem, ResourceKind } from "./plan.ts";
import type { NextStep } from "./next-step.ts";

// Rights checked before any write: the Plan lists every action it needs on
// every scope it writes in (the Project's group, a private registry's,
// later a Shared Environment's and a brought subnet's VNet), reads the
// login's rights at each scope once, and refuses with PERMISSION_DENIED
// naming the first missing action before anything is written; a missing
// endpoint approval alone is no refusal but the pending-approval flow. Pure
// data in, pure data out around one read per scope, so the dashboard asks
// the same question.
//
// The role assignments a Plan needs go through here too: one the principal
// already holds, at the resource or above it and under any name, is used
// and never written; one the login can't make is PERMISSION_DENIED before
// any write, listed with the rest in `details.needed[]`, so a platform team
// hands out exactly that. Deploy, a Preview, `preview rm` and `ci init` ask
// through `checkNeeded`.

/** Whether `scope` is `resourceId` or above it (its group, its subscription, the root). */
function atOrAbove(scope: string, resourceId: string): boolean {
  const above = scope.toLowerCase().replace(/\/+$/, "");
  const below = resourceId.toLowerCase();

  return above === "" || below === above || below.startsWith(`${above}/`);
}

/**
 * The principal's assignment of `role` at `resourceId` or above it (its
 * group, its subscription), under whatever name it was made: azine's own
 * (`expectedId`), or one a platform team or a person with the rights made.
 * Listed `atScope()` at `listAt` (the resource, or its group while the
 * resource isn't made yet), which ARM answers with those at the scope and
 * above it. Azine's own first when both are there. Null
 * when it holds none; with no principal, only azine's own is looked for.
 * Several roles: any of them counts.
 * `covers`: a repository role counts only when its condition reaches the
 * repositories under that prefix.
 */
export async function heldAssignment(arm: ArmClient, resourceId: string, principalId: string | null, role: string | readonly string[], expectedId: string, listAt = resourceId, covers?: string): Promise<RoleAssignment | null> {
  if (principalId === null) return arm.get(expectedId, apiVersions.roleAssignment, roleAssignment);

  const listed = await arm.list(`${listAt}/providers/Microsoft.Authorization/roleAssignments?$filter=atScope()`, apiVersions.roleAssignment, roleAssignment);
  const roles = [role].flat().map((entry) => entry.toLowerCase());

  const held = listed.filter(
    ({ properties }) =>
      atOrAbove(properties.scope, resourceId) &&
      properties.principalId === principalId &&
      roles.includes(roleGuid(properties.roleDefinitionId)) &&
      (covers === undefined || conditionCovers(properties.condition, covers)),
  );

  return held.find((entry) => entry.id.toLowerCase() === expectedId.toLowerCase()) ?? held[0] ?? null;
}

/**
 * When the role assignment `id` was made (ms since the epoch), from its
 * `createdOn`, which real Azure answers on an assignment's PUT and in its
 * listings (api-version 2022-04-01). Null when it is gone, has no time, or
 * the login can't read it: azine then can't tell it is new.
 */
export async function assignmentMadeAt(arm: ArmClient, id: string): Promise<number | null> {
  const found = await arm.get(id, apiVersions.roleAssignment, roleAssignment).catch((error: Error) => {
    if (error instanceof AzineError) return null;

    throw error;
  });

  const at = Date.parse(found?.properties.createdOn ?? "");

  return Number.isNaN(at) ? null : at;
}

/**
 * A held assignment as a Plan input finds it: none, azine's own (Owned:
 * destroy removes it), or one made under another name or above the resource
 * (Borrowed: used, never written, kept by destroy).
 */
export function assignmentFound(found: RoleAssignment | null, expectedId: string): { tags: Record<string, string>; borrowed?: true } | null {
  if (found === null) return null;

  return found.id.toLowerCase() === expectedId.toLowerCase() ? { tags: {} } : { tags: {}, borrowed: true };
}

/** Who a role is given to: an identity's resource ID, and its principal ID once it exists (null before a first deploy makes it). */
type Assignee = { id: string; principalId: string | null };

/** What each role azine gives is for, as a `needed[]` line says it after the colon. */
export const assignReasons = {
  acrPull: "the App pulls its image from it",
  push: "the deploy pushes the image to it",
  list: "destroy and `preview rm` list its repositories",
  reader: "records that this Project uses it",
  blobDataOwner: "the Function App reads its package and storage",
  previewImagesDeleted: "deletes the Preview's images",
  previewRegistryRead: "reads the registry before deleting the Preview's images",
  previewRepositoriesListed: "lists the registry's repositories to find the Preview's",
} as const;

/**
 * One role assignment a Plan needs: `role` given to `principal` (null:
 * the login itself) on `scope` (the resource, or its group while the
 * resource isn't made yet), asked about at `readAt`; `expectedId`: the ID
 * azine makes it under; `why`: what it is for, as `needed[]` says it.
 */
type RoleNeeded = { role: BuiltInRole; principal: Assignee; scope: string; readAt: string; expectedId: string; why: string; hint?: string };

/** The right to make one role assignment, carrying what it gives to whom for `needed[]`. */
function assignRight(need: Omit<RoleNeeded, "expectedId">): RightNeeded {
  return {
    action: assignAction,
    scope: need.readAt,
    readAt: need.readAt,
    why: `give ${nameOf(need.principal.id)} ${need.role.name} on ${nameOf(need.scope)}`,
    ...(need.hint !== undefined && { hint: need.hint }),
    assigns: { role: need.role, principal: need.principal.id, scope: need.scope, reason: need.why },
  };
}

/**
 * The shared rights reader (also `ci init`'s check):
 * each role need the principal already holds, at its scope or above, is
 * returned (null where none is held); the others need the right to make
 * them, read with `rights` before any write. Refuses with PERMISSION_DENIED
 * listing in `details.needed[]` every assignment and action the login
 * lacks; returns the missing needs that are no refusal (`whenMissing`).
 */
export function checkNeeded(arm: ArmClient, needs: RightsNeeds): Promise<{ held: (RoleAssignment | null)[]; waived: RightNeeded[] }> {
  return new RightsCheck(arm).needed(needs);
}

/** What `checkNeeded` reads: rights the login needs, and role assignments it needs held or the right to make. */
type RightsNeeds = { rights?: readonly RightNeeded[]; roles?: readonly RoleNeeded[] };

/** What a login may do at a scope, as ARM's permissions read lists it. */
export type Granted = { actions: string[]; notActions: string[]; dataActions?: string[] | undefined; notDataActions?: string[] | undefined }[];

/**
 * What the login may do at `scope`; null when it can't read that. ARM
 * answers a scope the login has no role on with an empty list, not a 403
 * (recorded 2026-11-08): `[]` is "nothing here", and only a refusal is "unknown".
 */
export async function rightsAt(arm: ArmClient, scope: string): Promise<Granted | null> {
  const granted = await whenRefused(arm.get(`${scope}/providers/Microsoft.Authorization/permissions`, apiVersions.permissions, permissions), null);

  return granted?.value ?? null;
}

/** Whether a permissions list allows `action` (`Microsoft.App/register/action`), wildcards included. */
export function allows(entries: Granted, action: string): boolean {
  const matches = (pattern: string) => new RegExp(`^${pattern.split("*").map((part) => part.replaceAll(/[.+?^${}()|[\]\\/]/g, "\\$&")).join(".*")}$`, "i").test(action);

  return entries.some((entry) => entry.actions.some(matches) && !entry.notActions.some(matches));
}

/** Whether the login may do `action` across the subscription, so a list there holds everything; rights it can't read count as no. */
export async function allowsAtSubscription(arm: ArmClient, subscription: string, action: string): Promise<boolean> {
  const granted = await rightsAt(arm, `/subscriptions/${subscription}`);

  return granted !== null && allows(granted, action);
}

/** Whether a permissions list allows the data action `action` (ABAC: a repository data action), wildcards included; a condition on it never shows. */
function allowsData(entries: Granted, action: string): boolean {
  return allows(
    entries.map((entry) => ({ actions: entry.dataActions ?? [], notActions: entry.notDataActions ?? [] })),
    action,
  );
}

/**
 * One action a deploy needs. `scope`: what it acts on (a resource, or the
 * group a new one goes in), as `details.scope` names it; `readAt`: the
 * narrowest scope that exists, where ARM is asked (a resource that isn't
 * there yet is asked about at its group, a group that isn't at the
 * subscription); `why`: what azine needs it for; `hint`: what to ask for,
 * or `next`: the next step, as facts.
 */
export type RightNeeded = {
  action: string;
  scope: string;
  readAt: string;
  why: string;
  hint?: string;
  next?: NextStep;
  /** `request-approval`: missing, it is no refusal: the endpoint goes as a request the resource's owner approves. */
  whenMissing?: "request-approval";
  /** `remote-build`: one of a build in Azure's Tasks actions, refused as REMOTE_BUILD_FORBIDDEN rather than PERMISSION_DENIED. */
  refusal?: "remote-build";
  /** `action` is a data action (a repository's, in a registry in ABAC mode), which a role's `dataActions` hold and its `actions` never do. */
  data?: true;
  /**
   * A role assignment: the role, who it is given to (an identity's resource
   * ID; null for the login itself), where (the resource, or its group while
   * the resource isn't made), and what it is for, as `needed[]` lists them;
   * `repositories`: the prefix a repository role's condition narrows it to.
   */
  assigns?: { role: BuiltInRole; principal: string | null; scope: string; reason: string; repositories?: string };
};

/**
 * The needs the login lacks, in their order. Each scope is read once;
 * rights that can't be read there count as granted: Azure's refusal of the
 * write itself then says what is missing.
 */
export function missingRights(arm: ArmClient, needs: readonly RightNeeded[]): Promise<RightNeeded[]> {
  return new RightsCheck(arm).missing(needs);
}

/**
 * One Plan's rights checks, each scope's permissions read once across them
 * all: a scope an earlier check read (a build in Azure's Tasks actions,
 * before the build tools' lookup: `lacksTasks`) isn't read again
 * by the Plan's. `missingRights`, `checkRights` and `checkNeeded` are a
 * check each on a fresh one.
 */
export class RightsCheck {
  readonly #arm: ArmClient;
  /** The permissions read at each lowercased scope. */
  readonly #reads = new Map<string, Promise<Granted | null>>();

  constructor(arm: ArmClient) {
    this.#arm = arm;
  }

  /** The needs the login lacks, in their order (`missingRights`). */
  async missing(needs: readonly RightNeeded[]): Promise<RightNeeded[]> {
    const scopes = [...new Set(needs.map((need) => need.readAt.toLowerCase()))];

    const readOnce = (scope: string) => {
      const pending = this.#reads.get(scope) ?? rightsAt(this.#arm, scope);

      this.#reads.set(scope, pending);

      return pending;
    };

    const read = new Map(await Promise.all(scopes.map(async (scope) => [scope, await readOnce(scope)] as const)));
    const { logger } = this.#arm.reach.deps;
    // The login the checks are for, named in each so a reader of the log knows whose rights it found (a token no object ID can be read from names none).
    const login = (await this.#arm.login().catch(() => null))?.objectId;

    return needs.filter((need) => {
      const granted = read.get(need.readAt.toLowerCase()) ?? null;
      const held = granted === null || holds(granted, need);

      // Only a check whose rights could be read is logged: one that couldn't counts as granted unread.
      if (granted !== null) logRightsChecked(logger, { event: "rights.checked", action: need.action, scope: need.scope, readAt: need.readAt, held, ...(login !== undefined && { login }), ...(need.data === true && { data: true }) });

      return !held;
    });
  }

  /**
   * Refuses when the login lacks any of `needs`; returns the missing ones
   * that are no refusal (`checkRights`). Refused rights a grant the login
   * holds covers (`#pendingGrant`) are first waited out quietly
   * (`grantWait`), even when others no grant covers are refused too: the
   * refusal then names only what is still missing (observed in real Azure:
   * the registry's read lagged and needed[] listed rights the login held
   * beside the Tasks actions).
   */
  async check(needs: readonly RightNeeded[]): Promise<RightNeeded[]> {
    const lacking = await this.missing(needs);
    const missing = refusedOf(lacking);

    if (missing.length === 0) return lacking;

    const pending = await this.#pendingGrant(missing);

    if (pending === null) throw refusalOf(missing);

    return this.#waitForGrant(needs, missing, pending);
  }

  /**
   * Reads the rights at the refused scopes again every `grantWait.everyMs`
   * (the cloud's retry wait when shorter: floci's) while Azure hasn't
   * applied `pending` (some of `pending.covered` still refused), logged as
   * `rights.waiting` and, once it has, `rights.applied`; then refuses what
   * no grant covers, if anything. Past `grantWait.limitMs`: the refusal as
   * without the grant, naming it in `details.grantPending`, with a hint to
   * run again.
   */
  async #waitForGrant(needs: readonly RightNeeded[], missing: RightNeeded[], pending: CoveringGrant): Promise<RightNeeded[]> {
    const { deps, cloud } = this.#arm.reach;
    const until = deps.clock.now() + grantWait.limitMs;
    const every = Math.min(grantWait.everyMs, cloud.retryWaitMs);
    let refused = missing;

    logGrantWait(deps.logger, { event: "rights.waiting", scope: pending.scope, group: placeOf(pending.scope), roleAssignmentId: pending.id, until: new Date(until).toISOString() });

    while (deps.clock.now() < until) {
      await deps.clock.sleep(every);

      for (const need of refused) this.#reads.delete(need.readAt.toLowerCase());

      const lacking = await this.missing(needs);

      refused = refusedOf(lacking);

      if (!refused.some((need) => pending.covered.has(need))) {
        logGrantWait(deps.logger, { event: "rights.applied", roleAssignmentId: pending.id });

        if (refused.length > 0) throw refusalOf(refused);

        return lacking;
      }
    }

    const refusal = refusalOf(refused);

    throw new AzineError(refusal.code, refusal.message, {
      hint: `Azure hasn't yet applied the role you were given at ${placeOf(pending.scope)}, ${spanOfMinutes(grantWait.limitMs)} after azine first asked; run the same command again in a few minutes`,
      details: { ...refusal.details, grantPending: { roleAssignmentId: pending.id, scope: pending.scope } },
      retryable: refusal.retryable,
      cause: refusal,
    });
  }

  /**
   * The login's own role assignment (its token's object ID, assigned
   * directly) at or above the scope of each of `missing`, listed
   * `atScope()` where that one was asked, whose role allows its action: a
   * grant Azure hasn't applied yet; `covered`: the needs one covers. Null
   * when none is covered, or the login, its assignments or their roles
   * can't be read: real missing rights, refused at once. Observed
   * 2026-11-30: a built-in role at a group reached the login within 7 s in
   * 4 runs, but the permissions read listed nothing for a custom role just
   * made and assigned, 65 s after the assignment showed.
   * Timing alone can't tell that from a missing right; a held assignment
   * whose role covers the action can.
   */
  async #pendingGrant(missing: readonly RightNeeded[]): Promise<CoveringGrant | null> {
    const listed = new Map<string, Promise<RoleAssignment[]>>();
    const definitions = new Map<string, Promise<Granted>>();

    const assignmentsAt = (scope: string) => {
      const pending = listed.get(scope.toLowerCase()) ?? this.#arm.list(`${scope}/providers/Microsoft.Authorization/roleAssignments?$filter=atScope()`, apiVersions.roleAssignment, roleAssignment);

      listed.set(scope.toLowerCase(), pending);

      return pending;
    };

    // Read at the scope the rights were asked at, not at the role's own ID under the subscription: a login whose roles are on a group may
    // read a role definition there and not at the subscription (Learn, "Role Definitions - Get": {scope} may be a resource group; ci-apply.ts
    // reads CI's role at its group so).
    const permissionsOf = (id: string, at: string) => {
      const pending = definitions.get(id.toLowerCase()) ?? this.#arm.get(`${at}/providers/Microsoft.Authorization/roleDefinitions/${nameOf(id)}`, apiVersions.roleAssignment, roleDefinition).then((found) => found?.properties.permissions ?? []);

      definitions.set(id.toLowerCase(), pending);

      return pending;
    };

    const covering = async (need: RightNeeded, objectId: string): Promise<PendingGrant | null> => {
      const own = (await assignmentsAt(need.readAt)).filter(({ properties }) => properties.principalId.toLowerCase() === objectId && atOrAbove(properties.scope, need.scope));
      const roles = await Promise.all(own.map((assignment) => permissionsOf(assignment.properties.roleDefinitionId, need.readAt)));
      const found = own.find((_, index) => holds(roles[index] ?? [], need));

      return found === undefined ? null : { id: found.id, scope: found.properties.scope };
    };

    try {
      const login = await this.#arm.login();

      if (login === null) return null;

      const grants = await Promise.all(missing.map((need) => covering(need, login.objectId.toLowerCase())));

      const covered = new Set(missing.filter((_, index) => grants[index] !== null));
      const first = grants.find((grant) => grant !== null);

      return first === undefined || first === null ? null : { ...first, covered };
    } catch {
      // Unreadable: no sign of a grant on its way.
      return null;
    }
  }

  /** The role needs already held; the rights to make the others, and `rights`, checked (`checkNeeded`). */
  async needed(needs: RightsNeeds): Promise<{ held: (RoleAssignment | null)[]; waived: RightNeeded[] }> {
    const roles = needs.roles ?? [];
    const held = await Promise.all(roles.map((need) => (need.principal.principalId === null ? Promise.resolve(null) : heldAssignment(this.#arm, need.scope, need.principal.principalId, need.role.id, need.expectedId, need.readAt))));
    const toMake = roles.filter((_, index) => held[index] === null).map(assignRight);
    const waived = await this.check([...(needs.rights ?? []), ...toMake]);

    return { held, waived };
  }

  /**
   * Whether the login lacks any of a build in Azure's Tasks actions on the
   * existing registry `registryId` it runs in. Asked before the registry's
   * own API is (the build tools' lookup), which in ABAC mode refuses a
   * login with no repository role 401 whatever its Tasks rights (observed
   * in real Azure). A login lacking them is refused by the Plan's check, not
   * here: REMOTE_BUILD_FORBIDDEN listing every right it lacks.
   * The read stays for that check.
   */
  async lacksTasks(registryId: string): Promise<boolean> {
    return (await this.missing(remoteBuildNeeds(registryId, registryId))).length > 0;
  }
}

/**
 * How long a rights check waits for a grant the login holds that Azure
 * hasn't applied yet, and how often it reads its rights again: the lag
 * observed lasted at least 65 s (`RightsCheck.#pendingGrant`); Learn
 * says "up to 10 minutes" (Troubleshoot Azure RBAC, "Role assignment
 * changes are not being detected", read 2026-11-21); past 5 minutes the
 * person is told to run again.
 */
export const grantWait = { limitMs: 5 * 60_000, everyMs: 10_000 };

/** A grant the login holds whose role covers what was refused: its assignment's ID and scope. */
type PendingGrant = { id: string; scope: string };

/** A pending grant with the refused needs it covers, which a wait for it watches (`#waitForGrant`). */
type CoveringGrant = PendingGrant & { covered: Set<RightNeeded> };

/** Whether a permissions list holds a need: its data action among the data actions, any other among the actions. */
function holds(entries: Granted, need: { action: string; data?: boolean }): boolean {
  return need.data === true ? allowsData(entries, need.action) : allows(entries, need.action);
}

/** The missing needs that refuse: those with no `whenMissing`. */
function refusedOf(lacking: readonly RightNeeded[]): RightNeeded[] {
  return lacking.filter((need) => need.whenMissing === undefined);
}

/** The refusal of `missing` (one at least), the first of them named. */
function refusalOf(missing: readonly RightNeeded[]): AzineError {
  const [first] = missing;

  if (first === undefined) return new AzineError("INTERNAL_ERROR", "a rights refusal with nothing missing");

  // A build in Azure's actions among them: REMOTE_BUILD_FORBIDDEN, as Azure's refusal of the call would be, its `needed[]` every
  // missing right, the others too, so one refusal names all a platform team gives.
  const tasks = missing.filter((need) => need.refusal === "remote-build");
  const [firstTask] = tasks;

  if (firstTask !== undefined) {
    return remoteBuildForbidden(firstTask.scope, firstTask.action, { before: true, missing: tasks.map((need) => need.action), needed: missing.map(neededEntry) });
  }

  return permissionDenied(first, missing);
}

/**
 * The log entries of a wait for a grant (`#waitForGrant`), one schema for
 * the engine that writes them and for every reader: the CLI's screens and
 * the dashboard. `rights.waiting` as the wait starts: the grant's scope,
 * the place a person names it by (`placeOf`), its role assignment and when
 * the wait gives up; `rights.applied` once Azure applied it.
 */
export const grantWaitEvent = z.discriminatedUnion("event", [
  z.object({ event: z.literal("rights.waiting"), scope: z.string(), group: z.string(), roleAssignmentId: z.string(), until: z.string() }),
  z.object({ event: z.literal("rights.applied"), roleAssignmentId: z.string() }),
]);

/**
 * The log entry of one rights check whose rights azine could read: the
 * action, where it is needed (`scope`) and where its rights were read
 * (`readAt`), the object ID of the login it is for (`login`), whether the
 * login holds it, and whether it is a data action.
 * Logged for every check, held or not, so a deploy's log says which rights
 * it relied on and which it was refused.
 */
export const rightsCheckedEvent = z.object({ event: z.literal("rights.checked"), action: z.string(), scope: z.string(), readAt: z.string(), held: z.boolean(), login: z.string().optional(), data: z.literal(true).optional() });

/** A `rights.checked` log entry (`rightsCheckedEvent`). */
export type RightsCheckedEvent = z.infer<typeof rightsCheckedEvent>;

function logRightsChecked(logger: Logger, { event, data, login, ...fields }: RightsCheckedEvent): void {
  logger.log("info", event, { ...fields, ...(login !== undefined && { login }), ...(data !== undefined && { data }) });
}

/** A log entry of a wait for a grant (`grantWaitEvent`). */
export type GrantWaitEvent = z.infer<typeof grantWaitEvent>;

function logGrantWait(logger: Logger, { event, ...fields }: GrantWaitEvent): void {
  logger.log("info", event, fields);
}

/** Where a grant was given, as a person names it: its resource group, else its subscription. */
function placeOf(scope: string): string {
  const group = /\/resourceGroups\/([^/]+)/i.exec(scope)?.[1];

  if (group !== undefined) return group;

  const subscription = /\/subscriptions\/([^/]+)/i.exec(scope)?.[1];

  return subscription === undefined ? "the root" : `subscription ${subscription}`;
}

/** A span of whole minutes, as the hint says it. */
function spanOfMinutes(milliseconds: number): string {
  const minutes = Math.round(milliseconds / 60_000);

  return `${String(minutes)} minute${minutes === 1 ? "" : "s"}`;
}

/**
 * The action that creates or updates a resource of each kind the Plan
 * writes, as ARM names its operations (`<namespace>/<type>/write`; Learn,
 * "Azure resource provider operations"). A provider's registration and the
 * resource group's create are subscription rights, checked on their own;
 * a role assignment is checked on the resource it is given on. A kind
 * one Target alone makes (its App's own resource) is the Target's to name
 * (its `kindAccess`), which `deployRights`' caller looks up: no Target's
 * module reaches target.ts, and this module is reached from theirs.
 */
export const writeActions: Partial<Record<ResourceKind, string>> = {
  "virtual-network": "Microsoft.Network/virtualNetworks/write",
  subnet: "Microsoft.Network/virtualNetworks/subnets/write",
  "log-analytics": "Microsoft.OperationalInsights/workspaces/write",
  environment: "Microsoft.App/managedEnvironments/write",
  registry: "Microsoft.ContainerRegistry/registries/write",
  "staging-registry": "Microsoft.ContainerRegistry/registries/write",
  "private-endpoint": "Microsoft.Network/privateEndpoints/write",
  "dns-zone": "Microsoft.Network/privateDnsZones/write",
  "dns-zone-link": "Microsoft.Network/privateDnsZones/virtualNetworkLinks/write",
  identity: "Microsoft.ManagedIdentity/userAssignedIdentities/write",
  "holder-environment": "Microsoft.App/managedEnvironments/write",
  "env-holder": "Microsoft.App/jobs/write",
};

/** Pushing to a registry, as Azure's AcrPush role grants it (Learn, "Azure built-in roles for Containers", AcrPush). */
export const pushAction = "Microsoft.ContainerRegistry/registries/push/write";

/** Importing an image into a registry (Learn, "Azure permissions for Containers", Microsoft.ContainerRegistry). */
export const importAction = "Microsoft.ContainerRegistry/registries/importImage/action";

/** Approving a private endpoint's connection to a registry: without it, a plain endpoint create is `403 LinkedAuthorizationFailed` naming it (observed). */
export const approvalAction = "Microsoft.ContainerRegistry/registries/privateEndpointConnectionsApproval/action";

/** Making or changing a subnet, as ARM names it (Learn, "Azure RBAC permissions for Azure Private Link"). */
export const subnetWriteAction = "Microsoft.Network/virtualNetworks/subnets/write";

/** Putting something into a subnet: a private endpoint (Learn, "Azure RBAC permissions for Azure Private Link": "Allow a private endpoint to join a virtual network"), and an Environment. */
export const joinAction = "Microsoft.Network/virtualNetworks/subnets/join/action";

/**
 * Naming a private DNS zone in an endpoint's zone group ("Joins a Private
 * DNS Zone": Learn, "Azure permissions for Networking", read 2026-11-12),
 * asked on a zone in a group other than the Project's. That Azure checks
 * it on the zone group's PUT is untested.
 */
export const zoneJoinAction = "Microsoft.Network/privateDnsZones/join/action";

/**
 * Linking a zone to a VNet ("Joins a virtual network": Learn, "Azure
 * permissions for Networking", read 2026-11-12), asked on a VNet someone
 * else made. That Azure checks it on the link's PUT is untested.
 */
export const vnetJoinAction = "Microsoft.Network/virtualNetworks/join/action";

/** Making a role assignment: the identity's AcrPull on its registry, its Reader on a Shared Environment. */
export const assignAction = "Microsoft.Authorization/roleAssignments/write";

/** Where a deploy's Plan writes: its subscription, its own group and whether it exists; a private registry's ID and its staging registry's, and whether they exist. */
export type DeployScopes = {
  subscription: string;
  /** The Project's resource group's ID; `exists`: it does, so rights are read there rather than at the subscription. */
  group: { id: string; exists: boolean };
  /** The repositories this Stage pushes to (`pushRepositories`), which a push role it asks for is narrowed to. */
  pushesTo?: string;
  /**
   * The private registry the Plan imports into, when it has one, and its
   * staging registry the image is pushed to; `abac`: the staging registry
   * is in ABAC mode, where a push is a repository data action.
   */
  privateRegistry?: { id: string; exists: boolean; staging: { id: string; exists: boolean; abac: boolean } };
  /**
   * What someone else made that the Plan joins: a subnet it puts something
   * into (`subnets/join/action`), a zone in another group an endpoint's
   * zone group names (`privateDnsZones/join/action`), a VNet it links a
   * zone to (`virtualNetworks/join/action`). `exists`: false for a subnet
   * azine makes there, asked about at its parent.
   */
  joins?: Join[];
  /**
   * The registry a build in Azure runs in (a private registry's staging
   * registry, else the registry), when the deploy builds there: its Tasks
   * actions, and `importImage` when the Plan copies the
   * build tools into it.
   */
  remoteBuild?: { id: string; exists: boolean; importsTools: boolean };
};

/** One join a deploy's Plan makes into something someone else made. */
export type Join = { action: string; id: string; exists: boolean; why: string };

/**
 * Every right a deploy's Plan needs, in the order its writes go out: the
 * new resource group, a write for each resource it creates or updates (at
 * that resource's group; a subnet's at its VNet), each join into what
 * someone else made (a subnet, a zone, a VNet), the role assignments it
 * makes, and on a private registry: the push to its staging registry
 * (by that registry's mode, `stagingPush`), `importImage`, and endpoint
 * approval when the Plan creates an endpoint.
 */
export function deployRights(items: readonly PlanItem[], at: DeployScopes, hints: { newGroup: NextStep; roleAssignment: string }, targetWrite: (kind: ResourceKind) => string | undefined): RightNeeded[] {
  // A scope that doesn't exist yet is asked about where it will be: the Project's new group's at the subscription.
  const readAtGroup = (id: string) => {
    const group = groupOf(id);

    return group.toLowerCase() === at.group.id.toLowerCase() && !at.group.exists ? at.subscription : group;
  };

  const readAtResource = (resource: { id: string; exists: boolean }) => (resource.exists ? resource.id : readAtGroup(resource.id));
  const needs: RightNeeded[] = [];

  for (const item of items) {
    if (item.kind === "resource-group" && item.action === "create") {
      needs.push({ action: "Microsoft.Resources/subscriptions/resourceGroups/write", scope: at.subscription, readAt: at.subscription, why: `create resource group ${item.name}`, next: hints.newGroup });
    }

    const write = writeActions[item.kind] ?? targetWrite(item.kind);

    // A subnet is written in a VNet someone else made, who may have given the login a role on that VNet only: asked there.
    if (write !== undefined && item.kind === "subnet" && (item.action === "create" || item.action === "update")) {
      const vnet = vnetOfSubnet(item.id);

      needs.push({ action: write, scope: vnet, readAt: vnet, why: `${item.action === "create" ? "make" : "delegate"} the subnet ${item.name}` });
    } else if (write !== undefined && (item.action === "create" || item.action === "update")) {
      needs.push({ action: write, scope: groupOf(item.id), readAt: readAtGroup(item.id), why: `${item.action} ${item.kind} ${item.name}` });
    }
  }

  // A join is asked at what is joined, or at its parent before azine makes it (a subnet: its VNet).
  for (const join of at.joins ?? []) {
    needs.push({ action: join.action, scope: join.id, readAt: join.exists ? join.id : parentOf(join.id), why: join.why });
  }

  for (const item of items) {
    if ((item.kind === "pull-grant" || item.kind === "reader") && item.action === "create") {
      // On the resource it is given on: the registry or the Environment, or where a new one goes.
      const target = assignmentScope(item.id);
      const exists = items.some((other) => other.id.toLowerCase() === target.toLowerCase() && other.action !== "create");
      const readAt = exists ? target : readAtGroup(target);
      const why = item.kind === "pull-grant" ? `give the App's identity ${item.name} on the registry` : `give the App's identity Reader on ${nameOf(target)}, which records that this Project uses it`;
      const role = item.kind === "pull-grant" ? (item.grant === undefined ? builtInRole.acrPull : builtInRole.repositoryReader) : builtInRole.reader;
      const reason = item.kind === "pull-grant" ? assignReasons.acrPull : assignReasons.reader;
      const principal = items.find((other) => other.kind === "identity")?.id ?? null;

      needs.push({ action: assignAction, scope: readAt, readAt, why, hint: hints.roleAssignment, assigns: { role, principal, scope: exists ? target : groupOf(target), reason } });
    }

    // The login's own push and list rights in a registry in ABAC mode.
    if (isLoginGrant(item.kind) && (item.action === "create" || (item.kind === "push-grant" && item.action === "update"))) {
      const target = assignmentScope(item.id);
      const exists = items.some((other) => other.id.toLowerCase() === target.toLowerCase() && other.action !== "create");
      const readAt = exists ? target : readAtGroup(target);
      const push = item.kind === "push-grant";
      const why = push ? "give your login Repository Contributor on the Project's repositories, to push its image" : "give your login Repository Catalog Lister, to list the registry's repositories";

      needs.push({
        action: assignAction,
        scope: readAt,
        readAt,
        why,
        hint: hints.roleAssignment,
        assigns: {
          role: push ? builtInRole.repositoryContributor : builtInRole.catalogLister,
          principal: null,
          scope: exists ? target : groupOf(target),
          reason: push ? assignReasons.push : assignReasons.list,
          ...(push && at.pushesTo !== undefined && { repositories: at.pushesTo }),
        },
      });
    }
  }

  const { privateRegistry } = at;

  if (privateRegistry !== undefined) {
    const name = nameOf(privateRegistry.id);

    needs.push(...stagingPush(items, { ...privateRegistry.staging, pushesTo: at.pushesTo }, readAtResource(privateRegistry.staging)));
    needs.push({ action: importAction, scope: privateRegistry.id, readAt: readAtResource(privateRegistry), why: `import the image into the private registry ${name}` });

    if (items.some((item) => item.kind === "private-endpoint" && item.action === "create")) {
      needs.push({
        action: approvalAction,
        scope: privateRegistry.id,
        readAt: readAtResource(privateRegistry),
        why: `open a private endpoint to ${name}, which Azure approves at once only for a login that may approve it`,
        whenMissing: "request-approval",
      });
    }
  }

  const { remoteBuild } = at;

  if (remoteBuild !== undefined) {
    const name = nameOf(remoteBuild.id);
    const readAt = readAtResource(remoteBuild);

    if (remoteBuild.importsTools) needs.push({ action: importAction, scope: remoteBuild.id, readAt, why: `copy the build tools into the registry ${name}` });

    needs.push(...remoteBuildNeeds(remoteBuild.id, readAt));
  }

  return needs;
}

/**
 * The push to a private registry's staging registry, by its mode. Classic:
 * `push/write`, as AcrPush grants it. ABAC: `push/write` gives nothing
 * there (Learn, "Azure attribute-based access control (Azure ABAC)
 * repository permissions in Azure Container Registry", read 2026-12-20:
 * AcrPush is "not honored" in a registry in that mode), nor
 * does Owner, which holds no data action; the push is the repository write
 * data action, which a repository role gives, narrowed by a condition the
 * permissions read never shows. So the Plan's push grant there answers it:
 * one the login holds, on the staging registry or above it, whose condition
 * reaches the image is kept (nothing to ask), one the Plan makes asks for the right to make it (above, with
 * the other role assignments). With no push grant in the Plan (a token
 * naming no object ID), the data action itself, its condition unseen.
 */
function stagingPush(items: readonly PlanItem[], staging: { id: string; abac: boolean; pushesTo: string | undefined }, readAt: string): RightNeeded[] {
  const why = `push the image to the staging registry ${nameOf(staging.id)}, which it is imported from`;

  if (!staging.abac) return [{ action: pushAction, scope: staging.id, readAt, why }];

  if (items.some((item) => item.kind === "push-grant" && atOrAbove(assignmentScope(item.id), staging.id))) return [];

  return [{ action: repositoryWriteDataAction, scope: staging.id, readAt, why, data: true, assigns: { role: builtInRole.repositoryContributor, principal: null, scope: staging.id, reason: assignReasons.push, ...(staging.pushesTo !== undefined && { repositories: staging.pushesTo }) } }];
}

/** A build in Azure's Tasks actions on the registry it runs in (`registryId`), asked at `readAt`: each missing one is refused as REMOTE_BUILD_FORBIDDEN. */
function remoteBuildNeeds(registryId: string, readAt: string): RightNeeded[] {
  const name = nameOf(registryId);

  return remoteBuildActions.map((action) => ({ action, scope: registryId, readAt, why: `build the image in Azure, in the registry ${name}`, refusal: "remote-build" }));
}

/** The hint of a missing right that names none of its own: who to ask, for which actions. */
function defaultHint(scope: string, actions: string[]): string {
  const group = groupOf(scope);

  return `ask whoever owns resource group ${nameOf(group)} for a role there that allows ${actions.join(", ")} (Owner has them all), then run the same command again`;
}

/**
 * Refuses with PERMISSION_DENIED, before any write, when the login lacks
 * any of `needs`: the first missing one in `details.action` and
 * `details.scope`, every one in `details.missing`. A missing need that
 * says what to do instead (`whenMissing`) is no refusal: those are
 * returned, for the caller to plan around.
 */
export function checkRights(arm: ArmClient, needs: readonly RightNeeded[]): Promise<RightNeeded[]> {
  return new RightsCheck(arm).check(needs);
}

/** PERMISSION_DENIED for `missing`, `first` among them: its action and scope, every missing one, and `needed[]`. */
function permissionDenied(first: RightNeeded, missing: readonly RightNeeded[]): AzineError {
  const sameScope = missing.flatMap((need) => (need.scope.toLowerCase() === first.scope.toLowerCase() ? [need.action] : []));
  const needed = missing.map(neededEntry);

  return new AzineError("PERMISSION_DENIED", deniedMessage(first, needed), {
    ...(first.next === undefined ? { hint: first.hint ?? defaultHint(first.scope, sameScope) } : { next: first.next }),
    details: { action: first.action, scope: first.scope, missing: missing.map(({ action, scope }) => ({ action, scope })), needed },
  });
}

/**
 * What `preview rm` asks of the login on the registry: reading it, and
 * deleting the Preview's images. Read before anything; any missing refuses naming every role together, the ones a
 * platform team gives a Preview remover: Reader and AcrDelete on a classic
 * registry; in one in ABAC mode, where AcrDelete gives nothing, Repository
 * Contributor and the Catalog Lister for the delete and the repository
 * list. A condition on the Contributor doesn't show in the permissions
 * read: one narrowed to the Preview's repositories counts. A private
 * registry in ABAC mode asks Reader alone: its images go by the purge Job,
 * whose identity gets the Contributor (the purge's own check reads whether
 * the login may assign it), and the login's push grant is on the staging
 * registry, never there.
 */
export async function checkPreviewRemover(arm: ArmClient, registryId: string): Promise<void> {
  // A registry this login can't read has no mode to go by: classic's roles, as ci-apply.ts's `modeOf` takes it; with Reader given, the next run names the ABAC ones if it is in that mode.
  const [granted, found] = await Promise.all([rightsAt(arm, registryId), whenRefused(arm.get(registryId, apiVersions.registry, registry), null)]);

  if (granted === null) return;

  const read = { action: "Microsoft.ContainerRegistry/registries/read", role: builtInRole.reader, reason: assignReasons.previewRegistryRead, data: false };

  const abac = isAbacRegistry(found);
  const purged = abac && found !== null && isPrivateRegistry(found);

  const removes = purged
    ? []
    : abac
    ? [
        { action: repositoryDeleteDataAction, role: builtInRole.repositoryContributor, reason: assignReasons.previewImagesDeleted, data: true },
        { action: catalogListAction, role: builtInRole.catalogLister, reason: assignReasons.previewRepositoriesListed, data: true },
      ]
    : [{ action: "Microsoft.ContainerRegistry/registries/artifacts/delete", role: builtInRole.acrDelete, reason: assignReasons.previewImagesDeleted, data: false }];

  const all = [...removes, read];
  const held = (need: (typeof all)[number]) => holds(granted, need);

  if (all.every(held)) return;

  const needs = all.map(({ action, role, reason }): RightNeeded => ({ action, scope: registryId, readAt: registryId, why: reason, assigns: { role, principal: null, scope: registryId, reason } }));
  const first = needs[all.findIndex((need) => !held(need))] ?? needs[0];

  if (first !== undefined) throw permissionDenied(first, needs);
}

/** One entry of PERMISSION_DENIED's `details.needed[]`; `repositories`: the prefix a repository role's condition narrows it to, none for a role on the whole resource. */
export type Needed = { role: string; roleDefinitionId: string; principal: string | null; scope: string; repositories?: string; why: string } | { action: string; scope: string; why: string };

/** A missing need as `needed[]` lists it: the role assignment it would make, else the action. */
function neededEntry(need: RightNeeded): Needed {
  if (need.assigns === undefined) return { action: need.action, scope: need.scope, why: need.why };

  const { role, principal, scope, reason, repositories } = need.assigns;

  return { role: role.name, roleDefinitionId: role.id, principal, scope, ...(repositories !== undefined && { repositories }), why: reason };
}

/**
 * PERMISSION_DENIED's message, the one place its words live: with a role
 * assignment among what is missing, a line asking whoever owns the group to make them first, then
 * one line per entry, `<role> on <scope> for <identity>: <why>` (`on <scope> under <prefix>` for a
 * repository role narrowed to one); with
 * actions alone, today's single line naming the first.
 */
function deniedMessage(first: Pick<RightNeeded, "action" | "scope" | "why">, needed: readonly Needed[]): string {
  const roleEntry = needed.find((entry) => "role" in entry);

  if (roleEntry === undefined) return `This login can't do ${first.action} on ${first.scope}, which azine needs to ${first.why}; nothing was changed`;

  const lines = needed.map((entry) =>
    "role" in entry ? `  ${entry.role} on ${nameOf(entry.scope)}${entry.repositories === undefined ? "" : ` under ${entry.repositories}`} for ${entry.principal === null ? "your login" : nameOf(entry.principal)}: ${entry.why}` : `  ${entry.action} on ${nameOf(entry.scope)}: ${entry.why}`,
  );

  return [`This login can't make the role assignments azine needs, so nothing was changed. Ask whoever owns ${nameOf(groupOf(roleEntry.scope))} to make them first, or to let your login make them:`, ...lines].join("\n");
}

/** The action that deletes a resource group, as ARM names it (Learn, "Azure permissions for Management and governance", Microsoft.Resources: "Deletes a resource group and all its resources"; read 2026-11-16). */
export const groupDeleteAction = "Microsoft.Resources/subscriptions/resourceGroups/delete";
