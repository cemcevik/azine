import { stat } from "node:fs/promises";
import { join } from "node:path";

import { ArmClient, AzineError, accessValues, rebuilt, appObject, apply, applyDestroy, applyFunctionApp, appPlan, appSteps, destroyPlanSchema, isCiRow, isInternal, functionSteps, functionsEntryFiles, infrastructureChoicesSchema, isAppResource, jobPlanSchema, mergeRedirectNotices, needsConfirmation, needsLogin, planInfrastructure, portalLink, planSchema, unchangedApps, isJob, namingSchema, withoutApp } from "@azine/engine";
import { z } from "zod";

import { imageStep } from "./build/build.ts";
import { remoteBuildPlan } from "./build/build-tools.ts";
import { bundledEntry } from "./build/bundle-entry.ts";
import { buildFolderOf, detectBuild, functionsRailpackConfig } from "./build/detect.ts";
import { dockerToBuildOn } from "./build/docker.ts";
import { buildFunctionFolder } from "./build/function-folder.ts";
import { folderBuiltInAzure } from "./build/image-folder.ts";
import { noteTasksAnswer } from "./build/no-tasks.ts";
import { RegistryClient } from "./build/registry.ts";
import { ciRunOf } from "./ci-run.ts";
import { cloudProfile } from "./cloud.ts";
import { commands } from "./commands.ts";
import { loginGoneHint } from "./commands/shared.ts";
import { DeployLog } from "./deploy-log.ts";
import { withTagFlags } from "./deploy-tags.tsx";
import { telemetryOutcome } from "./telemetry.tsx";
import { factEvent } from "./telemetry-facts.ts";
import { driftCiNotice, driftOf, driftSent, driftTakenNotice } from "./deploy-drift.ts";
import { cancelRequestOf, ciWorkflowLeft, continuesSchema, deployResult, destroySummary, imageTagMoved, planSummary, redirectUriKept, removeDriverState, routeResult, scratchOf, sweepScratch, writeDriverState } from "./deploy-state.ts";
import { armDeps } from "./deps.ts";
import { envelopeFor, toAzineError } from "./envelope.ts";
import { resolveLogin } from "./login/logins.ts";
import { servicePrincipalSource } from "./login/service-principal.ts";
import { loginWriter } from "./login/token.ts";
import { projectFiles, readLink, writeLink } from "./link.ts";
import { hintOf } from "./next-step.ts";
import { withRecordedAzine } from "./recorded-azine.tsx";
import { modeHostOf } from "./build/pack.ts";
import { zipFolder } from "./build/zip.ts";

import type { BuiltImage, ImageBuild } from "./build/build.ts";
import type { BuildHost } from "./build/detect.ts";
import type { Invocation, Io } from "./cli.ts";
import type { CommandDefinition } from "./command-definition.ts";
import type { AppDone, AppResult, DeployDrift, DeployNotice, DeployResult, DestroyResult, DriverState } from "./deploy-state.ts";
import type { LinkHost } from "./link.ts";
import type { LinkNotice } from "./link-notices.ts";
import type { Login } from "./login/logins.ts";
import type { HandedServicePrincipal } from "./login/service-principal.ts";
import type { AddedFile, Applied, AppliedFunctionApp, ArmDeps, DeployProgress, EnvWriter, FunctionPackage, FunctionsEntry, HolderWrites, ImagesWipe, ImageStep, ImageTarget, Plan, Portal, ProgressStore, PushedImage, RegistrationItem, TargetName, TokenCredential, Unstage } from "@azine/engine";

// A deploy's background driver: the same binary, started detached through
// a hidden command,
// drives an accepted deploy to its end and writes to the deploy's log. It
// survives a closed terminal or an ended agent call. Everything it needs
// arrives once on its stdin, a pipe: a secret never travels in its
// arguments, its environment or a file.
//
// A destroy runs here too, and logs under the same event names as a deploy
// (`deploy.start` with `operation: "destroy"`, `deploy.succeeded`,
// `deploy.failed`, `deploy.cancelled`): `status`, `cancel` and retention
// read one log format for both.

// How often a driver that doesn't hear signals (Windows) looks for azine cancel's file.
const cancelPollMs = 500;

const handedCredential = z.union([
  z.object({ kind: z.literal("secret"), from: z.literal("file"), path: z.string(), flag: z.string() }),
  z.object({ kind: z.literal("secret"), from: z.literal("given"), value: z.string() }),
  z.object({ kind: z.literal("secret"), from: z.literal("saved"), id: z.string() }),
  z.object({ kind: z.literal("certificate"), path: z.string(), flag: z.string() }),
  z.object({ kind: z.literal("federated-token"), path: z.string(), flag: z.string() }),
]);

/** The login as the driver gets it: a service principal as the parent read it, any other login by its id. */
const handedLogin = z.object({
  id: z.string(),
  account: z.string(),
  servicePrincipal: z.object({ tenant: z.string(), clientId: z.string(), credential: handedCredential }).exactOptional(),
});

export type HandedLogin = z.infer<typeof handedLogin>;

/** Where a Hono App exports its app, and whether it serves it itself (`HonoEntry`). */
const honoEntrySchema = z.object({ module: z.string(), serves: z.boolean(), compile: z.string().exactOptional(), built: z.string().exactOptional() });

/** What the entry file azine adds to a Function App imports (`FunctionsEntry`): a Hono App's exported app, or the file that starts an Express App. */
const functionsEntrySchema = z.discriminatedUnion("kind", [honoEntrySchema.extend({ kind: z.literal("hono") }), z.object({ kind: z.literal("express"), module: z.string(), compile: z.string().exactOptional() })]);

/** One App as the deploy hands it over. */
const handedApp = z.object({
  name: z.string(),
  /** Its folder from the Project's root (`.`, `web`). */
  path: z.string(),
  /** Its own resource's name (its Container App, job or Function App) and the image key worked out before the Plan, to plan it again from Azure after a sleep. */
  containerApp: z.string().exactOptional(),
  imageTag: z.string().exactOptional(),
  /** The port its build serves on, as the Plan was read with it (its forced target port and probes follow it), to plan it again after a sleep; absent for a job. */
  port: z.number().exactOptional(),
  /** An ASP.NET Core App whose sign-in keys Azure keeps, to plan it again after a sleep. */
  keepsKeys: z.literal(true).exactOptional(),
  /** A job's schedule or trigger and its command, to plan it again after a sleep; absent for an App that serves. */
  job: jobPlanSchema.exactOptional(),
  /**
   * Where an App that builds nothing gets its image: the App before it in this deploy that builds its folder, or a `--from` job's App;
   * or the image a `--from` job's App runs now, when the deploy hasn't that App. Absent: it builds its own.
   */
  imageFrom: z.union([z.object({ app: z.string() }), z.object({ repository: z.string(), tag: z.string(), digest: z.string().nullable() })]).exactOptional(),
  detected: deployResult.shape.detected,
  route: routeResult,
  /** A first deploy's env keys with their values, for its Container App's or Function App's create. */
  env: z.array(z.object({ name: z.string(), value: z.string() })).exactOptional(),
  /** A first deploy's keys ticked for Preview or Development, for the env holder, each once per scope. */
  held: z.array(z.object({ name: z.string(), value: z.string(), scope: z.enum(["preview", "development"]) })).exactOptional(),
  /** Who may visit it once deployed; absent reads as `public`. */
  access: z.enum(accessValues).exactOptional(),
  /** The sizing azine.json holds for it: set when its Container App is written or its Function App created; absent, Azure's kept. */
  settings: z
    .object({ minReplicas: z.number().exactOptional(), maxReplicas: z.number().exactOptional(), cpu: z.number().exactOptional(), memory: z.string().exactOptional(), maxInstances: z.number().exactOptional(), instanceMemory: z.number().exactOptional() })
    .exactOptional(),
  /**
   * What the build gets: every key with the value the App has after this deploy, whether `--rebuild` asked for a build whatever the registry holds,
   * and the env hash of the image the App runs (null for none), so a Dockerfile build with other env values skips BuildKit's cache.
   */
  build: z.object({
    env: z.array(z.object({ name: z.string(), value: z.string() })),
    rebuild: z.boolean(),
    runningEnvHash: z.string().nullable(),
    /** How the Route builds the App: its Dockerfile, or Railpack with the commands set, the Route's settings for Railpack and its Framework's port. */
    how: z.discriminatedUnion("method", [
      // A workspace's package's Dockerfile: built with the workspace's root as the context.
      z.object({ method: z.literal("dockerfile"), root: z.string().exactOptional() }),
      // A Function App, built on Azure; a Hono or Express App's names what azine's entry file imports.
      // A workspace's package, built here from its workspace's root into a flat folder that goes up prebuilt.
      z.object({ method: z.literal("azure"), functionsEntry: functionsEntrySchema.nullable(), prebuilt: z.object({ root: z.string(), buildCommand: z.string(), manager: z.string() }).exactOptional() }),
      z.object({
        method: z.literal("railpack"),
        commands: z.object({ buildCommand: z.string().exactOptional(), startCommand: z.string().exactOptional() }),
        settings: z.record(z.string(), z.string()),
        port: z.number(),
        // A Hono App azine adds a server entry to on Container Apps.
        serverEntry: honoEntrySchema.nullable(),
        // A workspace's package: the workspace's root, from the App's folder.
        root: z.string().exactOptional(),
      }),
    ]),
  }),
});

