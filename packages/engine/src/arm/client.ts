import { z } from "zod";

import { AzineError, issuesText } from "../errors.ts";
import { backoff, networkReason, parseJson, retryAfter, send, waitToResend } from "../http/send.ts";
import { ConcurrencyLimit } from "./limit.ts";
import { decodedClaims, isPersonToken } from "../graph/client.ts";
import { policyRefusal } from "../policy-refusal.ts";
import { groupIdOf, nameOf } from "./resources.ts";

import type { CloudProfile } from "../cloud.ts";
import type { EngineDeps } from "../deps.ts";
import type { TelemetrySink } from "../telemetry.ts";
import type { ErrorCode, ErrorDetails } from "../errors.ts";
import type { Json, SendDeps, SentResponse, Service } from "../http/send.ts";

type Method = "GET" | "PUT" | "PATCH" | "POST" | "DELETE";

/** What the ARM client needs from the engine's injected dependencies. */
export type ArmDeps = SendDeps & Pick<EngineDeps, "telemetry">;

/** What an ARM client signs its requests with: its login (in `deps`) and cloud. */
type ArmReach = { deps: ArmDeps; cloud: CloudProfile };

/** The login as a role assignment it is given names it (`ArmClient.login`): its object ID and principal type. */
export type LoginPrincipal = { objectId: string; principalType: "User" | "ServicePrincipal" };

/** An ARM response with its body read, so it can be inspected more than once. */
type ArmResponse = SentResponse;

export type ArmClientOptions = {
  /** Requests in flight at once. */
  concurrency?: number;
  /** Tries per request, the first included, before a retryable answer reaches the caller as an error. */
  maxAttempts?: number;
  /** Wait between polls of a long-running operation when ARM sends no Retry-After. */
  pollIntervalMs?: number;
  /** How long one long-running operation is waited for before giving up; a new Environment can take 20+ min. */
  operationTimeoutMs?: number;
  /** Longest Retry-After waited out before a retry; ARM asking for longer reaches the caller as retryable at once. */
  maxRetryWaitMs?: number;
  /** Once aborted, the request in flight is dropped and no further one goes out, so polls left running stop; each throws the abort's reason. */
  signal?: AbortSignal;
};

/** Every code the ARM client raises, besides INTERNAL_ERROR for a bug; a command calling ARM declares a hint for each. */
export const armErrorCodes = [
  "AUTH_REQUIRED",
  "AUTH_FAILED",
  "SUBSCRIPTION_NOT_ACCESSIBLE",
  "NETWORK_UNREACHABLE",
  "PERMISSION_DENIED",
  "REGION_NOT_ALLOWED",
  "TAG_REQUIRED",
  "POLICY_DENIED",
  "QUOTA_EXCEEDED",
  "RESOURCE_GROUP_DELETING",
  "AZURE_OPERATION_FAILED",
] as const satisfies readonly ErrorCode[];

export type ArmErrorCode = (typeof armErrorCodes)[number];

/**
 * Codes only a write (a PUT) can bring: a policy or a quota
 * refuses what is being made or changed, and a resource group Azure is
 * deleting takes nothing new.
 */
export const armWriteOnlyCodes = ["REGION_NOT_ALLOWED", "TAG_REQUIRED", "POLICY_DENIED", "QUOTA_EXCEEDED", "RESOURCE_GROUP_DELETING"] as const satisfies readonly ArmErrorCode[];

export type ArmWriteOnlyCode = (typeof armWriteOnlyCodes)[number];

/** What a caller checks between the polls of its own operation, such as whether Azure can still finish it: throwing ends the wait. */
type WhileWaiting = () => Promise<void>;

/** How a long-running operation a response may have started ended. */
type OperationOutcome =
  | { kind: "none" }
  | { kind: "done" }
  /** Failed because another operation on the resource was in progress: send the request again. */
  | { kind: "busy"; error: AzureError }
  /** Failed with a temporary code (`isTemporary`): a PUT, PATCH or DELETE is sent again. */
  | { kind: "temporary"; error: AzureError };

/**
 * The codes an operation that ends Failed carries for a problem that passes,
 * matched whole, in any case. Learn names
 * three, read 2026-12-02:
 * - `InternalServerError`: "Caused by a temporary problem. Retry the
 *   deployment." ("Troubleshoot common Azure deployment errors",
 *   common-deployment-errors, updated 2026-03-18);
 * - `SubscriptionRequestsThrottled`: ARM's or a provider's throttling, to be
 *   sent again after its wait (the same page);
 * - `RetryableErrorDueToAnotherOperation`: Network's, "when another operation
 *   locks the target resource" ("Understand how Azure Resource Manager
 *   throttles requests", request-limits-and-throttling, updated 2026-04-03).
 *
 * The other four are assumed: neither page, nor "Status of asynchronous
 * operations" (async-operations, updated 2026-03-26, which says only that
 * a Failed or Canceled operation carries an error), names them; they are
 * the codes ARM's own HTTP 429, 503 and 504 answers carry: `ServiceUnavailable`, `GatewayTimeout`, `RetryableError`,
 * `TooManyRequests`.
 */
