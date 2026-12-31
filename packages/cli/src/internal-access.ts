// "Only my other apps", the access of an App with no public address: when
// the deploy offers it, when it suggests it, and where it can't be.

import { appRole, AzineError, detect, isJob, plain, sharesKind, targetNamed, targetOf } from "@azine/engine";
import { join } from "node:path";

import { folderFiles } from "./build/detect.ts";
import { savedOf } from "./deploy-read-plan.ts";

import type { Planned, PlannedApp } from "./deploy-read-plan.ts";
import type { Access, AppEntry, AppRole, TargetName } from "@azine/engine";

/** What the question of a new App's access offers "Only my other apps" with: the address they call it at, and the App whose server azine suggests it for, null when it suggests nothing. */
export type OtherApps = { address: string; caller: string | null };

/** Reads what the App in a folder is, each folder once. */
export type RoleReader = (folder: string) => Promise<AppRole | null>;

export function roleReader(): RoleReader {
  const reads = new Map<string, Promise<AppRole | null>>();

  return (folder) => {
    const files = folderFiles(folder);
    // A folder that can't be read tells nothing, and the question asks all the same.
    const read = reads.get(folder) ?? detect(files).then((detection) => appRole(detection, files)).catch(() => null);

    reads.set(folder, read);

    return read;
  };
}

/** Whether an App of the deploy serves requests in the Project's Environment, where its other Apps reach it. */
function servesInEnvironment(app: PlannedApp): boolean {
  return !isJob(savedOf(app)) && sharesKind(targetNamed(app.detected.route.target), "environment");
}

/**
 * The Project's other Apps that could call `app` by its name, as its access
 * question offers it: null when it has none, those of the deploy and of
 * azine.json on Container Apps counted. Suggested when `app` is a backend
 * and one of them is a site with a server of its own.
 */
export async function otherAppsOf(app: PlannedApp, planned: Planned, project: { listed: readonly AppEntry[]; root: string }, roleOf: RoleReader): Promise<OtherApps | null> {
  const name = app.detected.app;
  const deployed = planned.apps.map((entry) => entry.detected.app);
  const beside = planned.apps.flatMap((entry) => (entry.detected.app !== name && servesInEnvironment(entry) ? [{ name: entry.detected.app, folder: entry.folder }] : []));

  const listed = project.listed.flatMap((entry) =>
    deployed.includes(entry.name) || entry.movedTo !== undefined || isJob(entry) || !sharesKind(targetOf(entry), "environment") ? [] : [{ name: entry.name, folder: join(project.root, entry.path) }],
  );

  const resource = planned.plan.items.find((item) => item.kind === "container-app" && (item.app ?? planned.plan.app) === name)?.name ?? name;

  return servesInEnvironment(app) ? callersOf({ folder: app.folder, address: `http://${resource}` }, [...beside, ...listed], roleOf) : null;
}

/** What an App that serves in the Environment at `address` is offered "Only my other apps" with, `others` those that serve there beside it; null for none. */
export async function callersOf(app: { folder: string; address: string }, others: { name: string; folder: string }[], roleOf: RoleReader): Promise<OtherApps | null> {
  if (others.length === 0) return null;

  return { address: app.address, caller: (await roleOf(app.folder)) === "backend" ? await firstSite(others, roleOf) : null };
}

/** The first of `apps` that is a site with a server of its own; null for none. */
async function firstSite(apps: { name: string; folder: string }[], roleOf: RoleReader): Promise<string | null> {
  for (const app of apps) {
    if ((await roleOf(app.folder)) === "site") return app.name;
  }

  return null;
}

/** INVALID_ARGUMENTS for an App set to `internal` that runs on Azure Functions, outside the Environment: before anything is written. */
export function refuseInternalOnFunctions(apps: readonly { name: string; target: TargetName }[], access: ReadonlyMap<string, Access>): void {
  const refused = apps.find((app) => access.get(app.name) === "internal" && !sharesKind(targetNamed(app.target), "environment"));

  if (refused === undefined) return;

  const name = plain(refused.name);

  throw new AzineError("INVALID_ARGUMENTS", `${name} runs on Azure Functions, where the Project's other Apps can't reach it without a public address, so its access can't be internal; nothing was deployed`, {
    hint: `run azine deploy --app ${name} --access tenant to let people sign in, or --access public. To keep it for the other Apps only, run it on Container Apps: --target container-apps --access internal`,
    details: { app: refused.name, access: "internal", target: refused.target },
  });
}
