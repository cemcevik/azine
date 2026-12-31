// A Container App's env: the env vars of azine's container, each key's value
// in a secret it references (an empty value a plain env var, as Azure refuses
// an empty secret), and azine's record of what it wrote, a secret too. The
// Container Apps Target reads it here (`readContainerAppEnv`) and an edit
// becomes the whole App to PUT (`containerAppEnvChange`); env-change.ts sees
// only the keys, the record and the change, so it works the same for any
// Target.

import { z } from "zod";

import { containerAppDefinition, containerAppSecrets, microsoftAppApiVersion, neverRan } from "./arm/resources.ts";
import { containerAt } from "./container-apps-settings.ts";
import { portKey } from "./env-files.ts";
import { containerAppKeyWrite, envRecordSecret, oversized, readRecord, recordedKey, recordOver, secretNames, secretsBytes, secretValue } from "./env-record.ts";
import { AzineError } from "./errors.ts";
import { readOwnApp } from "./settled-names.ts";
import { bytesOf, containerAppSecretsAt, maxSecretBytes, maxSecretsBytes, readSecrets, withSecrets } from "./secret-store.ts";

import type { ArmClient } from "./arm/client.ts";
import type { ContainerAppDefinition, ContainerAppSecret } from "./arm/resources.ts";
import type { AzureEnv, AzureKey, EnvChange, EnvChangeSummary, EnvEdit } from "./env-change.ts";
import type { EnvValue } from "./env-files.ts";
import type { EnvRecord, EnvWriter, Written } from "./env-record.ts";
import type { SecretsAt } from "./secret-store.ts";
import type { EnvApp, EnvRead } from "./target.ts";
import type { Json } from "./http/send.ts";

type ContainerDefinition = NonNullable<NonNullable<NonNullable<ContainerAppDefinition["properties"]>["template"]>["containers"]>[number];

type EnvVar = NonNullable<ContainerDefinition["env"]>[number];

/** azine's container in the App's template (`containerAt`). */
function containerIndex(current: ContainerAppDefinition, container: string): number {
  return containerAt(current.properties?.template?.containers ?? [], container);
}

function envVarsOf(current: ContainerAppDefinition, container: string): EnvVar[] {
  return current.properties?.template?.containers?.[containerIndex(current, container)]?.env ?? [];
}

/** What azine reads of an env var: the secret it references, else its plain value. */
const envVarFields = z.object({ name: z.string(), secretRef: z.string().nullish(), value: z.string().nullish() });

/** The secret an env var references; null for a plain value. */
function secretRefOf(entry: EnvVar): string | null {
  const ref = envVarFields.safeParse(entry).data?.secretRef;

  return ref === undefined || ref === null || ref === "" ? null : ref;
}

/** The key names of the App's `container`, `PORT` left out, read from its definition alone. */
function envNamesOf(current: ContainerAppDefinition, container: string): string[] {
  return envVarsOf(current, container).flatMap((entry) => (entry.name === portKey ? [] : [entry.name]));
}

/** The env of the App's `container` as Azure has it, from its definition and secret values. */
export function azureEnvOf(current: ContainerAppDefinition, secrets: ContainerAppSecret[], container: string): AzureEnv {
  const keys = envVarsOf(current, container).flatMap((entry): AzureKey[] => {
    if (entry.name === portKey) return [];

    const secret = secretRefOf(entry);

    if (secret !== null) return [{ name: entry.name, value: secretValue(secrets.find((found) => found.name === secret)), secret }];

    return [{ name: entry.name, value: envVarFields.safeParse(entry).data?.value ?? null, secret: null }];
  });

  const containers = current.properties?.template?.containers ?? [];
  const held: HeldEnv = { current, secrets, container, keys, record: readRecord(secrets, current.id) };

  return {
    store: "secrets",
    keys,
    record: held.record,
    image: containers[containerIndex(current, container)]?.image ?? null,
    change: (edit, written) => containerAppEnvChange(held, edit, written),
  };
}

