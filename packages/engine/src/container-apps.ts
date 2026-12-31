// The Container Apps Target: the Container App's Plan resource, its deploy
// steps (createOrUpdate, the health wait, `URL answers`), its status read,
// its env writes and its delete. Reached only through the Target interface
// (target.ts), as `containerAppsTarget`.

import { z } from "zod";

import { containerApp, containerAppDefinition, microsoftAppApiVersion, neverRan, replica, revision, nameOf } from "./arm/resources.ts";
import { readContainerAppEnv, withKeysSet } from "./container-apps-env.ts";
import { ranImageOf, runsOtherImage, tagOf } from "./build-env.ts";
import { envScopes } from "./env-holder.ts";
import { portKey } from "./env-files.ts";
import { envWrite } from "./env-record.ts";
import { appObject } from "./app-object.ts";
import { containerAppLogs } from "./logs-hint.ts";
import { AzineError } from "./errors.ts";
import { waitForUrl } from "./cloud.ts";
import { madeForProject, withSettingsFingerprint } from "./plan.ts";
import { isNotedReason } from "./drift.ts";
import { planDrift } from "./drift-plan.ts";
import { forcedResetReason, loginRead, resetEntries } from "./forced.ts";
import { containerAppAddresses, ingressChange, ingressReason } from "./internal-app.ts";
import { readSecrets, withSecrets } from "./secret-store.ts";
import { containerAt, holdsSettings, sizedTemplate, templateSizing } from "./container-apps-settings.ts";
import { addressReason } from "./planned-addresses.ts";
import { sendUntilPullable } from "./pull-wait.ts";
import { plannedSignInKeys, putKeepingKeys, signInKeysReason, signInKeysRefused } from "./sign-in-keys.ts";
import { settingsChangeReason, settingsChanges } from "./settings-changes.ts";
import { appResourceChoice, settledName } from "./resource-names.ts";
import { readOwnApp } from "./settled-names.ts";

import type { ArmClient } from "./arm/client.ts";
import type { ContainerAppDefinition, ContainerAppSecret, Replica, Revision } from "./arm/resources.ts";
import type { CloudProfile } from "./cloud.ts";
import type { EngineDeps } from "./deps.ts";
import type { EnvWrite } from "./env-record.ts";
import type { RanImage } from "./apply.ts";
import type { PullGrant } from "./pull-wait.ts";
import type { AppIdentity, PlanInput, PlanItem, PlanNotice } from "./plan.ts";
import type { NamedApp } from "./resource-names.ts";
import type { AppHealth, AppPlace, AppSpec, AppStatus, LoginRead, OwnAt, OwnResource, Target } from "./target.ts";
import type { AppSettings, AppSettingsApplied } from "./app-settings.ts";
import type { ForcedReset } from "./forced.ts";
import type { DeployedApp } from "./env-apply.ts";
import type { LoginConfig } from "./easy-auth.ts";
import type { Json } from "./http/send.ts";
import type { NextStep } from "./next-step.ts";

const containerAppApiVersion = microsoftAppApiVersion;

/** A JSON object or list, its fields as ARM gave them: what a write sends back. */
const jsonObject = z.record(z.string(), z.json());
const jsonArray = z.array(z.json());

/** Azure's own code, as an ARM refusal carries it in its details. */
const azureCodeOf = z.object({ azureCode: z.string() });

/** The reason the Plan gives for updating the Container App. */
const newImage = "new image";

const pollMs = 5_000;

/**
 * The Container App as the Plan wants it: named as `azine.json` names it,
 * else `<app>`, else with a hash when another
 * resource already has that name in the group, so azine never updates an
 * App it doesn't own. One the Project owns that runs another image than
 * `imageTag`, the image key (a `--rebuild` of it counts as it), or when the key isn't known yet, changes for a new image.
 */
