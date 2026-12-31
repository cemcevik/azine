import { z } from "zod";

import { graphAppId, holdsDirectoryRole } from "./directory-roles.ts";
import { isRequestDenied } from "./graph/client.ts";

import type { GraphClient } from "./graph/client.ts";
import type { RegistrationItem, Tenant } from "./login-plan.ts";
import type { PlanNotice } from "./plan.ts";
import type { Stage } from "./stage.ts";

// The approval people on an App's list need before they can sign in. An
// enterprise app that requires assignment takes no approval from the person
// signing in: "When an application requires assignment, user consent for that
// application isn't allowed. … Be sure to grant tenant-wide admin consent to
// apps that require assignment" (Learn, "Restrict a Microsoft Entra app to a
// set of users", read 2026-12-28). So where azine sets up a list it also
// approves the App for the whole tenant, for signing in and reading the name
// and e-mail alone; the list still decides who gets in ("User access to
// applications can still be limited, even when tenant-wide admin consent is
// already granted", Learn, "Overview of user and admin consent"). An App
// open to the whole tenant needs the same where the tenant lets nobody
// approve an app for themselves, and nothing elsewhere.

/** What Easy Auth's sign-in asks for, and all azine ever approves. */
const signInScopes = ["openid", "profile", "email"] as const;

const signInScope = signInScopes.join(" ");

/** A delegated permission grant (Learn, "oAuth2PermissionGrant resource type"); a person's own has `scope` with a leading space (observed 2026-12-28). */
const permissionGrant = z.object({ consentType: z.string(), resourceId: z.string(), scope: z.string().nullish() });

const idOnly = z.object({ id: z.string() });

/** A registration's enterprise app, or Microsoft Graph's own, by its app ID; null when the tenant has none. */
async function enterpriseAppId(graph: GraphClient, appId: string): Promise<string | null> {
  return (await graph.get(`/v1.0/servicePrincipals(appId='${encodeURIComponent(appId)}')?$select=id`, idOnly))?.id ?? null;
}

/**
 * Whether a registration's sign-in is approved for the whole tenant:
 * `given`; `none`; `partial`, an approval for Microsoft Graph that lacks one
 * of the three, which azine leaves as whoever gave it made it; `unread`
 * where Graph refuses the login the read.
 */
export type Approval = "given" | "none" | "partial" | "unread";

/** The approval as Entra has it, read by the enterprise app's `clientId`, which also keeps Graph's replication delay small (Learn, "List oAuth2PermissionGrants", read 2026-12-28). */
export async function readApproval(graph: GraphClient, clientId: string): Promise<Approval> {
  try {
    const client = await enterpriseAppId(graph, clientId);

    if (client === null) return "none";

    const filter = encodeURIComponent(`clientId eq '${client}'`);
    const forEveryone = (await graph.list(`/v1.0/oauth2PermissionGrants?$filter=${filter}`, permissionGrant)).filter((grant) => grant.consentType === "AllPrincipals");

    if (forEveryone.length === 0) return "none";

    const resource = await enterpriseAppId(graph, graphAppId);
    const onGraph = forEveryone.filter((grant) => grant.resourceId === resource);
    const scopes = new Set(onGraph.flatMap((grant) => (grant.scope ?? "").split(" ")));

    if (signInScopes.every((scope) => scopes.has(scope))) return "given";

    return onGraph.length === 0 ? "none" : "partial";
  } catch (error) {
    if (error instanceof Error && isRequestDenied(error)) return "unread";

    throw error;
  }
}

/** The directory roles that may approve an App for the whole tenant (Learn, "Grant tenant-wide admin consent to an application", read 2026-12-28; a Global Administrator's approval observed the same day). */
const approverRoles = ["globalAdministrator", "privilegedRoleAdministrator", "cloudApplicationAdministrator", "applicationAdministrator", "aiAdministrator"] as const;

/** The Graph permissions that let a service principal give the approval (Learn, "Create oAuth2PermissionGrant", permissions). */
const approverAppRoles = new Set(["DelegatedPermissionGrant.ReadWrite.All", "Directory.ReadWrite.All"]);

