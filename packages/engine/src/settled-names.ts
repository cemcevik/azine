// Which of a resource's two names holds in Azure: the one its convention
// gives, or the one with the hash when something else has that one
// (`resource-names.ts` works both out). Every command that reads or makes
// the resource asks here, so each finds what another made.

import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { AzineError } from "./errors.ts";
import { heldByOther, madeForProject } from "./plan.ts";
import { nameOf, registry } from "./arm/resources.ts";
import { proposedNameChoice, settledName } from "./resource-names.ts";
import { heldAssignment } from "./rights.ts";

import type { ArmClient } from "./arm/client.ts";
import type { Tags } from "./plan.ts";
import type { NameChoice, Naming } from "./resource-names.ts";

/** The part of a resource that says whose it is, and an identity's principal. */
const ownedRead = z.object({ tags: z.record(z.string(), z.string()).nullish(), properties: z.object({ principalId: z.string().nullish() }).nullish() });

type OwnedRead = z.infer<typeof ownedRead>;

/**
 * The resource ID that holds for `choice`, `idOf` its two names. Nothing is
 * read when there is no other name to take, or in a group that isn't there
 * (`exists` false). A login that may not read it gets the convention's name:
 * the command's own read of the resource then says what the login lacks.
 *
 * A resource without this Project's tag has the name taken, tagged or not.
 * `usable` says which untagged ones azine uses as they are.
 */
export async function settledId(arm: ArmClient, choice: NameChoice, at: { idOf: (name: string) => string; apiVersion: string; projectId: string; exists?: boolean; usable?: (found: OwnedRead) => Promise<boolean> }): Promise<string> {
  if (choice.taken === null || at.exists === false) return at.idOf(choice.name);

  const held = async (found: OwnedRead) => {
    if (!holdsName(at.projectId, found.tags)) return false;

    return heldByOther(at.projectId, found.tags ?? {}) || at.usable === undefined || !(await at.usable(found));
  };

  const settled = settledName(choice, (candidate) => arm.get(at.idOf(candidate), at.apiVersion, ownedRead), held);

  const name = await settled.then(
    (found) => found.name,
    (error: Error) => {
      if (error instanceof AzineError && error.code === "PERMISSION_DENIED") return choice.name;

      throw error;
    },
  );

  return at.idOf(name);
}

/** What a resource group lists at `path`; nothing for a group that is gone, or that this login may not read. */
export function listedIn<T>(arm: ArmClient, path: string, apiVersion: string, schema: z.ZodType<T>): Promise<T[]> {
  return arm.list(path, apiVersion, schema).catch((error: Error) => {
    if (error instanceof AzineError && (error.code === "PERMISSION_DENIED" || error.details?.status === 404)) return [];

    throw error;
  });
}

/** Whether a resource with these tags isn't this Project's, so that a new resource can't have its name. */
export function holdsName(projectId: string, tags: Tags | null | undefined): boolean {
  return !madeForProject(tags ?? {}, projectId);
}

/**
 * An App's own resource as `schema` reads it; null when it isn't there, or
 * isn't this Project's. Two Projects in one group may each have an App of
 * the same name, so the name alone doesn't say whose the resource is: its
 * tags do, as for a deploy. One without azine's tags isn't the Project's
 * either, and a deploy won't write to it. Every command that works on a
 * deployed App reads it here, so to it another Project's isn't deployed.
 */
export async function readOwnApp<Read extends { tags?: Tags | null | undefined }>(arm: ArmClient, app: { id: string; projectId: string }, apiVersion: string, schema: z.ZodType<Read>): Promise<Read | null> {
  const found = await arm.get(app.id, apiVersion, schema);

  return found === null || holdsName(app.projectId, found.tags) ? null : found;
}

/** The roles azine gives an identity (their GUIDs, any of them) and the resource it gives them on. */
export type GivenRoles = { on: string; roles: readonly string[] };

/**
 * The ID of a managed identity in the group `groupId`, by the name that
 * holds. An untagged one that has the role azine would give it, at that
 * resource or above it, is one a platform team made for this Project: it is
 * used as it is.
 */
export function settledIdentity(arm: ArmClient, choice: NameChoice, at: { groupId: string; projectId: string; exists?: boolean; given: GivenRoles }): Promise<string> {
  const { groupId, given, ...rest } = at;

  const usable = async (found: OwnedRead) => {
    const principal = found.properties?.principalId ?? null;

    return principal !== null && (await holdsGiven(arm, principal, given, groupId));
  };

  return settledId(arm, choice, { ...rest, usable, idOf: (name) => `${groupId}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${name}`, apiVersion: apiVersions.identity });
}

