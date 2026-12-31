// The env record: azine's one record of the env
// it wrote to a Container App, kept in the App itself as the secret
// `azine-env-state` and written in the same PUT as the keys it records.
// It says which keys azine wrote, the SHA-256 of each value it wrote, and
// when and by whom (not a Project setting).

import { z } from "zod";

import { nameOf } from "./arm/resources.ts";
import { parseEnvFiles, portKey } from "./env-files.ts";
import { AzineError } from "./errors.ts";
import { sha256 } from "./names.ts";
import { recordMarkOf, refuseNewerFormat, versionMark } from "./format-newer.ts";
import { newestOf, releaseFormats, upgradedToNewest } from "./formats.ts";
import { parseJson } from "./http/send.ts";
import { bytesOf, maxSecretBytes, maxSecretsBytes, secretNameOf } from "./secret-store.ts";

import type { ContainerAppSecret } from "./arm/resources.ts";
import type { EnvFileText, EnvKey, EnvValue } from "./env-files.ts";
import type { Formats } from "./formats.ts";
import type { EnvSummary } from "./plan.ts";
import type { Again, NextStep } from "./next-step.ts";

/** The record's secret; no env key may map to its name. */
export const envRecordSecret = "azine-env-state";

/**
 * Who wrote a key through azine: the login's Entra object ID, and its name
 * (a person's user principal name, a service principal's display name,
 * else its app ID), from the login's token.
 */
export const envWriter = z.object({ objectId: z.string(), name: z.string() });

export type EnvWriter = z.infer<typeof envWriter>;

/** When a write happens and who makes it, as the record keeps it for each key written. */
export type Written = { at: string; by: EnvWriter };

/**
 * One key azine wrote. Fields a later azine adds are kept as they are when
 * this one writes the record back.
 */
const recordedKeySchema = z.looseObject({
  /** The secret the key's env var references; null for a plain env var: an empty value (Azure refuses an empty secret), or another App's address. */
  secret: z.string().nullable(),
  /** The SHA-256 of the value azine wrote, hex. */
  hash: z.string(),
  writtenAt: z.string(),
  writtenBy: envWriter,
});

export type RecordedKey = z.infer<typeof recordedKeySchema>;

/**
 * The record, at the newest version this azine reads, as the reader
 * upgrades an older one to it first and refuses a newer one. Fields a
 * later azine adds, at the top as in each key, are kept as they are when
 * this one writes the record back.
 */
const envRecord = z.looseObject({ version: versionMark, keys: z.record(z.string(), recordedKeySchema) });

export type EnvRecord = z.infer<typeof envRecord>;

/**
 * The record among a Container App's secrets (as `listSecrets` gives
 * them), or null when it has none: an App azine wrote no env to, or one
 * whose record was deleted in the portal. `resource` is the ID of the
 * resource holding it; one this azine can't read is refused
 * (`recordOf`), never read as none.
 */
export function readRecord(secrets: ContainerAppSecret[], resource: string): EnvRecord | null {
  const found = valuedSecret.safeParse(secrets.find((secret) => secret.name === envRecordSecret));

  return found.success ? recordOf(found.data.value, resource) : null;
}

/**
 * The record in the text azine stored it as (a secret's or an app
 * setting's value) on `resource`, or null when there is none. Refused
 * before anything is written: a version above the newest this azine reads
 * is FORMAT_NEWER; a record it can't read at a version it knows is
 * ENV_CONFLICT, as read as empty, a write would drop every value it doesn't
 * list.
 */
export function recordOf(text: string | null | undefined, resource: string, formats: Formats = releaseFormats): EnvRecord | null {
  if (text === null || text === undefined) return null;

  const json = parseJson(text);
  // The version mark alone, read before the rest so a newer record is FORMAT_NEWER whatever its shape.
  const found = recordMarkOf(json);

  refuseNewerFormat({ store: "env-record", found, supported: newestOf(formats, "env-record"), resource });

  // An older record is upgraded to the newest by each step after its own: a malformed one stays as it is, ENV_CONFLICT below.
  const parsed = envRecord.safeParse(upgradedToNewest(formats, "env-record", found, json));

  if (parsed.success) return parsed.data;

  throw new AzineError("ENV_CONFLICT", `azine's env record on ${nameOf(resource)} can't be read, so azine can't tell which values it wrote; nothing was written`, {
    hint: "update azine to the version CI deploys with, then run the same command again",
    details: { resource },
  });
}

