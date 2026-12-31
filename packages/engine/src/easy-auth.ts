import { z } from "zod";

import { AzineError, whenRefused } from "./errors.ts";
import { apiVersions } from "./api-versions.ts";
import { containerApp, nameOf } from "./arm/resources.ts";
import { holdsDirectoryRole } from "./directory-roles.ts";
import { assign, countAssigned, isAssigned } from "./access-list.ts";
import { GraphClient, isRequestDenied } from "./graph/client.ts";
import { needsLogin } from "./login-plan.ts";
import { missingOwnership, notOwner, whileOwnershipApplies } from "./registration-owners.ts";
import { previewNames, registrationName } from "./resource-names.ts";
import { approvalNeeded, approveSignIn, planApprovals, readApproval } from "./sign-in-approval.ts";

import type { ApprovalPlan } from "./sign-in-approval.ts";
import type { Principal } from "./access-list.ts";
import type { ArmClient } from "./arm/client.ts";
import type { ContainerApp } from "./arm/resources.ts";
import type { CloudProfile } from "./cloud.ts";
import type { GraphDeps, LoginIdentity } from "./graph/client.ts";
import type { Access, KeptUri, RegistrationDestroy, RegistrationItem, SignIn, Tenant } from "./login-plan.ts";
import type { PlanNotice } from "./plan.ts";
import type { PreviewRow } from "./previews.ts";
import type { MissingOwnership, OwnershipRequest, OwnershipWait } from "./registration-owners.ts";
import type { Naming, PreviewNames, RegistrationNaming } from "./resource-names.ts";
import type { Stage } from "./stage.ts";
import type { UntimedSteps } from "./steps.ts";
import type { LoginRead, Target } from "./target.ts";

// Easy Auth: a login in front of an App, signing in with an Entra app
// registration and no client secret. Apps
// set to `tenant` share the Project's registration, `azine-<project>`,
// tagged `azine:p=<projectId>` (registrations carry no Azure tags). Each
// App using it has its redirect URI `https://<host>/.auth/login/aad/callback`
// on it and Easy Auth's config on its Target, written by ARM.

/** An app registration as azine reads it (Learn, "application resource type", read 2026-11-19). */
const application = z.object({
  id: z.string(),
  appId: z.string(),
  displayName: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
  web: z.object({ redirectUris: z.array(z.string()).nullish(), implicitGrantSettings: z.object({ enableIdTokenIssuance: z.boolean().nullish() }).nullish() }).nullish(),
});

export type Application = z.infer<typeof application>;

const organization = z.object({ id: z.string(), displayName: z.string().nullish(), verifiedDomains: z.array(z.object({ name: z.string(), isDefault: z.boolean().nullish() })).nullish() });

const servicePrincipal = z.object({ id: z.string(), appId: z.string() });

/** The tag a registration azine made for the Project carries. */
export function registrationTag(projectId: string): string {
  return `azine:p=${projectId}`;
}

/** The tag a `people` App's own registration carries beside the Project's. */
function registrationAppTag(app: string): string {
  return `azine:a=${app}`;
}

/** The tag a registration of the Previews' own carries beside the Project's (`ci.previewRegistration` `separate`); one App's Previews' carries the App's tag too. */
const previewsRegistrationTag = "azine:previews";

/** What `appTagged` names the Previews' own registration by: never an App's name, so neither the Project's nor an App's own is taken for it. */
export const previewsRegistrationKey = ":previews";

/** What `appTagged` names the registration of a `people` App's Previews by, theirs alone: never an App's name, as `previewsRegistrationKey`. */
export function appPreviewsKey(app: string): string {
  return `${previewsRegistrationKey}/${app}`;
}

/**
 * Whose registration one azine made is, by its tags and never its name (an
 * App called `previews` has one named as the Previews' own): the App of its
 * `azine:a=` tag; null for the Project's shared one;
 * `previewsRegistrationKey` for the Previews' own; `appPreviewsKey` for
 * one App's Previews'.
 */
export function appTagged(found: Application): string | null {
  const app = found.tags?.find((entry) => entry.startsWith("azine:a="))?.slice("azine:a=".length);

  if (found.tags?.includes(previewsRegistrationTag) === true) return app === undefined ? previewsRegistrationKey : appPreviewsKey(app);

  return app ?? null;
}

/** The tags a registration azine makes carries beside the Project's, by its key: what `appTagged` reads back. */
function ownTags(key: string | null): string[] {
  if (key === null) return [];

  if (key === previewsRegistrationKey) return [previewsRegistrationTag];

  const previewsOf = appPreviewsKey("");

  return key.startsWith(previewsOf) ? [registrationAppTag(key.slice(previewsOf.length)), previewsRegistrationTag] : [registrationAppTag(key)];
}

/** The redirect URI an App's login comes back to (Learn, "Authentication and authorization in Azure Container Apps"). */
export function callbackUri(fqdn: string): string {
  return `https://${fqdn}/.auth/login/aad/callback`;
}

/**
 * The one redirect URI covering every App on an Environment's default
 * domain: a whole-label wildcard, which Graph accepts and sign-in works
 * through; a partial one (`https://web-*.…`) Graph refuses with
 * `InvalidUriScheme` (observed).
 */
export function wildcardCallback(domain: string): string {
  return `https://*.${domain}/.auth/login/aad/callback`;
}

/** Whether the redirect URIs hold an App's callback: its own, or the wildcard of the domain its host is on. */
function callbackCovered(uris: string[], fqdn: string): boolean {
  const domain = domainOfHost(fqdn);

  return uris.includes(callbackUri(fqdn)) || (domain !== null && uris.includes(wildcardCallback(domain)));
}

/** How a diff tells an App's callback is on its registration: `callbackCovered`, or for a Preview under `ci.signIn` `production` always (it gets none). */
type CallbackCovered = (uris: string[], fqdn: string) => boolean;

/** The Preview deploys under `ci.signIn` `production` add no callback. */
function noCallback(project: { preview?: boolean | undefined; signIn?: SignIn | undefined }): boolean {
  return project.preview === true && project.signIn === "production";
}

/** The ID a registration row of the Plan goes by: the Project's own, or one brought, by its client ID. */
export function registrationId(registration: { projectId: string; app?: string } | { clientId: string }): string {
  if (!("projectId" in registration)) return `entra:${registration.clientId}`;

  return registration.app === undefined ? `entra:${registration.projectId}` : `entra:${registration.projectId}/${registration.app}`;
}

/** A Graph client with the same login, fetch and clock as the ARM client's. */
export function graphClient(deps: GraphDeps, cloud: CloudProfile, signal?: AbortSignal): GraphClient {
  return new GraphClient(deps, cloud, signal === undefined ? {} : { signal });
}

/**
 * The directory roles that may create app registrations whatever the
 * tenant's policy (Learn, "Microsoft Entra built-in roles").
 */
const creatorRoles = ["applicationAdministrator", "applicationDeveloper", "cloudApplicationAdministrator", "globalAdministrator"] as const;

/** The Graph app roles that let a service principal create registrations (Learn, "Create application", permissions: Application.ReadWrite.OwnedBy, Application.ReadWrite.All). */
const creatorAppRoles = new Set(["Application.ReadWrite.All", "Application.ReadWrite.OwnedBy"]);

/** "Get authorizationPolicy" (Learn): the default user role's `allowedToCreateApps` ("defaultUserRolePermissions resource type"). */
const authorizationPolicyBody = z.object({ defaultUserRolePermissions: z.object({ allowedToCreateApps: z.boolean() }).partial().nullish() });

/**
 * Whether this login may create an app registration, read before the
 * Plan so a login that may not is asked for one in the question flow; null when
 * the reads can't tell, and the create's own refusal after the confirm stays
 * the safety net.
 *
 * A service principal: its Graph token's `roles` (Learn, "Access token
 * claims reference": `roles`, an app token's application permissions)
 * holding Application.ReadWrite.All or .OwnedBy, else a directory role
 * that creates; Graph refusing it that read (403
 * `Authorization_RequestDenied`, observed for a platform team's service
 * principal) is a no. A person: the tenant's policy letting every user
 * create, else a directory role that creates; the policy refused, a role
 * found still says yes, else it can't tell.
 */
export async function mayCreateRegistrations(graph: GraphClient): Promise<boolean | null> {
  const identity = await graph.identity();
  const holdsRole = () => holdsDirectoryRole(graph, identity, creatorRoles);

  if (identity.kind === "service-principal") {
    if ((await graph.appRoles()).some((role) => creatorAppRoles.has(role))) return true;

    const role = await holdsRole();

    return role === null ? null : role === true;
  }

  const policy = await graph.get("/v1.0/policies/authorizationPolicy", authorizationPolicyBody).catch((error: Error) => (isRequestDenied(error) ? ("denied" as const) : Promise.reject(error)));

  if (policy === null) return null;

  if (policy !== "denied" && policy.defaultUserRolePermissions?.allowedToCreateApps === true) return true;

  const role = await holdsRole();

  if (role === true) return true;

  return policy === "denied" || role === null ? null : false;
}

/**
 * The login's tenant: its name and default domain from Graph's
 * `/organization` (Learn, "Get organization", read 2026-11-19), else its
 * ID alone (`tenantId` from the login's token) when the login may not
 * read it, as a service principal without Graph rights.
 */
export async function readTenant(graph: GraphClient, tenantId: string): Promise<Tenant> {
  const found = await whenRefused(graph.list("/v1.0/organization?$select=id,displayName,verifiedDomains", organization), []);
  const [org] = found;

  if (org === undefined) return { id: tenantId, name: tenantId, domain: null };

  return { id: org.id, name: org.displayName ?? org.id, domain: org.verifiedDomains?.find((domain) => domain.isDefault === true)?.name ?? null };
}

/** Every registration azine made for the Project, found by its tag: the shared one and each `people` App's own. */
export async function projectRegistrations(graph: GraphClient, projectId: string): Promise<Application[]> {
  const tag = registrationTag(projectId);
  const filter = encodeURIComponent(`tags/any(t:t eq '${tag}')`);
  const found = await graph.list(`/v1.0/applications?$filter=${filter}&$select=id,appId,displayName,tags,web`, application);

  // Checked here too, not left to Graph's filter alone: only a registration carrying the Project's tag is ever azine's to delete.
  return found.filter((entry) => entry.tags?.includes(tag) === true);
}

/**
 * The registrations azine made for the Project, by the client IDs
 * azine.json records (`madeAppRegistration`), not by tag: a Preview deploy
 * under `ci.signIn` `per-preview` runs as CI's identity, whose grant
 * lets it read the registrations it holds, not list the tenant's. One
 * gone from Entra is left out.
 */
async function madeByClientId(graph: GraphClient, project: { projectId: string; made?: string | undefined }, apps: { made?: string | undefined }[]): Promise<Application[]> {
  const tag = registrationTag(project.projectId);
  const clientIds = [...new Set([project.made, ...apps.map((app) => app.made)].filter((clientId) => clientId !== undefined))];
  const found = await Promise.all(clientIds.map((clientId) => findRegistration(graph, clientId)));

  return found.flatMap((entry) => (entry !== null && entry.tags?.includes(tag) === true ? [entry] : []));
}

