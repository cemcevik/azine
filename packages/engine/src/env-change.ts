// Env change: the env an App runs with, as Azure has it, and what a change to
// it sends, whatever its Target. Pure: it gets the App's keys, record and the
// way a change is made from its Target's read (`env-apply.ts` reads them) and
// never calls Azure. `env set` and `env rm` change keys the caller names; a
// push diffs the files' keys against Azure and the record (`envDiff`,
// `envPush`) and writes the keys its caller selects. A deploy only names the
// keys the files have and Azure lacks (`envMissing`).

import { z } from "zod";

import { envKeyNames, portKey } from "./env-files.ts";
import { envKeyName, nameRefusal, portIsAzines, portReserved, refusePushedPort } from "./env-record.ts";
import { sha256 } from "./names.ts";
import { AzineError } from "./errors.ts";

import type { EnvFileText, EnvValue } from "./env-files.ts";
import type { EnvRecord, EnvStore, EnvWriter, Written } from "./env-record.ts";
import type { Json } from "./http/send.ts";

/** One env key of the App as Azure has it: its value (null when azine can't read it, as a Key Vault reference), and the secret it references (null for a plain value). */
export type AzureKey = { name: string; value: string | null; secret: string | null };

/**
 * The env of an App as Azure has it, as its Target read it: its keys
 * (the Target's own left out), azine's record of what it wrote (null when
 * it has none), the image the App runs (null when it has none), and what
 * an edit sends as the Target writes it (`change`, after `envEditChange`
 * checked the edit): refused before anything is sent when it can't be
 * written, null when nothing changes. `store`: where the Target keeps the
 * keys, which says whether `PORT` is azine's (a Container App's) or a key.
 */
export type AzureEnv = {
  store: EnvStore;
  keys: AzureKey[];
  record: EnvRecord | null;
  image: string | null;
  change(edit: EnvEdit, written: Written): Promise<EnvChange | null>;
};

/**
 * A key as `env list` shows it: when and by whom azine last wrote it (null
 * for one it never wrote), and whether its value changed in Azure since.
 * All three null when the secret values can't be read. Never its value.
 * `addressOf`: the App whose address the key stands for in azine.json.
 */
export type EnvListed = { name: string; writtenAt: string | null; writtenBy: EnvWriter | null; changedInAzure: boolean | null; addressOf?: string };

/** Keys to set to these values and keys to delete, as `env set` and `env rm` name them. */
export type EnvEdit = { set: EnvValue[]; remove: string[] };

/** What a change does, by key name: added, changed (a new value) and removed. Never values. */
export type EnvChangeSummary = { add: string[]; change: string[]; remove: string[] };

/** A change ready to send: its summary, what the Target sends (the whole Container App to PUT), and whether the App runs a new revision for it or the one serving restarts (only values changed). */
export type EnvChange = EnvChangeSummary & { body: Json; templateChanged: boolean };

/** Every key in Azure as `env list` shows it, in the container's order. */
export async function envListing(azure: AzureEnv): Promise<EnvListed[]> {
  return Promise.all(
    azure.keys.map(async (key) => {
      const recorded = azure.record?.keys[key.name];

      if (recorded === undefined) return { name: key.name, writtenAt: null, writtenBy: null, changedInAzure: false };

      return { name: key.name, writtenAt: recorded.writtenAt, writtenBy: recorded.writtenBy, changedInAzure: key.value === null || (await sha256(key.value)) !== recorded.hash };
    }),
  );
}

/**
 * Every key as `env list` shows it to a login refused the values (its
 * Target's read without them): names only, since the record is a secret too.
 */
export function envNamesListing(names: string[]): EnvListed[] {
  return names.map((name) => ({ name, writtenAt: null, writtenBy: null, changedInAzure: null }));
}

/** A shell variable name: a POSIX `sh` (dash, in Railpack's Debian image) drops any other from what it starts. */
const shellName = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The notice for keys written that aren't shell variable names: Azure holds
 * them as any key, but an app started through `sh` (`npm start`, a shell-form
 * `CMD`) never sees them. Nor does a Railpack App's build, wherever it runs:
 * in Azure no Railpack step mounts such a key (`railpack prepare --env
 * a.b-c=x` records a secret named `a`); on this machine the plan's build step
 * mounts it, but `npm run build` runs the build through `sh`, which drops it
 * (seen 2026-11-16 with Railpack 0.42.0). `keys` as a deploy's notices have
 * them.
 */
export type ShellNameNotice = { kind: "env-not-shell-name"; message: string; keys: { name: string }[] };