async function planContainerApp(arm: ArmClient, project: NamedApp, where: AppPlace): Promise<PlanInput> {
  const idOf = (name: string) => containerAppId(where.groupId, name);
  const read = (name: string) => (where.groupExists ? arm.get(idOf(name), containerAppApiVersion, containerAppDefinition) : Promise.resolve(null));

  const choice = await appResourceChoice(project.naming, { name: project.app, containerApp: where.linkedName, job: false });
  const { name, found: existing } = await settledName(choice, read, (found) => !madeForProject(found.tags ?? {}, project.projectId));

  // The name the Link gives, or the suffixed one, held by an App this Project didn't make: never updated, never reported as deployed.
  if (existing !== null && !madeForProject(existing.tags ?? {}, project.projectId)) {
    throw new AzineError("CONTAINER_APP_TAKEN", `The Container App ${name} in ${nameOf(where.groupId)} wasn't made by this Project, so azine won't deploy to it`, {
      details: { resource: idOf(name) },
    });
  }

  // One that never ran is created again, a first deploy's env with it.
  const current = existing === null || neverRan(existing) ? null : existing;
  const failed = current?.properties?.provisioningState?.toLowerCase() === "failed";
  const found = current === null ? null : failed ? { tags: current.tags ?? {}, failed } : { tags: current.tags ?? {} };
  const input: PlanInput = { kind: "container-app", id: idOf(name), name, location: where.location, wanted: true, existing: found, app: project.app };
  const running = current?.properties?.template?.containers?.[0]?.image;

  if (current !== null && (where.rebuilds === true || runsOtherImage(running === undefined ? undefined : (tagOf(running) ?? ""), where.imageTag))) input.change = newImage;

  // A value changed only in Azure is settled first: one taken from Azure is no change of the sizing, but writes the App so h= gets Azure's hash.
  const drifted = current === null ? null : await planDrift("container-app", current, where, project.app);
  const settings = drifted?.settings ?? where.settings;

  // A forced setting changed in Azure, from the same read: set again by the write, reported as a reset.
  const resets = current === null ? [] : containerAppResets(current, where.forced ?? {}, project.app);
  const drift = [...(drifted?.drift ?? []), ...resetEntries(resets)];

  if (drift.length > 0) input.drift = drift;

  if (drifted !== null && drifted.conflicts.length > 0) input.conflicts = drifted.conflicts;

  if (drifted !== null && drifted.noted.length > 0) input.noted = drifted.noted;

  // The same image, but azine.json sizes the App otherwise than Azure has it (`app set` on an App never deployed then): the next deploy writes it, as a Job's.
  const changes = current === null || input.change !== undefined || settings === undefined ? [] : settingsChanges(templateSizing(current.properties?.template, project.app), settings);

  if (changes.length > 0) input.change = settingsChangeReason(changes);

  // Its access opens it to the outside or closes it, whatever else writes it.
  const ingress = current === null ? null : ingressChange(current.properties?.configuration?.ingress?.external, current.tags ?? {}, where.forced?.internal === true);

  if (ingress !== null) input.ingress = ingress;

  if (input.change === undefined && ingress !== null) input.change = ingressReason;

  // Nothing else writes the App, but its drift does: a value taken from Azure, a conflict, a change made alike on both sides (h= moves).
  // A value only noted in h= is a tags-only write when nothing else writes the App; a forced setting's reset writes it whole, h= with it.
  if (input.change === undefined && drifted?.reason !== undefined && !isNotedReason(drifted.reason)) input.change = drifted.reason;

  if (input.change === undefined && resets.length > 0) input.change = forcedResetReason;

  if (input.change === undefined && drifted?.reason !== undefined) input.change = drifted.reason;

  // Another App's address to set is a change of its own; a value only noted in h= goes with its write.
  if (where.addresses !== undefined) input.addresses = where.addresses;

  const addressed = current === null ? undefined : addressReason(where.addresses);

  if (addressed !== undefined && (input.change === undefined || isNotedReason(input.change))) input.change = addressed;

  // Azure keeps an ASP.NET Core App's sign-in keys: one that runs without that gets it, whatever else writes it.
  if (where.keepsKeys === true) input.signInKeys = where.groupExists ? await plannedSignInKeys(arm, input.id, current !== null) : "set";

  if (current !== null && input.signInKeys === "set" && (input.change === undefined || isNotedReason(input.change))) input.change = signInKeysReason;

  // The App will be written, and every write sends its secrets back: a login that can't read them is refused now, before any write.
  // A tags-only write sends no secrets.
  if (current !== null && ((input.change !== undefined && !isNotedReason(input.change)) || failed)) await readSecrets(arm, input.id);

  return input;
}

/**
 * Creates or updates the Container App: single-revision mode (the old
 * revision serves until the new one is ready), ingress on the App's port
 * (external, unless only the Environment's other Apps reach it) with `PORT` set to it and TCP probes on it, the image pulled
 * with the Project's identity. An existing App is read first, with its
 * secret values, and sent back whole with only these changes (see
 * `containerAppBody`). A PUT of the whole App, tagged in the same
 * request. A PUT that ends in provisioning state Failed, as one whose
 * new revision can't start does, is left to the health wait, which reads
 * the revision and says why. One Azure refuses because it can't yet look
 * up the registry's name, or can't yet pull with the AcrPull this apply
 * granted, is sent again until it can (`sendUntilPullable`, pull-wait.ts,
 * shared with a Job's write).
 */
async function putContainerApp(arm: ArmClient, deps: Pick<EngineDeps, "clock" | "logger">, item: PlanItem, spec: AppSpec, granted: PullGrant): Promise<PlanNotice[]> {
  const notices: PlanNotice[] = [];

  await sendUntilPullable(deps, { name: item.name, step: item.id, identityId: spec.identityId, loginServer: spec.loginServer, image: spec.image }, granted, async () => {
    if (!(await sendContainerApp(arm, deps, item, spec))) notices.push(signInKeysRefused(spec.app));
  });

  return notices;
}

/** The probe types azine writes; a probe of another type (a Startup probe added in the portal) is someone else's. */
const ourProbeTypes = ["Liveness", "Readiness"] as const;

/** azine's probes: TCP on the App's port, so a hung process is restarted (liveness) and gets no traffic meanwhile (readiness). */
function probesOn(port: number) {
  return ourProbeTypes.map((type) => ({ type, tcpSocket: { port } }));
}

/**
 * The Container App's forced settings, the one place its write
 * (`containerAppBody`) and its Plan's comparison (`containerAppResets`)
 * read: single-revision mode (one revision serves at a time, the old one until
 * the new one is ready) and transport `auto`. The external ingress, the target
 * port, the probes, the identity and the registry entry follow the App's
 * access, port, identity and registry (`ForcedAt`).
 */
const forced = { revisionMode: "Single", transport: "auto" } as const;

/** What the Container App's access-, port-, identity- and registry-bound forced settings follow; one the Plan doesn't know is not compared, but for `internal`: absent, its ingress is external. */
export type ForcedAt = { internal?: boolean | undefined; port?: number | undefined; identityId?: string | undefined; loginServer?: string | undefined };

