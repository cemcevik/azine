// The Target interface: the Azure hosting
// service an App runs on, as the engine reaches it. A Target turns an App
// into its Plan resource and carries the App's deploy, status, env and
// destroy steps; nothing outside a Target's own module reaches its service.
// It alone makes the ID of an App's own resource (`appId`), so no caller
// writes a provider path, and an App runs on the Target `azine.json` saves
// for it (`targetOf`): `container-apps` and `functions`.

import { containerAppsTarget } from "./container-apps.ts";
import { containerAppsJobTarget } from "./container-apps-job.ts";
import { functionsTarget } from "./functions.ts";
import { isJob } from "./app-object.ts";
import { AzineError } from "./errors.ts";
import { nameOf } from "./arm/resources.ts";
import { appResourceChoice, appResourceName, functionAppChoices } from "./resource-names.ts";
import { settledId } from "./settled-names.ts";
import { productionStage } from "./stage.ts";

import type { AppSort } from "./app-object.ts";
import type { ArmClient } from "./arm/client.ts";
import type { RanImage } from "./apply.ts";
import type { PullGrant } from "./pull-wait.ts";
import type { CloudProfile } from "./cloud.ts";
import type { EngineDeps } from "./deps.ts";
import type { DestroyKind } from "./destroy.ts";
import type { AzureEnv } from "./env-change.ts";
import type { EnvValue } from "./env-files.ts";
import type { EnvScope } from "./env-holder.ts";
import type { EnvStore, EnvWriter } from "./env-record.ts";
import type { NamedApp, Naming } from "./resource-names.ts";
import type { PlanInput, PlanItem, PlanNotice, ResourceKind, Tags } from "./plan.ts";
import type { AppSettingName, AppSettings, AppSettingsApplied } from "./app-settings.ts";
import type { DeployedApp } from "./env-apply.ts";
import type { JobPlan } from "./job-spec.ts";
import type { PlannedAddress } from "./planned-addresses.ts";
import type { DriftColumn } from "./drift.ts";
import type { ForcedAt } from "./container-apps.ts";
import type { AppAddresses } from "./internal-app.ts";

import type { TargetName } from "./target-names.ts";
import type { LoginConfig } from "./easy-auth.ts";
import type { Json } from "./http/send.ts";

export { targetNames } from "./target-names.ts";

export type { TargetName } from "./target-names.ts";

/** The port an App listens on unless its Dockerfile exposes another; azine sets `PORT` to the port it targets. */
export const defaultPort = 8080;

/**
 * The image a deploy runs: where the push put it in the registry, and the
 * digest the registry gave it; null for one reused from a private
 * registry, which nothing outside its network can read. `ownDigest`:
 * the digest is this deploy's own, from its push (a build, or another
 * App's build this deploy) or its import into a private registry with
 * `Force`, so it is the one to run, whatever the tag held before (named
 * for that, not for the build); false for an image reused without a build.
 */
export type PushedImage = { repository: string; tag: string; digest: string | null; ownDigest: boolean };

/** Where the App's Plan resource goes, and what the Link and the image key say about it. */
export type AppPlace = {
  groupId: string;
  groupExists: boolean;
  location: string;
  linkedName: string | undefined;
  imageTag: string | undefined;
  /**
   * Set when the image step builds and pushes whatever the tag holds, its
   * push leaving a new digest the App then runs: production in a registry
   * not in ABAC mode (`reusesImages`). The App then gets a new image on
   * every deploy, even with its tag unchanged.
   */
  rebuilds?: boolean | undefined;
  /** A job's schedule or trigger, command and settings as azine.json holds them, which the Plan compares with the Job Azure has; absent for an App that serves. */
  job?: JobPlan | undefined;
  /** The sizing azine.json holds for the App, which the Plan compares with what Azure has on every deploy; absent when it holds none. */
  settings?: AppSettings | undefined;
  /** The App's keys that stand for another App's address, as this deploy settled them against its env: one to write changes the App. */
  addresses?: PlannedAddress[] | undefined;
  /** The Drift column the Plan settles the App resource's fingerprinted fields in; absent: none settled, `azine.json` applies as it is. */
  drift?: DriftColumn | undefined;
  /** What a Target's forced settings follow, as far as the Plan knows them before the build: the App's port, its identity, its registry's login server. One it doesn't know isn't compared. */
  forced?: ForcedAt | undefined;
  /** The App is an ASP.NET Core one whose sign-in keys Azure keeps (sign-in-keys.ts). */
  keepsKeys?: true | undefined;
};

