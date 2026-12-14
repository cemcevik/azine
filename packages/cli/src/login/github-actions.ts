import { AzineError } from "@azine/engine";
import { z } from "zod";

import { requestToken } from "./entra.ts";
import { cachedCredential, jwtPayload, parseJson } from "./token.ts";

import type { Io } from "../cli.ts";
import type { LoginSource } from "./logins.ts";
import type { AccessToken, CloudProfile } from "@azine/engine";

// The login source "GitHub Actions": on a
// GitHub runner azine asks GitHub's OIDC endpoint for a token naming this
// run and hands it to Entra as the CI identity's client assertion, with no
// secret and no az. A new GitHub token is fetched for each
// exchange, so a deploy that outlasts one still finishes.

/** The audience Entra's federated credentials take (Learn, "Workload identity federation"). */
const tokenExchangeAudience = "api://AzureADTokenExchange";

/** The variables the login needs: the CI identity (azine-action exports them) and the run's OIDC endpoint (GitHub sets them with `id-token: write`). */
const needed = ["AZINE_CLIENT_ID", "AZINE_TENANT_ID", "ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"] as const;

// GitHub's answer: `{"value": "<JWT>"}` (GitHub's docs, "OpenID Connect", "Updating your actions for OIDC"; actions/toolkit's getIDToken reads `value`; the one key a runner's endpoint sent, observed 2026-11-30).
const githubAnswer = z.object({ value: z.string().min(1) });

const subjectClaim = z.object({ sub: z.string() });

/** Entra's answers for a GitHub token it won't exchange: no trust rule matches its subject, or the CI identity is gone (as for a deleted service principal, 2026-11-08). */
const refusedAs = new Map([
  ["AADSTS700213", "no trust rule on it matches that subject"],
  ["AADSTS700016", "Entra no longer has that identity"],
]);

const ciUpdateHint = "a Project group's Owner runs azine ci update, which makes the CI identities' trust rules again; a pull request's run never signs in as production's CI identity";

/** Whether azine runs on a GitHub Actions runner: CI mode. */
export function inCiMode(env: Record<string, string | undefined>): boolean {
  return env.GITHUB_ACTIONS === "true";
}

/** The id the CI identity's login is found again under, in a deploy's driver. */
function githubActionsId(tenant: string, clientId: string): string {
  return `github-actions:${tenant.toLowerCase()}:${clientId.toLowerCase()}`;
}

/**
 * The CI identity `AZINE_CLIENT_ID` names, signed in with this run's
 * GitHub OIDC token. Any variable missing is GITHUB_OIDC_UNAVAILABLE,
 * before anything is sent.
 */
export function githubActionsSource(cloud: CloudProfile, io: Pick<Io, "env" | "fetch" | "clock">): LoginSource {
  return {
    name: "github-actions",
    find() {
      const value = (name: (typeof needed)[number]) => io.env[name] ?? "";
      const missing = needed.filter((name) => value(name) === "");

      if (missing.length > 0) {
        throw new AzineError("GITHUB_OIDC_UNAVAILABLE", `azine can't sign in from this GitHub Actions run: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set`, {
          details: { missing },
          hint: "give the workflow's job permissions: id-token: write and run azine through azine-action, which sets AZINE_CLIENT_ID and AZINE_TENANT_ID; a pull request from a fork gets no OIDC token, so its run can't sign in",
        });
      }

      const [clientId, tenant] = [value("AZINE_CLIENT_ID"), value("AZINE_TENANT_ID")];
      const endpoint = { url: value("ACTIONS_ID_TOKEN_REQUEST_URL"), token: value("ACTIONS_ID_TOKEN_REQUEST_TOKEN") };

      const fetchToken = async (scope: string): Promise<AccessToken> => {
        const assertion = await githubToken(io, endpoint);

        const form = { client_id: clientId, scope, client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: assertion };

        return requestToken(io, cloud, tenant, form, "check AZINE_CLIENT_ID and AZINE_TENANT_ID against the CI identity azine ci init made, then run the job again").catch((error: Error) => {
          const aadsts = z.string().safeParse(error instanceof AzineError ? error.details?.aadsts : undefined).data;
          const why = aadsts === undefined ? undefined : refusedAs.get(aadsts);

          if (why === undefined || aadsts === undefined) throw error;

          const subject = subjectOf(assertion);

          throw new AzineError("AUTH_FAILED", `Entra refused this run's GitHub token (subject ${subject}) for the CI identity ${clientId}: ${why} (${aadsts})`, {
            hint: ciUpdateHint,
            details: { aadsts, subject, clientId },
            cause: error,
          });
        });
      };

      return Promise.resolve({ id: githubActionsId(tenant, clientId), source: "github-actions", account: clientId, tenants: [tenant], credential: cachedCredential(io.clock, fetchToken) });
    },
  };
}

/**
 * A new GitHub OIDC token for this run, audience `api://AzureADTokenExchange`:
 * `GET <ACTIONS_ID_TOKEN_REQUEST_URL>&audience=…` with the request token as
 * a bearer (GitHub's docs, "OpenID Connect"; a runner's endpoint answered it,
 * observed 2026-11-30). The answer's body is never quoted: it may hold the token.
 */
async function githubToken(io: Pick<Io, "fetch">, endpoint: { url: string; token: string }): Promise<string> {
  const url = new URL(endpoint.url);

  url.searchParams.set("audience", tokenExchangeAudience);

  const unreachable = (cause: Error) => {
    throw new AzineError("NETWORK_UNREACHABLE", `Could not reach GitHub's OIDC endpoint ${url.host}: ${cause.message}`, { details: { host: url.host }, cause });
  };

  const response = await io.fetch(new Request(url.href, { headers: { authorization: `bearer ${endpoint.token}`, accept: "application/json" }, redirect: "manual" })).catch(unreachable);
  const answer = githubAnswer.safeParse(parseJson(await response.text().catch(unreachable)));

  if (response.status === 429 || response.status >= 500) {
    throw new AzineError("AUTH_FAILED", `GitHub's OIDC endpoint answered with HTTP ${response.status}`, { details: { host: url.host, status: response.status }, retryable: true, hint: "run the job again in a few minutes" });
  }

  if (!response.ok || !answer.success) {
    throw new AzineError("AUTH_FAILED", `GitHub gave this run no OIDC token (HTTP ${response.status})`, {
      details: { host: url.host, status: response.status },
      hint: "give the workflow's job permissions: id-token: write, then run the job again",
    });
  }

  return answer.data.value;
}

/** The subject a GitHub token names (its `sub`), as the trust rules match it; "an unreadable subject" for a token that isn't a JWT. */
function subjectOf(token: string): string {
  return jwtPayload(token, subjectClaim)?.sub ?? "an unreadable subject";
}