/** The registration azine made for the Project's `tenant` Apps, found by its tag; null when there is none. */
export async function findProjectRegistration(graph: GraphClient, projectId: string): Promise<Application | null> {
  return (await projectRegistrations(graph, projectId)).find((found) => appTagged(found) === null) ?? null;
}

/** A `people` App's own registration: the one it brought, by its client ID, else the one azine made for it, by its tags; null when there is none. */
export async function findAppRegistration(graph: GraphClient, projectId: string, app: string, brought?: string): Promise<Application | null> {
  if (brought !== undefined) return findRegistration(graph, brought);

  return (await projectRegistrations(graph, projectId)).find((found) => appTagged(found) === app) ?? null;
}

/** A registration by its client ID (`appId`); null when the tenant has none. */
export function findRegistration(graph: GraphClient, clientId: string): Promise<Application | null> {
  return graph.get(`/v1.0/applications(appId='${encodeURIComponent(clientId)}')?$select=id,appId,displayName,tags,web`, application);
}

/**
 * Makes the Project's registration, single tenant with ID tokens on and
 * no redirect URI yet (observed: the callback answers 401 with ID tokens
 * off), tagged for the Project, then its service principal (the
 * enterprise app; Entra puts no one on its list).
 * A tenant that refuses the login (`Authorization_RequestDenied`) is
 * APP_REGISTRATION_REFUSED, before any ARM write.
 */
async function createRegistration(graph: GraphClient, wanted: { name: string; projectId: string; key: string | null; tenant: Tenant }): Promise<{ clientId: string; objectId: string }> {
  const tags = [registrationTag(wanted.projectId), ...ownTags(wanted.key)];

  const made = await graph
    .post(
      "/v1.0/applications",
      { displayName: wanted.name, signInAudience: "AzureADMyOrg", tags, web: { redirectUris: [], implicitGrantSettings: { enableIdTokenIssuance: true } } },
      application,
    )
    .catch((error: Error) => {
      if (isRequestDenied(error)) throw registrationRefused(wanted.tenant, error);

      throw error;
    });

  await ensureServicePrincipal(graph, made.appId);

  return { clientId: made.appId, objectId: made.id };
}

/** APP_REGISTRATION_REFUSED: the tenant doesn't let the login create registrations. */
function registrationRefused(tenant: Tenant, cause?: unknown): AzineError {
  return new AzineError("APP_REGISTRATION_REFUSED", `${tenant.name} doesn't let your login create app registrations`, {
    next: { kind: "app-registration-refused" },
    details: { tenant: tenant.id },
    cause,
  });
}

/** The registration's service principal, made when it has none (a deploy cut short between the two creates). */
async function ensureServicePrincipal(graph: GraphClient, clientId: string): Promise<void> {
  const found = await graph.get(`/v1.0/servicePrincipals(appId='${encodeURIComponent(clientId)}')?$select=id,appId`, servicePrincipal);

  if (found === null) await graph.post("/v1.0/servicePrincipals", { appId: clientId }, servicePrincipal);
}

/** A registration's service principal (its enterprise app) as `people` reads it: whether only those assigned may sign in. */
const assignedPrincipal = z.object({ id: z.string(), appId: z.string(), appRoleAssignmentRequired: z.boolean().nullish() });

/** A registration's service principal (its enterprise app) by its client ID; null when it has none. */
export function servicePrincipalOf(graph: GraphClient, clientId: string): Promise<z.infer<typeof assignedPrincipal> | null> {
  return graph.get(`/v1.0/servicePrincipals(appId='${encodeURIComponent(clientId)}')?$select=id,appId,appRoleAssignmentRequired`, assignedPrincipal);
}

/**
 * How a write to a registration is sent: at once for one azine made; for
 * one brought, through `whileOwnershipApplies`, which reads back whether a
 * refused write landed (`landed`).
 */
type Guard = (write: () => Promise<void>, landed: () => Promise<boolean>) => Promise<void>;

/** A write to a registration azine made: sent as it is. */
const direct: Guard = (write) => write();

/**
 * "Only people I add" on a registration: its enterprise app requires
 * assignment (`PATCH /servicePrincipals/{id}`
 * `appRoleAssignmentRequired: true`, 204), so anyone not assigned is
 * refused with AADSTS50105. Entra puts no one on the list of an enterprise
 * app made through Graph (observed in real Azure: no assignment after
 * `POST /servicePrincipals`, and `access list` showed only the person
 * added), so while the list is set up, a person's login is assigned first
 * with the default role, as `access add` does; a service principal's is
 * not. Assigned before the requirement, so a deploy cut short between the
 * two assigns on its rerun. `people`: who goes on the list instead of the
 * login, by object ID, whether or not it requires assignment already.
 */
async function requireAssignment(graph: GraphClient, clientId: string, guard: Guard = direct, people?: readonly string[]): Promise<void> {
  await ensureServicePrincipal(graph, clientId);

  const found = await servicePrincipalOf(graph, clientId);

  if (found === null) throw new AzineError("AZURE_OPERATION_FAILED", `The enterprise app of ${clientId} is gone from Entra`, { details: { clientId }, retryable: true });

  const required = found.appRoleAssignmentRequired === true;

  for (const id of people ?? (required ? [] : await loginOnList(graph))) {
    await guard(
      () => assign(graph, found.id, { id }),
      () => isAssigned(graph, found.id, id),
    );
  }

  if (!required) {
    await guard(
      () => graph.patch(`/v1.0/servicePrincipals/${encodeURIComponent(found.id)}`, { appRoleAssignmentRequired: true }),
      async () => (await servicePrincipalOf(graph, clientId))?.appRoleAssignmentRequired === true,
    );
  }
}

/**
 * Whether azine puts the login on a `people` list it sets up: a person's,
 * named by an object ID (a service principal's goes on no list). The one
 * test for the Plan's `assignsLogin` and the assignment itself, so the
 * finish's `(you)` shows only when someone was assigned.
 */
function assignsOnList(me: LoginIdentity): boolean {
  return me.kind === "user" && me.objectId !== "";
}

/** The login as a `people` list azine sets up starts with it: its object ID, none for a service principal. */
async function loginOnList(graph: GraphClient): Promise<string[]> {
  const me = await graph.identity();

  return assignsOnList(me) ? [me.objectId] : [];
}

/** The login as an entry of a `people` list: the list of a `people` App azine sets up now, or of its Previews at "Only me"; empty for a service principal, which goes on no list. */
export async function loginAlone(graph: GraphClient): Promise<Principal[]> {
  const me = await graph.identity();

  return assignsOnList(me) ? [{ id: me.objectId, type: "user", name: me.name, address: me.name }] : [];
}

/**
 * The login made owner of a registration azine made and of its enterprise
 * app, so a later change, a teammate's or a narrower identity's, goes by
 * ownership rather than directory-wide rights. Graph's
 * creates add no owner (observed 2026-11-21: a user's POST /applications
 * and POST /servicePrincipals, owners read empty at once, after 30 s and
 * 90 s). Each is added with `POST …/owners/$ref` and
 * `{"@odata.id": "…/directoryObjects/<id>"}`, 204 (Learn, "Add owner" for
 * an application and for a servicePrincipal, read 2026-11-21). Only what
 * the owners lists lack is added, so a rerun after a deploy cut short adds
 * nothing twice (Graph's answer to an owner already there is unread).
 */
async function ensureOwner(graph: GraphClient, made: { clientId: string; objectId: string }, ownerId: string): Promise<void> {
  const missing = await missingOwnership(graph, made.clientId, ownerId);
  const ref = { "@odata.id": graph.directoryObjectUrl(ownerId) };

  if (missing.includes("registration")) await graph.post(`/v1.0/applications/${encodeURIComponent(made.objectId)}/owners/$ref`, ref, z.unknown());

  if (!missing.includes("enterprise-app")) return;

  const enterpriseApp = await servicePrincipalOf(graph, made.clientId);

  if (enterpriseApp === null) throw new AzineError("AZURE_OPERATION_FAILED", `The enterprise app of ${made.clientId} is gone from Entra`, { details: { clientId: made.clientId }, retryable: true });

  await graph.post(`/v1.0/servicePrincipals/${encodeURIComponent(enterpriseApp.id)}/owners/$ref`, ref, z.unknown());
}

/** A registration azine made deleted, then purged from Entra's deleted items (`DELETE /directory/deletedItems/<id>`, 204), so its name and client ID don't linger 30 days. */
async function deleteRegistration(graph: GraphClient, objectId: string): Promise<void> {
  await graph.delete(`/v1.0/applications/${encodeURIComponent(objectId)}`);
  await graph.delete(`/v1.0/directory/deletedItems/${encodeURIComponent(objectId)}`);
}

/** A registration by its object ID, as a write reads it first and after; gone from Entra is a failure. */
async function readRegistration(graph: GraphClient, objectId: string): Promise<Application> {
  const current = await graph.get(`/v1.0/applications/${encodeURIComponent(objectId)}?$select=id,appId,web`, application);

  if (current === null) throw new AzineError("AZURE_OPERATION_FAILED", `The app registration ${objectId} is gone from Entra`, { details: { objectId } });

  return current;
}

function sameUris(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((uri, index) => uri === right[index]);
}

/** Changes the registration's redirect URIs; nothing is sent when they stay as they are. */
async function changeRedirectUris(graph: GraphClient, objectId: string, change: (uris: string[]) => string[], guard: Guard = direct): Promise<void> {
  const before = (await readRegistration(graph, objectId)).web?.redirectUris ?? [];
  const after = change(before);

  if (sameUris(before, after)) return;

  // Only redirectUris: the registration's other web settings (ID tokens, a brought one's home page) stay as they are (a PATCH of that one property answers 204).
  await guard(
    () => graph.patch(`/v1.0/applications/${encodeURIComponent(objectId)}`, { web: { redirectUris: after } }),
    async () => sameUris((await readRegistration(graph, objectId)).web?.redirectUris ?? [], after),
  );
}

/**
 * Turns the registration's ID tokens on (`web.implicitGrantSettings`;
 * Learn, "implicitGrantSettings resource type"), which Easy Auth's sign-in
 * needs; nothing is sent when they are on.
 */
async function turnOnIdTokens(graph: GraphClient, objectId: string, guard: Guard = direct): Promise<void> {
  if (idTokensOn(await readRegistration(graph, objectId))) return;

  await guard(
    () => graph.patch(`/v1.0/applications/${encodeURIComponent(objectId)}`, { web: { implicitGrantSettings: { enableIdTokenIssuance: true } } }),
    async () => idTokensOn(await readRegistration(graph, objectId)),
  );
}

/**
 * The guard for a row's writes: direct for a registration azine made; for
 * one brought, retried while ownership applies, then
 * APP_REGISTRATION_NOT_OWNER with what the owners lists still lack (both,
 * when they name the login already: Graph alone still refuses).
 */
