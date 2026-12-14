// Who may open the Previews: `ci.previewAccess` and
// `ci.previewRegistration` from their flags, azine.json or a question at a
// terminal, and what a Preview deploy, `preview rm` and the sign-in reads
// take from them.

import { AzineError, accessValues, asksPreviewAccess, asksPreviewRegistration, mayCreateRegistrations, needsLogin, plain, readTenant, previewLoginOf, previewRegistrationModes, previewRegistrationsWanted, previewsRegistrationKey, isJob } from "@azine/engine";

import { askClientId } from "./deploy-logins.tsx";
import { stringValue } from "./flag-values.ts";
import { Cancelled } from "./tui/look.tsx";
import { AnswerLine, choose } from "./tui/questions.tsx";

import type { Access, AppEntry, GraphClient, Link, PreviewAccessApp, PreviewRegistration, PreviewRegistrationWanted, PreviewSide, Tenant } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { Option } from "./tui/choose.tsx";

/** Each App as the Previews' login sees it: an App moved to another stays out, as a job (it serves no request). */
export function previewAccessApps(link: Link): PreviewAccessApp[] {
  return link.apps.flatMap((app) => (app.movedTo === undefined ? [{ app: app.name, access: app.access ?? "public", web: !isJob(app), clientId: app.appRegistration ?? app.madeAppRegistration }] : []));
}

/** The client ID of the Previews' own registration: one brought, else the one azine made. */
function previewsClientId(link: Link): string | undefined {
  return link.ci?.previewAppRegistration ?? link.ci?.madePreviewRegistration;
}

/**
 * The registrations the Previews sign in with, each named as the
 * sign-in rows show it: a brought one by its client ID, one azine made by
 * the name it gives it. With Previews off, those of the Apps with a login.
 */
export function previewRegistrationsOf(link: Link): PreviewRegistrationWanted[] {
  const wanted = previewRegistrationsWanted({ name: link.name, clientId: link.appRegistration ?? link.madeAppRegistration, previewsClientId: previewsClientId(link) }, previewAccessApps(link), previewsSide(link));

  return wanted.map((entry) => {
    const brought = entry.key === "project" ? link.appRegistration : entry.key === previewsRegistrationKey ? link.ci?.previewAppRegistration : link.apps.find((app) => app.name === entry.key)?.appRegistration;

    return brought === undefined ? entry : { ...entry, name: brought };
  });
}

/** The CI side the Previews' logins follow: azine.json's `ci`, none while its Previews are off. */
export function previewsSide(link: Link): PreviewSide | undefined {
  return link.ci?.previews === "off" ? undefined : link.ci;
}

/** An App's login on its Previews: a job's is production's access (it has no login of its own there), a web App's previewLoginOf's. */
export function appPreviewLogin(app: AppEntry, side: PreviewSide | undefined): { access: Access; separate: boolean } {
  return isJob(app) ? { access: app.access ?? "public", separate: false } : previewLoginOf(app.access ?? "public", side);
}

/** What a Preview deploy's login Plan takes for one App: its access on the Preview, and the registration it brought or azine made, by client ID. */
type PreviewDeployApp = { access: Access; brought?: string | undefined; made?: string | undefined };

/**
 * A Preview deploy's logins: each App's access on its Previews and
 * the registration it signs in with. The Previews' own registration goes as
 * one brought, so a Preview never deletes it and `preview rm` takes only
 * its redirect URI off. A registration the Previews need that azine.json
 * has no client ID for stops the deploy: it is made at the terminal.
 */
export type PreviewDeploySide = { brought: string | undefined; apps: Map<string, PreviewDeployApp> };

