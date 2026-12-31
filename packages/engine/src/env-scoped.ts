// Env commands with scopes: `env set` and `env rm` on every place a key
// applies, or on one scope (`--prod`, `--preview [branch]`,
// `--development`), and what `env list` shows of a scope the env holder
// keeps. Production's values stay on production's App; Preview, branch and
// Development values on the env holder; each running Preview holds copies,
// written here without a redeploy. A branch's own value wins over the
// all-Previews one, so a change to the all-Previews value leaves alone the
// Previews of branches that have their own. Everything is checked before the
// first write.

import { readDeployedEnv, writeEnvChange } from "./env-apply.ts";
import { nameOf } from "./arm/resources.ts";
import { byName, covers, envEditChange } from "./env-change.ts";
import { envScopes, heldScopes, holderSecrets, readHolder, writeHolder } from "./env-holder.ts";
import { sha256 } from "./names.ts";
import { AzineError } from "./errors.ts";
import { targetOf } from "./target.ts";

import type { ArmClient } from "./arm/client.ts";
import type { CloudProfile } from "./cloud.ts";
import type { EngineDeps } from "./deps.ts";
import type { EnvApplied, DeployedApp } from "./env-apply.ts";
import type { AzureEnv, EnvChange, EnvEdit, EnvListed, EnvPushChoices } from "./env-change.ts";
import type { EnvValue } from "./env-files.ts";
import type { EnvScope, HeldPlace, HeldValue, HeldWrite } from "./env-holder.ts";
import type { EnvWriter, Written } from "./env-record.ts";
import type { PreviewStage } from "./stage.ts";

/**
 * Where an env command acts: `all` (no scope flag), every place the key
 * applies; one scope; or one branch's own Preview value.
 */
export type EnvPlace = { kind: "all" } | { kind: "production" } | { kind: "preview" } | { kind: "development" } | { kind: "branch"; branch: string };

/** A running Preview of the App: its Stage and its own resource as an env command writes it. */
export type RunningPreview = { stage: PreviewStage; target: DeployedApp };

/** A value taken off the env holder: its App, place and key. */
type HeldKey = { app: string; place: HeldPlace; name: string };

/** What a scoped change did: production's App (null when untouched), the env holder's values set and taken off, each running Preview changed, and the keys by name (added where no place written had them, changed, removed). */
export type ScopedApplied = {
  production: EnvApplied | null;
  held: HolderChange;
  previews: { stage: PreviewStage; target: DeployedApp; applied: EnvApplied }[];
  keys: { add: string[]; change: string[]; remove: string[] };
};

/**
 * Where a scoped change goes: production's App, the env holder's ID, the
 * App's running Previews, and each key's scopes as azine.json records them
 * (a key with none recorded is Production's alone).
 */
export type ScopedAt = { production: DeployedApp; holder: string; projectId: string; previews: RunningPreview[]; scopes: Record<string, readonly EnvScope[]>; /** The address a key stands for in a Preview, for one that stands for another App's: what its branch's own value gives way to once it goes. */ addressIn?: (name: string, stage: PreviewStage) => EnvValue | undefined };

type ApplyDeps = Pick<EngineDeps, "clock" | "fetch" | "logger">;

// The scope rules: pure, so every caller applies the same ones.

/** Each key's scopes as azine.json's `apps[].env` records them, by key name; a key with none is Production's alone. */
export type KeyScopes = Record<string, EnvScope[]>;

/** Keys whose scopes are recorded anew, by name: undefined takes the key's entry off. */
export type ScopesChange = ReadonlyMap<string, readonly EnvScope[] | undefined>;

/** Held keys by the scope they went to (`preview`, `development`, `branch`), each name once. */
export type HeldByScope = Partial<Record<HeldPlace["scope"], string[]>>;

/**
 * The scopes an App's keys can be given, by where it runs, as its Target's
 * `keyScopes` says: a Container App's and a Function App's every scope;
 * a job's Production and Development, as a job runs in no Preview.
 */
export function keyScopesFor(app: Parameters<typeof targetOf>[0]): readonly EnvScope[] {
  return targetOf(app).keyScopes;
}

/**
 * The scope columns a grid asks an App's keys in: its `keyScopesFor`,
 * Preview left out while the Project's Previews are off. env's grids and
 * a first deploy's share it. `holder` says whether the env holder is
 * there: an env command never makes it, so without it Preview and
 * Development are left out too; a deploy, which makes it, leaves this out.
 */