/** What the App runs with besides its image. */
export type AppSpec = {
  app: string;
  environmentId: string;
  identityId: string;
  loginServer: string;
  /** The image as the App pulls it, by tag. */
  image: string;
  port: number;
  /** The env keys a new App is created with, as secrets with the record of them written by `by`; never written to one that exists (env push changes it). */
  env?: { keys: EnvValue[]; by: EnvWriter };
  /** The keys that stand for another App's address, to write on an App that exists (a new one's are among `env`'s), and who writes them. */
  addresses?: { keys: EnvValue[]; by: EnvWriter };
  /** The sizing `azine.json` holds for the App: each field present is set, each absent kept as Azure has it (Azure's default on a new App). */
  settings?: AppSettings;
  /** The App gets no public address: only its Environment's other Apps reach it. */
  internal?: true;
};

/** What azine reads back about a running App: where it is reached (`url` null for one only its Environment's other Apps reach), the revision it serves, and the image that revision runs. */
export type AppStatus = AppAddresses & {
  id: string;
  name: string;
  revision: string | null;
  image: string | null;
  provisioningState: string | null;
  /** The App's latest revision, ready or not: the one `health` reads. */
  latestRevision: string | null;
  /** Its resource's tags, which say whose App it is. */
  tags: Tags;
};

/**
 * How the App's latest revision runs, as `status` shows it per App:
 * `healthy`, `unhealthy` (Azure says so), `updating` (still
 * provisioning), `failed`, or `stopped` (a Function App Azure doesn't
 * run); with when Azure made it (a Function App: when its running code
 * was deployed).
 */
export type AppHealth = { state: "healthy" | "unhealthy" | "updating" | "failed" | "stopped"; revision: string | null; createdAt: string | null };

type Clock = Pick<EngineDeps, "clock">;

/** An App the env commands reach: its own resource's ID (as `appId` made it), that resource's name, the App's name in `azine.json`, and its Project's ID. */
export type EnvApp = { id: string; name: string; app: string; projectId: string };

/**
 * The App's env as its Target first reads it, without values (what a
 * login refused them, a Reader, still reads): its key names, the
 * Target's own left out; the tags of the App's resource; and the read of
 * the values (`values`: PERMISSION_DENIED for a login refused them, its
 * `details.action` naming the action refused, which `env list`, the env
 * view and `env pull` print: no caller names a Target's action itself).
 */
export type EnvRead = { names: string[]; tags: Tags; values(): Promise<AzureEnv> };

/** A kind of resource a Target can make for one App: one a Plan makes and destroy removes. */
export type AppKind = Extract<ResourceKind, DestroyKind>;

/** One of an App's own resources as destroy reads it: its kind, ID and name, and its tags when it exists. */
export type OwnResource = { kind: AppKind; id: string; name: string; existing: { tags: Tags } | null };

/** Where destroy reads an App's own resources: the Project's group, whether it exists, the name the Link saves for the App's own resource, and the Container Apps destroy listed in the subscription (a Target whose Apps aren't among them reads its own). */
export type OwnAt = { groupId: string; groupExists: boolean; resourceName: string; listed: readonly { id: string; tags?: Tags | null | undefined }[] };

/** A state of the App's health as `status` words it: the word in its cell, and the mark on a one-App Project's first line. */
type StateWord = { word: string; mark: string };

/** A kind of resource only one Target makes, as ARM reaches it: the api-version its reads and deletes take, and the action that creates or updates it (`<namespace>/<type>/write`; Learn, "Azure resource provider operations"). */
type KindAccess = { apiVersion: string; write: string };

