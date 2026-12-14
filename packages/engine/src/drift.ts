// The Drift decision: per fingerprinted field `azine.json` holds, the hash of its
// value (F), of Azure's (A) and the tag's (H, what azine last applied)
// say which side changed since, and the column (who deploys where) says
// what the deploy does about it. CPU and memory are one unit: the pair
// counts as changed on a side when either hash differs, and `drift[]`
// names it `cpuMemory`. Pure: each Target's Plan
// settles its App resource's fields with `settleDrift` over the GET it
// already makes, and the Plan item carries the entries.

import { z } from "zod";
import { absentHash, fingerprintFields, fingerprintOf, normalised, unreadableHash } from "./fingerprint.ts";
import type { AppSettings } from "./app-settings.ts";
import type { FingerprintField, FingerprintKind, FingerprintValues } from "./fingerprint.ts";
import { forcedFields } from "./forced.ts";
import type { JobPlan } from "./job-spec.ts";

/** Who deploys where, which picks the table's column: a person's machine on production, CI on production, a Preview (any caller). */
export type DriftColumn = "machine" | "ci" | "preview";

/** Which side changed a field since azine last applied it. */
export type DriftCase = "none" | "file" | "azure" | "conflict" | "same";

/** What a deploy did about a field that drifted, as `drift[]` names it. */
export const driftActions = ["taken", "kept", "replaced", "reset", "recreated"] as const;

/** One unit's hashes, a field's or the CPU and memory pair's, in its fields' order: `azine.json`'s, Azure's and the tag's. */
export type DriftHashes = { file: readonly string[]; azure: readonly string[]; tag: readonly string[] };

/**
 * The case of one unit. A field absent from `azine.json` is never
 * reported (`-` in F). A tag that knows nothing of it (`-` in H: it was
 * absent at the last apply) is an ordinary change of the file's. Azure's
 * unreadable value (`?`) never equals a hash, so it counts as changed in
 * Azure.
 */
export function driftCase(hashes: DriftHashes): DriftCase {
  const joined = (side: readonly string[]) => side.join(".");

  if (hashes.file.includes(absentHash)) return "none";

  if (hashes.tag.includes(absentHash) || hashes.tag.includes(unreadableHash)) return "file";

  const fileChanged = joined(hashes.file) !== joined(hashes.tag);
  const azureChanged = joined(hashes.azure) !== joined(hashes.tag);

  if (!azureChanged) return fileChanged ? "file" : "none";

  if (!fileChanged) return "azure";

  return joined(hashes.file) === joined(hashes.azure) ? "same" : "conflict";
}

/**
 * Whether `h=` knows nothing of a unit (`-` or `?` there) whose value
 * `azine.json` holds and Azure already runs: an ordinary file change
 * (`driftCase`) that no write would carry, since nothing differs, so `h=`
 * would keep `-` and a later portal change would be overwritten unseen.
 * Such a unit gets a tags-only write.
 */
export function unknownMatch(hashes: DriftHashes): boolean {
  const unknown = (hash: string) => hash === absentHash || hash === unreadableHash;

  if (hashes.file.some(unknown) || hashes.azure.some(unknown) || !hashes.tag.some(unknown)) return false;

  return hashes.file.join(".") === hashes.azure.join(".");
}

/**
 * What the deploy does with one unit: whose value it applies, which hash
 * `h=` gets (the file's, Azure's, or the tag's as it was), and the action
 * `drift[]` reports (null: nothing reported). `ask`: a conflict on a
 * person's machine, which the terminal settles; until then it applies
 * the file's value.
 */
export type DriftDecision = { case: DriftCase; value: "file" | "azure"; hash: "file" | "azure" | "tag"; action: "taken" | "kept" | "replaced" | null; ask: boolean };