const temporaryCodes = new Set(
  ["InternalServerError", "SubscriptionRequestsThrottled", "RetryableErrorDueToAnotherOperation", "ServiceUnavailable", "GatewayTimeout", "RetryableError", "TooManyRequests"].map((code) => code.toLowerCase()),
);

/** Whether an operation's error is one that passes (`temporaryCodes`). */
function isTemporary(error: AzureError): boolean {
  return temporaryCodes.has(error.code.toLowerCase());
}

/**
 * The POSTs that only read, which a network error sends again like a GET:
 * an App's settings (`config/appsettings/list`),
 * a Container App's or Job's secrets (`listSecrets`), a workspace's keys
 * (`sharedKeys`), a build's upload link (`listBuildSourceUploadUrl`) and
 * log link (`listLogSasUrl`), and a workspace's log query (`api/query`).
 * Every other POST starts something (`register`, `importImage`, `restart`,
 * `scheduleRun`, a run's `cancel`, a Job's `start`) and never goes twice.
 */
const readingPosts = /\/(config\/appsettings\/list|listSecrets|sharedKeys|listBuildSourceUploadUrl|listLogSasUrl|api\/query)$/i;

const azureError = z.object({
  code: z.string(),
  message: z.string(),
  additionalInfo: z.array(z.object({ type: z.string(), info: z.json().optional() })).optional(),
});

/** Azure's own code and message for a refusal. */
type AzureError = z.infer<typeof azureError>;

const armErrorBody = z.union([z.object({ error: azureError }).transform((body) => body.error), azureError]);

const operationStatus = z.object({ status: z.string(), error: azureError.optional() });

const provisioning = z.object({ properties: z.object({ provisioningState: z.string().optional() }).optional() });

const terminalStates = new Set(["succeeded", "failed", "canceled", "cancelled"]);

/** What a deny policy reports in `additionalInfo`: which policy, and the expressions it evaluated. */
const policyViolation = z.object({
  type: z.literal("PolicyViolation"),
  info: z.object({
    policyDefinitionName: z.string().optional(),
    evaluationDetails: z
      .object({ evaluatedExpressions: z.array(z.object({ path: z.string().optional(), expression: z.string().optional() })) })
      .optional(),
  }),
});

/**
 * Azure's built-in "Allowed locations", "Allowed locations for resource
 * groups", and "Allowed resource deployment regions", which Azure for
 * Students assigns: each takes the regions as `listOfAllowedLocations`.
 */
export const locationPolicies = ["e56962a6-4747-49cd-b67b-bf8b01975c4c", "e765b5de-1225-4ba3-bd56-1ac6695af988", "b86dabb9-b578-4d7b-b842-3b45e95769a1"];

/**
 * Azure for Students' refusal of a region outside its own: not a policy's
 * RequestDisallowedByPolicy, and nothing but a message about regions.
 */
function isRegionRestriction(error: AzureError): boolean {
  return error.code === "RequestDisallowedByAzure" && /\bregions?\b/i.test(error.message);
}

/**
 * azine's own client for Azure Resource Manager: GET, PUT, PATCH, POST and
 * DELETE on a resource path with its `api-version`. Long-running operations
 * are waited for. Throttling, 5xx and "another operation in progress" are
 * retried here, after ARM's `Retry-After` when it sends one, and never reach
 * the caller unless they outlast every attempt. Responses are parsed with
 * the caller's schema for the resource kind.
 */
export class ArmClient {
  readonly #deps: ArmDeps;
  readonly #cloud: CloudProfile;
  readonly #limit: ConcurrencyLimit;
  readonly #maxAttempts: number;
  readonly #pollIntervalMs: number;
  readonly #operationTimeoutMs: number;
  readonly #maxRetryWaitMs: number;
  readonly #signal: AbortSignal | undefined;
  readonly #options: ArmClientOptions;

  constructor(deps: ArmDeps, cloud: CloudProfile, options: ArmClientOptions = {}) {
    this.#deps = deps;
    this.#cloud = cloud;
    this.#options = options;
    this.#limit = new ConcurrencyLimit(options.concurrency ?? 4);
    this.#maxAttempts = options.maxAttempts ?? 8;
    this.#pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.#operationTimeoutMs = options.operationTimeoutMs ?? 60 * 60_000;
    this.#maxRetryWaitMs = options.maxRetryWaitMs ?? 60_000;
    this.#signal = options.signal;
  }

