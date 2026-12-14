// Env pull: Azure's keys against a local env file, and the file's text with
// the keys chosen written into it. Pure: the caller reads the App
// (env-apply.ts) and the file, and writes the text. A value written here
// reads back through env-files.ts's parser as Azure has it, or it is skipped,
// never written otherwise.

import { byName } from "./env-change.ts";
import { envFileValue, envFileWith, parseEnvFiles } from "./env-files.ts";
import { portIsAzines } from "./env-record.ts";
import { AzineError } from "./errors.ts";

import type { AzureEnv } from "./env-change.ts";
import type { EnvFileText } from "./env-files.ts";

/** What a pull reads from: an App's keys as its Target read them, or the env holder's values for a scope, and where they are kept. */
export type PullSource = Pick<AzureEnv, "store" | "keys">;

/** A key Azure has that a pull leaves out: a Key Vault reference, which azine can't read, or a value no env file line reads back unchanged. */
export type EnvSkipped = { name: string; reason: "key-vault-reference" | "not-writable" };

/** A pull's rows, by key name: Azure's keys the file lacks (`+`) and has otherwise (`~`, replacing the local value), and the keys skipped. Never values. */
export type EnvPullDiff = { add: string[]; change: string[]; skipped: EnvSkipped[] };

/** A pull worked out: the keys it adds to the file and changes in it, those skipped, and the file's new text. */
export type EnvPulled = EnvPullDiff & { text: string };

/**
 * Azure's keys (`PORT` and the record aside) against the file's values as
 * the parser reads them, expanded: a key the file lacks is added, one it
 * has otherwise changed, one it has the same not shown. A key whose value
 * azine can't read or write to a file is skipped. Each list in name order.
 */
export function envPullDiff(azure: PullSource, file: EnvFileText | null): EnvPullDiff {
  const local = new Map(file === null ? [] : parseEnvFiles([file], { keepPort: !portIsAzines(azure.store) }).keys.map((key) => [key.name, key.value]));
  const diff: EnvPullDiff = { add: [], change: [], skipped: [] };

  for (const key of azure.keys.toSorted((a, b) => byName(a.name, b.name))) {
    if (key.value === null) diff.skipped.push({ name: key.name, reason: "key-vault-reference" });
    else if (envFileValue(key.value) === null) diff.skipped.push({ name: key.name, reason: "not-writable" });
    else if (!local.has(key.name)) diff.add.push(key.name);
    else if (local.get(key.name) !== key.value) diff.change.push(key.name);
  }

  return diff;
}

/** Refuses keys named that Azure doesn't have (`PORT` among them): INVALID_ARGUMENTS, so a typo never passes as nothing to do. */
export function checkPullKeys(azure: PullSource, keys: "all" | string[]): void {
  const unknown = keys === "all" ? [] : keys.filter((name) => !azure.keys.some((key) => key.name === name));

  if (unknown.length > 0) {
    throw new AzineError("INVALID_ARGUMENTS", `--keys names ${unknown.join(", ")}, which the App doesn't have; nothing was written`, {
      next: { kind: "env-keys-unknown", where: "pull" },
      details: { keys: unknown },
    });
  }
}

/**
 * A pull of the keys `keys` selects (every one with `all`) into the file
 * (null: none yet): their differences written, every other line kept, and
 * the selected keys that are skipped. Keys named are checked first
 * (`checkPullKeys`).
 */
export function envPull(azure: PullSource, file: EnvFileText | null, keys: "all" | string[]): EnvPulled {
  checkPullKeys(azure, keys);

  const selected = (name: string) => keys === "all" || keys.includes(name);
  const diff = envPullDiff(azure, file);
  const add = diff.add.filter(selected);
  const change = diff.change.filter(selected);
  const values = [...add, ...change].toSorted(byName).map((name) => ({ name, value: azure.keys.find((key) => key.name === name)?.value ?? "" }));

  return { add, change, skipped: diff.skipped.filter((entry) => selected(entry.name)), text: envFileWith(file?.text ?? null, values) };
}