/** What the deploy hands its driver, once, over the driver's stdin. */
const handoverSchema = z.object({
  deployId: z.string(),
  cloud: z.string().nullable(),
  /** No azine.json before this deploy: Azure refusing the region then means deleting the one it wrote. */
  firstDeploy: z.boolean(),
  /** How the Project's resources are named, as azine.json says now. */
  naming: namingSchema,
  /** The Plan the person or `--yes` accepted. */
  plan: planSchema,
  /** The choices, to plan again from Azure after a sleep. */
  choices: infrastructureChoicesSchema,
  login: handedLogin,
  /** The parts of the deploy's result known before it runs: the first App's `detected` and `route` with the rest. */
  outcome: deployResult.pick({ choices: true, detected: true, route: true, plan: true, notices: true, continues: true }),
  /** The Project's root, which each App's path is from. */
  root: z.string(),
  /** Each App the deploy deploys, in order: one after another, the first making what they share. */
  apps: z.array(handedApp).min(1),
  /** What the run before this one made, by resource ID, when this one goes on after a tag Azure refused: those steps are done. */
  made: z.array(z.string()).exactOptional(),
  /** The Apps azine.json keeps after a Target change made a new App beside each: listed in `apps[]` as `moved` until `destroy --app` drops them. */
  moved: z.array(z.object({ name: z.string(), path: z.string(), route: routeResult, movedTo: z.string() })).exactOptional(),
});

export type Handover = z.infer<typeof handoverSchema>;

/** What a destroy hands its driver: the confirmed Plan and the login, as a deploy does. */
const destroyHandoverSchema = z.object({
  operation: z.literal("destroy"),
  deployId: z.string(),
  cloud: z.string().nullable(),
  plan: destroyPlanSchema,
  login: handedLogin,
  continues: continuesSchema.exactOptional(),
  /** `destroy --app`: the folder whose azine.json lists the App, which the driver takes out once the App is removed. */
  root: z.string().exactOptional(),
});

export type DestroyHandover = z.infer<typeof destroyHandoverSchema>;

/** The operation the ARM client polls, as it logs it. */
const armOperation = z.object({ event: z.literal("arm.operation"), operationUrl: z.string() });

/** A step's entry in the log, by its progress ID. */
const stepEntry = z.object({ event: z.literal("step"), id: z.string() });

/** A step's entry once it finished. */
const doneStep = stepEntry.extend({ state: z.literal("done") });

/**
 * A failed deploy's error with the drift it got through as `details.drift[]`
 * (on every failed deploy) and, in CI, the
 * `drift-ci` notice as `details.notices[]`, the success's twin, which the
 * job log prints as its `::warning` lines.
 */
export function withDriftSent(failed: AzineError, drift: DeployDrift[], ci: boolean): AzineError {
  const warned = ci ? driftCiNotice(drift) : null;
  const details = { ...failed.details, drift, ...(warned !== null && { notices: [warned] }) };

  return rebuilt(failed, failed.code, failed.message, { retryable: failed.retryable, details, cause: failed });
}

/** Where the image step leaves the image it pushed or found. */
type ImageHolder = { image?: BuiltImage };

/** The images the Apps of a deploy ended with, by App: what it pushed, or found pushed, and as the result names it. */
type Images = Map<string, { pushed: PushedImage; built: BuiltImage; port: number }>;

/** Where a workspace Function App's build on this machine leaves its flat folder. */
type FolderHolder = { folder?: string };

/** How long a gap between the driver's one-second ticks says the machine slept (a closed lid pauses every process). */
const wakeGapMs = 10_000;

/** How many times a deploy cut short by a sleep is planned again from Azure and carried on. */
const attemptsAfterSleep = 3;

/**
 * Starts the deploy's (or destroy's) background driver and records its
 * process ID in its state file; the driver outlives this process.
 */
export async function startDriver(invocation: Invocation, handover: Handover | DestroyHandover): Promise<number> {
  const pid = invocation.io.processes.startDriver(`${JSON.stringify(handover)}\n`, handover.deployId);

  await writeDriverState(invocation.io.configFolder, handover.deployId, { driverPid: pid });

  return pid;
}

/** The driver's own view of the command line: the deploy's or destroy's, with only the cloud it runs against. */
function driverInvocation(io: Io, cloud: string | null, command: CommandDefinition): Invocation {
  return {
    command,
    positionals: [],
    values: cloud === null ? {} : { cloud },
    json: true,
    interactive: false,
    cloud: cloudProfile(cloud ?? undefined, io.env),
    io,
  };
}

/** Signs in again the way the deploy did: a service principal as handed over, any other login by its id. */
async function signInAgain(invocation: Invocation, handed: HandedLogin): Promise<Login> {
  const principal: HandedServicePrincipal | undefined = handed.servicePrincipal;
  const login = principal === undefined ? await resolveLogin(invocation, handed.id) : await servicePrincipalSource(invocation, principal).find();
  const command = invocation.command.name;

  if (login === null) {
    throw new AzineError("AUTH_REQUIRED", `The login ${handed.account} this ${command} started with is gone from this machine`, {
      hint: loginGoneHint(command),
    });
  }

  return login;
}

/** Progress kept for the driver's own run, starting from what the run it goes on after `made`: Azure, not a file, tells a later deploy what exists. */
function memoryProgress(made: readonly string[] = []): ProgressStore {
  const saved = new Map<string, DeployProgress>();
  const start: DeployProgress | null = made.length === 0 ? null : { steps: made.map((id) => ({ id, state: "done" })) };

  return {
    load: (deployId) => Promise.resolve(saved.get(deployId) ?? start),
    save: (deployId, progress) => {
      saved.set(deployId, progress);

      return Promise.resolve();
    },
  };
}