export function askedScopesFor(app: Parameters<typeof targetOf>[0], previewsOn: boolean, holder = true): readonly EnvScope[] {
  return keyScopesFor(app).filter((scope) => (scope !== "preview" || previewsOn) && (holder || !heldScopes.includes(scope)));
}

/** An App as a scope refusal names it: its name and where it runs. */
type ScopedApp = Parameters<typeof targetOf>[0] & { name: string };

/** A scope as a sentence and a grid's heading name it. */
export const scopeNames: Readonly<Record<EnvScope, string>> = { production: "Production", preview: "Preview", development: "Development" };

/** A scope as `--scope` takes it. */
export const scopeWords: Readonly<Record<EnvScope, string>> = { production: "prod", preview: "preview", development: "development" };

/** Why the App's keys lack `scope`, as its Target says it: a job's Preview; null when the Target gives no reason. */
function lacking(app: ScopedApp, scope: EnvScope): { is: string; because: string } | null {
  return scope === "preview" ? (targetOf(app).noPreview ?? null) : null;
}

/**
 * Refuses a scope flag naming a scope the App's keys can't take:
 * `--preview [branch]` on a job's key, before anything is read or written.
 * `said` overrides what was left alone and the hint (`env pull`
 * writes nothing and takes no `--development`).
 */
export function refuseMissingScope(app: ScopedApp, place: EnvPlace, said: { done?: string; hint?: string } = {}): void {
  const scope = place.kind === "all" ? null : place.kind === "branch" ? "preview" : place.kind;
  const scopes = keyScopesFor(app);

  if (scope === null || scopes.includes(scope)) return;

  const why = lacking(app, scope);
  const others = scopes.toReversed();

  throw new AzineError("INVALID_ARGUMENTS", `${why === null ? `${app.name}'s` : `${app.name} is ${why.is}, and ${why.because}, so its`} env keys have no ${scopeNames[scope]} scope; ${said.done ?? "nothing was read or written"}`, {
    ...(said.hint === undefined ? { next: { kind: "env-scope-flags", scopes: others } } : { hint: said.hint }),
    details: { app: app.name, scope },
  });
}

/**
 * Refuses `--scope` naming a scope the App's keys can't take: `env set`
 * and `env push` say so before anything is written; a deploy trims it to
 * the App's instead.
 */
export function refuseMissingScopes(app: ScopedApp, given: readonly EnvScope[]): void {
  const scopes = keyScopesFor(app);
  const missing = given.find((scope) => !scopes.includes(scope));

  if (missing === undefined) return;

  const why = lacking(app, missing);

  throw new AzineError("INVALID_ARGUMENTS", `--scope ${given.map((scope) => scopeWords[scope]).join(",")} names ${scopeWords[missing]}, which ${app.name}'s keys don't have${why === null ? "" : `: ${why.because}`}; nothing was written`, {
    next: { kind: "env-scope-use", scopes: [...scopes] },
    details: { app: app.name, scope: missing },
  });
}

/** A key with no scopes recorded: Production's alone. */
const productionOnly: readonly EnvScope[] = ["production"];

/** A key's scopes: those recorded, else Production alone (a key never given scopes). */
export function scopesOf(scopes: Readonly<Record<string, readonly EnvScope[]>>, name: string): readonly EnvScope[] {
  return scopes[name] ?? productionOnly;
}

/** Whether a key's value goes to production's App. */
export function isOnProduction(scopes: Readonly<Record<string, readonly EnvScope[]>>, name: string): boolean {
  return scopesOf(scopes, name).includes("production");
}

/** Keys with where each applies, as a sentence: `A applies to Production, B to Production and Preview`. */
function whereKeysApply(keys: readonly { name: string; scopes: readonly EnvScope[] }[]): string {
  return keys.map((key, index) => `${key.name} ${index === 0 ? "applies to" : "to"} ${key.scopes.map((scope) => scopeNames[scope]).join(" and ")}`).join(", ");
}

/** The keys with their scopes, as a refusal names them. */
function withScopes(names: readonly string[], recorded: Readonly<KeyScopes>): { name: string; scopes: EnvScope[] }[] {
  return names.map((name) => ({ name, scopes: [...scopesOf(recorded, name)] }));
}

