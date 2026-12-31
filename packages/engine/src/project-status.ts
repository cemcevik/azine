import { groupIdAt, registry, vnetOfSubnet, nameOf } from "./arm/resources.ts";
import { whenRefused } from "./errors.ts";
import { apiVersions } from "./api-versions.ts";
import { targetOf } from "./target.ts";
import { isJob } from "./app-object.ts";
import { readJobState } from "./job-runs.ts";
import { nextRun } from "./schedule.ts";
import { holdsName } from "./settled-names.ts";
import { projectVnetNamed } from "./network.ts";
import { z } from "zod";

import type { AppSort } from "./app-object.ts";
import type { ArmClient } from "./arm/client.ts";
import type { Naming } from "./resource-names.ts";
import type { LastRun } from "./job-runs.ts";
import type { AppHealth, AppStatus, TargetName } from "./target.ts";

// A Project as `status` reads it from Azure: each App's own resource through
// its Target, and what the Apps share.

/** The stage `status` reads: where the Project's Apps run, and what they share. */
export type StageToRead = {
  /** The Project's ID, which the tags of an App of it name. */
  projectId: string;
  subscription: string;
  resourceGroup: string;
  region: string;
  /** The Environment's full resource ID; absent, with the registry, in a Project of Function Apps alone. */
  environment?: string | undefined;
  /** The registry's name (in the stage's group), or its full resource ID. */
  registry?: string | undefined;
  /** Absent (an older Link) reads as `default`. */
  network?: "vnet" | "default" | undefined;
  /** The VNet's range, when azine made the VNet. */
  addressRange?: string | undefined;
  /** The subnet someone else made that the Environment is in (`--subnet`): its VNet is Borrowed. */
  subnet?: string | undefined;
  /** The Function Apps' subnet someone else made (`--functions-subnet`): its VNet is the Project's. */
  functionsSubnet?: string | undefined;
  /** The Project's ID, which names the VNet azine makes for a Project of Function Apps alone (`vnet-<hash8>`). */
  naming?: Naming | undefined;
};

/** One App as `azine.json` lists it: its name, its folder, the Target it runs on (the default when absent), its own resource's name once a deploy made it, and a job's kind and schedule or trigger. */
export type AppToRead = { name: string; path: string; target?: TargetName | undefined; containerApp?: string | undefined; kind?: AppSort | undefined; schedule?: string | undefined; trigger?: "azure" | undefined };

/**
 * A job's own fields in its row: its schedule or its
 * trigger set in Azure (whichever `azine.json` gives), whether someone
 * paused it in the portal, when it runs next (UTC, ISO; null for a
 * trigger, a paused job, one never deployed, or a cron that never runs),
 * and its last runs, newest first (up to five).
 */
export type JobFields = { schedule?: string; trigger?: "azure"; paused: boolean; nextRun: string | null; lastRuns: LastRun[] };

/** One App as `status` shows it in a Project of several: its kind, its folder, URL, how its latest revision runs and when Azure made it. */
type RowBase = { name: string; path: string; url: string | null; internalUrl: string | null; revision: string | null; state: AppHealth["state"] | "not-deployed"; deployedAt: string | null };

/** A job's row: an App's, with its own fields beside (a job has no URL or revision). */
export type JobRow = { name: string; kind: "job" } & Omit<RowBase, "name"> & JobFields;

/** One row per App or job, as `status` shows them, `kind` telling them apart. */
export type AppRow = ({ name: string; kind: "web" } & Omit<RowBase, "name">) | JobRow;

/** What a Project's Apps share, as `status` shows it: the group and region, the Environment and its network, the registry and its tier. */
export type SharedRows = {
  resourceGroup: string;
  region: string;
  /**
   * Null, with the registry, in a Project of Function Apps alone.
   * `keepsLogs`: whether the Environment sends its
   * logs, and so its jobs' output, somewhere; null when it can't be read
   * (gone, or a login refused it).
   */
  environment: { id: string; name: string; network: "vnet" | "default"; keepsLogs: boolean | null } | null;
  registry: { id: string; name: string; sku: string | null } | null;
  /**
   * The Project's VNet, with or without an Environment: its ID, name and
   * range (null for one someone else made, whose range azine.json doesn't
   * keep). Null outside a VNet, and when the Environment that names it
   * can't be read (its `network` still says `vnet`).
   */
  vnet: { id: string; name: string; addressRange: string | null } | null;
};

