// The env holder: one Container Apps Job per Project in the Preview group,
// Manual and never started, the quickstart image as placeholder, in
// production's Environment. Its secrets hold each App's Preview values,
// each branch's own Preview values and the Development values; its env
// record keeps each value's App, scope and key name, and who wrote it, so
// key names survive Azure's secret-name rules. Read with `listSecrets` and
// written with a whole PUT of the Job, which works from outside a private
// VNet (observed 2026-11-25: a Manual job in another group than its
// Environment, holding secrets no env var references, `listSecrets`
// answering them, never run).

import { z } from "zod";

import { nameOf } from "./arm/resources.ts";
import { apiVersions } from "./api-versions.ts";
import { AzineError } from "./errors.ts";
import { byName } from "./env-change.ts";
import { envRecordSecret, oversized, recordedKey, recordOf, recordOver, secretsBytes, secretValue } from "./env-record.ts";
import { shortHash } from "./names.ts";
import { refuseTaken } from "./plan.ts";
import { bytesOf, maxSecretBytes, maxSecretsBytes, readSecrets } from "./secret-store.ts";
import { envHolderChoice, holderEnvironmentChoice } from "./resource-names.ts";
import { settledId } from "./settled-names.ts";

import type { ArmClient } from "./arm/client.ts";
import type { ContainerAppSecret } from "./arm/resources.ts";
import type { EnvValue } from "./env-files.ts";
import type { EnvRecord, RecordedKey, Written } from "./env-record.ts";
import type { PlanItem } from "./plan.ts";
import type { Naming } from "./resource-names.ts";
import type { SecretsAt } from "./secret-store.ts";
import type { Json } from "./http/send.ts";

/** Where an env key applies: production's Apps, the Previews, or what `env pull` writes locally. */
export const envScopes = ["production", "preview", "development"] as const;

export type EnvScope = (typeof envScopes)[number];

/** The scopes whose values the env holder keeps: every one but production's, which stay on production's Apps. */
export const heldScopes: readonly EnvScope[] = ["preview", "development"];

/** Where a held value applies: all Previews, Development, or one branch's Preview (its own value, over the all-Previews one). */
export type HeldPlace = { scope: "preview" } | { scope: "development" } | { scope: "branch"; branch: string };

/** One value on the env holder: the App it is for, where it applies, its key and value, and who wrote it. */
export type HeldValue = EnvValue & { app: string; place: HeldPlace; writtenAt: string | null; writtenBy: Written["by"] | null; recordedHash?: string };

/** A value to write to the env holder. */
export type HeldWrite = EnvValue & { app: string; place: HeldPlace };

/** A new Preview's env from the holder: its values, and the keys whose value is the branch's own. */
export type PreviewEnv = { values: EnvValue[]; own: string[] };

/** The env holder's resource ID, in the Preview group, by the name that holds there (`settledId`). `exists`: whether that group is there. */
export async function envHolderId(arm: ArmClient, naming: Naming, at: { subscription: string; previewGroup: string; exists?: boolean }): Promise<string> {
  const idOf = (name: string) => `/subscriptions/${at.subscription}/resourceGroups/${at.previewGroup}/providers/Microsoft.App/jobs/${name}`;

  return settledId(arm, await envHolderChoice(naming), { idOf, apiVersion: apiVersions.job, projectId: naming.projectId, ...(at.exists !== undefined && { exists: at.exists }) });
}

/** The holder Environment's resource ID: in the Preview group, by the name that holds there, made only when the Project has no Environment of its own, its Apps all on Functions. */
export async function holderEnvironmentId(arm: ArmClient, naming: Naming, at: { subscription: string; previewGroup: string; exists?: boolean }): Promise<string> {
  const idOf = (name: string) => `/subscriptions/${at.subscription}/resourceGroups/${at.previewGroup}/providers/Microsoft.App/managedEnvironments/${name}`;

  return settledId(arm, await holderEnvironmentChoice(naming), { idOf, apiVersion: apiVersions.environment, projectId: naming.projectId, ...(at.exists !== undefined && { exists: at.exists }) });
}

