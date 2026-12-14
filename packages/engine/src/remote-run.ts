// A build in Azure once its source is packed: the ACR Tasks calls on the
// registry the deploy pushes to, with nothing but the ARM client and fetch,
// so the dashboard runs and follows a build in Azure as the CLI does.
// Uploading the packed source, scheduling an encoded task by the registry's
// resource ID, following the run to its end with its log read live, and
// cancelling a run nobody follows any more. Packing the source reads a
// machine's files and stays with the host (the CLI's build/remote.ts). This
// shape was seen to work on Azure.
import { z } from "zod";

import { ArmClient } from "./arm/client.ts";
import { registry } from "./arm/resources.ts";
import { apiVersions } from "./api-versions.ts";
import { isAbacRegistry } from "./registry-access.ts";
import { AzineError } from "./errors.ts";
import { plain } from "./plain.ts";
import { remoteBuildRefusal, tasksActions } from "./remote-build.ts";

import type { ArmDeps } from "./arm/client.ts";
import type { CloudProfile } from "./cloud.ts";
import type { LogFields } from "./deps.ts";

/**
 * The Tasks API's version: the one `az acr` was seen to call
 * (`runs/<id>/listLogSasUrl?api-version=2019-06-01-preview`). The paths
 * are az 2.91.0's (azure-mgmt-containerregistrytasks `_operations.py`,
 * read 2026-11-16).
 */
const tasksApiVersion = "2019-06-01-preview";

/**
 * How long a quick run may go before it ends `Timeout`: the request's
 * `timeout`, which azine leaves out, so ACR Tasks' default of 3600 s
 * (Learn, "Registries - Schedule Run", EncodedTaskRunRequest `timeout`:
 * default 3600, 300 to 28800, read 2026-11-18).
 */
const runTimeoutSeconds = 3600;

/** The blob service version the upload and the log reads name: 2019-12-12 and later take a single Put Blob up to 5,000 MiB (Learn, "Put Blob", updated 2026-03-26). */
const blobVersion = "2020-04-08";

/** How often the run's status is read while it goes on. */
const pollMs = 3_000;

/** How often the run's log is read while it goes on. */
const logPollMs = 2_000;

/** How long before its `se=` expiry a log link is renewed. */
const renewBeforeMs = 60_000;

/** How long a log link is used when its expiry can't be read: a minute short of the about 15 minutes observed. */
const linkFallbackMs = 14 * 60_000;

/** How long azine waits for Azure to take a run's cancel: inside the 10 s a cancelled driver gets before it is killed (the CLI's deploy-watch.ts). */
const cancelWaitMs = 8_000;

/** The log's closing line (observed: `Run ID: dt4 was successful after 2m0s`, `Run ID: dt7 failed after 44s. Error: …`). */
const closingLine = /^Run ID: \S+ (was successful|failed)/;

/** A run's statuses: the SDK's `RunStatus` (az 2.91.0, azure-mgmt-containerregistrytasks `RunStatus`, read 2026-11-16). */
const runStatuses = ["Queued", "Started", "Running", "Succeeded", "Failed", "Canceled", "Error", "Timeout"] as const;

export type RunStatus = (typeof runStatuses)[number];

/** `listBuildSourceUploadUrl`'s answer (az 2.91.0, `SourceUploadDefinition`: `uploadUrl`, `relativePath`). */
const sourceUpload = z.object({ uploadUrl: z.string(), relativePath: z.string() });

/**
 * A run as `scheduleRun` and `runs/<id>` answer it: a resource whose
 * `properties` hold `runId` and `status` (az 2.91.0, `Run`/`RunProperties`;
 * observed: `status`, `runErrorMessage`). A status azine
 * doesn't know reads as `Running`: the run goes on being followed, as it
 * would be while it runs.
 */
const run = z.object({ properties: z.object({ runId: z.string(), status: z.enum(runStatuses).catch("Running").nullish(), runErrorMessage: z.string().nullish() }) });

/** `runs/<id>/listLogSasUrl`'s answer (observed: `{"logLink": "https://…blob.core.windows.net/…/rawtext.log?…"}`). */
const logLink = z.object({ logLink: z.string().nullish() });

