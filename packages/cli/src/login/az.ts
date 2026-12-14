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
  const fetchToken = async (scope: string) => {
    const result = await runTool(["az", "account", "get-access-token", "--scope", scope, "--output", "json"], io.env, { timeoutCode: "AUTH_FAILED" });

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

      return {
        id: "az",
        source: "az",
        account: current.user.name,
        subscriptions: parsed.data.flatMap((account) => account.id ?? []),
        tenants: [...new Set([current.tenantId, ...parsed.data.map((account) => account.tenantId)])],
        credential: cachedCredential(io.clock, fetchToken),
      };
    },
  };
}