/**
 * Refuses `--scope` for keys that have other scopes, before anything is
 * written: `--scope` gives a new key its scopes, and never moves a key, so
 * the write would go where the key applies and not where the person said.
 * `keys` are those that stand already, on production's App or in
 * azine.json; one with no scopes recorded is Production's alone.
 */
export function refuseOtherScopes(app: string, command: "set" | "push", keys: readonly string[], recorded: Readonly<KeyScopes>, given: readonly EnvScope[]): void {
  const others = withScopes(keys, recorded).filter((key) => key.scopes.length !== given.length || !key.scopes.every((scope) => given.includes(scope)));

  if (others.length === 0) return;

  throw new AzineError("INVALID_ARGUMENTS", `--scope ${given.map((scope) => scopeWords[scope]).join(",")} can't change where a key applies, and ${whereKeysApply(others)}; nothing was written`, {
    next: { kind: "env-scope-one", command, scopes: [...given] },
    details: { app, reason: "key-has-scopes", keys: others, scope: [...given] },
  });
}

/** Refuses a push of keys azine.json keeps off Production: a push compares the files with production's App, so it would write none of them. */
export function refuseOffProduction(app: string, keys: readonly string[], recorded: Readonly<KeyScopes>): void {
  const off = withScopes(keys, recorded).filter((key) => !key.scopes.includes("production"));

  if (off.length === 0) return;

  throw new AzineError("INVALID_ARGUMENTS", `azine env push writes the keys production has, and ${whereKeysApply(off)}; nothing was written`, {
    next: { kind: "env-off-production" },
    details: { app, reason: "not-on-production", keys: off },
  });
}

/** The keys whose value goes to production's App: those ticked for Production. */
export function productionKeys<T extends { name: string }>(keys: readonly T[], scopes: Readonly<KeyScopes>): T[] {
  return keys.filter((key) => isOnProduction(scopes, key.name));
}

/** The keys azine.json records on Production and not for Preview, by name: those a Preview lacks of production's env. */
export function productionOnlyKeyNames(scopes: Readonly<KeyScopes> | undefined): string[] {
  return Object.entries(scopes ?? {}).flatMap(([name, keyScopes]) => (keyScopes.includes("production") && !keyScopes.includes("preview") ? [name] : []));
}

/** The values a key ticked for Preview or Development puts on the env holder, for `app`. */
export function heldWrites(app: string, keys: readonly EnvValue[], scopes: Readonly<Record<string, readonly EnvScope[]>>): HeldWrite[] {
  return keys.flatMap((key) => heldPlaces(scopesOf(scopes, key.name)).map((place) => ({ app, place, name: key.name, value: key.value })));
}

/** Whether a key is ticked for a scope the env holder keeps. */
export function anyHeld(scopes: Readonly<KeyScopes>): boolean {
  return Object.values(scopes).some((entry) => entry.some((scope) => heldScopes.includes(scope)));
}

/** Every key with the same scopes: `--scope`'s, or Production alone. */
export function sameScopes(keys: readonly string[], scopes: readonly EnvScope[]): KeyScopes {
  return Object.fromEntries(keys.map((key) => [key, [...scopes]]));
}

/** A key's scopes once `place` is added to them (a scope flag on a key without that scope); unchanged for every scope and a branch's own value. */
export function withPlace(scopes: readonly EnvScope[] | undefined, place: EnvPlace): EnvScope[] | undefined {
  if (place.kind === "all" || place.kind === "branch") return scopes === undefined ? undefined : [...scopes];

  const added = new Set([...(scopes ?? []), place.kind]);

  return envScopes.filter((scope) => added.has(scope));
}

/** A key's scopes once `place` is taken off them; undefined when none is left (azine.json then has no entry for it). */
export function withoutPlace(scopes: readonly EnvScope[] | undefined, place: EnvPlace): EnvScope[] | undefined {
  if (place.kind === "all") return undefined;

  if (place.kind === "branch") return scopes === undefined ? undefined : [...scopes];

  const left = (scopes ?? []).filter((scope) => scope !== place.kind);

  return left.length === 0 ? undefined : left;
}

/** Each key's scopes once a scoped change is written: those just chosen for keys that had none, a scope flag's added to a key set or taken off a key removed, a key removed everywhere gone. A branch's own values aren't recorded. */
export function scopesAfter(edit: EnvEdit, place: EnvPlace, scopes: Readonly<KeyScopes>, chosen: Readonly<KeyScopes>): ScopesChange {
  if (place.kind === "branch") return new Map();

  const set = place.kind === "all" ? Object.entries(chosen) : edit.set.map((key): [string, EnvScope[] | undefined] => [key.name, withPlace(scopes[key.name], place)]);
  const removed = edit.remove.flatMap((name): [string, EnvScope[] | undefined][] => (place.kind === "all" || scopes[name] !== undefined ? [[name, withoutPlace(scopes[name], place)]] : []));

  return new Map([...set, ...removed]);
}