/** The statuses a run ends with. */
const ended: ReadonlySet<RunStatus> = new Set(["Succeeded", "Failed", "Canceled", "Error", "Timeout"]);

/** What the Tasks calls run with: the ARM client's deps, the cloud, and the signal that stops following (a cancelled deploy). */
export type RemoteRunContext = { deps: ArmDeps; cloud: CloudProfile; signal: AbortSignal };

/** Where the packed source goes: the blob URL to put it to, and the path the run names as its source. */
export type SourceUpload = z.infer<typeof sourceUpload>;

/** A run Azure queued, with the status `scheduleRun` gave it. */
export type ScheduledRun = { runId: string; status: RunStatus };

/** How a run ended, with Azure's `runErrorMessage`. */
export type RunEnd = { status: RunStatus; message: string | null };

/** What following a run tells its caller: each log line (control characters taken out), and once the run left the queue. */
export type RunWatcher = { line(text: string): void; started(): void };


/**
 * A Tasks call on the registry `registryId`, Azure's refusal of it as
 * azine's own: `TasksOperationsNotAllowed` is
 * REMOTE_BUILD_UNSUPPORTED, missing rights REMOTE_BUILD_FORBIDDEN naming
 * `action` when Azure names none. Never a build on this machine instead.
 */
function tasksCall<T>(registryId: string, action: string, call: () => Promise<T>): Promise<T> {
  return call().catch((error: Error) => {
    throw remoteBuildRefusal(error, registryId, action);
  });
}

/** Text as base64 of its UTF-8 bytes, with web-platform APIs only. */
function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";

  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));

  return btoa(binary);
}

/** Asks the registry where a build's packed source goes (`listBuildSourceUploadUrl`). */
export function sourceUploadUrl(context: RemoteRunContext, registryId: string): Promise<SourceUpload> {
  const arm = new ArmClient(context.deps, context.cloud, { signal: context.signal });

  return tasksCall(registryId, tasksActions.upload, () => arm.post(`${registryId}/listBuildSourceUploadUrl`, tasksApiVersion, null, sourceUpload));
}

/**
 * Uploads the packed source to the blob `url` names, as one `Put Blob`
 * (Learn, "Put Blob", updated 2026-03-26: `x-ms-blob-type: BlockBlob`,
 * `201 Created`; az 2.91.0 uploads it as a block blob too).
 */
export async function uploadSource(context: RemoteRunContext, url: string, source: Blob): Promise<void> {
  const host = new URL(url).host;

  const answer = await context.deps
    .fetch(new Request(url, { method: "PUT", headers: { "x-ms-blob-type": "BlockBlob", "x-ms-version": blobVersion, "content-type": "application/octet-stream" }, body: source, signal: context.signal }))
    .catch((cause: Error) => {
      context.signal.throwIfAborted();

      throw new AzineError("NETWORK_UNREACHABLE", `Could not upload the source to ${host}: ${cause.message}`, { details: { host }, cause });
    });

  await answer.body?.cancel();

  if (answer.status !== 201) throw new AzineError("AZURE_OPERATION_FAILED", `Uploading the source to ${host} answered HTTP ${answer.status}`, { retryable: true, details: { host, status: answer.status } });
}

/** A run's task: its YAML, the values it reads (each env value a secret), and the uploaded source's relative path. */
export type RunTask = { yaml: string; values: { name: string; value: string; isSecret: boolean }[]; sourceLocation: string };

/**
 * Schedules the task as a quick run in the registry, by its resource ID
 * (never by name: that needs subscription-wide reads). An
 * encoded task (az 2.91.0, `acr/run.py`, `EncodedTaskRunRequest`): the YAML
 * base64-encoded, the values as given, linux/amd64. Not stopped by the
 * context's signal once sent: a run Azure queues can be cancelled only
 * once its ID is known, so the caller checks the signal after. In a
 * registry in ABAC mode the run pushes as the caller
 * (`credentials.sourceRegistry.identity: "[caller]"`), whose repository
 * role the deploy gave; in a classic one the field would break the push.
 */