function guardFor(graph: GraphClient, wait: OwnershipWait, row: { madeByAzine: boolean; name: string; clientId?: string | undefined; tenant: Tenant }, redirects: () => { app: string; uri: string | null }[]): Guard {
  if (row.madeByAzine) return direct;

  return (write, landed) =>
    whileOwnershipApplies(wait, write, landed, async () => {
      const clientId = row.clientId ?? "";
      const me = await graph.identity();
      const missing = await missingOwnership(graph, clientId, me.objectId);

      return notOwner({ registration: { name: row.name, clientId }, tenant: row.tenant, who: me.name, missing: missing.length === 0 ? ["registration", "enterprise-app"] : missing, redirects: redirects() });
    });
}

/** One App of a deploy as the login part of its Plan sees it: the access wanted, and what Azure has of its login now. */
export type LoginState = {
  app: string;
  access: Access;
  /** The App's host, once it exists. */
  fqdn: string | null;
  /** The client ID its Easy Auth config signs in with; null without one. */
  signsInWith: string | null;
  /** Whether its Easy Auth config holds every value azine writes for a config (`LoginRead`); absent for a new App. */
  asWritten?: LoginRead["asWritten"] | undefined;
};

/** The registration a Project's `tenant` Apps sign in with, as Entra has it; null when there is none yet. */
export type RegistrationState = { name: string; clientId: string; objectId: string; madeByAzine: boolean; redirectUris: string[]; idTokens?: boolean };

/**
 * The Plan's registration row for the Project's `tenant` Apps: made
 * when an App wants a login and there is none; each App's login added
 * when its redirect URI or Easy Auth config is missing, removed when it
 * goes `public` while it has either. The shared registration stays, with
 * no redirect URI left, when its last App goes public. No row when
 * nothing uses or used one.
 */
export function diffRegistration(project: { projectId: string; naming: RegistrationNaming }, apps: LoginState[], registration: RegistrationState | null, tenant: Tenant, covered: CallbackCovered = callbackCovered): RegistrationItem | null {
  const wanting = apps.filter((app) => app.access === "tenant");

  if (registration === null) {
    if (wanting.length === 0) return null;

    const names = wanting.map((app) => app.app);

    return { id: registrationId(project), name: registrationName(project.naming), madeByAzine: true, action: "create", symbol: "+", access: "tenant", add: names, remove: [], apps: names, tenant };
  }

  const has = (app: LoginState) => (app.fqdn !== null && registration.redirectUris.includes(callbackUri(app.fqdn))) || app.signsInWith === registration.clientId;
  const complete = (app: LoginState) => app.fqdn !== null && covered(registration.redirectUris, app.fqdn) && app.signsInWith === registration.clientId;
  const add = wanting.flatMap((app) => (complete(app) ? [] : [app.app]));
  const remove = apps.flatMap((app) => (app.access !== "tenant" && has(app) ? [app.app] : []));
  // Apps sign in with it after this deploy: its ID tokens must be on.
  const idTokensOff = registration.idTokens === false && wanting.length > 0;
  const changed = add.length > 0 || remove.length > 0 || idTokensOff;

  if (!changed && wanting.length === 0) return null;

  return {
    id: registration.madeByAzine ? registrationId(project) : registrationId({ clientId: registration.clientId }),
    name: registration.name,
    madeByAzine: registration.madeByAzine,
    action: changed ? "update" : "keep",
    symbol: changed ? "~" : "=",
    access: "tenant",
    clientId: registration.clientId,
    objectId: registration.objectId,
    add,
    remove,
    apps: wanting.map((app) => app.app),
    tenant,
    ...(idTokensOff && { idTokensOff: true as const }),
  };
}

/**
 * A `people` App's own registration row (one registration per `people`
 * App): made when the App goes `people` and has none; its
 * login added when its redirect URI or Easy Auth config is missing; and
 * once the App goes `tenant` or `public`, deleted (made by azine) or its
 * redirect URI taken off (brought). `assigned`: how many its list holds.
 * No row for an App that neither is nor was `people`.
 */
export function diffPeopleRegistration(project: { projectId: string; naming: RegistrationNaming }, app: LoginState, registration: (RegistrationState & { assigned?: number }) | null, tenant: Tenant, covered: CallbackCovered = callbackCovered): RegistrationItem | null {
  const people = app.access === "people";

  if (registration === null) {
    if (!people) return null;

    return { id: registrationId({ projectId: project.projectId, app: app.app }), name: registrationName(project.naming, app.app), madeByAzine: true, action: "create", symbol: "+", access: "people", add: [app.app], remove: [], apps: [app.app], tenant };
  }

  const known = {
    id: registration.madeByAzine ? registrationId({ projectId: project.projectId, app: app.app }) : registrationId({ clientId: registration.clientId }),
    name: registration.name,
    madeByAzine: registration.madeByAzine,
    access: "people" as const,
    clientId: registration.clientId,
    objectId: registration.objectId,
    ...(registration.assigned !== undefined && { assigned: registration.assigned }),
    tenant,
  };

  const uri = app.fqdn === null ? null : callbackUri(app.fqdn);

  if (!people) {
    if (registration.madeByAzine) return { ...known, action: "delete", symbol: "-", add: [], remove: [app.app], apps: [] };

    const has = (uri !== null && registration.redirectUris.includes(uri)) || app.signsInWith === registration.clientId;

    return has ? { ...known, action: "update", symbol: "~", add: [], remove: [app.app], apps: [] } : null;
  }

  const complete = app.fqdn !== null && covered(registration.redirectUris, app.fqdn) && app.signsInWith === registration.clientId;
  const idTokensOff = registration.idTokens === false;

  if (complete && !idTokensOff) return { ...known, action: "keep", symbol: "=", add: [], remove: [], apps: [app.app] };

  return { ...known, action: "update", symbol: "~", add: complete ? [] : [app.app], remove: [], apps: [app.app], ...(idTokensOff && { idTokensOff: true as const }) };
}

/** Whether a registration's ID tokens are on (`web.implicitGrantSettings.enableIdTokenIssuance`; Learn, "implicitGrantSettings resource type"). */
function idTokensOn(found: Application): boolean {
  return found.web?.implicitGrantSettings?.enableIdTokenIssuance === true;
}

/**
 * One App the deploy works on, for its login's Plan: the access wanted and
 * the one `azine.json` had, its own resource when it exists, the
 * registration it brought for `people` (`apps[].appRegistration`, or
 * `--app-registration`) and the one that one replaces (`replaced`), and,
 * for an App not made yet, the host it will have when that is known (a
 * Container App in an existing Environment), for the ownership request.
 */
export type LoginToPlan = {
  app: string;
  access: Access;
  had: Access;
  target: Target;
  appId: string | null;
  brought?: string | undefined;
  replaced?: string | undefined;
  /** `brought` came from `--app-registration`, which a missing registration's error names. */
  flagged?: boolean | undefined;
  newHost?: (() => Promise<string | null>) | undefined;
  /** The client ID of the `people` registration azine made for it, as `azine.json` records it (`madeAppRegistration`), for a login Graph refuses. */
  made?: string | undefined;
  /** Its Previews sign in with its own registration while it has no login in production: kept, not deleted as one left by `people`. */
  keepsOwn?: boolean | undefined;
};

/**
 * The Project as a deploy's login Plan sees it: the registration its
 * `tenant` Apps brought, the one that one replaces, whether
 * `--app-registration` named it, the client ID of the one azine made
 * (`madeAppRegistration`), and whether the deploy is a Preview's.
 */
export type LoginProject = {
  projectId: string;
  naming: RegistrationNaming;
  tenantId: string;
  brought?: string | undefined;
  replaced?: string | undefined;
  flagged?: boolean | undefined;
  made?: string | undefined;
  preview?: boolean | undefined;
  /** `azine.json`'s `ci.signIn`; absent reads as `wildcard`. */
  signIn?: SignIn | undefined;
  /** The deploy's Previews, or production's with a registration they share, sign in through the Environment's wildcard: the line asked of a registration's owner. */
  wildcardLine?: boolean | undefined;
};

/** Whether `azine.json` shows a login: an App whose access is not `public`, or a registration brought. */
function linkedLogin(project: { brought?: string | undefined }, apps: { access: Access; brought?: string | undefined }[]): boolean {
  return project.brought !== undefined || apps.some((app) => needsLogin(app.access) || app.brought !== undefined);
}

/** Whether an existing App still has an Easy Auth config: an ARM read, no Graph. */
async function anyEasyAuth(arm: ArmClient, apps: LoginToPlan[]): Promise<boolean> {
  const configs = await Promise.all(apps.map((app) => (app.appId === null || app.target.login === undefined ? null : app.target.login.read(arm, app.appId))));

  return configs.some((config) => config !== null && config.clientId !== null);
}

/**
 * The login rows of a deploy's Plan: reads what Entra and the Apps have
 * (the Project's registration by tag, or the one brought by its client
 * ID; each existing App's host and Easy Auth config), then diffs. Graph
 * is read only when an App wants a login, `azine.json` had one, or an
 * existing App still has an Easy Auth config (a deploy cut short after
 * `azine.json` was written `public`), so
 * a Project of public Apps never reaches it.
 */
export async function planLogins(arm: ArmClient, graph: GraphClient, project: LoginProject, apps: LoginToPlan[]): Promise<{ registrations: RegistrationItem[]; tenant: Tenant | null }> {
  const had = linkedLogin(project, apps.map((app) => ({ access: app.had, brought: app.brought })));

  if (!had && !apps.some((app) => needsLogin(app.access)) && !(await anyEasyAuth(arm, apps))) return { registrations: [], tenant: null };

  const [tenant, states] = await Promise.all([readTenant(graph, project.tenantId), Promise.all(apps.map((app) => loginStateOf(arm, app)))]);

  // A login Graph refuses any of these reads (observed: owning the registration gives a service principal nothing) plans from what
  // azine.json and the Apps' Easy Auth configs say instead. The reads write nothing, so falling back after one is safe.
  const planned = await planRead(graph, project, apps, states, tenant).catch((error: Error) => {
    if (isRequestDenied(error)) return planUnread(graph, project, apps, states, tenant);

    throw error;
  });

  const { signIn } = project;
  const line = project.wildcardLine === true ? { wildcardLine: true as const } : {};
  const registrations = planned.registrations.map((row) => withConfigResets({ ...row, ...(signIn !== undefined && { signIn }), ...line }, states));

  return { ...planned, registrations };
}

/**
 * `row` with the Apps whose Easy Auth config, a Forced setting, changed in
 * Azure: an App that signs in with it now and stays, its
 * config naming the registration but not holding every value azine writes
 * (a portal change to its issuer, audience or unauthenticated action), so
 * the deploy writes it again. An App the deploy adds or removes gets its
 * config written or removed anyway.
 */
