// What setting CI up and updating it take back in Entra as the Previews
// move to other app registrations or go off: the Previews' addresses on
// those they leave, the registrations azine made for them that nothing
// signs in with any more, and what a destroy finds of them.

import { isJob } from "./app-object.ts";
import { environmentWildcard } from "./ci-sign-in.ts";
import { callbackUri, deletePreviewsRegistration, domainOfHost, findPreviewsRegistration, wildcardCallback } from "./easy-auth.ts";
import { previewRegistrationsOf, previewsSide, previewsSignIn } from "./link-previews.ts";
import { linkedPreviewGroup, namingOf } from "./link.ts";
import { plain } from "./plain.ts";
import { applyPreviewAddresses, planPreviewAddresses, redirectUriLeft } from "./preview-addresses.ts";
import { readPreviews } from "./previews.ts";
import { appResourceName, previewNames } from "./resource-names.ts";
import { previewGroupNamed } from "./stage.ts";
import { appResourceId, targetOf } from "./target.ts";

import type { ArmClient } from "./arm/client.ts";
import type { CiPlanItem } from "./ci-plan.ts";
import type { PreviewsToDestroy } from "./easy-auth.ts";
import type { GraphClient } from "./graph/client.ts";
import type { AppEntry, Link } from "./link.ts";
import type { RedirectUriLeft, RegistrationToClear } from "./preview-addresses.ts";

/** A registration `azine.json` says azine made for the Previews that stays in Entra: Graph refused the login (`refused`), or its tags don't say it is azine's (`untagged`), when it goes by its client ID. */
export type RegistrationKept = { name: string; clientId: string; why: "refused" | "untagged" };

/** The open Previews that can't sign anyone in until they deploy again, by branch. */
type SignInStopped = { kind: "preview-sign-in-stopped"; message: string; previews: { branch: string; apps: string[] }[] };

/** What became of it in Entra: azine.json with it, what to say, and the registrations that stay, for the front end to say how each can go. */
export type PreviewsLeftApplied = { link: Link; notices: (RedirectUriLeft | SignInStopped)[]; kept: RegistrationKept[] };

/** What a CI run takes back in Entra. */
export type PreviewsLeft = {
  /** A `-` row per address and registration going, a `+` row per address production gets of its own. */
  rows: CiPlanItem[];
  changes: boolean;
  /** Said under the Plan's rows: the open Previews whose sign-in stops. */
  warnings: string[];
  /** The client IDs of the registrations deleted. */
  deleted: ReadonlySet<string>;
  /** The registrations the Previews leave and that stay, for the `per-preview` grant on them. */
  left: { clientId: string; name: string; apps: string[] }[];
  /** Makes the changes, once CI's own are made: `link` without the client IDs of the registrations deleted. */
  apply(graph: GraphClient, link: Link): Promise<PreviewsLeftApplied>;
};

/** Nothing to take back: a Plan read before the first deploy. */
export const nothingLeft: PreviewsLeft = { rows: [], changes: false, warnings: [], deleted: new Set(), left: [], apply: (_graph, link) => Promise.resolve({ link, notices: [], kept: [] }) };

/** The client IDs of the registrations azine made for the Previews that `azine.json` holds. */
function madeForPreviews(link: Link): string[] {
  return [...new Set([link.ci?.madePreviewRegistration, ...link.apps.map((app) => app.madePreviewRegistration)].flatMap((id) => id ?? []))];
}

/** Whether CI's setup put the Environment's wildcard on the registrations the Previews of `link` sign in with. */
function wildcardByCi(link: Link): boolean {
  return link.ci !== undefined && link.ci.previews !== "off" && previewsSignIn(link.ci) === "wildcard";
}

/** The registrations production signs in with, by client ID: whether azine made it, and the Apps that use it now. */
function productionRegistrations(link: Link): Map<string, { made: boolean; apps: string[] }> {
  const found = new Map<string, { made: boolean; apps: string[] }>();

  const add = (brought: string | undefined, made: string | undefined, apps: string[]) => {
    const clientId = brought ?? made;

    if (clientId === undefined) return;

    const had = found.get(clientId);

    found.set(clientId, { made: brought === undefined && had?.made !== false, apps: [...(had?.apps ?? []), ...apps] });
  };

  const web = link.apps.filter((app) => app.movedTo === undefined && !isJob(app));

  add(link.appRegistration, link.madeAppRegistration, web.flatMap((app) => (app.access === "tenant" ? [app.name] : [])));

  for (const app of web) add(app.appRegistration, app.madeAppRegistration, app.access === "people" ? [app.name] : []);

  return found;
}

/**
 * The registrations whose addresses a run checks: production's while the
 * Previews have their own, on every run, so one Graph refused before is
 * finished by its owner's; and those the Previews leave. Never one they
 * sign in with after it.
 */
