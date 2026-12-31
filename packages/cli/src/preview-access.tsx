// Who may open the Previews: `ci.previewAccess` and
// `ci.previewRegistration` from their flags, azine.json or a question at a
// terminal, and what a Preview deploy, `preview rm` and the sign-in reads
// take from them.

import { appPreviewsKey, AzineError, isJob, isRequestDenied, limitedToList, mayCreateRegistrations, needsLogin, plain, previewAccessValues, previewLoginOf, previewRegistrationModes, previewsRegistrationKey, readTenant, previewAccessApps, appPreviewsClientId, previewsClientId, previewRegistrationsOf, previewsSide, previewsSignIn } from "@azine/engine";

import { askPreviewsClientId, tenantWords } from "./deploy-logins.tsx";
import { stringValue } from "./flag-values.ts";
import { appsWithPeople } from "./preview-people.tsx";
import { AnswerLine } from "./tui/questions.tsx";

import type { Access, AppEntry, GraphClient, Link, PreviewAccess, PreviewAccessApp, PreviewRegistration, PreviewRegistrationWanted, PreviewSide, SignIn, Tenant } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { RegistrationFor } from "./deploy-logins.tsx";
import type { PeopleList } from "./preview-people.tsx";
import type { PreviewApprovals } from "./sign-in-approval.ts";
import type { Option } from "./tui/choose.tsx";

/** An App's login on its Previews: a job's is production's access (it has no login of its own there), a web App's previewLoginOf's. */
export function appPreviewLogin(app: AppEntry, side: PreviewSide | undefined): { access: Access; separate: boolean } {
  return isJob(app) ? { access: app.access ?? "public", separate: false } : previewLoginOf(app.access ?? "public", side);
}

/** What a Preview deploy's login Plan takes for one App: its access on the Preview, and the registration it brought or azine made, by client ID. */
type PreviewDeployApp = { access: Access; brought?: string | undefined; made?: string | undefined };

/**
 * A Preview deploy's logins: each App's access on its Previews and
 * the registration it signs in with. One of the Previews' own goes as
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
    // An App moved to another isn't deployed again, so `azine ci update` makes no registration for its Previews: it stops no other App's.
    if (app.movedTo !== undefined) continue;

    const production = app.access ?? "public";
    const login = appPreviewLogin(app, side);
    const own = { brought: app.appRegistration, made: app.madeAppRegistration };

    if (login.separate) {
      const clientId = login.access === "people" ? appPreviewsClientId(app) : separateId;

      if (clientId === undefined) throw previewLoginMissing(link);

      if (login.access === "tenant") brought = clientId;

      apps.set(app.name, login.access === "people" ? { access: login.access, brought: clientId } : { access: login.access });
      continue;
    }

    if (production === "public" && login.access === "people" && own.brought === undefined && own.made === undefined) throw previewLoginMissing(link);

    if (production === "public" && login.access === "tenant" && (link.appRegistration ?? link.madeAppRegistration) === undefined) throw previewLoginMissing(link);

    apps.set(app.name, { access: login.access, ...own });
  }

  return { brought, apps };
}

/**
 * Whether the line a deploy asks a registration's owner for is the
 * Environment's wildcard: where CI's Previews sign in through it, for a
 * Preview and, sharing production's registration, for production. Never
 * before CI is set up: production's then holds each App's own address.
 */
export function signsInByWildcard(link: Link | null, stage: "production" | "preview"): boolean {
  const side = link === null ? undefined : previewsSide(link);

  return link?.ci !== undefined && side !== undefined && previewsSignIn(link.ci) === "wildcard" && (stage === "preview" || side.previewRegistration === "shared");
}

/** The Apps whose own registration their Previews use while they are public in production (`shared`, `people`): a production deploy keeps it. */
export function ownKeptForPreviews(link: Link | null): Set<string> {
  if (link === null || link.ci === undefined || link.ci.previews === "off") return new Set();

  const ci = link.ci;

  return new Set(link.apps.flatMap((app) => ((app.access ?? "public") === "public" && !isJob(app) && previewLoginOf("public", ci).access === "people" && !previewLoginOf("public", ci).separate ? [app.name] : [])));
}

/**
 * CI_NOT_SET_UP: Previews sign in with registrations azine.json has no
 * client ID for (the Previews' CI identity has no Graph rights). A Project
 * from before format 2 that said `separate` is told what changed: there,
 * Previews whose access wasn't `ci.previewAccess` used production's
 * registration. The hint names `--preview-people` where `azine ci update`
 * off a terminal requires it.
 */
