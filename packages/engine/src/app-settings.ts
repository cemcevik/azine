// An App's sizing settings: optional fields of an `azine.json` entry, each
// the Target it runs on takes. A field nobody wrote leaves Azure's value
// alone on every deploy; a field written is set on every write of the App.
// `azine app set` and the planned dashboard change them through
// `setAppSettings`, and read them with `readAppSettings`, which gives
// azine.json's value and Azure's side by side per field (the
// dashboard's Drift offers either one).
// Nothing here knows a Target's service: each Target's `sizing` reads and
// writes its own fields.

import { appObject } from "./app-object.ts";
import { memoryGi, memoryText, sameMemory } from "./container-apps-settings.ts";
import { driftCase, unitHashes, unitsOf } from "./drift.ts";
import { AzineError } from "./errors.ts";
import { absentHash, appliedValues, fingerprintFields, fingerprintOf } from "./fingerprint.ts";
import { fingerprintTagged } from "./plan.ts";
import { targetNamed, targetNames } from "./target.ts";

import type { ArmClient } from "./arm/client.ts";
import type { CloudProfile } from "./cloud.ts";
import type { EngineDeps } from "./deps.ts";
import type { DriftCase } from "./drift.ts";
import type { DeployedApp } from "./env-apply.ts";
import type { FingerprintField } from "./fingerprint.ts";
import type { JobSettingName } from "./job-settings.ts";
import type { NextStep } from "./next-step.ts";
import type { Tags } from "./plan.ts";
import type { Target } from "./target.ts";
import type { TargetName } from "./target-names.ts";

/** Every sizing field, in `azine.json`'s key order: a Container App's, then a Function App's. */
export const appSettingNames = ["minReplicas", "maxReplicas", "cpu", "memory", "maxInstances", "instanceMemory"] as const;

export type AppSettingName = (typeof appSettingNames)[number];

/**
 * An App's sizing, each field absent unless someone wrote it: a Container
 * App's replicas, its container's CPU (cores) and memory (`<n>Gi`); a
 * Function App's instances and instance memory (MB).
 */
export type AppSettings = {
  minReplicas?: number;
  maxReplicas?: number;
  cpu?: number;
  memory?: string;
  maxInstances?: number;
  instanceMemory?: number;
};

/** A field's value as `azine.json` and Azure hold it. */
export type SettingValue = number | string;

/** One field as `readAppSettings` gives it: `azine.json`'s value (null: absent, so a deploy keeps Azure's) and Azure's (null: Azure has none, or the App isn't deployed). */
export type SettingPair = { azine: SettingValue | null; azure: SettingValue | null };

/**
 * Which side changed a field since azine last applied it (its `h=`): none,
 * `azine.json`, Azure, or both to different values: the planned
 * dashboard's input to offer "take Azure's or overwrite".
 */
export type SettingChanged = "none" | "file" | "azure" | "both";

/** One field as `readAppSettings` gives it: the pair, and which side changed it. */
export type SettingRead = SettingPair & { changed: SettingChanged };

/** What `readAppSettings` gives: whether the App exists in Azure, and each field its Target takes, `azine.json`'s value beside Azure's and which side changed it. */
export type AppSettingsRead = { deployed: boolean; fields: Partial<Record<AppSettingName, SettingRead>> };

/** Where a setting was written: `app set`'s flags, or `azine.json`. Each names a field its own way. */
export type SettingsSource = "flags" | "azine.json";

/**
 * A setting as `source` names it, an App's or a job's: its key in
 * `azine.json` (`minReplicas`), and that key in kebab-case as a flag
 * (`--min-replicas`).
 */
export function settingLabel(name: AppSettingName | JobSettingName, source: SettingsSource): string {
  return source === "flags" ? `--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}` : name;
}

/**
 * A Container App's replicas per revision: 0–1000 at least, 1–1000 at most
 * (Learn, "Scaling in Azure Container Apps", Scale definition; ms.date
 * 2026-05-19, read 2026-11-23).
 */
const replicaRange = { minReplicas: { min: 0, max: 1000 }, maxReplicas: { min: 1, max: 1000 } } as const;

/** A Function App's instances, 1–1000, and the instance memories Flex Consumption offers. */
const instanceRange = { min: 1, max: 1000 } as const;
const instanceMemories = [512, 2048, 4096] as const;