/** A Project as `status` reads it from Azure: one row per App, and what they share. */
export type ProjectApps = { apps: AppRow[]; shared: SharedRows };

/** Where an App is read, and whose it must be. */
type AppsAt = Pick<StageToRead, "projectId" | "subscription" | "resourceGroup">;

/** The App as its Target reads it from Azure, or null when azine.json names no resource for it yet, Azure has none, or the one it has isn't this Project's. */
export async function readAppStatus(arm: ArmClient, stage: AppsAt, app: Pick<AppToRead, "target" | "containerApp">): Promise<AppStatus | null> {
  if (app.containerApp === undefined) return null;

  const target = targetOf(app);

  const running = await target.status(arm, target.appId(groupIdAt(stage), app.containerApp));

  return running === null || holdsName(stage.projectId, running.tags) ? null : running;
}

/**
 * Whether production was deployed and is still on Azure: some App
 * `azine.json` lists is there, in the stage's resource group (a group gone
 * takes its Apps with it). False for a Project never deployed, one whose
 * first deploy failed before an App, and one destroyed: `azine.json` stays
 * through all three (`NOT_DEPLOYED` comes from Azure).
 */
export async function productionDeployed(arm: ArmClient, stage: AppsAt, apps: AppToRead[]): Promise<boolean> {
  const found = await Promise.all(apps.map((entry) => readAppStatus(arm, stage, entry)));

  return found.some((running) => running !== null);
}

/** How an App runs, as its Target reads it from the App's resource `readAppStatus` found: a Function App's state and when its code was deployed. */
export function readAppHealth(arm: ArmClient, app: Pick<AppToRead, "target">, running: AppStatus): Promise<AppHealth> {
  return targetOf(app).health(arm, running);
}

/**
 * Each App as Azure has it, and the shared resources. An App with no
 * resource (never deployed, or deleted) is `not-deployed`; a registry the
 * login may not read has no tier.
 */
export async function readProjectApps(arm: ArmClient, stage: StageToRead, apps: AppToRead[], now: number): Promise<ProjectApps> {
  const groupId = groupIdAt(stage);

  const rows = await Promise.all(
    apps.map(async (entry): Promise<AppRow> => {
      const running = await readAppStatus(arm, stage, entry);
      const health = running === null ? null : await readAppHealth(arm, entry, running);
      const row: Omit<RowBase, "name"> = { path: entry.path, url: running?.url ?? null, internalUrl: running?.internalUrl ?? null, revision: health?.revision ?? null, state: health?.state ?? "not-deployed", deployedAt: health?.createdAt ?? null };

      return isJob(entry) ? { name: entry.name, kind: "job", ...row, ...(await jobFields(arm, entry, running?.id ?? null, now)) } : { name: entry.name, kind: "web", ...row };
    }),
  );

  const { environment: environmentId, registry: registryNamed } = stage;
  const registryId = registryNamed === undefined ? null : registryNamed.startsWith("/") ? registryNamed : `${groupId}/providers/Microsoft.ContainerRegistry/registries/${registryNamed}`;
  const found = registryId === null ? null : await whenRefused(arm.get(registryId, apiVersions.registry, registry), null);
  // The one read of the Environment, for its logs and its subnet.
  const read = environmentId === undefined ? null : await whenRefused(arm.get(environmentId, apiVersions.environment, environmentRead), null);

  return {
    apps: rows,
    shared: {
      resourceGroup: stage.resourceGroup,
      region: stage.region,
      environment: environmentId === undefined ? null : { id: environmentId, name: nameOf(environmentId), network: stage.network ?? "default", keepsLogs: read === null ? null : keepsLogs(read) },
      registry: registryId === null ? null : { id: registryId, name: nameOf(registryId), sku: found?.sku?.name ?? null },
      vnet: environmentId === undefined ? await functionsVnet(stage) : environmentVnet(stage, read),
    },
  };
}

