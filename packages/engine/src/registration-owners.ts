import { z } from "zod";

import { AzineError } from "./errors.ts";
import { isRequestDenied } from "./graph/client.ts";

import type { EngineDeps } from "./deps.ts";
import type { GraphClient } from "./graph/client.ts";
import type { Tenant } from "./login-plan.ts";

// A registration someone else made, brought to azine: azine writes to it only
// once the login owns it and its enterprise app, since owning the application
// alone doesn't let the login change who may sign in. Ownership takes minutes
// to apply, and Graph may answer 403 while a write lands: writes to a brought
// registration are retried for up to 5 minutes, each 403 followed by a read
// that shows whether it landed.

/** What the login must own and doesn't: the registration (the application), its enterprise app (the service principal). */
export type MissingOwnership = "registration" | "enterprise-app";

/** An owner as an owners list gives it: a directoryObject, of which azine compares only the `id` (Learn, "List owners of an application", read 2026-11-20: a caller that may not read users still gets each owner's `id`). */
const owner = z.object({ id: z.string() });

/** A service principal by its client ID, as the owners check reads it. */
const principal = z.object({ id: z.string() });

/**
 * What the login with object ID `objectId` doesn't own of the registration
 * `clientId`: the registration (`GET /applications(appId='…')/owners`),
 * its enterprise app (`GET /servicePrincipals(appId='…')/owners`; Learn,
 * "List owners of a servicePrincipal", read 2026-11-20). Both lists may be
 * read by a member with default rights (the same pages). A registration
 * with no enterprise app misses it; azine never makes one for a
 * registration it didn't make.
 */
export async function missingOwnership(graph: GraphClient, clientId: string, objectId: string): Promise<MissingOwnership[]> {
  const id = encodeURIComponent(clientId);

  const [ofRegistration, enterpriseApp] = await Promise.all([
    graph.list(`/v1.0/applications(appId='${id}')/owners?$select=id`, owner),
    graph.get(`/v1.0/servicePrincipals(appId='${id}')?$select=id`, principal),
  ]);

  const ofEnterpriseApp = enterpriseApp === null ? [] : await graph.list(`/v1.0/servicePrincipals(appId='${id}')/owners?$select=id`, owner);
  const owns = (owners: { id: string }[]) => objectId !== "" && owners.some((entry) => entry.id.toLowerCase() === objectId.toLowerCase());

  return [...(owns(ofRegistration) ? [] : ["registration" as const]), ...(owns(ofEnterpriseApp) ? [] : ["enterprise-app" as const])];
}

/** One App using the registration, for the request's `Redirect URI` line: its callback, or null while its address isn't known yet (a new Environment, a new Function App). */
type RequestedRedirect = { app: string; uri: string | null };

/** What APP_REGISTRATION_NOT_OWNER asks the platform team for. */
export type OwnershipRequest = { registration: { name: string; clientId: string }; tenant: Tenant; who: string; missing: MissingOwnership[]; redirects: RequestedRedirect[] };

/** The ownership request's label column: its longest label, `App registration`, and two spaces. */
const fieldWidth = 18;

/**
 * The request as its fields, one per line, so a person copies them as
 * they are: fields, no prose. `Owner needed` names only what is missing;
 * one `Redirect URI` per App using the registration, an unknown one said
 * so.
 */
function requestFields(request: OwnershipRequest): string[] {
  const field = (label: string, value: string) => `${label.padEnd(fieldWidth)}${value}`;
  const what = request.missing.length === 1 ? (request.missing[0] === "registration" ? "of the registration" : "of its enterprise app") : "of the registration and of its enterprise app";

  return [
    field("App registration", request.registration.name),
    field("Client ID", request.registration.clientId),
    field("Tenant", `${request.tenant.name} (${request.tenant.id})`),
    field("Owner needed", `${request.who}  ${what}`),
    ...request.redirects.map((entry) => field("Redirect URI", entry.uri ?? `${entry.app}'s, added by azine once you own the registration`)),
    field("ID tokens", "on"),
    field("Then", "run the deploy again; ownership can take a few minutes to apply"),
  ];
}

/** APP_REGISTRATION_NOT_OWNER: `details.message` is the request to send, as its fields. */
export function notOwner(request: OwnershipRequest): AzineError {
  return new AzineError("APP_REGISTRATION_NOT_OWNER", "You don't own this app registration yet", {
    next: { kind: "registration-owner-request" },
    details: { clientId: request.registration.clientId, missing: request.missing, message: requestFields(request).join("\n") },
  });
}

/** How long azine waits for Graph to let an owner write. */
const ownershipWaitMs = 5 * 60_000;

/** How long between two tries while it waits. */
const ownershipPollMs = 10_000;

/** What a wait for Entra needs from the engine's dependencies. */
export type OwnershipWait = Pick<EngineDeps, "clock" | "logger">;

/**
 * A write to a brought registration or its enterprise app (brought ones
 * only): a 403 (`Authorization_RequestDenied`) is followed by `landed`, a read, since the write may have landed though Graph
 * refused it; not landed, it is tried again every 10 seconds for up to 5
 * minutes, logged as `entra.waiting` (the checklist's `Waiting for Entra`
 * row) and `entra.landed` once it is done. Still refused: `stuck`,
 * APP_REGISTRATION_NOT_OWNER.
 */
export async function whileOwnershipApplies(wait: OwnershipWait, write: () => Promise<void>, landed: () => Promise<boolean>, stuck: () => Promise<AzineError>): Promise<void> {
  const start = wait.clock.now();
  let waiting = false;

  for (;;) {
    try {
      await write();

      break;
    } catch (error) {
      if (!(error instanceof Error) || !isRequestDenied(error)) throw error;

      if (await landed()) break;

      if (wait.clock.now() - start >= ownershipWaitMs) throw await stuck();

      if (!waiting) wait.logger.log("info", "entra.waiting", { since: new Date(start).toISOString() });

      waiting = true;
      await wait.clock.sleep(ownershipPollMs);
    }
  }

  if (waiting) wait.logger.log("info", "entra.landed", {});
}