/** One Target: the App's Plan resource and every step that reaches the service it runs on. */
export type Target = {
  readonly name: TargetName;
  /** The service as the Detected summary names it. */
  readonly label: string;
  /** The kind of the App's own Plan resource, which destroy removes too. */
  readonly kind: AppKind;
  /** Every kind the Target makes for one App and no other, `kind` first: what a Plan of several Apps marks with the App, and `destroy --app` removes. */
  readonly ownKinds: readonly AppKind[];
  /** The kinds the Project's Apps share that the Target's apply makes or uses, when not every one: a Function App needs the providers, the group and the VNet, no Environment or registry. */
  readonly sharedKinds?: readonly ResourceKind[];
  /** The App's own resource as a message names it: "The Container App web doesn't exist yet". */
  readonly resource: string;
  /**
   * Whether the App runs an image the Project's registry holds (a Container
   * App), or its code goes up and Azure builds it (a Function App): no
   * image, no Railpack commands, and none of the Environment and registry
   * the Project's other Apps share.
   */
  readonly runsImage: boolean;
  /** Whether the App serves requests at an address the deploy checks (its health, then its URL); false for a job, which runs to completion. */
  readonly serves: boolean;
  /** The scopes the App's keys can be given: a Container App's and a Function App's every scope, a job's Production and Development. */
  readonly keyScopes: readonly EnvScope[];
  /** Why the App's keys have no Preview scope, as a refusal says it: "seed is a job, and jobs don't run in Previews"; absent when they have one. */
  readonly noPreview?: { readonly is: string; readonly because: string };
  /** The suffix of the name a Target change suggests for an App moved here: `<app>-ca`, `<app>-fn`. */
  readonly movedSuffix: string;
  /** How an App here is built, as `? Host <app> on` details it after the recommendation. */
  readonly buildDetail: string;
  /** Why pick it where it isn't the App's recommended Target, as `? Host <app> on` adds it after the build; absent when there's nothing to add. */
  readonly alternativePitch?: string;
  /** How `status` shows the App's health in its own words: the Target's short name in the cell, and each state's word and mark. Absent: the App's state and revision, as a Container App's are shown. */
  readonly stateWords?: { short: string; states: Record<AppHealth["state"], StateWord> };
  /** The kinds only this Target makes, with how ARM reaches each: the Plan's write check (rights.ts) and destroy's deletes (infrastructure.ts) read them here. */
  readonly kindAccess: Partial<Record<AppKind, KindAccess>>;
  /**
   * The subnet this Target's Apps join, one for all the Project's Apps on
   * it (a Function App's VNet integration), when they join one of their
   * own: its name, and the group's Apps on the Target with the subnet each
   * joined, which destroy reads to keep one still joined.
   */
  readonly subnet?: { name: string; joined(arm: ArmClient, groupId: string): Promise<{ name: string; subnetId: string | null }[]> };
  /** The ID of the App's own resource named `name` in the resource group `groupId`: where a caller gets one when no Plan holds it. */
  appId(groupId: string, name: string): string;
  /** The App's Plan resource, as the Plan wants it. */
  plan(arm: ArmClient, project: NamedApp, where: AppPlace): Promise<PlanInput>;
  /** The image the App serves before a deploy changes it, or null when it serves none, or isn't the Project's. */
  servedImage(arm: ArmClient, app: { id: string; projectId: string }): Promise<string | null>;
  /** The images the App ran from the registry whose images start with `prefix`. */
  ranImages(arm: ArmClient, appId: string, prefix: string): Promise<RanImage[]>;
  /** Creates or updates the App to run `spec`, sending the write again while Azure can't pull its image yet (`granted`: when its pull right was given), each wait logged to `deps.logger` (`pullWaitEvent`); returns what the person is to be told. */
  deploy(arm: ArmClient, deps: Pick<EngineDeps, "clock" | "logger">, item: PlanItem, spec: AppSpec, granted: PullGrant): Promise<PlanNotice[]>;
  /** Waits until the App's new revision is healthy and served; returns it, the App's address, and whether only its Environment's other Apps reach it (`internal`). `app` names the App in what a failure says (its own resource's name when absent). */
  waitHealthy(arm: ArmClient, deps: Clock, cloud: CloudProfile, item: Pick<PlanItem, "id" | "name">, run: { firstDeploy: boolean; app?: string; path?: string }): Promise<{ revision: string; fqdn: string | null; internal?: boolean }>;
  /** Waits until the App's URL answers; returns the status it answered with. */
  urlAnswers(deps: Pick<EngineDeps, "clock" | "fetch" | "logger">, cloud: CloudProfile, fqdn: string, served: { revision: string; previousImage: string | null }): Promise<number>;
  /** The App as Azure has it, or null when it doesn't exist. `id` as `appId` or the Plan made it. */
  status(arm: ArmClient, id: string): Promise<AppStatus | null>;
  /** How the App `status` read runs now: its latest revision's state and when Azure made it. */
  health(arm: ArmClient, app: AppStatus): Promise<AppHealth>;
  /** Destroy's step for the App. `id` as `appId` or the Plan made it. */
  destroy(arm: ArmClient, id: string): Promise<void>;
  /** Destroy's read of the App's own resources but its identity (and the identity's roles), in the order destroy removes them, the App's own resource first. */
  ownForDestroy(arm: ArmClient, project: NamedApp, at: OwnAt): Promise<OwnResource[]>;
  /** The env commands' reads and writes of the App. */
  env: {
    /** Where the App's env is kept: a Container App's secrets, a Function App's app settings. */
    readonly store: EnvStore;
    /** The App's env without values; null when the App doesn't exist or isn't the Project's, or its create failed before it ever ran (a deploy creates it again). */
    read(arm: ArmClient, app: EnvApp): Promise<EnvRead | null>;
    /** Sends a change's `body`, as the env read gave the change (`EnvChange`). */
    write(arm: ArmClient, deps: Pick<EngineDeps, "clock">, app: Pick<DeployedApp, "id" | "name">, body: Json): Promise<void>;
    /**
     * Restarts what serves the App so it reads values changed in place, and
     * waits until it serves them; returns the revision restarted, null for
     * a Target without revisions (a Function App, which Azure restarts on
     * its own for any change of its app settings).
     */
    restart(arm: ArmClient, deps: Pick<EngineDeps, "clock" | "fetch" | "logger">, cloud: CloudProfile, app: { id: string; name: string; app: string }): Promise<string | null>;
  };
  /** The sizing fields of `azine.json` an App here takes: `app set` refuses the others with INVALID_ARGUMENTS. */
  readonly settingFields: readonly AppSettingName[];
  /**
   * The App's sizing as Azure has it, and its change applied at once
   * (`app-settings.ts`); a job's Target has none (`job set` sizes a job).
   */
  sizing?: {
    /** What a terminal shows while `app set` applies the change to the App `app`. */
    applying(app: string): string;
    /** Each sizing field Azure holds for the App, and its resource's tags (`h=`, the settings read's `changed`); null when it doesn't exist or isn't the Project's, or its create failed before it ever ran. */
    read(arm: ArmClient, app: DeployedApp): Promise<{ sizing: AppSettings; tags: Tags } | null>;
    /**
     * Sets `settings`, keeping every other field as Azure has it, and waits
     * until the App runs with them; null when `read` gives none. The
     * resource's `h=` moves with them (`withSettingsFingerprint`). `check`
     * gets the sizing Azure holds, from the read the write makes anyway,
     * before anything is sent, and throws to refuse it.
     */
    write(arm: ArmClient, deps: Pick<EngineDeps, "clock" | "fetch" | "logger">, cloud: CloudProfile, app: DeployedApp, settings: AppSettings, check: (azure: AppSettings) => void): Promise<AppSettingsApplied | null>;
  };
  /** The App's Easy Auth config, written by ARM (Container Apps: `authConfigs/current`; Functions: `config/authsettingsV2`); a Target without one takes no login. `appId` as `appId` or the Plan made it. */
  login?: {
    /** The client ID the App's login signs in with (null without one), and whether its config holds what `write` writes for a config, a Forced setting. */
    read(arm: ArmClient, appId: string): Promise<LoginRead>;
    write(arm: ArmClient, appId: string, config: LoginConfig): Promise<void>;
    remove(arm: ArmClient, appId: string): Promise<void>;
  };
};