/** One probe as Azure gives it back: its type, its TCP port, and whether it sets nothing else (azine's set only `tcpSocket.port`, observed). */
const probeRead = z
  .object({ type: z.string(), tcpSocket: z.object({ port: z.number().nullish() }).nullish() })
  .catchall(z.json())
  .transform((probe) => {
    const { type, tcpSocket, ...rest } = probe;

    return { type, port: tcpSocket?.port ?? null, plain: Object.values(rest).every((value) => value === null) };
  });

/** Ingress as Azure gives it back; null when it is off (the portal's "Ingress" unticked). */
const ingressRead = z.object({ external: z.boolean().nullish(), targetPort: z.number().nullish(), transport: z.string().nullish() }).nullable();

/**
 * The Container App's forced settings as its GET has them, parsed where
 * Azure's answer enters (its spellings, observed: `Http2`, `Multiple`). Each is undefined where Azure leaves it out.
 */
const forcedRead = z.object({
  identity: z.object({ userAssignedIdentities: z.record(z.string(), z.json()).nullish() }).nullish(),
  properties: z
    .object({
      configuration: z
        .object({
          activeRevisionsMode: z.string().nullish(),
          ingress: ingressRead.optional(),
          registries: z.array(z.object({ server: z.string(), identity: z.string().nullish() })).nullish(),
        })
        .nullish(),
      template: z.object({ containers: z.array(z.object({ name: z.string(), probes: z.array(probeRead).nullish() })).nullish() }).nullish(),
    })
    .nullish(),
});

/**
 * The forced settings `current` (the App as the Plan's GET has it) holds
 * otherwise than azine writes them for the App `app` at `at`. Transport
 * and revision mode compare without case (Azure answers `Http2`,
 * `Multiple`) and print in lower case. A value
 * Azure leaves out is not a change. Only azine's own entries count: its
 * Liveness and Readiness probes on its container, its identity among the
 * App's, its registry's entry; others the portal added are left alone and
 * not reported.
 */
function containerAppResets(current: ContainerAppDefinition, at: ForcedAt, app: string): ForcedReset[] {
  const read = forcedRead.safeParse(current);

  if (!read.success) return [];

  const configuration = read.data.properties?.configuration;
  const ingress = configuration?.ingress;
  const resets: ForcedReset[] = [];
  const lower = (value: string) => value.toLowerCase();
  const mode = configuration?.activeRevisionsMode ?? null;

  if (mode !== null && lower(mode) !== lower(forced.revisionMode)) resets.push({ field: "revisionMode", azure: lower(mode), set: lower(forced.revisionMode) });

  const external = at.internal !== true;

  // Ingress turned off reads null: no external ingress, and none at all for an App that wants none from outside. A change of its access is no reset.
  if (ingress === null) resets.push({ field: "ingressExternal", azure: external ? false : null, set: external });
  else if ((ingress?.external ?? external) !== external && ingressChange(ingress?.external, current.tags ?? {}, !external) === null) resets.push({ field: "ingressExternal", azure: !external, set: external });

  const targetPort = ingress?.targetPort ?? null;

  if (at.port !== undefined && targetPort !== null && targetPort !== at.port) resets.push({ field: "targetPort", azure: targetPort, set: at.port });

  const transport = ingress?.transport ?? null;

  if (transport !== null && lower(transport) !== forced.transport) resets.push({ field: "transport", azure: lower(transport), set: forced.transport });

  const containers = read.data.properties?.template?.containers ?? [];
  const ours = containers[containerAt(containers, app)];

  if (at.port !== undefined && ours !== undefined) {
    const probes = ours.probes ?? [];
    const kept = ourProbeTypes.every((type) => probes.some((probe) => probe.type === type && probe.port === at.port && probe.plain));

    if (!kept) resets.push({ field: "probes", azure: null, set: null });
  }

  const identityId = at.identityId?.toLowerCase();

  if (identityId !== undefined && !Object.keys(read.data.identity?.userAssignedIdentities ?? {}).some((id) => lower(id) === identityId)) resets.push({ field: "identity", azure: null, set: null });

  if (identityId !== undefined && at.loginServer !== undefined) {
    const server = lower(at.loginServer);
    const entry = (configuration?.registries ?? []).find((registry) => lower(registry.server) === server);

    if (entry === undefined || lower(entry.identity ?? "") !== identityId) resets.push({ field: "registry", azure: null, set: null });
  }

  return resets;
}

/**
 * The whole Container App to send: what Azure has (`current`, null for a
 * new App) with azine's own settings set, and everything else carried over
 * as it is: other env vars and containers, the secrets with their values
 * (a PUT without them deletes them), scale, CPU and memory, the rest of
 * ingress, other identities and registries (a Key Vault secret's, a
 * sidecar's). azine sets the image, `PORT` and the target port, its
 * identity and registry, single-revision mode, whether its ingress is
 * external, the probes, the tags, and the env keys of `env` with their secrets and the
 * record. Each is set as azine wants it, whatever the portal changed it
 * to: the forced ones from `forced`, and the Plan reported each the
 * portal changed as a reset (`containerAppResets`).
 */
