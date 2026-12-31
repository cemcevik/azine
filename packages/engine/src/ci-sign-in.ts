import { z } from "zod";

import { AzineError, whenRefused } from "./errors.ts";

import { directoryRoles, graphAppId } from "./directory-roles.ts";
import { environmentDomain, findRegistration, mergeRedirectNotices, redirectUriNeeded, wildcardCallback } from "./easy-auth.ts";
import { productionStage } from "./stage.ts";

import type { ArmClient } from "./arm/client.ts";
import type { CiPlanItem } from "./ci-plan.ts";
import type { GraphClient, LoginIdentity } from "./graph/client.ts";
import type { SignIn, SignInGrantDestroy } from "./login-plan.ts";
import type { PlanNotice } from "./plan.ts";
import type { UntimedSteps } from "./steps.ts";

// How Previews sign in, set up by `ci init`: `wildcard` puts the Environment's
// wildcard callback on each registration the Project's Apps sign in with;
// `per-preview` gives the Previews' CI identity the right to add each
// Preview's own callback: on a tenant with Entra ID P1 the custom directory
// role "azine redirect URIs" assigned at each registration, else Graph's
// `Application.ReadWrite.OwnedBy` and an owner entry on each. A grant that
// can't be made falls back to `wildcard`, with a notice. Never Cloud
// Application Administrator.

/** Graph's `Application.ReadWrite.OwnedBy` app role (observed: granted to a user-assigned identity, 201). */
export const ownedByRoleId = "18a4783c-866b-4cc7-a460-3d5e5662c884";

/** The P1 custom directory role azine makes once per tenant and assigns at one registration. */
export const redirectRoleName = "azine redirect URIs";

/**
 * The role's permissions: the redirect URIs, and the read a service
 * principal lacks (Learn, "Custom role permissions for app registration",
 * Read, read 2026-11-29: "application service principals can't … you must
 * include the appropriate read permissions").
 */
const redirectRolePermissions = ["microsoft.directory/applications/authentication/update", "microsoft.directory/applications/standard/read"] as const;

/**
 * The service plans of Entra ID P1 and P2 (AAD_PREMIUM, AAD_PREMIUM_P2), as
 * `/organization`'s `assignedPlans` would name them: assumed, not observed on a
 * tenant with P1 (one without it showed only WindowsAzure, observed
 * 2026-11-29).
 */
export const premiumPlans = ["41781fb2-bc02-4b7c-bd55-b576c07bb09d", "eec0eb4f-6444-4f95-aba0-50c24d67f998"] as const;

/** How the `per-preview` grant is made: the P1 role, or OwnedBy and owner. */
export type SignInGrantPath = "p1-role" | "owned-by";

/** A registration the Project's Apps sign in with: `objectId` and `redirectUris` null when the login may not read it. */
export type SignInRegistration = { clientId: string; objectId: string | null; name: string; redirectUris: string[] | null; apps: string[]; owners: string[] };

/** What the Previews' CI identity already holds of the grant: the OwnedBy assignment's ID, the P1 role's ID, and its assignment per registration (by object ID). */
export type SignInGrantFound = { ownedBy: string | null; role: string | null; roleAssignments: Record<string, string> };

/** What `ci init` read before the prompt: the registrations, the grant's path, whether the login may make the grant (the prompt's third option), and what is granted. */
export type SignInRead = { registrations: SignInRegistration[]; path: SignInGrantPath; offer: boolean; grant: SignInGrantFound; principalId: string | null };

const idOnly = z.object({ id: z.string() });
const directoryRole = z.object({ roleTemplateId: z.string().nullish() });
const assignedPlans = z.object({ assignedPlans: z.array(z.object({ servicePlanId: z.string().nullish(), capabilityStatus: z.string().nullish() })).nullish() });
const appRoleAssignment = z.object({ id: z.string(), appRoleId: z.string() });
const roleAssignment = z.object({ id: z.string(), roleDefinitionId: z.string(), directoryScopeId: z.string().nullish() });