/**
 * The CPU and memory pairs the Consumption plan takes for a Container App:
 * 0.25 to 4 cores in steps of 0.25, memory twice the CPU in Gi (Learn,
 * "Containers in Azure Container Apps", vCPU and memory allocation
 * requirements; ms.date 2025-05-15, updated 2026-03-25, read 2026-11-23).
 * The same page: an App in a Consumption-only Environment takes up to 2
 * cores and 4Gi, which Azure refuses itself; azine's Environments have
 * workload profiles.
 */
const consumptionPairs: readonly { cpu: number; memory: string }[] = Array.from({ length: 16 }, (_unused, index) => {
  const cpu = (index + 1) / 4;

  return { cpu, memory: memoryText(cpu * 2) };
});

/** The pairs as a hint lists them: `0.25 0.5Gi, 0.5 1Gi, …`. */
const pairsListed = consumptionPairs.map((pair) => `${pair.cpu} ${pair.memory}`).join(", ");

/** Why the settings aren't ones azine writes, with the hint that fixes it; null when they are. */
export type SettingsProblem = { problem: string; hint: string };

/**
 * Why a container's CPU and memory aren't a pair azine writes, as `label`
 * names the two fields, for a `resource` (`Container App`, `Container Apps
 * job`): one without the other, a memory that isn't `<n>Gi`, or a pair off
 * the Consumption list (`consumptionPairs`).
 * Null when they are, or neither is given. A Container App's sizing and a
 * job's share it.
 */
export function cpuMemoryProblem(settings: { cpu?: number | undefined; memory?: string | undefined }, label: (name: "cpu" | "memory") => string, resource: string): SettingsProblem | null {
  const { cpu, memory } = settings;

  if ((cpu === undefined) !== (memory === undefined)) {
    return {
      problem: `${label(cpu === undefined ? "memory" : "cpu")} goes with ${label(cpu === undefined ? "cpu" : "memory")}: a ${resource}'s CPU and memory are set together, as one of the pairs Container Apps takes`,
      hint: `give both, memory twice the CPU: ${pairsListed}`,
    };
  }

  if (cpu === undefined || memory === undefined) return null;

  const gi = memoryGi(memory);

  if (gi === null) return { problem: `${label("memory")} takes a size in Gi, like 1Gi or 0.5Gi, not ${memory}`, hint: `give ${label("cpu")} and ${label("memory")} as one of these pairs: ${pairsListed}` };

  if (!consumptionPairs.some((pair) => pair.cpu === cpu && sameMemory(pair.memory, memory))) {
    return { problem: `${label("cpu")} ${cpu} with ${label("memory")} ${memory} isn't a pair Container Apps takes`, hint: `give one of these pairs, memory twice the CPU: ${pairsListed}` };
  }

  return null;
}

/** Whether `value` is a whole number from `min` to `max`. */
function inRange(value: number, range: { min: number; max: number }): boolean {
  return Number.isInteger(value) && value >= range.min && value <= range.max;
}

/** The fields a Target takes, by its name. */
function settingFieldsOf(target: TargetName): readonly AppSettingName[] {
  return targetNamed(target).settingFields;
}

/** How a Target's fields are written, as a hint names them: `--min-replicas, --max-replicas, --cpu with --memory`. */
export function fieldsListed(target: TargetName, source: SettingsSource): string {
  const fields = settingFieldsOf(target);
  const paired = fields.includes("cpu") && fields.includes("memory");
  const names = fields.filter((name) => !(paired && name === "memory")).map((name) => (paired && name === "cpu" ? `${settingLabel("cpu", source)} with ${settingLabel("memory", source)}` : settingLabel(name, source)));

  return names.join(", ");
}

/**
 * Why `settings` aren't sizing azine writes for an App on `target`, as
 * `source` names the fields: a field the other Target takes (an `app set`
 * flag of the other Target); a Container App's CPU or memory alone, or a
 * pair the Consumption plan doesn't take; a number
 * out of its range; at least more replicas than at most. Null when they are.
 */
