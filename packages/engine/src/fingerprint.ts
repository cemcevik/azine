// The Fingerprint: what azine last applied of each field `azine.json` holds
// on an App's own resource, kept in its packed tag as `h=`: one 4-hex hash
// per fingerprinted field in its kind's fixed order, joined by `.`, `-` for
// a field absent from `azine.json`. Each hash is the first 4 hex characters
// of SHA-256 over the field's normalised value, so a value Azure gives back
// in another spelling (`2.0Gi` for `2Gi`, a cron with other spacing) hashes
// as azine.json's does. The next deploy compares azine.json's hash, Azure's
// and the tag's per field (the Drift decision). Pure: the Plan writes `h=`
// on each App resource it sends (infrastructure.ts), over the values the
// Stage applies (`stageSettings`).

import { z } from "zod";

import { containerAt, memoryGi, memoryText } from "./container-apps-settings.ts";
import { shortHash } from "./names.ts";

import type { AppSettings } from "./app-settings.ts";
import type { JobPlan } from "./job-spec.ts";
import type { Json } from "./http/send.ts";

/** The kinds of App resource that carry a Fingerprint: a Container App, a Container Apps job, a Function App. */
export type FingerprintKind = "container-app" | "job" | "function-app";

/**
 * Each kind's fingerprinted fields, in their fixed order: only fields
 * written in `azine.json` that set one value on one resource. Not a
 * Container App's `startCommand` (a build input baked into the image,
 * which no Azure value answers to), `access`, nor env.
 */
export const fingerprintFields = {
  "container-app": ["minReplicas", "maxReplicas", "cpu", "memory"],
  "function-app": ["maxInstances", "instanceMemory"],
  job: ["timeout", "retries", "parallelism", "cpu", "memory", "schedule", "command"],
} as const satisfies Record<FingerprintKind, readonly string[]>;

/** Whether a resource or Plan item of this kind is an App's own that carries a Fingerprint. */
export function isFingerprintKind(kind: string): kind is FingerprintKind {
  return Object.hasOwn(fingerprintFields, kind);
}

/** A fingerprinted field of any kind. */
export type FingerprintField = (typeof fingerprintFields)[FingerprintKind][number];

/** A fingerprinted field's value as either side holds it: `azine.json`'s number or text, a job's argument list, or what Azure's JSON has there (null when it has none). */
export type FieldValue = Json;

/** The values the Stage applies of one App's fingerprinted fields, each absent unless `azine.json` holds it (a Preview's `minReplicas`, always 0). */
export type FingerprintValues = Partial<Record<FingerprintField, FieldValue | undefined>>;

/** A field absent from `azine.json` in `h=`: nothing was applied, so nothing is known. */
export const absentHash = "-";

/** How a value from Azure the normaliser can't read hashes: never equal to a hash, so it counts as changed in Azure. */
export const unreadableHash = "?";

/** A count: a whole number, from a number or its digits. */
const countValue = z.union([z.int().nonnegative(), z.string().regex(/^\s*\d+\s*$/).transform(Number)]);

/** CPU cores: a number, from a number or its decimal text. */
const coresValue = z.union([z.number().nonnegative(), z.string().regex(/^\s*\d+(\.\d+)?\s*$/).transform(Number)]);

/** A job's command: azine.json's text, or Azure's argument list. */
const commandValue = z.union([z.string(), z.array(z.string()).transform((words) => words.join(" "))]);

/** A count as text. */
function count(value: FieldValue): string | null {
  const parsed = countValue.safeParse(value);

  return parsed.success ? String(parsed.data) : null;
}

/** CPU cores as a number: `1.0` and `1` alike (Azure gives `1` for `1.0`). */
function cores(value: FieldValue): string | null {
  const parsed = coresValue.safeParse(value);

  return parsed.success && Number.isFinite(parsed.data) ? String(parsed.data) : null;
}

/** Memory in `Gi` with no trailing `.0` (`2.0Gi` reads back `2Gi`). */
function gibibytes(value: FieldValue): string | null {
  const text = z.string().safeParse(value);
  const gi = text.success ? memoryGi(text.data) : null;

  return gi === null ? null : memoryText(gi);
}

/** Text with its whitespace collapsed: a cron with single spaces (Azure keeps `0  4 * * *` as sent). */
function collapsed(value: FieldValue): string | null {
  const words = z.string().safeParse(value);

  return words.success ? collapsedText(words.data) : null;
}

/** `text` with its whitespace collapsed; null when nothing is left. */
function collapsedText(text: string): string | null {
  const words = text.trim().split(/\s+/).join(" ");

  return words === "" ? null : words;
}

