import { z } from "zod";

import { isRequestDenied } from "./graph/client.ts";

import type { GraphClient, LoginIdentity } from "./graph/client.ts";

// The Entra directory roles a login holds: what azine reads to tell, before
// it writes anything, whether the login may do it.

/** Microsoft Graph's own app ID, whose service principal every tenant has (Learn, "Grant an appRoleAssignment to a service principal"; "az ad app permission"). */
export const graphAppId = "00000003-0000-0000-c000-000000000000";

/** The built-in directory roles azine reads the login for, by template ID (Learn, "Microsoft Entra built-in roles", read 2026-12-28). */
export const directoryRoles = {
  globalAdministrator: "62e90394-69f5-4237-9190-012177145e10",
  privilegedRoleAdministrator: "e8611ab8-c189-46e8-94e1-60213ab1f814",
  cloudApplicationAdministrator: "158c047a-c907-4556-b7ef-446551a6b5f7",
  applicationAdministrator: "9b895d92-2cd3-44c7-9d02-a6ac2d5ea5c3",
  applicationDeveloper: "cf1c38e5-3621-4004-a7cb-879624dced7c",
  aiAdministrator: "d2562ede-74db-457e-a7b6-544e236ebb61",
} as const;

/** A login's directory roles, as "List a user's direct memberships" cast to `microsoft.graph.directoryRole` answers them (`roleTemplateId`). */
const directoryRolesBody = z.object({ value: z.array(z.object({ roleTemplateId: z.string().nullish() })) });

/**
 * Whether the login holds one of `roles`; `denied` when Graph refuses it
 * the read, null when Graph doesn't answer it. Transitive, so a role held
 * through a group counts (`/me/transitiveMemberOf/…`, observed 2026-11-29;
 * a service principal's the same call on its object, Learn, "List
 * servicePrincipal transitive memberOf").
 */
export async function holdsDirectoryRole(graph: GraphClient, identity: LoginIdentity, roles: readonly (keyof typeof directoryRoles)[]): Promise<boolean | "denied" | null> {
  const path = identity.kind === "user" ? "/v1.0/me/transitiveMemberOf/microsoft.graph.directoryRole?$select=roleTemplateId" : `/v1.0/servicePrincipals/${encodeURIComponent(identity.objectId)}/transitiveMemberOf/microsoft.graph.directoryRole?$select=roleTemplateId`;
  const wanted = new Set<string>(roles.map((role) => directoryRoles[role]));

  const read = await graph.get(path, directoryRolesBody).catch((error: Error) => {
    if (isRequestDenied(error)) return "denied" as const;

    throw error;
  });

  return read === "denied" || read === null ? read : read.value.some((role) => wanted.has(role.roleTemplateId ?? ""));
}