/** Whether any key named reaches the running Previews: a Preview scope flag, or with none a key whose scopes name Preview. */
export function reachesPreviews(edit: EnvEdit, place: EnvPlace, scopes: Readonly<KeyScopes>): boolean {
  const named = [...edit.set.map((key) => key.name), ...edit.remove];

  return place.kind === "preview" || place.kind === "branch" || (place.kind === "all" && named.some((name) => scopesOf(scopes, name).includes("preview")));
}

/** Held keys by the scope they went to, each name once; null when there are none. */
export function heldByScope(values: readonly { place: HeldPlace; name: string }[]): HeldByScope | null {
  const byScope: HeldByScope = {};

  for (const value of values) {
    const names = byScope[value.place.scope] ?? [];

    if (!names.includes(value.name)) names.push(value.name);

    byScope[value.place.scope] = names;
  }

  return Object.keys(byScope).length === 0 ? null : byScope;
}

/** The holder places a key's scopes name: Preview and Development. */
function heldPlaces(scopes: readonly EnvScope[]): HeldPlace[] {
  return scopes.flatMap((scope): HeldPlace[] => (scope === "preview" ? [{ scope: "preview" }] : scope === "development" ? [{ scope: "development" }] : []));
}

/** Whether two held places are the same. */
function samePlace(one: HeldPlace, other: HeldPlace): boolean {
  return one.scope === other.scope && (one.scope !== "branch" || (other.scope === "branch" && one.branch === other.branch));
}

/** The holder place a single-scope `place` names, or null for production and `all`. */
function heldPlaceOf(place: EnvPlace): HeldPlace | null {
  return place.kind === "preview" || place.kind === "development" ? { scope: place.kind } : place.kind === "branch" ? { scope: "branch", branch: place.branch } : null;
}

/** A held place's values as a message names them: `all-Previews values`, `fix-login's own Preview values`. */
function placeNoun(place: HeldPlace): string {
  return place.scope === "preview" ? "all-Previews values" : place.scope === "development" ? "Development values" : `${place.branch}'s own Preview values`;
}

/** The holder's values of one App at one place. */
function valuesAt(held: readonly HeldValue[], app: string, place: HeldPlace): HeldValue[] {
  return held.filter((value) => value.app === app && samePlace(value.place, place));
}

/** Whether `branch` has its own Preview value of `name` for `app`. */
function ownOf(held: readonly HeldValue[], app: string, branch: string, name: string): boolean {
  return held.some((value) => value.app === app && value.name === name && value.place.scope === "branch" && value.place.branch === branch);
}

/** What production's App gets: the keys the place sends there. */
function productionEdit(edit: EnvEdit, place: EnvPlace, at: ScopedAt, production: AzureEnv | null): EnvEdit {
  if (place.kind === "production") return edit;

  if (place.kind !== "all" || production === null) return { set: [], remove: [] };

  const has = (name: string) => production.keys.some((key) => key.name === name);

  return { set: edit.set.filter((key) => isOnProduction(at.scopes, key.name)), remove: edit.remove.filter(has) };
}

/** Values the env holder gets set and taken off. */
type HolderChange = { set: HeldWrite[]; remove: HeldKey[] };

/** What the env holder gets: values set at each place the key applies, and those taken off. */
function holderChange(edit: EnvEdit, place: EnvPlace, at: ScopedAt, held: readonly HeldValue[]): HolderChange {
  const app = at.production.app;
  const one = heldPlaceOf(place);

  if (place.kind === "production") return { set: [], remove: [] };

  if (one !== null) {
    return { set: edit.set.map((key) => ({ app, place: one, name: key.name, value: key.value })), remove: edit.remove.map((name) => ({ app, place: one, name })) };
  }

  // Every place the key applies; a removal takes it off wherever the holder has it but a branch's own, which lives and dies with its branch.
  // One set to another App's address loses its all-Previews value, as each Preview works its own out.
  const addressed = edit.set.flatMap((key) => (key.plain === true ? valuesAt(held, app, { scope: "preview" }).filter((value) => value.name === key.name) : []));

  return {
    set: heldWrites(app, edit.set.filter((key) => key.plain !== true), at.scopes),
    remove: [...edit.remove.flatMap((name) => held.flatMap((value): HeldKey[] => (value.app === app && value.name === name && value.place.scope !== "branch" ? [{ app, place: value.place, name }] : []))), ...addressed.map(({ place: from, name }): HeldKey => ({ app, place: from, name }))],
  };
}