/**
 * The Container App's env (`app.id`) without values: null when it doesn't
 * exist or isn't the Project's (`readOwnApp`), or its create failed before it ever ran (deploy treats such an
 * App as not there, and Azure refuses its `listSecrets`). Its values come
 * with its secrets (`listSecrets`), PERMISSION_DENIED for a login refused them.
 */
export async function readContainerAppEnv(arm: ArmClient, app: EnvApp): Promise<EnvRead | null> {
  return readEnvAt(arm, app, { apiVersion: microsoftAppApiVersion, secrets: containerAppSecretsAt });
}

/**
 * The env of a resource shaped as a Container App is (a Container Apps
 * Job: its containers' env and its secrets alike), read at
 * `at.apiVersion`, its secret values listed as `at.secrets` says; the
 * edit becomes the whole resource, sent back with everything else as
 * Azure has it (a job's trigger and its rules' secrets among them).
 */
export async function readEnvAt(arm: ArmClient, app: EnvApp, at: { apiVersion: string; secrets: SecretsAt }): Promise<EnvRead | null> {
  const current = await readOwnApp(arm, app, at.apiVersion, containerAppDefinition);

  if (current === null || neverRan(current)) return null;

  return {
    names: envNamesOf(current, app.app),
    tags: current.tags ?? {},
    values: async () => azureEnvOf(current, await readSecrets(arm, app.id, at.secrets), app.app),
  };
}

/**
 * A Container App or Job as a deploy sends it on, with `keys` set in its
 * container's env and in azine's record, as an env write sets them: its
 * definition and its secrets. As they were for a new one (null), or with
 * nothing to set.
 */
export async function withKeysSet(current: ContainerAppDefinition | null, secrets: ContainerAppSecret[], container: string, set: { keys: EnvValue[]; by: EnvWriter } | undefined, now: number): Promise<{ current: ContainerAppDefinition | null; secrets: ContainerAppSecret[] }> {
  if (current === null || set === undefined || set.keys.length === 0) return { current, secrets };

  const change = await azureEnvOf(current, secrets, container).change({ set: set.keys, remove: [] }, { at: new Date(now).toISOString(), by: set.by });

  if (change === null) return { current, secrets };

  const changed = containerAppDefinition.parse(change.body);

  return { current: changed, secrets: containerAppSecrets.shape.value.parse(changed.properties?.configuration?.secrets ?? []) };
}

/** What the change is made from: the App's definition and secret values as read, which container is azine's, its keys and the record. */
type HeldEnv = { current: ContainerAppDefinition; secrets: ContainerAppSecret[]; container: string; keys: AzureKey[]; record: EnvRecord | null };

/**
 * What an edit sends: each key set becomes a secret named from it,
 * referenced by an env var of its own name (an empty value a plain env
 * var, as Azure refuses an empty secret), with the record of it written
 * at `written.at` by `written.by`; each key removed loses its env var, and the secret azine
 * wrote for it unless another env var still references it (a secret it
 * didn't write is kept). Everything else is sent back as Azure has it. A
 * key set to the value it has, as azine wrote it, changes nothing.
 * Refused before anything is sent: a name with no valid secret name, one
 * whose secret another env var uses, a value over 64 KiB, all secrets over
 * 512 KiB. Null when nothing changes. The edit is checked first (`envEditChange`).
 */
