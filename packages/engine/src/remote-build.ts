// Azure's refusals of a build in Azure as azine's own errors: a
// subscription whose offer doesn't run ACR Tasks is
// REMOTE_BUILD_UNSUPPORTED, a login without the Tasks actions on the
// registry REMOTE_BUILD_FORBIDDEN. Both are found
// before any write where Azure says so up front (the subscription's offer,
// the login's rights), and mapped from the Tasks calls' own refusals
// otherwise. Never a fallback to a build on this machine.
import { z } from "zod";

import { AzineError } from "./errors.ts";
import { registryName } from "./names.ts";

import type { ErrorDetails } from "./errors.ts";
import type { Needed } from "./rights.ts";

/**
 * What a build in Azure does on the registry it runs in, each an action
 * of the built-in role Container Registry Tasks Contributor: upload the
 * source, schedule the run, read it, read its log, cancel it. AcrPush
 * grants none of them.
 */
export const tasksActions = {
  upload: "Microsoft.ContainerRegistry/registries/listBuildSourceUploadUrl/action",
  schedule: "Microsoft.ContainerRegistry/registries/scheduleRun/action",
  read: "Microsoft.ContainerRegistry/registries/runs/read",
  log: "Microsoft.ContainerRegistry/registries/runs/listLogSasUrl/action",
  cancel: "Microsoft.ContainerRegistry/registries/runs/cancel/action",
} as const;

/** Every one of `tasksActions`, in the order a build calls them. */
export const remoteBuildActions = [tasksActions.upload, tasksActions.schedule, tasksActions.read, tasksActions.log, tasksActions.cancel] as const;

/** The built-in role that grants every one of `remoteBuildActions`. */
const tasksRole = "Container Registry Tasks Contributor";

/**
 * The subscription offers that refuse every ACR Tasks run, by their
 * `subscriptionPolicies.quotaId`: Azure for Students
 * (`AzureForStudents_2018-01-01`, read 2026-11-16; its refusal
 * `TasksOperationsNotAllowed` observed 2026-10-30). Pay-as-you-go
 * (`PayAsYouGo_2014-09-01`) runs them (observed). Any other offer azine
 * doesn't know goes ahead, and Azure's refusal at `scheduleRun` says.
 */
const tasksRefusingOffers = new Map([["azureforstudents_2018-01-01", "Azure for Students"]]);

/** A subscription as `GET /subscriptions/<id>` answers it, with the offer it is on (`subscriptionPolicies.quotaId`; Learn, "Subscriptions - Get", 2022-12-01). */
export const subscriptionOffer = z.object({
  subscriptionId: z.string(),
  displayName: z.string().nullish(),
  subscriptionPolicies: z.object({ quotaId: z.string().nullish() }).nullish(),
});

export type SubscriptionOffer = z.infer<typeof subscriptionOffer>;

/** The offer's name when the subscription's `quotaId` is one azine knows refuses every ACR Tasks run (`Azure for Students`); null for any other, or none. */
export function tasksRefusingOffer(quotaId: string | null | undefined): string | null {
  if (quotaId === null || quotaId === undefined) return null;

  return tasksRefusingOffers.get(quotaId.toLowerCase()) ?? null;
}

/**
 * Refuses a build in Azure, before any write, on a subscription whose
 * offer refuses ACR Tasks, so a student's one Environment isn't spent on
 * a deploy that can't build. A subscription azine couldn't read (null)
 * goes ahead.
 */
export function refuseTasksOffer(found: SubscriptionOffer | null): void {
  const quotaId = found?.subscriptionPolicies?.quotaId;
  const offer = tasksRefusingOffer(quotaId);

  if (found === null || quotaId === null || quotaId === undefined || offer === null) return;

  const named = found.displayName === null || found.displayName === undefined ? found.subscriptionId : found.displayName;

  throw new AzineError("REMOTE_BUILD_UNSUPPORTED", `Subscription ${named} is on the ${offer} offer, where Azure runs no ACR Tasks, so the image can't be built in Azure; nothing was changed`, {
    next: { kind: "remote-build-unsupported" },
    details: { subscription: found.subscriptionId, quotaId },
  });
}

/**
 * REMOTE_BUILD_FORBIDDEN: the login lacks `action` on the registry a build
 * in Azure runs in. `before`: found by the rights check before any write
 * (`missing` every Tasks action it lacks there, `needed` every right it
 * lacks, as PERMISSION_DENIED's `needed[]`); otherwise Azure refused the
 * call itself.
 */
export function remoteBuildForbidden(registryId: string, action: string, extra: { before: boolean; missing?: string[]; needed?: Needed[]; azure?: ErrorDetails }): AzineError {
  const name = registryName(registryId);
  const details: ErrorDetails = { registry: name, action, scope: registryId };

  if (extra.missing !== undefined) details.missing = extra.missing;

  if (extra.needed !== undefined) details.needed = extra.needed;

  return new AzineError("REMOTE_BUILD_FORBIDDEN", `This login can't do ${action} on registry ${name}, which a build in Azure needs${extra.before ? "; nothing was changed" : ""}`, {
    next: { kind: "remote-build-forbidden", registry: name, role: tasksRole },
    details: { ...details, ...extra.azure },
  });
}

/** The action Azure's `AuthorizationFailed` message names (`… does not have authorization to perform action '<action>' over scope …`), or null. */
function refusedAction(message: string): string | null {
  return /perform action '([^']+)'/i.exec(message)?.[1] ?? null;
}

/**
 * Azure's refusal of a Tasks call on the registry, as azine's own error:
 * `TasksOperationsNotAllowed` (Azure for Students, at `scheduleRun` after
 * the upload, observed 2026-10-30) is REMOTE_BUILD_UNSUPPORTED, missing
 * rights (`AuthorizationFailed`, HTTP 403) are
 * REMOTE_BUILD_FORBIDDEN naming the action Azure named, else `action`, the
 * one the call needs. Anything else stays as it was.
 */
export function remoteBuildRefusal(error: Error, registryId: string, action: string): Error {
  if (!(error instanceof AzineError)) return error;

  // Azure's own code and the HTTP status, as the ARM client gave them.
  const azure: ErrorDetails = Object.fromEntries(Object.entries(error.details ?? {}).filter(([key]) => key === "azureCode" || key === "status"));

  if (error.details?.azureCode === "TasksOperationsNotAllowed") {
    const subscription = /^\/subscriptions\/([^/]+)/i.exec(registryId)?.[1] ?? "";

    return new AzineError("REMOTE_BUILD_UNSUPPORTED", `Subscription ${subscription} doesn't allow ACR Tasks, so the image can't be built in Azure: ${error.message}`, {
      next: { kind: "remote-build-unsupported" },
      details: { subscription, registry: registryName(registryId), ...azure },
      cause: error,
    });
  }

  if (error.code !== "PERMISSION_DENIED") return error;

  return remoteBuildForbidden(registryId, refusedAction(error.message) ?? action, { before: false, azure });
}