function containerAppBody(current: ContainerAppDefinition | null, secrets: ContainerAppSecret[], item: PlanItem, spec: AppSpec, env: EnvWrite | null) {
  const properties = current?.properties ?? {};
  const configuration = properties.configuration ?? {};
  const { revisionSuffix: _suffix, ...template } = properties.template ?? {};
  const containers = template.containers ?? [];
  // azine names the App's container after it; another container someone added is carried over.
  const at = containerAt(containers, spec.app);
  const ours = containers[at] ?? { name: spec.app };
  const port = { name: portKey, value: String(spec.port) };
  // The env keys written replace any env var of their name.
  const written = new Set(env?.env.map((entry) => entry.name));
  const vars = [...(ours.env ?? []).filter((entry) => !written.has(entry.name)), ...(env?.env ?? [])];
  const identity = current?.identity;
  // By ID, which ARM may give back in its own casing: one identity named twice would be refused.
  const identities = new Map(Object.keys(identity?.userAssignedIdentities ?? {}).map((id) => [id.toLowerCase(), id]));
  identities.set(spec.identityId.toLowerCase(), spec.identityId);

  const registries = (configuration.registries ?? []).filter((entry) => entry.server.toLowerCase() !== spec.loginServer.toLowerCase());

  const container = {
    ...ours,
    image: spec.image,
    env: vars.some((entry) => entry.name === portKey) ? vars.map((entry) => (entry.name === portKey ? port : entry)) : [...vars, port],
    probes: [...(ours.probes ?? []).filter((probe) => !ourProbeTypes.some((type) => type === probe.type)), ...probesOn(spec.port)],
  };

  return {
    ...current,
    location: item.location ?? null,
    tags: item.tags ?? {},
    identity: {
      type: /systemassigned/i.test(identity?.type ?? "") ? "SystemAssigned,UserAssigned" : "UserAssigned",
      // Each by ID alone: its principal and client IDs are Azure's to fill in.
      userAssignedIdentities: Object.fromEntries([...identities.values()].map((id) => [id, {}])),
    },
    properties: {
      ...properties,
      environmentId: spec.environmentId,
      configuration: {
        ...configuration,
        activeRevisionsMode: forced.revisionMode,
        ingress: { ...configuration.ingress, external: spec.internal !== true, targetPort: spec.port, transport: forced.transport },
        registries: [...registries, { server: spec.loginServer, identity: spec.identityId }],
        secrets: withSecrets(secrets, env?.secrets ?? []),
      },
      // Without its revision suffix: a new revision under the old one's name would be refused.
      // The sizing azine.json holds set on it; a field it doesn't hold kept as Azure has it.
      template: sizedTemplate({ ...template, containers: containers.length === 0 ? [container] : containers.with(at, container) }, spec.app, spec.settings ?? {}),
    },
  };
}

/** One write of the whole Container App: read with its secret values, merged, and sent back in one PUT; false when Azure refused to keep its sign-in keys. */
async function sendContainerApp(arm: ArmClient, deps: Pick<EngineDeps, "clock">, item: PlanItem, spec: AppSpec): Promise<boolean> {
  const found = await arm.get(item.id, containerAppApiVersion, containerAppDefinition);
  // One a failed create left behind, as the registry retry finds it, is sent as new: Azure won't list its secrets.
  const there = found === null || neverRan(found) ? null : found;
  const read = there === null ? [] : await readSecrets(arm, item.id);
  const { current, secrets } = await withKeysSet(there, read, spec.app, spec.addresses, deps.clock.now());
  // A new App only: the record says when the keys were written, so it is made right before the PUT that writes them.
  const env = current === null && spec.env !== undefined && spec.env.keys.length > 0 ? await envWrite(spec.env.keys, { at: new Date(deps.clock.now()).toISOString(), by: spec.env.by }) : null;

  return putWholeApp(arm, deps, item, containerAppBody(current, secrets, item, spec, env), item.signInKeys !== undefined);
}

/**
 * Sends the whole Container App in one PUT. One that ends in provisioning
 * state Failed, as one whose new revision can't start does, is left to the
 * health wait, which reads the revision and says why. One Azure is still
 * working on stops once the Environment turns out suspended. An ASP.NET
 * Core App's sign-in keys stay as Azure has them, or are kept from now on
 * with `keepsKeys`; false when Azure refused that (`putKeepingKeys`).
 */
async function putWholeApp(arm: ArmClient, deps: Pick<EngineDeps, "clock">, app: Pick<PlanItem, "id" | "name">, body: Json, keepsKeys = false): Promise<boolean> {
  return putKeepingKeys(arm, app.id, body, keepsKeys, async (apiVersion, sent) => {
    await arm.put(app.id, apiVersion, sent, containerApp, suspensionCheck(arm, deps, app)).catch((error: Error) => {
      const refused = error instanceof AzineError ? azureCodeOf.safeParse(error.details) : null;

      if (refused?.success !== true || !/^provisioningfailed$/i.test(refused.data.azureCode)) throw error;
    });
  });
}

/** How long a write or a health wait goes on before azine asks whether Azure suspended the Environment, and how often it asks after that. */
const suspensionAfterMs = 2 * 60_000;
const suspensionEveryMs = 60_000;

/**
 * A check for a wait on the Container App `app`, called between its reads:
 * once the wait has gone on for `suspensionAfterMs`, and every
 * `suspensionEveryMs` after, it lists the App's revisions, and throws when
 * Azure refuses the list because it suspended the Environment. Azure
 * suspended one for about 15 minutes, "due to unknown reasons": the list
 * was refused with `ManagedClusterSuspended` while the Environment itself
 * read Succeeded, so nothing else azine reads shows it (observed
 * 2026-12-14). Any other refusal says nothing about that, as a new App's
 * list may not be there yet: the wait goes on, and its own end says why.
 */