/** An App's Easy Auth config as its Plan reads it once: the client ID it signs in with (null when off or absent), and whether it holds every value azine writes for `config` (false without one). */
export type LoginRead = { clientId: string | null; asWritten(config: LoginConfig): boolean };

/** Every Target. The Container Apps and Functions modules don't reach this one (the api-versions and provider registration they need live apart from the Plan and its apply), so each is defined before this record reads it. */
const targets: Record<TargetName, Target> = { "container-apps": containerAppsTarget, functions: functionsTarget };

/** Every Target record, the job's among them: a job runs on the Container Apps Target as a resource kind of its own. Read at call time: the job's module reaches this one (job-settings.ts reads app-settings.ts), so it may load first. */
function records(): readonly Target[] {
  return [containerAppsTarget, containerAppsJobTarget, functionsTarget];
}

/** The Target of this name. */
export function targetNamed(name: TargetName): Target {
  return targets[name];
}

/** The Target whose Plan resource an item is, or undefined for an item no Target owns. */
export function targetOfKind(kind: string): Target | undefined {
  return records().find((entry) => entry.kind === kind);
}

/** An App's own kinds, the one list: each Target's `ownKinds`, its App resource first, in the order `destroy --app`'s Plan shows them. Every other kind the Apps of a Project share. */
export function appKinds(): AppKind[] {
  return [...new Set(records().flatMap((entry) => entry.ownKinds))];
}

