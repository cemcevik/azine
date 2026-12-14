import { printJson } from "./json-print.ts";
import { AzineError } from "@azine/engine";

import { homeRelative, isDeployId, logFileOf, notADeployId } from "./deploy-log.ts";
import { printCancelledDeploy } from "./deploy-screens.tsx";
import { readDeploy, runningDeploy, stoppedStep } from "./deploy-state.ts";
import { cancelDeploy } from "./deploy-watch.ts";
import { readLink } from "./link.ts";

import type { Invocation } from "./cli.ts";
import type { DeployState, DeploySummary } from "./deploy-state.ts";

/** What `azine cancel --json` prints: the deploy it looked at (none when the Project has none running), its state after, and whether it stopped it. */
type CancelOutput = { deployId: string | null; state: DeployState | null; cancelled: boolean; log?: string };

/**
 * `azine cancel [deployId]`: stops a running deploy's driver (default:
 * this Project's running deploy). The Azure call in flight finishes on its
 * own and what exists is kept, so the next deploy reuses it. A deploy that
 * isn't running is left as it is.
 */
export async function cancel(invocation: Invocation): Promise<void> {
  const { io } = invocation;
  const [given] = invocation.positionals;

  if (given !== undefined && !isDeployId(given)) throw notADeployId(given);

  const found = given === undefined ? await projectsRunning(invocation) : await readDeploy(io, given);

  if (found === null && given !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `No deploy ${given} on this machine`, { hint: "run azine status in the Project's folder for its deploys on this machine" });
  }

  if (found === null) {
    report(invocation, { deployId: null, state: null, cancelled: false }, "No deploy of this Project is running on this machine.");

    return;
  }

  const logFile = logFileOf(io.configFolder, found.deployId);

  if (found.state !== "running") {
    report(invocation, { deployId: found.deployId, state: found.state, cancelled: false, log: logFile }, `Deploy ${found.deployId} isn't running: it ${ended(found.state)}.`);

    return;
  }

  const ending = await cancelDeploy(io, found.deployId);
  const after = (await readDeploy(io, found.deployId)) ?? found;
  const output: CancelOutput = { deployId: found.deployId, state: after.state, cancelled: ending.kind === "cancelled", log: logFile };

  if (invocation.json) {
    printJson(io, "cancel", output);

    return;
  }

  if (ending.kind !== "cancelled") {
    io.stdout(`Deploy ${found.deployId} ended before the cancel: it ${ended(after.state)}.\n`);

    return;
  }

  const next = after.operation === "destroy" ? "What it deleted is gone and the rest is kept; azine destroy carries on from there." : "What azine made so far is kept, and the next azine deploy reuses it.";

  printCancelledDeploy(io, { operation: after.operation, step: stoppedStep(after), log: homeRelative(logFile, io.env), next });
}

/** The Project's running deploy, by the folder's azine.json. */
async function projectsRunning(invocation: Invocation): Promise<DeploySummary | null> {
  const link = await readLink(invocation.io.cwd, invocation.io);

  if (link === null) throw new AzineError("NOT_LINKED", "No azine.json in this folder, and no deployId given");

  return runningDeploy(invocation.io, link.projectId);
}

/** How a deploy ended, as the end of "it …". */
function ended(state: DeployState): string {
  return state === "succeeded" || state === "failed" ? state : `was ${state}`;
}

/** A cancel that stopped nothing: the JSON, or one plain line. */
function report(invocation: Invocation, output: CancelOutput, line: string): void {
  if (invocation.json) printJson(invocation.io, "cancel", output);
  else invocation.io.stdout(`${line}\n`);
}