function suspensionCheck(arm: ArmClient, deps: Pick<EngineDeps, "clock">, app: Pick<PlanItem, "id" | "name">): () => Promise<void> {
  let next = deps.clock.now() + suspensionAfterMs;

  return async () => {
    if (deps.clock.now() < next) return;

    await arm.list(`${app.id}/revisions`, containerAppApiVersion, z.unknown()).catch((error: Error) => {
      if (!(error instanceof AzineError)) throw error;

      if (azureCodeOf.safeParse(error.details).data?.azureCode !== "ManagedClusterSuspended") return;

      throw new AzineError("AZURE_OPERATION_FAILED", `Azure has suspended the Environment ${app.name} runs in: Azure says "${error.message}"`, {
        hint: "wait a few minutes for Azure to resume it, then run the command again",
        retryable: true,
        ...(error.details !== undefined && { details: error.details }),
      });
    });

    next = deps.clock.now() + suspensionEveryMs;
  };
}

/**
 * Destroy's step for the App: deletes the Container App, its revisions
 * with it; one already gone counts as deleted.
 */
async function deleteContainerApp(arm: ArmClient, id: string): Promise<void> {
  await arm.delete(id, containerAppApiVersion);
}

/**
 * Waits until the Container App's latest revision is provisioned, healthy
 * and the one Azure routes to (the App's latest ready revision); returns
 * it and the App's FQDN. A revision that fails, or isn't all three in
 * time, is REVISION_UNHEALTHY: azine deactivates nothing, so the revision
 * before it keeps serving. An Environment Azure suspended ends the wait
 * sooner (`suspensionCheck`).
 */
async function waitHealthy(
  arm: ArmClient,
  deps: Pick<EngineDeps, "clock">,
  cloud: CloudProfile,
  item: Pick<PlanItem, "id" | "name">,
  run: { firstDeploy: boolean; app?: string; path?: string },
): Promise<{ revision: string; fqdn: string | null; internal?: boolean }> {
  const deadline = deps.clock.now() + cloud.healthTimeoutMs;
  // Why the wait would end unhealthy now: what the latest revision last said.
  let why = "never became healthy (no revision yet)";
  // Azure's own words on why, as the latest revision last gave them.
  let said: Said = {};
  const checkSuspended = suspensionCheck(arm, deps, item);

  for (;;) {
    const app = await arm.get(item.id, containerAppApiVersion, containerApp);
    const latest = app?.properties?.latestRevisionName ?? null;
    const found = latest === null ? null : await arm.get(`${item.id}/revisions/${latest}`, containerAppApiVersion, revision);
    const state = found?.properties ?? {};
    const appState = app?.properties?.provisioningState ?? "Succeeded";
    // The port the App's ingress sends to, which a crashing container never answered on.
    const port = app?.properties?.configuration?.ingress?.targetPort ?? null;

    if (latest !== null) {
      said = saidOf(state);
      const reason = said.runningStateDetails ?? said.provisioningError;

      why = `never became healthy (provisioning ${state.provisioningState ?? "unknown"}, running ${state.runningState ?? "unknown"}, health ${state.healthState ?? "unknown"})${reason === undefined ? "" : `: Azure says "${reason}"`}`;
    }

    // A revision that failed says the most about why.
    if (state.provisioningState === "Failed") throw unhealthy(cloud, item, latest, why, { ...run, port }, said);

    // So does one whose first replica failed to start: Azure doesn't try again, so waiting out the timeout changes nothing (`activationFailed`).
    if (activationFailed(state.runningState)) throw unhealthy(cloud, item, latest, why, { ...run, port }, said);

    // Then the App's own state: a failed update can leave the latest revision on the old, healthy one.
    if (appState === "Failed") throw unhealthy(cloud, item, latest, "never became healthy (the Container App's update failed, its latest revision still the one before)", { ...run, port }, {});

    const ready = app?.properties?.latestReadyRevisionName ?? null;

    if (latest !== null && appState === "Succeeded" && state.provisioningState === "Provisioned" && state.healthState === "Healthy") {
      // Azure reports the new revision healthy a moment before it routes to it; until the App names it the latest ready, the URL still serves the one before.
      if (ready === latest) return { revision: latest, fqdn: app?.properties?.configuration?.ingress?.fqdn ?? null, internal: app?.properties?.configuration?.ingress?.external === false };

      why = `is healthy, but Azure still routes to ${ready ?? "no revision"}`;
      said = {};
    }

    if (deps.clock.now() >= deadline) throw unhealthy(cloud, item, latest, why, { ...run, port }, said);

    await checkSuspended();
    await deps.clock.sleep(pollMs);
  }
}

/**
 * Whether a revision's running state says its first replica failed to
 * start, which Azure never retries out of. Learn ("Update and deploy
 * changes in Azure Container Apps", Running status, updated 2026-02-26,
 * read 2026-12-01): "Activation failed: The first replica failed to
 * provision". Observed on real Azure, 2026-12-01: a start command naming
 * a missing file read `Activating` for about five minutes, then
 * `ActivationFailed` with 0 replicas on every read for the five minutes
 * left of azine's timeout.
 */
function activationFailed(runningState: string | null | undefined): boolean {
  return runningState?.toLowerCase() === "activationfailed";
}

/** What a revision says about why it runs as it does, in Azure's words and under its field names; a field Azure leaves out or empty isn't there. */
type Said = { runningStateDetails?: string; provisioningError?: string };

function saidOf(state: Pick<NonNullable<Revision["properties"]>, "runningStateDetails" | "provisioningError">): Said {
  const said: Said = {};
  const details = state.runningStateDetails?.trim() ?? "";
  const error = state.provisioningError?.trim() ?? "";

  if (details !== "") said.runningStateDetails = details;

  if (error !== "") said.provisioningError = error;

  return said;
}

/**
 * Whether Azure says the revision's container is crashing. A container
 * that exits and one that runs but never listens on the target port end
 * alike: the revision `Failed / Failed / Unhealthy` with
 * `runningStateDetails` "1/1 Container crashing: <container>" and
 * `provisioningError` "Container crashing: <container>"; ARM tells them
 * apart only in the replicas, and gives no exit code (real Azure,
 * 2026-11-16).
 */