  /** The login and cloud this client signs its requests with: for a Target's read on a host of its own (a Function App's scm site), with the same ARM token. */
  get reach(): ArmReach {
    return { deps: this.#deps, cloud: this.#cloud };
  }

  /** Where what this client's reads find is emitted as telemetry facts (`EngineDeps.telemetry`); none for a host that passed none. */
  get telemetry(): TelemetrySink | undefined {
    return this.#deps.telemetry;
  }

  /** This client, its requests also stopped once `signal` aborts: for calls a screen gives up on when it is done. */
  withSignal(signal: AbortSignal): ArmClient {
    return new ArmClient(this.#deps, this.#cloud, { ...this.#options, signal: this.#signal === undefined ? signal : AbortSignal.any([this.#signal, signal]) });
  }

  /**
   * The login as a role assignment names it, read from its ARM token (not
   * verified: azine only names it in a role assignment it gives the login):
   * its object ID, the `oid` claim, and its principal type, a person's or a
   * service principal's (`isPersonToken`; a managed identity is a service
   * principal). A grant naming no type is refused under Learn's delegation
   * condition on the principal type. Null when the token carries no object
   * ID.
   */
  async login(): Promise<LoginPrincipal | null> {
    const token = await this.#deps.credential.getToken(this.#cloud.armScope);
    const parsed = z.object({ oid: z.string(), idtyp: z.string().optional(), scp: z.string().optional() }).safeParse(decodedClaims(token?.token ?? ""));

    if (!parsed.success || parsed.data.oid === "") return null;

    return { objectId: parsed.data.oid, principalType: isPersonToken(parsed.data) ? "User" : "ServicePrincipal" };
  }

  /** The resource at `path`, or null when ARM answers 404. */
  async get<T>(path: string, apiVersion: string, schema: z.ZodType<T>): Promise<T | null> {
    const response = await this.#send("GET", this.#url(path, apiVersion), { resource: path });

    if (response.status === 404) return null;

    if (!ok(response)) throw refusal("GET", path, response);

    return parse("GET", path, response, schema);
  }

  /**
   * Every item of the collection at `path`, following ARM's `nextLink`
   * from page to page. A `nextLink` off ARM's origin is refused, so the
   * token goes nowhere else, and so is one seen before, as the list would
   * otherwise loop or end short without a word.
   */
  async list<T>(path: string, apiVersion: string, schema: z.ZodType<T>): Promise<T[]> {
    const page = z.object({ value: z.array(schema), nextLink: z.string().nullish() });
    const items: T[] = [];
    const seen = new Set<string>();
    let url: string | null = this.#url(path, apiVersion);

    while (url !== null) {
      if (seen.has(url)) throw new AzineError("AZURE_OPERATION_FAILED", `ARM listed GET ${path} in a loop: it named a page it had already served as the next one`);

      seen.add(url);

      const response = await this.#send("GET", url, { resource: path });

      if (!ok(response)) throw refusal("GET", path, response);

      const parsed = parse("GET", path, response, page);

      items.push(...parsed.value);
      url = parsed.nextLink === undefined || parsed.nextLink === null ? null : this.#armUrl(parsed.nextLink);
    }

    return items;
  }

  /**
   * Creates or updates the resource at `path` and waits until ARM has
   * finished; returns it as it then is. `whileWaiting` runs between the
   * polls of an operation still going; what it throws ends the wait.
   */
  put<T>(path: string, apiVersion: string, body: Json, schema: z.ZodType<T>, whileWaiting?: WhileWaiting): Promise<T> {
    return this.#write("PUT", path, apiVersion, body, schema, whileWaiting);
  }

  /**
   * The resource at `path` once Azure has ended what it was doing to it,
   * whether that went well or not; null when it isn't there. Sends nothing.
   */
  async ended<T>(path: string, apiVersion: string, schema: z.ZodType<T>): Promise<T | null> {
    const url = this.#url(path, apiVersion);
    const deadline = this.#deps.clock.now() + this.#operationTimeoutMs;

    while (true) {
      const response = await this.#send("GET", url, { resource: path });

      if (response.status === 404) return null;

      if (!ok(response)) throw refusal("GET", path, response);

      const state = provisioningState(response);

      if (state === undefined || terminalStates.has(state)) return parse("GET", path, response, schema);
      await this.#waitToPoll("GET", path, response, deadline, url);
    }
  }

  /** Changes part of the resource at `path` (such as its tags) and waits until ARM has finished; returns it as it then is. */
  patch<T>(path: string, apiVersion: string, body: Json, schema: z.ZodType<T>): Promise<T> {
    return this.#write("PATCH", path, apiVersion, body, schema);
  }

  /** Runs the action at `path` (`…/register`, `…/sharedKeys`) and returns its answer. */
  async post<T>(path: string, apiVersion: string, body: Json, schema: z.ZodType<T>): Promise<T> {
    const change = await this.#change("POST", path, this.#url(path, apiVersion), body);

    return parse("POST", path, change.response, schema);
  }

  /** Deletes the resource at `path` and waits until it is gone; a resource already gone counts as deleted. */
  async delete(path: string, apiVersion: string): Promise<void> {
    await this.#change("DELETE", path, this.#url(path, apiVersion));
  }

  /**
   * Sends the delete of the resource at `path` and returns once ARM has
   * accepted it, without waiting for it to finish: `accepted` (Azure goes
   * on with it, as with a resource group's `202`), or `gone` when there was
   * nothing to delete. The operation's URL is logged, as a polled one's is.
   */
  async startDelete(path: string, apiVersion: string): Promise<"accepted" | "gone"> {
    const response = await this.#send("DELETE", this.#url(path, apiVersion), { resource: path });

    if (response.status === 404) return "gone";

    if (!ok(response)) throw refusal("DELETE", path, response);

    const operationUrl = response.headers.get("azure-asyncoperation") ?? response.headers.get("location");

    if (operationUrl !== null) this.#deps.logger.log("info", "arm.operation", { method: "DELETE", path, operationUrl });

    return "accepted";
  }

  async #write<T>(method: "PUT" | "PATCH", path: string, apiVersion: string, body: Json, schema: z.ZodType<T>, whileWaiting?: WhileWaiting): Promise<T> {
    const url = this.#url(path, apiVersion);
    const change = await this.#change(method, path, url, body, whileWaiting);

    const state = provisioningState(change.response);

    if (change.polled || (state !== undefined && !terminalStates.has(state))) {
      return this.#getSettled(method, path, url, schema, change.deadline, whileWaiting);
    }

    return settled(method, path, change.response, schema);
  }

  /** ARM's URL for a resource path; anything but a path on ARM's own origin is refused, so the token goes nowhere else. */
  #url(path: string, apiVersion: string): string {
    if (!path.startsWith("/") || path.startsWith("//")) {
      throw new AzineError("INTERNAL_ERROR", `An ARM resource path starts with a single /, got ${path}`);
    }

    const url = new URL(`${new URL(this.#cloud.armEndpoint).origin}${path}`);

    url.searchParams.set("api-version", apiVersion);

    return url.href;
  }