/**
 * The notice for the keys among `written` that aren't shell variable
 * names, in their order: none when every one is, so it spreads into a
 * list of notices. `railpack`: the App is built with Railpack, whose
 * build gets every key but runs `npm run build` through `sh` too, so the
 * notice names the build; an env command, which doesn't know how the App
 * is built, leaves it out.
 */
export function shellNameNotices(written: string[], railpack = false): ShellNameNotice[] {
  const notShell = written.filter((name) => !shellName.test(name));

  if (notShell.length === 0) return [];

  const [are, them] = notShell.length === 1 ? ["isn't a shell variable name", "it"] : ["aren't shell variable names", "them"];
  const missedBy = railpack ? "a build or an app run through sh (npm run build, npm start, a shell-form CMD)" : "an app started through sh (npm start, a shell-form CMD)";

  return [{ kind: "env-not-shell-name", message: `${notShell.join(", ")} ${are}: ${missedBy} won't see ${them}`, keys: notShell.map((name) => ({ name })) }];
}

/**
 * `KEY=VALUE` lines, as `env set` reads them from stdin: each value is
 * everything after the first `=`, as it is (no quotes taken off, no `#`
 * comment, no `${…}` expanded), so a value a script prints arrives
 * unchanged; one line per key. Blank lines and lines starting with `#`
 * are skipped; a later line for a key wins. A line that isn't
 * `KEY=VALUE` is INVALID_ARGUMENTS naming its number, never its text.
 */
export function parseEnvLines(text: string): EnvValue[] {
  const keys = new Map<string, string>();

  text.split("\n").forEach((raw, index) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;

    if (line.trim() === "" || line.trimStart().startsWith("#")) return;

    const at = line.indexOf("=");
    const name = at === -1 ? "" : line.slice(0, at).trim();

    if (!envKeyName.test(name)) {
      throw new AzineError("INVALID_ARGUMENTS", `Line ${index + 1} on stdin isn't KEY=VALUE with a key of letters, digits, _, . and -; nothing was written`, {
        next: { kind: "env-set-lines" },
      });
    }

    keys.delete(name);
    keys.set(name, line.slice(at + 1));
  });

  return [...keys].map(([name, value]) => ({ name, value }));
}

/**
 * Refuses an edit that names a key twice, removes `PORT` (ENV_NAME_RESERVED,
 * as setting it is) or removes a key Azure doesn't have; nothing is written.
 */
function checkEdit(azure: AzureEnv, edit: EnvEdit): void {
  const named = [...edit.set.map((key) => key.name), ...edit.remove];

  if (edit.remove.includes(portKey) && portIsAzines(azure.store)) throw nameRefusal(portReserved, { kind: "env-port-removed", key: portKey });

  const twice = named.find((name, index) => named.indexOf(name) !== index);

  if (twice !== undefined) throw new AzineError("INVALID_ARGUMENTS", `${twice} is named twice; nothing was written`, { hint: "name each key once" });

  const missing = edit.remove.filter((name) => !azure.keys.some((key) => key.name === name));

  if (missing.length > 0) {
    throw new AzineError("INVALID_ARGUMENTS", `The App has no env key ${missing.join(", ")}; nothing was written`, {
      next: { kind: "env-keys-unknown", where: "app" },
      details: { keys: missing },
    });
  }
}

/**
 * What an edit sends, as the App's Target writes it (`AzureEnv.change`),
 * once the edit is checked: refused, with nothing written, when it names
 * a key twice, removes `PORT` or removes a key Azure doesn't have. A key
 * set to the value it has, as azine wrote it, changes nothing. Null when
 * nothing changes.
 */
export async function envEditChange(azure: AzureEnv, edit: EnvEdit, written: Written): Promise<EnvChange | null> {
  checkEdit(azure, edit);

  return azure.change(edit, written);
}

/**
 * A key the files would overwrite though Azure's value changed since azine
 * last wrote it (`writtenAt`, by `writtenBy`), or that Azure has and azine
 * never wrote (both null). Never its value.
 */
export type EnvConflict = { name: string; writtenAt: string | null; writtenBy: EnvWriter | null };

/**
 * How the files differ from Azure, by key name, each list in name order:
 * keys to add, keys to change, prune candidates (keys azine wrote that the
 * files no longer set), and conflicts. Never values.
 */
export type EnvDiff = EnvChangeSummary & { conflicts: EnvConflict[] };