export function previewDeployLogins(link: Link): PreviewDeploySide {
  const side = previewsSide(link);
  const separateId = previewsClientId(link);
  const apps = new Map<string, PreviewDeployApp>();
  let brought = link.appRegistration;

  for (const app of link.apps) {
    const production = app.access ?? "public";
    const login = appPreviewLogin(app, side);
    const own = { brought: app.appRegistration, made: app.madeAppRegistration };

    if (login.separate) {
      if (separateId === undefined) throw previewLoginMissing(link, login.access);

      if (login.access === "tenant") brought = separateId;

      apps.set(app.name, login.access === "people" ? { access: login.access, brought: separateId } : { access: login.access });
      continue;
    }

    if (production === "public" && login.access === "people" && own.brought === undefined && own.made === undefined) throw previewLoginMissing(link, login.access);

    if (production === "public" && login.access === "tenant" && (link.appRegistration ?? link.madeAppRegistration) === undefined) throw previewLoginMissing(link, login.access);

    apps.set(app.name, { access: login.access, ...own });
  }

  return { brought, apps };
}

/** The Apps whose own registration their Previews use while they are public in production (`shared`, `people`): a production deploy keeps it. */
export function ownKeptForPreviews(link: Link | null): Set<string> {
  if (link === null || link.ci === undefined || link.ci.previews === "off") return new Set();

  const ci = link.ci;

  return new Set(link.apps.flatMap((app) => ((app.access ?? "public") === "public" && !isJob(app) && previewLoginOf("public", ci).access === "people" && !previewLoginOf("public", ci).separate ? [app.name] : [])));
}

/** CI_NOT_SET_UP: a Preview signs in with a registration azine.json has no client ID for (the Previews' CI identity has no Graph rights). */
function previewLoginMissing(link: Link, access: Access): AzineError {
  return new AzineError("CI_NOT_SET_UP", `azine.json names no app registration for the Previews' login (${access === "people" ? "people you choose" : "anyone in your tenant"}); nothing was deployed`, {
    hint: "run azine ci update at a terminal, as a login that may create app registrations, then commit azine.json",
    details: { project: link.name, previewAccess: access },
  });
}

/** `--preview-access`: public, tenant or people; INVALID_ARGUMENTS otherwise, before any read. */
export function previewAccessFlag(invocation: Invocation, command: string): Access | undefined {
  const named = stringValue(invocation.values, "preview-access");

  if (named === undefined) return undefined;

  const access = accessValues.find((entry) => entry === named);

  if (access === undefined) throw new AzineError("INVALID_ARGUMENTS", `--preview-access takes public, tenant or people, not ${plain(named)}`, { hint: `run ${command} --preview-access tenant, or public, or people` });

  return access;
}

/** `--preview-registration`: shared or separate; INVALID_ARGUMENTS otherwise, before any read. */
export function previewRegistrationFlag(invocation: Invocation, command: string): PreviewRegistration | undefined {
  const named = stringValue(invocation.values, "preview-registration");

  if (named === undefined) return undefined;

  const mode = previewRegistrationModes.find((entry) => entry === named);

  if (mode === undefined) throw new AzineError("INVALID_ARGUMENTS", `--preview-registration takes shared or separate, not ${plain(named)}`, { hint: `run ${command} --preview-registration shared (the default), or separate` });

  return mode;
}

export const previewAccessTitle = "Who may open the Previews?";
export const previewRegistrationTitle = "Should production and Previews share one app registration?";

/**
 * "Who may open the Previews?": Public, like
 * production (the default); Anyone in the tenant; People you choose,
 * greyed out with `refused` when the login may not create the registration
 * it needs.
 */
export function previewAccessOptions(tenant: Tenant, refused: string | null): Option<Access>[] {
  return [
    { value: "public", label: "Public, like production", detail: "anyone with a Preview's URL can open it" },
    { value: "tenant", label: `Anyone in ${plain(tenant.name)}`, detail: `everyone who can sign in to ${plain(tenant.domain ?? tenant.id)}` },
    { value: "people", label: "People you choose", detail: "you first; add others with azine access add", ...(refused !== null && { refused }) },
  ];
}

/** The `✓` line of the Previews' login. */
export function previewAccessLine(access: Access, tenant: Tenant) {
  const value = access === "public" ? "public" : access === "tenant" ? `Anyone in ${plain(tenant.name)}` : "people you choose";

  return <AnswerLine label="Preview login" value={value} />;
}

