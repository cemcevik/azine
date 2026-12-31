// The env commands' side of keys that stand for another App's address
// (`apps[].addresses`): `env set --address-of`, what ends an address, and
// how the listings, pushes and pulls treat such a key.

import { addressPath, addressScopes, addressValues, AzineError, isBrowserKey, namingOf, plain, productionStage, refuseAddress } from "@azine/engine";

import { stringValue } from "./flag-values.ts";
import { scopeFlag } from "./env-scopes.ts";

import type { AddressValue, AppAddress, AppEntry, EnvListed, EnvPlace, EnvValue, HeldPlace, KeyScopes, Link, RunningPreview, ScopedAt } from "@azine/engine";
import type { FlagValues } from "./flag-values.ts";

/** An env command's Project, as far as addresses need it. */
type AddressedProject = { link: Link; app: AppEntry | undefined };

/** A change to the App's addresses in azine.json: those set, and the keys whose address ended. */
export type AddressChange = { set: Record<string, AppAddress>; ended: readonly string[] };

export const noAddressChange: AddressChange = { set: {}, ended: [] };

/** The App whose address the key stands for in azine.json; undefined for any other key. */
export function addressOf(project: AddressedProject, name: string): string | undefined {
  return project.app?.addresses?.[name]?.app;
}

/** Whether the key stands for another App's address. */
export function isAddress(project: AddressedProject, name: string): boolean {
  return addressOf(project, name) !== undefined;
}

/** The scopes azine.json records, a key that stands for an address counted on production and in Previews whatever its entry says; its Development value, if it has one, is the user's own. */
export function withAddressScopes(project: AddressedProject, recorded: KeyScopes): KeyScopes {
  const addresses = Object.keys(project.app?.addresses ?? {});

  if (addresses.length === 0) return recorded;

  const scopes = addressScopes(project.app ?? {}, addresses);

  return { ...recorded, ...Object.fromEntries(addresses.map((name) => [name, [...(scopes[name] ?? []), ...(recorded[name]?.includes("development") === true ? ["development" as const] : [])]])) };
}

/** `apps[].addresses` once the change is recorded; undefined for none left. */
export function changedAddresses(current: AppEntry["addresses"], change: AddressChange): AppEntry["addresses"] {
  const next = Object.fromEntries(Object.entries({ ...current, ...change.set }).filter(([name]) => !change.ended.includes(name)));

  return Object.keys(next).length === 0 ? undefined : next;
}

/** `--address-of <app>[/path]` as azine.json keeps it; undefined without the flag. */
export function addressFlag(values: FlagValues): AppAddress | undefined {
  const given = stringValue(values, "address-of");

  if (given === undefined) return undefined;

  const slash = given.indexOf("/");
  const app = slash === -1 ? given : given.slice(0, slash);
  const path = slash === -1 ? undefined : given.slice(slash);

  if (app === "" || (path !== undefined && !addressPath.test(path))) {
    throw new AzineError("INVALID_ARGUMENTS", `--address-of ${given} names no App; nothing was written`, { hint: "run azine env set KEY --address-of <app>, with the App's name in azine.json and, if the address needs one, a path after it (api/v1)" });
  }

  return { app, ...(path !== undefined && { path }) };
}

/** Refuses `--address-of` beside a scope, without a key, for a key a browser reads, or for an App that can't be called; nothing was written. */
export function refuseAddressSet(project: AddressedProject, keys: readonly string[], address: AppAddress, place: EnvPlace, values: FlagValues): void {
  if (place.kind !== "all" || scopeFlag(values) !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", "Another App's address applies to production and to every Preview, so --address-of takes no scope; nothing was written", { hint: "run the same command without --scope and without a scope flag" });
  }

  if (keys.length === 0) throw new AzineError("INVALID_ARGUMENTS", "--address-of needs the key to set; nothing was written", { hint: `run azine env set KEY --address-of ${address.app}` });

  const browser = keys.find(isBrowserKey);

  if (browser !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `${browser} ends up in code that browsers run, and a browser can't open an address inside the Environment; nothing was written`, { hint: `give ${browser} the App's public URL with azine env set ${browser}` });
  }

  for (const key of keys) refuseAddress(project.link.apps, { ...project.app, name: project.app?.name ?? project.link.name }, key, address.app, "nothing was written");
}

/** Why a change at one scope can't touch a key that stands for an address; null when it can: Development's value and a branch's own are values of their own. */
export function addressScopeProblem(project: AddressedProject, names: readonly string[], place: EnvPlace): string | null {
  if (place.kind !== "production" && place.kind !== "preview") return null;

  const name = names.find((key) => isAddress(project, key));

  return name === undefined ? null : `${name} is ${addressOf(project, name) ?? ""}'s address in production and in every Preview, and one of them can't change alone`;
}