export async function scheduleRemoteRun(context: RemoteRunContext, registryId: string, task: RunTask): Promise<ScheduledRun> {
  const abac = isAbacRegistry(await new ArmClient(context.deps, context.cloud, { signal: context.signal }).get(registryId, apiVersions.registry, registry));

  const request = {
    type: "EncodedTaskRunRequest",
    encodedTaskContent: base64(task.yaml),
    values: task.values,
    sourceLocation: task.sourceLocation,
    platform: { os: "Linux", architecture: "amd64" },
    ...(abac && { credentials: { sourceRegistry: { identity: "[caller]" } } }),
  };

  context.signal.throwIfAborted();

  const scheduled = await tasksCall(registryId, tasksActions.schedule, () => new ArmClient(context.deps, context.cloud).post(`${registryId}/scheduleRun`, tasksApiVersion, request, run));

  return { runId: scheduled.properties.runId, status: scheduled.properties.status ?? "Queued" };
}

/** A log link and when azine asks for the next one. */
type LogLink = { url: string; renewAt: number; afterRefusal: boolean };

/**
 * When to ask for a new log link: a minute before its `se=` expiry
 * (observed: the SAS expires about 15 minutes after it is issued, `se=` 15
 * minutes after issue), or 14 minutes after it was given when its expiry
 * can't be read.
 */
function renewalOf(url: string, now: number): number {
  const expiry = Date.parse(new URL(url).searchParams.get("se") ?? "");

  return Number.isNaN(expiry) ? now + linkFallbackMs : expiry - renewBeforeMs;
}

/**
 * Follows the run `runId` from its status `first` to its end: its log
 * read with range reads every 2 s, every line to the log as
 * `build.output` and to `watch`; its status read every 3 s. Once it ended, the log is read to its closing line (`Run ID:
 * … was successful` / `failed`), or until two reads find
 * nothing new. Throws when the context's signal aborts.
 */
export async function followRemoteRun(context: RemoteRunContext, registryId: string, runId: string, first: RunStatus, watch: RunWatcher): Promise<RunEnd> {
  const { deps, signal } = context;
  const arm = new ArmClient(deps, context.cloud, { signal });
  const path = `${registryId}/runs/${runId}`;
  const decoder = new TextDecoder();
  let status = first;
  let message: string | null = null;
  let statusAt = deps.clock.now();
  let link: LogLink | null = null;
  let offset = 0;
  let partial = "";
  let closed = false;
  let emptyAfterEnd = 0;

  if (first !== "Queued") watch.started();

  const newLink = async (afterRefusal: boolean): Promise<LogLink | null> => {
    const url = (await tasksCall(registryId, tasksActions.log, () => arm.post(`${path}/listLogSasUrl`, tasksApiVersion, null, logLink))).logLink;

    return url === null || url === undefined ? null : { url, renewAt: renewalOf(url, deps.clock.now()), afterRefusal };
  };

  const take = (text: string) => {
    const line = plain(text.replace(/\r$/, ""));

    if (line.trim() === "") return;

    deps.logger.log("info", "build.output", { line });
    watch.line(line);

    if (closingLine.test(line)) closed = true;
  };

  /** One range read: true when it brought new bytes. */
  const read = async (): Promise<boolean> => {
    if (link === null || deps.clock.now() >= link.renewAt) link = await newLink(false);

    if (link === null) return false;

    const answer = await deps.fetch(new Request(link.url, { headers: { range: `bytes=${offset}-`, "x-ms-version": blobVersion }, signal })).catch(() => null);

    if (answer === null) return false;

    // 403: the link is no longer good; one new link, then the next read.
    if (answer.status === 403) {
      await answer.body?.cancel();

      if (!link.afterRefusal) link = await newLink(true);

      return false;
    }

    // 404: no log blob yet (the run still queued); 416: nothing past `offset` (Learn, "Specifying the range header for Blob service operations": an unsatisfiable range answers 416).
    if (answer.status !== 200 && answer.status !== 206) {
      await answer.body?.cancel();

      return false;
    }

    const bytes = new Uint8Array(await answer.arrayBuffer());
    // A 200 is the whole blob, from its start (a server that ignores the range); a 206 starts at `offset`.
    const fresh = answer.status === 200 ? bytes.subarray(offset) : bytes;

    if (fresh.length === 0) return false;

    offset += fresh.length;
    link.afterRefusal = false;

    const text = partial + decoder.decode(fresh, { stream: true });
    const lines = text.split("\n");

    // The last line waits for its line feed.
    partial = lines.pop() ?? "";

    for (const line of lines) take(line);

    return true;
  };

  while (true) {
    signal.throwIfAborted();

    const fresh = await read();

    if (ended.has(status)) {
      emptyAfterEnd = fresh ? 0 : emptyAfterEnd + 1;

      if (closed || emptyAfterEnd >= 2) break;
    } else if (deps.clock.now() - statusAt >= pollMs) {
      const found = await tasksCall(registryId, tasksActions.read, () => arm.get(path, tasksApiVersion, run));

      if (found === null) throw new AzineError("AZURE_OPERATION_FAILED", `The build in Azure is gone: ${runId}`);

      status = found.properties.status ?? status;
      message = found.properties.runErrorMessage ?? message;
      statusAt = deps.clock.now();

      if (status !== "Queued") watch.started();

      // Ended: the rest of the log is read at once.
      if (ended.has(status)) continue;
    }

    await deps.clock.sleep(logPollMs);
  }

  if (partial.trim() !== "") take(partial);

  return { status, message };
}

