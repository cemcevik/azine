import { z } from "zod";

import { AzineError } from "./errors.ts";
import { isGuid } from "./names.ts";

import type { GraphClient } from "./graph/client.ts";

// Who may sign in to an App set to "Only people I add": the assignments on
// its registration's enterprise app, which requires them. Users are found by
// their sign-in name (UPN) or e-mail, groups by name or object ID. The Graph
// calls alone; `access.ts` puts them together for the commands.

/** The default role every assignment here gives: the app's "Default Access" (Learn, "Grant an appRoleAssignment for a service principal", read 2026-11-19). */
const defaultAppRoleId = "00000000-0000-0000-0000-000000000000";

/** A user or group who may sign in, as `access list` shows it: its object ID, its kind, its name and the address it goes by (a user's sign-in name, a group's mail nickname). */
export type Principal = { id: string; type: "user" | "group"; name: string; address: string };

/** One assignment on an enterprise app (Learn, "appRoleAssignment resource type", read 2026-11-19). */
const assignment = z.object({ id: z.string(), principalId: z.string(), principalType: z.string().nullish(), principalDisplayName: z.string().nullish() });

/** A user or group as Graph reads it (Learn, "user resource type", "group resource type"; `@odata.type` names which, "directoryObject: getByIds", read 2026-11-19). */
const directoryObject = z.object({
  "@odata.type": z.string().nullish(),
  id: z.string(),
  displayName: z.string().nullish(),
  userPrincipalName: z.string().nullish(),
  mail: z.string().nullish(),
  mailNickname: z.string().nullish(),
});

type DirectoryObject = z.infer<typeof directoryObject>;

/** A user or group as azine shows it; null for any other kind of object (a service principal, a device). */
function principalOf(found: DirectoryObject, kind?: "user" | "group"): Principal | null {
  const type = kind ?? (found["@odata.type"] === "#microsoft.graph.user" ? "user" : found["@odata.type"] === "#microsoft.graph.group" ? "group" : null);

  if (type === null) return null;

  const address = type === "user" ? (found.userPrincipalName ?? found.mail ?? found.id) : (found.mailNickname ?? found.id);

  return { id: found.id, type, name: found.displayName ?? address, address };
}

/** A value inside an OData string literal: a single quote doubled (Learn, "Use the $filter query parameter", escaping). */
function literal(value: string): string {
  return encodeURIComponent(value.replaceAll("'", "''"));
}

/** An enterprise app's assignments, each with its object ID: `GET /servicePrincipals/{id}/appRoleAssignedTo` (Learn, "List appRoleAssignments granted for a service principal", read 2026-11-19). */
async function assignmentsOf(graph: GraphClient, servicePrincipalId: string): Promise<z.infer<typeof assignment>[]> {
  return graph.list(`/v1.0/servicePrincipals/${encodeURIComponent(servicePrincipalId)}/appRoleAssignedTo?$select=id,principalId,principalType,principalDisplayName`, assignment);
}

/** Whether an enterprise app's list names `principalId`: a refused assignment read back, to see whether it landed. */
export async function isAssigned(graph: GraphClient, servicePrincipalId: string, principalId: string): Promise<boolean> {
  return (await assignmentsOf(graph, servicePrincipalId)).some((entry) => entry.principalId === principalId);
}

/** How many people and groups an enterprise app's list holds, for `only people you add (<n>)`. */
export async function countAssigned(graph: GraphClient, clientId: string): Promise<number> {
  const found = await graph.get(`/v1.0/servicePrincipals(appId='${encodeURIComponent(clientId)}')?$select=id`, z.object({ id: z.string() }));

  return found === null ? 0 : (await assignmentsOf(graph, found.id)).length;
}

/** One entry of an App's list: the user or group, and the assignment that lets them in. */
export type AccessEntry = Principal & { assignmentId: string };

/**
 * Who may sign in through an enterprise app: its assignments, with each
 * user's sign-in name and each group's nickname read in one call
 * (`POST /directoryObjects/getByIds`, Learn, read 2026-11-19). An
 * assignment of another kind (a service principal's) is left out: `access`
 * manages people and groups.
 */
