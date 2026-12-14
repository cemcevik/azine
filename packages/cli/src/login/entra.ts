import { AzineError } from "@azine/engine";
import { z } from "zod";

import { parseJson } from "./token.ts";

import type { Io } from "../cli.ts";
import type { AccessToken, CloudProfile } from "@azine/engine";

const tokenResponse = z.object({ access_token: z.string(), expires_in: z.coerce.number() });

const entraRefusal = z.object({
  error: z.string(),
  error_description: z.string().optional(),
  error_codes: z.array(z.number()).optional(),
});

// Entra's codes for a sign-in that needs a fresh MFA or other interaction.
const interactionCodes = new Set(["AADSTS50076", "AADSTS50079", "AADSTS50158", "AADSTS50097"]);

/** The first AADSTS code in a text, if Entra gave one. */
export function aadstsOf(text: string): string | undefined {
  return /AADSTS\d+/.exec(text)?.[0];
}

/** The AADSTS code says the sign-in needs a fresh MFA or other interaction. */
export function needsInteraction(aadsts: string | undefined): aadsts is string {
  return aadsts !== undefined && interactionCodes.has(aadsts);
}

/** Entra's description without the trace and correlation IDs it ends with, which only Microsoft support can use. */
export function withoutTrace(description: string): string {
  return description.split(/\s+Trace ID:/)[0] ?? "";
}

/** Entra's token endpoint for a tenant, on the cloud's authority. */
export function tokenEndpoint(cloud: CloudProfile, tenant: string): string {
  return `${cloud.authorityHost}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
}

/**
 * Asks Entra for an app-only token (the client credentials grant) with the
 * client's secret or assertion in `form`. A refusal is AUTH_FAILED with
 * Entra's AADSTS code; a host that can't be reached, NETWORK_UNREACHABLE.
 */
export async function requestToken(io: Pick<Io, "fetch" | "clock">, cloud: CloudProfile, tenant: string, form: Record<string, string>, hint: string): Promise<AccessToken> {
  const url = tokenEndpoint(cloud, tenant);
  const host = new URL(url).host;

  const unreachable = (what: string) => (cause: Error) => {
    throw new AzineError("NETWORK_UNREACHABLE", `${what} ${host}: ${cause.message}`, { details: { host }, cause });
  };

  const response = await io.fetch(new Request(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ grant_type: "client_credentials", ...form }).toString(),
    redirect: "manual",
  })).catch(unreachable("Could not reach"));

  const text = await response.text().catch(unreachable("Lost the connection to"));
  const body = parseJson(text);

  if (response.ok) {
    const token = tokenResponse.safeParse(body);

    if (token.success) return { token: token.data.access_token, expiresOnTimestamp: io.clock.now() + token.data.expires_in * 1_000 };

    throw new AzineError("AUTH_FAILED", `Entra answered ${host} with a token azine can't read`, { hint });
  }

  const refusal = entraRefusal.safeParse(body);

  if (response.status === 429 || response.status >= 500) {
    throw new AzineError("AZURE_OPERATION_FAILED", `Entra answered with HTTP ${response.status}`, {
      details: { host, status: response.status },
      retryable: true,
    });
  }

  if (!refusal.success) throw new AzineError("AUTH_FAILED", `Entra refused the login with HTTP ${response.status}`, { hint, details: { host, status: response.status } });

  const description = withoutTrace(refusal.data.error_description ?? refusal.data.error);
  const code = refusal.data.error_codes?.[0];

  throw new AzineError("AUTH_FAILED", `Entra refused the login: ${description}`, {
    hint,
    details: code === undefined ? { error: refusal.data.error } : { aadsts: `AADSTS${code}` },
  });
}