function previewLoginMissing(link: Link): AzineError {
  const missing = previewRegistrationsToMake(link);
  const apps = missing.flatMap((entry) => entry.apps.map((app) => `${plain(app)} (${entry.access === "people" ? "people you choose" : "anyone in your tenant"})`));
  const changed = link.namingScheme === 1 && link.ci?.previewRegistration === "separate" ? ". Since azine 0.1.4, a Preview with a login never signs in with production's registration" : "";
  const asked = appsWithPeople(link, missing).map((app) => plain(app.name));
  const unattended = asked.length === 0 ? "run azine ci update --yes" : `ask your user who may open the Previews of ${asked.join(", ")}, then run azine ci update --yes --preview-people production, which copies production's list once, or --preview-people me, which starts with only that login`;

  return new AzineError("CI_NOT_SET_UP", `azine.json names no app registration for the Previews of ${apps.join(", ")}; nothing was deployed${changed}`, {
    hint: `run azine ci update at a terminal, as a login that may create app registrations, then commit azine.json. Without a terminal, ${unattended}`,
    details: { project: link.name, ...(missing[0] !== undefined && { previewAccess: missing[0].access }) },
  });
}

/** `--preview-access`: public, tenant or people; INVALID_ARGUMENTS otherwise, before any read. */
export function previewAccessFlag(invocation: Invocation, command: string): PreviewAccess | undefined {
  const named = stringValue(invocation.values, "preview-access");

  if (named === undefined) return undefined;

  const access = previewAccessValues.find((entry) => entry === named);

  if (access === undefined) throw new AzineError("INVALID_ARGUMENTS", `--preview-access takes public, tenant or people, not ${plain(named)}`, { hint: `run ${command} --preview-access tenant, or public, or people` });

  return access;
}

/** `--preview-registration`: shared or separate; INVALID_ARGUMENTS otherwise, before any read. */
export function previewRegistrationFlag(invocation: Invocation, command: string): PreviewRegistration | undefined {
  const named = stringValue(invocation.values, "preview-registration");

  if (named === undefined) return undefined;

  const mode = previewRegistrationModes.find((entry) => entry === named);

  if (mode === undefined) throw new AzineError("INVALID_ARGUMENTS", `--preview-registration takes shared or separate, not ${plain(named)}`, { hint: `run ${command} --preview-registration separate (the default), or shared` });

  return mode;
}

export const previewAccessTitle = "Who may open the Previews?";

/**
 * "Who may open the Previews?": Public, like
 * production (the default); Anyone in the tenant; People you choose,
 * greyed out with `refused` when the login may not create the registration
 * it needs.
 */
export function previewAccessOptions(tenant: Tenant | null, refused: string | null): Option<PreviewAccess>[] {
  const { anyone, who, peopleStart } = tenantWords(tenant);

  return [
    { value: "public", label: "Public, like production", detail: "anyone with a Preview's URL can open it" },
    { value: "tenant", label: anyone, detail: who },
    { value: "people", label: "People you choose", detail: peopleStart, ...(refused !== null && { refused }) },
  ];
}

/** The `✓` line of the Previews' login, with where it came from when nobody was asked. */
export function previewAccessLine(access: PreviewAccess, tenant: Tenant | null, from?: string) {
  const value = access === "public" ? "public" : access === "tenant" ? tenantWords(tenant).anyone : "people you choose";

  return <AnswerLine label="Preview login" value={value} note={from} />;
}


/** Why a registration the Previews share with production has a Plan row. */
export const sharedRegistrationReason = "shared: who may sign in changes on both";

/**
 * The registrations the Previews' own login shares with production: with `ci.previewAccess` a login and `ci.previewRegistration`
 * `shared`, each one azine.json has a client ID for that the Previews
 * of Apps public in production sign in with (`previews`) and other Apps
 * sign in with in production (`production`). "Anyone in" or "People you
 * choose" is its enterprise app's setting, so a change applies to both.
 */
