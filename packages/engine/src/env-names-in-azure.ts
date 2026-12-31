// The env keys a Project's Apps have in Azure and its azine.json doesn't
// name: one made in the portal, or written before azine recorded names.
// Names and scopes alone; no value leaves this file.

import { groupIdAt } from "./arm/resources.ts";
import { envHolderId, readHolder } from "./env-holder.ts";
import { readDeployedNames } from "./env-apply.ts";
import { whenRefused } from "./errors.ts";
import { linkedPreviewGroup, namingOf } from "./link.ts";
import { deployedApp } from "./target.ts";

import type { ArmClient } from "./arm/client.ts";
import type { EnvScope } from "./env-holder.ts";
import type { KeyScopes } from "./env-scoped.ts";
import type { AppEntry, Link } from "./link.ts";

/** An App's keys that azine.json doesn't name, each with the scopes it has in Azure, as `apps[].env` keeps them. */
export type UnnamedEnv = { app: string; env: KeyScopes };

/** What `unnamedEnv` found; `unread`: the Apps whose keys this login may not read, and `holderUnread` when it may not read those of Previews and Development. */
export type UnnamedEnvRead = { apps: UnnamedEnv[]; unread: string[]; holderUnread: boolean };

/**
 * The keys in Azure that azine.json doesn't name, by App: those of
 * production's App, and those the env holder keeps for every Preview or
 * for Development. Left out: a key for one branch's Preview alone, one
 * that holds another App's address, and the Apps that moved. An App that
 * isn't in Azure has none.
 */
export async function unnamedEnv(arm: ArmClient, link: Link): Promise<UnnamedEnvRead> {
  const groupId = groupIdAt(link.stages.production);
  const naming = namingOf(link);
  const apps = link.apps.filter((app) => app.movedTo === undefined);

  const inProduction = async (app: AppEntry) => whenRefused(readDeployedNames(arm, await deployedApp(arm, naming, app, groupId)), null);

  const [production, held] = await Promise.all([Promise.all(apps.map(inProduction)), heldNames(arm, link)]);

  const found = apps.map((app, index): UnnamedEnv => {
    const scopes = new Map<string, EnvScope[]>((production[index] ?? []).map((name) => [name, ["production"]]));

    for (const value of held ?? []) {
      if (value.app === app.name) scopes.set(value.name, [...(scopes.get(value.name) ?? []), value.scope]);
    }

    return { app: app.name, env: Object.fromEntries([...scopes].filter(([name]) => app.env?.[name] === undefined && app.addresses?.[name] === undefined)) };
  });

  return { apps: found.filter((entry) => Object.keys(entry.env).length > 0), unread: apps.flatMap((app, index) => (production[index] === null ? [app.name] : [])), holderUnread: held === null };
}

/** A key the env holder keeps for every Preview or for Development. */
type HeldName = { app: string; name: string; scope: "preview" | "development" };

/** The keys the env holder keeps, Preview's before Development's; none without a holder, null when this login may not read it. */
async function heldNames(arm: ArmClient, link: Link): Promise<HeldName[] | null> {
  if (link.stages.preview === undefined) return [];

  const group = await linkedPreviewGroup(arm, link);
  const id = await envHolderId(arm, namingOf(link), { subscription: group.subscription, previewGroup: group.name });
  const held = await whenRefused(readHolder(arm, id, link.projectId).then((values) => values ?? []), null);

  if (held === null) return null;

  const at = (scope: HeldName["scope"]) => held.flatMap(({ app, name, place }) => (place.scope === scope ? [{ app, name, scope }] : []));

  return [...at("preview"), ...at("development")];
}

/** `link` with the keys of `found` named in its Apps' `env`, after those there. */
export function withNamedEnv(link: Link, found: readonly UnnamedEnv[]): Link {
  return {
    ...link,
    apps: link.apps.map((app) => {
      const own = found.find((entry) => entry.app === app.name);

      return own === undefined ? app : { ...app, env: { ...app.env, ...own.env } };
    }),
  };
}