/** Whether a failure is one a sleep can cause: a dropped connection, a token that expired, Azure busy. */
function causedBySleep(error: Error): boolean {
  if (!(error instanceof AzineError)) return true;

  return error.retryable || error.code === "NETWORK_UNREACHABLE" || error.code === "AUTH_FAILED";
}

/** The handed login, kept fresh across a sleep; `slept` says whether the machine slept since `reset`. */
type WakefulLogin = { credential: TokenCredential; slept: () => boolean; reset: () => void; stop: () => void };

/**
 * Signs in the way the parent did, and again after the machine sleeps (a
 * gap in the driver's one-second ticks; a closed lid pauses every
 * process), so an expired token doesn't stop the deploy or destroy.
 */
async function wakefulLogin(invocation: Invocation, handed: HandedLogin, log: DeployLog): Promise<WakefulLogin> {
  let current = (await signInAgain(invocation, handed)).credential;
  let slept = false;
  let tick = Date.now();

  const wake = setInterval(() => {
    const now = Date.now();

    if (now - tick > wakeGapMs) {
      slept = true;
      log.logger.log("info", "driver.woke", { sleptMs: now - tick });
      void signInAgain(invocation, handed).then(
        (fresh) => {
          current = fresh.credential;
        },
        (error: Error) => log.logger.log("warn", "driver.sign-in-failed", { message: error.message }),
      );
    }

    tick = now;
  }, 1_000);

  return {
    credential: { getToken: (scopes) => current.getToken(scopes) },
    slept: () => slept,
    reset: () => {
      slept = false;
    },
    stop: () => clearInterval(wake),
  };
}

/** What every driver run has: the driver's own command line, the log it writes, and the signal a cancel aborts. */
type Session = { io: Io; invocation: Invocation; log: DeployLog; logFile: string; stop: AbortController };

/** What a build here runs Railpack with: azine's own Railpack, a download of it recorded in the deploy log. */
function railpackHost({ io, log }: Session): BuildHost {
  return { env: io.env, fetch: io.fetch, configFolder: io.configFolder, downloaded: (fields) => log.record("info", "railpack.downloaded", fields) };
}

/**
 * The hidden command: reads the handover, drives the deploy or destroy and
 * logs how it ended (`deploy.succeeded` with the result, `deploy.failed`
 * with the error envelope's fields, or `deploy.cancelled` on SIGTERM).
 * Returns the exit status.
 */
export async function drive(io: Io, deployId: string): Promise<number> {
  const input: unknown = JSON.parse(await io.stdin());
  const destroying = destroyHandoverSchema.safeParse(input);

  // The command line names the deploy it was started for: a handover for another is refused.
  if (destroying.success && destroying.data.deployId !== deployId) return 1;

  if (destroying.success) return inSession(io, destroying.data, commands.destroy, (session) => driveDestroy(session, destroying.data));

  const handover = handoverSchema.parse(input);

  if (handover.deployId !== deployId) return 1;

  return inSession(io, handover, commands.deploy, (session) => driveDeploy(session, handover));
}

/**
 * Runs the driver's work with its state file, its log and the signals
 * that cancel it; logs a failure or cancel as the run's ending. Returns
 * the exit status.
 */
async function inSession(io: Io, handover: { deployId: string; cloud: string | null }, command: CommandDefinition, work: (session: Session) => Promise<void>): Promise<number> {
  const { deployId } = handover;
  const state: DriverState = { driverPid: io.processes.pid };

  await writeDriverState(io.configFolder, deployId, state);
  await sweepScratch(io);

  const plain = driverInvocation(io, handover.cloud, command);
  const log = new DeployLog(plain);
  // With telemetry on, the engine's facts go up in the log to the command that started this run, which reads it (run-in-driver.ts).
  const relaying = (await telemetryOutcome(io).catch(() => null))?.enabled === true;
  const invocation: Invocation = relaying ? { ...plain, io: { ...io, telemetry: (fact) => log.record("info", factEvent, { fact }) } } : plain;
  const logFile = log.start(deployId);
  const stop = new AbortController();
  const cancel = () => stop.abort(new Error(`The ${command.name} was cancelled`));

  // A closed terminal doesn't end the deploy.
  const stopListening = io.processes.onCancel(cancel);
  // Where a signal can't ask it (Windows), azine cancel leaves a file: looked for twice a second.
  const polling = io.processes.cancelsBySignal ? undefined : setInterval(() => void stat(cancelRequestOf(io.configFolder, deployId)).then(cancel, () => undefined), cancelPollMs);

  // The state file holds the operation in flight, cleared once its step ends.
  let saving = Promise.resolve();

  const save = () => {
    saving = saving.then(() => writeDriverState(io.configFolder, deployId, structuredClone(state))).catch(() => undefined);
  };

  const unsubscribe = log.subscribe((entry) => {
    const operation = armOperation.safeParse(entry);

    if (operation.success) {
      state.operationUrl = operation.data.operationUrl;
      save();
    } else if (entry.event === "step" && entry.state !== "running" && state.operationUrl !== undefined) {
      delete state.operationUrl;
      save();
    }
  });

  try {
    await work({ io, invocation, log, logFile, stop });

    return 0;
  } catch (error) {
    if (stop.signal.aborted) {
      log.logger.log("info", "deploy.cancelled", {});

      return 130;
    }

    const failed = toAzineError(error, io.env);
    const { code, message, hint, retryable, details } = envelopeFor(failed, command).error;

    log.record("error", "deploy.failed", { code, message, hint, retryable, details: { ...details, deployId, log: logFile } });

    return 1;
  } finally {
    unsubscribe();
    await saving;
    clearInterval(polling);
    await removeDriverState(io.configFolder, deployId);
    stopListening();
  }
}