/**
 * The holder Environment's body: workload profiles with the Consumption
 * profile alone, which has no fixed charge (Learn, "Billing in Azure
 * Container Apps", read 2026-11-26: Dedicated plan management is charged
 * only with a Dedicated profile, private endpoints or planned maintenance),
 * and no logs, as nothing in it ever runs.
 */
function holderEnvironmentBody(at: { location: string; tags: Record<string, string> }): Json {
  return {
    location: at.location,
    tags: at.tags,
    properties: { environmentMode: "WorkloadProfiles", workloadProfiles: [{ name: "Consumption", workloadProfileType: "Consumption" }] },
  };
}

/** The env holder's writes in a deploy: every App's keys ticked for Preview or Development, and who writes them. */
export type HolderWrites = { set: HeldWrite[]; by: Written["by"] };

/**
 * The env holder's steps in a deploy's apply: the holder Environment when
 * the Plan makes it, then the holder made (empty on a Preview deploy) or
 * written with `writes`. `inEnvironment`: the Environment a new holder runs
 * in, its item's `runsIn` first. `tracked` runs a step once in the deploy,
 * so the Apps after the first find it done.
 */
export async function applyHolder(
  arm: ArmClient,
  at: { items: readonly PlanItem[]; region: string; now: number; inEnvironment: string | null },
  writes: HolderWrites | undefined,
  tracked: (id: string, change: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const holder = at.items.find((entry) => entry.kind === "env-holder");
  const made = at.items.find((entry) => entry.kind === "holder-environment");

  if (holder === undefined || writes === undefined || (holder.action !== "create" && writes.set.length === 0)) return;

  const environmentId = holder.runsIn ?? at.inEnvironment;

  if (environmentId === null) throw new AzineError("INTERNAL_ERROR", `The Plan writes the env holder ${holder.name} with no Environment to make it in`);

  if (made !== undefined && made.action !== "keep") {
    await tracked(made.id, () => arm.put(made.id, apiVersions.environment, holderEnvironmentBody({ location: made.location ?? at.region, tags: made.tags ?? {} }), z.unknown()).then(() => undefined));
  }

  const written = { at: new Date(at.now).toISOString(), by: writes.by };
  const create = { location: holder.location ?? at.region, environmentId, tags: holder.tags ?? {} };

  await tracked(holder.id, () => writeHolder(arm, holder.id, { set: writes.set }, written, create));
}

/** The placeholder image the holder's one container names; never run (a job made with it was observed to work). */
const holderImage = "mcr.microsoft.com/k8se/quickstart:latest";

/** Where the holder's secrets are listed: a Job's `listSecrets` (observed to answer on the holder). */
const holderSecretsAt: SecretsAt = { apiVersion: apiVersions.job, action: "Microsoft.App/jobs/listSecrets/action", resource: "env holder (a Container Apps job)" };

/** The holder as azine reads it: where it runs, so a write sends it back as it was. */
export const holderRead = z.object({ id: z.string(), name: z.string(), location: z.string(), tags: z.record(z.string(), z.string()).nullish(), properties: z.object({ environmentId: z.string().nullish() }).nullish() });

/** The record's key for a value: `<app>:<scope>:<KEY>`, with the branch between for a branch's own (`<app>:branch:<branch>:<KEY>`); git branch names never hold `:`. */
function recordKey(app: string, place: HeldPlace, name: string): string {
  return place.scope === "branch" ? `${app}:branch:${place.branch}:${name}` : `${app}:${place.scope}:${name}`;
}

/** A record key read back, or null when it isn't one azine writes. */
function fromRecordKey(key: string): { app: string; place: HeldPlace; name: string } | null {
  const parts = key.split(":");
  const [app, scope] = parts;
  const name = parts.at(-1);

  if (app === undefined || name === undefined || parts.length < 3) return null;

  if (scope === "preview" && parts.length === 3) return { app, place: { scope: "preview" }, name };

  if (scope === "development" && parts.length === 3) return { app, place: { scope: "development" }, name };

  if (scope === "branch" && parts.length >= 4) return { app, place: { scope: "branch", branch: parts.slice(2, -1).join(":") }, name };

  return null;
}

/** The secret a held value is kept in: `v-` and 16 hex digits of its record key, so any key name and branch fit Azure's secret-name rule. */
async function heldSecretName(key: string): Promise<string> {
  return `v-${await shortHash(key, 16)}`;
}

/**
 * The holder's values, or null when it isn't there. A login refused
 * `listSecrets` is PERMISSION_DENIED naming the action. A secret the record
 * doesn't name is left out: not azine's.
 * Another Project's holder (`projectId` names this one's) is RESOURCE_TAKEN
 * before its secrets are read: every write of the holder reads it first.
 */
export async function readHolder(arm: ArmClient, id: string, projectId: string): Promise<HeldValue[] | null> {
  const job = await arm.get(id, apiVersions.job, holderRead);

  if (job === null) return null;

  refuseTaken(projectId, job);

  return heldValues(await readSecrets(arm, id, holderSecretsAt), id);
}

/**
 * Whether the holder is there, by its GET alone, for the scopes an env
 * command can offer before anything is written: `denied` when the login
 * may not read it (a login whose rights end at production's resource
 * group), which leaves it as out of reach as a missing one.
 */
export async function holderState(arm: ArmClient, id: string): Promise<"there" | "missing" | "denied"> {
  const job = await arm.get(id, apiVersions.job, holderRead).catch((error: Error) => {
    if (error instanceof AzineError && error.code === "PERMISSION_DENIED") return "denied" as const;

    throw error;
  });

  return job === "denied" ? job : job === null ? "missing" : "there";
}

/** The holder's secrets as listed, and its record among them. */
type HolderSecrets = { secrets: ContainerAppSecret[]; record: EnvRecord | null };

/** The holder's (`id`) secrets as listed, with its record read from them: one this azine can't read is refused (`recordOf`). */
export function holderSecretsOf(secrets: ContainerAppSecret[], id: string): HolderSecrets {
  return { secrets, record: recordOf(secretValue(secrets.find((secret) => secret.name === envRecordSecret)), id) };
}

/** The values the holder's (`id`) secrets and record hold. */
export function heldValues(secrets: ContainerAppSecret[], id: string): HeldValue[] {
  const { record } = holderSecretsOf(secrets, id);

  if (record === null) return [];

  return Object.entries(record.keys).flatMap(([key, recorded]) => {
    const parsed = fromRecordKey(key);

    if (parsed === null) return [];

    const value = recorded.secret === null ? "" : secretValue(secrets.find((secret) => secret.name === recorded.secret));

    return value === null ? [] : [{ app: parsed.app, place: parsed.place, name: parsed.name, value, writtenAt: recorded.writtenAt, writtenBy: recorded.writtenBy, recordedHash: recorded.hash }];
  });
}

/** The holder's Job as a PUT sends it: Manual, never started, its one container the placeholder, every secret azine holds. */
export function holderBody(at: { location: string; environmentId: string; tags: Record<string, string>; secrets: ContainerAppSecret[] }): Json {
  return {
    location: at.location,
    tags: at.tags,
    properties: {
      environmentId: at.environmentId,
      configuration: {
        triggerType: "Manual",
        replicaTimeout: 60,
        replicaRetryLimit: 0,
        manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 },
        secrets: at.secrets,
      },
      template: { containers: [{ name: "holder", image: holderImage, resources: { cpu: 0.25, memory: "0.5Gi" } }] },
    },
  };
}