function withConfigResets(row: RegistrationItem, states: LoginState[]): RegistrationItem {
  const { clientId } = row;

  if (clientId === undefined || row.action === "delete") return row;

  const config = { tenantId: row.tenant.id, clientId };
  const stays = (state: LoginState) => row.apps.includes(state.app) && !row.add.includes(state.app) && !row.remove.includes(state.app) && state.signsInWith === clientId;
  const reset = states.flatMap((state) => (stays(state) && state.asWritten?.(config) === false ? [state.app] : []));

  return reset.length === 0 ? row : { ...row, reset };
}

/**
 * `of` (the Project, or a `people` App) with the registration recorded as
 * azine's (`made`) taken as one given, when Entra ID shows it without the
 * Project's tag: a login that couldn't read Entra ID recorded it, from what
 * the App signs in with. Otherwise azine would make a second one beside it.
 */
async function asGiven<T extends { brought?: string | undefined; made?: string | undefined }>(graph: GraphClient, projectId: string, of: T, tagged: readonly Application[]): Promise<T> {
  const { brought, made } = of;

  if (brought !== undefined || made === undefined) return of;

  const found = tagged.find((entry) => entry.appId === made) ?? (await findRegistration(graph, made));

  return found === null || found.tags?.includes(registrationTag(projectId)) === true ? of : { ...of, brought: made };
}

/** The login rows from what Graph has: the Project's registrations by tag, or those brought by client ID. */
async function planRead(graph: GraphClient, linked: LoginProject, linkedApps: LoginToPlan[], states: LoginState[], tenant: Tenant): Promise<{ registrations: RegistrationItem[]; tenant: Tenant | null }> {
  const tagged = linked.preview === true && linked.signIn === "per-preview" ? await madeByClientId(graph, linked, linkedApps) : await projectRegistrations(graph, linked.projectId);
  const [project, apps] = await Promise.all([asGiven(graph, linked.projectId, linked, tagged), Promise.all(linkedApps.map((app) => asGiven(graph, linked.projectId, app, tagged)))]);
  const made = tagged.find((entry) => appTagged(entry) === null) ?? null;
  const found = project.brought === undefined ? made : await findBrought(graph, project.brought, tenant, project.flagged === true);
  const registration = found === null ? null : registrationStateOf(found, project.brought === undefined);
  // A Preview under `ci.signIn` `production` gets no callback, so a missing one doesn't make its App's login an `add` on each deploy.
  const covered: CallbackCovered = noCallback(project) ? () => true : callbackCovered;
  const row = diffRegistration(project, states, registration, tenant, covered);

  // The registration a brought one replaces: the one azine.json named before `--app-registration`, else the one azine made. Its Apps' redirect URIs come off; an azine-made one stays until a whole destroy.
  const replacedFound = project.replaced === undefined ? (project.brought === undefined ? null : made) : await findRegistration(graph, project.replaced);

  const replacedRow =
    replacedFound === null || replacedFound.appId === project.brought
      ? null
      : diffRegistration(project, states.map((state) => ({ ...state, access: "public" as const })), registrationStateOf(replacedFound, project.replaced === undefined), tenant);

  // Each `people` App's own registration (one per App, so its list is its own): the one it brought, else the one azine made for it, by its tags.
  const own = await Promise.all(
    apps.map(async (app, index): Promise<RegistrationItem[]> => {
      const state = states[index];
      const madeOwn = tagged.find((entry) => appTagged(entry) === app.app) ?? null;
      const ownFound = app.brought === undefined ? madeOwn : await findBrought(graph, app.brought, tenant, app.flagged === true);

      if (state === undefined) return [];

      // What the App brought replaces: the registration azine.json named before, else the one azine made for it, deleted.
      const before = app.brought === undefined ? null : app.replaced === undefined ? madeOwn : await findRegistration(graph, app.replaced);
      const left = before === null || before.appId === app.brought ? null : diffPeopleRegistration(project, { ...state, access: "public" }, registrationStateOf(before, app.replaced === undefined), tenant);

      if (ownFound === null && app.access !== "people") return left === null ? [] : [left];

      // The registration its Previews sign in with (`shared`, `people`): kept while the App is public in production, the Previews still using it.
      if (app.keepsOwn === true && app.access !== "people") return left === null ? [] : [left];

      const assigned = ownFound === null || app.access !== "people" ? undefined : await countAssigned(graph, ownFound.appId);
      const ownState = ownFound === null ? null : { ...registrationStateOf(ownFound, app.brought === undefined), ...(assigned !== undefined && { assigned }) };
      const ownRow = diffPeopleRegistration(project, state, ownState, tenant, covered);

      return [...(left === null ? [] : [left]), ...(ownRow === null ? [] : [ownRow])];
    }),
  );

  const listed = own.flat();
  // Who the login is, read from the token (no Graph call) when azine makes a registration: it becomes the owner of each one made, and a
  // list azine makes holds it when `assignsOnList` says so, the test the assignment itself uses (applyLogin).
  const me = [row, ...listed].some((entry) => entry?.action === "create") ? await graph.identity() : null;
  const owner = me === null || me.objectId === "" ? null : { objectId: me.objectId, kind: me.kind };
  const owned = (entry: RegistrationItem): RegistrationItem => (owner !== null && entry.action === "create" ? { ...entry, owner } : entry);
  const assigns = me !== null && assignsOnList(me);

  const registrations = [
    ...(replacedRow === null ? [] : [replacedRow]),
    ...(row === null ? [] : [owned(row)]),
    ...listed.map((entry) => owned(assigns && entry.action === "create" ? { ...entry, assignsLogin: true as const } : entry)),
  ];

  // Before any write, the login must own each brought registration the deploy changes, and its enterprise app (while the Plan is read).
  await checkOwned(graph, registrations, states, apps);

  // Production's deploy sets a registration's sign-in up on an App that doesn't sign in with it yet; a Preview's joins one set up before.
  const setsUp = (row: RegistrationItem) => project.preview !== true && states.some((state) => row.add.includes(state.app) && state.signsInWith !== row.clientId);

  return { registrations: await planApprovals(graph, registrations, setsUp), tenant };
}

/**
 * The login rows when Graph refuses the login the reads: each
 * registration by the client ID `azine.json` has (brought, else
 * `madeAppRegistration`), else the one an App's Easy
 * Auth config names; rows marked `unread`, so the deploy writes the Apps'
 * configs and sends Graph nothing. An App whose config already names the
 * registration is set up (its callback went on before its config did);
 * the others are added and end in notice `redirect-uri-needed`. Without a
 * client ID, a Preview stops; production plans the registration's create,
 * which Graph refuses as for any login that may not make one. A
 * `people` App first set up stops: azine can't make sure its enterprise
 * app lets in only the people added. One already set up, or a Preview
 * (production's first deploy required assignment), goes on.
 */
async function planUnread(graph: GraphClient, project: LoginProject, apps: LoginToPlan[], states: LoginState[], tenant: Tenant): Promise<{ registrations: RegistrationItem[]; tenant: Tenant | null }> {
  const preview = project.preview === true;
  const rows: RegistrationItem[] = [];
  const wanting = states.filter((state) => state.access === "tenant");
  const sharedId = project.brought ?? project.made ?? states.find((state, index) => apps[index]?.had === "tenant" && state.signsInWith !== null)?.signsInWith ?? undefined;

  if (sharedId === undefined) {
    if (wanting.length > 0 && preview) throw unreadRegistration(registrationName(project.naming));

    const created = diffRegistration(project, states, null, tenant);

    if (created !== null) {
      const me = await graph.identity();

      rows.push(me.objectId === "" ? created : { ...created, owner: { objectId: me.objectId, kind: me.kind } });
    }
  } else {
    const add = wanting.flatMap((state) => (state.signsInWith === sharedId ? [] : [state.app]));
    const remove = states.flatMap((state) => (state.access !== "tenant" && state.signsInWith === sharedId ? [state.app] : []));
    const changed = add.length > 0 || remove.length > 0;

    if (wanting.length > 0 || changed) {
      rows.push({
        id: project.brought === undefined ? registrationId(project) : registrationId({ clientId: sharedId }),
        name: project.brought === undefined ? registrationName(project.naming) : sharedId,
        madeByAzine: project.brought === undefined,
        action: changed ? "update" : "keep",
        symbol: changed ? "~" : "=",
        access: "tenant",
        clientId: sharedId,
        add,
        remove,
        apps: wanting.map((state) => state.app),
        tenant,
        unread: true,
      });
    }
  }

  for (const [index, app] of apps.entries()) {
    const state = states[index];

    if (state === undefined) continue;

    const ownId = app.brought ?? app.made ?? (app.had === "people" ? (state.signsInWith ?? undefined) : undefined);

    const known = {
      id: app.brought === undefined ? registrationId({ projectId: project.projectId, app: app.app }) : registrationId({ clientId: app.brought }),
      name: app.brought === undefined ? registrationName(project.naming, app.app) : app.brought,
      madeByAzine: app.brought === undefined,
      access: "people" as const,
      tenant,
      unread: true as const,
    };

    if (app.access === "people") {
      const setUp = ownId !== undefined && state.signsInWith === ownId;

      if (!setUp && !preview) throw unreadPeople(app.app, known.name);

      if (ownId === undefined) throw unreadRegistration(known.name);

      rows.push({ ...known, clientId: ownId, action: setUp ? "keep" : "update", symbol: setUp ? "=" : "~", add: setUp ? [] : [app.app], remove: [], apps: [app.app] });
    } else if (ownId !== undefined && state.signsInWith === ownId) {
      // Gone from `people`: its config comes off; its own registration stays, as Graph refuses its delete too.
      rows.push({ ...known, clientId: ownId, action: "update", symbol: "~", add: [], remove: [app.app], apps: [] });
    }
  }

  return { registrations: rows, tenant };
}

/** A registration Graph refused the read of, whose client ID neither `azine.json` nor an App's Easy Auth config has: the deploy stops. */
function unreadRegistration(name: string): AzineError {
  return new AzineError("PERMISSION_DENIED", `Microsoft Graph refused this login the read of the app registration ${name}, and azine.json names no client ID for it`, {
    next: { kind: "registration-unread" },
    details: { registration: name },
  });
}

/** A `people` App first set up by a login Graph refuses: azine can't make sure its enterprise app lets in only the people added. */
function unreadPeople(app: string, name: string): AzineError {
  return new AzineError("PERMISSION_DENIED", `Microsoft Graph refused this login the read of ${app}'s app registration ${name}: azine can't make sure its enterprise app lets in only the people you add`, {
    hint: "deploy it once as a login that owns the registration and its enterprise app, or ask your platform team to; later deploys as this login go on",
    details: { app, registration: name },
  });
}