/** Whether this login may approve an App for the whole tenant; null when the reads can't tell, and Graph's answer to the write settles it. */
async function mayApprove(graph: GraphClient): Promise<boolean | null> {
  const identity = await graph.identity();

  if (identity.kind === "service-principal" && (await graph.appRoles()).some((role) => approverAppRoles.has(role))) return true;

  const role = await holdsDirectoryRole(graph, identity, approverRoles);

  // Graph lets a person read their own roles; a service principal refused that read has no rights in Entra.
  return role === "denied" ? (identity.kind === "user" ? null : false) : role;
}

/** "Get authorizationPolicy" (Learn): what the default user role may approve ("defaultUserRolePermissions resource type"). */
const consentPolicyBody = z.object({ defaultUserRolePermissions: z.object({ permissionGrantPoliciesAssigned: z.array(z.string()).nullish() }).nullish() });

/**
 * Whether the tenant lets nobody approve an app for themselves: the list of
 * what its default users may approve names no `ManagePermissionGrantsForSelf.*`
 * policy ("An empty list indicates user consent to apps is disabled", Learn,
 * "defaultUserRolePermissions resource type", read 2026-12-28; Learn's
 * pages write the name with a small and a capital m). False when Graph refuses the read, doesn't
 * answer it, or leaves the list out: nothing is then known, so nothing is
 * said.
 */
async function nobodyApprovesForThemselves(graph: GraphClient): Promise<boolean> {
  const policy = await graph.get("/v1.0/policies/authorizationPolicy", consentPolicyBody).catch((error: Error) => (isRequestDenied(error) ? null : Promise.reject(error)));
  const assigned = policy?.defaultUserRolePermissions?.permissionGrantPoliciesAssigned ?? null;

  return assigned !== null && !assigned.some((entry) => entry.toLowerCase().startsWith("managepermissiongrantsforself."));
}

/** Those of `entries` whose people need an administrator's approval: each `people` one, and each `tenant` one where nobody approves for themselves. The tenant's policy is read only when a `tenant` one is there. */
async function needingApproval<Entry extends { access: "tenant" | "people" }>(graph: GraphClient, entries: readonly Entry[]): Promise<Entry[]> {
  const tenantToo = entries.some((entry) => entry.access === "tenant") && (await nobodyApprovesForThemselves(graph));

  return entries.filter((entry) => entry.access === "people" || tenantToo);
}

/** What a deploy or CI's setup does about an approval that isn't there: gives it, by whose right (null when no read shows the login may, and Graph's answer settles it), or leaves it to an administrator. */
export type ApprovalPlan = NonNullable<RegistrationItem["approval"]>;

/**
 * The approval of a registration azine makes, or made, that has none. Where
 * no read shows whether the login may, it is tried only when `first`: as
 * the registration is made or first signs an App in. After that it waits for
 * an administrator, so a deploy that changes nothing asks nothing.
 */
async function approvalByLogin(graph: GraphClient, first: boolean): Promise<ApprovalPlan> {
  const may = await mayApprove(graph);

  if (may === false || (may === null && !first)) return { action: "needed" };

  return { action: "grant", as: may === null ? null : (await graph.identity()).kind };
}

/**
 * The approval of a registration that is there: undefined when it has it,
 * or when the login may not read it. One someone else made is only read:
 * approving it is for whoever runs it. `first`: the deploy sets up its first
 * sign-in on an App.
 */
async function approvalMissing(graph: GraphClient, row: RegistrationItem, clientId: string, first: boolean): Promise<ApprovalPlan | undefined> {
  const found = await readApproval(graph, clientId);

  if (found === "given") return undefined;

  if (found === "partial") return { action: "needed" };

  // A sign-in set up by this deploy with an approval the login may not read: tried, and Graph's answer said.
  if (found === "unread" && (!row.madeByAzine || !first)) return undefined;

  return row.madeByAzine ? approvalByLogin(graph, first) : { action: "needed" };
}

