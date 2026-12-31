// A job on the Container Apps Target: an App of kind `job`, made as a
// Container Apps Job in the Project's Environment, pulling from its
// registry with an identity of its own. Its Plan resource, its write (a
// read-modify-write of the whole Job), its status read, its env and its
// delete. Reached only through the Target interface (target.ts), which
// picks it for an App of kind `job`.
//
// Jobs are read and written at api-version 2026-07-01, the only one with
// `runningState` and suspend (observed).

import { z } from "zod";

import { containerAppDefinition, jobApiVersion, tagsOnly, nameOf } from "./arm/resources.ts";
import { appObject } from "./app-object.ts";
import { readEnvAt, withKeysSet } from "./container-apps-env.ts";
import { ranImageOf, runsOtherImage, tagOf } from "./build-env.ts";
import { containerAt } from "./container-apps-settings.ts";
import { envWrite } from "./env-record.ts";
import { AzineError } from "./errors.ts";
import { jobChanges, jobPropertiesWith } from "./job-settings.ts";
import { settingsChangeReason } from "./settings-changes.ts";
import { madeForProject, scheduledByAzine } from "./plan.ts";
import { isNotedReason } from "./drift.ts";
import { planDrift } from "./drift-plan.ts";
import { addressReason } from "./planned-addresses.ts";
import { sendUntilPullable } from "./pull-wait.ts";
import { readSecrets, withSecrets } from "./secret-store.ts";
import { appResourceChoice, settledName } from "./resource-names.ts";
import { holdsName } from "./settled-names.ts";

import type { RanImage } from "./apply.ts";
import type { PullGrant } from "./pull-wait.ts";
import type { ArmClient } from "./arm/client.ts";
import type { CloudProfile } from "./cloud.ts";
import type { ContainerAppDefinition, ContainerAppSecret } from "./arm/resources.ts";
import type { EngineDeps } from "./deps.ts";
import type { EnvWrite } from "./env-record.ts";
import type { AppIdentity, PlanInput, PlanItem, PlanNotice } from "./plan.ts";
import type { NamedApp } from "./resource-names.ts";
import type { SecretsAt } from "./secret-store.ts";
import type { AppHealth, AppPlace, AppSpec, AppStatus, EnvApp, OwnAt, OwnResource, Target } from "./target.ts";
import type { Json } from "./http/send.ts";


/**
 * Every right azine's jobs use, as ARM names the operations (the provider
 * lists `microsoft.app/jobs/…`: observed; Learn, "Jobs", security note, for
 * `start` and `listSecrets`): the write (checked before any write with the
 * Plan's), the delete, a run's start, the secrets every write sends back,
 * and the runs `status` reads. The identity shape takes them from here.
 */
export const jobActions = {
  write: "Microsoft.App/jobs/write",
  delete: "Microsoft.App/jobs/delete",
  start: "Microsoft.App/jobs/start/action",
  listSecrets: "Microsoft.App/jobs/listSecrets/action",
  executions: "Microsoft.App/jobs/executions/read",
} as const;

/** Where a Job's secrets are listed: `listSecrets` at the Jobs api-version, which Container Apps Jobs Operator and Contributor include through `Microsoft.App/jobs/*\/action` (Learn, "Jobs"). */
const jobSecretsAt: SecretsAt = { apiVersion: jobApiVersion, action: jobActions.listSecrets, resource: "Container Apps job" };

/** The reason the Plan gives for updating the Job. */
const newImage = "new image";

/** The ID of the Job named `name` in the resource group `groupId`. */
function jobId(groupId: string, name: string): string {
  return `${groupId}/providers/Microsoft.App/jobs/${name}`;
}

/**
 * The Job as the Plan wants it, named as an App's Container App is (the
 * name `azine.json` saves, else its convention's, else that with a hash when
 * another Project's Job has it): one the Project owns that runs another image than
 * the image key changes for a new image. A Job another Project made is
 * never written (CONTAINER_APP_TAKEN, as for a Container App).
 */
