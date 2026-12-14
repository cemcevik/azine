import { AzineError } from "@azine/engine";
import { z } from "zod";

import { cachedCredential, parseJson, resourceOf, tokenIdentity } from "./token.ts";

import type { Io } from "../cli.ts";
import type { LoginSource } from "./logins.ts";
import type { CloudProfile } from "@azine/engine";

// Azure's instance metadata service, on every Azure VM; it answers in milliseconds.
const imdsAddress = "http://169.254.169.254";
const imds = `${imdsAddress}/metadata/identity/oauth2/token`;
const imdsTimeoutMs = 2_000;

// `expires_on` is seconds since the epoch, or a date in older App Service API versions; read as ms.
const tokenResponse = z.object({
  access_token: z.string(),
  expires_on: z.union([
    z.number().transform((seconds) => seconds * 1_000),
    z.string().regex(/^\d+$/).transform((seconds) => Number(seconds) * 1_000),
    z.string().transform((date) => Date.parse(date)).pipe(z.number().refine((ms) => !Number.isNaN(ms))),
  ]),
});

const refusal = z.object({ error_description: z.string() });

const notOnAzure = "run az login, or pass --service-principal with its flags, then run the same command again";

/**
 * This machine's managed identity (system-assigned, or the user-assigned one
 * `clientId` names). App Service and Container Apps hand it out through
 * `IDENTITY_ENDPOINT`; a VM through the instance metadata service. Off Azure
 * neither answers, which is AUTH_REQUIRED pointing to the other logins.
 */
export function managedIdentitySource(cloud: CloudProfile, clientId: string | undefined, io: Pick<Io, "env" | "fetch" | "clock">): LoginSource {
  const fetchToken = async (scope: string) => {
    const { IDENTITY_ENDPOINT: endpoint, IDENTITY_HEADER: header } = io.env;
    const appService = endpoint !== undefined && header !== undefined;
    const url = new URL(appService ? endpoint : imds);

    url.searchParams.set("api-version", appService ? "2019-08-01" : "2018-02-01");
    url.searchParams.set("resource", resourceOf(scope));

    if (clientId !== undefined) url.searchParams.set("client_id", clientId);

    const request = new Request(url.href, {
      headers: appService ? { "x-identity-header": header } : { metadata: "true" },
      signal: AbortSignal.timeout(imdsTimeoutMs),
    });

    const response = await io.fetch(request).catch((cause: Error) => {
      // IDENTITY_ENDPOINT is only set on Azure, so there an endpoint that doesn't answer is a network failure, not a laptop.
      if (appService) {
        throw new AzineError("NETWORK_UNREACHABLE", `The managed identity endpoint ${url.host} didn't answer: ${cause.message}`, { details: { host: url.host }, cause });
      }

      throw new AzineError("AUTH_REQUIRED", `No managed identity answered at ${url.host}: azine is not running on Azure compute with a managed identity (${cause.message})`, {
        hint: notOnAzure,
        cause,
      });
    });

    const body = parseJson(await response.text().catch(() => ""));

    // Something else at the metadata address (another cloud's metadata service) answers, but not as Azure does.
    if (!appService && (response.status === 404 || body === null)) {
      throw new AzineError("AUTH_REQUIRED", `What answered at ${url.host} is not Azure's instance metadata service (HTTP ${response.status}): azine is not running on Azure compute`, { hint: notOnAzure });
    }

    if (response.status === 429 || response.status >= 500) {
      throw new AzineError("AZURE_OPERATION_FAILED", `The managed identity endpoint ${url.host} answered with HTTP ${response.status}`, {
        details: { host: url.host, status: response.status },
        retryable: true,
      });
    }

    // The body is never quoted: it may hold the token.
    if (!response.ok) {
      const description = refusal.safeParse(body);

      throw new AzineError("AUTH_FAILED", `The managed identity gave no token (HTTP ${response.status})${description.success ? `: ${description.data.error_description.slice(0, 300)}` : ""}`, {
        hint:
          clientId === undefined
            ? "assign a managed identity to this Azure resource, or pass --client-id for a user-assigned one, then run the same command again"
            : "check that --client-id names an identity assigned to this Azure resource, then run the same command again",
      });
    }

    const token = tokenResponse.safeParse(body);

    if (!token.success) {
      throw new AzineError("AUTH_FAILED", `The managed identity endpoint ${url.host} answered without an access_token and an expires_on azine can read`, {
        hint: "check that this machine's managed identity endpoint is Azure's, then run the same command again",
      });
    }

    return { token: token.data.access_token, expiresOnTimestamp: token.data.expires_on };
  };

  return {
    name: "managed-identity",
    async find() {
      const credential = cachedCredential(io.clock, fetchToken);
      // The first token says which tenant the identity lives in.
      const token = await credential.getToken(cloud.armScope);
      const { tenant } = tokenIdentity(token?.token ?? "");

      return { id: managedIdentityId(clientId), source: "managed-identity", account: clientId ?? "managed identity", tenants: tenant === undefined ? [] : [tenant], credential };
    },
  };
}

/** The id a managed identity is found again under: system-assigned, or the user-assigned one's client ID. */
export function managedIdentityId(clientId: string | undefined): string {
  return clientId === undefined ? "managed-identity" : `managed-identity:${clientId.toLowerCase()}`;
}

/**
 * Whether this machine is Azure compute with a managed identity endpoint:
 * IDENTITY_ENDPOINT is set, or the instance metadata service answers
 * within about a second.
 */
export async function onAzureCompute(io: Pick<Io, "env" | "fetch">): Promise<boolean> {
  if ((io.env.IDENTITY_ENDPOINT ?? "") !== "") return true;

  const answer = await io.fetch(new Request(`${imdsAddress}/metadata/instance?api-version=2021-02-01`, { headers: { metadata: "true" }, signal: AbortSignal.timeout(1_000) })).catch(() => null);

  return answer?.ok === true;
}