/** Keys a choice covers: every one, or the keys named (none for `[]`). */
const keySelection = z.union([z.literal("all"), z.array(z.string())]);

/**
 * What the user chose for a push: the keys to push (`--keys`, or every
 * difference with `--all`; a checklist's ticked rows), the prune
 * candidates to delete (every one with `--prune-env`; a checklist's ticked
 * `−` rows), and for the conflicts selected keep Azure's
 * value (`--env-keep-remote[=keys]`) or use the files' (`--env-overwrite[=keys]`).
 * A key named in one of the last two wins over the other's `all`.
 */
export const envPushChoices = z.object({ keys: keySelection, prune: keySelection, keepRemote: keySelection, overwrite: keySelection });

export type EnvPushChoices = z.infer<typeof envPushChoices>;

/**
 * A push worked out: the diff, the change to send (null when nothing
 * changes), its summary, and the env the App has once it is applied (the
 * values the build gets).
 */
export type EnvPush = { diff: EnvDiff; change: EnvChange | null; summary: EnvChangeSummary; values: EnvValue[] };

/** Names in code-point order, as the diffs list keys. */
export const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The files' keys against Azure's and azine's record: a key Azure lacks is
 * added; one whose Azure value is still what azine last wrote is changed; one
 * whose Azure value changed since, that azine never wrote, or whose value
 * azine can't read (a Key Vault reference) is a conflict; a key azine wrote
 * that the files lack is a prune candidate; any other key Azure has is left
 * alone. Nothing earlier pushes chose is remembered: every diff is worked out
 * afresh.
 */
export async function envDiff(azure: AzureEnv, files: EnvValue[]): Promise<EnvDiff> {
  const diff: EnvDiff = { add: [], change: [], remove: [], conflicts: [] };

  for (const key of files) {
    if (key.name === portKey && portIsAzines(azure.store)) continue;

    const has = azure.keys.find((entry) => entry.name === key.name);

    if (has === undefined) {
      diff.add.push(key.name);
      continue;
    }

    if (has.value === key.value) continue;

    const recorded = azure.record?.keys[key.name];

    if (recorded !== undefined && has.value !== null && (await sha256(has.value)) === recorded.hash) diff.change.push(key.name);
    else diff.conflicts.push({ name: key.name, writtenAt: recorded?.writtenAt ?? null, writtenBy: recorded?.writtenBy ?? null });
  }

  for (const key of azure.keys) {
    if (azure.record?.keys[key.name] !== undefined && !files.some((entry) => entry.name === key.name)) diff.remove.push(key.name);
  }

  return {
    add: diff.add.toSorted(byName),
    change: diff.change.toSorted(byName),
    remove: diff.remove.toSorted(byName),
    conflicts: diff.conflicts.toSorted((a, b) => byName(a.name, b.name)),
  };
}

/** Whether a selection covers this key: `all`, or by name. */
function selects(selection: EnvPushChoices["keys"], name: string): boolean {
  return selection === "all" || selection.includes(name);
}

/** Whether a conflict choice covers this key: by name, or `all` unless the other choice names it. */
export function covers(selection: EnvPushChoices["keepRemote"], other: EnvPushChoices["keepRemote"], name: string): boolean {
  if (Array.isArray(selection)) return selection.includes(name);

  return !(Array.isArray(other) && other.includes(name));
}

/**
 * A push of the files' keys: the diff, and the change that writes the
 * selected adds, changes and conflicts overwritten, and deletes the prune
 * candidates `prune` selects (never a key azine didn't write). A selected conflict kept is left out, and
 * nothing is remembered of it. Refused with nothing written: a `PORT`
 * key (ENV_NAME_RESERVED), a key selected by name that the files don't
 * set (INVALID_ARGUMENTS), and a selected conflict no choice covers
 * (ENV_CONFLICT, naming the keys and when and by whom azine wrote them).
 */
