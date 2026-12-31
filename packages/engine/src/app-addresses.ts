// An App's env keys that stand for another App's address: azine.json keeps
// which App (`apps[].addresses`), never an address, and every deploy works
// the address out for its Stage. Production's `web` gets production's `api`,
// a Preview's `web` that Preview's own `api`, whose Container App has a name
// of its own in production's Environment.
//
// The address is `http://<container app name>`: inside one Environment the
// Apps reach each other by name over plain HTTP, with no redirect (observed
// 2026-11-16). It is no secret, so it goes on the App as a plain env var,
// with azine's record of it as of any key.

import { isJob } from "./app-object.ts";
import { byName } from "./env-change.ts";
import { keyScopesFor } from "./env-scoped.ts";
import { AzineError } from "./errors.ts";
import { appResourceName, previewResourceName } from "./resource-names.ts";
import { sharesKind, targetOf } from "./target.ts";

import type { AppSort } from "./app-object.ts";
import type { AppRole } from "./app-role.ts";
import type { KeyScopes } from "./env-scoped.ts";
import type { AddressValue } from "./planned-addresses.ts";
import type { Naming } from "./resource-names.ts";
import type { Stage } from "./stage.ts";
import type { TargetName } from "./target-names.ts";

/** The App a key stands for, and the path after its address when the key's local URL had one. */
export type AppAddress = { app: string; path?: string | undefined };

/** What deciding an address needs of an App: its azine.json entry's own fields. */
export type AddressedApp = { name: string; kind?: AppSort | undefined; target?: TargetName | undefined; containerApp?: string | undefined; movedTo?: string | undefined; role?: AppRole | null | undefined; addresses?: Readonly<Record<string, AppAddress>> | undefined };

const localUrl = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(\/[^\s?#]*)?$/i;

/** The path of a URL on this computer (`http://localhost:5000/v1` has `/v1`, `http://localhost:5000` none); null for any other value, and for a URL with a user, a query or a fragment. */
export function localAddress(value: string): { path?: string } | null {
  const found = localUrl.exec(value.trim());

  if (found === null) return null;

  return found[1] === undefined ? {} : { path: found[1] };
}

/** The prefixes by which frameworks put a key's value in the code a browser runs: Next.js, Vite, SvelteKit and Astro, Nuxt, Create React App, Gatsby, Expo and the Vue CLI. */
const browserPrefixes = ["NEXT_PUBLIC_", "VITE_", "PUBLIC_", "NUXT_PUBLIC_", "REACT_APP_", "GATSBY_", "EXPO_PUBLIC_", "VUE_APP_"];

/** Whether a framework puts the key's value in browser code, where an address inside the Environment can't be opened. */
export function isBrowserKey(name: string): boolean {
  return browserPrefixes.some((prefix) => name.startsWith(prefix));
}

/** Whether the App runs in the Environment, where an address by name works: any but a Function App. */
function inEnvironment(app: AddressedApp): boolean {
  return sharesKind(targetOf({ target: app.target, kind: app.kind }), "environment");
}

/** Why no other App can call `app` by its address; null when one can. */
type Unreachable = "missing" | "moved" | "job" | "functions";

function unreachable(app: AddressedApp | undefined): Unreachable | null {
  if (app === undefined) return "missing";

  if (app.movedTo !== undefined) return "moved";

  if (isJob(app)) return "job";

  return inEnvironment(app) ? null : "functions";
}

/** The Apps whose address a key of `app` can stand for, those known to be backends first, then by name: the other web Apps on Container Apps; none for an App on Azure Functions, which is outside the Environment. */
export function addressTargets(apps: readonly AddressedApp[], app: AddressedApp): string[] {
  if (!inEnvironment(app)) return [];

  const names = apps.flatMap((other) => (other.name !== app.name && unreachable(other) === null ? [other.name] : [])).toSorted(byName);
  const backends = new Set(apps.flatMap((other) => (other.role === "backend" ? [other.name] : [])));

  return [...names.filter((name) => backends.has(name)), ...names.filter((name) => !backends.has(name))];
}

/** What a refusal says of a target no other App can call. */
const unreachableWords: Record<Unreachable, (target: string, movedTo: string | undefined) => string> = {
  missing: (target) => `azine.json has no App ${target}`,
  moved: (target, movedTo) => `${target} moved to ${movedTo ?? "another App"}`,
  job: (target) => `${target} is a job, which has no address`,
  functions: (target) => `${target} runs on Azure Functions, outside the Container Apps Environment`,
};

/** INVALID_ARGUMENTS for a key of `app` that can't stand for `target`'s address. `done`: what was left alone. */
export function refuseAddress(apps: readonly AddressedApp[], app: AddressedApp, key: string, target: string, done: string): void {
  const found = apps.find((entry) => entry.name === target);
  const why = !inEnvironment(app) ? "caller" : app.name === target ? "itself" : unreachable(found);

  if (why === null) return;

  const said = why === "caller" ? `${app.name} runs on Azure Functions, outside the Container Apps Environment, and can't call ${target} there` : why === "itself" ? `${target} is the App itself` : unreachableWords[why](target, found?.movedTo);

  throw new AzineError("INVALID_ARGUMENTS", `${key} of ${app.name} can't be ${target}'s address: ${said}; ${done}`, {
    next: { kind: "address-unusable", key, app: app.name, targets: addressTargets(apps, app) },
    details: { reason: "address-unusable", app: app.name, key, target, why },
  });
}

/**
 * Refuses a deploy of `deploying` where a key stands for an App that can't
 * be called any more: gone from azine.json, moved to another App, a job, or
 * on Azure Functions. Before anything is read or written.
 */
export function refuseBrokenAddresses(apps: readonly AddressedApp[], deploying: readonly string[]): void {
  for (const app of apps) {
    if (!deploying.includes(app.name)) continue;

    for (const [key, address] of Object.entries(app.addresses ?? {})) refuseAddress(apps, app, key, address.app, "nothing was deployed");
  }
}

/** The address itself: `http://api`, `http://api/v1`. */
export function addressUrl(containerApp: string, path?: string): string {
  return `http://${containerApp}${path ?? ""}`;
}

/** The Container App's name of the App `target` on `stage`, by the name this deploy plans or azine.json saves; a Preview's by its branch. */
export async function addressedName(naming: Naming, stage: Stage, target: Pick<AddressedApp, "name" | "containerApp">): Promise<string> {
  return stage.kind === "preview" ? previewResourceName(naming, stage, target.name) : appResourceName(naming, target);
}

/** Each key of `app` that stands for another App's address, with that address on `stage`, in name order. */
export async function addressValues(naming: Naming, stage: Stage, apps: readonly AddressedApp[], app: Pick<AddressedApp, "addresses">): Promise<AddressValue[]> {
  const values = await Promise.all(
    Object.entries(app.addresses ?? {}).map(async ([name, { app: target, path }]): Promise<AddressValue> => ({ name, app: target, address: addressUrl(await addressedName(naming, stage, apps.find((entry) => entry.name === target) ?? { name: target }), path) })),
  );

  return values.toSorted((one, other) => byName(one.name, other.name));
}

/** Where a key that stands for another App's address applies: production and Previews, as far as the App's keys have them; never Development. */
export function addressScopes(app: Parameters<typeof keyScopesFor>[0], keys: readonly string[]): KeyScopes {
  const scopes = keyScopesFor(app).filter((scope) => scope !== "development");

  return Object.fromEntries(keys.map((key) => [key, [...scopes]]));
}
