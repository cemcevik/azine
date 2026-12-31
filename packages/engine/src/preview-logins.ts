import { appTagged, applyLoginDestroy, callbackHost, callbackUri, domainOf, findRegistration, notOwnedMarked, previewCallbackOf, projectRegistrations, registrationId, registrationStateOf } from "./easy-auth.ts";
import { isRequestDenied } from "./graph/client.ts";
import { needsLogin } from "./login-plan.ts";
import { targetOfKind } from "./target.ts";

import type { PreviewNames } from "./resource-names.ts";
import type { ArmClient } from "./arm/client.ts";
import type { DestroyPlan } from "./destroy.ts";
import type { Application, Leftovers } from "./easy-auth.ts";
import type { GraphClient } from "./graph/client.ts";
import type { OwnershipWait } from "./registration-owners.ts";
import type { Access, KeptUri, RegistrationDestroy, SignIn } from "./login-plan.ts";

// Easy Auth on Previews: a Preview of an App with a login signs in with
// production's registration (the Project's for `tenant`, the App's own for
// `people`), its callback added beside production's by the deploy. Its
// removal takes that callback off; a registration the login may not change
// keeps it, and the removal goes on and ends with notice
// `redirect-uri-kept`. A later removal or destroy by an owner takes off
// the callbacks whose Preview is gone.

/** An App of the Project as `azine.json` lists it, for its Preview's login: its access and the registration it brought as its own. */
export type PreviewLoginApp = { app: string; access?: Access | undefined; brought?: string | undefined };

/** The Project's login as `azine.json` has it: the registration its `tenant` Apps brought, and `ci.signIn`. */
type PreviewLoginProject = { projectId: string; brought?: string | undefined; signIn?: SignIn | undefined };

/** A Preview App's host, for its callback: its name in `azine.json` and its host, null while it has none. */
export type PreviewHost = { app: string; host: string | null };

/** What a Preview removal's login rows found: the rows, and the URIs it can't take off. */
export type PreviewLoginRows = { rows: RegistrationDestroy[]; kept: KeptUri[] };

/**
 * The registration rows of a Preview's removal: for each
 * registration its Apps sign in with, the Preview's callbacks it has, as
 * an `update` taking them off (`keepIfRefused`, so a refusal keeps them and
 * the removal goes on). `leftovers`: also the callbacks whose Preview is
 * gone (`previewCallbackOf`), from production's hosts and the living
 * Previews' (`preview prune`, `destroy`). Graph is read only when
 * `azine.json` shows a login, or the Preview has an App; a login Graph
 * refuses the read keeps every callback of the Preview's Apps with a login
 * (the Preview identity holds no Graph rights), unless `ci.signIn` is
 * `wildcard` or `production`: CI deploys those Previews adding no callback
 * of their own, so none is named.
 * Absent, before CI is set up, keeps them: a login with Graph rights adds
 * a Preview's own callback when no wildcard covers it. A brought registration
 * the login doesn't own keeps them too.
 */
export async function planPreviewLogins(
  graph: GraphClient,
  project: PreviewLoginProject,
  apps: PreviewLoginApp[],
  preview: PreviewHost[],
  leftovers?: Leftovers,
): Promise<PreviewLoginRows> {
  const withLogin = apps.filter((app) => needsLogin(app.access ?? "public") || app.brought !== undefined);
  const callbacks = preview.flatMap((entry) => (entry.host === null ? [] : [{ app: entry.app, uri: callbackUri(entry.host) }]));

  if (project.brought === undefined && withLogin.length === 0) return { rows: [], kept: [] };

  if (callbacks.length === 0 && leftovers === undefined) return { rows: [], kept: [] };

  const tagged = await projectRegistrations(graph, project.projectId).catch((error: Error) => {
    if (isRequestDenied(error)) return null;

    throw error;
  });

  // No right to read the registrations: under the wildcard line or `production` the Preview has no callback of its own to keep.
  if (tagged === null && (project.signIn === "wildcard" || project.signIn === "production")) return { rows: [], kept: [] };

  // Otherwise each App with a login keeps its Preview's callback.
  if (tagged === null) {
    const loginApps = new Set(withLogin.map((app) => app.app));

    return { rows: [], kept: callbacks.flatMap((entry) => (loginApps.has(entry.app) || project.brought !== undefined ? [{ uri: entry.uri, registration: "the Project's app registration" }] : [])) };
  }

  const made = tagged.find((entry) => appTagged(entry) === null) ?? null;
  const shared = project.brought === undefined ? made : await findRegistration(graph, project.brought);

  const registrations: { found: Application; madeByAzine: boolean; apps: string[]; id: string; clientId?: string }[] = [];

  if (shared !== null) {
    registrations.push({
      found: shared,
      madeByAzine: project.brought === undefined,
      apps: apps.flatMap((app) => (app.access !== "people" || app.brought === undefined ? [app.app] : [])),
      id: project.brought === undefined ? registrationId({ projectId: project.projectId }) : registrationId({ clientId: project.brought }),
      ...(project.brought !== undefined && { clientId: project.brought }),
    });
  }

  for (const app of apps) {
    const own = app.brought === undefined ? (tagged.find((entry) => appTagged(entry) === app.app) ?? null) : await findRegistration(graph, app.brought);

    if (own === null) continue;

    const had = registrations.find((entry) => entry.found.appId === own.appId);

    // One that several Apps' Previews share: one row for all of them.
    if (had !== undefined) {
      if (!had.apps.includes(app.app)) had.apps.push(app.app);
      continue;
    }

    registrations.push({
      found: own,
      madeByAzine: app.brought === undefined,
      apps: [app.app],
      id: app.brought === undefined ? registrationId({ projectId: project.projectId, app: app.app }) : registrationId({ clientId: app.brought }),
      ...(app.brought !== undefined && { clientId: app.brought }),
    });
  }

  const rows = registrations.flatMap((entry): RegistrationDestroy[] => {
    const state = registrationStateOf(entry.found, entry.madeByAzine);
    const own = callbacks.filter((callback) => state.redirectUris.includes(callback.uri));
    const known = leftovers === undefined ? undefined : withProductionDomains(leftovers, state.redirectUris);
    const gone = known === undefined ? [] : state.redirectUris.filter((uri) => !own.some((callback) => callback.uri === uri) && previewCallbackOf(uri, entry.apps, known) !== null);

    if (own.length === 0 && gone.length === 0) return [];

    const names = preview.flatMap((host) => (host.host !== null && own.some((callback) => callback.uri === callbackUri(host.host ?? "")) ? [host.host.slice(0, host.host.indexOf("."))] : []));

    return [
      {
        id: entry.id,
        name: state.name,
        madeByAzine: entry.madeByAzine,
        action: "update",
        symbol: "~",
        objectId: state.objectId,
        ...(entry.clientId !== undefined && { clientId: entry.clientId }),
        remove: names,
        redirectUris: [...own.map((callback) => callback.uri), ...gone],
        keepIfRefused: true,
        ...(gone.length > 0 && { gone }),
      },
    ];
  });

  const marked = await notOwnedMarked(graph, rows);

  return {
    rows: marked.filter((row) => row.notOwned !== true),
    kept: marked.flatMap((row) => (row.notOwned === true ? row.redirectUris.map((uri) => ({ uri, registration: row.name })) : [])),
  };
}