/** The table's row for `hashes`, in `column`. */
export function driftDecision(hashes: DriftHashes, column: DriftColumn): DriftDecision {
  const found = driftCase(hashes);
  const plain = { case: found, value: "file", hash: "file", action: null, ask: false } as const;

  if (found === "azure") {
    // Azure's value can't be read, so it can't be kept or written to azine.json: the file's applies.
    if (hashes.azure.includes(unreadableHash)) return plain;

    return column === "machine" ? { ...plain, value: "azure", hash: "azure", action: "taken" } : { ...plain, value: "azure", hash: "tag", action: "kept" };
  }

  if (found === "conflict") {
    // Azure's value can't be read, so it can't be taken: the file's applies, nothing asked or reported, as when only Azure changed.
    if (hashes.azure.includes(unreadableHash)) return plain;

    return column === "machine" ? { ...plain, ask: true } : { ...plain, action: "replaced" };
  }

  return plain;
}

/** The fingerprinted fields as `drift[]` names them, CPU and memory as one: the ones the Drift decision settles. */
const settledFields = ["minReplicas", "maxReplicas", "cpuMemory", "maxInstances", "instanceMemory", "timeout", "retries", "parallelism", "schedule", "command"] as const satisfies readonly (Exclude<FingerprintField, "cpu" | "memory"> | "cpuMemory")[];

type SettledField = (typeof settledFields)[number];

/** The fields as `drift[]` names them: each fingerprinted field (CPU and memory as one), then each forced setting (forced.ts). */
export const driftFields = [...settledFields, ...forcedFields] as const;

/** A field as `drift[]` names it. */
export type DriftField = (typeof driftFields)[number];

/** CPU and memory as one value, either null when Azure's can't be read. */
export const sizeValue = z.object({ cpu: z.number().nullable(), memory: z.string().nullable() });

/** A value as `azine.json` types it: a number, a string, CPU and memory as a pair, a forced setting's flag (`ingressExternal`); null when Azure's can't be read, and `file` of a forced setting. */
const driftValue = z.union([z.number(), z.string(), z.boolean(), sizeValue, z.null()]);

export type DriftValue = z.infer<typeof driftValue>;

/** A unit `h=` learns by a tags-only write: its field, and the value `azine.json` and Azure already share. */
export const notedSchema = z.object({ field: z.enum(settledFields), value: driftValue });

export type Noted = z.infer<typeof notedSchema>;

/** One field that drifted on an App resource, as the Plan item carries it and `drift[]` reports it. */
export const driftSchema = z.object({
  field: z.enum(driftFields),
  file: driftValue,
  azure: driftValue,
  action: z.enum(driftActions),
  /** A reset's value as azine sets it, which the Plan row shows after the arrow; never in `drift[]`. */
  set: driftValue.exactOptional(),
});

export type Drift = z.infer<typeof driftSchema>;

/** A unit's hashes on one side (`side`, in `kind`'s field order): its members', `-` for one the side doesn't hold. */
export function unitHashes(kind: FingerprintKind, side: readonly string[], members: readonly FingerprintField[]): string[] {
  const fields: readonly FingerprintField[] = fingerprintFields[kind];

  return members.map((member) => side[fields.indexOf(member)] ?? absentHash);
}

/** One kind's units in field order: each field alone, CPU and memory together. */
export function unitsOf(kind: FingerprintKind): { field: SettledField; members: FingerprintField[] }[] {
  const fields: readonly FingerprintField[] = fingerprintFields[kind];
  const units: { field: SettledField; members: FingerprintField[] }[] = [];

  for (const field of fields) {
    if (field === "memory") continue;

    units.push(field === "cpu" ? { field: "cpuMemory", members: ["cpu", "memory"] } : { field, members: [field] });
  }

  return units;
}

/** Fields `azine.json` writes as numbers; the rest are text. */
const numeric = new Set<FingerprintField>(["minReplicas", "maxReplicas", "cpu", "maxInstances", "instanceMemory", "timeout", "retries", "parallelism"]);

/** A field's value normalised and typed as `azine.json` holds it; null when it can't be read. */
function typedValue(field: FingerprintField, value: FingerprintValues[FingerprintField]): number | string | null {
  const text = value === undefined ? null : normalised(field, value);

  if (text === null) return null;

  return numeric.has(field) ? Number(text) : text;
}