/** A registration brought by its client ID; one Entra doesn't have is INVALID_ARGUMENTS, naming where it came from. */
async function findBrought(graph: GraphClient, clientId: string, tenant: Tenant, flagged: boolean): Promise<Application> {
  const found = await findRegistration(graph, clientId);

  if (found !== null) return found;

  if (flagged) {
    throw new AzineError("INVALID_ARGUMENTS", `--app-registration ${clientId} names no app registration in ${tenant.name}`, {
      next: { kind: "registration-client-id" },
      details: { clientId, tenant: tenant.id },
    });
  }

  throw new AzineError("INVALID_ARGUMENTS", `azine.json's appRegistration ${clientId} names no app registration in ${tenant.name}`, {
    next: { kind: "registration-fix" },
    details: { clientId, tenant: tenant.id },
  });
}

/**
 * APP_REGISTRATION_NOT_OWNER for the first brought registration the Plan
 * changes that the login doesn't own with its enterprise app; its request
 * names each App using it, by its callback when known.
 */
async function checkOwned(graph: GraphClient, rows: RegistrationItem[], states: LoginState[], apps: LoginToPlan[]): Promise<void> {
  const changed = rows.filter((row) => !row.madeByAzine && row.action === "update");

  if (changed.length === 0) return;

  const me = await graph.identity();

  for (const row of changed) {
    const clientId = row.clientId ?? "";
    const missing = await missingOwnership(graph, clientId, me.objectId);

    if (missing.length > 0) throw notOwner(await ownershipRequest(row, me.name, missing, states, apps));
  }
}

/** APP_REGISTRATION_NOT_OWNER's request for a row: each App using the registration, by its callback when its host is known. */
async function ownershipRequest(row: RegistrationItem, who: string, missing: MissingOwnership[], states: LoginState[], apps: LoginToPlan[]): Promise<OwnershipRequest> {
  const redirects = await Promise.all(
    row.apps.map(async (name) => {
      const fqdn = states.find((state) => state.app === name)?.fqdn ?? (await apps.find((app) => app.app === name)?.newHost?.()) ?? null;

      return { app: name, uri: fqdn === null ? null : callbackUri(fqdn) };
    }),
  );

  return { registration: { name: row.name, clientId: row.clientId ?? "" }, tenant: row.tenant, who, missing, redirects };
}

/** A registration as the diffs read it. */
export function registrationStateOf(found: Application, madeByAzine: boolean): RegistrationState {
  return { name: found.displayName ?? found.appId, clientId: found.appId, objectId: found.id, madeByAzine, redirectUris: found.web?.redirectUris ?? [], idTokens: idTokensOn(found) };
}

/** What Azure has of an App's login: its host and the client ID its Easy Auth config names; a new App has neither. */
async function loginStateOf(arm: ArmClient, app: LoginToPlan): Promise<LoginState> {
  if (app.appId === null || app.target.login === undefined) return { app: app.app, access: app.access, fqdn: null, signsInWith: null };

  const [status, config] = await Promise.all([app.target.status(arm, app.appId), app.target.login.read(arm, app.appId)]);

  return { app: app.app, access: app.access, fqdn: status?.host ?? null, signsInWith: config.clientId, asWritten: config.asWritten };
}

/** The Easy Auth config an App signs in with: its tenant's v2.0 issuer, the registration's client ID, no secret. */
export type LoginConfig = { tenantId: string; clientId: string };

/**
 * An App's login, as its deploy applies it (after its own resource is
 * written, before its health wait): the redirect URI added to the
 * registration it signs in with now, its ID tokens turned on when they are
 * off, and Easy Auth's config written (a `people` registration requiring
 * assignment first, so the App is never open to the whole tenant); or,
 * going public, the config removed. Then the registrations it left: its
 * redirect URI taken off, or a `people` App's own registration azine made
 * deleted and purged. Writes to a brought registration wait while its
 * ownership applies (`wait`). Nothing for an App no row names. Each part
 * is idempotent, so a rerun carries on. A callback the registration's
 * wildcard covers isn't added. A registration Graph refuses the login
 * (`unread`, or a refused read or write of one azine made) gets nothing
 * sent; the App's config is written all the same, so it is never served
 * without its login, and notice `redirect-uri-needed` is returned. A
 * registration whose row wants its approval is approved for the tenant in a
 * step of its own (`approval` runs it), else notice
 * `sign-in-approval-needed`: once, with the first App that signs in with it.
 */
export async function applyLogin(
  arm: ArmClient,
  graph: GraphClient,
  wait: OwnershipWait,
  target: Target,
  appItem: { id: string; name: string },
  app: string,
  rows: RegistrationItem[],
  stage: Stage,
  approval: (give: () => Promise<boolean>) => Promise<boolean> = (give) => give(),
): Promise<PlanNotice[]> {
  const adding = rows.find((entry) => entry.add.includes(app));
  const leaving = rows.filter((entry) => entry.remove.includes(app));
  const idTokens = rows.filter((entry) => entry.idTokensOff === true && entry.apps.includes(app));
  const resetting = rows.find((entry) => entry.reset?.includes(app) === true);
  const approving = rows.find((entry) => entry.approval !== undefined && entry.apps[0] === app);
  const notices: PlanNotice[] = [];

  if (adding === undefined && leaving.length === 0 && idTokens.length === 0 && resetting === undefined && approving === undefined) return notices;

  if (target.login === undefined) throw new AzineError("INTERNAL_ERROR", `The ${target.label} Target has no login yet`);

  const status = await target.status(arm, appItem.id);
  const fqdn = status?.host ?? null;
  const guard = (row: RegistrationItem) => guardFor(graph, wait, row, () => [{ app, uri: fqdn === null ? null : callbackUri(fqdn) }]);

  for (const row of idTokens) {
    if (row.objectId !== undefined) await turnOnIdTokens(graph, row.objectId, guard(row));
  }

  if (adding === undefined && leaving.length > 0) await target.login.remove(arm, appItem.id);
  else if (adding !== undefined) {
    const { clientId, objectId } = adding;

    if (clientId === undefined || (objectId === undefined && adding.unread !== true)) throw new AzineError("INTERNAL_ERROR", `The registration ${adding.name} was not made before the deploy`);

    if (fqdn === null) throw new AzineError("AZURE_OPERATION_FAILED", `${appItem.name} has no address for its login to come back to`, { retryable: true });

    const needed = (uris: string[] | null) => notices.push(redirectUriNeeded({ name: adding.name, clientId }, lineFor(target, fqdn, adding.wildcardLine === true), uris, [app], stage));

    // A Preview under `ci.signIn` `production` gets no callback: its redirect URIs are left alone, and no notice.
    const callback = !(stage.kind === "preview" && adding.signIn === "production");

    if (objectId === undefined) {
      if (callback) needed(null);
    } else {
      if (adding.access === "people") await requireAssignment(graph, clientId, guard(adding));

      const refused = callback ? await addCallback(graph, { objectId, madeByAzine: adding.madeByAzine }, fqdn, guard(adding)) : undefined;

      if (refused !== undefined) needed(refused);
    }

    await target.login.write(arm, appItem.id, { tenantId: adding.tenant.id, clientId });
  } else if (resetting?.clientId !== undefined) {
    // Its config changed in Azure: written again as azine writes it, nothing sent to Graph.
    await target.login.write(arm, appItem.id, { tenantId: resetting.tenant.id, clientId: resetting.clientId });
  }

  for (const row of leaving) {
    if (row.objectId === undefined) continue;

    if (row.action === "delete") await deleteRegistration(graph, row.objectId);
    else if (fqdn !== null) await changeRedirectUris(graph, row.objectId, (uris) => uris.filter((uri) => uri !== callbackUri(fqdn)), guard(row));
  }

  // Last, once the enterprise app lets in only its list: approved for the tenant, or said to need an administrator.
  const give = async (clientId: string) => {
    const given = await approveSignIn(graph, clientId);

    if (!given) wait.logger.log("info", "approval.refused", { app, tenant: approving?.tenant.name ?? "" });

    return given;
  };

  const clientId = approving?.clientId;

  if (approving !== undefined && clientId !== undefined && !(approving.approval?.action === "grant" && (await approval(() => give(clientId))))) {
    // The link comes back to the App's callback, so only where that is on the registration.
    const onRegistration = fqdn !== null && notices.length === 0 && !(stage.kind === "preview" && approving.signIn === "production");

    notices.push(approvalNeeded(graph, { name: approving.name, clientId }, { access: approving.access, tenant: approving.tenant, redirect: onRegistration ? callbackUri(fqdn) : null, apps: approving.apps, stage: stage.kind }));
  }

  return notices;
}

/**
 * An App's callback added to a registration Graph let the login read,
 * unless its wildcard or the callback itself is there. A refused read, or
 * a refused write to one azine made, returns the redirect URIs read
 * (null when the read was refused) for the notice; undefined when the
 * callback is there. A brought registration's refused write is the
 * guard's: it waits while ownership applies, then APP_REGISTRATION_NOT_OWNER.
 */
async function addCallback(graph: GraphClient, row: { objectId: string; madeByAzine: boolean }, fqdn: string, guard: Guard): Promise<string[] | null | undefined> {
  const refused = <T>(error: Error, instead: T): T => {
    if (isRequestDenied(error)) return instead;

    throw error;
  };

  const before = await readRegistration(graph, row.objectId).then(
    (found) => found.web?.redirectUris ?? [],
    (error: Error) => refused(error, null),
  );

  if (before === null) return null;

  if (callbackCovered(before, fqdn)) return undefined;

  const after = [...before, callbackUri(fqdn)];

  // Only redirectUris: the registration's other web settings (ID tokens, a brought one's home page) stay as they are (a PATCH of that one property answers 204).
  return guard(
    () => graph.patch(`/v1.0/applications/${encodeURIComponent(row.objectId)}`, { web: { redirectUris: after } }),
    async () => sameUris((await readRegistration(graph, row.objectId)).web?.redirectUris ?? [], after),
  ).then(
    () => undefined,
    (error: Error) => (row.madeByAzine ? refused(error, before) : Promise.reject(error)),
  );
}

/**
 * The line a registration's owner adds for an App's sign-in: its own
 * callback, or, where Previews sign in with the registration through one
 * line (`wildcard`), the whole-label wildcard of its Environment's default
 * domain. A Function App's is always its own, as `*.azurewebsites.net`
 * would let every App Service site in Azure be a redirect.
 */
function lineFor(target: Target, fqdn: string, wildcard: boolean): string {
  const domain = domainOfHost(fqdn);

  // A Target that shares the Environment (target.ts `sharesKind`, not imported: a Target's module may not reach target.ts).
  const shared = target.sharedKinds === undefined || target.sharedKinds.includes("environment");

  return wildcard && shared && domain !== null ? wildcardCallback(domain) : callbackUri(fqdn);
}

/**
 * Notice `redirect-uri-needed`: the line on the
 * registration its owner adds, and the command for it. It reads the list and
 * sets it again with the line added: `az ad app update --add web.redirectUris`
 * fails ("Couldn't find 'web' in 'web'"), `--web-redirect-uris` alone replaces
 * the list, and a second run errors without changing it (Graph refuses
 * duplicates). Observed with az 2.91.0, 2026-11-29.
 */