/**
 * The record a write sends over `previous` (null: none yet): everything it
 * held, fields and keys this azine doesn't know among them, at the newest
 * version. Its keys are a copy, for the
 * write to change.
 */
export function recordOver(previous: EnvRecord | null, formats: Formats = releaseFormats): EnvRecord {
  return { ...previous, version: newestOf(formats, "env-record"), keys: { ...previous?.keys } };
}

/** A secret `listSecrets` gave a value; a Key Vault reference has none. */
const valuedSecret = z.object({ name: z.string(), value: z.string() });

/** A secret's value as `listSecrets` gave it; null for none (a Key Vault reference has no value). */
export function secretValue(secret: ContainerAppSecret | undefined): string | null {
  return valuedSecret.safeParse(secret).data?.value ?? null;
}

/** What `secrets` hold together, as Azure stores them (a Key Vault reference as nothing); over `maxSecretsBytes`, its caller refuses the write in words of its own. */
export function secretsBytes(secrets: readonly ContainerAppSecret[]): number {
  return secrets.reduce((total, secret) => total + bytesOf(secretValue(secret) ?? ""), 0);
}

/** The first of `keys` whose value is over what one secret may hold (`maxSecretBytes`); its caller words the refusal. */
export function oversized<Key extends { value: string }>(keys: readonly Key[]): Key | undefined {
  return keys.find((key) => bytesOf(key.value) > maxSecretBytes);
}

/** The record's entry for a key written now with `value`, kept in `secret` (null for a plain value): its value's hash, and when and by whom. */
export async function recordedKey(secret: string | null, value: string, written: Written): Promise<RecordedKey> {
  return { secret, hash: await sha256(value), writtenAt: written.at, writtenBy: written.by };
}

/** A key as a Container App holds it: the secret its value is kept in (null for a plain value), and its env var. */
export type KeyWrite = { secret: string | null; env: EnvVar };

/** How a key is written to a Container App: a secret named from it (`names`), referenced by an env var of its own name; an empty value a plain env var, as Azure refuses an empty secret, and so is a `plain` one, which is no secret. */
export function containerAppKeyWrite({ name, value, plain }: EnvValue, names: ReadonlyMap<string, string>): KeyWrite {
  const secret = value === "" || plain === true ? null : (names.get(name) ?? null);

  return { secret, env: secret === null ? { name, value } : { name, secretRef: secret } };
}

/** An env var on the App's container: a reference to a secret, or a plain value. */
export type EnvVar = { name: string; secretRef: string } | { name: string; value: string };

/** What writing keys to a Container App sends: their secrets and the record's, their env vars, and the record. */
export type EnvWrite = { secrets: ContainerAppSecret[]; env: EnvVar[]; record: EnvRecord };

/** A key to write, and the env file it comes from when one gave it, which a refusal's next step names. */
export type KeyToWrite = EnvValue & { file?: string };


/** A key name, as the env files, stdin and the Azure env view take it: letters, digits, `_`, `.` and `-`. */
export const envKeyName = /^[A-Za-z0-9_.-]+$/;

/**
 * Where a Target keeps an App's env: a Container App's secrets, each
 * referenced by an env var of its container (`PORT` azine's own), or a
 * Function App's app settings (`PORT` a key like any other).
 */
export type EnvStore = "secrets" | "app-settings";

/** Whether a store keeps `PORT` as azine's own, never an env key: a Container App's, set to the port it targets. */
export function portIsAzines(store: EnvStore): boolean {
  return store === "secrets";
}

/**
 * The app setting azine keeps its record in on a Function App, written in
 * the same PUT as the keys it records: the name
 * `azine-env-state` maps from, so no Container App key takes it either.
 */