/** A unit's value as `drift[]` gives it. */
function unitValue(field: SettledField, values: FingerprintValues): DriftValue {
  if (field !== "cpuMemory") return typedValue(field, values[field]);

  return { cpu: z.number().nullable().catch(null).parse(typedValue("cpu", values.cpu)), memory: z.string().nullable().catch(null).parse(typedValue("memory", values.memory)) };
}

/**
 * A conflict on a person's machine, which their terminal settles, or
 * `--prefer-file` / `--prefer-azure` (`settleConflicts`): the unit, both
 * values as `drift[]` types them, the hashes `h=` takes for its members
 * should Azure's win, and for a job's command the container's `args` as
 * Azure holds them, which a write taking Azure's sends back as they are.
 * Until settled, the file's value and hash apply.
 */
export const driftConflictSchema = z.object({
  field: z.enum(driftFields),
  file: driftValue,
  azure: driftValue,
  azureHashes: z.array(z.string()),
  args: z.array(z.string()).exactOptional(),
});

export type DriftConflict = z.infer<typeof driftConflictSchema>;

/** What `settleDrift` gives for one App resource. */
export type DriftSettled = {
  /** The fields whose value the deploy applies from Azure, as Azure holds them; the rest are `azine.json`'s. */
  azure: FingerprintField[];
  /** What `h=` holds after the write, in the kind's field order. */
  hashes: string[];
  /** The fields that drifted, in the kind's order. */
  drift: Drift[];
  /** The units whose conflict a person's terminal settles: until settled, the file's value and hash apply. */
  conflicts: DriftConflict[];
  /** The units `h=` doesn't know (`-` or `?` there) whose value `azine.json` and Azure already share, with that value: a tags-only write gives `h=` their hash. */
  noted: Noted[];
  /** Whether a unit changed alike on both sides: `h=` moves to that value, nothing reported (the table's last row). */
  same: boolean;
};

/**
 * Each unit of an App resource of `kind` settled in `column`, from
 * `azine.json`'s values (`file`, as the Stage applies them), Azure's
 * (`azure`, from its GET) and the tag's hashes (`tag`, `h=`).
 */
export async function settleDrift(kind: FingerprintKind, values: { file: FingerprintValues; azure: FingerprintValues; tag: readonly string[] }, column: DriftColumn): Promise<DriftSettled> {
  const fields: readonly FingerprintField[] = fingerprintFields[kind];
  const [file, azure] = await Promise.all([fingerprintOf(kind, values.file), fingerprintOf(kind, values.azure)]);
  const at = (side: readonly string[], members: FingerprintField[]) => unitHashes(kind, side, members);
  const settled: DriftSettled = { azure: [], hashes: [...file], drift: [], conflicts: [], noted: [], same: false };

  for (const unit of unitsOf(kind)) {
    const decision = driftDecision({ file: at(file, unit.members), azure: at(azure, unit.members), tag: at(values.tag, unit.members) }, column);
    const hashes = decision.hash === "azure" ? azure : decision.hash === "tag" ? values.tag : file;

    for (const member of unit.members) settled.hashes[fields.indexOf(member)] = hashes[fields.indexOf(member)] ?? absentHash;

    if (decision.value === "azure") settled.azure.push(...unit.members);

    if (decision.ask) settled.conflicts.push({ field: unit.field, file: unitValue(unit.field, values.file), azure: unitValue(unit.field, values.azure), azureHashes: at(azure, unit.members) });

    if (decision.case === "same") settled.same = true;

    if (unknownMatch({ file: at(file, unit.members), azure: at(azure, unit.members), tag: at(values.tag, unit.members) })) settled.noted.push({ field: unit.field, value: unitValue(unit.field, values.file) });

    if (decision.action !== null) settled.drift.push({ field: unit.field, file: unitValue(unit.field, values.file), azure: unitValue(unit.field, values.azure), action: decision.action });
  }

  return settled;
}

/** The entries whose value the deploy applies from Azure: taken or kept. */
function fromAzure(drift: readonly Drift[] | undefined): Drift[] {
  return (drift ?? []).filter((entry) => entry.action === "taken" || entry.action === "kept");
}

/** The count fields a Container App's or Function App's settings take from Azure. */
const settingsCounts = ["minReplicas", "maxReplicas", "maxInstances", "instanceMemory"] as const;