/** What a running Preview gets, its branch's own values winning over the all-Previews ones. */
function previewEdit(edit: EnvEdit, place: EnvPlace, at: ScopedAt, held: readonly HeldValue[], preview: RunningPreview, azure: AzureEnv): EnvEdit {
  const app = at.production.app;
  const { branch } = preview.stage;
  const has = (name: string) => azure.keys.some((key) => key.name === name);
  const notOwn = (name: string) => !ownOf(held, app, branch, name);

  if (place.kind === "branch") {
    if (place.branch !== branch) return { set: [], remove: [] };

    // The branch's own value gone: the all-Previews value takes its place, else the key goes.
    const shared = (name: string): EnvValue | undefined => at.addressIn?.(name, preview.stage) ?? valuesAt(held, app, { scope: "preview" }).find((value) => value.name === name);

    const back = edit.remove.flatMap((name) => {
      const value = shared(name);

      return value === undefined ? [] : [{ name, value: value.value, ...(value.plain === true && { plain: true as const }) }];
    });

    return { set: [...edit.set, ...back], remove: edit.remove.filter((name) => shared(name) === undefined && has(name)) };
  }

  if (place.kind === "preview") return { set: edit.set.filter((key) => notOwn(key.name)), remove: edit.remove.filter((name) => notOwn(name) && has(name)) };

  if (place.kind === "all") {
    return {
      set: edit.set.filter((key) => scopesOf(at.scopes, key.name).includes("preview") && notOwn(key.name)).map((key) => (key.plain === true ? (at.addressIn?.(key.name, preview.stage) ?? key) : key)),
      remove: edit.remove.filter((name) => scopesOf(at.scopes, name).includes("preview") && notOwn(name) && has(name)),
    };
  }

  return { set: [], remove: [] };
}

/** INVALID_ARGUMENTS for keys `env rm` names that aren't where it removes them. */
function notThere(names: string[], where: string): AzineError {
  return new AzineError("INVALID_ARGUMENTS", `No env key ${names.join(", ")} in ${where}; nothing was written`, { next: { kind: "env-keys-unknown", where: "scope" }, details: { keys: names } });
}

/** NOT_DEPLOYED: the env holder isn't there, nothing written (env commands never make it). */
export function holderMissing(id: string): AzineError {
  return new AzineError("NOT_DEPLOYED", `The env holder ${nameOf(id)} isn't there to hold Preview and Development values; nothing was written`, {
    next: { kind: "make-env-holder" },
    details: { resource: id },
  });
}

/**
 * `env set` and `env rm` with a scope (`place`): reads production's App
 * when the place reaches it, the env holder when it does or a running
 * Preview is to be updated, and each running Preview the change reaches;
 * checks every write (key names, sizes, keys removed that aren't there)
 * before the first; then writes production's App, the holder, and each
 * running Preview in turn. A holder that isn't there when the change needs
 * it is NOT_DEPLOYED, nothing written.
 */