export function redirectUriNeeded(registration: { name: string; clientId: string }, line: string, uris: string[] | null, apps: string[], stage: Stage): Extract<PlanNotice, { kind: "redirect-uri-needed" }> {
  const command = `az ad app update --id ${registration.clientId} --web-redirect-uris $(az ad app show --id ${registration.clientId} --query "web.redirectUris[]" -o tsv) "${line}"`;
  const on = stage.kind === "preview" ? "this Preview" : apps.join(", ");

  return {
    kind: "redirect-uri-needed",
    message: `Sign-in on ${on} needs one line on the app registration ${registration.name} (client ${registration.clientId}): ${line} · its owner can run: ${command}`,
    registration,
    line,
    uris,
    command,
    apps,
    stage,
  };
}

/** The notices of a deploy's Apps with each `redirect-uri-needed` for one line on one registration made one, naming every App it is for. */
export function mergeRedirectNotices(notices: PlanNotice[]): PlanNotice[] {
  const merged: PlanNotice[] = [];

  for (const notice of notices) {
    const index = notice.kind === "redirect-uri-needed" ? merged.findIndex((entry) => entry.kind === "redirect-uri-needed" && entry.registration.clientId === notice.registration.clientId && entry.line === notice.line) : -1;
    const before = merged[index];

    if (notice.kind !== "redirect-uri-needed" || before?.kind !== "redirect-uri-needed") merged.push(notice);
    else merged[index] = redirectUriNeeded(before.registration, before.line, before.uris, [...new Set([...before.apps, ...notice.apps])], before.stage);
  }

  return merged;
}

/** Makes the Plan's registration when its row is `create`, its owner the login the row names, and returns the row with its IDs: right after the Plan's confirm, before any ARM write. */
export async function makeRegistration(graph: GraphClient, projectId: string, row: RegistrationItem): Promise<RegistrationItem> {
  if (row.action !== "create") return row;

  const app = row.access === "people" ? row.apps[0] : undefined;
  // A create that landed before a deploy was cut short is found by its tags, not made twice. A login Graph refuses the read
  // can't have made it: its create is tried, and refused as APP_REGISTRATION_REFUSED.
  const finding = app === undefined ? findProjectRegistration(graph, projectId) : findAppRegistration(graph, projectId, app);

  const found = await finding.catch((error: Error) => {
    if (isRequestDenied(error)) return null;

    throw error;
  });

  if (found !== null) await ensureServicePrincipal(graph, found.appId);

  const made = found === null ? await createRegistration(graph, { name: row.name, projectId, key: app ?? null, tenant: row.tenant }) : { clientId: found.appId, objectId: found.id };

  if (row.owner !== undefined) await ensureOwner(graph, made, row.owner.objectId);

  return { ...row, ...made };
}

/**
 * The registration row once a person gave the client ID of one their
 * platform team made: brought, not made; its Apps' logins added to it,
 * and its ID tokens turned on when they are off. `null`: Graph refused the
 * login its read, so the row has the client ID alone, `unread`, and
 * nothing is sent to Graph.
 */
export function broughtRow(row: RegistrationItem, clientId: string, brought: Application | null): RegistrationItem {
  const { idTokensOff: _made, ...rest } = row;

  if (brought === null) return { ...rest, id: registrationId({ clientId }), name: clientId, madeByAzine: false, action: "update", symbol: "~", clientId, unread: true };

  return {
    ...rest,
    id: registrationId({ clientId: brought.appId }),
    name: brought.displayName ?? brought.appId,
    madeByAzine: false,
    action: "update",
    symbol: "~",
    clientId: brought.appId,
    objectId: brought.id,
    ...(!idTokensOn(brought) && { idTokensOff: true as const }),
  };
}

/** What the login must own of a registration brought by its client ID before it is used: nothing missing, or what is. */
export async function broughtOwnership(graph: GraphClient, clientId: string): Promise<MissingOwnership[]> {
  return missingOwnership(graph, clientId, (await graph.identity()).objectId);
}

/**
 * What tells a gone Preview's callback: the domains azine's
 * Apps are served on (an Environment's default domain, `azurewebsites.net`
 * for Function Apps), production's App names, the hosts of the Previews
 * still there, and how the Project names a Preview's Apps.
 */
export type Leftovers = { domains: Set<string>; production: Set<string>; living: Set<string>; names: PreviewNames };

/**
 * The App whose gone Preview `uri` was the callback of, or null:
 * `https://<label>.<domain>/.auth/login/aad/callback` on one of the
 * `domains`, its label a Preview name of one of `apps`
 * (`leftovers.names`), and neither a production App's name nor a living
 * Preview's host.
 */
export function previewCallbackOf(uri: string, apps: string[], leftovers: Leftovers): string | null {
  const host = callbackHost(uri);

  if (host === null || leftovers.living.has(`${host.label}.${host.domain}`)) return null;

  if (!leftovers.domains.has(host.domain) || leftovers.production.has(host.label)) return null;

  return leftovers.names(host.label, apps);
}

/** The host of an Easy Auth callback (`*.<domain>` for a wildcard one), split at its first dot; null for any other URI. */
export function callbackHost(uri: string): { label: string; domain: string } | null {
  const [, label, domain] = /^https:\/\/([^/.]+)\.([^/]+)\/\.auth\/login\/aad\/callback$/.exec(uri) ?? [];

  return label === undefined || domain === undefined ? null : { label, domain };
}

const environmentBody = z.object({ properties: z.object({ defaultDomain: z.string().nullish() }).nullish() });

/** The domain a Container Apps Environment's Apps are served on; null without one, or while ARM shows none. */
export async function environmentDomain(arm: ArmClient, environmentId: string | null): Promise<string | null> {
  if (environmentId === null) return null;

  return (await arm.get(environmentId, apiVersions.environment, environmentBody))?.properties?.defaultDomain ?? null;
}

/** The domain a host is on, all after its first label; null for a host of one label. */
export function domainOfHost(host: string): string | null {
  const dot = host.indexOf(".");

  return dot > 0 ? host.slice(dot + 1) : null;
}

/** The domain of a URL's host, null without one. */
export function domainOf(url: string | null): string | null {
  return url === null ? null : domainOfHost(new URL(url).host);
}

/** What a destroy knows of the Previews' addresses beside production's hosts: their Apps still in Azure with each one's host, and the Environment's domain where an App of production is gone. */
type KnownPreviews = { living: readonly { app: string; host: string }[]; domain: string | null };

const nothingKnown: KnownPreviews = { living: [], domain: null };

/** Whether a URI is the callback of a Preview of `apps` that a destroy takes with it: of one still there, or of one gone, by its name on a known domain or one of production's `hosts`. */
function previewsCallback(hosts: string[], known: KnownPreviews, names: PreviewNames): (uri: string, apps: string[]) => boolean {
  const { living, domain } = known;
  const domains = [...hosts, ...living.map((entry) => entry.host)].flatMap((host) => domainOfHost(host) ?? []);
  const leftovers: Leftovers = { domains: new Set(domain === null ? domains : [...domains, domain]), production: new Set(hosts.map((host) => host.slice(0, host.indexOf(".")))), living: new Set(), names };

  return (uri, apps) => living.some((entry) => apps.includes(entry.app) && callbackUri(entry.host) === uri) || previewCallbackOf(uri, apps, leftovers) !== null;
}

/**
 * The login rows of a destroy's Plan. A whole destroy deletes the
 * registration azine made and purges it; one brought keeps everything but
 * azine's redirect URIs, which go. `destroy --app` takes the App's
 * redirect URI off; the registration stays, with none left after its last
 * App. `fqdns`: each App's host, the Apps removed. `wildcard`: the
 * Environment's line CI's setup put on it, which goes too. `known`: what
 * tells the Previews' addresses with an App of production gone.
 * `staying`: the hosts of the Apps a whole destroy leaves; one of them
 * signing in with the registration azine made keeps it, as `--app` does.
 */
export function diffRegistrationDestroy(registration: RegistrationState | null, fqdns: { app: string; fqdn: string | null }[], only: string | undefined, id: string, names: PreviewNames, wildcard: string | null = null, known: KnownPreviews = nothingKnown, staying: string[] = []): RegistrationDestroy | null {
  if (registration === null) return null;

  const removed = fqdns.filter((entry) => only === undefined || entry.app === only);
  const production = removed.flatMap((entry) => (entry.fqdn !== null && registration.redirectUris.includes(callbackUri(entry.fqdn)) ? [callbackUri(entry.fqdn)] : []));
  // A whole destroy takes every Preview with it: their callbacks go too, a gone Preview's among them.
  const ofPreview = previewsCallback(removed.flatMap((entry) => entry.fqdn ?? []), known, names);
  const ofPreviews = only === undefined ? registration.redirectUris.filter((uri) => !production.includes(uri) && ofPreview(uri, removed.map((entry) => entry.app))) : [];
  const uris = [...production, ...ofPreviews, ...(wildcard !== null && registration.redirectUris.includes(wildcard) ? [wildcard] : [])];

  const stays = staying.some((host) => registration.redirectUris.includes(callbackUri(host)));

  if (only === undefined && registration.madeByAzine && !stays) return { id, name: registration.name, madeByAzine: true, action: "delete", symbol: "-", objectId: registration.objectId, remove: [], redirectUris: [] };

  if (uris.length === 0) return null;

  return {
    id,
    name: registration.name,
    madeByAzine: registration.madeByAzine,
    action: "update",
    symbol: "~",
    objectId: registration.objectId,
    remove: removed.flatMap((entry) => (entry.fqdn !== null && uris.includes(callbackUri(entry.fqdn)) ? [entry.app] : [])),
    redirectUris: uris,
  };
}

/** One App of the Project, for a destroy's login rows: its access in `azine.json`, its Target, its own resource's ID, and the registration it brought. */
export type LoginToDestroy = { app: string; access: Access; target: Target; appId: string; brought?: string | undefined };

/**
 * The Previews' own registrations as a destroy finds them in `azine.json`.
 * `made`: those azine made; with `destroy --app`, only those no App left
 * signs in with. `brought`: the same of those someone else made, which
 * lose azine's addresses alone. `wildcard`: the Environment's line, where
 * CI's setup put it on them. `onProduction`: it put it on production's
 * registrations too, the Previews sharing them. `there` reads the Previews
 * still in Azure, asked only where production's Apps don't say the domain
 * their addresses are on.
 */
export type PreviewsToDestroy = { made: { clientId: string; name: string }[]; brought: { clientId: string; apps: string[] }[]; wildcard: string | null; onProduction: boolean; there?: () => Promise<PreviewRow[]> };

const noPreviews: PreviewsToDestroy = { made: [], brought: [], wildcard: null, onProduction: false };

/** The rows of the Previews' registrations a login may not read: each stays, and the Plan says so. */
function previewsUnread(previews: PreviewsToDestroy): RegistrationDestroy[] {
  const row = (clientId: string, name: string, madeByAzine: boolean, remove: string[]): RegistrationDestroy => ({ id: registrationId({ clientId }), name, madeByAzine, action: "update", symbol: "~", objectId: "", clientId, remove, redirectUris: [], notOwned: true, unread: true });

  return [...previews.made.map((entry) => row(entry.clientId, entry.name, true, [])), ...previews.brought.map((entry) => row(entry.clientId, entry.clientId, false, entry.apps))];
}