  /**
   * Sends a PUT, PATCH, POST or DELETE and waits for the operation it
   * starts. An operation that fails because another one was in progress is
   * sent again, like a 409 that says so, and so is a PUT's, PATCH's or
   * DELETE's that fails with a temporary code (`isTemporary`),
   * within the same tries; a POST's never is, as it would start its action
   * twice. A DELETE of something already gone answers with its 404, polling
   * nothing; any other method's 404 is a refusal.
   */
  async #change(
    method: "PUT" | "PATCH" | "POST" | "DELETE",
    path: string,
    url: string,
    body?: Json,
    whileWaiting?: WhileWaiting,
  ): Promise<{ response: ArmResponse; polled: boolean; deadline: number }> {
    for (let attempt = 1; ; attempt += 1) {
      const deadline = this.#deps.clock.now() + this.#operationTimeoutMs;
      const response = await this.#send(method, url, { body, resource: path });

      if (method === "DELETE" && response.status === 404) return { response, polled: false, deadline };

      if (!ok(response)) throw refusal(method, path, response);

      const outcome = await this.#awaitOperation(method, path, response, deadline, whileWaiting);

      if (outcome.kind === "none" || outcome.kind === "done") return { response, polled: outcome.kind === "done", deadline };

      if (attempt >= this.#maxAttempts || (outcome.kind === "temporary" && method === "POST")) throw azureRefusal(method, path, response.status, outcome.error);

      const delayMs = backoff(attempt);
      const reason = outcome.kind === "busy" ? armRetryReasons.operationBusy : armRetryReasons.operationTemporary;

      this.#deps.logger.log("debug", "arm.retry", { method, path: new URL(url).pathname, status: response.status, reason, azureCode: outcome.error.code, attempt, delayMs });
      await waitToResend(this.#deps, armLog, { resource: path }, { reason, status: null, azureCode: outcome.error.code, attempt, of: this.#maxAttempts, delayMs });
    }
  }

  /**
   * Waits as long as the last poll's Retry-After asks, else the poll
   * interval, but never past the deadline; throws instead once the
   * operation has run past it. `whileWaiting` runs after the wait.
   */
  async #waitToPoll(method: Method, path: string, response: ArmResponse, deadline: number, operationUrl: string, whileWaiting?: WhileWaiting): Promise<void> {
    const now = this.#deps.clock.now();

    if (now >= deadline) {
      throw new AzineError(
        "AZURE_OPERATION_FAILED",
        `${method} ${path} has not finished after ${describeDuration(this.#operationTimeoutMs)}; Azure may still finish it`,
        { details: { request: `${method} ${path}`, operationUrl }, retryable: true },
      );
    }

    await this.#deps.clock.sleep(Math.min(retryAfter(response.headers, now) ?? this.#pollIntervalMs, deadline - now));
    await whileWaiting?.();
  }

  /** Polls the long-running operation a response started, if it started one. A failed or cancelled operation throws. */
  async #awaitOperation(method: Method, path: string, started: ArmResponse, deadline: number, whileWaiting?: WhileWaiting): Promise<OperationOutcome> {
    const asyncOperation = started.headers.get("azure-asyncoperation");
    const location = started.headers.get("location");

    if (asyncOperation !== null) {
      // The operation in flight, for whoever drives the deploy to note where Azure is.
      this.#deps.logger.log("info", "arm.operation", { method, path, operationUrl: asyncOperation });

      let response = started;

      while (true) {
        await this.#waitToPoll(method, path, response, deadline, asyncOperation, whileWaiting);
        response = await this.#send("GET", this.#armUrl(asyncOperation), { resource: path });

        if (!ok(response)) throw refusal(method, path, response);

        const operation = parse(method, path, response, operationStatus);
        const status = operation.status.toLowerCase();

        if (status === "succeeded") return { kind: "done" };

        if (terminalStates.has(status)) {
          const error = operation.error ?? { code: operation.status, message: `ARM reports the operation ${operation.status}` };

          if (isBusy(error)) return { kind: "busy", error };

          if (isTemporary(error)) return { kind: "temporary", error };

          // The PUT's or DELETE's own status: the poll that reported the failure answered 200.
          throw azureRefusal(method, path, started.status, error);
        }
      }
    }

    if (location === null || started.status !== 202) return { kind: "none" };

    this.#deps.logger.log("info", "arm.operation", { method, path, operationUrl: location });

    let response = started;

    while (response.status === 202) {
      await this.#waitToPoll(method, path, response, deadline, location, whileWaiting);
      response = await this.#send("GET", this.#armUrl(location), { retryBusy: false, locationPoll: true, resource: path });
    }

    if (ok(response)) return { kind: "done" };

    // The operation's own failure: a busy or temporary one is sent again, like through Azure-AsyncOperation.
    const error = azureErrorOf(response);

    if (error !== null && isBusy(error)) return { kind: "busy", error };

    if (error !== null && isTemporary(error)) return { kind: "temporary", error };

    throw refusal(method, path, response);
  }

  /** GETs the resource until its provisioningState is terminal; a failed one throws. */
  async #getSettled<T>(method: "PUT" | "PATCH", path: string, url: string, schema: z.ZodType<T>, deadline: number, whileWaiting?: WhileWaiting): Promise<T> {
    while (true) {
      const response = await this.#send("GET", url, { resource: path });

      if (!ok(response)) throw refusal("GET", path, response);

      const state = provisioningState(response);

      if (state === undefined || terminalStates.has(state)) return settled(method, path, response, schema);
      await this.#waitToPoll(method, path, response, deadline, url, whileWaiting);
    }
  }

  /** An operation URL or next page from ARM, refused unless it is on ARM's own origin: the token goes nowhere else. */
  #armUrl(url: string): string {
    if (!URL.canParse(url) || new URL(url).origin !== new URL(this.#cloud.armEndpoint).origin) {
      throw new AzineError("AZURE_OPERATION_FAILED", `ARM pointed outside ${this.#cloud.armEndpoint}: ${url}`);
    }

    return url;
  }

  /**
   * One request, retried while ARM throttles, fails on its side or (unless
   * `retryBusy` is false, as for a poll whose answer is the operation's own
   * outcome) has another operation in progress. A wait longer than ARM
   * should keep a command hanging returns the answer instead.
   *
   * A `locationPoll` (a GET of an operation's Location URL) answered 429
   * with an error and no Retry-After is the operation's own failure, not
   * throttling, so it isn't sent again: once the operation ends, the
   * Location URL answers its own result (Learn, "Status of asynchronous
   * operations", async-operations, read 2026-11-18: 202 while it runs, then
   * the operation's outcome). An import refused for Docker Hub's rate limit
   * polls so (HTTP 429, code InvalidParameters, no Retry-After; observed 2026-11-18). ARM's own throttling
   * names a Retry-After, and a 429 without an error body is retried.
   *
   * An Azure-AsyncOperation status poll answers the operation's status in a
   * 200's body (the same page), so a 429 there is never the operation's
   * outcome; and providers answer 429 for temporary problems the request
   * didn't cause (Learn, "Understand how Azure Resource Manager throttles
   * requests", request-limits-and-throttling, read 2026-11-18: an overload,
   * or Network's RetryableErrorDueToAnotherOperation), not saying whether a
   * Retry-After comes with them. So a status poll's 429 is retried like any
   * request's.
   *
   * A network error sends it again too, within the same tries, unless it is
   * a POST that starts something (`readingPosts`). `resource` is
   * the resource path the request is for, a poll's included: each wait is
   * logged as `arm.waiting` naming it, for the deploy screen's row.
   */
  #send(method: Method, url: string, options: { body?: Json | undefined; retryBusy?: boolean; locationPoll?: boolean; resource: string }): Promise<ArmResponse> {
    const logPath = new URL(url).pathname;

    return send(this.#deps, armService(this.#cloud), {
      method,
      url,
      body: options.body,
      logPath,
      resendOnNetworkError: method !== "POST" || readingPosts.test(logPath),
      resource: options.resource,
      maxAttempts: this.#maxAttempts,
      maxRetryWaitMs: this.#maxRetryWaitMs,
      retryReason: (response) => {
        const error = azureErrorOf(response);
        const operationRefused = options.locationPoll === true && response.status === 429 && error !== null && retryAfter(response.headers, this.#deps.clock.now()) === null;

        if (operationRefused) return null;

        if (response.status === 429 && appServiceLock.test(response.text)) return appServiceLocked;

        return retryReason(response.status, options.retryBusy === false && error !== null && isBusy(error) ? null : error);
      },
      retryWindowMs: (reason) => retryWindows.get(reason) ?? null,
      run: (fetchOnce) => this.#limit.run(fetchOnce),
      signal: this.#signal,
    });
  }
}

