// A new Environment's PUT right after this deploy made its VNet: Container
// Apps can refuse it for a moment with `400
// ManagedEnvironmentInvalidNetworkConfiguration` "The environment network
// configuration is invalid: The subnet or its addressPrefix could not be
// found, or it has multiple addressPrefixes.", for a subnet written inline in
// the VNet's PUT with one prefix: Container Apps doesn't see yet what the
// network provider has just reported done. In eastus the PUT went 22 s after
// the VNet's create was polled done (observed 2026-11-24); the same PUT
// passed on other runs. No Learn page names this error or states a wait after
// a new subnet ("Configure virtual networks in Azure Container Apps
// environments", ms.date 2025-05-01, read 2026-11-24; a search of Learn for
// the code found nothing). How long it lasts is unknown: the PUT is sent
// again 30 s apart (`CloudProfile.retryWaitMs`) up to 5 times, 2 minutes in
// all, as a Function App's passing storage failure is. Only when this deploy
// made the VNet: a subnet that already existed gets Azure's refusal at
// once.

import { z } from "zod";

import { retryThroughRefusals } from "./deps.ts";
import { AzineError } from "./errors.ts";
import { spanOf } from "./plural.ts";

import type { CloudProfile } from "./cloud.ts";
import type { EngineDeps } from "./deps.ts";

/** How many times a new Environment's PUT is sent while Container Apps can't see the new VNet's subnet: 5, 30 s apart on Azure, 2 minutes in all. */
const subnetUnseenTries = 5;

const refusal = z.object({ azureCode: z.literal("ManagedEnvironmentInvalidNetworkConfiguration"), status: z.literal(400) });

/** Whether Azure refused the Environment's PUT because Container Apps can't find its subnet: the code, the 400 and the words Azure sent (observed 2026-11-24). */
function subnetNotSeenYet(error: Error): error is AzineError {
  return error instanceof AzineError && error.code === "AZURE_OPERATION_FAILED" && refusal.safeParse(error.details).success && /subnet or its addressPrefix could not be found/i.test(error.message);
}

/** The Environment the PUT makes: its progress step's ID and its name. */
type EnvironmentAt = { id: string; name: string };

/**
 * Runs `send` (the Environment's PUT), sending it again while Container Apps
 * can't see the subnet of the VNet this deploy just made (`vnetJustMade`):
 * each wait logged as `environment.waiting` (the try that comes next, of
 * how many, when, Azure's code and words) and each new try as
 * `environment.trying`, for the progress row. Azure took nothing it
 * refused, so a try again, or a rerun of the deploy, sends the same PUT.
 * The fifth refusal is a retryable AZURE_OPERATION_FAILED; any other
 * refusal, or this one for a VNet that already existed, is passed on as it is.
 */
export async function sendThroughUnseenSubnet(
  deps: Pick<EngineDeps, "clock" | "logger">,
  run: { cloud: CloudProfile; signal?: AbortSignal | undefined },
  environment: EnvironmentAt,
  vnetJustMade: boolean,
  send: () => Promise<void>,
): Promise<void> {
  const wait = run.cloud.retryWaitMs;

  await retryThroughRefusals(deps.clock, run.signal, {
    send: () =>
      send().then(
        () => ({ done: null }),
        (error: Error) => {
          if (!vnetJustMade || !subnetNotSeenYet(error)) throw error;

          return { refused: error };
        },
      ),
    waitFor: (refused, attempt) => {
      if (attempt >= subnetUnseenTries) {
        throw new AzineError(
          "AZURE_OPERATION_FAILED",
          `Azure couldn't make the Environment ${environment.name}: Container Apps couldn't see its new subnet for ${spanOf(wait * (attempt - 1))}. Nothing is half-made.`,
          { next: { kind: "run-again", operation: "deploy", later: true }, details: { ...refused.details, tries: attempt }, retryable: true, cause: refused },
        );
      }

      return wait;
    },
    waiting: (refused, next, retryAt) => {
      deps.logger.log("info", "environment.waiting", {
        step: environment.id,
        environment: environment.name,
        try: next,
        of: subnetUnseenTries,
        retryAt: new Date(retryAt).toISOString(),
        status: 400,
        azureCode: "ManagedEnvironmentInvalidNetworkConfiguration",
        message: refused.message,
      });
    },
    trying: (next) => deps.logger.log("info", "environment.trying", { step: environment.id, environment: environment.name, try: next }),
  });
}
