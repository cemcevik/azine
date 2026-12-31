import { z } from "zod";

import { AzineError, issuesText } from "../errors.ts";
import { parseJson, send } from "../http/send.ts";

import type { CloudProfile } from "../cloud.ts";
import type { Json, SendDeps, SentResponse, Service } from "../http/send.ts";

type Method = "GET" | "POST" | "PATCH" | "DELETE";

/** What the Graph client needs from the engine's injected dependencies: the same as ARM's, so its token comes from the same login. */
export type GraphDeps = SendDeps;

/** Graph's error body: `{"error":{"code","message"}}` (Learn, "Microsoft Graph error responses and resource types", read 2026-11-19). */
const graphErrorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/** Graph's refusal for missing rights: a locked tenant's create, a registration the login doesn't own. */
const requestDenied = "Authorization_RequestDenied";

/** How many times a throttled or failed request is sent before its answer reaches the caller. */
const maxAttempts = 6;

/** The one Graph POST that only reads (`directoryObjects/getByIds`), which a network error sends again like a GET. */
const readingPosts = /^\/v1\.0\/directoryObjects\/getByIds$/;

/** The longest Retry-After waited out; Graph asking for longer reaches the caller. */
const maxRetryWaitMs = 60_000;

/**
 * azine's own client for Microsoft Graph, the port beside ARM's:
 * GET, POST, PATCH and DELETE on a `/v1.0/…` path, with a token for Graph
 * from the same credential the ARM client uses. Throttling (429) and
 * Graph's own failures (5xx) are retried after its `Retry-After`. A refusal
 * reaches the caller as an AzineError with Graph's code in
 * `details.graphCode`: `PERMISSION_DENIED` for a 403, `AZURE_OPERATION_FAILED`
 * otherwise.
 */
export class GraphClient {
  readonly #deps: GraphDeps;
  readonly #cloud: CloudProfile;
  readonly #signal: AbortSignal | undefined;

  constructor(deps: GraphDeps, cloud: CloudProfile, options: { signal?: AbortSignal } = {}) {
    this.#deps = deps;
    this.#cloud = cloud;
    this.#signal = options.signal;
  }

  /** The object at `path`, or null when Graph answers 404. */
  async get<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
    const response = await this.#send("GET", path);

    if (response.status === 404) return null;

    return this.#parsed("GET", path, response, schema);
  }

  /** Every item of the collection at `path` (with its query), following `@odata.nextLink` on Graph's own origin. */
  async list<T>(path: string, schema: z.ZodType<T>): Promise<T[]> {
    const page = z.object({ value: z.array(schema), "@odata.nextLink": z.string().nullish() });
    const items: T[] = [];
    let next: string | null = path;

    while (next !== null) {
      const response = await this.#send("GET", next);
      const parsed = this.#parsed("GET", path, response, page);

      items.push(...parsed.value);

      const link = parsed["@odata.nextLink"];

      next = link === undefined || link === null ? null : this.#pathOf(link);
    }

    return items;
  }

  /** Creates an object or runs an action at `path`; returns Graph's answer. */
  async post<T>(path: string, body: Json, schema: z.ZodType<T>): Promise<T> {
    return this.#parsed("POST", path, await this.#send("POST", path, body), schema);
  }

  /** Changes part of the object at `path`; Graph answers 204. */
  async patch(path: string, body: Json): Promise<void> {
    await this.#send("PATCH", path, body);
  }

  /** Deletes the object at `path`; one already gone counts as deleted. */
  async delete(path: string): Promise<void> {
    await this.#send("DELETE", path, undefined, { gone: true });
  }

  /**
   * Who Graph sees this login as, read from its Graph token's claims (not
   * verified: azine only compares and shows them): `oid`, its object ID in
   * the tenant, which an owners list names; and a name a person knows it
   * by, a person's sign-in name or a service principal's display name
   * (Learn, "Access token claims reference": `oid`, `upn`,
   * `preferred_username`, `appid`; `app_displayname` as azine's env record
   * reads it). `kind`: a person (`user`), or a service principal or
   * managed identity; `scp` is "only included for user tokens" (same page,
   * read 2026-11-21), and `idtyp` names it when the token carries it.
   */
  async identity(): Promise<LoginIdentity> {
    const token = await this.#deps.credential.getToken(this.#cloud.graphScope);
    const parsed = tokenClaims.safeParse(decodedClaims(token?.token ?? ""));
    const claims = parsed.success ? parsed.data : {};
    const objectId = claims.oid ?? "";
    const kind = isPersonToken(claims) ? "user" : "service-principal";

    return { objectId, tenantId: claims.tid ?? "", kind, name: claims.upn ?? claims.preferred_username ?? claims.unique_name ?? claims.app_displayname ?? claims.appid ?? objectId };
  }

  /** The application permissions this login's Graph token carries (`roles`; Learn, "Access token claims reference": an app token's); none for a person's. */
  async appRoles(): Promise<string[]> {
    const token = await this.#deps.credential.getToken(this.#cloud.graphScope);
    const parsed = z.object({ roles: z.array(z.string()) }).safeParse(decodedClaims(token?.token ?? ""));

    return parsed.success ? parsed.data.roles : [];
  }

  /** A directory object's address on this cloud's Graph, as a `$ref` body's `@odata.id` names it (Learn, "Add owner": `https://graph.microsoft.com/v1.0/directoryObjects/{id}`). */
  directoryObjectUrl(objectId: string): string {
    return `${new URL(this.#cloud.graphEndpoint).origin}/v1.0/directoryObjects/${encodeURIComponent(objectId)}`;
  }

  /** Entra's page that asks an administrator to approve `scope` for the whole tenant, one of this cloud's Entra pages (Learn, "Admin consent on the Microsoft identity platform", read 2026-12-28). `redirect` must be on the registration. */
  adminConsentUrl(tenantId: string, clientId: string, scope: string, redirect: string): string {
    const value = encodeURIComponent;

    return `${new URL(this.#cloud.entraPagesEndpoint).origin}/${value(tenantId)}/v2.0/adminconsent?client_id=${value(clientId)}&scope=${value(scope)}&redirect_uri=${value(redirect)}`;
  }

  /** A `@odata.nextLink` as a path, refused unless it is on Graph's own origin: the token goes nowhere else. */
  #pathOf(link: string): string {
    const origin = new URL(this.#cloud.graphEndpoint).origin;

    if (!URL.canParse(link) || new URL(link).origin !== origin) throw new AzineError("AZURE_OPERATION_FAILED", `Microsoft Graph pointed outside ${origin}: ${link}`);

    const url = new URL(link);

    return `${url.pathname}${url.search}`;
  }

  #parsed<T>(method: Method, path: string, response: { status: number; text: string }, schema: z.ZodType<T>): T {
    const parsed = schema.safeParse(response.text === "" ? null : parseJson(response.text));

    if (!parsed.success) throw new AzineError("AZURE_OPERATION_FAILED", `Microsoft Graph answered ${method} ${pathOnly(path)} with a body azine can't read: ${issuesText(parsed.error)}`);

    return parsed.data;
  }

  async #send(method: Method, path: string, body?: Json, options: { gone?: boolean } = {}): Promise<SentResponse> {
    if (!path.startsWith("/") || path.startsWith("//")) throw new AzineError("INTERNAL_ERROR", `A Graph path starts with a single /, got ${path}`);

    const response = await send(this.#deps, graphService(this.#cloud), {
      method,
      url: `${new URL(this.#cloud.graphEndpoint).origin}${path}`,
      body,
      logPath: pathOnly(path),
      maxAttempts,
      maxRetryWaitMs,
      retryReason: (answer) => (answer.status === 429 ? "throttled" : answer.status >= 500 ? "server error" : null),
      // A network error sends a read, a PATCH (it sets fields to a value) or a DELETE (a second one answers 404, gone) again; never a POST that makes something.
      resendOnNetworkError: method !== "POST" || readingPosts.test(pathOnly(path)),
      signal: this.#signal,
    });

    if (response.status >= 200 && response.status < 300) return response;

    if (response.status === 404 && (method === "GET" || options.gone === true)) return response;

    throw refusal(method, path, response);
  }
}