export const envRecordSetting = "AZINE_ENV_STATE";

/** A Function App's names azine keeps for itself, as a refusal lists them: the Functions host's settings, `AzureWebJobsStorage*` (its keyless storage) and the record. */
const appSettingsReserved = ["FUNCTIONS_*", "AzureWebJobsStorage*", envRecordSetting];

/** Whether an app setting is azine's own, never an env key: a reserved prefix or the record, in any case. */
export function isAzinesSetting(name: string): boolean {
  const lower = name.toLowerCase();

  return appSettingsReserved.some((reserved) => {
    const kept = reserved.toLowerCase();

    return kept.endsWith("*") ? lower.startsWith(kept.slice(0, -1)) : lower === kept;
  });
}

/** An app setting's name: letters, digits, `.` and `_` (Learn, "Configure an App Service app", app settings, read 2026-11-20). */
const appSettingName = /^[A-Za-z0-9_.]+$/;

/**
 * What a name is checked against: the App's env vars as Azure has them,
 * each with the secret it references (null for a plain value), the keys
 * added alongside, not yet written, and where the App keeps them (a
 * Container App's secrets unless said).
 */
export type EnvNameContext = { vars: { name: string; secret: string | null }[]; added: string[]; store?: EnvStore };

/** Why a name can't be written: its code, the sentence that says why, and the details its refusal carries. */
export type EnvNameProblem =
  | { code: "ENV_NAME_INVALID"; sentence: string; details: { key: string } }
  | { code: "ENV_NAME_RESERVED"; sentence: string; details: { key: string; reserved?: string[] } }
  | { code: "ENV_NAME_COLLISION"; sentence: string; details: { keys: [string, string]; secret: string } };

/** A `PORT` key on a Container App: azine's own env var. */
export const portReserved: EnvNameProblem = { code: "ENV_NAME_RESERVED", sentence: "PORT is azine's: it is set to the port the Container App targets", details: { key: portKey } };

/** `problem` as the refusal of a write: its code, its sentence and its details, with `next` as the next step; nothing was written. */
export function nameRefusal(problem: EnvNameProblem, next: NextStep): AzineError {
  return new AzineError(problem.code, `${problem.sentence}; nothing was written`, { next, details: problem.details });
}

/**
 * The env-name rule for a Function App's app settings: Azure's name
 * characters, and azine's own names refused; no secret name to collide on, and `PORT` a key like any other.
 */
function appSettingProblem(name: string): EnvNameProblem | null {
  if (!appSettingName.test(name)) return { code: "ENV_NAME_INVALID", sentence: "An app setting's name is letters, digits, _ and .", details: { key: name } };

  if (!isAzinesSetting(name)) return null;

  return {
    code: "ENV_NAME_RESERVED",
    sentence: `${name} is the Function App's own: names starting FUNCTIONS_ or AzureWebJobsStorage, and ${envRecordSetting}, are azine's`,
    details: { key: name, reserved: [...appSettingsReserved] },
  };
}

/**
 * The env-name rule, in one place for the Azure env view while a name is typed
 * and for every write path: outside the key-name rule or mapping to no valid
 * secret name is ENV_NAME_INVALID; PORT or a name mapping to azine's record
 * secret is ENV_NAME_RESERVED; a name mapping to the secret another env var
 * uses, or to the secret name another key (the App's, or one added alongside)
 * maps to, is ENV_NAME_COLLISION. A key is never checked against itself.
 * A Function App's app settings have a rule of their own
 * (`appSettingProblem`). Null when the name can be written.
 */