export function appSettingsProblem(app: string, target: TargetName, settings: AppSettings, source: SettingsSource): SettingsProblem | null {
  const label = (name: AppSettingName) => settingLabel(name, source);
  const own = settingFieldsOf(target);
  const resource = targetNamed(target).resource;
  const foreign = appSettingNames.find((name) => settings[name] !== undefined && !own.includes(name));

  if (foreign !== undefined) {
    // The Target whose field it is, named as its resource.
    const other = targetNames.map(targetNamed).find((entry) => entry.settingFields.includes(foreign))?.resource ?? "different Target's App";

    return {
      problem: `${label(foreign)} sizes a ${other}, and ${app} is a ${resource}`,
      hint: `size a ${resource} with ${fieldsListed(target, source)}`,
    };
  }

  for (const name of ["minReplicas", "maxReplicas"] as const) {
    const value = settings[name];

    if (value !== undefined && !inRange(value, replicaRange[name])) {
      return { problem: `${label(name)} takes a whole number from ${replicaRange[name].min} to ${replicaRange[name].max}, not ${value}`, hint: `give ${label(name)} a whole number from ${replicaRange[name].min} to ${replicaRange[name].max}` };
    }
  }

  const { minReplicas, maxReplicas, cpu, memory } = settings;

  if (minReplicas !== undefined && maxReplicas !== undefined && minReplicas > maxReplicas) {
    return { problem: `${label("minReplicas")} ${minReplicas} is more than ${label("maxReplicas")} ${maxReplicas}`, hint: `give ${label("maxReplicas")} at least ${label("minReplicas")}` };
  }

  const pair = cpuMemoryProblem({ cpu, memory }, label, resource);

  if (pair !== null) return pair;

  const { maxInstances, instanceMemory } = settings;

  if (maxInstances !== undefined && !inRange(maxInstances, instanceRange)) {
    return { problem: `${label("maxInstances")} takes a whole number from ${instanceRange.min} to ${instanceRange.max}, not ${maxInstances}`, hint: `give ${label("maxInstances")} a whole number from ${instanceRange.min} to ${instanceRange.max}` };
  }

  if (instanceMemory !== undefined && !instanceMemories.some((size) => size === instanceMemory)) {
    return { problem: `${label("instanceMemory")} takes ${instanceMemories.join(", ")} (MB), not ${instanceMemory}`, hint: `give ${label("instanceMemory")} one of ${instanceMemories.join(", ")}` };
  }

  return null;
}

/**
 * Why `settings` would leave the App `app` with more replicas at least than
 * at most, over the ends Azure holds that they don't give (a range set in
 * the portal). Only an end Azure returns is compared: its default for one it
 * leaves unset isn't assumed. Null when they don't.
 */
function replicasWithAzure(app: string, settings: AppSettings, azure: AppSettings): { problem: string; next: NextStep } | null {
  const next: NextStep = { kind: "replicas-together", app };
  const { minReplicas, maxReplicas } = settings;

  if (minReplicas !== undefined && maxReplicas === undefined && azure.maxReplicas !== undefined && minReplicas > azure.maxReplicas) {
    return { problem: `${settingLabel("minReplicas", "flags")} ${minReplicas} is more than the ${azure.maxReplicas} replicas at most ${app} has in Azure`, next };
  }

  if (maxReplicas !== undefined && minReplicas === undefined && azure.minReplicas !== undefined && maxReplicas < azure.minReplicas) {
    return { problem: `${settingLabel("maxReplicas", "flags")} ${maxReplicas} is less than the ${azure.minReplicas} replicas at least ${app} has in Azure`, next };
  }

  return null;
}

/** The settings in the form azine writes them to `azine.json`: memory as `<n>Gi`. */
export function writtenSettings(settings: AppSettings): AppSettings {
  const gi = settings.memory === undefined ? null : memoryGi(settings.memory);

  return gi === null ? { ...settings } : { ...settings, memory: memoryText(gi) };
}

/**
 * Each of `names` (`appSettingNames`, `jobSettingNames`) that `settings`
 * sets, in the order `names` gives: `azine.json`'s key order. Fields of
 * `settings` that aren't among `names` are left out.
 */
export function settingsGiven<Name extends string>(names: readonly Name[], settings: { readonly [Field in Name]?: SettingValue | undefined }): Name[] {
  return names.filter((name) => settings[name] !== undefined);
}

/** How the App `app` on `target` is sized; a job's Target sizes none: INVALID_ARGUMENTS, as `app set` on a job. */
export function sizingOf(target: Target, app: string): NonNullable<Target["sizing"]> {
  if (target.sizing === undefined) throw new AzineError("INVALID_ARGUMENTS", `${app} is a job, not a web App; nothing was written`, { next: { kind: "size-job", job: app } });

  return target.sizing;
}

/** The Drift decision's cases as the settings read names them: a change made alike on both sides leaves nothing to choose, so it reads `none`, as the deploy reports nothing for it. */
const changedOf: Record<DriftCase, SettingChanged> = { none: "none", file: "file", azure: "azure", conflict: "both", same: "none" };