/**
 * The holder's secrets once `set` is written over `current` and `remove`
 * taken out: each value a secret of its own (an empty one recorded with no
 * secret, as Azure refuses an empty secret), and the record. What `held`
 * (the holder's secrets as listed) holds that this azine doesn't read is
 * sent back as it is: the record's fields and the keys it
 * can't place (a scope a later azine adds), a kept key's own fields, and
 * every secret no key it places names. A value over 64 KiB, or all of them
 * over 512 KiB, is ENV_TOO_LARGE before anything is sent.
 */
export async function holderSecrets(
  current: HeldValue[],
  change: { set: HeldWrite[]; remove?: { app: string; place: HeldPlace; name: string }[] },
  written: Written | null,
  held: HolderSecrets = { secrets: [], record: null },
): Promise<ContainerAppSecret[]> {
  const keyOf = (value: { app: string; place: HeldPlace; name: string }) => recordKey(value.app, value.place, value.name);
  const dropped = new Set([...change.set, ...(change.remove ?? [])].map(keyOf));
  const kept = current.filter((value) => !dropped.has(keyOf(value)));
  const placed = Object.entries(held.record?.keys ?? {}).filter(([key]) => fromRecordKey(key) !== null);
  const record = recordOver(held.record);
  // The keys azine places are written again from the values below, and the secrets they name with them.
  const rewritten = new Set(placed.flatMap(([, recorded]) => recorded.secret ?? []));
  const secrets: ContainerAppSecret[] = [];

  for (const [key] of placed) delete record.keys[key];

  const add = async (value: EnvValue & { app: string; place: HeldPlace }, by: { at: string; by: Written["by"] }, own?: RecordedKey) => {
    const key = keyOf(value);
    const secret = value.value === "" ? null : await heldSecretName(key);

    if (oversized([value]) !== undefined) {
      throw new AzineError("ENV_TOO_LARGE", `The value of ${value.name} is ${bytesOf(value.value)} bytes, over the ${maxSecretBytes / 1024} KiB a secret may hold; nothing was written`, { hint: `make the value of ${value.name} smaller than 64 KiB, then run the same command again`, details: { key: value.name } });
    }

    record.keys[key] = { ...own, ...(await recordedKey(secret, value.value, by)) };

    if (secret !== null) secrets.push({ name: secret, value: value.value });
  };

  for (const value of kept) {
    const by = value.writtenAt !== null && value.writtenBy !== null ? { at: value.writtenAt, by: value.writtenBy } : written;

    if (by === null) throw new AzineError("INTERNAL_ERROR", `The env holder's ${value.name} names no writer, and this write has none to give it`);

    await add(value, by, held.record?.keys[keyOf(value)]);
  }

  if (written === null && change.set.length > 0) throw new AzineError("INTERNAL_ERROR", "A write of values to the env holder names no writer");

  for (const value of change.set) if (written !== null) await add(value, written);

  const others = held.secrets.filter((secret) => secret.name !== envRecordSecret && !rewritten.has(secret.name) && !secrets.some((own) => own.name === secret.name));

  secrets.unshift(...others);
  secrets.push({ name: envRecordSecret, value: JSON.stringify(record) });

  const totalBytes = secretsBytes(secrets);

  if (totalBytes > maxSecretsBytes) {
    throw new AzineError("ENV_TOO_LARGE", `The env holder's secrets come to ${totalBytes} bytes with azine's record, over the ${maxSecretsBytes / 1024} KiB a Container Apps job's secrets may hold together; nothing was written`, {
      hint: "make the Preview and Development values smaller than 512 KiB together, then run the same command again",
      details: { totalBytes },
    });
  }

  return secrets;
}

