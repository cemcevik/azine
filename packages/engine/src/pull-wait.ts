// The two refusals of a first write Azure lifts by itself in minutes, for
// every resource that pulls an image from the Project's registry with an
// identity: a Container App (container-apps.ts) and a Container Apps Job
// (container-apps-job.ts). Azure can't yet look up a new registry's name,
// or can't yet pull with the AcrPull this apply gave the identity. One
// place for both, so the deadlines, the matching and the messages stay one.

import { z } from "zod";

import { nameOf } from "./arm/resources.ts";
import { AzineError } from "./errors.ts";

import type { EngineDeps, Logger } from "./deps.ts";

/** How long a write whose image Azure can't look up yet is sent again: a new registry's name takes minutes to resolve inside Azure. A build in Azure in a registry this deploy made is run again for as long (packages/cli/src/build/remote.ts). */
export const registryLookupMs = 3 * 60_000;
export const registryLookupRetryMs = 10_000;

/**
 * How long a write Azure can't pull for with the identity's AcrPull is sent
 * again: a role assignment "can take up to 10 minutes" to take effect (Learn,
 * "Troubleshoot Azure RBAC", Symptom - Role assignment changes are not being
 * detected; ms.date 2026-10-19, read 2026-11-16). Real Azure refused a first
 * deploy's App this way two of four times on 2026-11-16, about 3 min after
 * the AcrPull PUT, and a first deploy's Job on 2026-11-23. Sent again every
 * 10 s, as for the registry's name: each refused App write itself takes about
 * 25 s on real Azure (observed 2026-11-16).
 */
const acrPullTakesEffectMs = 10 * 60_000;
const acrPullRetryMs = 10_000;

/** What the write pulls: the resource's name, its progress step, the identity it pulls with, the registry it pulls from and the image it names there. */
export type Pull = { name: string; step: string; identityId: string; loginServer: string; image: string };

/**
 * When the identity got its pull right, as far as a wait for it to take
 * effect goes: `pullJustGranted` when this apply gave it; `grantedAt` reads
 * when it was given (ms since the epoch, null when unknown), asked only once
 * Azure refuses a pull, whoever gave it: the wait's deadline runs from it.
 */
export type PullGrant = { pullJustGranted: boolean; grantedAt?: () => Promise<number | null> };

/**
 * Runs `send` (one write) until Azure takes it. One Azure refuses because it
 * can't yet look up the registry's name (`no such host`: a Container App's on
 * a first deploy two minutes after the registry was made, seen 2026-11-03; a
 * Job's, 2026-11-23) is sent again every 10 s for 3 min from the first send,
 * then is a retryable AZURE_OPERATION_FAILED. So is one Azure refuses because
 * it can't pull with the identity's AcrPull (or Repository Reader on a
 * registry in ABAC mode), which hasn't taken effect yet, until 10 min after
 * that pull right was given (`pullRightDeadline`), but only when it is new:
 * this apply granted it (`pullJustGranted`), or it was granted less than 10
 * min before the first send (`grantedAt`): a deploy stopped for a private
 * endpoint's approval gave it, and the rerun after the approval writes the
 * App minutes later (observed 2026-12-01: the App's operation refused the
 * pull 4 min 14 s after the first deploy's grant). The lag runs from the
 * grant, so the deadline does too: a grant 9 min old is waited on for about a
 * minute, not 10 more; the write is sent at least once more however late. An
 * identity that lost its pull right some other way gets Azure's refusal at
 * once. A Container App's refusal comes as its operation's failure, a Job's
 * as its PUT's 400 `InvalidParameterValueInContainerTemplate`; both say it in
 * the same words, one wording per registry mode (`pullNotYetAllowed`). Each
 * wait is logged as `pull.waiting` (the step, what it waits for, when it
 * tries next) and each new try as `pull.trying` (`pullWaitEvent`), for the
 * progress row.
 */
export async function sendUntilPullable(deps: Pick<EngineDeps, "clock" | "logger">, pull: Pull, granted: PullGrant, send: () => Promise<void>): Promise<void> {
  const started = deps.clock.now();
  // When a wait for the pull right gives up, read at the first pull refusal: null when the pull right isn't new, so it isn't waited for.
  let pullUntil: number | null | undefined;
  let pullWaited = false;

  for (;;) {
    const refusal = await send().then(
      () => null,
      (error: Error) => error,
    );

    if (refusal === null) return;

    if (pullNotYetAllowed(refusal, pull)) {
      if (pullUntil === undefined) pullUntil = await pullRightDeadline(granted, started, deps.clock.now());

      if (pullUntil !== null) {
        if (pullWaited && deps.clock.now() >= pullUntil) {
          const identity = nameOf(pull.identityId);

          throw new AzineError(
            "AZURE_OPERATION_FAILED",
            `Azure still can't pull ${pull.name}'s image from ${pull.loginServer} with the identity ${identity}, ${acrPullTakesEffectMs / 60_000} min after it was given its pull right (AcrPull, or Container Registry Repository Reader on a registry in ABAC mode): the right hasn't taken effect yet`,
            {
              next: { kind: "pull-right-settling" },
              retryable: true,
              details: { ...refusal.details, identity: pull.identityId, registry: pull.loginServer },
            },
          );
        }

        await waitToPull(deps, pull, "pull-right", acrPullRetryMs, refusal);
        pullWaited = true;
        continue;
      }
    }

    if (!registryNotYetKnown(refusal, pull.loginServer)) throw refusal;

    if (deps.clock.now() >= started + registryLookupMs) {
      throw new AzineError("AZURE_OPERATION_FAILED", `Azure still can't look up the registry ${pull.loginServer} after ${registryLookupMs / 60_000} min, so it can't pull ${pull.name}'s image: a new registry's name takes a while to resolve inside Azure`, {
        next: { kind: "pull-right-settling" },
        retryable: true,
        details: { ...refusal.details, registry: pull.loginServer },
      });
    }

    await waitToPull(deps, pull, "registry-name", registryLookupRetryMs, refusal);
  }
}