/**
 * Which side changed each sizing field of an App resource of `kind` since
 * azine last applied it, from the Drift decision's own case (`driftCase`):
 * `azine.json`'s values (`saved`, production's: `app set` sizes no
 * Preview), Azure's (`azure`, null when the App isn't deployed: each
 * `none`) and the tags' `h=`. CPU and memory are one unit, as the deploy
 * decides them. Without `h=` (deployed by an older azine) nothing is known,
 * and a field `azine.json` holds otherwise than Azure reads `file`: the
 * deploy applies it.
 */
export async function settingsChanged(kind: "container-app" | "function-app", saved: AppSettings, azure: AppSettings | null, tags: Tags): Promise<Partial<Record<AppSettingName, SettingChanged>>> {
  const fields: readonly (FingerprintField & AppSettingName)[] = fingerprintFields[kind];

  if (azure === null) return Object.fromEntries(fields.map((field) => [field, "none"]));

  const azureSide = Object.fromEntries(fields.map((field) => [field, azure[field] ?? null]));
  const [file, held] = await Promise.all([fingerprintOf(kind, appliedValues(kind, { settings: saved })), fingerprintOf(kind, azureSide)]);
  const tag = fingerprintTagged(tags, kind);
  const at = (side: readonly string[], members: readonly FingerprintField[]) => unitHashes(kind, side, members);
  const changed: Partial<Record<AppSettingName, SettingChanged>> = {};

  for (const unit of unitsOf(kind)) {
    const hashes = { file: at(file, unit.members), azure: at(held, unit.members) };
    const unknown = hashes.file.includes(absentHash) || hashes.file.join(".") === hashes.azure.join(".") ? "none" : "file";
    const found = tag === null ? unknown : changedOf[driftCase({ ...hashes, tag: at(tag, unit.members) })];

    for (const field of fields.filter((each) => unit.members.includes(each))) changed[field] = found;
  }

  return changed;
}

/** The kind of App resource a Target sizes: a Function App's site, else a Container App. */
function sizedKind(target: Target): "container-app" | "function-app" {
  return target.kind === "function-app" ? "function-app" : "container-app";
}

/**
 * The App's sizing as `azine.json` (`saved`) and Azure hold it, per field
 * its Target takes: Azure's null for a field Azure leaves unset, and every
 * one when the App isn't deployed (`deployed` false), with which side
 * changed it since azine last applied it (`settingsChanged`). What the
 * dashboard reads to show a value changed in Azure.
 */
export async function readAppSettings(arm: ArmClient, app: DeployedApp, saved: AppSettings): Promise<AppSettingsRead> {
  const target = targetNamed(app.target);
  const azure = await sizingOf(target, app.app).read(arm, app);
  const changed = await settingsChanged(sizedKind(target), saved, azure?.sizing ?? null, azure?.tags ?? {});

  return {
    deployed: azure !== null,
    fields: Object.fromEntries(target.settingFields.map((name) => [name, { azine: saved[name] ?? null, azure: azure?.sizing[name] ?? null, changed: changed[name] ?? "none" }])),
  };
}

/** What `applyAppSettings` did: the revision the App runs now (null for a Target without revisions), and the App's sizing as Azure has it after. */
export type AppSettingsApplied = { revision: string | null; azure: AppSettings };

type ApplyDeps = Pick<EngineDeps, "clock" | "fetch" | "logger">;

/**
 * Where an App's sizing is saved: what `azine.json` holds for it, and how
 * the caller writes the new sizing there. The CLI writes the file; the
 * dashboard writes its own copy (the engine decides what is saved and
 * when, and never touches a file itself).
 */
export type AppSettingsStore = {
  /** The sizing `azine.json` holds for the App now. */
  saved: AppSettings;
  /** Writes `settings`, every field the App holds after the change, to `azine.json`. */
  save(settings: AppSettings): Promise<void>;
};

/**
 * Why a change of `given` to the App `app` on `target`, whose entry holds
 * `saved`, can't be written, as an INVALID_ARGUMENTS error; null when it
 * can. The given fields alone first (as flags name them), then with what
 * `azine.json` already holds. Nothing is read, so a caller checks it before
 * signing in.
 */
