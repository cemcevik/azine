import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { appObject } from "./app-object.ts";
import { resourceGroup } from "./arm/resources.ts";
import { appOf, madeForProject, previewTagged, refuseNewerTags } from "./plan.ts";
import { targetNamed } from "./target.ts";

import type { AppObject } from "./app-object.ts";
import type { ArmClient } from "./arm/client.ts";
import type { PreviewStage } from "./stage.ts";
import type { TargetName } from "./target.ts";

// Every Preview of a Project as Azure has it (`preview ls`):
// read from the Preview group alone, by the tags azine wrote on each
// Preview's own resources, so a Preview made on another machine or by CI
// is listed too.

/** One App of a Preview: the App object, its URL, and when its latest revision (a Function App: its code) was deployed, as Azure says; null when it doesn't say. */
export type PreviewApp = AppObject & { url: string | null; internalUrl: string | null; lastDeploy: { at: string } | null };

/** A Preview and its Apps, as `preview ls` lists it. */
export type PreviewRow = { stage: PreviewStage; apps: PreviewApp[] };

/** A resource the group's list gives: its ID and tags. */
const listed = z.object({ id: z.string(), tags: z.record(z.string(), z.string()).nullish() });

/** An App's own resource a Preview can have, by its ID, and the Target that reads it. */
const previewKinds: [RegExp, TargetName][] = [
  [/\/providers\/Microsoft\.App\/containerApps\/[^/]+$/i, "container-apps"],
  [/\/providers\/Microsoft\.Web\/sites\/[^/]+$/i, "functions"],
];

/**
 * The Project's Previews in its Preview group (`groupId`), by branch, each
 * App in `order` (azine.json's) and then by name; none when the group
 * isn't there. An App the group's list still names but whose own GET finds
 * nothing is gone, and a Preview left with no App is gone with it: ARM's
 * list lags a delete by minutes (observed 2026-11-27: the list held a
 * Container App its GET answered 404 for).
 */
export async function readPreviews(arm: ArmClient, project: { projectId: string; groupId: string }, order: string[]): Promise<PreviewRow[]> {
  const found = await Promise.all(
    (await scanPreviews(arm, project)).map(async (resource) => {
      const running = await previewApp(arm, resource.target, resource.app, resource.id);

      return running === null ? [] : [{ stage: resource.stage, app: running }];
    }),
  );

  const byName = new Map<string, PreviewRow>();

  for (const { stage, app } of found.flat()) {
    const row = byName.get(stage.name) ?? { stage, apps: [] };

    row.apps.push(app);
    byName.set(stage.name, row);
  }

  const rank = (name: string) => (order.includes(name) ? order.indexOf(name) : order.length);

  return [...byName.values()]
    .map((row) => ({ ...row, apps: row.apps.toSorted((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name)) }))
    .toSorted((a, b) => a.stage.branch.localeCompare(b.stage.branch));
}

/** The Project's own resources in the Preview group, whose tag formats and `g=` the Previews' reads check. */
function ownResources<T extends { tags?: Record<string, string> | null | undefined }>(resources: T[], projectId: string): T[] {
  return resources.filter((resource) => madeForProject(resource.tags ?? {}, projectId));
}

/** One App's own resource in a running Preview: the Preview's Stage, the App (its name in azine.json), the Target it runs on, and its resource ID. */
export type PreviewResource = { stage: PreviewStage; app: string; target: TargetName; id: string };

/**
 * The Project's Preview resources in its Preview group, by the tags azine
 * wrote on them, in the group's list order (a newer azine's tags refused);
 * none when the group isn't there. The list may still name one a delete
 * took: each caller reads them before counting them.
 */
async function scanPreviews(arm: ArmClient, project: { projectId: string; groupId: string }): Promise<PreviewResource[]> {
  if ((await arm.get(project.groupId, apiVersions.resourceGroup, resourceGroup)) === null) return [];

  const resources = await arm.list(`${project.groupId}/resources`, apiVersions.resourceGroup, listed);

  refuseNewerTags(project.projectId, ownResources(resources, project.projectId), undefined, arm.telemetry);

  return resources.flatMap((resource): PreviewResource[] => {
    const tags = resource.tags ?? {};
    const preview = previewTagged(tags);
    const app = appOf(tags);
    const target = previewKinds.find(([pattern]) => pattern.test(resource.id))?.[1];

    if (preview === null || app === null || target === undefined || !madeForProject(tags, project.projectId)) return [];

    return [{ stage: { kind: "preview", ...preview }, app, target, id: resource.id }];
  });
}

/**
 * The running Previews of one App (`app`, its name in azine.json; null: every App), by the
 * tags on their resources in the Preview group, in branch order; none when
 * the group isn't there. Each App the list names is read once, side by side,
 * and one whose GET finds nothing is gone: ARM's list lags a delete by
 * minutes, as `readPreviews` reads it, so an env command right after
 * `preview rm` skips the App instead of failing on it.
 */
export async function previewResources(arm: ArmClient, project: { projectId: string; groupId: string }, app: string | null): Promise<PreviewResource[]> {
  const named = (await scanPreviews(arm, project)).filter((resource) => app === null || resource.app === app);
  const there = await Promise.all(named.map(async (resource) => ((await targetNamed(resource.target).status(arm, resource.id)) === null ? [] : [resource])));

  return there.flat().toSorted((a, b) => a.stage.branch.localeCompare(b.stage.branch));
}

/** One Preview App as its Target reads it: its URL, and when Azure made its latest revision; null when it doesn't exist. */
async function previewApp(arm: ArmClient, kind: TargetName, name: string, id: string): Promise<PreviewApp | null> {
  const target = targetNamed(kind);
  const running = await target.status(arm, id);

  if (running === null) return null;

  const { createdAt } = await target.health(arm, running);

  return { ...appObject(name, id), url: running.url, internalUrl: running.internalUrl, lastDeploy: createdAt === null ? null : { at: createdAt } };
}