async function containerAppEnvChange(azure: HeldEnv, edit: EnvEdit, written: Written): Promise<EnvChange | null> {
  const names = secretNames(edit.set, "same", azure.keys);
  const vars = envVarsOf(azure.current, azure.container);
  const big = oversized(edit.set);

  if (big !== undefined) {
    throw new AzineError("ENV_TOO_LARGE", `The value of ${big.name} is ${bytesOf(big.value)} bytes, over the ${maxSecretBytes / 1024} KiB a secret may hold; nothing was written`, { details: { key: big.name } });
  }

  const summary: EnvChangeSummary = { add: [], change: [], remove: [...edit.remove] };
  const record = recordOver(azure.record);
  const set: ContainerAppSecret[] = [];
  const writes = new Map<string, EnvVar>();

  for (const key of edit.set) {
    const has = azure.keys.find((entry) => entry.name === key.name);
    const { secret, env } = containerAppKeyWrite(key, names);

    // The value it has, kept as azine keeps it: nothing to send for this key.
    if (has !== undefined && has.value === key.value && has.secret === secret) continue;

    (has === undefined ? summary.add : summary.change).push(key.name);
    record.keys[key.name] = await recordedKey(secret, key.value, written);
    writes.set(key.name, env);

    if (secret !== null) set.push({ name: secret, value: key.value });
  }

  if (summary.add.length + summary.change.length + summary.remove.length === 0) return null;

  for (const name of edit.remove) delete record.keys[name];

  const kept = vars.filter((entry) => !edit.remove.includes(entry.name));
  // An env var that references the same secret as before stays as Azure has it: only the secret's value changes.
  const sameRef = (entry: EnvVar, next: EnvVar | undefined) => next !== undefined && secretRefOf(next) !== null && secretRefOf(entry) === secretRefOf(next) && entry.value === undefined;
  const env = [...kept.map((entry) => (sameRef(entry, writes.get(entry.name)) ? entry : (writes.get(entry.name) ?? entry))), ...[...writes.values()].filter((entry) => !kept.some((has) => has.name === entry.name))];
  const templateChanged = summary.add.length > 0 || summary.remove.length > 0 || kept.some((entry) => writes.has(entry.name) && !sameRef(entry, writes.get(entry.name)));
  const referenced = new Set(env.flatMap((entry) => secretRefOf(entry) ?? []));
  // The secret azine wrote for a key removed or rewritten goes once nothing references it.
  const touched = [...edit.remove, ...writes.keys()];

  const dropped = new Set(
    touched.flatMap((name) => {
      const secret = azure.record?.keys[name]?.secret;

      return secret === undefined || secret === null || referenced.has(secret) ? [] : [secret];
    }),
  );

  const secrets = withSecrets(azure.secrets.filter((secret) => !dropped.has(secret.name)), [...set, { name: envRecordSecret, value: JSON.stringify(record) }]);
  const totalBytes = secretsBytes(secrets);

  if (totalBytes > maxSecretsBytes) {
    throw new AzineError("ENV_TOO_LARGE", `The App's secrets would come to ${totalBytes} bytes with azine's record, over the ${maxSecretsBytes / 1024} KiB a Container App's secrets may hold together; nothing was written`, {
      details: { totalBytes },
    });
  }

  return { ...summary, templateChanged, body: appWith(azure, env, secrets, templateChanged) };
}

/** The App as Azure has it, with its container's env and its secrets replaced. */
function appWith(azure: HeldEnv, env: EnvVar[], secrets: ContainerAppSecret[], templateChanged: boolean): Json {
  const { current } = azure;
  const properties = current.properties ?? {};
  const { revisionSuffix: _suffix, ...rest } = properties.template ?? {};
  // A new revision can't reuse the old one's name, so a template that changes loses the suffix set in the portal.
  const template = templateChanged ? rest : (properties.template ?? {});
  const containers = template.containers ?? [];
  const at = containerIndex(current, azure.container);

  // As JSON: a field Azure left out stays out of the PUT.
  return z.json().parse(
    JSON.parse(
      JSON.stringify({
        ...current,
        properties: {
          ...properties,
          configuration: { ...properties.configuration, secrets },
          template: { ...template, containers: containers.length === 0 ? [{ name: azure.container, env }] : containers.map((entry, index) => (index === at ? { ...entry, env } : entry)) },
        },
      }),
    ),
  );
}