/**
 * What an Environment's GET says, as `status` reads it: where its logs go
 * (`log-analytics`, `azure-monitor`; null when nowhere) and the subnet
 * it is in (`vnetConfiguration`, as deploy reads it).
 */
const environmentRead = z.object({
  properties: z
    .object({
      appLogsConfiguration: z.object({ destination: z.string().nullish() }).nullish(),
      vnetConfiguration: z.object({ infrastructureSubnetId: z.string().nullish() }).nullish(),
    })
    .nullish(),
});

/**
 * Whether the Environment keeps its jobs' console output (Learn,
 * "Jobs in Azure Container Apps": a job's output is read from the
 * Environment's logs provider): false when its
 * `appLogsConfiguration.destination` is null, as on a borrowed Environment
 * made without Log Analytics.
 */
function keepsLogs(read: z.infer<typeof environmentRead>): boolean {
  const destination = read.properties?.appLogsConfiguration?.destination ?? null;

  return destination !== null && destination !== "";
}

/** A VNet as `shared.vnet` gives it, by ID: its name is the ID's last segment. */
function vnetRow(id: string, addressRange: string | null): NonNullable<SharedRows["vnet"]> {
  return { id, name: nameOf(id), addressRange };
}

/**
 * The VNet of a Project with an Environment: a
 * Borrowed one from the Environment's subnet in azine.json, with no read
 * and no range; azine's from the Environment's subnet as Azure has it
 * (it may carry another Project's name, when that one handed the
 * Environment over), with azine.json's range. Null outside a VNet, or when the
 * Environment can't be read. The VNet itself is never read.
 */
function environmentVnet(stage: StageToRead, read: z.infer<typeof environmentRead> | null): SharedRows["vnet"] {
  if (stage.subnet !== undefined) return vnetRow(vnetOfSubnet(stage.subnet), null);

  if (stage.network !== "vnet") return null;

  const subnet = read?.properties?.vnetConfiguration?.infrastructureSubnetId ?? null;

  return subnet === null ? null : vnetRow(vnetOfSubnet(subnet), stage.addressRange ?? null);
}

/**
 * The VNet of a Project with no Environment, as `azine.json` names it, with
 * no Azure read: the one someone else made, from the Function Apps' subnet;
 * else the one azine made, named after the Project. Null outside a VNet,
 * or when the Project's naming isn't given.
 */
async function functionsVnet(stage: StageToRead): Promise<SharedRows["vnet"]> {
  if (stage.network !== "vnet" && stage.functionsSubnet === undefined) return null;

  const id = stage.functionsSubnet === undefined ? (stage.naming === undefined ? null : await projectVnetNamed(stage.naming, groupIdAt(stage))) : vnetOfSubnet(stage.functionsSubnet);

  return id === null ? null : vnetRow(id, stage.functionsSubnet === undefined ? (stage.addressRange ?? null) : null);
}

/**
 * A job's own fields: its schedule or trigger from `azine.json`,
 * and from Azure whether it is paused and its last runs; the next run from
 * the cron (schedule.ts) unless it is paused, never deployed, or a trigger's.
 */
async function jobFields(arm: ArmClient, entry: AppToRead, jobId: string | null, now: number): Promise<JobFields> {
  const state = jobId === null ? null : await readJobState(arm, jobId);
  const paused = state?.paused ?? false;
  const next = entry.schedule === undefined || state === null || paused ? null : nextRun(entry.schedule, now);

  return {
    ...(entry.schedule !== undefined && { schedule: entry.schedule }),
    ...(entry.trigger !== undefined && { trigger: entry.trigger }),
    paused,
    nextRun: next?.toISOString() ?? null,
    lastRuns: state?.lastRuns ?? [],
  };
}
