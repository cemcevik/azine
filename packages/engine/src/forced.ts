// Forced settings: values azine sets on every write of an App resource, with
// no `azine.json` field. Each Target keeps its own in one place, which both
// its write and its Plan read: the Plan compares them with the resource as
// its GET already has it, and a difference is a reset, a Plan row and a
// `drift[]` entry `"reset"` with `file: null`. Only azine's own entries are
// compared (its probes, its identity, its registry entry): ones added in the
// portal are left as they are and never reported.

import { z } from "zod";

import type { Drift, DriftValue } from "./drift.ts";
import type { LoginRead } from "./target.ts";
import type { LoginConfig } from "./easy-auth.ts";
import type { Json } from "./http/send.ts";

/** The forced settings by the name `drift[]` gives them. */
export const forcedFields = ["revisionMode", "ingressExternal", "targetPort", "transport", "probes", "identity", "registry", "easyAuth"] as const;

export type ForcedField = (typeof forcedFields)[number];

/** A forced setting Azure has otherwise than azine sets it: Azure's value and azine's, as the Plan row says them (`transport http2 → auto`); both null for one with no single value to show (its probes, its identity, its registry entry). */
export type ForcedReset = { field: ForcedField; azure: DriftValue; set: DriftValue };

/** A Plan item's reason when only forced settings reset write the resource: its rows name each. */
export const forcedResetReason = "changed in Azure, azine sets it";

/** The resets as the Plan item carries them: `drift[]` entries `"reset"`, `file` null, with azine's value for the row. */
export function resetEntries(resets: readonly ForcedReset[]): Drift[] {
  return resets.map((reset) => ({ field: reset.field, file: null, azure: reset.azure, action: "reset", set: reset.set }));
}

const jsonObject = z.record(z.string(), z.json());
const jsonArray = z.array(z.json());

/**
 * Whether `found` (a resource's properties as its GET has them) holds
 * every value `written` (what azine writes of them) sets: an object's keys
 * compared one by one, Azure's other keys (its defaults, a provider the
 * portal added) left out; an array or a value compared whole. Azure echoes
 * Easy Auth's config as written (observed on GET `authConfigs/current`
 * and GET `config/authsettingsV2`).
 */
function holdsWritten(written: Json, found: Json | undefined): boolean {
  const object = jsonObject.safeParse(written);

  if (object.success) {
    const there = jsonObject.safeParse(found);

    return there.success && Object.entries(object.data).every(([key, value]) => holdsWritten(value, there.data[key]));
  }

  if (jsonArray.safeParse(written).success) return JSON.stringify(written) === JSON.stringify(found);

  return written === found;
}

/** What an Easy Auth config says of the login it signs in with: whether it is on, and the registration's client ID. */
const signsIn = z.object({
  platform: z.object({ enabled: z.boolean().nullish() }).nullish(),
  identityProviders: z.object({ azureActiveDirectory: z.object({ registration: z.object({ clientId: z.string().nullish() }).nullish() }).nullish() }).nullish(),
});

/**
 * An App's Easy Auth config as its Plan reads it (`properties` as the GET has
 * them, null without one): the client ID it signs in with, null when it is
 * off (`platform.enabled` not true), and whether it
 * holds every value `written` (its Target's write) sets for a config.
 */
export function loginRead(properties: Json | null, written: (config: LoginConfig) => Json): LoginRead {
  const asWritten = (config: LoginConfig) => properties !== null && holdsWritten(written(config), properties);
  const read = signsIn.safeParse(properties);

  if (!read.success || read.data.platform?.enabled !== true) return { clientId: null, asWritten };

  return { clientId: read.data.identityProviders?.azureActiveDirectory?.registration?.clientId ?? null, asWritten };
}