/** Refuses what `addressScopeProblem` says. */
export function refuseAddressScope(project: AddressedProject, names: readonly string[], place: EnvPlace): void {
  const problem = addressScopeProblem(project, names, place);

  if (problem !== null) throw new AzineError("INVALID_ARGUMENTS", `${problem}; nothing was written`, { hint: "run the same command without a scope flag to end the address everywhere, or with --preview <branch> for one branch's own value", details: { reason: "key-is-address" } });
}

/** Refuses `--keys` naming a key that stands for an address, for a push or a pull. */
export function refuseNamedAddress(project: AddressedProject, keys: readonly string[] | "all" | null, command: "push" | "pull"): void {
  const name = keys === "all" || keys === null ? undefined : keys.find((key) => isAddress(project, key));

  if (name === undefined) return;

  const app = addressOf(project, name) ?? "";

  throw new AzineError("INVALID_ARGUMENTS", `${name} is ${app}'s address, which every deploy works out; nothing was written`, {
    hint: command === "push" ? `leave ${name} out of --keys, or give it a value of its own with azine env set ${name}` : `leave ${name} out of --keys: the address works only inside the Container Apps Environment`,
    details: { reason: "key-is-address", key: name, app },
  });
}

/** Without the keys that stand for an address: what a push compares and a pull offers. */
export function withoutAddresses<T extends { name: string }>(project: AddressedProject, keys: readonly T[]): T[] {
  return keys.filter((key) => !isAddress(project, key.name));
}

/** The App's addresses on production and on each running Preview, as env writes them: production's by key name, a Preview's by `addressIn`. */
export async function workedOut(project: AddressedProject, addresses: AppEntry["addresses"], previews: readonly RunningPreview[]): Promise<{ production: AddressValue[]; addressIn: NonNullable<ScopedAt["addressIn"]> }> {
  const naming = namingOf(project.link);
  const production = await addressValues(naming, productionStage, project.link.apps, { addresses });
  const byBranch = new Map<string, EnvValue[]>();

  for (const { stage } of previews) byBranch.set(stage.branch, (await addressValues(naming, stage, project.link.apps, { addresses })).map(({ name, address }) => ({ name, value: address, plain: true })));

  return { production, addressIn: (name, stage) => byBranch.get(stage.branch)?.find((value) => value.name === name) };
}

/** The listing with each key that stands for an address marked: production's as the App has them; a Preview's added, as the env holder keeps none, under a branch's own values. */
export function withAddressRows<T extends EnvListed>(project: AddressedProject, keys: readonly T[], held: HeldPlace | null, row: (name: string) => T): T[] {
  const marked = (key: T): T => {
    const app = addressOf(project, key.name);

    return app === undefined ? key : { ...key, addressOf: app };
  };

  if (held === null) return keys.map(marked);

  if (held.scope === "development") return [...keys];

  const names = Object.keys(project.app?.addresses ?? {});
  const own = new Set(keys.flatMap((key) => ("own" in key && key.own === true ? [key.name] : [])));

  return [...keys.filter((key) => own.has(key.name) || !names.includes(key.name)), ...names.filter((name) => !own.has(name)).map((name) => marked(row(name)))].toSorted((one, other) => (one.name < other.name ? -1 : 1));
}

/** Notice `address-set`. */
type AddressSetNotice = { kind: "address-set"; message: string; app: string; keys: { name: string }[] };

/** Notice `address-ended`: each key with the App it stood for. */
type AddressEndedNotice = { kind: "address-ended"; message: string; keys: { name: string; app: string }[] };

/** Notice `address-set`: the keys that now stand for an App's address. */
export function addressSetNotice(keys: readonly string[], address: AppAddress): AddressSetNotice {
  const target = plain(address.app);

  return {
    kind: "address-set",
    message: `${keys.join(", ")} ${keys.length === 1 ? "is" : "are"} ${target}'s address: production gets production's ${target}, and each Preview its own. Every deploy keeps it so.`,
    app: address.app,
    keys: keys.map((name) => ({ name })),
  };
}

/** Notice `address-ended`: a key that stood for an App's address and no longer does. */
export function addressEndedNotice(project: AddressedProject, keys: readonly string[]): AddressEndedNotice {
  return {
    kind: "address-ended",
    message: `${keys.map((name) => `${name} is no longer ${addressOf(project, name) ?? ""}'s address`).join(", ")}: deploys leave ${keys.length === 1 ? "it" : "them"} alone from now on.`,
    keys: keys.map((name) => ({ name, app: addressOf(project, name) ?? "" })),
  };
}