/** OData's quoting of a string literal. */
function quoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Each registration by its client ID, with its owners; one the login may not read stays, unread. A registration gone from Entra is left out. */
async function readRegistrations(graph: GraphClient, wanted: { clientId: string; name: string; apps: string[] }[]): Promise<SignInRegistration[]> {
  const found = await Promise.all(
    wanted.map(async (entry): Promise<SignInRegistration | null> => {
      const read = await whenRefused(findRegistration(graph, entry.clientId), undefined);

      if (read === null) return null;

      if (read === undefined) return { ...entry, objectId: null, redirectUris: null, owners: [] };

      const owners = await whenRefused(graph.list(`/v1.0/applications(appId=${quoted(entry.clientId)})/owners?$select=id`, idOnly), []);

      return { ...entry, objectId: read.id, name: read.displayName ?? entry.name, redirectUris: read.web?.redirectUris ?? [], owners: owners.map((owner) => owner.id.toLowerCase()) };
    }),
  );

  return found.filter((entry) => entry !== null);
}

/**
 * Whether the tenant has Entra ID P1: an enabled AAD Premium plan in
 * `/organization`'s `assignedPlans` (assumed, as `assignedPlans` names them above); a login that may not read it
 * reads as none.
 */
async function hasP1(graph: GraphClient): Promise<boolean> {
  const [org] = await whenRefused(graph.list("/v1.0/organization?$select=assignedPlans", assignedPlans), []);
  const premium: readonly string[] = premiumPlans;

  return (org?.assignedPlans ?? []).some((plan) => plan.capabilityStatus === "Enabled" && premium.includes(plan.servicePlanId ?? ""));
}

/** The login's directory roles, by template ID (`/me/transitiveMemberOf/microsoft.graph.directoryRole`: Global Administrator for a tenant's admin, none for a company tenant's non-admin; observed 2026-11-29). */
async function rolesOf(graph: GraphClient): Promise<Set<string>> {
  const roles = await whenRefused(graph.list("/v1.0/me/transitiveMemberOf/microsoft.graph.directoryRole?$select=roleTemplateId", directoryRole), []);

  return new Set(roles.flatMap((role) => (role.roleTemplateId == null ? [] : [role.roleTemplateId])));
}

/** What the Previews' CI identity holds of the grant; nothing for an identity not made yet. */
async function grantOf(graph: GraphClient, principalId: string | null, path: SignInGrantPath, registrations: SignInRegistration[]): Promise<SignInGrantFound> {
  if (principalId === null) return { ownedBy: null, role: null, roleAssignments: {} };

  // The app roles a service principal holds (Learn, "List appRoleAssignments granted to a service principal").
  const assigned = await whenRefused(graph.list(`/v1.0/servicePrincipals/${encodeURIComponent(principalId)}/appRoleAssignments?$select=id,appRoleId`, appRoleAssignment), []);
  const ownedBy = assigned.find((entry) => entry.appRoleId === ownedByRoleId)?.id ?? null;

  if (path === "owned-by") return { ownedBy, role: null, roleAssignments: {} };

  // The role by its name, and the identity's assignments of it (Learn, "List roleDefinitions", "List roleAssignments": `$filter` on displayName and principalId).
  const [role] = await whenRefused(graph.list(`/v1.0/roleManagement/directory/roleDefinitions?$filter=${encodeURIComponent(`displayName eq ${quoted(redirectRoleName)}`)}&$select=id`, idOnly), []);
  const assignments = role === undefined ? [] : await whenRefused(graph.list(`/v1.0/roleManagement/directory/roleAssignments?$filter=${encodeURIComponent(`principalId eq ${quoted(principalId)}`)}`, roleAssignment), []);
  const roleAssignments: Record<string, string> = {};

  for (const registration of registrations) {
    const found = assignments.find((entry) => entry.roleDefinitionId === role?.id && entry.directoryScopeId?.toLowerCase() === `/${registration.objectId ?? ""}`.toLowerCase());

    if (found !== undefined && registration.objectId !== null) roleAssignments[registration.objectId] = found.id;
  }

  return { ownedBy, role: role?.id ?? null, roleAssignments };
}

