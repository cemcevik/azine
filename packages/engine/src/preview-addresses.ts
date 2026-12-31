import { environmentWildcard } from "./ci-sign-in.ts";
import { whenRefused } from "./errors.ts";
import { callbackHost, callbackUri, domainOfHost, findRegistration, previewCallbackOf } from "./easy-auth.ts";
import { isRequestDenied } from "./graph/client.ts";
import { holdsName } from "./settled-names.ts";

import type { ArmClient } from "./arm/client.ts";
import type { GraphClient } from "./graph/client.ts";
import type { PreviewRow } from "./previews.ts";
import type { PreviewNames } from "./resource-names.ts";
import type { Target } from "./target.ts";

// A registration the Previews stop signing in with keeps no address of
// theirs: the Environment's wildcard and each Preview's callback come off
// it, in CI's Plan, and an App of production whose address only the
// wildcard covered gets its own. What azine can't tell it added, or can't
// change, stays and is named.

/** An App of the Project (`projectId`) as production runs it: its resource there, and its resource's name. */
export type ProductionApp = { app: string; projectId: string; target: Target; appId: string; resourceName: string };

/** A registration to take the Previews' addresses off. */
export type RegistrationToClear = {
  clientId: string;
  /** Its name until Graph gives it. */
  name: string;
  /** The Apps that sign in with it in production: each keeps an address of its own. */
  production: string[];
  /** The Apps whose Previews signed in with it until this run; none for one that is only checked. */
  previews: string[];
  /** Whether the Environment's wildcard there is azine's: the registration is azine's, or CI's setup put it there. */
  wildcardAdded: boolean;
};

/** What changes on one registration: the addresses taken off, and production's own put on where only the wildcard covered them. */
export type AddressChange = { registration: { name: string; clientId: string }; remove: string[]; add: string[] };

/** Addresses that stay on a registration: Graph refused the login, or azine can't tell that it added them. `own`: production's addresses it must hold once they are off. */
export type AddressesLeft = { registration: { name: string; clientId: string }; uris: string[]; own: string[]; why: "refused" | "unknown" };

export type PreviewAddressesPlan = { changes: AddressChange[]; left: AddressesLeft[] };

/** The first label of a callback's host, null for a URI that is no Easy Auth callback. */
function callbackHostLabel(uri: string): string | null {
  return /^https:\/\/([^./]+)[^/]*\/\.auth\/login\/aad\/callback$/.exec(uri)?.[1] ?? null;
}

/** An App's host in production, null without one, or where another Project's App has its name. */
async function hostOf(arm: ArmClient, app: ProductionApp): Promise<string | null> {
  const running = await app.target.status(arm, app.appId);

  return running === null || holdsName(app.projectId, running.tags) ? null : running.host;
}

/**
 * What comes off each of `registrations`. A Preview's callback is known by
 * the Previews there now (`previews`), or by its name for one that is gone
 * (`previewCallbackOf`); every other address stays. Azure is read only
 * where a registration holds a callback that isn't production's, and one
 * Graph won't let the login read is named only where its Previews move off
 * it in this run.
 */