/** Drives a deploy: each App's image built and pushed and its part of the Plan applied, one App after another, and a plan again from Azure after a sleep. */
async function driveDeploy(session: Session, handover: Handover): Promise<void> {
  const { io, invocation, log, logFile } = session;
  let login: WakefulLogin | null = null;
  const builds = new Set<Promise<unknown>>();
  // Every App's own failure, in a deploy of several.
  const failures: AzineError[] = [];
  // The steps that finished, for a failure's drift[]: what Azure accepted before it.
  const finished = new Set<string>(handover.made);

  const stopFinished = log.subscribe((entry) => {
    const step = doneStep.safeParse(entry);

    if (step.success) finished.add(step.data.id);
  });

  try {
    login = await wakefulLogin(invocation, handover.login, log);

    // Built where the deploy chose: a local build needs the Docker it found still there.
    const at: ImageBuild["at"] = handover.outcome.choices.build.location === "local" ? { location: "local", docker: dockerToBuildOn(await io.findDocker()) } : { location: "remote" };
    const progress = memoryProgress(handover.made);
    const several = handover.apps.length > 1;
    const outcomes: AppOutcome[] = [];
    // Whether what the Apps share is made: from the start when the Plan changes none of it, else what each App's apply made once it got past it to its own resource.
    // A Function App makes only the providers and the group, so a Container App after it still makes the Environment and registry.
    const allMade = handover.apps.every((app) => sharesNothingNew(handover.plan, app.name));
    const madeBy: string[] = [];
    // Each image an App of this deploy ends with, by the App: those that run it build nothing.
    const images: Images = new Map();

    // The first App makes what the Apps share; each after it finds that made.
    // One App failing leaves those deployed as they are and the next ones still go; before what they share is made, the rest are skipped.
    // An App that runs the image of one that failed before it had one is skipped too, each with why.
    for (const app of handover.apps) {
      const source = app.imageFrom !== undefined && "app" in app.imageFrom ? app.imageFrom.app : null;
      const why = skippedBecause(source, endedOf(outcomes), (name) => images.has(name), !allMade && madeBy.length === 0);

      if (why !== null) {
        outcomes.push({ kind: "skipped", app, why });

        continue;
      }

      const plan = appPlan(handover.plan, app.name, allMade ? "all" : [...madeBy]);

      const made = () => {
        if (!madeBy.includes(app.name)) madeBy.push(app.name);
      };

      const ownSteps = new Set([...plan.items.flatMap((item) => (isAppResource(item.kind) ? [item.id] : [])), appSteps(app.name).health]);

      const passedShared = log.subscribe((entry) => {
        const step = stepEntry.safeParse(entry);

        if (step.success && ownSteps.has(step.data.id)) made();
      });

      try {
        const deployed = await deployApp(session, handover, { app, plan, at, login, progress, builds, several, images });

        outcomes.push({ kind: "deployed", deployed });
        made();

        if (several) log.record("info", "deploy.app-done", appDoneOf(deployed));
      } catch (error) {
        // One App deployed alone, or a cancel, ends the deploy.
        if (!several || session.stop.signal.aborted) throw error;

        log.logger.log("warn", "deploy.app-failed", { app: app.name, message: error instanceof Error ? error.message : String(error) });

        const failure = toAzineError(error, io.env);

        failures.push(failure);
        outcomes.push({ kind: "failed", app, error: failure });
      } finally {
        passedShared();
      }
    }

    const failed = outcomes.flatMap((outcome) => (outcome.kind === "failed" ? [outcome] : []));
    const [firstFailure] = failed;

    if (firstFailure !== undefined) throw partialFailure(firstFailure.error, outcomes, unchangedApps(handover.plan));

    // Apps skipped though none failed: the deploy didn't do all its Plan showed, so it doesn't end succeeded.
    const skipped = outcomes.flatMap((outcome) => (outcome.kind === "skipped" ? [{ name: outcome.app.name, why: outcome.why }] : []));

    if (skipped.length > 0) throw partialFailure(appSkipped(skipped), outcomes, unchangedApps(handover.plan));

    const result = resultOf(handover, outcomes.flatMap((outcome) => (outcome.kind === "deployed" ? [outcome.deployed] : [])), logFile, invocation.cloud);
    // A CI run names itself; the driver inherits the run's variables.
    const ci = ciRunOf(io.env);

    if (ci !== null) result.ci = ci;

    // CI warns of each value it kept from Azure or replaced with azine.json's; `--json` carries the warnings as one notice.
    const warned = ci === null ? null : driftCiNotice(result.drift ?? []);

    if (warned !== null) result.notices = [...(result.notices ?? []), warned];

    log.record("info", "deploy.succeeded", { url: result.url, revision: result.revision, result });
  } catch (error) {
    if (session.stop.signal.aborted) throw error;

    const failed = toAzineError(error, io.env);
    const said = withDriftSent(withTagFlags(failed, handover.plan, handover.choices.tags), driftSent(handover.plan, finished), ciRunOf(io.env) !== null);

    throw await withRecordedAzine(said, failures.length > 0 ? failures : [failed], handover.root, io.env);
  } finally {
    stopFinished();
    // A deploy that failed elsewhere while its image built: the build tidies up (a run in Azure is cancelled) before the driver goes.
    await untilSettled(builds);
    login?.stop();
  }
}

/**
 * One App as the driver has deployed it: what applying its part of the Plan left, its image (a Function App has none) and its login's
 * registrations. Not the engine's `DeployedApp`, an App in Azure as the env commands find it.
 */
type DrivenApp =
  | { app: Handover["apps"][number]; kind: "container-app"; applied: Applied; image: BuiltImage; registrations: RegistrationItem[] }
  | { app: Handover["apps"][number]; kind: "function-app"; applied: AppliedFunctionApp; registrations: RegistrationItem[] };

/** How each App of a deploy of several ended: deployed, failed with its error, or skipped with why. */
type AppOutcome = { kind: "deployed"; deployed: DrivenApp } | { kind: "failed"; app: Handover["apps"][number]; error: AzineError } | { kind: "skipped"; app: Handover["apps"][number]; why: string };

/** How an App before this one ended, by its name. */
export type Ended = { name: string; kind: AppOutcome["kind"] };

/** The Apps before this one, as `skippedBecause` reads them. */
function endedOf(outcomes: AppOutcome[]): Ended[] {
  return outcomes.map((outcome) => ({ name: outcome.kind === "deployed" ? outcome.deployed.app.name : outcome.app.name, kind: outcome.kind }));
}

/**
 * Why an App is skipped before it starts, or null when it goes: an App
 * failed before what the Apps share was made, or
 * the App whose image it runs (`source`) has none yet: it failed, was
 * skipped, or hasn't come.
 */
export function skippedBecause(source: string | null, before: Ended[], hasImage: (app: string) => boolean, nothingShared: boolean): string | null {
  const failed = before.find((entry) => entry.kind === "failed");

  if (failed !== undefined && nothingShared) return `azine stopped when ${failed.name} failed, before what the Apps share was made`;

  if (source === null || hasImage(source)) return null;

  const ended = before.find((entry) => entry.name === source);

  if (ended?.kind === "failed") return `it runs ${source}'s image, and ${source} failed`;

  if (ended?.kind === "skipped") return `it runs ${source}'s image, and ${source} wasn't deployed`;

  return `it runs ${source}'s image, which this deploy didn't make`;
}

/** APP_SKIPPED, for a deploy that skipped Apps though none failed: the first one's why, and the command that deploys them. */
export function appSkipped(skipped: { name: string; why: string }[]): AzineError {
  const [first] = skipped;
  const flags = skipped.map((entry) => `--app ${entry.name}`).join(" ");

  return new AzineError("APP_SKIPPED", `${first?.name ?? "an App"} wasn't deployed: ${first?.why ?? ""}`, { hint: `run azine deploy ${flags} to deploy ${skipped.length === 1 ? "it" : "them"}` });
}

/** Whether the Plan leaves everything the Apps share as it is (a later deploy's), so each App's apply finds it made from the start. */
function sharesNothingNew(plan: Plan, app: string): boolean {
  const alone = appPlan(plan, app, []).items;
  const after = appPlan(plan, app, "all").items;

  return alone.every((item, index) => item.action === after[index]?.action);
}

/**
 * A deploy of several Apps that one or more failed: the first failure's
 * code, message and hint, its
 * details with `apps`, each App's outcome; the Apps deployed stay deployed.
 */
export function partialFailure(first: AzineError, outcomes: AppOutcome[], unchanged: readonly string[]): AzineError {
  const apps: AppResult[] = outcomes.map((outcome) => {
    if (outcome.kind === "deployed") return appResultOf(outcome.deployed, unchanged);

    const { app } = outcome;
    const entry: AppResult = { name: app.name, path: app.path, route: app.route, outcome: outcome.kind, deployed: false, url: null, internalUrl: null, access: null };

    // A skipped App says why too.
    if (outcome.kind === "skipped") {
      entry.error = { code: "APP_SKIPPED", message: outcome.why };

      return entry;
    }

    const hint = hintOf(outcome.error);

    entry.error = { code: outcome.error.code, message: outcome.error.message, ...(hint !== undefined && { hint }) };

    return entry;
  });

  return rebuilt(first, first.code, first.message, { retryable: first.retryable, details: { ...first.details, apps }, cause: first });
}

/**
 * One App deployed, as `apps[]` lists it: the Environment's other Apps reach it by its Container App's name over plain HTTP (observed on Azure, 2026-11-16).
 * One of `unchanged` (`unchangedApps`), whose image and resources were already as Azure has them, ends `unchanged`, deployed all the same.
 */