/** Whether the identity holds the whole grant already. */
function granted(read: Omit<SignInRead, "offer">): boolean {
  const { grant, registrations, principalId } = read;
  const pid = (principalId ?? "").toLowerCase();

  if (read.path === "p1-role") return grant.role !== null && registrations.every((entry) => entry.objectId !== null && grant.roleAssignments[entry.objectId] !== undefined);

  return grant.ownedBy !== null && registrations.every((entry) => entry.owners.includes(pid));
}

/**
 * Who sees the prompt's third option: a person whose roles let them
 * finish the grant. P1: Privileged Role Administrator or Global
 * Administrator. Otherwise Global Administrator, or a Privileged
 * Role Administrator who owns every registration; once the identity holds
 * OwnedBy, also Cloud or Application Administrator, or an owner of every
 * registration. Never a service principal.
 */
function offered(me: LoginIdentity, roles: Set<string>, read: Omit<SignInRead, "offer">): boolean {
  if (me.kind !== "user") return false;

  if (granted(read)) return true;

  const has = (role: keyof typeof directoryRoles) => roles.has(directoryRoles[role]);

  if (read.path === "p1-role") return has("globalAdministrator") || has("privilegedRoleAdministrator");

  const ownsAll = read.registrations.every((entry) => entry.owners.includes(me.objectId.toLowerCase()));

  if (has("globalAdministrator") || (has("privilegedRoleAdministrator") && ownsAll)) return true;

  return read.grant.ownedBy !== null && (has("cloudApplicationAdministrator") || has("applicationAdministrator") || ownsAll);
}

/**
 * Reads what the sign-in choice needs, before the prompt: each
 * registration the Project's Apps sign in with (by the client ID azine.json
 * records), the tenant's P1, the login's directory roles, and what the
 * Previews' CI identity (`principalId`, null before it is made) holds;
 * `made`, the registrations a first deploy will make, asked before it.
 */
export async function readSignIn(graph: GraphClient, wanted: { registrations: { clientId: string; name: string; apps: string[] }[]; principalId: string | null; made?: { name: string; apps: string[] }[] }): Promise<SignInRead> {
  const me = await graph.identity();
  const [found, p1, roles] = await Promise.all([readRegistrations(graph, wanted.registrations), hasP1(graph), me.kind === "user" ? rolesOf(graph) : Promise.resolve(new Set<string>())]);
  // Those a first deploy will make, read before it: not in Entra yet, the person who makes them their owner.
  const made = (wanted.made ?? []).map((entry): SignInRegistration => ({ ...entry, clientId: "", objectId: null, redirectUris: [], owners: me.kind === "user" ? [me.objectId.toLowerCase()] : [] }));
  const registrations = [...found, ...made];
  const path: SignInGrantPath = p1 ? "p1-role" : "owned-by";
  const grant = await grantOf(graph, wanted.principalId, path, registrations);
  const read = { registrations, path, grant, principalId: wanted.principalId };

  return { ...read, offer: offered(me, roles, read) };
}

/** A sign-in row of the CI Plan. */
function signInRow(kind: CiPlanItem["kind"], id: string, name: string, action: CiPlanItem["action"], extra: { registration?: string; reason?: string; stage?: "preview" } = {}): CiPlanItem {
  const symbols = { create: "+", update: "~", keep: "=", delete: "-" } as const;

  return { kind, id, name, action, symbol: symbols[action], ...extra };
}

/** What a registration's rows are told apart by: its client ID, or its name while it isn't made yet. */
function registrationKey(entry: SignInRead["registrations"][number]): string {
  return entry.clientId === "" ? entry.name : entry.clientId;
}

/** The wildcard line's row per registration: kept when it holds the line, else added (one the login may not read too: its write says). */
function wildcardRows(read: SignInRead, line: string): CiPlanItem[] {
  return read.registrations.map((entry) => signInRow("redirect-uri", `entra:${registrationKey(entry)}/redirectUris`, line, entry.redirectUris?.includes(line) === true ? "keep" : "create", { registration: entry.name }));
}