/** Asks who may open the Previews; ctrl+c leaves with nothing changed. */
function askPreviewAccess(invocation: Invocation, tenant: Tenant, refused: string | null): Promise<Access> {
  return choose<Access>(invocation.io, { title: previewAccessTitle, options: previewAccessOptions(tenant, refused), start: 0, answered: (access) => previewAccessLine(access, tenant) }, new Cancelled("Aborted.", "Nothing was changed."));
}

/** The share question's answers: Share one (the default), Separate. */
export const previewRegistrationOptions: Option<PreviewRegistration>[] = [
  { value: "shared", label: "Share one", detail: "same consent, same people" },
  { value: "separate", label: "Separate", detail: "Previews can let in different people" },
];

/** The `✓` line of the share question. */
export function previewRegistrationLine(mode: PreviewRegistration) {
  return <AnswerLine label="Registration" value={mode === "shared" ? "shared with production" : "separate for Previews"} />;
}

/** Asks whether production and Previews share one registration; ctrl+c leaves with nothing changed. */
function askPreviewRegistration(invocation: Invocation): Promise<PreviewRegistration> {
  return choose<PreviewRegistration>(invocation.io, { title: previewRegistrationTitle, options: previewRegistrationOptions, start: 0, answered: previewRegistrationLine }, new Cancelled("Aborted.", "Nothing was changed."));
}

/** Why a registration the Previews share with production has a Plan row. */
export const sharedRegistrationReason = "shared: who may sign in changes on both";

/**
 * The registrations the Previews' own login shares with production: with `ci.previewAccess` a login and `ci.previewRegistration`
 * not `separate`, each one azine.json has a client ID for that the Previews
 * of Apps public in production sign in with (`previews`) and other Apps
 * sign in with in production (`production`). "Anyone in" or "People you
 * choose" is its enterprise app's setting, so a change applies to both.
 */
export function registrationsSharedWithProduction(link: Link): (PreviewRegistrationWanted & { previews: string[]; production: string[] })[] {
  const ci = link.ci;

  if (ci === undefined || ci.previews === "off" || !needsLogin(ci.previewAccess ?? "public") || ci.previewRegistration === "separate") return [];

  const apps = previewAccessApps(link).filter((app) => app.web);

  return previewRegistrationsOf(link).flatMap((entry) => {
    if (entry.key === previewsRegistrationKey || entry.clientId === undefined) return [];

    const production = apps.filter((app) => (entry.key === "project" ? app.access === "tenant" : app.app === entry.key && app.access === "people")).map((app) => app.app);
    const previews = apps.filter((app) => app.access === "public" && entry.apps.includes(app.app)).map((app) => app.app);

    return production.length > 0 && previews.length > 0 ? [{ ...entry, previews, production }] : [];
  });
}

/** The registration names `ci init` shows on a `+` row, those azine.json has no client ID for. */
export function previewRegistrationsToMake(link: Link): PreviewRegistrationWanted[] {
  return previewRegistrationsOf(link).filter((entry) => entry.clientId === undefined);
}


/** azine.json's `ci` without the Previews' login, which Previews off drop, as `signIn`. */
function withoutPreviewSide(ci: NonNullable<Link["ci"]>): NonNullable<Link["ci"]> {
  const { previewAccess: _access, previewRegistration: _registration, madePreviewRegistration: _made, previewAppRegistration: _brought, ...kept } = ci;

  return kept;
}

/**
 * The Previews' login `ci init` or `ci update` sets, on `link`
 * whose `ci` holds this run's `previews`: `--preview-access`, else
 * azine.json's, else asked at a terminal (`asks`) where an App is public in
 * production; then the share question where both sides have the same login.
 * A login that may not create the registration the answer needs is
 * asked its client ID at once, "People you choose"
 * greyed out. Previews off drop it all.
 */