/** `rows` with the approval each one that an App signs in with still needs (`needingApproval`). `setsUp`: whether the deploy first sets up a row's sign-in on one of its Apps. */
export async function planApprovals(graph: GraphClient, rows: RegistrationItem[], setsUp: (row: RegistrationItem) => boolean): Promise<RegistrationItem[]> {
  const needing = new Set(await needingApproval(graph, rows.filter((row) => row.apps.length > 0 && row.action !== "delete" && row.unread !== true)));

  return Promise.all(
    rows.map(async (row) => {
      if (!needing.has(row)) return row;

      const { approval: _before, ...rest } = row;
      const approval = row.clientId === undefined ? await approvalByLogin(graph, true) : await approvalMissing(graph, row, row.clientId, setsUp(row));

      return approval === undefined ? rest : { ...rest, approval };
    }),
  );
}

/** The approval each registration of the Previews' still needs (`needingApproval`), by its key: one azine makes by the login's right, one brought by its client ID as Entra has it. */
export async function previewApprovals(graph: GraphClient, wanted: readonly { key: string; access: "tenant" | "people"; clientId?: string | undefined }[]): Promise<Map<string, ApprovalPlan>> {
  const needing = await needingApproval(graph, wanted);

  const read = await Promise.all(
    needing.map(async ({ key, clientId }): Promise<[string, ApprovalPlan][]> => {
      if (clientId === undefined) return [[key, await approvalByLogin(graph, true)]];

      const found = await readApproval(graph, clientId);

      return found === "given" || found === "unread" ? [] : [[key, { action: "needed" }]];
    }),
  );

  return new Map(read.flat());
}

/**
 * Approves a registration azine made for the whole tenant (`POST
 * /oauth2PermissionGrants`, `consentType` `AllPrincipals`; 201, observed
 * 2026-12-28); nothing is sent when it is there, and one that lacks a
 * permission is left alone. False when an administrator still has to: Graph
 * refused the login. It goes with the registration's enterprise app:
 * deleting a registration deletes that too, and once the registration is
 * purged it can't be restored (Learn, "Restore a recently deleted
 * application registration", read 2026-12-28).
 */
export async function approveSignIn(graph: GraphClient, clientId: string): Promise<boolean> {
  const before = await readApproval(graph, clientId);

  if (before === "given" || before === "partial") return before === "given";

  try {
    const [client, resource] = await Promise.all([enterpriseAppId(graph, clientId), enterpriseAppId(graph, graphAppId)]);

    await graph.post("/v1.0/oauth2PermissionGrants", { clientId: client, consentType: "AllPrincipals", resourceId: resource, scope: signInScope }, idOnly);

    return true;
  } catch (error) {
    if (error instanceof Error && isRequestDenied(error)) return false;

    // One given meanwhile is as good as this one.
    if ((await readApproval(graph, clientId)) === "given") return true;

    throw error;
  }
}

/**
 * Notice `sign-in-approval-needed`. `link`: Entra's page that asks an
 * administrator for exactly these permissions (Learn, "Admin consent on the
 * Microsoft identity platform", read 2026-12-28); it needs a redirect URI
 * that is on the registration, so null without one. `command`: the same by
 * `az` (Learn, "az ad app permission grant": for all users unless told
 * otherwise).
 */
export function approvalNeeded(graph: GraphClient, registration: { name: string; clientId: string }, at: { access: "tenant" | "people"; tenant: Tenant; redirect: string | null; apps: string[]; stage: Stage["kind"] }): Extract<PlanNotice, { kind: "sign-in-approval-needed" }> {
  const link = at.redirect === null ? null : graph.adminConsentUrl(at.tenant.id, registration.clientId, signInScope, at.redirect);
  const command = `az ad app permission grant --id ${registration.clientId} --api ${graphAppId} --scope "${signInScope}"`;
  const apps = at.apps.join(", ");
  const preview = at.stage === "preview";
  const waiting = at.access === "people" ? `The people you add to ${apps}${preview ? "'s Previews" : ""} can't sign in` : `People in ${at.tenant.name} can't sign in to ${apps}${preview ? "'s Previews" : ""}`;

  return {
    kind: "sign-in-approval-needed",
    message: `${waiting} until an administrator of ${at.tenant.name} approves the app registration ${registration.name} (client ${registration.clientId}): ${link === null ? "" : `they open ${link} · or `}they run: ${command}`,
    registration: { name: registration.name, clientId: registration.clientId },
    link,
    command,
    access: at.access,
    apps: at.apps,
    stage: at.stage,
  };
}