export function appSettingsChangeProblem(app: string, target: TargetName, given: AppSettings, saved: AppSettings): AzineError | null {
  const problem = appSettingsProblem(app, target, given, "flags");

  if (problem !== null) return new AzineError("INVALID_ARGUMENTS", `${problem.problem}; nothing was written`, { hint: problem.hint });

  const together = appSettingsProblem(app, target, { ...saved, ...writtenSettings(given) }, "azine.json");

  if (together !== null) {
    return new AzineError("INVALID_ARGUMENTS", `${together.problem}, with what azine.json holds for ${app}; nothing was written`, {
      next: { kind: "replicas-together", app },
    });
  }

  return null;
}

/**
 * Sets `settings` on the deployed App at once, through its Target, and
 * waits until it runs with them; the fields not in `settings` keep what
 * Azure has. NOT_DEPLOYED for an App that doesn't exist.
 */
async function applyAppSettings(arm: ArmClient, deps: ApplyDeps, cloud: CloudProfile, app: DeployedApp, settings: AppSettings): Promise<AppSettingsApplied> {
  const target = targetNamed(app.target);

  // Checked against what Azure holds before anything is sent: a replica end set in the portal.
  const applied = await sizingOf(target, app.app).write(arm, deps, cloud, app, settings, (azure) => {
    const range = replicasWithAzure(app.app, settings, azure);

    if (range !== null) throw new AzineError("INVALID_ARGUMENTS", `${range.problem}; nothing was written`, { next: range.next });
  });

  if (applied === null) {
    throw new AzineError("NOT_DEPLOYED", `The ${target.resource} ${app.name} doesn't exist yet: there is nothing to size until the App is deployed`, { details: { app: appObject(app.app, app.id) } });
  }

  return applied;
}

/** What `setAppSettings` did: whether it applied the change to Azure, the revision the App runs after it, how long applying took, what it saved, and each field as `azine.json` and Azure hold it after. */
export type AppSettingsSet = {
  applied: boolean;
  revision: string | null;
  /** Milliseconds from the apply's start until the App runs with the change; 0 when nothing was applied. */
  elapsedMs: number;
  /** Every field `azine.json` holds for the App after the change. */
  saved: AppSettings;
  /** Each field as `azine.json` and Azure hold it after: `app set --json`'s `settings` (no `changed`). */
  fields: Partial<Record<AppSettingName, SettingPair>>;
};

/** The fields of `source` that `names` lists and it holds, in `names`' order (`azine.json`'s key order): one undefined is left out. */
export function presentFields<Value>(source: { readonly [field: string]: Value | undefined }, names: readonly string[]): { [field: string]: Value } {
  return Object.fromEntries(names.flatMap((name) => (source[name] === undefined ? [] : [[name, source[name]]])));
}

/** `saved` with `given` written over it, in `azine.json`'s key order. */
function mergedSettings(saved: AppSettings, given: AppSettings): AppSettings {
  return presentFields({ ...saved, ...given }, appSettingNames);
}

/**
 * An App's sizing changed: `azine app set`'s and the dashboard's one
 * function for the group. Refused before anything is read when the change
 * can't be written (`appSettingsChangeProblem`). For an App already
 * deployed, applies the fields given at once and waits until it runs with
 * them, then saves them through `store`, so `azine.json` never holds a value
 * Azure refused; for one never deployed, saves them only, and its first
 * deploy creates it with them. `whileApplying` wraps the apply (a terminal's
 * spinner).
 */
export async function setAppSettings(
  arm: ArmClient,
  deps: ApplyDeps,
  cloud: CloudProfile,
  app: DeployedApp,
  settings: AppSettings,
  store: AppSettingsStore,
  options: { whileApplying?: <T>(work: Promise<T>) => Promise<T> } = {},
): Promise<AppSettingsSet> {
  const refused = appSettingsChangeProblem(app.app, app.target, settings, store.saved);

  if (refused !== null) throw refused;

  const written = writtenSettings(settings);
  const saved = mergedSettings(store.saved, written);
  const before = await readAppSettings(arm, app, store.saved);
  const begun = deps.clock.now();
  const applying = before.deployed ? applyAppSettings(arm, deps, cloud, app, written) : null;
  const applied = applying === null ? null : await (options.whileApplying === undefined ? applying : options.whileApplying(applying));
  const elapsedMs = applied === null ? 0 : deps.clock.now() - begun;

  // Saved once Azure took the change: a deploy never sets what Azure refused.
  await store.save(saved);

  const after = await readAppSettings(arm, app, saved);
  const fields = Object.fromEntries(Object.entries(after.fields).map(([name, { azine, azure }]) => [name, { azine, azure }]));

  return { applied: applied !== null, revision: applied?.revision ?? null, elapsedMs, saved, fields };
}