/**
 * App Service's refusal while another operation holds a site or a plan:
 * HTTP 429, "Cannot acquire exclusive lock to create, update or delete this
 * site. Retry the request later." (or "… this server farm"), in App
 * Service's own body (`Code`/`Message` capitalised, so `azureErrorOf` reads
 * none). Seen on real Azure on 2026-11-28: a Function App's site DELETE
 * that ARM answered 504 at 60 s went on in App Service, and every DELETE
 * after it was answered so, each with a 5 s Retry-After, for longer than
 * the 8 tries (~45 s); minutes later the site and its plan still answered so,
 * and then the site was gone.
 *
 * ARM says a provider's 429 can be "a temporary error about the state of the
 * target resource", Network's example being "when another operation locks
 * the target resource", and to wait the Retry-After (Learn, "Understand how
 * Azure Resource Manager throttles requests", read 2026-11-29). Learn names
 * neither this message nor how long the lock lasts ("Web Apps - Delete" lists
 * 200, 204 and 404; read 2026-11-29), so the window is azine's choice: 5
 * minutes from the first try, enough for a delete that outran ARM's 60 s
 * gateway, short enough that a stuck site still reaches the person as
 * retryable.
 */
const appServiceLock = /Cannot acquire exclusive lock/i;
const appServiceLockWaitMs = 5 * 60_000;