/** The grant's rows: OwnedBy once and an owner entry per registration, or the P1 role and its assignment per registration. */
function grantRows(read: SignInRead, identity: string): CiPlanItem[] {
  const pid = (read.principalId ?? "").toLowerCase();
  const stage = "preview" as const;

  // No registration to sign in with: nothing to grant.
  if (read.registrations.length === 0) return [];

  if (read.path === "p1-role") {
    return [
      signInRow("directory-role", read.grant.role ?? `entra:roleDefinitions/${redirectRoleName}`, redirectRoleName, read.grant.role === null ? "create" : "keep"),
      ...read.registrations.map((entry) => {
        const id = entry.objectId === null ? undefined : read.grant.roleAssignments[entry.objectId];

        return signInRow("role-assignment", id ?? `entra:${registrationKey(entry)}/roleAssignments/${identity}`, identity, id === undefined ? "create" : "keep", { registration: entry.name, stage });
      }),
    ];
  }

  return [
    signInRow("graph-permission", `entra:${identity}/appRoleAssignments/${ownedByRoleId}`, identity, read.grant.ownedBy === null ? "create" : "keep", { stage }),
    ...read.registrations.map((entry) => signInRow("registration-owner", `entra:${registrationKey(entry)}/owners/${identity}`, identity, entry.owners.includes(pid) && pid !== "" ? "keep" : "create", { registration: entry.name, stage })),
  ];
}

/**
 * The grant's removal, its rows' IDs the Graph paths deleted: the OwnedBy
 * assignment and the identity's owner entries, or its P1 role assignments.
 * The role definition stays: one per tenant, maybe another Project's too.
 */
export function grantRemovalRows(read: SignInRead, identity: string): CiPlanItem[] {
  const pid = read.principalId;

  if (pid === null) return [];

  const id = encodeURIComponent(pid);
  const stage = "preview" as const;
  const ownedBy = read.grant.ownedBy === null ? [] : [signInRow("graph-permission", `/v1.0/servicePrincipals/${id}/appRoleAssignments/${encodeURIComponent(read.grant.ownedBy)}`, identity, "delete", { stage })];

  const owners = read.registrations.flatMap((entry) =>
    entry.objectId !== null && entry.owners.includes(pid.toLowerCase()) ? [signInRow("registration-owner", `/v1.0/applications/${encodeURIComponent(entry.objectId)}/owners/${id}/$ref`, identity, "delete", { registration: entry.name, stage })] : [],
  );

  const roles = read.registrations.flatMap((entry) => {
    const assignment = entry.objectId === null ? undefined : read.grant.roleAssignments[entry.objectId];

    return assignment === undefined ? [] : [signInRow("role-assignment", `/v1.0/roleManagement/directory/roleAssignments/${encodeURIComponent(assignment)}`, identity, "delete", { registration: entry.name, stage })];
  });

  return [...ownedBy, ...owners, ...roles];
}

/** The notice when Previews sign in through the wildcard line instead of `per-preview`: the grant couldn't be made. */
function grantRefused(read: SignInRead, identity: string, why: "login" | "refused") {
  const who = read.path === "p1-role" ? "a Privileged Role Administrator" : "a Global Administrator";
  const reason = why === "login" ? "this login can't give" : "Entra refused to give";

  return {
    kind: "sign-in-grant-refused" as const,
    message: `${reason} ${identity} the right to add each Preview's redirect URI, so Previews sign in through the wildcard line (ci.signIn wildcard); ${who} can switch the Previews to per-preview sign-in later`,
  };
}

/** The sign-in part of the CI Plan: the mode `ci init` sets (`wildcard` when the grant can't be made), its rows, and the notice of a fallback planned. */
export type SignInPlan = { signIn: SignIn; rows: CiPlanItem[]; notices: { kind: string; message: string }[] };