/** Graph as the send core signs it and names it. */
function graphService(cloud: CloudProfile): Service {
  return { scope: cloud.graphScope, log: "graph", name: "Microsoft Graph", tokenRefused: "The login was refused a token for Microsoft Graph" };
}

/** The claims `identity` reads from a token. */
const tokenClaims = z.object({
  oid: z.string().optional(),
  tid: z.string().optional(),
  upn: z.string().optional(),
  preferred_username: z.string().optional(),
  unique_name: z.string().optional(),
  app_displayname: z.string().optional(),
  appid: z.string().optional(),
  scp: z.string().optional(),
  idtyp: z.string().optional(),
});

/**
 * Whether a token is a person's (delegated) rather than a service
 * principal's or managed identity's: `idtyp` says so when the token
 * carries it, else `scp`, "only included for user tokens" (Learn, "Access
 * token claims reference", read 2026-11-21).
 */
export function isPersonToken(claims: { idtyp?: string | undefined; scp?: string | undefined }): boolean {
  return claims.idtyp === "user" || (claims.idtyp !== "app" && claims.scp !== undefined);
}

/** Who Graph sees a login as (`GraphClient.identity`). */
export type LoginIdentity = { objectId: string; name: string; tenantId: string; kind: "user" | "service-principal" };

/** A JWT's payload as JSON; null for a token that isn't one. Plain `atob`, so the engine needs no `node:*`. */
export function decodedClaims(token: string): Json {
  const payload = token.split(".")[1];

  if (payload === undefined) return null;

  try {
    const base64 = payload.replaceAll("-", "+").replaceAll("_", "/");
    const bytes = Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), (char) => char.charCodeAt(0));

    return parseJson(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/** A path without its query, for messages and the log: a `$filter` can name a person. */
function pathOnly(path: string): string {
  return path.split("?")[0] ?? path;
}

/** Graph's refusal as an AzineError: Graph's code and the status in its details. */
function refusal(method: Method, path: string, response: { status: number; text: string }): AzineError {
  const parsed = graphErrorBody.safeParse(parseJson(response.text));
  const code = parsed.success ? parsed.data.error.code : null;
  const message = parsed.success ? parsed.data.error.message : `HTTP ${response.status}`;
  const details = { request: `${method} ${pathOnly(path)}`, status: response.status, graphCode: code };

  if (response.status === 401) return new AzineError("AUTH_FAILED", `Microsoft Graph refused the login's token: ${message}`, { details });

  if (response.status === 403) return new AzineError("PERMISSION_DENIED", `Microsoft Graph refused ${method} ${pathOnly(path)}: ${message}`, { details });

  return new AzineError("AZURE_OPERATION_FAILED", `Microsoft Graph answered ${method} ${pathOnly(path)} with ${code ?? `HTTP ${response.status}`}: ${message}`, { details, retryable: response.status === 429 || response.status >= 500 });
}

/** Whether an error is Graph refusing for missing rights (`Authorization_RequestDenied`). */
export function isRequestDenied(error: Error): boolean {
  return error instanceof AzineError && error.code === "PERMISSION_DENIED" && error.details?.graphCode === requestDenied;
}