/**
 * Why the ARM client sends a request again, as `arm.retry` and
 * `arm.waiting` name it: the deploy screen says each in its own words. The
 * two `operation…` reasons send the PUT, PATCH or DELETE again after its
 * operation failed (`azureCode` names Azure's code).
 */
export const armRetryReasons = {
  throttled: "throttled",
  serverError: "server error",
  busy: "another operation in progress",
  appServiceLocked: "locked by another App Service operation",
  nestedResource: "a nested resource is still being removed",
  principalNotReplicated: "principal not replicated yet",
  pendingDelete: "the resource's earlier delete is still pending",
  network: networkReason,
  operationBusy: "operation failed: another operation in progress",
  operationTemporary: "operation failed: temporary",
} as const;

/** One of `armRetryReasons`, as `arm.retry` and `arm.waiting` carry it. */
export type ArmRetryReason = (typeof armRetryReasons)[keyof typeof armRetryReasons];

const appServiceLocked = armRetryReasons.appServiceLocked;

/** The reason a 409 "another operation in progress" (`isBusy`) is sent again. */
const busyReason = armRetryReasons.busy;

/** ARM's prefix for its log entries, as `waitToResend` names them. */
const armLog = { log: "arm" } as const;

/**
 * A 409 "another operation in progress", sent again for 10 minutes from the
 * first try in place of the 8 tries (~1 min 40 s). The operation in the way
 * can be azine's own: a write whose answer a network drop lost still reached
 * Azure, and Bun's fetch sends a request again, without a word, when a
 * reused connection closes before any answer (checked 2026-11-29), so the
 * second PUT meets the operation the first one started. Seen on real Azure
 * (2026-11-29): an Environment's resent PUT answered 409
 * ManagedEnvironmentOperationInProgress, with no Retry-After, for longer
 * than the 8 tries, while a VNet Environment takes about 3 minutes to make.
 * "Managed
 * Environments - Create Or Update" names neither the 409 nor how long a
 * create takes (Learn, REST 2026-07-01, read 2026-11-29), so the window is
 * azine's choice: three times that create, short enough that a resource
 * something else holds still reaches the person as retryable.
 */
const busyWaitMs = 10 * 60_000;

/**
 * A PUT that makes a resource again right after it was deleted, refused
 * while Azure's managed identity service still holds the deleted one's
 * identity: HTTP 409, code `FailedIdentityOperation`, its message ending
 * "… is new, but resource already exists. This may be due to a pending
 * delete operation, try again later." Seen on real Azure (2026-12-05): a
 * Container App deleted as the portal does, its GET already 404, then made
 * again by `azine deploy` at once; the same steps have also passed. Whether a
 * Retry-After comes with it is unknown; without one the backoff waits. Learn
 * names neither the refusal nor how long the pending delete lasts, so the
 * window is azine's choice: 5 minutes from the first try, as for App Service's
 * lock, enough for a delete that outruns its GET, short enough that one stuck
 * for good still reaches the person as retryable. Matched on the code and the
 * words "pending delete", so a different identity failure fails at once.
 */