async function planJob(arm: ArmClient, project: NamedApp, where: AppPlace): Promise<PlanInput> {
  const idOf = (name: string) => jobId(where.groupId, name);
  const read = (name: string) => (where.groupExists ? arm.get(idOf(name), jobApiVersion, containerAppDefinition) : Promise.resolve(null));

  const choice = await appResourceChoice(project.naming, { name: project.app, containerApp: where.linkedName, job: true });
  const { name, found: existing } = await settledName(choice, read, (found) => !madeForProject(found.tags ?? {}, project.projectId));

  if (existing !== null && !madeForProject(existing.tags ?? {}, project.projectId)) {
    throw new AzineError("CONTAINER_APP_TAKEN", `The Container Apps job ${name} in ${nameOf(where.groupId)} wasn't made by this Project, so azine won't deploy to it`, {
      details: { resource: idOf(name) },
    });
  }

  const failed = existing?.properties?.provisioningState?.toLowerCase() === "failed";
  const found = existing === null ? null : failed ? { tags: existing.tags ?? {}, failed } : { tags: existing.tags ?? {} };
  const input: PlanInput = { kind: "job", id: idOf(name), name, location: where.location, wanted: true, existing: found, app: project.app };
  const running = existing?.properties?.template?.containers?.[0]?.image;

  if (existing !== null && (where.rebuilds === true || runsOtherImage(running === undefined ? undefined : (tagOf(running) ?? ""), where.imageTag))) input.change = newImage;

  // The same image, but azine.json says something else of the job than Azure has (`job set`, or a schedule changed in the portal): the next deploy writes it.
  // A value changed only in Azure is settled first (the Drift decision): one taken from Azure is no change of the job, but writes it so h= gets Azure's hash.
  const drifted = existing === null ? null : await planDrift("job", existing, where, project.app);
  const job = drifted?.job ?? where.job;

  if (drifted !== null && drifted.drift.length > 0) input.drift = drifted.drift;

  if (drifted !== null && drifted.conflicts.length > 0) input.conflicts = drifted.conflicts;

  if (drifted !== null && drifted.noted.length > 0) input.noted = drifted.noted;

  if (drifted !== null && job !== undefined) input.job = job;

  // A conflict compares as Azure has it: the question settles it, so it isn't one of azine.json's changes.
  const compared = drifted?.compared ?? job;
  const changes = existing === null || input.change !== undefined || compared === undefined ? [] : jobChanges(existing.properties ?? {}, compared, project.app, { scheduledByAzine: scheduledByAzine(existing.tags ?? {}) });

  if (changes.length > 0) input.change = settingsChangeReason(changes);

  // Nothing else writes the Job, but its drift does: a value taken from Azure, a conflict, a change made alike on both sides (h= moves).
  if (input.change === undefined && drifted?.reason !== undefined) input.change = drifted.reason;

  // Another App's address to set is a change of its own; a value only noted in h= goes with its write.
  if (where.addresses !== undefined) input.addresses = where.addresses;

  const addressed = existing === null ? undefined : addressReason(where.addresses);

  if (addressed !== undefined && (input.change === undefined || isNotedReason(input.change))) input.change = addressed;

  // The Job will be written, and every write sends its secrets back: a login that can't read them is refused now, before any write.
  // A tags-only write sends no secrets.
  if (existing !== null && ((input.change !== undefined && !isNotedReason(input.change)) || failed)) await readSecrets(arm, input.id, jobSecretsAt);

  return input;
}

/** A Job's properties as `jobPropertiesWith` takes them. */
const jobProperties = containerAppDefinition.shape.properties.unwrap();

/**
 * The whole Job to send: what Azure has (`current`, null for a new Job)
 * with azine's own settings set and everything else carried over as it is
 * (other containers and env vars, the secrets with their values, since a
 * `secrets` list replaces the whole list: observed; other identities and
 * registries; `runningState`, so a job paused in the portal stays paused:
 * observed). azine sets the image, its identity and
 * registry, the tags, the new Job's env keys with their secrets and the
 * record, and through `jobPropertiesWith` its trigger, its command and the
 * settings azine.json holds (job-settings.ts).
 */