function crashing(said: Said): boolean {
  return [said.runningStateDetails, said.provisioningError].some((text) => text !== undefined && /\bContainer crashing\b/i.test(text));
}

/**
 * REVISION_UNHEALTHY for the Container App's revision `latest`, with where
 * its logs are as `details.logs`: the message and
 * hint name no command, the logs hint under them does.
 */
function unhealthy(cloud: CloudProfile, item: Pick<PlanItem, "id" | "name">, latest: string | null, why: string, run: { firstDeploy: boolean; app?: string; path?: string; port: number | null }, said: Said): AzineError {
  // azine deactivates nothing: in single-revision mode the revision before keeps its traffic.
  const before = run.firstDeploy ? "this was its first deploy, so nothing served before; the Container App is kept" : "the revision before it still serves";
  const app = run.app ?? item.name;

  // A container that exits, or never listens, may be a job deployed as a web App: the hint turns it into one.
  // The web App goes first: a job's name can't be an App's, so `job add` under the App's name works once `destroy --app` dropped it.
  const next: NextStep = crashing(said) ? { kind: "revision-crashing", app, port: run.port, path: run.path ?? null } : { kind: "revision-unhealthy" };

  return new AzineError("REVISION_UNHEALTHY", `${latest ?? "The new revision"} of ${item.name} ${why}; ${before}.`, {
    next,
    details: { app: appObject(app, item.id), revision: latest, ...said, logs: containerAppLogs(cloud, item.id) },
  });
}

/** REVISION_UNHEALTHY for a restart whose revision didn't run again in time, with where its logs are (`details.logs`). */
function notRestarted(cloud: CloudProfile, app: { id: string; name: string; app: string }, name: string | null, why: string): AzineError {
  return new AzineError("REVISION_UNHEALTHY", `${name ?? "The Container App"} of ${app.name} ${why}.`, {
    hint: "read the App's logs; the new values are saved in Azure, so the App runs them once its replicas start again",
    details: { app: appObject(app.app, app.id), revision: name, logs: containerAppLogs(cloud, app.id) },
  });
}

/** Whether a replica runs: its own running state, else every container of it ready. */
function replicaRuns(found: Replica): boolean {
  const state = found.properties?.runningState;

  if (state !== undefined && state !== null) return state === "Running";

  const containers = found.properties?.containers ?? [];

  return containers.length > 0 && containers.every((container) => container.ready === true);
}