function appResultOf(entry: DrivenApp, unchanged: readonly string[]): AppResult {
  // A Function App isn't in the Environment: no other App reaches it there.
  if (entry.kind === "function-app") return { name: entry.app.name, path: entry.app.path, route: entry.app.route, outcome: "deployed", deployed: true, url: entry.applied.functionApp.url, internalUrl: null, ...loginResultOf(entry.app, entry.registrations) };

  // A job has no address, inside the Environment or out.
  const internalUrl = isJob(entry.app) ? null : `http://${entry.applied.containerApp.name}`;

  return { name: entry.app.name, path: entry.app.path, route: entry.app.route, outcome: unchanged.includes(entry.app.name) ? "unchanged" : "deployed", deployed: true, url: entry.applied.containerApp.url, internalUrl, ...loginResultOf(entry.app, entry.registrations) };
}

/** One App deployed, as the deploy's log keeps it for the text of a deploy of several. */
function appDoneOf(entry: DrivenApp): AppDone {
  if (entry.kind === "function-app") return { app: entry.app.name, revision: entry.applied.functionApp.deployment, httpStatus: entry.applied.functionApp.httpStatus, image: null };

  const { reference, built, digest } = entry.image;

  return { app: entry.app.name, revision: entry.applied.containerApp.revision, httpStatus: entry.applied.containerApp.httpStatus, image: { reference, built, digest } };
}

/** An App's login as `--json` gives it: its access, and the registration it signs in with when it has a login. */
function loginResultOf(app: Handover["apps"][number], registrations: RegistrationItem[]): Pick<AppResult, "access" | "appRegistration"> {
  // A job serves no one, so no one visits it: no access.
  if (isJob(app)) return { access: null };

  const access = app.access ?? "public";
  const row = needsLogin(access) ? registrations.find((entry) => entry.apps.includes(app.name)) : undefined;

  return { access, ...(row?.clientId !== undefined && { appRegistration: { clientId: row.clientId, madeByAzine: row.madeByAzine } }) };
}

/** What one App's deploy runs with: its part of the Plan, where it builds, the login, and what every App's deploy shares. */
type AppRun = { app: Handover["apps"][number]; plan: Plan; at: ImageBuild["at"]; login: WakefulLogin; progress: ProgressStore; builds: Set<Promise<unknown>>; several: boolean; images: Images };

/** Deploys one App: its build and push, its part of the Plan applied, and its part planned again from Azure after a sleep. */
async function deployApp(session: Session, handover: Handover, run: AppRun): Promise<DrivenApp> {
  const { io, invocation, log, stop } = session;
  const { deployId, plan: accepted } = handover;
  const { app, at, login, progress, builds } = run;
  const { env } = io;
  const folder = join(handover.root, app.path);
  const { credential } = login;

  if (app.build.how.method === "azure") return deployFunctionApp(session, handover, run);
  // Railpack runs here only for a build here; a build in Azure makes its plan there.
  // An App that runs another's image builds nothing, so nothing is worked out for it.
  const found = app.imageFrom === undefined ? await detectBuild(folder, railpackHost(session), at.location, app.build.how) : null;

  try {
    const recipe = found?.recipe ?? null;

    if (recipe?.method === "azure") throw new AzineError("INTERNAL_ERROR", `${app.name} is built into an image, and its build is a Function App's`);

    const deps: ArmDeps = { ...armDeps(invocation, credential), logger: log.logger };
    // A first deploy's keys are recorded as written by this login.
    const firstEnv = app.env === undefined ? null : { keys: app.env, by: await loginWriter(invocation.cloud, credential) };

    const holder = await holderWrites(handover, run.plan, async () => firstEnv?.by ?? (await loginWriter(invocation.cloud, credential)));

    const built: ImageHolder = {};
    // The port the image serves on: its own build's, or the build's it runs; a job that builds nothing listens on none.
    const imagePort = recipe?.port ?? servedPort(app, run.images);
    const port = recipe === null && isJob(app) ? noPort : imagePort;

    const applyOnce = (plan: Plan): Promise<Applied> => {
      // Every App that ends the deploy with an image keeps it, and the port it serves on, for those that run it, whoever built it.
      const image = recordedImage(app.name, run.images, built, imagePort, recipe === null ? reusedImage(app, run.images, built) : imageStep(
        {
          folder: buildFolderOf(folder, app.build.how),
          projectId: plan.projectId,
          stage: plan.stage,
          app: plan.app,
          recipe,
          how: app.build.how,
          leftOut: projectFiles(handover.root),
          at,
          cloud: invocation.cloud,
          deps: { credential, fetch: deps.fetch, clock: stoppedBy(stop.signal, io).clock, logger: deps.logger },
          env,
          buildEnv: app.build.env,
          rebuild: app.build.rebuild ? { deployId } : null,
          runningEnvHash: app.build.runningEnvHash,
          signal: stop.signal,
          scratch: scratchOf(io.configFolder, deployId),
          builds,
          tasksAnswer: (answer) => noteTasksAnswer(io.configFolder, new ArmClient(deps, invocation.cloud), handover.outcome.choices.subscription, answer),
        },
        (pushed) => {
          built.image = pushed;
        },
      ));

      // An image imported into a private registry leaves its staging registry; staging keeps nothing.
      const unstage: Unstage = async (staging, pushed) => {
        await new RegistryClient(staging.loginServer, invocation.cloud, credential, deps.fetch, "deploy").deleteManifest(pushed.repository, pushed.digest);
        log.logger.log("info", "image.unstaged", { registry: staging.name, image: `${pushed.repository}@${pushed.digest}` });
      };

      return apply(plan, { ...deps, ...stoppedBy(stop.signal, io), progress }, { cloud: invocation.cloud, deployId, image, unstage, port, path: app.path, signal: stop.signal, goesOn: handover.made !== undefined, ...(firstEnv !== null && { env: firstEnv }), ...(holder !== null && { holder }), ...(addressesBy !== null && { addressesBy }), ...(app.settings !== undefined && { settings: app.settings }), ...(run.several && { steps: appSteps(app.name) }) }).catch((error: Error) => {
        if (error instanceof AzineError && error.code === "REGION_NOT_ALLOWED") throw regionRefused(error, handover.firstDeploy, plan.region.value);

        throw error;
      });
    };

    let plan: Plan = run.plan;
    // The App's keys that stand for another App's address, as the Plan settled them.
    const addresses = run.plan.items.find((item) => item.addresses !== undefined)?.addresses;
    const addressesBy = addresses === undefined ? null : (firstEnv?.by ?? holder?.by ?? (await loginWriter(invocation.cloud, credential)));
    let applied: Applied | null = null;

    for (let attempt = 1; applied === null; attempt += 1) {
      login.reset();

      try {
        applied = await applyOnce(plan);
      } catch (error) {
        if (!(error instanceof Error) || !login.slept() || stop.signal.aborted || attempt >= attemptsAfterSleep || !causedBySleep(error)) throw error;

        // Woken from a sleep: what Azure did meanwhile decides what is left.
        log.logger.log("info", "driver.replan", { attempt, after: error.message });
        const arm = new ArmClient(deps, invocation.cloud);

        plan = await planInfrastructure(arm, { projectId: plan.projectId, stage: plan.stage, app: plan.app, naming: handover.naming }, { ...replanChoices(handover.choices, app), ...(addresses !== undefined && { addresses }) }, at.location === "remote" ? remoteBuildPlan({ arm, cloud: invocation.cloud, credential, fetch: deps.fetch }) : {});
        refuseUnconfirmed(accepted, plan);
      }
    }

    const { image } = built;

    if (image === undefined) throw new AzineError("INTERNAL_ERROR", "The deploy finished without an image");

    // Named by the digest the revision runs, which may be one the App ran before rather than the registry's, also for an image
    // the build step gave no digest: one reused from a private registry runs the digest a revision ran it by; null for one run by tag alone.
    const running = { ...image, digest: applied.containerApp.image.digest };

    return { app, kind: "container-app", applied, image: running, registrations: handover.plan.registrations ?? [] };
  } finally {
    await found?.dispose();
  }
}