export async function envPush(azure: AzureEnv, files: EnvValue[], choices: EnvPushChoices, written: Written): Promise<EnvPush> {
  refusePushedPort(files, azure.store);

  const unknown = choices.keys === "all" ? [] : choices.keys.filter((name) => !files.some((key) => key.name === name));

  if (unknown.length > 0) {
    throw new AzineError("INVALID_ARGUMENTS", `--keys names ${unknown.join(", ")}, which the env files don't set; nothing was written`, {
      next: { kind: "env-keys-unset" },
      details: { keys: unknown },
    });
  }

  const diff = await envDiff(azure, files);
  const selected = diff.conflicts.filter((entry) => selects(choices.keys, entry.name));
  const overwrite = selected.filter((entry) => covers(choices.overwrite, choices.keepRemote, entry.name));
  const open = selected.filter((entry) => !overwrite.includes(entry) && !covers(choices.keepRemote, choices.overwrite, entry.name));

  if (open.length > 0) {
    const names = open.map((entry) => entry.name);
    const one = open.length === 1;

    throw new AzineError(
      "ENV_CONFLICT",
      `${names.join(", ")} ${one ? "was" : "were"} changed or created in Azure since azine last wrote ${one ? "it" : "them"}, and the env files set ${one ? "it" : "them"} otherwise; nothing was written`,
      {
        next: { kind: "env-conflict", keys: names },
        details: { keys: open },
      },
    );
  }

  const writes = new Set([...diff.add, ...diff.change].filter((name) => selects(choices.keys, name)).concat(overwrite.map((entry) => entry.name)));
  const set = files.filter((key) => writes.has(key.name));
  const remove = diff.remove.filter((name) => selects(choices.prune, name));
  const change = await envEditChange(azure, { set, remove }, written);
  const values = [...azure.keys.flatMap((key) => (key.value === null || writes.has(key.name) || remove.includes(key.name) ? [] : [{ name: key.name, value: key.value }])), ...set];
  const summary = change === null ? { add: [], change: [], remove: [] } : { add: change.add, change: change.change, remove: change.remove };

  return { diff, change, summary, values };
}

/**
 * A push's choices made before a checklist is shown (the CLI's flags): `keys` is
 * null when the checklist asks which rows to push.
 */
export type EnvPushGiven = Omit<EnvPushChoices, "keys"> & { keys: EnvPushChoices["keys"] | null };

/** Whether a conflict is settled by `given`: kept or overwritten by a choice that covers it. */
function settled(given: EnvPushGiven, name: string): boolean {
  return covers(given.keepRemote, given.overwrite, name) || covers(given.overwrite, given.keepRemote, name);
}

/**
 * The diff's rows a push's checklist asks about, by key name: those
 * `given` leaves open. Without `keys`, every add, change and conflict
 * not settled; with `keys`, only the conflicts they select that no choice
 * settles; without `prune: "all"`, every prune candidate.
 */
export function askedPushRows(diff: EnvDiff, given: EnvPushGiven): string[] {
  const open = diff.conflicts.flatMap((entry) => (settled(given, entry.name) ? [] : [entry.name]));
  const pushed = given.keys === null ? [...diff.add, ...diff.change, ...open] : open.filter((name) => selects(given.keys ?? [], name));

  return [...pushed, ...(given.prune === "all" ? [] : diff.remove)];
}

/**
 * A push's choices from `given` and the checklist of `asked` rows: a
 * ticked add or change is pushed, a ticked conflict overwritten (an
 * unticked one asked keeps Azure's value), a ticked prune candidate deleted.
 */
export function tickedPushChoices(diff: EnvDiff, given: EnvPushGiven, asked: string[], ticked: string[]): EnvPushChoices {
  const removed = ticked.filter((name) => diff.remove.includes(name));
  const pushed = ticked.filter((name) => !removed.includes(name));
  const conflicts = asked.filter((name) => diff.conflicts.some((entry) => entry.name === name));
  const plus = (selection: EnvPushChoices["keys"], names: string[]): EnvPushChoices["keys"] => (selection === "all" ? "all" : [...selection, ...names]);

  return {
    keys: given.keys ?? pushed,
    prune: plus(given.prune, removed),
    keepRemote: plus(given.keepRemote, conflicts.filter((name) => !ticked.includes(name))),
    overwrite: plus(given.overwrite, conflicts.filter((name) => ticked.includes(name))),
  };
}

/** A key an env file names that Azure lacks, and the first file naming it. */
export type EnvMissingKey = { name: string; file: string };

/**
 * The deploy's hint: the keys `files` name that `inAzure` lacks, `PORT`
 * aside, each once with the first file naming it, in the files' order. Names
 * only: no value is read or expanded, so an example file's odd line never
 * stops a deploy.
 */
export function envMissing(files: EnvFileText[], inAzure: string[], store: EnvStore = "secrets"): EnvMissingKey[] {
  const named = new Map<string, string>();

  for (const { file, text } of files) {
    for (const name of envKeyNames(text)) {
      if ((name !== portKey || !portIsAzines(store)) && !inAzure.includes(name) && !named.has(name)) named.set(name, file);
    }
  }

  return [...named].map(([name, file]) => ({ name, file }));
}
