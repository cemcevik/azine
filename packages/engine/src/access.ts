import { assign, listAssigned, unassign } from "./access-list.ts";
import { findAppRegistration, loginAlone, servicePrincipalOf } from "./easy-auth.ts";
import { appObject } from "./app-object.ts";
import { AzineError } from "./errors.ts";

import type { AccessEntry, Principal } from "./access-list.ts";
import type { GraphClient } from "./graph/client.ts";

// `azine access` as engine functions, called with the caller's own credential:
// the list of a `people` App, held by the enterprise app of its own
// registration, read, added to and taken from.

/** A `people` App's own registration and its enterprise app: what its list hangs on. */
export type PeopleRegistration = { name: string; clientId: string; madeByAzine: boolean; servicePrincipalId: string };

/**
 * A `people` App's own registration with its enterprise app: the one it
 * brought (`apps[].appRegistration`), else the one azine made for it, by
 * the client ID `azine.json` has (`made`), else by its tags. NOT_DEPLOYED when there is none yet: the deploy that set the
 * App to `people` makes it; its `details.app` names the App by `id`, its
 * own resource as the Target's `appId` makes it.
 */
export async function peopleRegistrationOf(graph: GraphClient, project: { projectId: string }, app: { name: string; id: string; brought?: string | undefined; made?: string | undefined }): Promise<PeopleRegistration> {
  const found = await findAppRegistration(graph, project.projectId, app.name, app.brought ?? app.made);
  const principal = found === null ? null : await servicePrincipalOf(graph, found.appId);

  if (found === null || principal === null) {
    throw new AzineError("NOT_DEPLOYED", `${app.name} has no registration of its own yet`, { next: { kind: "deploy-app-registration", app: app.name }, details: { app: appObject(app.name, app.id) } });
  }

  return { name: found.displayName ?? found.appId, clientId: found.appId, madeByAzine: app.brought === undefined, servicePrincipalId: principal.id };
}

/** Who may sign in to a `people` App: its registration's assignments, users and groups. */
export function readAccess(graph: GraphClient, registration: PeopleRegistration): Promise<AccessEntry[]> {
  return listAssigned(graph, registration.servicePrincipalId);
}

/**
 * A `people` App's list in production as its Previews copy it: the users
 * and groups on it. An App whose deploy hasn't set the list up yet (no
 * registration, or one that doesn't require assignment) gets the login on
 * it then, so it counts here too. `brought` and `made`: the App's
 * registration by client ID, else found by its tags.
 */
export async function productionList(graph: GraphClient, project: { projectId: string }, app: { name: string; brought?: string | undefined; made?: string | undefined }): Promise<Principal[]> {
  const found = await findAppRegistration(graph, project.projectId, app.name, app.brought ?? app.made);
  const principal = found === null ? null : await servicePrincipalOf(graph, found.appId);
  const listed = principal === null ? [] : (await listAssigned(graph, principal.id)).map(({ assignmentId: _assignment, ...entry }) => entry);

  if (principal?.appRoleAssignmentRequired === true) return listed;

  return [...listed, ...(await loginAlone(graph)).filter((me) => !listed.some((entry) => entry.id === me.id))];
}

/** Whether a brought registration's enterprise app lets in only those on its list; null when Entra has none. */
export async function limitedToList(graph: GraphClient, clientId: string): Promise<boolean | null> {
  const principal = await servicePrincipalOf(graph, clientId);

  return principal === null ? null : principal.appRoleAssignmentRequired === true;
}

/** Lets a user or group sign in to a `people` App; one already on its list stays as it is. */
export function addAccess(graph: GraphClient, registration: PeopleRegistration, principal: Principal): Promise<void> {
  return assign(graph, registration.servicePrincipalId, principal);
}

/** Takes a user or group off a `people` App's list. */
export function removeAccess(graph: GraphClient, registration: PeopleRegistration, entry: AccessEntry): Promise<void> {
  return unassign(graph, registration.servicePrincipalId, entry.assignmentId);
}