export function registrationsSharedWithProduction(link: Link): (PreviewRegistrationWanted & { previews: string[]; production: string[] })[] {
  const ci = link.ci;

  if (ci === undefined || ci.previews === "off" || !needsLogin(ci.previewAccess ?? "public") || ci.previewRegistration !== "shared") return [];

  const apps = previewAccessApps(link).filter((app) => app.web);

  return previewRegistrationsOf(link).flatMap((entry) => {
    if (entry.clientId === undefined) return [];

    const production = signedInWith(apps, entry.key);
    const previews = apps.filter((app) => app.access === "public" && entry.apps.includes(app.app)).map((app) => app.app);

    return production.length > 0 && previews.length > 0 ? [{ ...entry, previews, production }] : [];
  });
}

/** The Apps that sign in with the registration `key` in production. */
function signedInWith(apps: PreviewAccessApp[], key: string): string[] {
  return apps.flatMap((app) => (app.web && (key === "project" ? app.access === "tenant" : app.app === key && app.access === "people") ? [app.app] : []));
}

/**
 * The names of production's registrations a Preview can receive a sign-in
 * for: under `ci.previewRegistration` `shared`, those production signs in
 * with that the Previews' addresses go on too. None with `signIn`
 * `production`, which puts no Preview's address on them.
 */