/**
 * The sign-in rows of the CI Plan: azine.json's `ci.signIn` (`saved` the
 * value before), then for `wildcard` the line on each registration (none
 * without an Environment, `line` null), for `per-preview` the grant, and
 * leaving `per-preview` its removal. A `per-preview` grant missing that the
 * login can't make (`read.offer`) is planned as `wildcard`, with notice
 * `sign-in-grant-refused`.
 */
export function signInPlan(mode: SignIn, saved: SignIn | undefined, read: SignInRead, line: string | null, identity: string): SignInPlan {
  const fallback = mode === "per-preview" && !read.offer && read.registrations.length > 0 && grantRows(read, identity).some((entry) => entry.action !== "keep");
  const signIn = fallback ? "wildcard" : mode;
  const was = saved === undefined || saved === signIn ? {} : { reason: `was ${saved}` };
  const row = signInRow("sign-in", "ci.signIn", signIn, saved === undefined ? "create" : saved === signIn ? "keep" : "update", was);
  const removal = saved === "per-preview" && signIn !== "per-preview" ? grantRemovalRows(read, identity) : [];
  const rows = signIn === "per-preview" ? grantRows(read, identity) : signIn === "wildcard" && line !== null ? wildcardRows(read, line) : [];

  return { signIn, rows: [row, ...removal, ...rows], notices: fallback ? [grantRefused(read, identity, "login")] : [] };
}

/** Graph refusing the login, whatever its code: Authorization_RequestDenied, or P1's "Only companies who have purchased AAD Premium…". */
function refused(error: Error): boolean {
  return error instanceof AzineError && error.code === "PERMISSION_DENIED";
}

/** Adds the wildcard line to each registration lacking it; one Graph refuses (or the login can't read) gets notice `redirect-uri-needed`, once. */
async function addWildcard(graph: GraphClient, read: SignInRead, rows: CiPlanItem[]): Promise<PlanNotice[]> {
  const notices: PlanNotice[] = [];

  for (const row of rows.filter((entry) => entry.kind === "redirect-uri" && entry.action === "create")) {
    const registration = read.registrations.find((entry) => row.id === `entra:${registrationKey(entry)}/redirectUris`);

    if (registration === undefined) continue;

    const needed = () => redirectUriNeeded({ name: registration.name, clientId: registration.clientId }, row.name, registration.redirectUris, registration.apps, productionStage);

    if (registration.objectId === null) {
      notices.push(needed());
      continue;
    }

    const path = `/v1.0/applications/${encodeURIComponent(registration.objectId)}`;

    // Read again before the PATCH: the list may have changed since the Plan (observed: a PATCH of `web.redirectUris` alone answers 204).
    const written = await (async () => {
      const current = (await findRegistration(graph, registration.clientId))?.web?.redirectUris ?? [];

      if (!current.includes(row.name)) await graph.patch(path, { web: { redirectUris: [...current, row.name] } });

      return true;
    })().catch((error: Error) => (refused(error) ? false : Promise.reject(error)));

    if (!written) notices.push(needed());
  }

  return mergeRedirectNotices(notices);
}

