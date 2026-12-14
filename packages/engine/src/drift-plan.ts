// A Target's Plan over its App resource's drift: the Container App's, job's
// and Function App's Plans each settle their resource's drift from the GET
// they already make, its body and its tag's `h=` read here alike. Apart from
// drift.ts, which plan.ts imports for the Plan item's schemas, so that
// reading the tag here needs no import back.

import { z } from "zod";
import { driftConflictReason, driftNotedReason, driftSameReason, driftTakenReason, jobWithDrift, settingsWithDrift, settleDrift } from "./drift.ts";
import { appliedValues, azineContainer, azureResource, azureValues } from "./fingerprint.ts";
import { fingerprintTagged } from "./plan.ts";

import type { AppSettings } from "./app-settings.ts";
import type { Drift, DriftColumn, DriftConflict, Noted } from "./drift.ts";
import type { FingerprintKind } from "./fingerprint.ts";
import type { JobPlan } from "./job-spec.ts";
import type { Tags } from "./plan.ts";

/**
 * What a Target's Plan writes once its App resource's drift is settled:
 * the job its write sends (Azure's values where they apply, the file's
 * for a conflict not settled yet), the settings and job it compares with
 * Azure's to find what else changed (Azure's values for a conflict too,
 * so the change the question settles isn't one of the file's), the
 * entries, the conflicts, and the reason drift alone writes the resource
 * (`h=` gets a new hash), if it does.
 */
type DriftPlanned = { settings: AppSettings | undefined; job: JobPlan | undefined; compared: JobPlan | undefined; drift: Drift[]; conflicts: DriftConflict[]; noted: Noted[]; reason: string | undefined };

/** Where a Target's Plan settles drift: the column, and `azine.json`'s values as the Stage applies them. */
type DriftPlace = { drift?: DriftColumn | undefined; settings?: AppSettings | undefined; job?: JobPlan | undefined };

/**
 * The drift of an App resource as Azure has it (`resource`, its GET body),
 * settled in `where.drift`'s column against its tag's `h=`; null when the
 * deploy settles none (no column given, or no `h=`: nothing known, so
 * `azine.json` applies alone).
 */
export async function planDrift(kind: FingerprintKind, resource: { tags?: Tags | null | undefined }, where: DriftPlace, app: string): Promise<DriftPlanned | null> {
  const tag = fingerprintTagged(resource.tags ?? {}, kind);

  if (where.drift === undefined || tag === null) return null;

  const read = azureResource.parse(resource);
  const settled = await settleDrift(kind, { file: appliedValues(kind, where), azure: azureValues(kind, read, app), tag }, where.drift);
  const args = z.array(z.string()).catch([]).parse(azineContainer(read, app)?.args ?? []);

  const conflicts = settled.conflicts.map((conflict): DriftConflict => (conflict.field === "command" ? { ...conflict, args } : conflict));
  // Each conflict as though Azure's were taken: what the rest of the Plan compares with Azure's.
  const asAzure = [...settled.drift, ...conflicts.map((conflict): Drift => ({ field: conflict.field, file: conflict.file, azure: conflict.azure, action: "taken" }))];
  const reason = settled.drift.some((entry) => entry.action === "taken") ? driftTakenReason : conflicts.length > 0 ? driftConflictReason : settled.same ? driftSameReason : settled.noted.length > 0 ? driftNotedReason : undefined;

  return { settings: settingsWithDrift(where.settings, asAzure), job: jobWithDrift(where.job, settled.drift, args), compared: jobWithDrift(where.job, asAzure, args), drift: settled.drift, conflicts, noted: settled.noted, reason };
}
