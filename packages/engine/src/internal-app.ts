// An App only the other Apps of its Environment can reach (`azine.json`'s
// `access` `internal`): a Container App whose ingress takes no requests from
// outside its Environment. What its Plan item says of it, how its write is
// told from a change made in the portal, and the addresses an App has.

import { fingerprintLast } from "./fingerprint.ts";
import { keyOf, packedOf, packedTag } from "./plan.ts";

import type { Json } from "./http/send.ts";
import type { Access } from "./login-plan.ts";
import type { Plan, PlanItem, Tags } from "./plan.ts";

/** Whether an App with this access has no public address: only its Environment's other Apps reach it. */
export function isInternal(access: Access | undefined): boolean {
  return access === "internal";
}

/** The Plan's reason for a Container App written only to open or close it to the outside; the item's `ingress` says which. */
export const ingressReason = "access changed";

/** The packed tag's part on a Container App azine last wrote with no public address. */
const internalMark = "int";

/** Whether azine last wrote the Container App with these tags with no public address. */
function writtenInternal(tags: Tags): boolean {
  return (packedOf(tags) ?? "").split(";").includes(internalMark);
}

/** A Container App's tags as its write sends them: the packed tag with the mark of one with no public address, or without it. */
function withInternalMark(tags: Tags, internal: boolean): Tags {
  const value = packedOf(tags);

  if (value === undefined) return tags;

  const parts = value.split(";").filter((part) => part !== internalMark);

  return { ...tags, [keyOf(tags, packedTag)]: fingerprintLast([...parts, ...(internal ? [internalMark] : [])]).join(";") };
}

/** What a deploy does to an App's public address: gives it one (`opens`) or takes it away (`closes`). */
export type IngressChange = NonNullable<PlanItem["ingress"]>;

/**
 * What the deploy changes of the App's public address, null when that is
 * as wanted. `external`: Azure's flag, undefined where Azure leaves it out
 * or the ingress is off. A difference azine's own tag says it didn't write
 * was made in the portal, a forced setting's reset, not a change of the
 * person's: null too.
 */
export function ingressChange(external: Json | undefined, tags: Tags, internal: boolean): IngressChange | null {
  if (external !== internal) return null;

  if (writtenInternal(tags) === internal) return null;

  return internal ? "closes" : "opens";
}

/** The item as its App's access has it: `internal`, and its packed tag's mark; any item but a Container App's as it is. */
export function withInternal(item: PlanItem, internal: boolean): PlanItem {
  if (item.kind !== "container-app" || item.action === "delete") return item;

  const { internal: _before, ...rest } = item;

  return { ...rest, ...(item.tags !== undefined && item.action !== "keep" && { tags: withInternalMark(item.tags, internal) }), ...(internal && { internal: true as const }) };
}

/**
 * The Plan with the Apps of `internal` (by name) given no public address,
 * and every other App one: a new App's access is answered once its Plan is
 * read.
 */
export function withInternalApps(plan: Plan, internal: ReadonlySet<string>): Plan {
  return { ...plan, items: plan.items.map((item) => withInternal(item, internal.has(item.app ?? plan.app))) };
}

/** Where an App is reached: its public URL, the address the Environment's other Apps call it at, and the host it has, or would have, in public. */
export type AppAddresses = { url: string | null; internalUrl: string | null; host: string | null };

/**
 * A Container App's addresses from its ingress as Azure gives it. The
 * Environment's other Apps call it by its name over plain HTTP (observed
 * 2026-11-16). One that takes no requests from outside has
 * `<app>.internal.<environment>.<region>.azurecontainerapps.io` as its
 * FQDN, its public one without the `internal` part
 * (https://learn.microsoft.com/en-us/azure/container-apps/connect-apps).
 */
export function containerAppAddresses(name: string, ingress: { fqdn?: string | null | undefined; external?: boolean | null | undefined } | null | undefined): AppAddresses {
  const fqdn = ingress?.fqdn ?? null;

  if (fqdn === null) return { url: null, internalUrl: null, host: null };

  const internalUrl = `http://${name}`;

  if (ingress?.external === false) return { url: null, internalUrl, host: fqdn.replace(/^([^.]+)\.internal\./i, "$1.") };

  return { url: `https://${fqdn}`, internalUrl, host: fqdn };
}