/**
 * The destroy's rows of the Previews' own registrations: a whole destroy
 * deletes every one azine tagged for the Project, whatever `azine.json`
 * still names; `destroy --app` the App's own and those `previews` lists.
 * One brought loses the wildcard and the Previews' callbacks azine added.
 */
async function previewsDestroyRows(graph: GraphClient, projectId: string, tagged: Application[], previews: PreviewsToDestroy, production: { apps: string[]; hosts: string[]; known: KnownPreviews; names: PreviewNames }, only: string | undefined): Promise<RegistrationDestroy[]> {
  const { apps, hosts, known, names } = production;
  const going = tagged.filter((entry) => madeForPreviews(entry) && (only === undefined || appTagged(entry) === appPreviewsKey(only) || previews.made.some((made) => made.clientId === entry.appId)));

  // Two can carry the same tags (one carried over from an older azine.json): the second's row goes by its client ID.
  const rows = going.flatMap((entry, index) => {
    const key = appTagged(entry) ?? previewsRegistrationKey;
    const id = going.findIndex((other) => appTagged(other) === key) === index ? registrationId({ projectId, app: key }) : registrationId({ clientId: entry.appId });

    return diffRegistrationDestroy(registrationStateOf(entry, true), [], undefined, id, names) ?? [];
  });

  const ofPreview = previewsCallback(hosts, known, names);

  const brought = await Promise.all(
    previews.brought.map(async (entry): Promise<RegistrationDestroy[]> => {
      const found = await findRegistration(graph, entry.clientId);
      const uris = (found?.web?.redirectUris ?? []).filter((uri) => uri === previews.wildcard || ofPreview(uri, apps));

      if (found === null || uris.length === 0) return [];

      return [{ id: registrationId({ clientId: entry.clientId }), name: found.displayName ?? entry.clientId, madeByAzine: false, action: "update", symbol: "~", objectId: found.id, clientId: entry.clientId, remove: entry.apps, redirectUris: uris }];
    }),
  );

  return [...rows, ...brought.flat()];
}

/**
 * Each removed App's host. A Container App gone from Azure had its
 * resource's name on the Environment's domain (Learn, "Communicate between
 * container apps in Azure Container Apps", read 2026-12-28:
 * `<APP_NAME>.<ENVIRONMENT_UNIQUE_ID>.<REGION>.azurecontainerapps.io`), so
 * its host is known while the Environment is there (`domain`), unless
 * another App has that name there now. `unplaced`: the App is gone and
 * nothing says its domain any more; never a job, which has no address.
 * `lineLost`: a Container App is one of them, so nor is the domain of the
 * Environment's wildcard line known.
 */
async function hostsToDestroy(arm: ArmClient, apps: LoginToDestroy[], environment: string | null): Promise<{ fqdns: { app: string; fqdn: string | null }[]; unplaced: string[]; domain: string | null; lineLost: boolean }> {
  const found = await Promise.all(apps.map(async (app) => ({ app: app.app, id: app.appId, status: await app.target.status(arm, app.appId) })));
  const isContainerApp = (id: string) => /\/containerApps\/[^/]+$/i.test(id);
  const gone = found.filter((entry) => entry.status === null);
  const domain = gone.some((entry) => isContainerApp(entry.id)) ? await whenRefused(environmentDomain(arm, environment), null) : null;
  const serving = domain === null || environment === null ? null : await appsServing(arm, environment);

  const hostOf = (id: string) => (domain === null || serving === null || !isContainerApp(id) || serving.has(nameOf(id).toLowerCase()) ? null : `${nameOf(id)}.${domain}`);

  return {
    fqdns: found.map(({ app, id, status }) => ({ app, fqdn: status === null ? hostOf(id) : status.host })),
    unplaced: gone.flatMap(({ app, id }) => (/\/jobs\/[^/]+$/i.test(id) || (domain !== null && isContainerApp(id)) ? [] : [app])),
    domain,
    lineLost: domain === null && gone.some((entry) => isContainerApp(entry.id)),
  };
}

/** The hosts of `apps`; none for one that has no address. */
async function hostsOf(arm: ArmClient, apps: Pick<LoginToDestroy, "appId" | "target">[]): Promise<string[]> {
  const found = await Promise.all(apps.map(({ appId, target }) => target.status(arm, appId)));

  return found.flatMap((status) => status?.host ?? []);
}

/** The names of the Container Apps in an Environment, from anyone, in lowercase; null when Azure refuses the login their list. */
async function appsServing(arm: ArmClient, environment: string): Promise<Set<string> | null> {
  const [subscription = ""] = /^\/subscriptions\/[^/]+/i.exec(environment) ?? [];
  const apps = await whenRefused(arm.list(`${subscription}/providers/Microsoft.App/containerApps`, apiVersions.containerApp, containerApp), null);
  const inside = (entry: ContainerApp) => (entry.properties?.environmentId ?? entry.properties?.managedEnvironmentId ?? "").toLowerCase() === environment.toLowerCase();

  return apps === null ? null : new Set(apps.filter((entry) => inside(entry)).map((entry) => entry.name.toLowerCase()));
}

/**
 * The rows of brought registrations with addresses named as the Previews'
 * of an App that is gone, on a domain nothing in Azure shows to be the
 * Project's: another Project's Preview can have the same name, so they
 * stay, and the Plan names them. A wildcard line is one of them once the
 * Environment is gone (`wildcards`).
 */
async function unprovenRows(graph: GraphClient, clientIds: string[], gone: { apps: string[]; wildcards: boolean; names: PreviewNames }, removed: RegistrationDestroy[]): Promise<RegistrationDestroy[]> {
  const rows = await Promise.all(
    [...new Set(clientIds)].map(async (clientId): Promise<RegistrationDestroy[]> => {
      const found = await findRegistration(graph, clientId);
      const going = new Set(removed.flatMap((row) => (row.clientId === clientId ? row.redirectUris : [])));

      const stay = (found?.web?.redirectUris ?? []).filter((uri) => {
        const host = callbackHost(uri);

        return host !== null && !going.has(uri) && (host.label === "*" ? gone.wildcards : gone.names(host.label, gone.apps) !== null);
      });

      if (stay.length === 0) return [];

      return [{ id: `${registrationId({ clientId })}/redirectUris`, name: found?.displayName ?? clientId, madeByAzine: false, action: "update", symbol: "~", objectId: "", clientId, remove: [], redirectUris: [], notOwned: true, unproven: stay }];
    }),
  );

  return rows.flat();
}

/**
 * The login rows of a destroy's Plan: the Project's shared registration
 * (by tag, or the one brought) and each removed App's own (a `people`
 * App's: the one azine made, by its tags, deleted; one it brought, by its
 * client ID, losing the App's redirect URI), with each removed App's
 * host. A whole destroy always looks for the registrations azine made and
 * tagged for the Project, so one kept after its last App went public is
 * deleted and purged, and so is one azine made beside a brought one. Graph
 * refusing that read stops nothing when `azine.json` shows no login (a service
 * principal's destroy of a public Project). `destroy --app` reads Entra only
 * when `azine.json` shows a login, or a registration of the App's Previews
 * (`previews`). With an App gone from Azure, its addresses are known by the
 * domain of production's `environment`, or of a Preview still there; those
 * azine can't tell are its own stay, in a row of their own. `project.staying`:
 * the Apps a whole destroy leaves (`DestroyPlan`), whose
 * registration stays with them.
 */
export async function planLoginDestroy(arm: ArmClient, graph: GraphClient, project: { projectId: string; naming: Naming; brought?: string | undefined; environment?: string | null | undefined; staying?: Pick<LoginToDestroy, "appId" | "target">[] | undefined }, apps: LoginToDestroy[], only: string | undefined, previews: PreviewsToDestroy = noPreviews): Promise<RegistrationDestroy[]> {
  const had = linkedLogin(project, apps);

  if (only !== undefined && !had && previews.made.length + previews.brought.length === 0) return [];

  const unread = broughtUnread(project, apps, only);

  const tagged = await projectRegistrations(graph, project.projectId).catch((error: Error) => {
    if ((!had || unread !== null) && isRequestDenied(error)) return null;

    throw error;
  });

  if (tagged === null) return [...(had ? (unread ?? []) : []), ...previewsUnread(previews)];

  if (!had && tagged.length === 0 && previews.brought.length === 0) return [];

  const { fqdns, unplaced, domain, lineLost } = await hostsToDestroy(arm, apps, project.environment ?? null);
  // The registrations someone else made that this destroy takes addresses off.
  const broughtIds = [...(only === undefined ? [project.brought] : []), ...apps.map((app) => (only === undefined || app.app === only ? app.brought : undefined)), ...previews.brought.map((entry) => entry.clientId)].filter((clientId) => clientId !== undefined);
  const there = unplaced.length === 0 || broughtIds.length === 0 || previews.there === undefined ? [] : await whenRefused(previews.there(), []);
  const known: KnownPreviews = { living: there.flatMap((row) => row.apps.flatMap((app) => (app.url === null ? [] : [{ app: app.name, host: new URL(app.url).host }]))), domain };
  const wildcard = previews.onProduction ? previews.wildcard : null;
  const names = await previewNames(project.naming, apps.map((app) => app.app));
  const made = tagged.find((entry) => appTagged(entry) === null) ?? null;
  const madeId = registrationId({ projectId: project.projectId });
  const brought = project.brought === undefined ? null : await findRegistration(graph, project.brought);
  const staying = made === null ? [] : await hostsOf(arm, project.staying ?? []);

  const shared =
    project.brought === undefined
      ? diffRegistrationDestroy(made === null ? null : registrationStateOf(made, true), fqdns, only, madeId, names, null, nothingKnown, staying)
      : withClientId(diffRegistrationDestroy(brought === null ? null : registrationStateOf(brought, false), fqdns, only, registrationId({ clientId: project.brought }), names, only === undefined ? wildcard : null, known), project.brought);

  // The one azine made before a registration was brought: a whole destroy deletes it too, never the brought one.
  const alsoMade = project.brought !== undefined && only === undefined && made !== null && made.appId !== project.brought ? diffRegistrationDestroy(registrationStateOf(made, true), fqdns, undefined, madeId, names, null, nothingKnown, staying) : null;

  const previewsRows = await previewsDestroyRows(graph, project.projectId, tagged, previews, { apps: apps.map((entry) => entry.app), hosts: fqdns.flatMap((entry) => entry.fqdn ?? []), known, names }, only);

  const own = await Promise.all(
    apps.map(async (app) => {
      if (only !== undefined && app.app !== only) return null;

      const ownFound = app.brought === undefined ? (tagged.find((entry) => appTagged(entry) === app.app) ?? null) : await findRegistration(graph, app.brought);

      if (ownFound === null) return null;

      const id = app.brought === undefined ? registrationId({ projectId: project.projectId, app: app.app }) : registrationId({ clientId: app.brought });
      const row = diffRegistrationDestroy(registrationStateOf(ownFound, app.brought === undefined), fqdns.filter((entry) => entry.app === app.app), undefined, id, names, wildcard, known);

      return app.brought === undefined ? row : withClientId(row, app.brought);
    }),
  );

  const rows = await notOwnedMarked(graph, [alsoMade, shared, ...previewsRows, ...own].filter((row) => row !== null));

  if (unplaced.length === 0) return rows;

  return [...rows, ...(await unprovenRows(graph, broughtIds, { apps: unplaced, wildcards: lineLost, names }, rows))];
}