/**
 * What an App's part of the Plan is planned again from after a sleep: the
 * deploy's choices with the App's own, as the Plan was first read with them
 * (its Target, Container App, image key, job, sizing, port, whether Azure keeps its sign-in keys and whether only the other Apps reach it), whether the
 * deploy has one App or several.
 */
export function replanChoices(choices: Handover["choices"], app: Pick<Handover["apps"][number], "containerApp" | "imageTag" | "port" | "keepsKeys" | "job" | "settings" | "access"> & { route: { target: TargetName } }): Handover["choices"] {
  return {
    ...choices,
    target: app.route.target,
    ...(app.containerApp !== undefined && { containerApp: app.containerApp }),
    ...(app.imageTag !== undefined && { imageTag: app.imageTag }),
    ...(app.job !== undefined && { job: app.job }),
    ...(app.settings !== undefined && { settings: app.settings }),
    ...(app.port !== undefined && { port: app.port }),
    ...(app.keepsKeys !== undefined && { keepsKeys: app.keepsKeys }),
    ...(isInternal(app.access) && { internal: true as const }),
  };
}

/** The port a job is written with: a job listens on none. */
const noPort = 0;

/**
 * The port the image an App that builds nothing runs serves on:
 * the one the build it runs found, kept beside the image, so a web App
 * sharing another's folder build listens where its builder does; none for
 * an image a `--from` job takes from what its App runs now.
 */
function servedPort(app: Handover["apps"][number], images: Images): number {
  const { imageFrom } = app;

  if (imageFrom === undefined || !("app" in imageFrom)) return noPort;

  return images.get(imageFrom.app)?.port ?? noPort;
}

/**
 * An App's image step, keeping the image the App ends the deploy with, and
 * the port it serves on, for the Apps that run it: what it pushed or found
 * pushed, or, for an App that builds nothing, the image it runs, so a `--from`
 * job on an App sharing another's build finds it.
 */
function recordedImage(app: string, images: Images, built: ImageHolder, port: number, step: ImageStep): ImageStep {
  return async (target, stop) => {
    const pushed = await step(target, stop);

    if (built.image !== undefined) images.set(app, { pushed, built: built.image, port });

    return pushed;
  };
}

/**
 * The image step of an App that builds nothing: the image the App it runs
 * the image of ended this deploy with, or the one a `--from` job's App runs
 * now. Either is in the registry the App runs from already, so nothing is
 * imported. Its digest, which pins it, is the one the other App got or runs
 * by; through a private registry's staging it is null, as for an image
 * reused, since a digest there would be imported. One the other App built
 * this deploy counts as built here too: it runs the digest that build gave.
 */
function reusedImage(app: Handover["apps"][number], images: Images, built: ImageHolder): ImageStep {
  return (target) => {
    const { imageFrom } = app;

    if (imageFrom === undefined) return Promise.reject(new AzineError("INTERNAL_ERROR", `${app.name} builds its own image`));

    const pin = (digest: string | null) => (target.kind === "staging" ? null : digest);

    if ("app" in imageFrom) {
      const made = images.get(imageFrom.app);

      if (made === undefined) return Promise.reject(new AzineError("INTERNAL_ERROR", `${app.name} runs ${imageFrom.app}'s image, which this deploy didn't make`));

      // What the App that built it says of its build stays its own: the run, a tag moved after the push.
      built.image = { ...imageOf(made.built), built: false };

      return Promise.resolve({ ...made.pushed, digest: pin(made.pushed.digest) });
    }

    const server = target.kind === "staging" ? target.runsFrom : target.loginServer;
    const [sourceHash = "", envHash = ""] = imageFrom.tag.split("-");

    built.image = { reference: `${server}/${imageFrom.repository}:${imageFrom.tag}`, sourceHash, envHash, built: false, digest: null };

    return Promise.resolve({ repository: imageFrom.repository, tag: imageFrom.tag, digest: pin(imageFrom.digest), ownDigest: false });
  };
}

/**
 * The env holder's writes, as this login, when the App's part of the Plan
 * has the holder: every App's keys ticked for Preview
 * or Development at once, as the holder is one step of the deploy, written
 * by the first App whose apply gets to it; the Apps after it find that step
 * done. Null when the part has no holder.
 */
async function holderWrites(handover: Handover, plan: Plan, by: () => Promise<EnvWriter>): Promise<HolderWrites | null> {
  if (!plan.items.some((entry) => entry.kind === "env-holder")) return null;

  return { set: handover.apps.flatMap((each) => (each.held ?? []).map(({ name, value, scope }) => ({ app: each.name, place: { scope }, name, value }))), by: await by() };
}

/**
 * Deploys one Function App: its part
 * of the Plan applied, then its folder zipped and uploaded, built on Azure,
 * and waited for until its functions are listed and its URL answers; after
 * a sleep, applied again with the same Plan (what exists is kept).
 */