function registrationsToClear(before: Link, after: Link, deleted: ReadonlySet<string>): RegistrationToClear[] {
  const used = new Set(previewRegistrationsOf(after).map((entry) => entry.clientId));
  const production = productionRegistrations(after);
  const had = new Map<string, { name: string; apps: string[] }>();

  for (const { clientId, name, apps } of previewRegistrationsOf(before)) {
    if (clientId !== undefined) had.set(clientId, { name, apps: [...(had.get(clientId)?.apps ?? []), ...apps] });
  }

  const side = previewsSide(after);
  const checked = side !== undefined && side.previewRegistration !== "shared" ? [...production.keys()] : [];
  const leaves = before.ci !== undefined && previewsSide(before) !== undefined ? [...had.keys()] : [];

  return [...new Set([...checked, ...leaves])].flatMap((clientId): RegistrationToClear[] => {
    if (used.has(clientId) || deleted.has(clientId)) return [];

    const previews = before.ci?.signIn === "production" ? [] : (had.get(clientId)?.apps ?? []);

    return [
      {
        clientId,
        name: had.get(clientId)?.name ?? clientId,
        production: production.get(clientId)?.apps ?? [],
        previews,
        wildcardAdded: production.get(clientId)?.made === true || (previews.length > 0 && wildcardByCi(before)),
      },
    ];
  });
}

/** `link` without the client IDs of `gone`, wherever it holds them as made for the Previews. */
function withoutMade(link: Link, gone: ReadonlySet<string>): Link {
  const holds = (made: string | undefined) => made !== undefined && gone.has(made);

  const apps = link.apps.map((app): AppEntry => {
    const { madePreviewRegistration: made, ...rest } = app;

    return holds(made) ? rest : app;
  });

  if (link.ci === undefined || !holds(link.ci.madePreviewRegistration)) return { ...link, apps };

  const { madePreviewRegistration: _gone, ...ci } = link.ci;

  return { ...link, ci, apps };
}

/** Whether a redirect URI is `host`'s callback, or the wildcard of its domain. */
function covers(uri: string, host: string): boolean {
  const domain = domainOfHost(host);

  return uri === callbackUri(host) || (domain !== null && uri === wildcardCallback(domain));
}

/** The line under a Plan and the notice: whose sign-in stops. */
function stoppedWords(previews: SignInStopped["previews"]): string {
  return `Sign-in on open Previews stops until their next deploy: ${previews.map((entry) => `${plain(entry.branch)} (${entry.apps.map((app) => plain(app)).join(", ")})`).join(", ")}`;
}