/** When a replica was made, in milliseconds since the epoch; never for one that doesn't say. */
function madeAt(found: Replica): number {
  const time = Date.parse(found.properties?.createdTime ?? "");

  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/**
 * Restarts the Container App's latest ready revision, so its replicas start
 * again with the secrets' new values (a secret's value reaches a running
 * replica only when it starts), and waits until every replica was made
 * after the restart and runs, as Azure replaces them one at a time. Times
 * are Azure's own, compared with the newest replica before the restart, so
 * this machine's clock doesn't matter. Returns the revision. One whose
 * replicas don't all run in time is REVISION_UNHEALTHY.
 */
async function restartRevision(arm: ArmClient, deps: Pick<EngineDeps, "clock">, cloud: CloudProfile, app: { id: string; name: string; app: string }): Promise<string> {
  const found = await arm.get(app.id, containerAppApiVersion, containerApp);
  const name = found?.properties?.latestReadyRevisionName ?? found?.properties?.latestRevisionName ?? null;

  if (name === null) throw notRestarted(cloud, app, null, "has no revision to restart");

  const path = `${app.id}/revisions/${name}`;
  const before = await arm.list(`${path}/replicas`, containerAppApiVersion, replica);
  const newest = Math.max(Number.NEGATIVE_INFINITY, ...before.map(madeAt));
  const deadline = deps.clock.now() + cloud.healthTimeoutMs;
  // Azure's default minimum is 0 (a Preview's always is): such a revision may stop its replicas at the restart and start the next on a request.
  const scalesToZero = (found?.properties?.template?.scale?.minReplicas ?? 0) === 0;

  await arm.post(`${path}/restart`, containerAppApiVersion, null, z.unknown());

  for (;;) {
    const replicas = await arm.list(`${path}/replicas`, containerAppApiVersion, replica);
    const waiting = replicas.filter((entry) => !(madeAt(entry) > newest && replicaRuns(entry)));

    // A revision that ran replicas runs them again; one scaled to zero starts its next with the new values.
    if (waiting.length === 0 && (replicas.length > 0 || before.length === 0 || scalesToZero)) return name;

    if (deps.clock.now() >= deadline) {
      throw notRestarted(cloud, app, name, `didn't run again after its restart: ${waiting.length} of its ${replicas.length} replicas are still from before it, or not running`);
    }

    await deps.clock.sleep(pollMs);
  }
}

/**
 * The `URL answers` step: `https://<fqdn>/` answers with any status below
 * 500, retried while a new ingress or DNS name catches up. Returns the
 * status; one that never answers is URL_UNREACHABLE.
 */
async function urlAnswers(
  deps: Pick<EngineDeps, "clock" | "fetch" | "logger">,
  cloud: CloudProfile,
  fqdn: string,
  served: { revision: string; previousImage: string | null },
): Promise<number> {
  return waitForUrl(deps, cloud, fqdn, pollMs, (last) => urlUnreachable(`https://${fqdn}`, cloud.urlTimeoutMs, last, served));
}

/**
 * URL_UNREACHABLE: the healthy revision has the traffic now, and azine has
 * no rollback, so it names the image that served before
 * (`details.previousImage`, its tag the source and env hashes); on a first
 * deploy there is none, and the Container App is kept.
 */
function urlUnreachable(url: string, timeoutMs: number, last: string, served: { revision: string; previousImage: string | null }): AzineError {
  const previous = served.previousImage;
  const before = previous === null ? "nothing served before this deploy; the Container App is kept" : `the image served before was ${previous}`;

  return new AzineError("URL_UNREACHABLE", `${url} didn't answer within ${duration(timeoutMs)} (${last}); revision ${served.revision} is healthy and has the traffic, and ${before}`, {
    next: { kind: "url-settling", previous: previous !== null },
    details: { url, revision: served.revision, previousImage: previous === null ? null : { reference: previous } },
  });
}

/** A deadline as a message names it: whole minutes as `3 min`, anything else in seconds. */
function duration(milliseconds: number): string {
  return milliseconds % 60_000 === 0 ? `${milliseconds / 60_000} min` : `${Math.round(milliseconds / 1_000)} s`;
}

/** The Container App's status as Azure has it, or null when it doesn't exist. */
async function readContainerApp(arm: ArmClient, id: string): Promise<AppStatus | null> {
  const found = await arm.get(id, containerAppApiVersion, containerApp);

  if (found === null) return null;

  return {
    id: found.id,
    name: found.name,
    ...containerAppAddresses(found.name, found.properties?.configuration?.ingress),
    revision: found.properties?.latestReadyRevisionName ?? found.properties?.latestRevisionName ?? null,
    image: found.properties?.template?.containers?.[0]?.image ?? null,
    provisioningState: found.properties?.provisioningState ?? null,
    latestRevision: found.properties?.latestRevisionName ?? null,
    tags: found.tags ?? {},
  };
}

/**
 * How the App runs: its latest revision's provisioning and health as
 * Azure reports them (provisioningState `Provisioning`,
 * `Provisioned` or `Failed`; healthState `Healthy`, `Unhealthy` or `None`:
 * Learn, Revisions - Get, 2024-03-01), and when it was made. An App still
 * provisioning, or with no revision yet, is `updating`; `None` (no probe
 * answered yet, or no replica running) reads as healthy, as Azure serves it.
 */
async function appHealth(arm: ArmClient, app: AppStatus): Promise<AppHealth> {
  const appState = app.provisioningState?.toLowerCase() ?? "";

  if (app.latestRevision === null) return { state: appState === "failed" ? "failed" : "updating", revision: null, createdAt: null };

  const found = await arm.get(`${app.id}/revisions/${app.latestRevision}`, containerAppApiVersion, revision);
  const provisioning = found?.properties?.provisioningState?.toLowerCase() ?? "";
  const health = found?.properties?.healthState?.toLowerCase() ?? "";
  const failed = provisioning === "failed" || appState === "failed";
  const updating = provisioning === "provisioning" || appState === "inprogress";
  const state = failed ? "failed" : updating ? "updating" : health === "unhealthy" ? "unhealthy" : "healthy";

  return { state, revision: app.latestRevision, createdAt: found?.properties?.createdTime ?? null };
}

/** The image the App's latest ready revision runs (the one serving before this deploy), or null when it has none. */
async function servedImage(arm: ArmClient, app: { id: string; projectId: string }): Promise<string | null> {
  const found = await readOwnApp(arm, app, containerAppApiVersion, containerApp);
  const ready = found?.properties?.latestReadyRevisionName ?? null;

  if (ready === null) return null;

  const served = await arm.get(`${app.id}/revisions/${ready}`, containerAppApiVersion, revision);

  return served?.properties?.template?.containers?.[0]?.image ?? null;
}

/** The images a Container App's revisions (up to the 100 inactive ones Container Apps keeps, and the current one) ran from the registry whose images start with `prefix`. */
async function ranFrom(arm: ArmClient, appId: string, prefix: string): Promise<RanImage[]> {
  const revisions = await arm.list(`${appId}/revisions`, containerAppApiVersion, revision);

  return revisions.flatMap((entry) => ranImageOf(entry.properties?.template?.containers?.[0]?.image ?? "", prefix));
}

/** The ID of the Container App named `name` in the resource group `groupId`. */
function containerAppId(groupId: string, name: string): string {
  return `${groupId}/providers/Microsoft.App/containerApps/${name}`;
}

/** A Container App as destroy reads it: from the subscription's Container Apps destroy listed, by the ID `appId` makes. */
function containerAppOwn(_arm: ArmClient, _project: AppIdentity, at: OwnAt): Promise<OwnResource[]> {
  const id = containerAppId(at.groupId, at.resourceName);
  const found = at.listed.find((candidate) => candidate.id.toLowerCase() === id.toLowerCase()) ?? null;

  return Promise.resolve([{ kind: "container-app", id, name: at.resourceName, existing: found === null ? null : { tags: found.tags ?? {} } }]);
}

/** The Container App's sizing as Azure has it; null when it doesn't exist or isn't the Project's, or never ran. */
async function readSizing(arm: ArmClient, app: DeployedApp): Promise<{ sizing: AppSettings; tags: Record<string, string> } | null> {
  const found = await readOwnApp(arm, app, containerAppApiVersion, containerAppDefinition);

  return found === null || neverRan(found) ? null : { sizing: templateSizing(found.properties?.template, app.app), tags: found.tags ?? {} };
}

/**
 * `app set` on a Container App: the App read with its secret values (a
 * PUT without them deletes them), its template sized and sent back whole,
 * then the health wait, as a deploy waits for its revision: a scale or
 * resources change is a new revision (Learn, "Scaling in Azure Container
 * Apps": editing scale creates a new revision). Settings Azure already
 * holds send nothing. The App's `h=` moves with the fields sent. Null for
 * an App that doesn't exist or isn't the Project's.
 */
async function writeSizing(arm: ArmClient, deps: Pick<EngineDeps, "clock">, cloud: CloudProfile, app: DeployedApp, settings: AppSettings, check: (azure: AppSettings) => void): Promise<AppSettingsApplied | null> {
  const found = await readOwnApp(arm, app, containerAppApiVersion, containerAppDefinition);

  if (found === null || neverRan(found)) return null;

  const template = found.properties?.template;

  // Before anything is sent: against the replicas set in the portal.
  check(templateSizing(template, app.app));

  if (holdsSettings(template, app.app, settings)) return { revision: found.properties?.latestRevisionName ?? null, azure: templateSizing(template, app.app) };

  const secrets = await readSecrets(arm, app.id);
  // Without its revision suffix: a new revision under the old one's name would be refused.
  const { revisionSuffix: _suffix, ...kept } = template ?? {};
  const body = jsonObject.parse(found);
  const properties = jsonObject.parse(found.properties ?? {});
  const configuration = jsonObject.parse(found.properties?.configuration ?? {});

  body.properties = { ...properties, configuration: { ...configuration, secrets: jsonArray.parse(withSecrets(secrets, [])) }, template: sizedTemplate(kept, app.app, settings) };

  if (found.tags !== undefined && found.tags !== null) body.tags = await withSettingsFingerprint(found.tags, "container-app", settings);

  await putWholeApp(arm, deps, app, body);

  const { revision: served } = await waitHealthy(arm, deps, cloud, { id: app.id, name: app.name }, { firstDeploy: false, app: app.app });

  return { revision: served, azure: (await readSizing(arm, app))?.sizing ?? {} };
}

/** The Container Apps Target: an App as one Container App in the Project's Environment. */
export const containerAppsTarget: Target = {
  name: "container-apps",
  label: "Azure Container Apps",
  kind: "container-app",
  // The identity before its AcrPull, as `destroy --app`'s Plan shows them; Reader only on a Shared Environment.
  ownKinds: ["container-app", "identity", "pull-grant", "reader"],
  resource: "Container App",
  runsImage: true,
  serves: true,
  keyScopes: envScopes,
  movedSuffix: "-ca",
  buildDetail: "built by Railpack, like your other Apps",
  settingFields: ["minReplicas", "maxReplicas", "cpu", "memory"],
  sizing: { applying: (app) => `Applying the change; ${app} starts a new revision with it`, read: readSizing, write: writeSizing },
  kindAccess: { "container-app": { apiVersion: containerAppApiVersion, write: "Microsoft.App/containerApps/write" } },
  ownForDestroy: containerAppOwn,
  appId: containerAppId,
  plan: planContainerApp,
  servedImage,
  ranImages: ranFrom,
  deploy: putContainerApp,
  waitHealthy,
  urlAnswers,
  status: readContainerApp,
  health: appHealth,
  destroy: deleteContainerApp,
  env: {
    store: "secrets",
    read: readContainerAppEnv,
    write: async (arm, deps, app, body) => {
      await putWholeApp(arm, deps, app, body);
    },
    restart: restartRevision,
  },
  login: {
    read: readAuthConfig,
    write: putAuthConfig,
    remove: deleteAuthConfig,
  },
};

/** The Container App's Easy Auth config: one child resource, `authConfigs/current` (Learn, "Authentication and authorization in Azure Container Apps"). */
function authConfigPath(appId: string): string {
  return `${appId}/authConfigs/current`;
}

const authConfig = z.object({ properties: z.json().nullish() });

/**
 * Easy Auth's config as azine writes it, a Forced setting: no secret,
 * unauthenticated requests redirected to the login page (API clients get
 * 401, as Azure answers them), the tenant's v2.0 issuer, the
 * registration's client ID as the one audience. Its write sends it; its
 * Plan compares the App's config with it.
 */
function authConfigBody(config: LoginConfig): Json {
  return {
    platform: { enabled: true },
    globalValidation: { unauthenticatedClientAction: "RedirectToLoginPage", redirectToProvider: "azureactivedirectory" },
    identityProviders: {
      azureActiveDirectory: {
        enabled: true,
        registration: { openIdIssuer: `https://login.microsoftonline.com/${config.tenantId}/v2.0`, clientId: config.clientId },
        validation: { allowedAudiences: [config.clientId] },
      },
    },
  };
}

/** The client ID the App's Easy Auth signs in with (null without a config, or with one turned off), and whether the config holds what azine writes (Azure echoes it as written on GET `authConfigs/current`, observed). */
async function readAuthConfig(arm: ArmClient, appId: string): Promise<LoginRead> {
  const found = await arm.get(authConfigPath(appId), containerAppApiVersion, authConfig);

  return loginRead(found?.properties ?? null, authConfigBody);
}

/** Easy Auth in front of the App, as `authConfigBody` says. */
async function putAuthConfig(arm: ArmClient, appId: string, config: LoginConfig): Promise<void> {
  await arm.put(authConfigPath(appId), containerAppApiVersion, { properties: authConfigBody(config) }, z.unknown());
}

/** The App public again: its Easy Auth config deleted; one already gone counts as deleted. */
async function deleteAuthConfig(arm: ArmClient, appId: string): Promise<void> {
  await arm.delete(authConfigPath(appId), containerAppApiVersion);
}