/** Whether a resource of this kind is one App's own (its Target made it for that App alone), not one the Project's Apps share. */
export function isAppKind(kind: string): boolean {
  return appKinds().some((own) => own === kind);
}

/** Whether a resource of this kind is an App itself, as its Target runs it (a Container App), not one made beside it. */
export function isAppResource(kind: string): boolean {
  return targetOfKind(kind) !== undefined;
}

/** Whether the Target's apply makes or uses the shared resource of this kind: every one, unless its `sharedKinds` says which. */
export function sharesKind(target: Target, kind: ResourceKind): boolean {
  return target.sharedKinds === undefined || target.sharedKinds.includes(kind);
}

/** How ARM reaches a resource of this kind when one Target alone makes it, or undefined. */
export function kindAccessOf(kind: ResourceKind): KindAccess | undefined {
  return records()
    .flatMap((entry) => Object.entries(entry.kindAccess))
    .find(([own]) => own === kind)?.[1];
}

/** The Target an App runs on when nothing says another: a Link without `target` reads as it. `route()` (detect.ts) recommends one for a detected App. */
export const defaultTarget: TargetName = "container-apps";

/** The Target an App runs on: the one `azine.json` saves for it, else the default; a job (`kind: "job"`, or the Plan's choices naming its `job`) as a Container Apps Job, on the Container Apps Target. */
export function targetOf(app: { target?: TargetName | undefined; kind?: AppSort | undefined; job?: object | undefined }): Target {
  return isJob(app) ? containerAppsJobTarget : targetNamed(app.target ?? defaultTarget);
}

/** The ID of an `azine.json` App's own resource in the group `groupId`, as its Target names it: `containerApp` when the entry names one, else its convention's name. */
export async function appResourceId(naming: Naming, app: { name: string; containerApp?: string | undefined; target?: TargetName | undefined; kind?: AppSort | undefined }, groupId: string): Promise<string> {
  return targetOf(app).appId(groupId, await appResourceName(naming, app));
}

/**
 * An App of `azine.json` as a command reaches it in production's group
 * `groupId`: by the name `azine.json` saves for its own resource, else by the
 * one that holds there, as a deploy finds it (with a hash where something
 * else has the convention's), which reads the resource of that name.
 */
export async function deployedApp(arm: ArmClient, naming: Naming, app: { name: string; containerApp?: string | undefined; target?: TargetName | undefined; kind?: AppSort | undefined }, groupId: string): Promise<DeployedApp> {
  const target = targetOf(app);
  const { projectId } = naming;
  const idOf = (name: string) => target.appId(groupId, name);
  const apiVersion = kindAccessOf(target.kind)?.apiVersion;

  if (apiVersion === undefined) throw new AzineError("INTERNAL_ERROR", `No api-version reads a ${target.resource}`);

  const choice =
    target.kind === "function-app" && app.containerApp === undefined
      ? (await functionAppChoices(naming, { stage: productionStage, app: app.name }, nameOf(groupId))).site
      : await appResourceChoice(naming, { name: app.name, containerApp: app.containerApp, job: isJob(app) });

  const id = await settledId(arm, choice, { idOf, apiVersion, projectId });

  return { target: target.name, id, name: nameOf(id), app: app.name, projectId };
}