export async function listAssigned(graph: GraphClient, servicePrincipalId: string): Promise<AccessEntry[]> {
  const assigned = await assignmentsOf(graph, servicePrincipalId);
  const ids = [...new Set(assigned.map((entry) => entry.principalId))];

  if (ids.length === 0) return [];

  const read = await graph.post("/v1.0/directoryObjects/getByIds", { ids, types: ["user", "group"] }, z.object({ value: z.array(directoryObject) }));
  const byId = new Map(read.value.flatMap((found) => (found.id === "" ? [] : [[found.id, found] as const])));

  return assigned.flatMap((entry) => {
    const found = byId.get(entry.principalId);
    const kind: Principal["type"] | undefined = entry.principalType === "User" ? "user" : entry.principalType === "Group" ? "group" : undefined;

    if (kind === undefined) return [];

    const principal: Principal | null = found === undefined ? { id: entry.principalId, type: kind, name: entry.principalDisplayName ?? entry.principalId, address: entry.principalId } : principalOf(found, kind);

    return principal === null ? [] : [{ ...principal, assignmentId: entry.id }];
  });
}

/**
 * The users and groups `who` names in the tenant: an object ID, a user's
 * sign-in name or e-mail (`userPrincipalName` or `mail`), or a group's
 * name or nickname (`displayName` or `mailNickname`). Several may match
 * (two groups of one name); none is an empty list.
 */
export async function findPrincipals(graph: GraphClient, who: string): Promise<Principal[]> {
  const select = "id,displayName,userPrincipalName,mail,mailNickname";

  if (isGuid(who)) {
    const found = await graph.get(`/v1.0/directoryObjects/${encodeURIComponent(who)}?$select=${select}`, directoryObject);
    const principal = found === null ? null : principalOf(found);

    return principal === null ? [] : [principal];
  }

  if (who.includes("@")) {
    const users = await graph.list(`/v1.0/users?$filter=${encodeURIComponent("userPrincipalName eq ")}'${literal(who)}'${encodeURIComponent(" or mail eq ")}'${literal(who)}'&$select=${select}`, directoryObject);

    return users.flatMap((found) => principalOf(found, "user") ?? []);
  }

  const groups = await graph.list(`/v1.0/groups?$filter=${encodeURIComponent("displayName eq ")}'${literal(who)}'${encodeURIComponent(" or mailNickname eq ")}'${literal(who)}'&$select=${select}`, directoryObject);

  return groups.flatMap((found) => principalOf(found, "group") ?? []);
}

/**
 * Lets a user or group sign in: an assignment with the default role
 * (`POST /servicePrincipals/{id}/appRoleAssignedTo`, 201; Learn, "Grant an
 * appRoleAssignment for a service principal"). One already there is kept:
 * Graph answers 400 `EntitlementGrant entry already exists.`, so the list
 * is read first and that answer taken as done.
 */
export async function assign(graph: GraphClient, servicePrincipalId: string, principal: Pick<Principal, "id">): Promise<void> {
  const assigned = await assignmentsOf(graph, servicePrincipalId);

  if (assigned.some((entry) => entry.principalId === principal.id)) return;

  await graph
    .post(`/v1.0/servicePrincipals/${encodeURIComponent(servicePrincipalId)}/appRoleAssignedTo`, { principalId: principal.id, resourceId: servicePrincipalId, appRoleId: defaultAppRoleId }, z.unknown())
    .catch((error: Error) => {
      if (error instanceof AzineError && error.details?.status === 400 && error.message.includes("already exists")) return null;

      throw error;
    });
}

/** Takes an assignment off (`DELETE /servicePrincipals/{id}/appRoleAssignedTo/{assignmentId}`, 204; Learn, "Delete appRoleAssignedTo"); one already gone counts as done. */
export async function unassign(graph: GraphClient, servicePrincipalId: string, assignmentId: string): Promise<void> {
  await graph.delete(`/v1.0/servicePrincipals/${encodeURIComponent(servicePrincipalId)}/appRoleAssignedTo/${encodeURIComponent(assignmentId)}`);
}
