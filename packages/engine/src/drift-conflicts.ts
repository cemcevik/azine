// Conflicts settled on a person's machine: a field changed both in
// `azine.json` and in Azure is planned with the file's value until a person
// picks a side at their terminal, or `--prefer-file` / `--prefer-azure` picks
// one for every conflict. Pure, over the Plan the Targets made: each pick
// becomes a `drift[]` entry, `"taken"` (Azure's, written into `azine.json`
// and hashed in `h=`) or `"replaced"` (the file's, as planned). The dashboard
// settles its own the same way.

import { driftConflictReason, driftTakenReason, jobWithDrift, unitsOf } from "./drift.ts";
import { absentHash, fingerprintFields, isFingerprintKind } from "./fingerprint.ts";
import { fingerprintTagged, withFingerprint } from "./plan.ts";

import type { Drift, DriftConflict } from "./drift.ts";
import type { FingerprintField } from "./fingerprint.ts";
import type { Plan, PlanItem } from "./plan.ts";

/** Which value a conflict keeps: `azine.json`'s, or Azure's. */
export type ConflictSide = "file" | "azure";

/** One conflict of the Plan, with the App and resource it is on. */
export type PlanConflict = DriftConflict & { app: string; resource: string };

/** Every conflict the Plan holds, in its order: what a terminal asks, and DRIFT_CONFLICT names. */
export function conflictsOf(plan: Plan): PlanConflict[] {
  return plan.items.flatMap((item) => (item.conflicts ?? []).map((conflict) => ({ ...conflict, app: item.app ?? plan.app, resource: item.id })));
}

/** `item` with each of its conflicts settled by `pick`. */
function settledItem(item: PlanItem, plan: Plan, pick: (conflict: PlanConflict) => ConflictSide): PlanItem {
  const kind = isFingerprintKind(item.kind) ? item.kind : null;
  const { conflicts, ...rest } = item;

  if (kind === null || conflicts === undefined || conflicts.length === 0) return item;

  const picked = conflicts.map((conflict) => ({ conflict, side: pick({ ...conflict, app: item.app ?? plan.app, resource: item.id }) }));
  const entries = picked.map(({ conflict, side }): Drift => ({ field: conflict.field, file: conflict.file, azure: conflict.azure, action: side === "azure" ? "taken" : "replaced" }));
  const order: readonly string[] = unitsOf(kind).map((unit) => unit.field);
  // A forced setting's reset is no settled field: it keeps its place after them.
  const rank = (field: string) => (order.includes(field) ? order.indexOf(field) : order.length);
  const drift = [...(item.drift ?? []), ...entries].toSorted((one, other) => rank(one.field) - rank(other.field));
  const next: PlanItem = { ...rest, drift };
  const taken = picked.filter(({ side }) => side === "azure");

  if (taken.length === 0) return next;

  // The reason was the conflict alone: Azure's value taken, it reads as any value taken from Azure (its rows name each).
  if (item.reason === driftConflictReason) next.reason = driftTakenReason;

  // Azure's value taken: h= gets its hashes, and a job's write sends it (a command as Azure's container args hold it).
  const tagged = next.tags === undefined ? null : fingerprintTagged(next.tags, kind);

  if (next.tags !== undefined && tagged !== null) {
    const fields: readonly FingerprintField[] = fingerprintFields[kind];
    const hashes = [...tagged];

    for (const { conflict } of taken) {
      const members = unitsOf(kind).find((unit) => unit.field === conflict.field)?.members ?? [];

      members.forEach((member, at) => {
        hashes[fields.indexOf(member)] = conflict.azureHashes[at] ?? hashes[fields.indexOf(member)] ?? absentHash;
      });
    }

    next.tags = withFingerprint(next.tags, hashes);
  }

  if (kind === "job" && next.job !== undefined) {
    const args = taken.find(({ conflict }) => conflict.field === "command")?.conflict.args ?? [];

    const job = jobWithDrift(next.job, entries.filter((entry) => entry.action === "taken"), args);

    if (job !== undefined) next.job = job;
  }

  return next;
}

/**
 * The Plan with each conflict settled by `pick`: Azure's value taken (the
 * write sends it, `h=` holds its hash, `drift[]` says `"taken"`), or the
 * file's kept as planned (`"replaced"`). A Plan with none is returned as
 * it is.
 */
export function settleConflicts(plan: Plan, pick: (conflict: PlanConflict) => ConflictSide): Plan {
  if (!plan.items.some((item) => (item.conflicts ?? []).length > 0)) return plan;

  return { ...plan, items: plan.items.map((item) => settledItem(item, plan, pick)) };
}