/**
 * A job's command as one string, whitespace collapsed: `azine.json`'s
 * text, or the container's `command` and `args` as Azure holds them,
 * joined (azine's `node sync.js` reads back `command: null`,
 * `args: ["node sync.js"]`).
 */
function commandText(value: FieldValue): string | null {
  const parsed = commandValue.safeParse(value);

  return parsed.success ? collapsedText(parsed.data) : null;
}

/** How each field's value is normalised, whichever side spells it. */
const normalisers: Record<FingerprintField, (value: FieldValue) => string | null> = {
  minReplicas: count,
  maxReplicas: count,
  cpu: cores,
  memory: gibibytes,
  // A Function App's instance memory in MB, a number either side.
  maxInstances: count,
  instanceMemory: count,
  timeout: count,
  retries: count,
  parallelism: count,
  schedule: collapsed,
  command: commandText,
};

/** A field's value as azine writes it, from `azine.json` or Azure; null when it can't be read. */
export function normalised(field: FingerprintField, value: FieldValue): string | null {
  return normalisers[field](value);
}

/** A normalised value's hash: the first 4 hex characters of its SHA-256. */
function valueHash(text: string): Promise<string> {
  return shortHash(text, 4);
}

/**
 * The hashes of `values` in `kind`'s field order: `-` for a field absent
 * (undefined), `?` for one that can't be read (only Azure's side can hold
 * one: `azine.json`'s values are checked before any deploy).
 */
export async function fingerprintOf(kind: FingerprintKind, values: FingerprintValues): Promise<string[]> {
  const fields: readonly FingerprintField[] = fingerprintFields[kind];

  return Promise.all(
    fields.map((field) => {
      const value = values[field];

      if (value === undefined) return absentHash;

      const text = normalised(field, value);

      return text === null ? unreadableHash : valueHash(text);
    }),
  );
}

/** What the Stage applies of an App's fingerprinted fields: the Plan's settings, or a job's Plan. */
type Applied = { settings?: AppSettings | undefined; job?: JobPlan | undefined };

/**
 * The values the Stage applies of an App's fingerprinted fields, from the
 * Plan's settings (`stageSettings`: a Preview's `minReplicas` always 0) or
 * a job's Plan (its command as the `args` it is written with).
 */
export function appliedValues(kind: FingerprintKind, applied: Applied): FingerprintValues {
  return fieldReaders[kind].applied(applied);
}

/** A Container App's or Function App's applied values: every setting `azine.json` sizes either with. */
function settingsApplied(applied: Applied): FingerprintValues {
  const settings = applied.settings ?? {};

  return { minReplicas: settings.minReplicas, maxReplicas: settings.maxReplicas, cpu: settings.cpu, memory: settings.memory, maxInstances: settings.maxInstances, instanceMemory: settings.instanceMemory };
}

/** A field an ARM resource body may hold or leave out: any JSON. */
const held = z.json().optional();

/** The parts of an ARM resource body azine reads a Fingerprint's Azure side from; every other field ignored. */
const container = z.looseObject({ name: z.string().nullish(), command: held, args: held, resources: z.looseObject({ cpu: held, memory: held }).nullish() });

export const azureResource = z
  .looseObject({
    properties: z
      .looseObject({
        configuration: z
          .looseObject({
            replicaTimeout: held,
            replicaRetryLimit: held,
            scheduleTriggerConfig: z.looseObject({ cronExpression: held, parallelism: held }).nullish(),
          })
          .nullish(),
        template: z.looseObject({ scale: z.looseObject({ minReplicas: held, maxReplicas: held }).nullish(), containers: z.array(container).nullish() }).nullish(),
        functionAppConfig: z.looseObject({ scaleAndConcurrency: z.looseObject({ maximumInstanceCount: held, instanceMemoryMB: held }).nullish() }).nullish(),
      })
      .nullish(),
  })
  .catch({});

/** An App resource as `azureValues` reads it, parsed from its GET. */
export type AzureResource = z.infer<typeof azureResource>;

/** azine's container in an App resource's template: the one named `app`, else the first. */
export function azineContainer(resource: AzureResource, app: string): z.infer<typeof container> | undefined {
  const containers = resource.properties?.template?.containers ?? [];

  return containers[containerAt(containers, app)];
}

/**
 * Azure's values of an App resource's fingerprinted fields, from its GET
 * (`resource`), azine's container the one `azineContainer` picks; a
 * value Azure leaves out reads as null, which the normaliser can't read,
 * so it counts as changed in Azure. A job's command is its container's
 * `command` and `args` together, as a portal override sets `command`.
 */
export function azureValues(kind: FingerprintKind, resource: AzureResource, app: string): FingerprintValues {
  return fieldReaders[kind].azure(resource, app);
}