/**
 * Cancels a run nobody follows any more: `POST …/runs/<id>/cancel` (az
 * 2.91.0, azure-mgmt-containerregistrytasks `runs.cancel`: no body, `200`
 * with none back, read 2026-11-16). One try, given at most 8 s, whatever
 * stopped the following (a cancelled deploy's own signal no longer stops
 * it). Logs `build.cancelled`, or `build.cancel-failed` with why and, for
 * azine's own errors, their code: REMOTE_BUILD_FORBIDDEN is a login without
 * the cancel right, which the build row names. It never
 * throws, so the caller ends as it was going to.
 */
export async function cancelRemoteRun(context: Omit<RemoteRunContext, "signal">, registryId: string, runId: string): Promise<void> {
  const arm = new ArmClient(context.deps, context.cloud, { maxAttempts: 1, signal: AbortSignal.timeout(cancelWaitMs) });

  try {
    await tasksCall(registryId, tasksActions.cancel, () => arm.post(`${registryId}/runs/${runId}/cancel`, tasksApiVersion, null, z.unknown()));
    context.deps.logger.log("info", "build.cancelled", { runId });
  } catch (error) {
    const fields: LogFields = { runId, message: error instanceof Error ? error.message : String(error) };

    if (error instanceof AzineError) fields.code = error.code;

    context.deps.logger.log("warn", "build.cancel-failed", fields);
  }
}

/**
 * A run that ended `Timeout`: ACR Tasks stopped it at its time limit.
 * `BUILD_FAILED`, not retryable: the same build runs as long again.
 * `logTail` is the log's last lines.
 */
export function runTimedOut(runId: string, logTail: string[]): AzineError {
  return new AzineError("BUILD_FAILED", `The build in Azure, run ${runId}, ran past ACR Tasks' time limit of ${runTimeoutSeconds / 60} minutes`, {
    next: { kind: "build-timeout" },
    details: { runId, status: "Timeout", logTail },
  });
}

/**
 * A run that ended `Canceled` or `Error` without azine cancelling it
 * (`AZURE_OPERATION_FAILED` with the run's status). `Canceled`: someone
 * or something else stopped it, so a retry isn't azine's to make;
 * `Error`: Azure couldn't run it, which passes. Any other status reads as `Error`.
 */
export function runEndedElsewhere(runId: string, end: RunEnd): AzineError {
  const { status, message } = end;

  if (status === "Canceled") {
    return new AzineError("AZURE_OPERATION_FAILED", `The build in Azure, run ${runId}, was cancelled outside azine`, {
      next: { kind: "build-cancelled" },
      details: { runId, status },
    });
  }

  return new AzineError("AZURE_OPERATION_FAILED", `The build in Azure, run ${runId}, ended ${status}${message === null ? "" : `: ${message}`}`, {
    next: { kind: "build-run-error" },
    retryable: true,
    details: { runId, status },
  });
}
