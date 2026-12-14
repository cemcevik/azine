import { z } from "zod";

import { AzineError } from "../errors.ts";
import { untrustedCertificate } from "./network-error.ts";

import type { EngineDeps, LogFields } from "../deps.ts";

/** A JSON value: what Azure, Graph and GitHub send and take, and what azine writes in its own files. */
export type Json = z.core.util.JSONType;

/** What a client of an Azure API needs from the engine's injected dependencies: ARM's and Graph's are the same. */
export type SendDeps = Pick<EngineDeps, "credential" | "fetch" | "clock" | "logger">;

/** A response with its body read, so it can be inspected more than once. */
export type SentResponse = { status: number; headers: Headers; text: string };

/** The API a request goes to, as the core signs it and names it in the log and its errors. */
export type Service = {
  /** The token's scope, from the cloud profile. */
  scope: string;
  /** The log events' prefix: `arm.request`, `graph.retry`. */
  log: "arm" | "graph";
  /** The API's name in the message for a login that gives no token. */
  name: string;
  /** The message's start when the login refuses a token. */
  tokenRefused: string;
};

type SendRequest<Reason extends string = string> = {
  method: string;
  /** On the service's own origin: the caller checks it, as the token goes nowhere else. */
  url: string;
  body?: Json | undefined;
  /** The path the log names: never a query, which can name a person. */
  logPath: string;
  /** Tries, the first included, before the last answer is returned as it is. */
  maxAttempts: number;
  /** Longest wait before a retry; a service asking for longer gets its answer returned at once. */
  maxRetryWaitMs: number;
  /** Why an answer is worth sending again, or null when it is returned as it is. */
  retryReason: (response: SentResponse) => Reason | null;
  /**
   * How long a reason may be retried, from the request's first try, in place
   * of `maxAttempts`: a resource locked by an operation that may run for
   * minutes. Null (or no function) keeps the attempts.
   */
  retryWindowMs?: (reason: Reason) => number | null;
  /**
   * Whether a network error (`resendableNetworkError`) sends the request
   * again, within the same tries and waits: only for a request Azure can
   * take twice with the same outcome (a read, a PUT, a DELETE), never one
   * that would start something twice.
   */
  resendOnNetworkError?: boolean;
  /**
   * The resource the request is for, as the person's checklist finds its
   * row: when set, each wait is logged at `info` as `<log>.waiting` (and
   * `<log>.trying` once it is over) for the deploy screen to show. The
   * `<log>.retry` debug entry stays.
   */
  resource?: string;
  /** Runs each fetch, as ARM's concurrency limit does. */
  run?: (fetchOnce: () => Promise<SentResponse>) => Promise<SentResponse>;
  /** Once aborted, no further try goes out and the one in flight is dropped; each throws the abort's reason. */
  signal?: AbortSignal | undefined;
};

/**
 * One request to an Azure API, signed with the login's token for it, and
 * sent again while `retryReason` names a reason: after the service's
 * `Retry-After` when it sends one, else a backoff. The last answer is
 * returned whatever its status, for the caller to map to its own error;
 * only the login, the network and an abort throw here.
 */
export async function send<Reason extends string>(deps: SendDeps, service: Service, request: SendRequest<Reason>): Promise<SentResponse> {
  const run = request.run ?? ((fetchOnce) => fetchOnce());
  const firstTry = deps.clock.now();

  for (let attempt = 1; ; attempt += 1) {
    // Every poll and retry comes back here, so a caller that gave up stops them all.
    request.signal?.throwIfAborted();

    const sent = await run(() => fetchOnce(deps, service, request)).catch((error: Error) => lostToNetwork(error, request.resendOnNetworkError === true, attempt, request.maxAttempts));

    if (sent instanceof AzineError) {
      const delayMs = networkRetry(deps, service.log, { method: request.method, path: request.logPath }, attempt, sent);

      await waitToResend(deps, service, request, { reason: networkReason, status: null, attempt, of: request.maxAttempts, delayMs });

      continue;
    }

    const response = sent;

    deps.logger.log("debug", `${service.log}.request`, { method: request.method, path: request.logPath, status: response.status });

    const reason = request.retryReason(response);

    if (reason === null) return response;

    const windowMs = request.retryWindowMs?.(reason) ?? null;

    if (windowMs === null && attempt >= request.maxAttempts) return response;

    const delayMs = retryAfter(response.headers, deps.clock.now()) ?? backoff(attempt);

    if (delayMs > request.maxRetryWaitMs) return response;

    if (windowMs !== null && deps.clock.now() + delayMs - firstTry > windowMs) return response;

    deps.logger.log("debug", `${service.log}.retry`, { method: request.method, path: request.logPath, status: response.status, reason, attempt, delayMs });
    await waitToResend(deps, service, request, { reason, status: response.status, attempt, of: windowMs === null ? request.maxAttempts : null, delayMs });
  }
}

/** The reason a request lost to the network is sent again, as `<log>.retry` and `<log>.waiting` name it. */
export const networkReason = "network error";

/** A wait before a request goes again: why, the HTTP status when there was one, the try just made and of how many (null for a window), how long. */
type ResendWait<Reason extends string = string> = { reason: Reason; status: number | null; attempt: number; of: number | null; delayMs: number; azureCode?: string };

/**
 * Sleeps `delayMs` before the next try; for a request naming its
 * `resource`, logs the wait at `info` first (`<log>.waiting`: the reason,
 * the HTTP status or Azure's code when there was one, the next try and of
 * how many when the tries are counted, when it goes) and `<log>.trying`
 * after, for the deploy screen.
 */