export async function settlePreviewSide(invocation: Invocation, graph: GraphClient, link: Link, named: { access?: Access | undefined; registration?: PreviewRegistration | undefined }, asks: boolean): Promise<Link> {
  const ci = link.ci;

  if (ci === undefined) return link;

  if (ci.previews === "off") return { ...link, ci: withoutPreviewSide(ci) };

  const apps = previewAccessApps(link);
  let access = named.access ?? ci.previewAccess;
  let asked: { tenant: Tenant; refused: string | null } | null = null;

  if (access === undefined && asks && asksPreviewAccess(apps)) {
    const tenant = await readTenant(graph, (await graph.identity()).tenantId);
    const refused = (await mayCreateRegistrations(graph)) === false ? `${plain(tenant.name)} doesn't let your login create app registrations` : null;

    asked = { tenant, refused };
    access = await askPreviewAccess(invocation, tenant, refused);
  }

  let registration = named.registration ?? ci.previewRegistration;

  if (registration === undefined && asks && access !== undefined && asksPreviewRegistration(apps, access)) registration = await askPreviewRegistration(invocation);

  let sided: Link = { ...link, ci: { ...ci, ...(access !== undefined && { previewAccess: access }), ...(registration !== undefined && { previewRegistration: registration }) } };

  if (asked?.refused === null || asked === null) return sided;

  // Each registration still to be made, the client ID of one the platform team made, before the Plan.
  for (const entry of previewRegistrationsToMake(sided)) {
    const given = await askClientId(invocation, graph, asked.tenant);

    if (given === null) throw new Cancelled("Aborted.", "Nothing was changed.");

    sided = withBrought(sided, entry.key, given.clientId);
  }

  return sided;
}

/** `link` with a registration the Previews brought, where its key says: the Project's, the Previews' own, or an App's own. */
export function withBrought(link: Link, key: string, clientId: string): Link {
  if (key === "project") return { ...link, appRegistration: clientId };

  if (key === previewsRegistrationKey) return { ...link, ...(link.ci !== undefined && { ci: { ...link.ci, previewAppRegistration: clientId } }) };

  return { ...link, apps: link.apps.map((app) => (app.name === key ? { ...app, appRegistration: clientId } : app)) };
}

/** `link` with the client IDs of the registrations `ci init` made for the Previews: the Project's as `madeAppRegistration`, an App's own as its own, the Previews' own as `ci.madePreviewRegistration`. */
export function withMadePreviewRegistrations(link: Link, made: { key: string; clientId: string }[]): Link {
  const madeFor = (key: string): string | undefined => made.find((entry) => entry.key === key)?.clientId;
  const project = madeFor("project");
  const previews = madeFor(previewsRegistrationKey);

  return {
    ...link,
    ...(project !== undefined && { madeAppRegistration: project }),
    ...(previews !== undefined && link.ci !== undefined && { ci: { ...link.ci, madePreviewRegistration: previews } }),
    apps: link.apps.map((app) => {
      const own = madeFor(app.name);

      return own === undefined ? app : { ...app, madeAppRegistration: own };
    }),
  };
}

/** Whether the run leaves the Previews' own registration azine made unused (Previews off, public, or back to production's), so it is deleted. */
export function previewsRegistrationLeft(before: Link, after: Link): boolean {
  return before.ci?.madePreviewRegistration !== undefined && !previewRegistrationsOf(after).some((entry) => entry.key === previewsRegistrationKey);
}

/** `link` without the Previews' own registration's client ID, once it is deleted. */
export function withoutMadePreviewRegistration(link: Link): Link {
  if (link.ci === undefined) return link;

  const { madePreviewRegistration: _made, ...ci } = link.ci;

  return { ...link, ci };
}

/**
 * The registrations a Preview's Apps signed in with, as `preview rm` and
 * `preview prune` take its callbacks off them: each App's
 * access on its Previews, and the Previews' own registration as one
 * brought, so only its redirect URIs go.
 */
export type PreviewRemovalSide = { brought: string | undefined; apps: { app: string; access: Access; brought: string | undefined }[] };

export function previewRemovalLogins(link: Link): PreviewRemovalSide {
  const side = previewsSide(link);
  const separateId = previewsClientId(link);
  let brought = link.appRegistration;

  const apps = link.apps.map((app) => {
    const login = appPreviewLogin(app, side);

    if (login.separate && separateId !== undefined && login.access === "tenant") brought = separateId;

    return { app: app.name, access: login.access, brought: login.separate && login.access === "people" ? separateId : app.appRegistration };
  });

  return { brought, apps };
}