function isPendingDelete(error: AzureError): boolean {
  return error.code === "FailedIdentityOperation" && /pending delete/i.test(error.message);
}

const pendingDeleteWaitMs = 5 * 60_000;

/** The reasons sent again for a time from the first try rather than for the usual tries. */
const retryWindows = new Map<ArmRetryReason, number>([
  [appServiceLocked, appServiceLockWaitMs],
  [busyReason, busyWaitMs],
  [armRetryReasons.pendingDelete, pendingDeleteWaitMs],
]);

/** ARM as the send core signs it and names it. */
function armService(cloud: CloudProfile): Service {
  return { scope: cloud.armScope, log: "arm", name: "Azure Resource Manager", tokenRefused: "The login was refused" };
}

function ok(response: ArmResponse): boolean {
  return response.status >= 200 && response.status < 300;
}

function azureErrorOf(response: ArmResponse): AzureError | null {
  const parsed = armErrorBody.safeParse(parseJson(response.text));

  return parsed.success ? parsed.data : null;
}

/** Whether Azure refused because another operation on the resource was in progress. */
function isBusy(error: AzureError): boolean {
  // "Another operation is pending for requested object … queued" (code Conflict) is Private DNS's wording: a second
  // write to a zone's virtual network link while the first is still queued (real Azure, 2026-11-13, a hand-over's
  // tags PATCH sent again after a read-back that still showed the old tags).
  return /OperationInProgress$/i.test(error.code) || /another operation .*in progress/i.test(error.message) || /another operation is pending/i.test(error.message);
}

/**
 * Whether a policy denial is about the location: a policy that evaluated
 * the `location` field, or one of Azure's built-in location policies.
 */
function isLocationPolicy(error: AzureError): boolean {
  const violations = (error.additionalInfo ?? []).flatMap((entry) => {
    const parsed = policyViolation.safeParse(entry);

    return parsed.success ? [parsed.data.info] : [];
  });

  return (
    violations.some(
      (info) =>
        locationPolicies.includes(info.policyDefinitionName ?? "") ||
        (info.evaluationDetails?.evaluatedExpressions ?? []).some(
          (expression) => expression.path?.toLowerCase() === "location" || expression.expression?.toLowerCase() === "location",
        ),
    ) || locationPolicies.some((id) => error.message.includes(id))
  );
}

/** "2.5 s" or "60 min". */
function describeDuration(milliseconds: number): string {
  return milliseconds < 60_000 ? `${milliseconds / 1_000} s` : `${Math.round(milliseconds / 60_000)} min`;
}

/** Why an answer is worth sending again, or null when it isn't. */
function retryReason(status: number, error: AzureError | null): ArmRetryReason | null {
  if (status === 429) return armRetryReasons.throttled;

  if ([500, 502, 503, 504].includes(status)) return armRetryReasons.serverError;

  if (status === 409 && error !== null && isBusy(error)) return busyReason;

  // A delete refused over a nested resource that azine deleted a moment ago and Azure is still removing: a private DNS zone
  // one second after its last virtual network link's delete operation ended (real Azure, 2026-11-13). azine deletes a
  // parent only once its own read shows it empty, so a real leftover ends the retries after the usual attempts.
  if (status === 409 && error?.code === "CannotDeleteResource" && /nested resources exist/i.test(error.message)) return armRetryReasons.nestedResource;

  // A role assignment for an identity Entra hasn't replicated yet, although azine names its principalType.
  if (status === 400 && error?.code === "PrincipalNotFound") return armRetryReasons.principalNotReplicated;

  if (status === 409 && error !== null && isPendingDelete(error)) return armRetryReasons.pendingDelete;

  return null;
}

function provisioningState(response: ArmResponse): string | undefined {
  const parsed = provisioning.safeParse(parseJson(response.text));

  return parsed.success ? parsed.data.properties?.provisioningState?.toLowerCase() : undefined;
}

function parse<T>(method: Method, path: string, response: ArmResponse, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(parseJson(response.text));

  if (!parsed.success) {
    throw new AzineError("AZURE_OPERATION_FAILED", `ARM answered ${method} ${path} with a body azine can't read: ${issuesText(parsed.error)}`, {
      details: { status: response.status },
    });
  }

  return parsed.data;
}

/** A finished PUT's or PATCH's resource; a provisioningState of Failed or Canceled throws. */
function settled<T>(method: "PUT" | "PATCH", path: string, response: ArmResponse, schema: z.ZodType<T>): T {
  const state = provisioningState(response);

  if (state !== undefined && state !== "succeeded" && terminalStates.has(state)) {
    // No HTTP refusal here: the resource reports its own failed provisioning.
    throw azureRefusal(method, path, null, { code: `Provisioning${state}`, message: `${path} ended in provisioning state ${state}` });
  }

  return parse(method, path, response, schema);
}