/** Azure's CPU and memory of azine's container. */
function azureSizing(resource: AzureResource, app: string): FingerprintValues {
  const ours = azineContainer(resource, app);

  return { cpu: ours?.resources?.cpu ?? null, memory: ours?.resources?.memory ?? null };
}

/** Each kind's readers of its fingerprinted fields: the values the Stage applies, and Azure's. */
const fieldReaders: Record<FingerprintKind, { applied: (applied: Applied) => FingerprintValues; azure: (resource: AzureResource, app: string) => FingerprintValues }> = {
  "container-app": {
    applied: settingsApplied,
    azure: (resource, app) => {
      const scale = resource.properties?.template?.scale;

      return { minReplicas: scale?.minReplicas ?? null, maxReplicas: scale?.maxReplicas ?? null, ...azureSizing(resource, app) };
    },
  },
  "function-app": {
    applied: settingsApplied,
    azure: (resource) => {
      const scale = resource.properties?.functionAppConfig?.scaleAndConcurrency;

      return { maxInstances: scale?.maximumInstanceCount ?? null, instanceMemory: scale?.instanceMemoryMB ?? null };
    },
  },
  job: {
    applied: (applied) => {
      const job = applied.job ?? {};

      return { timeout: job.timeout, retries: job.retries, parallelism: job.parallelism, cpu: job.cpu, memory: job.memory, schedule: job.schedule, command: job.args === undefined ? undefined : [...job.args] };
    },
    azure: (resource, app) => {
      const configuration = resource.properties?.configuration;
      const schedule = configuration?.scheduleTriggerConfig;
      const ours = azineContainer(resource, app);
      const words = [ours?.command, ours?.args].flatMap((part) => z.array(z.string()).catch([]).parse(part ?? []));

      return {
        timeout: configuration?.replicaTimeout ?? null,
        retries: configuration?.replicaRetryLimit ?? null,
        parallelism: schedule?.parallelism ?? null,
        ...azureSizing(resource, app),
        schedule: schedule?.cronExpression ?? null,
        command: ours === undefined ? null : words,
      };
    },
  },
};

/** The packed tag's Fingerprint part's prefix. */
const fingerprintMark = "h=";

/**
 * The packed tag's parts with `hashes` as its `h=`, last, in place of any
 * `h=` it had. An `h=` longer than `hashes`, written by a newer azine whose
 * kind has more fields (each kind's new fields go after its known ones),
 * keeps its hashes beyond them: this azine never writes those fields, so
 * the newer one keeps its Drift detection for them.
 */
export function withFingerprintPart(parts: readonly string[], hashes: readonly string[]): string[] {
  const newer = parts.find((part) => part.startsWith(fingerprintMark))?.slice(fingerprintMark.length).split(".").slice(hashes.length) ?? [];

  return [...parts.filter((part) => !part.startsWith(fingerprintMark)), `${fingerprintMark}${[...hashes, ...newer].join(".")}`];
}

/** The packed tag's parts with its `h=` moved last: where `withFingerprintPart` writes it, whatever part is added after. */
export function fingerprintLast(parts: readonly string[]): string[] {
  return [...parts.filter((part) => !part.startsWith(fingerprintMark)), ...parts.filter((part) => part.startsWith(fingerprintMark))];
}

/**
 * The hashes a packed tag's `h=` holds for its kind's fields, in their
 * order; null when it holds none or fewer than the kind's fields: nothing
 * known, so the deploy applies `azine.json` and writes `h=`. A longer `h=`
 * (a newer azine's, with fields after these) is read for the fields this
 * azine knows; its write keeps the rest (`withFingerprintPart`).
 */
export function fingerprintIn(packed: string, kind: FingerprintKind): string[] | null {
  const part = packed.split(";").find((entry) => entry.startsWith(fingerprintMark));
  const hashes = part?.slice(fingerprintMark.length).split(".") ?? null;
  const known = fingerprintFields[kind].length;

  return hashes === null || hashes.length < known ? null : hashes.slice(0, known);
}

/**
 * `tag` (`h=`'s hashes, in `kind`'s order) with each field `written` holds
 * hashed as its new value and every other field's hash kept: what `app set`
 * writes with the value it applies, so the next deploy shows no Drift for
 * it, and a field drifted in Azure that it didn't name is still reported.
 */
export async function movedFingerprint(kind: FingerprintKind, tag: readonly string[], written: FingerprintValues): Promise<string[]> {
  const fields: readonly FingerprintField[] = fingerprintFields[kind];
  const hashes = await fingerprintOf(kind, written);

  return fields.map((field, at) => (written[field] === undefined ? tag[at] : hashes[at]) ?? absentHash);
}
