import { AzineError, envHolderId, previewValues, productionOnlyKeyNames, readHolder, targetOf } from "@azine/engine";

import type { ArmClient, HeldValue, Link, Naming, PreviewEnv } from "@azine/engine";
import type { DeployNotice } from "./deploy-state.ts";

// A Preview's env as its build takes it, and the production keys it goes
// without: what a CI run reads from Azure alone, with no
// env files and nothing remembered on the runner.

/** Where a Preview's env holder is: the Preview group's, for the branch the deploy is of. */
export type HolderAt = { subscription: string; previewGroup: string; naming: Naming; branch: string };

/**
 * The values a new Preview of each App starts with, read from the env
 * holder once for every App: its
 * all-Previews values, the branch's own over them (`own` names these).
 * Empty when there is no holder.
 */
export function heldBuildEnv(arm: ArmClient, at: HolderAt): (app: string) => Promise<PreviewEnv> {
  let held: Promise<HeldValue[] | null> | undefined;

  return async (app) => {
    held ??= envHolderId(arm, at.naming, { subscription: at.subscription, previewGroup: at.previewGroup }).then((id) => readHolder(arm, id, at.naming.projectId));

    const values = await held;

    return values === null ? { values: [], own: [] } : previewValues(values, app, at.branch);
  };
}

/** One App of a Preview deploy: its name and the keys its Preview has once the deploy is done. */
export type PreviewKeys = { app: string; has: string[] };

/**
 * The keys each App's production has that its Preview goes without, by
 * name only: production's values are never read nor copied. Read from
 * production's App when the login may; a login refused it (CI's Preview
 * identity, whose role is on the Preview group alone) and an App not yet in
 * production go by `azine.json`'s scopes instead: the keys scoped
 * Production and not Preview.
 */
export async function productionOnlyKeys(arm: ArmClient, link: Link, apps: PreviewKeys[]): Promise<{ name: string; app: string }[]> {
  const { subscription, resourceGroup } = link.stages.production;

  const missing = await Promise.all(
    apps.map(async ({ app, has }) => {
      const saved = link.apps.find((entry) => entry.name === app);

      if (saved === undefined) return [];

      const scoped = productionOnlyKeyNames(saved.env);
      const names = saved.containerApp === undefined ? scoped : ((await productionNames(arm, { target: saved.target, kind: saved.kind }, `/subscriptions/${subscription}/resourceGroups/${resourceGroup}`, saved.containerApp, app, link.projectId)) ?? scoped);

      return names.filter((name) => !has.includes(name)).map((name) => ({ name, app }));
    }),
  );

  return missing.flat();
}

/** The key names production's App has, or null when the login may not read it, it isn't there, or reading would bring values: a Function App's settings come only by a POST that lists them with their values, and a Preview deploy reads nothing of production's that way. */
async function productionNames(arm: ArmClient, on: Parameters<typeof targetOf>[0], group: string, name: string, app: string, projectId: string): Promise<string[] | null> {
  const target = targetOf(on);

  if (!target.runsImage) return null;

  try {
    return (await target.env.read(arm, { id: target.appId(group, name), name, app, projectId }))?.names ?? null;
  } catch (error) {
    if (error instanceof AzineError && error.code === "PERMISSION_DENIED") return null;

    throw error;
  }
}

/** The notice naming them, with the command that gives every Preview each key; null when there are none. */
export function previewKeysMissingNotice(keys: { name: string; app: string }[], several: boolean): DeployNotice | null {
  if (keys.length === 0) return null;

  const commands = keys.map((key) => `azine env set ${key.name} --preview${several ? ` --app ${key.app}` : ""}`);
  const names = keys.map((key) => (several ? `${key.name} (${key.app})` : key.name));

  return { kind: "preview-keys-missing", message: `Previews don't get ${names.join(", ")}, which production has; production's values are never copied: ${commands.join("; ")}`, keys };
}