export function envNameProblem(name: string, against: EnvNameContext): EnvNameProblem | null {
  if (against.store === "app-settings") return appSettingProblem(name);

  if (!envKeyName.test(name)) return { code: "ENV_NAME_INVALID", sentence: "A key name is letters, digits, _, . and -", details: { key: name } };

  if (name === portKey) return portReserved;

  const secret = secretNameOf(name);

  if (secret === null) return { code: "ENV_NAME_INVALID", sentence: `${name} maps to no valid secret name: a key name needs a letter or digit, and at most 253 characters`, details: { key: name } };

  if (secret === envRecordSecret) return { code: "ENV_NAME_RESERVED", sentence: `${name} maps to ${envRecordSecret}, the secret azine keeps its record in`, details: { key: name } };

  const user = against.vars.find((entry) => entry.name !== name && entry.secret === secret);

  if (user !== undefined) return { code: "ENV_NAME_COLLISION", sentence: `${name} maps to the secret ${secret}, which the env var ${user.name} uses`, details: { keys: [user.name, name], secret } };

  const other = [...against.vars.map((entry) => entry.name), ...against.added].find((key) => key !== name && secretNameOf(key) === secret);

  return other === undefined ? null : { code: "ENV_NAME_COLLISION", sentence: `${name} and ${other} both map to the secret name ${secret}`, details: { keys: [other, name], secret } };
}

/** A refusal's next step: what to rename, and in which file, then `again` runs again. */
function nameNext(problem: EnvNameProblem, key: KeyToWrite, keys: KeyToWrite[], vars: EnvNameContext["vars"], again: Again, store: EnvStore = "secrets"): NextStep {
  if (problem.code === "ENV_NAME_RESERVED") return { kind: "env-key-reserved", key: key.name, ...fileOf(key), again };

  if (problem.code === "ENV_NAME_INVALID") return { kind: "env-key-invalid", key: key.name, ...fileOf(key), store, again };

  const [otherName] = problem.details.keys;
  const { secret } = problem.details;

  // A secret an env var of the App references: renaming that one is a change in the portal.
  if (vars.some((entry) => entry.name === otherName && entry.secret === secret)) return { kind: "env-secret-in-portal", other: otherName, secret };

  const other = keys.find((entry) => entry.name === otherName) ?? { name: otherName, value: "" };
  const otherFile = other.file;

  return { kind: "env-keys-collide", key: key.name, ...fileOf(key), other: other.name, ...(otherFile !== undefined && { otherFile }), secret, again };
}

/** `{ file }` for a key a file gave; nothing for one no file gave. */
function fileOf(key: KeyToWrite): { file?: string } {
  return key.file === undefined ? {} : { file: key.file };
}

/**
 * Each key's secret name. The keys are checked in order by the env-name
 * rule against the App's env vars (`vars`, none for a new App) and the
 * keys before them; the first problem is refused with its code, its
 * sentence and a hint naming the key and its file, ending in `nextStep`:
 * what to run once renamed.
 */
export function secretNames(keys: KeyToWrite[], again: Again = "deploy", vars: EnvNameContext["vars"] = []): Map<string, string> {
  const names = new Map<string, string>();

  for (const [index, key] of keys.entries()) {
    const problem = envNameProblem(key.name, { vars, added: keys.slice(0, index).map((entry) => entry.name) });

    if (problem !== null) throw nameRefusal(problem, nameNext(problem, key, keys, vars, again));

    names.set(key.name, secretNameOf(key.name) ?? "");
  }

  return names;
}

/**
 * Refuses the first of `keys` a Function App can't take as an app setting
 * (the env-name rule's app-settings half), with its code, its sentence and
 * a hint naming the key and its file, ending in `nextStep`.
 */
export function checkAppSettingNames(keys: KeyToWrite[], again: Again = "deploy"): void {
  for (const key of keys) {
    const problem = envNameProblem(key.name, { vars: [], added: [], store: "app-settings" });

    if (problem !== null) throw nameRefusal(problem, nameNext(problem, key, keys, [], again, "app-settings"));
  }
}

/**
 * What writing these keys to a new Container App sends: each key a secret
 * referenced by an env var of its own name (an empty value a plain env
 * var), and the record of them, written at `written.at` by `written.by`.
 * Refused before anything is sent, with a next step naming the key and its
 * file: a name with no valid secret name or one shared with another key, a
 * value over 64 KiB, all secrets over 512 KiB.
 */