export function registrationsAtRisk(link: Link, signIn: SignIn | undefined): string[] {
  if (previewsSide(link)?.previewRegistration !== "shared" || signIn === "production") return [];

  const apps = previewAccessApps(link);

  return previewRegistrationsOf(link).flatMap((entry) => (signedInWith(apps, entry.key).length > 0 ? [entry.name] : []));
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

/** The words a question names a registration of the Previews by: `web's Previews`, `the Previews of web, api`. */
function previewsOf(entry: PreviewRegistrationWanted): string {
  return entry.apps.length === 1 ? `${plain(entry.apps[0] ?? "")}'s Previews` : `the Previews of ${entry.apps.map((app) => plain(app)).join(", ")}`;
}

/**
 * What a client ID asked for `entry` must fit: a registration of the
 * Previews' own is never one production signs in with, so no Preview can
 * receive a sign-in meant for production, nor another's of the Previews,
 * so no App's list lets someone into another's.
 */
export function previewRegistrationFor(entry: PreviewRegistrationWanted, held: { production: (string | undefined)[]; previews: (string | undefined)[] }): RegistrationFor {
  const taken = new Map<string, string>();
  // Under `shared`, one of production's: nothing to keep apart.
  const own = entry.key.startsWith(previewsRegistrationKey);
  const take = (ids: (string | undefined)[], why: string) => ids.forEach((id) => id !== undefined && taken.set(id.toLowerCase(), why));

  if (own) {
    take(held.previews, "other Previews sign in with this registration: give these one of their own");
    take(held.production, "production signs in with this registration: give the Previews one of their own");
  }

  return { words: previewsOf(entry), limited: entry.access === "people", taken };
}

/** At a terminal, the client ID of a registration someone else made for `entry`, which Entra refused to make, saved on `link`. */
export async function askRefusedClientId(invocation: Invocation, graph: GraphClient, tenant: Tenant, link: Link, entry: PreviewRegistrationWanted): Promise<{ link: Link; given: PreviewRegistrationWanted; clientId: string }> {
  const about = previewRegistrationFor(entry, { production: [link, ...link.apps].flatMap((holder) => [holder.appRegistration, holder.madeAppRegistration]), previews: previewRegistrationsOf(link).map((other) => other.clientId) });
  const { clientId, registration } = await askPreviewsClientId(invocation, graph, tenant, about);

  return { link: withBrought(link, entry.key, clientId), given: { ...entry, name: registration?.displayName ?? clientId, clientId }, clientId };
}

/** A registration brought for the Previews: its key, its client ID, and its name where Graph gave one. */
export type BroughtForPreviews = { key: string; clientId: string; name?: string };

/** The Previews' login settled: azine.json with it, the registrations this run makes (`+`) or brings and sets up (`~`), the list each limited to people starts with, by its key, and the approvals those still need. */
export type SettledSide = { link: Link; setUp: PreviewRegistrationWanted[]; lists: ReadonlyMap<string, PeopleList>; approvals: PreviewApprovals };

/** azine.json with the Previews' login as flags and questions answered it, and the registrations brought by their client IDs in this run. */
export type AnsweredSide = { link: Link; given: PreviewRegistrationWanted[] };

/** What a run says of the Previews' login: its flags, a first deploy's answers in their place, and the client IDs those gave. */
export type SideNamed = { access?: PreviewAccess | undefined; registration?: PreviewRegistration | undefined; brought?: readonly BroughtForPreviews[] | undefined };

/** Registrations limited to people that azine.json names as brought and whose enterprise app still lets in the whole tenant: written there by hand, set up by this run. */
async function broughtNotLimited(graph: GraphClient, link: Link): Promise<PreviewRegistrationWanted[]> {
  const brought = previewRegistrationsOf(link).filter((entry) => entry.access === "people" && link.apps.some((app) => appPreviewsKey(app.name) === entry.key && app.previewAppRegistration !== undefined));
  const limited = await Promise.all(brought.map((entry) => limitedToList(graph, entry.clientId ?? "").catch((error: Error) => (isRequestDenied(error) ? null : Promise.reject(error)))));

  return brought.filter((_entry, index) => limited[index] === false);
}

/**
 * azine.json with the Previews' login this run sets, on `link` whose `ci`
 * holds this run's `previews`: `--preview-access` or its question's answer,
 * else azine.json's; then the registrations brought, `given` with their
 * client IDs. Previews off drop it all.
 */
export function withPreviewSide(link: Link, named: SideNamed): AnsweredSide {
  const ci = link.ci;

  if (ci === undefined) return { link, given: [] };

  if (ci.previews === "off") return { link: { ...link, ci: withoutPreviewSide(ci) }, given: [] };

  const access = named.access ?? ci.previewAccess;
  const registration = named.registration ?? ci.previewRegistration;

  let sided: Link = { ...link, ci: { ...ci, ...(access !== undefined && { previewAccess: access }), ...(registration !== undefined && { previewRegistration: registration }) } };

  const given: PreviewRegistrationWanted[] = [];

  for (const { key, clientId, name } of named.brought ?? []) {
    const entry = previewRegistrationsToMake(sided).find((candidate) => candidate.key === key);

    if (entry === undefined) continue;

    sided = withBrought(sided, key, clientId);
    given.push({ ...entry, name: name ?? clientId, clientId });
  }

  return { link: sided, given };
}

/** The registrations this run makes, those it was given, and those azine.json names that still let in the whole tenant: each set up. */
export async function previewRegistrationsToSetUp(graph: GraphClient, side: AnsweredSide): Promise<PreviewRegistrationWanted[]> {
  if (previewsSide(side.link) === undefined) return [];

  const setUp = [...previewRegistrationsToMake(side.link), ...side.given];

  return [...setUp, ...(await broughtNotLimited(graph, side.link)).filter((entry) => !setUp.some((other) => other.key === entry.key))];
}

/** The login's tenant, and why it may not create app registrations (null where it may, or it can't tell). */
export async function readRefusal(graph: GraphClient): Promise<{ tenant: Tenant; refused: string | null }> {
  const tenant = await readTenant(graph, (await graph.identity()).tenantId);
  const refused = (await mayCreateRegistrations(graph)) === false ? `${plain(tenant.name)} doesn't let your login create app registrations` : null;

  return { tenant, refused };
}

/** `link` with a registration the Previews brought, where its key says: the Project's, the Previews' own, an App's Previews', or an App's own. */
export function withBrought(link: Link, key: string, clientId: string): Link {
  if (key === "project") return { ...link, appRegistration: clientId };

  if (key === previewsRegistrationKey) return { ...link, ...(link.ci !== undefined && { ci: { ...link.ci, previewAppRegistration: clientId } }) };

  return { ...link, apps: link.apps.map((app) => (appPreviewsKey(app.name) === key ? { ...app, previewAppRegistration: clientId } : app.name === key ? { ...app, appRegistration: clientId } : app)) };
}

/** `link` with the client IDs of the registrations `ci init` made for the Previews: the Project's as `madeAppRegistration`, an App's own as its own, the Previews' own as `ci.madePreviewRegistration`, an App's Previews' as its `madePreviewRegistration`. */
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
      const ofPreviews = madeFor(appPreviewsKey(app.name));

      return { ...app, ...(own !== undefined && { madeAppRegistration: own }), ...(ofPreviews !== undefined && { madePreviewRegistration: ofPreviews }) };
    }),
  };
}

/**
 * The registrations a Preview's Apps signed in with, as `preview rm` and
 * `preview prune` take its callbacks off them: each App's
 * access on its Previews, and a registration of the Previews' own as one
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

    return { app: app.name, access: login.access, brought: login.separate && login.access === "people" ? appPreviewsClientId(app) : app.appRegistration };
  });

  return { brought, apps };
}