export async function applyScopedEdit(arm: ArmClient, deps: ApplyDeps, cloud: CloudProfile, at: ScopedAt, edit: EnvEdit, place: EnvPlace, by: EnvWriter): Promise<ScopedApplied> {
  const written: Written = { at: new Date(deps.clock.now()).toISOString(), by };
  const reachesProduction = place.kind === "production" || place.kind === "all";
  const production = reachesProduction ? await readDeployedEnv(arm, at.production) : null;
  // The holder is needed by a held scope, or with no scope flag by a key whose scopes name Preview or Development; a Production-only change never reads it.
  const named = [...edit.set.map((key) => key.name), ...edit.remove];
  const needsHolder = place.kind === "all" ? named.some((name) => heldPlaces(scopesOf(at.scopes, name)).length > 0) : place.kind !== "production";
  const held = needsHolder ? await readHolder(arm, at.holder, at.projectId) : [];

  // Another App's address never goes on the holder, so setting one needs none.
  if (held === null && (edit.remove.length > 0 || edit.set.some((key) => key.plain !== true))) throw holderMissing(at.holder);

  const current = held ?? [];
  const toHold = holderChange(edit, place, at, current);
  const toProduction = productionEdit(edit, place, at, production);

  // Removals: the place must have each key; with no scope flag, somewhere must.
  const one = heldPlaceOf(place);

  if (one !== null) {
    const missing = edit.remove.filter((name) => !valuesAt(current, at.production.app, one).some((value) => value.name === name));

    if (missing.length > 0) throw notThere(missing, `${at.production.app}'s ${placeNoun(one)}`);
  }

  if (place.kind === "all") {
    const missing = edit.remove.filter((name) => !toProduction.remove.includes(name) && !toHold.remove.some((value) => value.name === name));

    if (missing.length > 0) throw notThere(missing, `${at.production.app} or its Preview and Development values`);
  }

  const productionChange = production === null || toProduction.set.length + toProduction.remove.length === 0 ? null : await envEditChange(production, toProduction, written);
  const holderTouched = toHold.set.length + toHold.remove.length > 0;

  // The holder's write checked before anything is sent: sizes refuse it whole.
  if (holderTouched) await holderSecrets(current, toHold, written);

  // The held values once written, so a Preview whose branch's own value goes gets the all-Previews one.
  const after = [...current.filter((value) => !toHold.remove.some((gone) => gone.name === value.name && samePlace(gone.place, value.place)) && !toHold.set.some((set) => set.name === value.name && samePlace(set.place, value.place))), ...toHold.set.map((value) => ({ ...value, writtenAt: written.at, writtenBy: by }))];
  const previewChanges: { preview: RunningPreview; azure: AzureEnv; change: EnvChange }[] = [];

  for (const preview of at.previews) {
    if (place.kind === "branch" && place.branch !== preview.stage.branch) continue;

    if (place.kind === "production" || place.kind === "development") continue;

    const azure = await readDeployedEnv(arm, preview.target);
    const forPreview = previewEdit(edit, place, at, place.kind === "branch" ? after : current, preview, azure);

    if (forPreview.set.length + forPreview.remove.length === 0) continue;

    const change = await envEditChange(azure, forPreview, written);

    if (change !== null) previewChanges.push({ preview, azure, change });
  }

  const productionApplied = production === null ? null : productionChange === null ? { add: [], change: [], remove: [], applied: "nothing" as const, revision: null } : await writeEnvChange(arm, deps, cloud, at.production, production, productionChange);

  if (holderTouched) await writeHolder(arm, at.holder, toHold, written, null);

  const previews: ScopedApplied["previews"] = [];

  for (const { preview, azure, change } of previewChanges) previews.push({ stage: preview.stage, target: preview.target, applied: await writeEnvChange(arm, deps, cloud, preview.target, azure, change) });

  // A key set is added where no place written had it, changed where one had another value; one every place already had as set is neither.
  const heldBefore = (write: HeldWrite) => current.find((value) => value.app === write.app && value.name === write.name && samePlace(value.place, write.place));

  const had = (name: string) =>
    (production !== null && toProduction.set.some((key) => key.name === name) && production.keys.some((key) => key.name === name)) ||
    toHold.set.some((write) => write.name === name && heldBefore(write) !== undefined) ||
    previewChanges.some((entry) => entry.change.change.includes(name));

  const differs = (name: string) =>
    (productionApplied !== null && (productionApplied.add.includes(name) || productionApplied.change.includes(name))) ||
    toHold.set.some((write) => write.name === name && heldBefore(write)?.value !== write.value) ||
    previews.some((entry) => entry.applied.add.includes(name) || entry.applied.change.includes(name));

  const setNames = edit.set.map((key) => key.name).filter(differs);
  const keys = { add: setNames.filter((name) => !had(name)), change: setNames.filter(had), remove: edit.remove };

  return { production: productionApplied, held: toHold, previews, keys };
}

/** A held key as `env list` shows it, with where its value comes from for a branch's Preview: the branch's own, or the all-Previews one. */
export type HeldListed = EnvListed & { own: boolean };

/**
 * What `env list` shows of a scope the env holder keeps, for one App:
 * every key at the place, never a value; for a branch, what its Preview
 * gets (the all-Previews values with its own over them, `own` marking
 * these). `changedInAzure`: the secret's value isn't what azine wrote.
 */