export async function waitToResend<Reason extends string>(deps: SendDeps, service: Pick<Service, "log">, request: { resource?: string | undefined }, wait: ResendWait<Reason>): Promise<void> {
  const resource = request.resource;

  if (resource !== undefined) {
    const fields: LogFields = { resource, reason: wait.reason };

    if (wait.status !== null) fields["status"] = wait.status;

    if (wait.azureCode !== undefined) fields["azureCode"] = wait.azureCode;

    if (wait.of !== null) {
      fields["try"] = wait.attempt + 1;
      fields["of"] = wait.of;
    }

    fields["retryAt"] = new Date(deps.clock.now() + wait.delayMs).toISOString();
    deps.logger.log("info", `${service.log}.waiting`, fields);
  }

  await deps.clock.sleep(wait.delayMs);

  if (resource !== undefined) deps.logger.log("info", `${service.log}.trying`, { resource });
}

/**
 * Whether a request that never got its whole answer is worth sending again:
 * a reset, a refused connection, a body that broke off, a timeout. A name
 * lookup that failed (`syscall: getaddrinfo`, ENOTFOUND or EAI_AGAIN) is
 * not: Bun 1.4.3's fetch rejects so for a host a firewall blocks and for a
 * name that doesn't exist (observed 2026-12-02), and an offline machine
 * fails the lookup too, so the person hears at once rather than after
 * every try.
 */
function resendableNetworkError(error: Error): boolean {
  if (!(error instanceof AzineError) || error.code !== "NETWORK_UNREACHABLE") return false;

  const cause = z.object({ code: z.string().optional(), syscall: z.string().optional() }).safeParse(error.cause);

  if (!cause.success) return true;

  // A certificate the machine doesn't trust fails every try the same way.
  if (untrustedCertificate(error)) return false;

  return cause.data.syscall !== "getaddrinfo" && cause.data.code !== "ENOTFOUND" && cause.data.code !== "EAI_AGAIN";
}

async function fetchOnce(deps: SendDeps, service: Service, { method, url, body, signal }: Pick<SendRequest, "method" | "url" | "body" | "signal">): Promise<SentResponse> {
  const token = await deps.credential.getToken(service.scope).catch((cause: Error) => {
    if (cause instanceof AzineError) throw cause;

    throw new AzineError("AUTH_FAILED", `${service.tokenRefused}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  });

  if (token === null) throw new AzineError("AUTH_REQUIRED", `The login gave azine no token for ${service.name}`);

  const headers = new Headers({ authorization: `Bearer ${token.token}`, accept: "application/json" });

  if (body !== undefined) headers.set("content-type", "application/json");

  // Redirects aren't followed: one would carry the token wherever the service pointed. A 3xx reaches the caller as a refusal.
  return fetchAnswer(deps.fetch, new Request(url, { method, headers, body: body === undefined ? null : JSON.stringify(body), redirect: "manual", signal: signal ?? null }), signal);
}

/**
 * Sends `request` once and reads its answer whole, the GitHub client's
 * fetch too: a host that can't be reached, or an answer cut off, is
 * NETWORK_UNREACHABLE naming the host; once `signal` is aborted, the
 * abort's reason throws instead.
 */
export async function fetchAnswer(fetch: EngineDeps["fetch"], request: Request, signal: AbortSignal | undefined): Promise<SentResponse> {
  const host = new URL(request.url).host;

  const response = await fetch(request).catch((cause: Error) => {
    signal?.throwIfAborted();

    throw new AzineError("NETWORK_UNREACHABLE", `Could not reach ${host}: ${cause.message}`, { details: { host }, cause });
  });

  const text = await response.text().catch((cause: Error) => {
    signal?.throwIfAborted();

    throw new AzineError("NETWORK_UNREACHABLE", `Lost the connection to ${host} while reading its answer: ${cause.message}`, {
      details: { host },
      cause,
    });
  });

  return { status: response.status, headers: response.headers, text };
}

/** Wait before the next attempt when the service names none: 1 s, doubling, at most 30 s. */
export function backoff(attempt: number): number {
  return Math.min(1_000 * 2 ** (attempt - 1), 30_000);
}

/** The service's requested wait in milliseconds, from `Retry-After` (seconds or an HTTP date) or `retry-after-ms`. */
export function retryAfter(headers: Headers, now: number): number | null {
  const milliseconds = headers.get("retry-after-ms") ?? headers.get("x-ms-retry-after-ms");

  if (milliseconds !== null && Number.isFinite(Number(milliseconds))) return Math.max(0, Number(milliseconds));

  const value = headers.get("retry-after");

  if (value === null) return null;

  if (/^\d+$/.test(value.trim())) return Number(value) * 1_000;

  const date = Date.parse(value);

  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/** JSON.parse that returns null for text that isn't JSON. */
export function parseJson(text: string): Json {
  try {
    return z.json().parse(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * A try that never got its answer, as a client catches it: the error, to
 * send the request again, when it is a network error (`resendableNetworkError`)
 * on a request that may go twice (`resendable`) with tries left; thrown
 * otherwise. `send` and the GitHub client share it.
 */
export function lostToNetwork(error: Error, resendable: boolean, attempt: number, maxAttempts: number): AzineError {
  if (!resendable || !(error instanceof AzineError) || !resendableNetworkError(error) || attempt >= maxAttempts) throw error;

  return error;
}

/** Logs a try lost to the network as `<log>.retry` and gives the backoff before the next. */
export function networkRetry(deps: Pick<SendDeps, "logger">, log: string, request: { method: string; path: string }, attempt: number, error: AzineError): number {
  const delayMs = backoff(attempt);

  deps.logger.log("debug", `${log}.retry`, { method: request.method, path: request.path, reason: networkReason, attempt, delayMs, error: error.message });

  return delayMs;
}
