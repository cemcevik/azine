// Applying an env change: read the App's env through its Target, with its
// values, send the change as the Target writes it, then wait until the App
// runs the new values: a new revision when the App's env vars changed (keys
// added or removed), else a restart of the revision that serves (only values
// changed). Nothing changed → nothing sent. The CLI's env commands call it; it
// never reads files or the terminal.

import { z } from "zod";

import { appObject } from "./app-object.ts";
import { targetOf } from "./target.ts";
import { envListing, envNamesListing } from "./env-change.ts";
import { AzineError, rebuilt } from "./errors.ts";

import type { ArmClient } from "./arm/client.ts";
import type { CloudProfile } from "./cloud.ts";
import type { EngineDeps } from "./deps.ts";
import type { ErrorExtra } from "./errors.ts";
import type { AzureEnv, EnvChange, EnvChangeSummary, EnvListed } from "./env-change.ts";
import type { EnvRead, Target, TargetName } from "./target.ts";

/** The App an env command works on: the Target it runs on, its own resource's ID (from the Target's `appId`) and name, the App's name in `azine.json`, and its Project's ID, which the resource's tags must name. */
export type DeployedApp = { target: TargetName; id: string; name: string; app: string; projectId: string };

/**
 * The Target an env command reaches the App through: a job's when its own
 * resource is a Container Apps Job (as `appObject` reads the ID), so its
 * env is read and written at the Jobs api-version and its write waits for
 * no revision; else the App's Target's.
 */
function targetOfApp(app: DeployedApp): Target {
  return targetOf({ target: app.target, kind: appObject(app.app, app.id).kind });
}

/** The action a refusal names in its details, as a Target's read of the values gives it. */
const refusedAction = z.object({ action: z.string() });

/** The action a Target's refusal to read the values names (`listSecrets` on a Container App), or null when it names none. */
function actionRefused(error: AzineError): string | null {
  return refusedAction.safeParse(error.details).data?.action ?? null;
}

/** How a change reached the App: a new revision, a restart of the one serving, or nothing sent. */
export type EnvApplied = EnvChangeSummary & { applied: "revision" | "restart" | "nothing"; revision: string | null };

type ApplyDeps = Pick<EngineDeps, "clock" | "fetch" | "logger">;

/**
 * The App's env as Azure has it, read with its values (a login refused
 * them, as `listSecrets` on a Container App, is PERMISSION_DENIED). An App
 * that doesn't exist is NOT_DEPLOYED.
 */
export async function readDeployedEnv(arm: ArmClient, app: DeployedApp): Promise<AzureEnv> {
  return (await readWithoutValues(arm, app)).values();
}

/** The names of the keys the App has in Azure, read without their values where the Target can; none when the App isn't there. */
export async function readDeployedNames(arm: ArmClient, app: DeployedApp): Promise<string[]> {
  return (await targetOfApp(app).env.read(arm, app))?.names ?? [];
}

/**
 * The App's env with its values, read for a pull, which writes nothing to
 * Azure: a login refused `listSecrets` is PERMISSION_DENIED saying the
 * values are what it can't read.
 */
export async function readDeployedValues(arm: ArmClient, app: DeployedApp): Promise<AzureEnv> {
  return readDeployedEnv(arm, app).catch((error: Error) => {
    if (!(error instanceof AzineError) || error.code !== "PERMISSION_DENIED") throw error;

    // The refusal's next step and details (the action, the scope) hold as they are.
    const extra: ErrorExtra = { cause: error };

    if (error.details !== undefined) extra.details = error.details;

    // The right the Target's read names (listSecrets on a Container App).
    const action = actionRefused(error) ?? "the right to read them";

    throw rebuilt(error, "PERMISSION_DENIED", `This login can't read the values of ${app.name}'s env: reading them needs ${action}; nothing was written`, extra);
  });
}

/**
 * The App's env without values; NOT_DEPLOYED when it doesn't exist, or
 * when its create failed before it ever ran: deploy treats such an App as
 * not there, and Azure refuses to read its values.
 */
async function readWithoutValues(arm: ArmClient, app: DeployedApp): Promise<EnvRead> {
  const target = targetOfApp(app);
  const read = await target.env.read(arm, app);

  if (read === null) {
    throw new AzineError("NOT_DEPLOYED", `The ${target.resource} ${app.name} doesn't exist yet: there is no env to change until the App is deployed`, { details: { app: appObject(app.app, app.id) } });
  }

  return read;
}

/**
 * The App's keys as `env list` shows them, whether the login could read
 * the secret values that say who wrote them, and the action reading them
 * needs as the Target's refusal names it (null when read, or unnamed).
 */
export type EnvListing = { keys: EnvListed[]; secretsReadable: boolean; valuesAction: string | null };

/**
 * The App's keys as the Azure env view shows them, and its env with the
 * values (null when the login can't read them: the view is then names
 * only, read-only, and `valuesAction` is the action the Target's refusal
 * named, null when it named none).
 */
export type EnvView = { keys: EnvListed[]; azure: AzureEnv | null; valuesAction: string | null };

/**
 * `env list` and the Azure env view: every key with when and by whom
 * azine wrote it. A login refused `listSecrets` (a Reader) still gets the
 * names, from the Target's read without values, with nothing known about
 * who wrote them: reading writes nothing, so it needs no values to send back.
 */
export async function readDeployedView(arm: ArmClient, app: DeployedApp): Promise<EnvView> {
  const read = await readWithoutValues(arm, app);

  const got = await read.values().then(
    (azure) => ({ azure, action: null }),
    (error: Error) => {
      if (error instanceof AzineError && error.code === "PERMISSION_DENIED") return { azure: null, action: actionRefused(error) };

      throw error;
    },
  );

  if (got.azure === null) return { keys: envNamesListing(read.names), azure: null, valuesAction: got.action };

  return { keys: await envListing(got.azure), azure: got.azure, valuesAction: null };
}

/** `env list`: the view's keys, never a value. */
export async function readDeployedListing(arm: ArmClient, app: DeployedApp): Promise<EnvListing> {
  const { keys, azure, valuesAction } = await readDeployedView(arm, app);

  return { keys, secretsReadable: azure !== null, valuesAction };
}

/**
 * Sends `change` in one PUT and waits until the App runs it: a template
 * change until its new revision is the latest ready one and the URL
 * answers (an App with a public one), as a deploy waits; a secret-only change until every replica of
 * the restarted revision was made after the restart and runs.
 */
export async function writeEnvChange(arm: ArmClient, deps: ApplyDeps, cloud: CloudProfile, app: DeployedApp, azure: AzureEnv, change: EnvChange): Promise<EnvApplied> {
  const summary = { add: change.add, change: change.change, remove: change.remove };

  const target = targetOfApp(app);

  await target.env.write(arm, deps, app, change.body);

  if (!change.templateChanged) return { ...summary, applied: "restart", revision: await target.env.restart(arm, deps, cloud, app) };

  const { revision, fqdn, internal } = await target.waitHealthy(arm, deps, cloud, app, { firstDeploy: false });

  // An App only its Environment's other Apps reach can't be asked from here.
  if (fqdn !== null && internal !== true) await target.urlAnswers(deps, cloud, fqdn, { revision, previousImage: azure.image });

  return { ...summary, applied: "revision", revision };
}