function jobBody(current: ContainerAppDefinition | null, secrets: ContainerAppSecret[], item: PlanItem, spec: AppSpec, env: EnvWrite | null) {
  const job = item.job ?? {};
  const properties = current?.properties ?? {};
  const configuration: Record<string, Json> = z.record(z.string(), z.json()).parse(properties.configuration ?? {});
  const template = properties.template ?? {};
  const containers = template.containers ?? [];
  const at = containerAt(containers, spec.app);
  const ours = containers[at] ?? { name: spec.app };
  const written = new Set(env?.env.map((entry) => entry.name));
  const vars = [...(ours.env ?? []).filter((entry) => !written.has(entry.name)), ...(env?.env ?? [])];
  const identity = current?.identity;
  const identities = new Map(Object.keys(identity?.userAssignedIdentities ?? {}).map((id) => [id.toLowerCase(), id]));

  identities.set(spec.identityId.toLowerCase(), spec.identityId);

  const registries = z.array(z.object({ server: z.string() }).catchall(z.json())).catch([]).parse(configuration.registries ?? []).filter((entry) => entry.server.toLowerCase() !== spec.loginServer.toLowerCase());
  const container = { ...ours, image: spec.image, env: vars };
  const sent = containers.length === 0 ? [container] : containers.map((entry, index) => (index === at ? container : entry));

  const staged = jobProperties.parse({
    ...properties,
    environmentId: spec.environmentId,
    configuration: { ...configuration, registries: [...registries, { server: spec.loginServer, identity: spec.identityId }], secrets: withSecrets(secrets, env?.secrets ?? []) },
    template: { ...template, containers: sent },
  });

  return {
    ...current,
    location: item.location ?? null,
    tags: item.tags ?? {},
    identity: {
      type: /systemassigned/i.test(identity?.type ?? "") ? "SystemAssigned,UserAssigned" : "UserAssigned",
      userAssignedIdentities: Object.fromEntries([...identities.values()].map((id) => [id, {}])),
    },
    properties: jobPropertiesWith(staged, job, spec.app, current === null ? null : { scheduledByAzine: scheduledByAzine(current.tags ?? {}) }),
  };
}

/**
 * The Job's write. One Azure refuses because it can't yet look up the new
 * registry's name, or can't yet pull with the AcrPull this apply gave the
 * Job's identity, is sent again until it can, as a Container App's is
 * (`sendUntilPullable`, pull-wait.ts): a Job's refusal is its PUT's 400
 * `InvalidParameterValueInContainerTemplate` in the same words (observed
 * 2026-11-23; on a registry in ABAC mode, observed 2026-11-30).
 */
async function putJob(arm: ArmClient, deps: Pick<EngineDeps, "clock" | "logger">, item: PlanItem, spec: AppSpec, granted: PullGrant): Promise<PlanNotice[]> {
  await sendUntilPullable(deps, { name: item.name, step: item.id, identityId: spec.identityId, loginServer: spec.loginServer, image: spec.image }, granted, () => sendJob(arm, deps, item, spec));

  return [];
}

/** One write of the whole Job: read with its secret values, merged, and sent back in one PUT, which ARM's client waits out (201 with an operation to poll: observed). */
async function sendJob(arm: ArmClient, deps: Pick<EngineDeps, "clock">, item: PlanItem, spec: AppSpec): Promise<void> {
  // A Failed Job is written as read, never rebuilt from nothing: a Job has no revision to tell a failed create by.
  const found = await arm.get(item.id, jobApiVersion, containerAppDefinition);
  const read = found === null ? [] : await readSecrets(arm, item.id, jobSecretsAt);
  const { current, secrets } = await withKeysSet(found, read, spec.app, spec.addresses, deps.clock.now());
  const env = current === null && spec.env !== undefined && spec.env.keys.length > 0 ? await envWrite(spec.env.keys, { at: new Date(deps.clock.now()).toISOString(), by: spec.env.by }) : null;

  await arm.put(item.id, jobApiVersion, jobBody(current, secrets, item, spec, env), z.unknown());
}

/** A Job as `status` and the deploy's wait read it. */
const jobRead = z.object({
  id: z.string(),
  name: z.string(),
  tags: z.record(z.string(), z.string()).nullish(),
  properties: z
    .object({
      provisioningState: z.string().nullish(),
      /** `Ready`, `Progressing` or `Suspended`, at 2026-07-01 only (observed). */
      runningState: z.string().nullish(),
      template: z.object({ containers: z.array(z.object({ image: z.string().nullish() })).nullish() }).nullish(),
    })
    .nullish(),
});

/**
 * The deploy's wait for the Job: its write is done once ARM's operation
 * is (the client polls it), so this reads it once and says whether Azure
 * made it. A Job left Failed is AZURE_OPERATION_FAILED. A job has no
 * revision and no address.
 */
async function waitMade(arm: ArmClient, _deps: Pick<EngineDeps, "clock">, _cloud: CloudProfile, item: Pick<PlanItem, "id" | "name">, run: { firstDeploy: boolean; app?: string }): Promise<{ revision: string; fqdn: string | null }> {
  const found = await arm.get(item.id, jobApiVersion, jobRead);
  const state = found?.properties?.provisioningState ?? null;

  if (found === null || state?.toLowerCase() === "failed") {
    throw new AzineError("AZURE_OPERATION_FAILED", `The Container Apps job ${item.name} ${found === null ? "is gone right after it was written" : "was left Failed by Azure"}`, {
      next: { kind: "job-write-again" },
      retryable: true,
      details: { app: appObject(run.app ?? item.name, item.id, "job"), provisioningState: state },
    });
  }

  return { revision: "", fqdn: null };
}