async function deployFunctionApp(session: Session, handover: Handover, run: AppRun): Promise<DrivenApp> {
  const { io, invocation, log, stop } = session;
  const { app, login, progress } = run;
  const folder = join(handover.root, app.path);
  const { how } = app.build;
  // A workspace's package is built where the deploy builds: here, Railpack prepares its workspace's root here first; in Azure, the run does.
  const found = await detectBuild(folder, railpackHost(session), how.method === "azure" && how.prebuilt !== undefined ? run.at.location : "remote", how);

  try {
    const { recipe } = found;

    if (recipe.method !== "azure") throw new AzineError("INTERNAL_ERROR", `${app.name} is a Function App, and its build isn't one`);

    const deps: ArmDeps = { ...armDeps(invocation, login.credential), logger: log.logger };
    const built: FolderHolder = {};
    // From the App's own folder, before anything of this App is written: the bundle a TypeScript App's entry imports.
    const bundle = await bundledEntry(folder, recipe.functionsEntry);
    const { prebuilt } = recipe;
    const scratch = scratchOf(io.configFolder, handover.deployId);

    // The flat folder: built on this machine's Docker (no registry), or in Azure in the registry the Plan made (`target`).
    const prebuild = async (target: ImageTarget | null) => {
      const { at } = run;

      if (prebuilt === null) throw new AzineError("INTERNAL_ERROR", `${app.name} is built on Azure, and was asked for a folder built with its workspace`);

      if (target === null) {
        if (at.location !== "local" || prebuilt.planFile === null) throw new AzineError("INTERNAL_ERROR", `${app.name} is built on this machine, and the deploy builds elsewhere`);

        built.folder = await buildFunctionFolder({ context: buildFolderOf(folder, how), planFile: prebuilt.planFile, docker: at.docker, env: io.env, scratch, signal: stop.signal, logger: log.logger });

        return;
      }

      const image = imageStep(
        {
          folder: buildFolderOf(folder, how),
          projectId: handover.plan.projectId,
          stage: handover.plan.stage,
          app: app.name,
          // Railpack's plan made in the run, from the workspace's root, with the folder command and the Function App's Node; no env value reaches the build.
          recipe: { method: "railpack", planFile: null, port: recipe.port, commands: { buildCommand: prebuilt.buildCommand }, settings: { RAILPACK_NODE_VERSION: recipe.node }, serverConfig: functionsRailpackConfig(prebuilt.buildCommand) },
          how,
          leftOut: projectFiles(handover.root),
          at: { location: "remote" },
          cloud: invocation.cloud,
          deps: { credential: login.credential, fetch: deps.fetch, clock: stoppedBy(stop.signal, io).clock, logger: log.logger },
          env: io.env,
          buildEnv: [],
          // Built every deploy, as on this machine: the image is only the way to the folder, and is deleted once read.
          rebuild: { deployId: handover.deployId },
          runningEnvHash: null,
          signal: stop.signal,
          scratch,
          builds: run.builds,
          tasksAnswer: (answer) => noteTasksAnswer(io.configFolder, new ArmClient(deps, invocation.cloud), handover.outcome.choices.subscription, answer),
        },
        () => undefined,
      );

      built.folder = await folderBuiltInAzure(target, { image, client: (server) => new RegistryClient(server, invocation.cloud, login.credential, deps.fetch, "deploy"), scratch, signal: stop.signal, logger: log.logger });
    };

    // The flat folder with its dependencies, prebuilt; else the App's folder with what azine adds, built on Azure.
    const pack = async (): Promise<FunctionPackage> => {
      if (prebuilt === null) return { bytes: await zipFolder(folder, await functionFilesOf(folder, recipe.functionsEntry, bundle), "source", modeHostOf(io.env)), remoteBuild: true };

      if (built.folder === undefined) throw new AzineError("INTERNAL_ERROR", `${app.name}'s folder wasn't built before its upload`);

      return { bytes: await zipFolder(built.folder, await functionFilesOf(built.folder, recipe.functionsEntry, bundle), "prebuilt", modeHostOf(io.env)), remoteBuild: false };
    };

    const holder = await holderWrites(handover, run.plan, () => loginWriter(invocation.cloud, login.credential));

    for (let attempt = 1; ; attempt += 1) {
      login.reset();

      try {
        const applied = await applyFunctionApp(run.plan, { ...deps, ...stoppedBy(stop.signal, io), progress }, {
          naming: handover.naming,
          cloud: invocation.cloud,
          deployId: handover.deployId,
          pack,
          answersRoot: recipe.functionsEntry !== null,
          node: recipe.node,
          signal: stop.signal,
          ...(prebuilt !== null && { prebuild }),
          // A Preview's env comes from the holder, written by this login with its timers off.
          ...((app.env !== undefined || run.plan.stage.kind === "preview") && { env: { keys: app.env ?? [], by: await loginWriter(invocation.cloud, login.credential) } }),
          ...(app.settings !== undefined && { settings: app.settings }),
          // The env holder, when this App writes it: one outside the Plan's own Environment.
          ...(holder !== null && { holder }),
          ...(run.several && { steps: functionSteps(app.name) }),
        });

        return { app, kind: "function-app", applied, registrations: handover.plan.registrations ?? [] };
      } catch (error) {
        if (!(error instanceof Error) || !login.slept() || stop.signal.aborted || attempt >= attemptsAfterSleep || !causedBySleep(error)) throw error;

        log.logger.log("info", "driver.retry", { attempt, after: error.message });
      }
    }
  } finally {
    await found.dispose();
  }
}

/** The files azine adds to a Function App's upload: a Hono or an Express App's entry file, host.json and package.json, and the bundle of its TypeScript when azine made one; none for a native project. */
async function functionFilesOf(folder: string, entry: FunctionsEntry | null, bundle: AddedFile | null): Promise<AddedFile[]> {
  if (entry === null) return [];

  return [...functionsEntryFiles(await Bun.file(join(folder, "package.json")).text(), entry), ...(bundle === null ? [] : [bundle])];
}

/** How long a driver waits for builds still tidying up: a run's cancel takes at most 8 s (build/remote.ts). */
const buildsSettleMs = 9_000;

/** Waits for the builds still going to settle, for at most 9 s. */
async function untilSettled(builds: Set<Promise<unknown>>): Promise<void> {
  if (builds.size === 0) return;

  let timer: ReturnType<typeof setTimeout> | undefined;

  await Promise.race([Promise.allSettled(builds), new Promise((resolve) => (timer = setTimeout(resolve, buildsSettleMs)))]);
  clearTimeout(timer);
}

/**
 * Drives a destroy: the Plan applied one resource at a time, the
 * Project's images wiped from a registry that survives. After a sleep the
 * login signs in again, and a step a sleep cut short is applied again with
 * the same confirmed Plan (what is gone counts as done). A rerun after a
 * kill is a new destroy, planned from Azure.
 */
async function driveDestroy(session: Session, handover: DestroyHandover): Promise<void> {
  const login = await wakefulLogin(session.invocation, handover.login, session.log);

  try {
    await destroyAwake(session, handover, login);
  } finally {
    login.stop();
  }
}

/**
 * Takes the App `destroy --app` removed out of the Project's azine.json,
 * read again now: the last App's leaves `apps: []`, keeping the Project and
 * its stage for its next App. A Link that is gone,
 * names another Project or lists no such App is left as it is. Returns what
 * the write has to say.
 */
async function unlinkApp(root: string, projectId: string, app: string, log: DeployLog, host: LinkHost): Promise<LinkNotice[]> {
  const link = await readLink(root, host);

  if (link?.projectId !== projectId || !link.apps.some((entry) => entry.name === app)) return [];

  const { notices } = await writeLink(root, withoutApp(link, app), host);

  log.logger.log("info", "link.app-removed", { app });

  return notices;
}

async function destroyAwake(session: Session, handover: DestroyHandover, login: WakefulLogin): Promise<void> {
  const { io, invocation, log, logFile, stop } = session;
  const { deployId, plan } = handover;
  const deps: ArmDeps = { ...armDeps(invocation, login.credential), logger: log.logger };

  const images: ImagesWipe = async (registry, prefix) => {
    const client = new RegistryClient(registry.loginServer, invocation.cloud, login.credential, stoppedBy(stop.signal, io).fetch, "destroy");
    const wiped = await client.deleteUnder(prefix);

    log.logger.log("info", "images.deleted", { registry: registry.name, repositories: wiped.repositories.length, manifests: wiped.deleted });

    return { registry: registry.name, ...wiped };
  };

  const progress = memoryProgress();
  let applied: Awaited<ReturnType<typeof applyDestroy>> | null = null;

  for (let attempt = 1; applied === null; attempt += 1) {
    login.reset();

    try {
      applied = await applyDestroy(plan, { ...deps, ...stoppedBy(stop.signal, io), progress }, { cloud: invocation.cloud, deployId, images, signal: stop.signal });
    } catch (error) {
      if (!(error instanceof Error) || !login.slept() || stop.signal.aborted || attempt >= attemptsAfterSleep || !causedBySleep(error)) throw error;

      log.logger.log("info", "driver.retry", { attempt, after: error.message });
    }
  }

  const result: DestroyResult = {
    deployId,
    status: "succeeded",
    operation: "destroy",
    projectId: plan.projectId,
    app: plan.app,
    plan: destroySummary(plan),
    kept: applied.kept,
    gone: [...plan.gone, ...applied.gone],
    images: applied.images,
    purge: applied.purge === null ? null : { registry: applied.purge.registry, repositories: applied.purge.repositories, job: applied.purge.job, execution: applied.purge.execution, status: applied.purge.status },
    log: logFile,
  };

  // A Preview's removal names its Stage; production's destroy names none.
  if (plan.stage.kind === "preview") result.stage = plan.stage;

  if (handover.continues !== undefined) result.continues = handover.continues;

  const ci = ciRunOf(io.env);

  if (ci !== null) result.ci = ci;

  if (applied.deleting !== null) result.deleting = applied.deleting;

  // The redirect URIs a Preview's removal left, one notice each.
  if (applied.redirectUrisKept !== undefined && applied.redirectUrisKept.length > 0) result.notices = applied.redirectUrisKept.map(redirectUriKept);

  // CI's setup removed, or found gone: the workflow file is the person's to delete.
  if ([...plan.items, ...plan.gone].some(isCiRow)) result.notices = [...(result.notices ?? []), ciWorkflowLeft()];

  const said = plan.only === undefined || handover.root === undefined ? [] : await unlinkApp(handover.root, plan.projectId, plan.only, log, io);

  if (said.length > 0) result.notices = [...(result.notices ?? []), ...said];

  log.record("info", "deploy.succeeded", { result });
}