/** Whether the principal has one of `given`'s roles; read at the group while the resource isn't made yet. A login that may not read assignments can't tell, so it is no. */
async function holdsGiven(arm: ArmClient, principal: string, given: GivenRoles, groupId: string): Promise<boolean> {
  const heldAt = (listAt: string) => heldAssignment(arm, given.on, principal, given.roles, "", listAt);

  return heldAt(given.on)
    .catch((error: Error) => {
      if (error instanceof AzineError && error.details?.status === 404) return heldAt(groupId);

      throw error;
    })
    .then(
      (found) => found !== null,
      (error: Error) => {
        if (error instanceof AzineError && (error.code === "PERMISSION_DENIED" || error.details?.status === 404)) return false;

        throw error;
      },
    );
}

/** The kinds of resource whose names are unique across Azure, and how Azure is asked whether one is free. */
const availabilityChecks = {
  // Learn, "Storage Accounts - Check Name Availability" (REST), read 2026-12-27.
  "storage-account": { path: "Microsoft.Storage/checkNameAvailability", type: "Microsoft.Storage/storageAccounts", apiVersion: apiVersions.storage },
  // Learn, "Check Name Availability" (App Service REST), read 2026-12-27.
  "function-app": { path: "Microsoft.Web/checknameavailability", type: "Microsoft.Web/sites", apiVersion: apiVersions.web },
  // Learn, "Registries - Check Name Availability" (REST), read 2026-12-27.
  registry: { path: "Microsoft.ContainerRegistry/checkNameAvailability", type: "Microsoft.ContainerRegistry/registries", apiVersion: apiVersions.registry },
} as const;

const availability = z.object({ nameAvailable: z.boolean() });

/** How long a check may take before the name counts as not free. */
const checkDeadlineMs = 5_000;

/**
 * Whether Azure says `name` is free across all of Azure. No answer within
 * `checkDeadlineMs`, or a login that may not ask, is no: the name with the
 * hash is then the safe one.
 */
export async function nameIsFree(arm: ArmClient, subscription: string, kind: keyof typeof availabilityChecks, name: string): Promise<boolean> {
  const { path, type, apiVersion } = availabilityChecks[kind];

  return arm
    .withSignal(AbortSignal.timeout(checkDeadlineMs))
    .post(`/subscriptions/${subscription}/providers/${path}`, apiVersion, { name, type }, availability)
    .then((answer) => answer.nameAvailable, () => false);
}

/**
 * The registry name that holds for `choice`: this Project's own in the
 * group (when `resourceGroup` says which), else the convention's when it is
 * free across Azure, else the one with the hash.
 */
export async function settledRegistryName(arm: ArmClient, choice: NameChoice, at: { projectId: string; subscription: string; resourceGroup?: string | undefined }): Promise<string> {
  const { projectId, subscription, resourceGroup } = at;

  if (choice.taken === null) return choice.name;

  const read = (name: string) => (resourceGroup === undefined ? Promise.resolve(null) : arm.get(`/subscriptions/${subscription}/resourceGroups/${resourceGroup}/providers/Microsoft.ContainerRegistry/registries/${name}`, apiVersions.registry, registry));
  const { name } = await settledName(choice, read, (found) => holdsName(projectId, found.tags), (candidate) => nameIsFree(arm, subscription, "registry", candidate));

  return name;
}

/**
 * The name azine suggests for a new resource group, Environment or registry
 * where nobody is asked: the convention's, or the one with the hash when
 * something not this Project's has it. Azure is read once the choices it
 * depends on are known (`at`); until then the convention's name stands.
 * Null in an older Project.
 */
export async function suggestedName(arm: ArmClient, naming: Naming, kind: "resource-group" | "environment" | "registry", at: { subscription?: string | undefined; resourceGroup?: string | undefined }): Promise<string | null> {
  const choice = await proposedNameChoice(naming, kind);
  const { projectId } = naming;
  const { subscription, resourceGroup } = at;

  if (choice === null || subscription === undefined) return choice?.name ?? null;

  if (kind === "registry") return settledRegistryName(arm, choice, { projectId, subscription, resourceGroup });

  if (kind === "resource-group") return nameOf(await settledId(arm, choice, { idOf: (name) => `/subscriptions/${subscription}/resourceGroups/${name}`, apiVersion: apiVersions.resourceGroup, projectId }));

  if (resourceGroup === undefined) return choice.name;

  return nameOf(await settledId(arm, choice, { idOf: (name) => `/subscriptions/${subscription}/resourceGroups/${resourceGroup}/providers/Microsoft.App/managedEnvironments/${name}`, apiVersion: apiVersions.environment, projectId }));
}