/**
 * The destroy's rows for a login Graph won't let read its registrations,
 * such as a platform team's service principal with no Graph rights
 * (observed 2026-11-29). This applies only when every
 * login the destroy touches signs in with a registration the user brought.
 * Each row is marked `notOwned` and `unread`: nothing is written to the
 * registration, and the Plan says azine's redirect URIs stay, as for a
 * registration the login doesn't own. Null when azine made one, since
 * deleting it needs the read.
 */
function broughtUnread(project: { brought?: string | undefined }, apps: LoginToDestroy[], only: string | undefined): RegistrationDestroy[] | null {
  const clientIds = new Map<string, string[]>();

  for (const app of apps.filter((entry) => only === undefined || entry.app === only)) {
    const clientId = app.brought ?? (app.access === "tenant" ? project.brought : undefined);

    if (needsLogin(app.access) && clientId === undefined) return null;

    if (clientId !== undefined) clientIds.set(clientId, [...(clientIds.get(clientId) ?? []), app.app]);
  }

  if (only === undefined && project.brought !== undefined && !clientIds.has(project.brought)) clientIds.set(project.brought, []);

  return [...clientIds].map(([clientId, remove]) => ({ id: registrationId({ clientId }), name: clientId, madeByAzine: false, action: "update" as const, symbol: "~" as const, objectId: "", clientId, remove, redirectUris: [], notOwned: true as const, unread: true as const }));
}

/** A brought registration's destroy row with its client ID, which the owners check and a wait for Entra name it by. */
function withClientId(row: RegistrationDestroy | null, clientId: string): RegistrationDestroy | null {
  return row === null ? null : { ...row, clientId };
}

/**
 * Each brought registration's row the login doesn't own with its
 * enterprise app (any more): marked `notOwned`, so nothing is written to
 * it and the Plan says azine's redirect URIs stay; the destroy goes on.
 */
export async function notOwnedMarked(graph: GraphClient, rows: RegistrationDestroy[]): Promise<RegistrationDestroy[]> {
  if (!rows.some((row) => !row.madeByAzine && row.clientId !== undefined)) return rows;

  const me = await graph.identity();

  return Promise.all(
    rows.map(async (row) => {
      if (row.madeByAzine || row.clientId === undefined) return row;

      const missing = await missingOwnership(graph, row.clientId, me.objectId);

      return missing.length === 0 ? row : { ...row, notOwned: true as const };
    }),
  );
}

/**
 * A destroy's login rows applied: a registration azine made deleted, then
 * purged from Entra's deleted items, so its name and client ID don't
 * linger 30 days; one kept loses the redirect URIs the row names, waiting
 * while its ownership applies when it was brought; one the login doesn't
 * own is left as it is, with no step. Each other row is a step of the
 * destroy's, by the row's ID, as an ARM resource's is: its
 * failure shows on its row, and a run that goes on skips the rows done.
 */
export async function applyLoginDestroy(graph: GraphClient, wait: OwnershipWait, rows: RegistrationDestroy[], steps: UntimedSteps): Promise<KeptUri[]> {
  const kept: KeptUri[] = [];

  for (const row of rows) {
    if (row.notOwned === true || steps.done(row.id)) continue;

    await steps.run(row.id, async () => {
      if (row.action === "delete") {
        await deleteRegistration(graph, row.objectId);

        return;
      }

      const me = row.madeByAzine ? null : await graph.identity();
      const tenant = me === null ? { id: "", name: "", domain: null } : await readTenant(graph, me.tenantId);
      const guard = guardFor(graph, wait, { madeByAzine: row.madeByAzine, name: row.name, clientId: row.clientId, tenant }, () => row.redirectUris.map((uri) => ({ app: row.remove.join(", "), uri })));

      await changeRedirectUris(graph, row.objectId, (uris) => uris.filter((uri) => !row.redirectUris.includes(uri)), guard).catch((error: Error) => {
        // A Preview's removal goes on when the registration refuses the login: its URIs are kept, and named.
        if (row.keepIfRefused !== true || !refusedByRegistration(error)) throw error;

        kept.push(...row.redirectUris.map((uri) => ({ uri, registration: row.name })));
      });
    });
  }

  return kept;
}

/** Graph refusing the login a registration's read or write (Authorization_RequestDenied), or a brought one it still doesn't own once ownership had its time (APP_REGISTRATION_NOT_OWNER). */
function refusedByRegistration(error: Error): boolean {
  return isRequestDenied(error) || (error instanceof AzineError && error.code === "APP_REGISTRATION_NOT_OWNER");
}

/**
 * Makes the registrations the Previews sign in with that `azine.json` has no
 * client ID for, at the terminal, as `ci init` or `ci update` (the
 * Previews' CI identity gets no Graph rights): each found
 * by its tags first, so a run cut short makes none twice; the login made
 * owner, as a deploy's; a `people` one's enterprise app requiring
 * assignment, `people` (object IDs) on its list, else the person running
 * the command. The same
 * Graph requests a deploy's `makeRegistration` and `applyLogin` send.
 * `taken`: client IDs `azine.json` has for one App's Previews, so a
 * registration limited to their people, whose tags name no App (made
 * before each App had its own), is never found as the `tenant` Apps'.
 * `approval`: what the Plan said of its approval for the tenant, absent
 * where it needs none. Returns each one's client ID by its `key`,
 * `approved` false for one an administrator still has to approve.
 */
export async function makePreviewRegistrations(
  graph: GraphClient,
  project: { projectId: string; tenantId: string },
  wanted: { key: string; name: string; access: "tenant" | "people"; clientId?: string | undefined; people?: readonly string[] | undefined; approval?: ApprovalPlan | undefined }[],
  taken: ReadonlySet<string> = new Set(),
): Promise<{ key: string; clientId: string; approved: boolean }[]> {
  const missing = wanted.filter((entry) => entry.clientId === undefined);

  if (missing.length === 0) return [];

  const [tenant, tagged, me] = await Promise.all([readTenant(graph, project.tenantId), projectRegistrations(graph, project.projectId), graph.identity()]);
  const made: { key: string; clientId: string; approved: boolean }[] = [];

  for (const entry of missing) {
    const tag = entry.key === "project" ? null : entry.key;
    const found = tagged.find((registration) => appTagged(registration) === tag && !taken.has(registration.appId)) ?? null;

    if (found !== null) await ensureServicePrincipal(graph, found.appId);

    const ids = found === null ? await createRegistration(graph, { name: entry.name, projectId: project.projectId, key: tag, tenant }) : { clientId: found.appId, objectId: found.id };

    if (me.objectId !== "") await ensureOwner(graph, ids, me.objectId);

    if (entry.access === "people") await requireAssignment(graph, ids.clientId, direct, entry.people);

    const approved = entry.approval === undefined || (entry.approval.action === "grant" ? await approveSignIn(graph, ids.clientId) : (await readApproval(graph, ids.clientId)) === "given");

    made.push({ key: entry.key, clientId: ids.clientId, approved });
  }

  return made;
}

/**
 * A registration someone else made, brought for the Previews by its client
 * ID: its ID tokens turned on where they are off, and for one limited to
 * people its enterprise app requiring assignment, `people` (object IDs) on
 * its list. Each write waits while the login's ownership applies. A
 * `tenant` one the login may not read is left to its owner; a `people` one
 * stops, as nothing shows that it lets in only the people added. Where
 * `needsApproval`, its approval for the tenant is read, never given:
 * `approved` false when it isn't there.
 */
export async function setUpBroughtRegistration(graph: GraphClient, wait: OwnershipWait, tenantId: string, brought: { clientId: string; access: "tenant" | "people"; people?: readonly string[] | undefined; needsApproval: boolean }): Promise<{ name: string; approved: boolean }> {
  const { clientId, access } = brought;

  const found = await findRegistration(graph, clientId).catch((error: Error) => {
    if (access === "tenant" && isRequestDenied(error)) return "unread" as const;

    throw error;
  });

  if (found === "unread") return { name: clientId, approved: true };

  const tenant = await readTenant(graph, tenantId);

  if (found === null) throw new AzineError("INVALID_ARGUMENTS", `${clientId}, the client ID given for the Previews, names no app registration in ${tenant.name}`, { details: { clientId, tenant: tenant.id } });

  const guard = guardFor(graph, wait, { madeByAzine: false, name: found.displayName ?? clientId, clientId, tenant }, () => []);

  await turnOnIdTokens(graph, found.id, guard);

  const name = found.displayName ?? clientId;

  if (access === "people") await requireAssignment(graph, clientId, guard, brought.people);

  if (!brought.needsApproval) return { name, approved: true };

  const approval = await readApproval(graph, clientId);

  return { name, approved: approval === "given" || approval === "unread" };
}

/** A registration azine made for the Previews, as a run that stops using it finds it: `made`, `gone` from Entra, `unread` where Graph refuses the login, `other` where its tags don't say azine made it for this Project's Previews. */
export type PreviewsRegistrationFound = { state: "made"; clientId: string; name: string; objectId: string } | { state: "gone" | "unread" | "other"; clientId: string };

/** The Previews' registration `clientId`, by its tags: never one of production's, another Project's or a person's. */
export async function findPreviewsRegistration(graph: GraphClient, projectId: string, clientId: string): Promise<PreviewsRegistrationFound> {
  const found = await findRegistration(graph, clientId).catch((error: Error) => (isRequestDenied(error) ? ("unread" as const) : Promise.reject(error)));

  if (found === "unread") return { state: found, clientId };

  if (found === null) return { state: "gone", clientId };

  return madeForPreviews(found) && found.tags?.includes(registrationTag(projectId)) === true ? { state: "made", clientId, name: found.displayName ?? clientId, objectId: found.id } : { state: "other", clientId };
}

/** Whether azine's tags say a registration is the Previews': the `tenant` Apps', or one App's. */
function madeForPreviews(found: Application): boolean {
  return appTagged(found)?.startsWith(previewsRegistrationKey) === true;
}

/** Deletes a registration of the Previews' and purges it; false where Graph refuses the login. */
export async function deletePreviewsRegistration(graph: GraphClient, objectId: string): Promise<boolean> {
  try {
    await deleteRegistration(graph, objectId);

    return true;
  } catch (error) {
    if (error instanceof Error && isRequestDenied(error)) return false;

    throw error;
  }
}