/**
 * Refuses a Plan made again after a sleep that creates or deletes what
 * the accepted one didn't (someone deleted a resource meanwhile): only a
 * person's yes or `--yes` lets a deploy do that. Nothing is sent then.
 */
function refuseUnconfirmed(accepted: Plan, replanned: Plan): void {
  const confirmed = new Set(accepted.items.flatMap((entry) => (needsConfirmation([entry]) ? [`${entry.action} ${entry.id.toLowerCase()}`] : [])));
  const unconfirmed = replanned.items.filter((entry) => needsConfirmation([entry]) && !confirmed.has(`${entry.action} ${entry.id.toLowerCase()}`));

  if (unconfirmed.length === 0) return;

  throw new AzineError(
    "CONFIRM_REQUIRED",
    `While this machine slept, Azure changed: the Plan now ${unconfirmed.map((entry) => `${entry.action}s ${entry.kind} ${entry.name}`).join(", ")}, which the confirmed Plan didn't; nothing more was sent`,
    {
      hint: "run azine deploy again to see the new Plan; at a terminal it asks, an agent shows its user details.plan and adds --yes",
      details: { projectId: replanned.projectId, region: replanned.region, plan: planSummary(replanned) },
    },
  );
}

/**
 * The image as the result names it, and as an App running another's image
 * takes it over: what its build says of itself (the run, which is the
 * result's `build`, and a tag moved after the push) left out.
 */
function imageOf(image: BuiltImage): Omit<BuiltImage, "runId" | "tagMoved"> {
  const { runId: _run, tagMoved: _moved, ...rest } = image;

  return rest;
}

/**
 * A notice for each App whose tag held another image right after its push.
 * Production only: a Preview's tag may hold another build
 * of the same code, pushed by another run of the same pull request (engine
 * apply.ts, `privateImage`'s closing comment).
 */
function tagMovedNotices(stage: Handover["plan"]["stage"], deployed: DrivenApp[]): DeployNotice[] {
  if (stage.kind !== "production") return [];

  return deployed.flatMap((entry) => (entry.kind === "container-app" && entry.image.tagMoved !== undefined ? [imageTagMoved(entry.app.name, entry.image.tagMoved)] : []));
}

/** The deploy's result, as `azine deploy --json` prints it. */
function resultOf(handover: Handover, deployed: DrivenApp[], logFile: string, cloud: Portal): DeployResult {
  const [first] = deployed;

  if (first === undefined) throw new AzineError("INTERNAL_ERROR", "The deploy finished without an App");

  const { outcome } = handover;

  const shared = {
    deployId: handover.deployId,
    status: "succeeded" as const,
    projectId: handover.plan.projectId,
    stage: handover.plan.stage,
    choices: outcome.choices,
    detected: outcome.detected,
    ...(outcome.route !== undefined && { route: outcome.route }),
    // Each App, then each one a Target change left beside its new App, not deployed.
    apps: [...deployed.map((entry) => appResultOf(entry, unchangedApps(handover.plan))), ...(handover.moved ?? []).map((entry): AppResult => ({ ...entry, outcome: "moved", deployed: false, url: null, internalUrl: null, access: null }))],
    plan: outcome.plan,
    drift: driftOf(handover.plan),
    log: logFile,
  };

  // The Environment and registry the first Container App this deploy deployed runs in and pulls from; none when it deployed none.
  const containerApp = deployed.find((entry) => entry.kind === "container-app");
  const projectShared = containerApp === undefined ? { environment: null, registry: null } : { environment: containerApp.applied.infrastructure.environment, registry: containerApp.applied.infrastructure.registry };

  // A Function App first: its deployment is its revision, and it has no image.
  const result: DeployResult =
    first.kind === "function-app"
      ? {
          ...shared,
          url: first.applied.functionApp.url,
          revision: first.applied.functionApp.deployment,
          httpStatus: first.applied.functionApp.httpStatus,
          app: appObject(first.app.name, first.applied.functionApp.id),
          target: first.app.route.target,
          infrastructure: { resourceGroup: first.applied.resourceGroup, ...projectShared, identity: first.applied.identity },
          image: null,
          build: { location: "remote" },
          portal: { resourceGroup: portalLink(cloud, first.applied.resourceGroup), app: portalLink(cloud, first.applied.functionApp.id) },
        }
      : {
          ...shared,
          url: first.applied.containerApp.url,
          revision: first.applied.containerApp.revision,
          httpStatus: first.applied.containerApp.httpStatus,
          app: appObject(first.app.name, first.applied.containerApp.id, isJob(first.app) ? "job" : "web"),
          target: first.app.route.target,
          infrastructure: first.applied.infrastructure,
          image: imageOf(first.image),
          build: first.image.runId === undefined ? { location: outcome.choices.build.location } : { location: outcome.choices.build.location, runId: first.image.runId },
          portal: { resourceGroup: portalLink(cloud, first.applied.infrastructure.resourceGroup), app: portalLink(cloud, first.applied.containerApp.id) },
        };

  // The Plan's notices, then what applying found (a VNet that took an overlapping range meanwhile).
  // One `redirect-uri-needed` per registration and line, naming each App it signs in.
  const taken = driftTakenNotice(driftOf(handover.plan));
  const notices = [...(outcome.notices ?? []), ...mergeRedirectNotices(deployed.flatMap((entry) => entry.applied.notices)), ...tagMovedNotices(handover.plan.stage, deployed), ...(taken === null ? [] : [taken])];

  if (notices.length > 0) result.notices = notices;

  if (outcome.continues !== undefined) result.continues = outcome.continues;

  return result;
}

/**
 * The engine's fetch and clock, stopped by a cancel: a request in flight
 * is dropped and a wait ends, so no poll outlives the deploy. Azure
 * finishes a change already sent on its own.
 */
function stoppedBy(signal: AbortSignal, io: Io): Pick<ArmDeps, "fetch" | "clock"> {
  return {
    fetch: (request) => io.fetch(new Request(request, { signal })),
    clock: {
      now: () => io.clock.now(),
      sleep: (milliseconds) => io.clock.sleep(milliseconds, signal),
    },
  };
}

/**
 * Azure's refusal of the region, once azine.json names it: `--region`
 * alone would now contradict the Link, so the hint says what does work.
 */
function regionRefused(error: AzineError, linkedNow: boolean, region: string): AzineError {
  const hint = linkedNow
    ? "delete the azine.json this deploy wrote, then run azine deploy again with --region set to a region your subscription's policy allows"
    : `ask the subscription's owner to allow ${region}, the Project's region in azine.json, then run azine deploy again`;

  const extra: NonNullable<ConstructorParameters<typeof AzineError>[2]> = { hint, cause: error };

  if (error.details !== undefined) extra.details = error.details;

  return new AzineError("REGION_NOT_ALLOWED", error.message, extra);
}