/** What a CI run that turns `before` into `after` takes back, read before its question. */
export async function planPreviewsLeft(ports: { arm: ArmClient; graph: GraphClient }, before: Link, after: Link): Promise<PreviewsLeft> {
  const { arm, graph } = ports;
  const used = new Set(previewRegistrationsOf(after).map((entry) => entry.clientId));
  const unused = madeForPreviews(before).filter((clientId) => !used.has(clientId));
  const found = await Promise.all(unused.map((clientId) => findPreviewsRegistration(graph, before.projectId, clientId)));
  const deletes = found.flatMap((entry) => (entry.state === "made" ? [entry] : []));
  const gone = found.flatMap((entry) => (entry.state === "gone" ? [entry.clientId] : []));
  const unread = found.flatMap((entry) => (entry.state === "unread" ? [{ clientId: entry.clientId, name: entry.clientId }] : []));
  const untagged = found.flatMap((entry) => (entry.state === "other" ? [entry.clientId] : []));
  const deleted = new Set(deletes.map((entry) => entry.clientId));

  const production = before.stages.production;
  const groupId = previewGroupNamed(production.subscription, production.resourceGroup).id;
  const group = await linkedPreviewGroup(arm, before);
  const naming = namingOf(after);
  let rows: ReturnType<typeof readPreviews> | undefined;
  const previews = () => (rows ??= readPreviews(arm, { projectId: before.projectId, groupId: group.id }, before.apps.map((app) => app.name)));
  const serving = after.apps.filter((app) => app.movedTo === undefined && !isJob(app));
  const apps = await Promise.all(serving.map(async (app) => ({ app: app.name, projectId: before.projectId, target: targetOf(app), appId: await appResourceId(naming, app, groupId), resourceName: await appResourceName(naming, app) })));
  const addresses = await planPreviewAddresses(arm, graph, { registrations: registrationsToClear(before, after, deleted), apps, environment: production.environment ?? null, names: await previewNames(naming), previews });

  const signedIn = previewRegistrationsOf(before).filter((entry) => entry.clientId !== undefined);
  const usedBy = (clientId: string) => signedIn.flatMap((entry) => (entry.clientId === clientId ? entry.apps : []));

  // Whose sign-in stops: an open Preview's App whose address, or whose registration, goes in this run.
  const stops = (app: string, url: string | null) =>
    url !== null &&
    before.ci?.signIn !== "production" &&
    ([...deleted].some((clientId) => usedBy(clientId).includes(app)) || addresses.changes.some((change) => usedBy(change.registration.clientId).includes(app) && change.remove.some((uri) => covers(uri, new URL(url).host))));

  const changes = deletes.length > 0 || addresses.changes.length > 0;

  const stopped = (changes ? await previews() : []).flatMap((row) => {
    const own = row.apps.flatMap((app) => (stops(app.name, app.url) ? [app.name] : []));

    return own.length === 0 ? [] : [{ branch: row.stage.branch, apps: own }];
  });

  const uriRow = (change: { registration: { name: string; clientId: string } }, uri: string, action: "create" | "delete"): CiPlanItem => ({ kind: "redirect-uri", id: `entra:${change.registration.clientId}/redirectUris/${uri}`, name: uri, action, symbol: action === "create" ? "+" : "-", registration: change.registration.name });

  const planned: CiPlanItem[] = [
    ...deletes.map((entry): CiPlanItem => ({ kind: "app-registration", id: `entra:previews/${entry.clientId}`, name: entry.name, action: "delete", symbol: "-", ...(usedBy(entry.clientId).length > 0 && { apps: usedBy(entry.clientId) }) })),
    ...addresses.changes.flatMap((change) => [...change.add.map((uri) => uriRow(change, uri, "create")), ...change.remove.map((uri) => uriRow(change, uri, "delete"))]),
  ];


  return {
    rows: planned,
    changes,
    warnings: stopped.length === 0 ? [] : [stoppedWords(stopped)],
    deleted,
    left: previewsSide(before) === undefined ? [] : signedIn.flatMap((entry) => (entry.clientId === undefined || used.has(entry.clientId) || deleted.has(entry.clientId) ? [] : [{ clientId: entry.clientId, name: entry.name, apps: entry.apps }])),
    async apply(client, link) {
      const refused = await applyPreviewAddresses(client, addresses.changes);
      const kept: typeof deletes = [];

      for (const entry of deletes) if (!(await deletePreviewsRegistration(client, entry.objectId))) kept.push(entry);

      const off = new Set([...gone, ...untagged, ...deletes.flatMap((entry) => (kept.includes(entry) ? [] : [entry.clientId]))]);
      const stays = before.ci?.madePreviewRegistration;
      const cleared = withoutMade(link, off);
      // One that stays keeps its client ID, so a later run finds it again.
      const saved = cleared.ci !== undefined && cleared.ci.madePreviewRegistration === undefined && stays !== undefined && [...kept, ...unread].some((entry) => entry.clientId === stays) ? { ...cleared, ci: { ...cleared.ci, madePreviewRegistration: stays } } : cleared;

      return {
        link: saved,
        notices: [
          ...(stopped.length === 0 ? [] : [{ kind: "preview-sign-in-stopped" as const, message: `${stoppedWords(stopped)}.`, previews: stopped }]),
          ...[...refused, ...addresses.left].map(redirectUriLeft),
        ],
        kept: [...[...kept, ...unread].map(({ name, clientId }) => ({ name, clientId, why: "refused" as const })), ...untagged.map((clientId) => ({ name: clientId, clientId, why: "untagged" as const }))],
      };
    },
  };
}

/** What a destroy removes of the Previews' registrations: all of them, or with `only` those no App left signs in with. */
export async function previewsToDestroy(arm: ArmClient, link: Link, only: string | undefined): Promise<PreviewsToDestroy> {
  const after = only === undefined ? null : { ...link, apps: link.apps.filter((app) => app.name !== only) };
  const used = new Set(after === null ? [] : previewRegistrationsOf(after).map((entry) => entry.clientId));
  const made = madeForPreviews(link).filter((clientId) => !used.has(clientId));
  const production = productionRegistrations(link);
  const own = previewRegistrationsOf(link).flatMap((entry) => (entry.clientId === undefined || used.has(entry.clientId) || made.includes(entry.clientId) || production.has(entry.clientId) ? [] : [{ clientId: entry.clientId, apps: entry.apps }]));
  const brought = own.filter((entry, index) => own.findIndex((other) => other.clientId === entry.clientId) === index);
  const onProduction = previewsSide(link)?.previewRegistration === "shared" && previewRegistrationsOf(link).length > 0;
  const wildcard = wildcardByCi(link) && (brought.length > 0 || (onProduction && [...production.values()].some((entry) => !entry.made))) ? await environmentWildcard(arm, link.stages.production.environment ?? null) : null;

  const there = async () => readPreviews(arm, { projectId: link.projectId, groupId: (await linkedPreviewGroup(arm, link)).id }, link.apps.map((app) => app.name));

  return { made: made.map((clientId) => ({ clientId, name: clientId })), brought, wildcard, onProduction, there };
}

/** `link` without `app`, removed, nor the client ID of a registration of the Previews' that went with it. */
export function withoutApp(link: Link, app: string): Link {
  const after = { ...link, apps: link.apps.filter((entry) => entry.name !== app) };
  const used = new Set(previewRegistrationsOf(after).map((entry) => entry.clientId));

  return withoutMade(after, new Set(madeForPreviews(after).filter((clientId) => !used.has(clientId))));
}