/** Makes the grant's rows to add, in order; the Graph paths that remove what this run made, so a refusal part-way takes them back. */
async function makeGrant(graph: GraphClient, read: SignInRead, rows: CiPlanItem[], principalId: string, made: string[]): Promise<void> {
  const pid = encodeURIComponent(principalId);
  let roleId = read.grant.role;

  for (const row of rows.filter((entry) => entry.action === "create")) {
    // By the client ID in the row's ID: two registrations can have one name.
    const registration = read.registrations.find((entry) => row.id.startsWith(`entra:${registrationKey(entry)}/`));

    if (row.kind === "graph-permission") {
      // Graph's own service principal, the assignment's resource (observed: POST …/appRoleAssignments, 201).
      const resource = await graph.get(`/v1.0/servicePrincipals(appId='${graphAppId}')?$select=id`, idOnly);

      if (resource === null) throw new AzineError("AZURE_OPERATION_FAILED", "Microsoft Graph's service principal is missing from this tenant");

      const assignment = await graph.post(`/v1.0/servicePrincipals/${pid}/appRoleAssignments`, { principalId, resourceId: resource.id, appRoleId: ownedByRoleId }, idOnly);

      made.push(`/v1.0/servicePrincipals/${pid}/appRoleAssignments/${encodeURIComponent(assignment.id)}`);
    } else if (row.kind === "registration-owner" && registration?.objectId != null) {
      // Owner by $ref (observed: the identity made an owner of the registration; Learn, "Add owner", 204).
      const objectId = encodeURIComponent(registration.objectId);

      await graph.post(`/v1.0/applications/${objectId}/owners/$ref`, { "@odata.id": graph.directoryObjectUrl(principalId) }, z.unknown());
      made.push(`/v1.0/applications/${objectId}/owners/${pid}/$ref`);
    } else if (row.kind === "directory-role") {
      // The custom role (Learn, "Create unifiedRoleDefinition"; P1 only); not observed on a tenant with P1.
      const role = await graph.post(
        "/v1.0/roleManagement/directory/roleDefinitions",
        { displayName: redirectRoleName, description: "Adds and removes an app registration's redirect URIs (azine's per-preview sign-in)", isEnabled: true, rolePermissions: [{ allowedResourceActions: [...redirectRolePermissions] }] },
        idOnly,
      );

      roleId = role.id;
    } else if (row.kind === "role-assignment" && registration?.objectId != null && roleId !== null) {
      // At one registration's scope, `directoryScopeId: "/<object ID>"` (assumed, not observed on a tenant with P1).
      const assignment = await graph.post("/v1.0/roleManagement/directory/roleAssignments", { principalId, roleDefinitionId: roleId, directoryScopeId: `/${registration.objectId}` }, idOnly);

      made.push(`/v1.0/roleManagement/directory/roleAssignments/${encodeURIComponent(assignment.id)}`);
    }
  }
}

/**
 * Applies the sign-in rows after the CI identities are made
 * (`principalId`: the Previews' CI identity's): the grant's removal first,
 * then the grant, or the wildcard line. A grant Graph refuses part-way is
 * taken back and Previews sign in through the wildcard line, with notice
 * `sign-in-grant-refused`; a removal refused keeps the grant, with notice
 * `sign-in-grant-kept`. The result is the mode azine.json saves.
 */
export async function applySignIn(graph: GraphClient, plan: SignInPlan, read: SignInRead, principalId: string | null, line: string | null, identity: string): Promise<{ signIn: SignIn; notices: ({ kind: string; message: string } | PlanNotice)[] }> {
  const notices: ({ kind: string; message: string } | PlanNotice)[] = [...plan.notices, ...(await removeGrant(graph, plan.rows, identity))];

  if (plan.signIn !== "per-preview") return { signIn: plan.signIn, notices: [...notices, ...(await addWildcard(graph, read, plan.rows))] };

  const made: string[] = [];
  const grant = plan.rows.filter((entry) => ["graph-permission", "registration-owner", "directory-role", "role-assignment"].includes(entry.kind));

  if (principalId === null || !grant.some((entry) => entry.action === "create")) return { signIn: "per-preview", notices };

  try {
    await makeGrant(graph, read, grant, principalId, made);

    return { signIn: "per-preview", notices };
  } catch (error) {
    if (!(error instanceof Error) || !refused(error)) throw error;

    for (const path of made.toReversed()) await whenRefused(graph.delete(path), undefined);

    const wildcard = line === null ? [] : await addWildcard(graph, read, wildcardRows(read, line));

    return { signIn: "wildcard", notices: [...notices, grantRefused(read, identity, "refused"), ...wildcard] };
  }
}

/**
 * Takes the grant off by `rows`' `-` rows (`grantRemovalRows`'), as leaving
 * `per-preview` or Previews going off does; a removal Graph refuses keeps
 * the grant, with notice `sign-in-grant-kept`.
 */