export async function planPreviewAddresses(arm: ArmClient, graph: GraphClient, input: { registrations: RegistrationToClear[]; apps: ProductionApp[]; environment: string | null; names: PreviewNames; previews: () => Promise<PreviewRow[]> }): Promise<PreviewAddressesPlan> {
  const names = new Set(input.apps.map((app) => app.resourceName));
  const plan: PreviewAddressesPlan = { changes: [], left: [] };

  for (const entry of input.registrations) {
    const found = await whenRefused(findRegistration(graph, entry.clientId), undefined);

    if (found === null || (found === undefined && entry.previews.length === 0)) continue;

    const uris = found?.web?.redirectUris ?? [];

    const others = uris.some((uri) => {
      const label = callbackHostLabel(uri);

      return label !== null && !names.has(label);
    });

    if (found !== undefined && !others) continue;

    const [hosts, line, rows] = await Promise.all([Promise.all(input.apps.map(async (app) => ({ app: app.app, host: await hostOf(arm, app) }))), environmentWildcard(arm, input.environment), input.previews()]);
    const own = hosts.flatMap(({ app, host }) => (host !== null && entry.production.includes(app) ? [callbackUri(host)] : []));
    const living = rows.flatMap((row) => row.apps.flatMap((app) => (app.url === null ? [] : [{ app: app.name, uri: callbackUri(new URL(app.url).host) }])));
    const registration = { name: found?.displayName ?? entry.name, clientId: entry.clientId };

    if (found === undefined) {
      const there = [...(entry.wildcardAdded && line !== null ? [line] : []), ...(entry.wildcardAdded ? [] : living.flatMap(({ app, uri }) => (entry.previews.includes(app) ? [uri] : [])))];

      if (there.length > 0) plan.left.push({ registration, uris: there, own, why: "refused" });

      continue;
    }

    const served = hosts.flatMap(({ host }) => host ?? []);
    const lineDomain = line === null ? undefined : callbackHost(line)?.domain;
    const domains = new Set([...served.flatMap((host) => domainOfHost(host) ?? []), ...(lineDomain === undefined ? [] : [lineDomain])]);
    const leftovers = { domains, production: names, living: new Set<string>(), names: input.names };
    const kept = new Set(hosts.flatMap(({ host }) => (host === null ? [] : [callbackUri(host)])));
    const ofPreviews = uris.filter((uri) => !kept.has(uri) && (living.some((preview) => preview.uri === uri) || previewCallbackOf(uri, input.apps.map((app) => app.app), leftovers) !== null));
    const wildcard = line !== null && uris.includes(line) ? [line] : [];
    const remove = [...(entry.wildcardAdded ? wildcard : []), ...ofPreviews];

    if (remove.length > 0) plan.changes.push({ registration, remove, add: entry.wildcardAdded && wildcard.length > 0 ? own.filter((uri) => !uris.includes(uri)) : [] });

    if (!entry.wildcardAdded && wildcard.length > 0) plan.left.push({ registration, uris: wildcard, own, why: "unknown" });
  }

  return plan;
}

/** Makes the Plan's changes, each on the registration's addresses as they are now; returns those Graph refused the login. */
export async function applyPreviewAddresses(graph: GraphClient, changes: AddressChange[]): Promise<AddressesLeft[]> {
  const left: AddressesLeft[] = [];

  for (const { registration, remove, add } of changes) {
    try {
      const found = await findRegistration(graph, registration.clientId);

      if (found === null) continue;

      const before = found.web?.redirectUris ?? [];
      const after = [...before.filter((uri) => !remove.includes(uri)), ...add.filter((uri) => !before.includes(uri))];

      // Only redirectUris: the registration's other web settings stay as they are (a PATCH of that one property answers 204).
      if (after.join("\n") !== before.join("\n")) await graph.patch(`/v1.0/applications/${encodeURIComponent(found.id)}`, { web: { redirectUris: after } });
    } catch (error) {
      if (!(error instanceof Error) || !isRequestDenied(error)) throw error;

      left.push({ registration, uris: remove, own: add, why: "refused" });
    }
  }

  return left;
}

/** Notice `redirect-uri-left`: the Previews' addresses that stay on a registration, and what its owner runs to take them off. */
export type RedirectUriLeft = { kind: "redirect-uri-left"; message: string; registration: { name: string; clientId: string }; uris: string[]; command: string };

/**
 * The notice for addresses that stay. Its command sets the list again
 * without them and with production's own (`--web-redirect-uris` replaces
 * the whole list, and Graph refuses a duplicate).
 */
export function redirectUriLeft(entry: AddressesLeft): RedirectUriLeft {
  const { registration, uris, own } = entry;
  const { name, clientId } = registration;
  const rest = [...uris, ...own].map((uri) => `@ != '${uri}'`).join(" && ");
  const command = `az ad app update --id ${clientId} --web-redirect-uris $(az ad app show --id ${clientId} --query "web.redirectUris[?${rest}]" -o tsv)${own.map((uri) => ` "${uri}"`).join("")}`;
  const listed = uris.join(", ");

  const message =
    entry.why === "refused"
      ? `This login can't change the app registration ${name} (client ${clientId}), which keeps the Previews' redirect URIs: ${listed} · its owner can take them off: ${command}`
      : `The app registration ${name} (client ${clientId}) keeps ${listed}: azine can't tell who added it, and any App on the Environment can receive sign-ins through it · if nothing else needs it, its owner can take it off: ${command}`;

  return { kind: "redirect-uri-left", message, registration, uris, command };
}
