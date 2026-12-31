import { AzineError } from "@azine/engine";
import { z } from "zod";

import { runTool, toolRefusal } from "./tool.ts";
import { cachedCredential, parseJson } from "./token.ts";

import type { Io } from "../cli.ts";
import type { LoginSource } from "./logins.ts";

const accounts = z.array(
  z.object({
    /** The subscription; absent in a stand-in, which then lists none. */
    id: z.string().optional(),
    isDefault: z.boolean(),
    tenantId: z.string(),
    user: z.object({ name: z.string(), type: z.string() }),
  }),
);

const accessToken = z.object({
  accessToken: z.string(),
  /** Seconds since the epoch; az 2.54 and later. */
  expires_on: z.number().optional(),
  /** Local time without a zone, in older az. */
  expiresOn: z.string(),
});

/**
 * The user's own `az login`, reused as it is: azine asks az for each token
 * and never touches az's session. Who it is comes from `az account list`,
 * which reads az's files without going to the network.
 */
export function azSource(io: Pick<Io, "env" | "clock">): LoginSource {
  /** A token of az's default sign-in, or of the one `subscription` belongs to (az's default stays as it is). */
  const fetchToken = async (scope: string, subscription?: string) => {
    const of = subscription === undefined ? [] : ["--subscription", subscription];
    const result = await runTool(["az", "account", "get-access-token", "--scope", scope, "--output", "json", ...of], io.env, { timeoutCode: "AUTH_FAILED" });

    if (result === null) throw new AzineError("AUTH_REQUIRED", "az is no longer installed");

    if (result.exitCode !== 0) throw toolRefusal("az", result.stderr);

    const token = accessToken.safeParse(parseJson(result.stdout));

    if (!token.success) throw new AzineError("AUTH_FAILED", "az gave a token azine can't read", { hint: "run az account get-access-token to see what az answers, then the same command again" });

    return { token: token.data.accessToken, expiresOnTimestamp: token.data.expires_on === undefined ? Date.parse(token.data.expiresOn) : token.data.expires_on * 1_000 };
  };

  return {
    name: "az",
    async find() {
      const result = await runTool(["az", "account", "list", "--output", "json"], io.env, { timeoutCode: "AUTH_FAILED" });

      if (result === null || result.exitCode !== 0) return null;

      const parsed = accounts.safeParse(parseJson(result.stdout));
      const current = parsed.success ? (parsed.data.find((account) => account.isDefault) ?? parsed.data[0]) : undefined;

      if (!parsed.success || current === undefined) return null;

      // az lists the subscriptions of all its sign-ins, but its default token is one account's in one tenant: Resource Manager
      // refuses it for a subscription of another tenant ("InvalidAuthenticationTokenTenant": "Get access token for the appropriate tenant",
      // https://learn.microsoft.com/azure/azure-resource-manager/troubleshooting/common-deployment-errors).
      const isCurrent = (account: (typeof parsed.data)[number]) => account.tenantId === current.tenantId && account.user.name.toLowerCase() === current.user.name.toLowerCase();

      return {
        id: "az",
        source: "az",
        account: current.user.name,
        subscriptions: parsed.data.flatMap((account) => (isCurrent(account) ? (account.id ?? []) : [])),
        otherSignIns: parsed.data.flatMap((account) => {
          const { id } = account;

          if (id === undefined || isCurrent(account)) return [];

          return [{ subscription: id, login: { id: "az", source: "az" as const, account: account.user.name, tenants: [account.tenantId], credential: cachedCredential(io.clock, (scope) => fetchToken(scope, id)) } }];
        }),
        tenants: [...new Set([current.tenantId, ...parsed.data.map((account) => account.tenantId)])],
        credential: cachedCredential(io.clock, (scope) => fetchToken(scope)),
      };
    },
  };
}

/** The command that makes the sign-in `subscription` belongs to az's default (https://learn.microsoft.com/cli/azure/account#az-account-set). */
export function azSwitchCommand(subscription: string): string {
  return `az account set --subscription ${subscription}`;
}

/** Runs `azSwitchCommand`, which only a person's yes may lead to: null once done, else what az said. */
export async function switchAz(io: Pick<Io, "env">, subscription: string): Promise<string | null> {
  const result = await runTool(["az", "account", "set", "--subscription", subscription], io.env, { timeoutCode: "AUTH_FAILED" });

  if (result === null) return "az is no longer installed";

  return result.exitCode === 0 ? null : result.stderr.replace(/^ERROR:\s*/, "").trim().slice(0, 400);
}