/**
 * Makes the holder with `set` in it, or writes `set` (and takes `remove`
 * out) on the one there: a read of its secrets, then a whole PUT, as every
 * Job write azine sends. `create` names where a new one goes; null, a
 * holder that isn't there is NOT_DEPLOYED.
 */
export async function writeHolder(
  arm: ArmClient,
  id: string,
  change: { set: HeldWrite[]; remove?: { app: string; place: HeldPlace; name: string }[] },
  written: Written,
  create: { location: string; environmentId: string; tags: Record<string, string> } | null,
): Promise<void> {
  const job = await arm.get(id, apiVersions.job, holderRead);

  if (job === null) {
    if (create === null) throw new AzineError("NOT_DEPLOYED", `The env holder ${nameOf(id)} isn't there; nothing was written`, { next: { kind: "make-env-holder" }, details: { resource: id } });

    await arm.put(id, apiVersions.job, holderBody({ ...create, secrets: await holderSecrets([], change, written) }), holderRead);

    return;
  }

  const listed = await readSecrets(arm, id, holderSecretsAt);
  const held = holderSecretsOf(listed, id);
  const current = heldValues(listed, id);
  const environmentId = job.properties?.environmentId ?? create?.environmentId;

  if (environmentId === undefined || environmentId === null) throw new AzineError("AZURE_OPERATION_FAILED", `The env holder ${job.name} names no Environment`, { retryable: false });

  await arm.put(id, apiVersions.job, holderBody({ location: job.location, environmentId, tags: job.tags ?? create?.tags ?? {}, secrets: await holderSecrets(current, change, written, held) }), holderRead);
}