export async function heldListing(held: readonly HeldValue[], app: string, place: HeldPlace): Promise<HeldListed[]> {
  const listed = async (value: HeldValue, own: boolean): Promise<HeldListed> => ({
    name: value.name,
    writtenAt: value.writtenAt,
    writtenBy: value.writtenBy,
    changedInAzure: value.recordedHash === undefined ? false : (await sha256(value.value)) !== value.recordedHash,
    own,
  });

  if (place.scope !== "branch") return Promise.all(valuesAt(held, app, place).toSorted((a, b) => byName(a.name, b.name)).map((value) => listed(value, false)));

  const own = valuesAt(held, app, place);
  const shared = valuesAt(held, app, { scope: "preview" }).filter((value) => !own.some((mine) => mine.name === value.name));

  const entries = await Promise.all([...own.map((value) => listed(value, true)), ...shared.map((value) => listed(value, false))]);

  return entries.toSorted((a, b) => byName(a.name, b.name));
}

/**
 * The env as the Azure env view (`env edit`) shows a scope the holder
 * keeps: its keys with their values, for the view to show and check; what
 * the view sends is applied with `applyScopedEdit`, so `change` only
 * summarises it.
 */
export function heldEnv(held: readonly HeldValue[], app: string, place: HeldPlace): AzureEnv {
  const keys = valuesAt(held, app, place).map((value) => ({ name: value.name, value: value.value, secret: null }));

  return {
    store: "secrets",
    keys,
    record: null,
    image: null,
    change(edit) {
      const has = (name: string) => keys.some((key) => key.name === name);
      const set = edit.set.filter((key) => keys.find((entry) => entry.name === key.name)?.value !== key.value);

      if (set.length + edit.remove.length === 0) return Promise.resolve(null);

      return Promise.resolve({ add: set.filter((key) => !has(key.name)).map((key) => key.name), change: set.filter((key) => has(key.name)).map((key) => key.name), remove: edit.remove, body: null, templateChanged: false });
    },
  };
}

/**
 * Held values a push would overwrite though their secret changed in Azure
 * since azine wrote them (ENV_CONFLICT applies to the env holder as to an
 * App): the conflicts among `writes`, by key name, once each.
 */
async function heldConflicts(held: readonly HeldValue[], writes: readonly HeldWrite[]): Promise<{ name: string; writtenAt: string | null; writtenBy: EnvWriter | null }[]> {
  const conflicts = new Map<string, { name: string; writtenAt: string | null; writtenBy: EnvWriter | null }>();

  for (const write of writes) {
    const there = held.find((value) => value.app === write.app && value.name === write.name && samePlace(value.place, write.place));

    if (there === undefined || there.value === write.value || there.recordedHash === undefined) continue;

    if ((await sha256(there.value)) !== there.recordedHash) conflicts.set(write.name, { name: write.name, writtenAt: there.writtenAt, writtenBy: there.writtenBy });
  }

  return [...conflicts.values()].toSorted((a, b) => byName(a.name, b.name));
}

/**
 * The held values a push writes once its conflict choices are taken
 * (ENV_CONFLICT on the env holder): a value changed in Azure
 * since azine wrote it is kept with `--env-keep-remote`, overwritten with
 * `--env-overwrite`, and otherwise refuses the push, nothing written, as
 * production's App's conflicts do.
 */
export async function heldPushWrites(held: readonly HeldValue[], writes: readonly HeldWrite[], choices: Pick<EnvPushChoices, "keepRemote" | "overwrite">): Promise<HeldWrite[]> {
  const conflicts = await heldConflicts(held, writes);
  const overwritten = (name: string) => covers(choices.overwrite, choices.keepRemote, name);
  const open = conflicts.filter((entry) => !overwritten(entry.name) && !covers(choices.keepRemote, choices.overwrite, entry.name));

  if (open.length > 0) {
    const names = open.map((entry) => entry.name);
    const one = open.length === 1;

    throw new AzineError("ENV_CONFLICT", `${names.join(", ")} ${one ? "was" : "were"} changed on the env holder in Azure since azine last wrote ${one ? "it" : "them"}, and the env files set ${one ? "it" : "them"} otherwise; nothing was written`, {
      next: { kind: "env-conflict", keys: names },
      details: { keys: open },
    });
  }

  const kept = conflicts.filter((entry) => !overwritten(entry.name)).map((entry) => entry.name);

  return writes.filter((write) => !kept.includes(write.name));
}