export async function removeGrant(graph: GraphClient, rows: CiPlanItem[], identity: string): Promise<{ kind: string; message: string }[]> {
  const kept: string[] = [];

  for (const row of rows.filter((entry) => entry.action === "delete" && grantKinds.has(entry.kind))) {
    await graph.delete(row.id).catch((error: Error) => (refused(error) ? kept.push(row.registration ?? row.kind) : Promise.reject(error)));
  }

  return kept.length === 0 ? [] : [{ kind: "sign-in-grant-kept", message: `Entra refused to take ${identity}'s per-preview sign-in grant off (${kept.join(", ")}); a Global Administrator can remove it in the Entra admin center` }];
}

/**
 * Sign-in on registrations the Previews gained after CI was set up, by
 * `ci.signIn` (`mode`), leaving every other registration as it is: the
 * wildcard line for `wildcard`, the Previews' CI identity's grant for
 * `per-preview`, nothing for `production`. A grant the login can't give, or
 * Graph refuses, puts the wildcard line on these registrations alone, with
 * notice `sign-in-grant-refused`, whose message ends with who can give it:
 * how is the front end's to say. No `line` (no Environment yet) adds none.
 */
export async function signInOnAdded(graph: GraphClient, mode: SignIn, read: SignInRead, line: string | null, identity: string): Promise<({ kind: string; message: string } | PlanNotice)[]> {
  if (mode === "production") return [];

  const wildcard = async () => (line === null ? [] : addWildcard(graph, read, wildcardRows(read, line)));

  if (mode === "wildcard") return wildcard();

  const rows = grantRows(read, identity);

  if (!rows.some((row) => row.action === "create")) return [];

  const made: string[] = [];

  if (read.offer && read.principalId !== null) {
    try {
      await makeGrant(graph, read, rows, read.principalId, made);

      return [];
    } catch (error) {
      if (!(error instanceof Error) || !refused(error)) throw error;

      for (const path of made.toReversed()) await whenRefused(graph.delete(path), undefined);
    }
  }

  const names = read.registrations.map((entry) => entry.name).join(", ");
  const who = read.path === "p1-role" ? "a Privileged Role Administrator" : "a Global Administrator";

  return [{ kind: "sign-in-grant-refused", message: `This login can't give ${identity} the right to add each Preview's redirect URI on ${names}, so Previews sign in there through the wildcard line; ${who} can give it` }, ...(await wildcard())];
}

/** The kinds of the grant's rows `grantRemovalRows` makes. */
const grantKinds = new Set<CiPlanItem["kind"]>(["graph-permission", "registration-owner", "role-assignment"]);

/** The `ci.signIn` row as Previews go off: azine.json's `ci` drops it. */
export function signInDroppedRow(saved: SignIn): CiPlanItem {
  return signInRow("sign-in", "ci.signIn", saved, "delete");
}

/** The destroy's rows for the grant the Previews' CI identity holds: none when it holds none. */
export function grantDestroyRows(read: SignInRead, identity: string): SignInGrantDestroy[] {
  return grantRemovalRows(read, identity).flatMap((row) =>
    row.kind === "graph-permission" || row.kind === "registration-owner" || row.kind === "role-assignment" ? [{ kind: row.kind, id: row.id, name: row.name, ...(row.registration !== undefined && { registration: row.registration }), symbol: "-" as const }] : [],
  );
}

/**
 * Removes the grant before the CI identities go, each row a step of the
 * destroy's; a refusal doesn't stop the destroy (deleting the identity
 * deletes its service principal, and, it is assumed, the grant with it).
 */
export async function applyGrantDestroy(graph: GraphClient, rows: SignInGrantDestroy[], steps: UntimedSteps): Promise<void> {
  for (const row of rows) {
    if (steps.done(row.id)) continue;

    await steps.run(row.id, () => whenRefused(graph.delete(row.id), undefined));
  }
}


/** The wildcard line for production's Environment (`https://*.<default domain>/.auth/login/aad/callback`); null without one, or while ARM shows no domain. */
export async function environmentWildcard(arm: ArmClient, environmentId: string | null): Promise<string | null> {
  const domain = await environmentDomain(arm, environmentId);

  return domain === null ? null : wildcardCallback(domain);
}