/** The count fields a job's Plan takes from Azure. */
const jobCounts = ["timeout", "retries", "parallelism"] as const;

/**
 * Sets on `next` what an entry applied from Azure sets of the fields both
 * settings and a job hold: Azure's CPU and memory for `cpuMemory`, Azure's
 * number for one of `counts`. False for any other entry, which the caller
 * applies itself.
 */
function setSizeOrCount<F extends string>(next: { cpu?: number; memory?: string } & Partial<Record<F, number>>, entry: Drift, counts: readonly F[]): boolean {
  const size = sizeValue.safeParse(entry.azure);
  const count = z.number().safeParse(entry.azure);
  const field = counts.find((name) => name === entry.field);

  if (entry.field === "cpuMemory" && size.success) {
    if (size.data.cpu !== null) next.cpu = size.data.cpu;

    if (size.data.memory !== null) next.memory = size.data.memory;

    return true;
  }

  if (!count.success || field === undefined) return false;

  Object.assign(next, { [field]: count.data });

  return true;
}

/** The values `drift` applies from Azure set on `settings`: what the deploy writes and hashes. */
export function settingsWithDrift(settings: AppSettings | undefined, drift: readonly Drift[] | undefined): AppSettings | undefined {
  const applied = fromAzure(drift);

  if (settings === undefined || applied.length === 0) return settings;

  const next: AppSettings = { ...settings };

  for (const entry of applied) setSizeOrCount(next, entry, settingsCounts);

  return next;
}

/** A job's Plan with the values `drift` applies from Azure; a command applied from Azure keeps the container's `args` as Azure has them (`azureArgs`). */
export function jobWithDrift(job: JobPlan | undefined, drift: readonly Drift[] | undefined, azureArgs: readonly string[]): JobPlan | undefined {
  const applied = fromAzure(drift);

  if (job === undefined || applied.length === 0) return job;

  const next: JobPlan = { ...job };

  for (const entry of applied) {
    const text = z.string().safeParse(entry.azure);

    if (setSizeOrCount(next, entry, jobCounts)) continue;

    if (text.success && entry.field === "schedule") {
      next.schedule = text.data;
    } else if (entry.field === "command") {
      next.args = [...azureArgs];
    }
  }

  return next;
}

/** `hashes` (of the values a write applies) with each kept unit's as the tag (`tag`) has it: a kept value leaves `h=` unchanged (the table's CI and Preview columns). */
export function driftHashes(kind: FingerprintKind, hashes: readonly string[], tag: readonly string[] | null, drift: readonly Drift[] | undefined): string[] {
  const fields: readonly FingerprintField[] = fingerprintFields[kind];
  const kept = new Set<string>((drift ?? []).filter((entry) => entry.action === "kept").flatMap((entry) => (entry.field === "cpuMemory" ? ["cpu", "memory"] : [entry.field])));

  return hashes.map((hash, at) => {
    const field = fields[at];

    return tag !== null && field !== undefined && kept.has(field) ? (tag[at] ?? hash) : hash;
  });
}

/** A Plan item's reason when only drift writes the resource, a value taken from Azure or a conflict settled: its rows name each. */
export const driftTakenReason = "changed in Azure";

/** A Plan item's reason when only a conflict a person's terminal settles writes the resource: the question names it, and settled it reads `driftTakenReason`. */
export const driftConflictReason = "changed in azine.json and in Azure";

/** A Plan item's reason when only a value changed alike on both sides writes the resource, for `h=` (the table's last row). */
export const driftSameReason = "changed alike in azine.json and in Azure";

/**
 * A Plan item's reason when only `h=` learning values both sides already
 * share writes the resource, by a tags-only write. The item's `noted`
 * names the values; a front end says
 * each before it: `instance memory 2048 MB · already in Azure, noted in
 * azine's tag`.
 */
export const driftNotedReason = "already in Azure, noted in azine's tag";

/** Whether a Plan item's reason is a tags-only write's, which sends the item's packed tag alone through ARM's tags endpoint instead of the resource's write. */
export function isNotedReason(reason: string | undefined): boolean {
  return reason === driftNotedReason;
}