/**
 * Takes the branch's own values off the holder (`preview rm`): every App's,
 * the record keeping the rest as written. A holder that isn't there, or
 * holds none of the branch's, is left unwritten. Returns how many values
 * went.
 */
export async function removeBranchValues(arm: ArmClient, id: string, branch: string): Promise<number> {
  const job = await arm.get(id, apiVersions.job, holderRead);

  if (job === null) return 0;

  const listed = await readSecrets(arm, id, holderSecretsAt);
  const current = heldValues(listed, id);
  const own = branchValues(current, branch);
  const environmentId = job.properties?.environmentId;

  if (own.length === 0) return 0;

  if (environmentId === undefined || environmentId === null) throw new AzineError("AZURE_OPERATION_FAILED", `The env holder ${job.name} names no Environment`, { retryable: false });

  await arm.put(id, apiVersions.job, holderBody({ location: job.location, environmentId, tags: job.tags ?? {}, secrets: await holderSecrets(current, { set: [], remove: own }, null, holderSecretsOf(listed, id)) }), holderRead);

  return own.length;
}

/** The branch's own values on the holder, every App's. */
export function branchValues(held: HeldValue[], branch: string): HeldValue[] {
  return held.filter((value) => value.place.scope === "branch" && value.place.branch === branch);
}

/**
 * What one App's Preview of `branch` gets from the holder: every
 * all-Previews value, then the branch's own over them; nothing from
 * production. `own`: the keys whose value is the branch's.
 */
export function previewValues(held: HeldValue[], app: string, branch: string): PreviewEnv {
  const values = new Map<string, string>();
  const own: string[] = [];

  for (const value of held) {
    if (value.app === app && value.place.scope === "preview") values.set(value.name, value.value);
  }

  for (const value of held) {
    if (value.app === app && value.place.scope === "branch" && value.place.branch === branch) {
      values.set(value.name, value.value);
      own.push(value.name);
    }
  }

  return { values: [...values].map(([name, value]) => ({ name, value })).toSorted((one, other) => byName(one.name, other.name)), own: own.toSorted() };
}

/**
 * What `env pull` writes for one App from the holder: the
 * Development values, the all-Previews values, or what a branch's Preview
 * gets (`previewValues`: the all-Previews values, the branch's own over
 * them). In name order.
 */
export function pulledValues(held: HeldValue[], app: string, place: HeldPlace): EnvValue[] {
  if (place.scope === "branch") return previewValues(held, app, place.branch).values;

  return held
    .flatMap((value) => (value.app === app && value.place.scope === place.scope ? [{ name: value.name, value: value.value }] : []))
    .toSorted((one, other) => byName(one.name, other.name));
}
