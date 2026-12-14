import { z } from "zod";

import type { HostClock } from "../cli.ts";
import type { AccessToken, CloudProfile, EnvWriter, Json, TokenCredential } from "@azine/engine";

// A token this close to expiring is fetched anew rather than handed out.
const expiryMarginMs = 5 * 60_000;

/**
 * A credential that asks `fetchToken` once per scope and reuses the token
 * until shortly before it expires by the host's `clock`; `seed` holds
 * tokens already fetched.
 * Requests made while a token is being fetched wait for that one, so
 * parallel ARM calls start one az or Entra request, not one each.
 */
export function cachedCredential(clock: Pick<HostClock, "now">, fetchToken: (scope: string) => Promise<AccessToken>, seed: [string, AccessToken][] = []): TokenCredential {
  const tokens = new Map<string, AccessToken>(seed);
  const pending = new Map<string, Promise<AccessToken>>();

  return {
    async getToken(scopes) {
      const scope = [scopes].flat().join(" ");
      const cached = tokens.get(scope);

      if (cached !== undefined && cached.expiresOnTimestamp - expiryMarginMs > clock.now()) return cached;

      const inFlight = pending.get(scope) ?? fetchToken(scope).finally(() => pending.delete(scope));

      pending.set(scope, inFlight);

      const token = await inFlight;

      tokens.set(scope, token);

      return token;
    },
  };
}

/** JSON.parse that returns null for text that isn't JSON. */
export function parseJson(text: string): Json {
  try {
    return z.json().parse(JSON.parse(text));
  } catch {
    return null;
  }
}

/** The resource an ARM-style scope names: `https://management.azure.com/.default` → `https://management.azure.com/`. */
export function resourceOf(scope: string): string {
  return scope.replace(/\.default$/, "");
}

const claims = z.object({
  upn: z.string().optional(),
  unique_name: z.string().optional(),
  email: z.string().optional(),
  preferred_username: z.string().optional(),
  appid: z.string().optional(),
  app_displayname: z.string().optional(),
  azp: z.string().optional(),
  oid: z.string().optional(),
  tid: z.string().optional(),
});

/** Who an access token was issued to, and in which tenant; `objectId` is the same whatever name a tool shows. */
export type TokenIdentity = { account: string | undefined; tenant: string | undefined; objectId?: string | undefined };

/** A JWT's payload as `schema` reads it, not verified; null for a token that isn't a JWT or a payload the schema refuses. */
export function jwtPayload<T>(token: string, schema: z.ZodType<T>): T | null {
  return schema.safeParse(parseJson(Buffer.from(token.split(".")[1] ?? "", "base64url").toString())).data ?? null;
}

/** A token's claims; null for a token that isn't a readable JWT. */
function claimsOf(token: string): z.infer<typeof claims> | null {
  return jwtPayload(token, claims);
}

/** A person's name in a token: the upn; a guest, who has none, by the email its unique_name (`live.com#<email>`) carries. */
function personOf(parsed: z.infer<typeof claims>): string | undefined {
  const guest = parsed.unique_name?.includes("#") === true ? (parsed.email ?? parsed.unique_name.slice(parsed.unique_name.lastIndexOf("#") + 1)) : undefined;

  return parsed.upn ?? guest ?? parsed.unique_name ?? parsed.preferred_username;
}

/** The token's identity, read from its claims (not verified: azine only shows them). */
export function tokenIdentity(token: string): TokenIdentity {
  const parsed = claimsOf(token);

  if (parsed === null) return { account: undefined, tenant: undefined };

  return { account: personOf(parsed) ?? parsed.appid ?? parsed.azp ?? parsed.oid, tenant: parsed.tid, objectId: parsed.oid };
}

/** Who a write made with this token is recorded as: a person by name, a service principal by its display name, else its app ID. */
export function tokenWriter(token: string): EnvWriter {
  const parsed = claimsOf(token);

  return { objectId: parsed?.oid ?? "", name: (parsed === null ? undefined : (personOf(parsed) ?? parsed.app_displayname ?? parsed.appid ?? parsed.azp)) ?? "" };
}

/**
 * Who writes through this login: what the env record keeps for each key
 * written. A person by the name in its ARM token. A service principal by
 * its display name, which only a Graph token carries: an app-only ARM
 * token has no `app_displayname`, a Graph token asked for through the same
 * credential has it, with no Graph permission needed (observed 2026-11-30,
 * an app-only token's claims).
 * So the Graph token is asked for only for a service principal, and when
 * it is refused the writer is its app ID.
 */
export async function loginWriter(cloud: CloudProfile, credential: TokenCredential): Promise<EnvWriter> {
  const token = (await credential.getToken(cloud.armScope))?.token ?? "";
  const writer = tokenWriter(token);
  const parsed = claimsOf(token);

  if (parsed === null || personOf(parsed) !== undefined) return writer;

  const graphToken = await credential.getToken(cloud.graphScope).catch(() => null);
  const name = claimsOf(graphToken?.token ?? "")?.app_displayname;

  return name === undefined ? writer : { ...writer, name };
}