function refusal(method: Method, path: string, response: ArmResponse): AzineError {
  const error = azureErrorOf(response) ?? { code: `Http${response.status}`, message: `ARM answered ${method} ${path} with HTTP ${response.status}` };

  return azureRefusal(method, path, response.status, error);
}

/**
 * A write into a resource group Azure is deleting, refused by ARM itself
 * (`409 ResourceGroupBeingDeleted`, observed on real Azure 2026-11-12): a
 * group that started deleting after the Plan read it, or the App's group
 * under an env command. RESOURCE_GROUP_DELETING naming the group, as the Plan's own
 * refusal does; not retryable, as nothing goes into the group until it is
 * gone.
 */
function groupBeingDeleted(method: Method, path: string, status: number | null, error: AzureError): AzineError {
  const groupId = groupIdOf(path);
  // The group the request's own path names. Only a write above any group (none azine sends today) falls back to the first name Azure's message quotes, a last resort: its wording is Azure's to change.
  const group = groupId === null ? (/'([^']+)'/.exec(error.message)?.[1] ?? "") : nameOf(groupId);
  const details: ErrorDetails = { resourceGroup: group, azureCode: error.code };

  if (status !== null) details.status = status;
  details.request = `${method} ${path}`;

  return new AzineError("RESOURCE_GROUP_DELETING", `Resource group ${group} is being deleted, and Azure takes nothing new into it until it is gone: it refused to write ${nameOf(path)}`, { details });
}

/**
 * A login's token for a subscription of another tenant (HTTP 401). Signing
 * in again as the same login gives the same token, so it isn't AUTH_FAILED:
 * "Get access token for the appropriate tenant"
 * (https://learn.microsoft.com/azure/azure-resource-manager/troubleshooting/common-deployment-errors).
 */
function otherTenant(method: Method, path: string, status: number | null, error: AzureError): AzineError {
  const subscription = /^\/subscriptions\/([^/?]+)/i.exec(path)?.[1];
  const details: ErrorDetails = { azureCode: error.code };

  if (status !== null) details.status = status;
  details.request = `${method} ${path}`;

  if (subscription !== undefined) details.subscription = subscription;

  return new AzineError("SUBSCRIPTION_NOT_ACCESSIBLE", `${subscription === undefined ? "The subscription" : `Subscription ${subscription}`} belongs to another tenant than the login azine uses`, {
    details,
    hint: "run azine login and pick a login of that subscription's tenant, then the same command again",
  });
}

/**
 * Whether Azure refused for a quota: a code naming one (`QuotaExceeded`,
 * `SubscriptionQuotaExceeded`), a count limit (Container Apps'
 * `MaxNumberOfRegionalEnvironmentsInSubExceeded`), or a vCPU-style
 * `OperationNotAllowed` whose message is about the quota.
 */
function isQuota(error: AzureError): boolean {
  return /Quota/i.test(error.code) || /^MaxNumberOf\w*Exceeded$/i.test(error.code) || (error.code === "OperationNotAllowed" && /\bquota\b/i.test(error.message));
}

/**
 * Azure's refusal as the azine code an agent acts on, carrying Azure's own
 * code and message, and the HTTP status of the refused request when there is one.
 */
function azureRefusal(method: Method, path: string, status: number | null, error: AzureError): AzineError {
  if (error.code === "ResourceGroupBeingDeleted") return groupBeingDeleted(method, path, status, error);

  if (error.code === "InvalidAuthenticationTokenTenant") return otherTenant(method, path, status, error);

  // In this order: Azure's code, the HTTP status when there is one, the request.
  const details: ErrorDetails = { azureCode: error.code };

  if (status !== null) details.status = status;
  details.request = `${method} ${path}`;

  // Azure's code first: a policy denial comes with HTTP 403 too, and is not missing rights.
  if (error.code === "RequestDisallowedByPolicy" && !isLocationPolicy(error)) return policyRefusal(path, error, details);

  const code: ArmErrorCode =
    error.code === "RequestDisallowedByPolicy"
      ? "REGION_NOT_ALLOWED"
      : error.code === "RequestDisallowedByAzure"
        ? isRegionRestriction(error)
          ? "REGION_NOT_ALLOWED"
          : "AZURE_OPERATION_FAILED"
      : status === 401
        ? "AUTH_FAILED"
        : status === 403 || /^(Linked)?AuthorizationFailed$/i.test(error.code)
          ? "PERMISSION_DENIED"
          : isQuota(error)
            ? "QUOTA_EXCEEDED"
            : "AZURE_OPERATION_FAILED";

  return new AzineError(code, error.message, {
    details,
    // Throttling or a busy resource that outlasted every attempt: running the command again later is the fix.
    // An operation that failed with a temporary code past every try too.
    retryable: (status !== null && retryReason(status, error) !== null) || isBusy(error) || isTemporary(error),
  });
}