/** A job has no URL: the deploy never asks one to answer. */
function noUrl(): Promise<number> {
  return Promise.reject(new AzineError("INTERNAL_ERROR", "A job has no URL to check"));
}

/** The Job's status as Azure has it, or null when it doesn't exist: no URL and no revision. */
async function readJob(arm: ArmClient, id: string): Promise<AppStatus | null> {
  const found = await arm.get(id, jobApiVersion, jobRead);

  if (found === null) return null;

  return { id: found.id, name: found.name, url: null, internalUrl: null, host: null, revision: null, image: found.properties?.template?.containers?.[0]?.image ?? null, provisioningState: found.properties?.provisioningState ?? null, latestRevision: null, tags: found.tags ?? {} };
}

/** How the Job is, from its provisioning state alone: its runs are `status`'s. */
function jobHealth(_arm: ArmClient, job: AppStatus): Promise<AppHealth> {
  const state = job.provisioningState?.toLowerCase() ?? "";

  return Promise.resolve({ state: state === "failed" ? "failed" : state === "inprogress" ? "updating" : "healthy", revision: null, createdAt: null });
}

/** The image the Job runs now, or null when it doesn't exist or isn't the Project's. */
async function jobImage(arm: ArmClient, app: { id: string; projectId: string }): Promise<string | null> {
  const job = await readJob(arm, app.id);

  return job === null || holdsName(app.projectId, job.tags) ? null : job.image;
}

/** The image the Job runs from the registry whose images start with `prefix` (a Job keeps no revisions). */
async function jobRan(arm: ArmClient, id: string, prefix: string): Promise<RanImage[]> {
  return ranImageOf((await readJob(arm, id))?.image ?? "", prefix);
}

/** Destroy's step for the job: the Job deleted, its executions with it (observed); one already gone counts as deleted. */
async function deleteJob(arm: ArmClient, id: string): Promise<void> {
  await arm.delete(id, jobApiVersion);
}

/** A Job as destroy reads it: by the ID `appId` makes, read from Azure (the subscription's Container Apps list holds no Jobs). */
async function jobOwn(arm: ArmClient, _project: AppIdentity, at: OwnAt): Promise<OwnResource[]> {
  const id = jobId(at.groupId, at.resourceName);
  const found = at.groupExists ? await arm.get(id, jobApiVersion, tagsOnly) : null;

  return [{ kind: "job", id, name: at.resourceName, existing: found === null ? null : { tags: found.tags ?? {} } }];
}

/** The Job's env: its containers' env vars and its secrets, as a Container App's. */
function readJobEnv(arm: ArmClient, app: EnvApp) {
  return readEnvAt(arm, app, { apiVersion: jobApiVersion, secrets: jobSecretsAt });
}

/** An env change sent back whole: the Job as read with only its env and secrets changed. */
async function writeJob(arm: ArmClient, id: string, body: Json): Promise<void> {
  await arm.put(id, jobApiVersion, body, z.unknown());
}

/** A job reads changed values on its next run: nothing to restart. */
function noRestart(): Promise<string | null> {
  return Promise.resolve(null);
}

/** The job on the Container Apps Target: an App of kind `job` as one Container Apps Job in the Project's Environment. */
export const containerAppsJobTarget: Target = {
  name: "container-apps",
  label: "Azure Container Apps",
  kind: "job",
  ownKinds: ["job", "identity", "pull-grant", "reader"],
  resource: "Container Apps job",
  runsImage: true,
  serves: false,
  // A job runs in no Preview, so its keys take Production and Development.
  keyScopes: ["production", "development"],
  noPreview: { is: "a job", because: "jobs don't run in Previews" },
  movedSuffix: "-ca",
  buildDetail: "built by Railpack, like your other Apps",
  kindAccess: { job: { apiVersion: jobApiVersion, write: jobActions.write } },
  /** None of an App's: a job's timeout, retries, parallelism, CPU and memory are its own (job-settings.ts), written by `job set` and applied by the next deploy; `app set` refuses a job. */
  settingFields: [],
  ownForDestroy: jobOwn,
  appId: jobId,
  plan: planJob,
  servedImage: jobImage,
  ranImages: jobRan,
  deploy: putJob,
  waitHealthy: waitMade,
  urlAnswers: noUrl,
  status: readJob,
  health: jobHealth,
  destroy: deleteJob,
  env: {
    store: "secrets",
    read: readJobEnv,
    write: (arm, _deps, app, body) => writeJob(arm, app.id, body),
    restart: noRestart,
  },
};