/**
 * `leftovers` with the domains of the registration's production callbacks
 * (their label a production App's name) added: with no
 * Preview left, those are the only place azine's domain shows, and no
 * Azure read is needed for it.
 */
function withProductionDomains(leftovers: Leftovers, uris: string[]): Leftovers {
  const domains = uris.flatMap((uri) => {
    const host = callbackHost(uri);

    return host !== null && leftovers.production.has(host.label) ? [host.domain] : [];
  });

  return { ...leftovers, domains: new Set([...leftovers.domains, ...domains]) };
}

/**
 * What tells a gone Preview's callback in a prune:
 * the domains the Previews still there are served on and their hosts,
 * from what `readPreviews` gives, and production's App names (each App's
 * own resource's name, `production`), and how the Project names a Preview's
 * Apps. Built here so a prune needs nothing of the CLI's.
 */
export function previewLeftovers(previews: { apps: { url: string | null }[] }[], production: string[], names: PreviewNames): Leftovers {
  const served = previews.flatMap((row) => row.apps.map((app) => app.url));

  return {
    domains: new Set(served.flatMap((url) => domainOf(url) ?? [])),
    production: new Set(production),
    living: new Set(served.flatMap((url) => (url === null ? [] : [new URL(url).host]))),
    names,
  };
}

/** What a prune's clean-up of kept redirect URIs did: those taken off and those the registration refused, each with the registration's name. */
export type LeftoversTaken = { removed: KeptUri[]; kept: KeptUri[] };

/**
 * Takes off the callbacks of gone Previews that `rows` name, outside any
 * removal (`preview prune` with nothing to prune): Graph
 * writes alone, no step saved, since a rerun works them out again. A
 * registration that refuses the login keeps its URIs, returned as kept.
 */
export async function takeOffLeftovers(graph: GraphClient, wait: OwnershipWait, rows: RegistrationDestroy[]): Promise<LeftoversTaken> {
  const kept = await applyLoginDestroy(graph, wait, rows, { done: () => false, run: (_id, work) => work() });
  const refused = new Set(kept.map((entry) => entry.uri));

  return { removed: rows.flatMap((row) => row.redirectUris.flatMap((uri) => (refused.has(uri) ? [] : [{ uri, registration: row.name }]))), kept };
}

/** The hosts of a Preview's Apps the removal Plan deletes, read from each one's Target (an ARM read in the Preview group). */
export async function previewHosts(arm: ArmClient, plan: DestroyPlan): Promise<PreviewHost[]> {
  const own = plan.items.filter((item) => item.app !== undefined && (item.kind === "container-app" || item.kind === "function-app"));

  return Promise.all(
    own.map(async (item) => {
      const status = await targetOfKind(item.kind)?.status(arm, item.id);

      return { app: item.app ?? item.name, host: status?.host ?? null };
    }),
  );
}

/** The Plan with its login rows and the URIs it keeps. */
export function withPreviewLogins(plan: DestroyPlan, found: PreviewLoginRows): DestroyPlan {
  return {
    ...plan,
    ...(found.rows.length > 0 && { registrations: [...(plan.registrations ?? []), ...found.rows] }),
    ...(found.kept.length > 0 && { redirectUrisKept: found.kept }),
  };
}