/**
 * When a wait for the pull right to take effect gives up: the time that
 * takes after the grant (its `createdOn`, no later than `now`, should the
 * machine's clock run behind Azure's). A grant this apply made whose time
 * can't be read counts from the first send, made after it. Null when the
 * pull right isn't new: an earlier deploy granted it that time or more
 * before `started`, or when is unknown.
 */
async function pullRightDeadline(granted: PullGrant, started: number, now: number): Promise<number | null> {
  const read = granted.grantedAt === undefined ? null : await granted.grantedAt();

  if (read === null) return granted.pullJustGranted ? started + acrPullTakesEffectMs : null;

  const at = Math.min(read, now);

  return granted.pullJustGranted || started - at < acrPullTakesEffectMs ? at + acrPullTakesEffectMs : null;
}

/**
 * The log entries of a wait to pull (`sendUntilPullable`), one schema for the
 * engine that writes them and for every reader, as the CLI's progress row.
 * `pull.waiting` as a wait starts: the progress step, the App, what it waits
 * for (`cause`: the identity's pull right to take effect, or the registry's
 * name to resolve inside Azure), when it tries next and Azure's refusal;
 * `pull.trying` as the write is sent again.
 */
export const pullWaitEvent = z.discriminatedUnion("event", [
  z.object({ event: z.literal("pull.waiting"), step: z.string(), app: z.string(), cause: z.enum(["pull-right", "registry-name"]), retryAt: z.string(), message: z.string() }),
  z.object({ event: z.literal("pull.trying"), step: z.string(), app: z.string() }),
]);

/** A log entry of a wait to pull (`pullWaitEvent`). */
export type PullWaitEvent = z.infer<typeof pullWaitEvent>;

/** What a write waits for before it is sent again. */
type PullWaitCause = Extract<PullWaitEvent, { event: "pull.waiting" }>["cause"];

/** Logs the wait (`pull.waiting`), sleeps it, and logs the try that follows (`pull.trying`). */
async function waitToPull(deps: Pick<EngineDeps, "clock" | "logger">, pull: Pull, cause: PullWaitCause, waitMs: number, refusal: Error): Promise<void> {
  logPullWait(deps.logger, { event: "pull.waiting", step: pull.step, app: pull.name, cause, retryAt: new Date(deps.clock.now() + waitMs).toISOString(), message: refusal.message });
  await deps.clock.sleep(waitMs);
  logPullWait(deps.logger, { event: "pull.trying", step: pull.step, app: pull.name });
}

function logPullWait(logger: Logger, { event, ...fields }: PullWaitEvent): void {
  logger.log("info", event, fields);
}

/** Whether Azure refused the write because its own DNS doesn't know the registry's name yet. */
function registryNotYetKnown(error: Error, loginServer: string): error is AzineError {
  return error instanceof AzineError && registryLookupFailed(error.message, loginServer);
}

/**
 * Whether `text` says Azure's DNS doesn't know the registry's name yet:
 * `lookup <login server> … no such host`. A Container App's refusal says it
 * so, and a build in Azure's log when BuildKit's image can't be pulled from a
 * registry made minutes before (observed 2026-11-24: `#1 ERROR: Error
 * response from daemon: Get "https://<login server>/v2/": dial tcp: lookup
 * <login server> on 168.63.129.16:53: no such host`).
 */
export function registryLookupFailed(text: string, loginServer: string): boolean {
  return text.includes(`lookup ${loginServer}`) && /no such host/i.test(text);
}

/**
 * Whether Azure refused the write because it can't pull with this
 * identity from this registry, in either of its two wordings, compared
 * without case:
 * - a registry with AcrPull: `unable to pull image using Managed identity
 *   <identity ID> for registry <login server>` (observed 2026-11-16; a
 *   Job's, 2026-11-23). Azure writes the identity's ID with
 *   `resourcegroups` in lower case.
 * - a registry in ABAC mode, with Repository Reader: `Invalid value:
 *   "<login server>/<repository>:<tag>@sha256:…": GET https:: UNAUTHORIZED:
 *   authentication required, … [map[Action:pull Name:<repository>
 *   Type:repository]]`, for up to about 70 s after the grant, for some
 *   identities and not others (observed 2026-11-30). It names no
 *   identity, so it must name this write's image: the registry and the
 *   repository this apply pushed.
 */
function pullNotYetAllowed(error: Error, pull: Pick<Pull, "identityId" | "loginServer" | "image">): error is AzineError {
  if (!(error instanceof AzineError)) return false;

  const message = error.message.toLowerCase();
  const loginServer = pull.loginServer.toLowerCase();

  if (message.includes(`unable to pull image using managed identity ${pull.identityId.toLowerCase()} for registry ${loginServer}`)) return true;

  const repository = repositoryOf(pull.image.toLowerCase(), loginServer);

  return repository !== null && message.includes(`"${loginServer}/${repository}`) && message.includes("unauthorized") && message.includes(`action:pull name:${repository} `);
}

/** The repository an image reference in `loginServer` names (`<login server>/<repository>:<tag>[@sha256:…]`), or null for one in another registry. */
function repositoryOf(image: string, loginServer: string): string | null {
  if (!image.startsWith(`${loginServer}/`)) return null;

  return image.slice(loginServer.length + 1).split(/[:@]/)[0] || null;
}