export async function envWrite(keys: KeyToWrite[], written: Written): Promise<EnvWrite> {
  const names = secretNames(keys);
  const big = oversized(keys);

  if (big !== undefined) {
    throw new AzineError("ENV_TOO_LARGE", `The value of ${big.name} is ${bytesOf(big.value)} bytes, over the ${maxSecretBytes / 1024} KiB a secret may hold; nothing was written`, {
      next: { kind: "env-value-too-large", key: big.name, ...fileOf(big) },
      details: { key: big.name },
    });
  }

  const record = recordOver(null);
  const secrets: ContainerAppSecret[] = [];
  const env: EnvVar[] = [];

  for (const key of keys) {
    const { name, value } = key;
    const write = containerAppKeyWrite(key, names);

    record.keys[name] = await recordedKey(write.secret, value, written);
    env.push(write.env);

    if (write.secret !== null) secrets.push({ name: write.secret, value });
  }

  secrets.push({ name: envRecordSecret, value: JSON.stringify(record) });

  const totalBytes = secretsBytes(secrets);

  if (totalBytes > maxSecretsBytes) {
    throw new AzineError("ENV_TOO_LARGE", `The env's secrets come to ${totalBytes} bytes with azine's record, over the ${maxSecretsBytes / 1024} KiB a Container App's secrets may hold together; nothing was written`, {
      next: { kind: "env-values-too-large", files: [...new Set(keys.flatMap((key) => (key.file === undefined ? [] : [key.file])))] },
      details: { totalBytes },
    });
  }

  return { secrets, env, record };
}

/**
 * Refuses a push of `PORT` (a deploy leaves a `PORT` key in an env file
 * out with a notice; env push refuses it):
 * ENV_NAME_RESERVED naming the key and the file it is in, before anything
 * is read or written. `keys` are the pushed keys, or those a file gave
 * that parsing left out.
 */
export function refusePushedPort(keys: { name: string; file?: string }[], store: EnvStore = "secrets"): void {
  // A Function App's PORT is a key like any other.
  if (!portIsAzines(store)) return;

  const port = keys.find((key) => key.name === portKey);

  if (port !== undefined) throw nameRefusal(portReserved, { kind: "env-key-reserved", key: port.name, ...fileOf({ ...port, value: "" }), again: "same" });
}

/**
 * Checks a new App's env as its first deploy will write it, so a key that
 * can't be written stops the deploy before anything is sent: as `envWrite`
 * does for a Container App, by the app-settings rule for a Function App.
 */
export async function checkFirstEnv(keys: KeyToWrite[], store: EnvStore = "secrets"): Promise<void> {
  if (store === "app-settings") {
    checkAppSettingNames(keys);

    return;
  }

  // A timestamp of the length the write's has, so the record's size is the one sent but for the writer's name; the write checks again.
  await envWrite(keys, { at: new Date(0).toISOString(), by: { objectId: "00000000-0000-0000-0000-000000000000", name: "" } });
}

/**
 * A first deploy's env from the files it reads: the keys, checked now
 * (`checkFirstEnv`), and the Plan's summary of them. A Function App keeps
 * a `PORT` key.
 */
export async function firstDeployEnv(files: EnvFileText[], store: EnvStore = "secrets"): Promise<{ keys: EnvKey[]; summary: EnvSummary }> {
  if (store === "app-settings") {
    const { keys } = parseEnvFiles(files, { keepPort: true });

    await checkFirstEnv(keys, store);

    return { keys, summary: { files: files.map((entry) => entry.file), add: keys.map((key) => key.name), change: [], remove: [] } };
  }

  const { keys, leftOut } = parseEnvFiles(files);

  await checkFirstEnv(keys, store);

  const summary: EnvSummary = { files: files.map((entry) => entry.file), add: keys.map((key) => key.name), change: [], remove: [] };

  if (leftOut.length > 0) summary.notice = `${leftOut.map((key) => `${key.name} in ${key.file}`).join(", ")} is left out: azine sets PORT to the port the App listens on`;

  return { keys, summary };
}
