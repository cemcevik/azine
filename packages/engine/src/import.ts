import { z } from "zod";

import { nameOf } from "./arm/resources.ts";
import { AzineError } from "./errors.ts";
import { abacMode } from "./registry-access.ts";

import type { ArmClient } from "./arm/client.ts";
import type { Registry } from "./arm/resources.ts";
import type { PlanItem } from "./plan.ts";
import type { Json } from "./http/send.ts";
import type { Stage } from "./stage.ts";

// Import: a private registry's data plane can't be reached from outside
// its network, so images reach it by Azure copying them from its staging
// registry, by digest; production overwrites a tag already there, a
// Preview never does (`importModeFor`).

/** The api-version azine imports with: the registry's own (observed working with it). */
export const importApiVersion = "2023-07-01";

/** Azure's registry names: 5 to 50 letters and digits. */
const maxRegistryName = 50;

/** The suffix of a private registry's staging registry's name. */
const stagingSuffix = "stg";

/** The staging registry paired with a private registry: `<private>stg`, the private name cut so the whole fits Azure's 50 characters. */
export function stagingRegistryName(privateRegistry: string): string {
  return `${privateRegistry.slice(0, maxRegistryName - stagingSuffix.length)}${stagingSuffix}`;
}

/** Whether a registry is private: its public network access is off, so only its private endpoints reach its data plane. */
export function isPrivateRegistry(found: Pick<Registry, "properties">): boolean {
  return found.properties?.publicNetworkAccess?.toLowerCase() === "disabled";
}

/**
 * A new registry starts in ABAC mode: repository roles alone give pulls,
 * pushes and deletes there. An existing one's PUT leaves the field out,
 * which keeps whichever mode it is in.
 */
function modeOf(item: Pick<PlanItem, "action">): { roleAssignmentMode?: string } {
  return item.action === "create" ? { roleAssignmentMode: abacMode } : {};
}

/**
 * A registry's body: Basic with the admin user off; a private one Premium
 * with public access off from its creation (nothing pulls from it yet),
 * trusted Azure services let through (import needs it) and the admin user
 * off.
 */
export function registryBody(item: Pick<PlanItem, "location" | "tags" | "private" | "action">): Json {
  const at = { location: item.location ?? null, tags: item.tags ?? {} };

  if (item.private !== true) return { ...at, sku: { name: "Basic" }, properties: { adminUserEnabled: false, ...modeOf(item) } };

  return { ...at, sku: { name: "Premium" }, properties: { adminUserEnabled: false, publicNetworkAccess: "Disabled", networkRuleBypassOptions: "AzureServices", ...modeOf(item) } };
}

/** A staging registry's body: Basic, the admin user and anonymous pulls off. */
export function stagingBody(item: Pick<PlanItem, "location" | "tags" | "action">): Json {
  return { location: item.location ?? null, tags: item.tags ?? {}, sku: { name: "Basic" }, properties: { adminUserEnabled: false, anonymousPullEnabled: false, ...modeOf(item) } };
}

/** The ID a private registry's staging registry has: beside it in its group, named from it. Lowercase, for comparing. */
export function stagingRegistryId(privateRegistry: Pick<Registry, "id" | "name">): string {
  return privateRegistry.id.replace(/[^/]+$/, stagingRegistryName(privateRegistry.name)).toLowerCase();
}

/**
 * The private registry, among `registries`, that `candidate` is the staging
 * registry of; null when it is none's. A staging registry only passes
 * images through, so it is never an App's registry.
 */
export function stagedFor<T extends Pick<Registry, "id" | "name" | "properties">>(registries: readonly T[], candidate: Pick<Registry, "id">): T | null {
  const id = candidate.id.toLowerCase();
  const name = nameOf(id);

  const hex = name.slice(-8);
  // Beside it as `<private>stg`, or in a Project's own group as `<private>stg<8 hex of that group's ID>` (when the login may not make registries beside it).
  const pairs = (entry: T) => stagingRegistryId(entry) === id || (/^[0-9a-f]{8}$/.test(hex) && name === ownStagingRegistryName(entry.name.toLowerCase(), hex));

  return registries.find((entry) => isPrivateRegistry(entry) && pairs(entry)) ?? null;
}

/** A staging registry in a Project's own group: `<private>stg<8 hex of the group's ID>`, the private name cut so the whole fits Azure's 50 characters. */
export function ownStagingRegistryName(privateRegistry: string, hex: string): string {
  const suffix = `${stagingSuffix}${hex}`;

  return `${privateRegistry.slice(0, maxRegistryName - suffix.length)}${suffix}`;
}

/** What an import copies: the image in the staging registry by digest, and the tag it gets in the private registry. */
export type ImportedImage = { repository: string; digest: string; tag: string };

/** How an import ended: copied, or the tag was there already (a Preview's import, which never overwrites a tag). */
export type ImportOutcome = "copied" | "already-there";

/** Whether an import overwrites a tag already there (`Force`) or keeps it (`NoForce`). */
export type ImportMode = "Force" | "NoForce";

/**
 * Production overwrites a tag already in the private registry; a Preview
 * keeps it. The Previews' CI holds Data Importer on the private registry,
 * and import is a control-plane action in both registry modes, so a pull
 * request can import
 * an image under the tag production's next deploy imports. Kept, that tag
 * would run by tag alone; overwritten, production runs the digest it
 * staged.
 */
export function importModeFor(stage: Stage): ImportMode {
  return stage.kind === "production" ? "Force" : "NoForce";
}

/** Azure's code and status as an ARM refusal carries them in its details. */
const refusalDetails = z.object({ azureCode: z.string(), status: z.number().optional() });

/**
 * Imports `image` from the staging registry into the private one by
 * digest, under its tag, and waits for Azure to finish: `POST
 * …/importImage` answers `202` with `Location`, polled to `200`
 * (observed). With `Force` a tag already there is overwritten (Learn, `az
 * acr import --force`: "Overwrite the existing tag of the image to be
 * imported", read 2026-12-05). With `NoForce` it fails the poll with `409
 * Conflict` ("Tag … already exists in target registry", observed),
 * which counts as already there. Any other failure is Azure's refusal as
 * the ARM client maps it, `AZURE_OPERATION_FAILED` with Azure's code for a
 * failed import.
 */
export async function importImage(arm: ArmClient, registries: { privateId: string; stagingId: string }, image: ImportedImage, mode: ImportMode): Promise<ImportOutcome> {
  const body = {
    source: { resourceId: registries.stagingId, sourceImage: `${image.repository}@${image.digest}` },
    targetTags: [`${image.repository}:${image.tag}`],
    mode,
  };

  return arm.post(`${registries.privateId}/importImage`, importApiVersion, body, z.unknown()).then(
    (): ImportOutcome => "copied",
    (error: Error) => {
      const refused = error instanceof AzineError ? refusalDetails.safeParse(error.details) : null;

      if (refused?.success === true && refused.data.azureCode === "Conflict" && /already exists/i.test(error.message)) return "already-there";

      throw error;
    },
  );
}
