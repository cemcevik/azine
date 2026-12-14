import { join } from "node:path";

import { AzineError } from "@azine/engine";
import { z } from "zod";

import { homeOf } from "../machine-state.ts";
import { plainText, runTool, toolRefusal } from "./tool.ts";
import { cachedCredential, parseJson, tokenIdentity } from "./token.ts";

import type { Io } from "../cli.ts";
import type { LoginSource } from "./logins.ts";
import type { AccessToken, CloudProfile } from "@azine/engine";

// What azd's files say about its sign-in: its own, in `auth.json` since
// azd moved it there (`auth.account.currentUser`; `azd auth logout` deletes
// the file) or in `config.json` for an azd from before, or az's reused
// through `azd config set auth.useAzCliAuth true`, in `config.json`.
const azdConfig = z.object({
  auth: z.object({ account: z.looseObject({}).optional(), useAzCliAuth: z.string().optional() }).optional(),
});

const azdToken = z.object({ token: z.string(), expiresOn: z.string() });

/**
 * The user's `azd` sign-in, reused as it is. azd is only run when its
 * config shows a sign-in, since every azd command can take seconds; without
 * one, azd holds no login and the next source is tried.
 */
export function azdSource(cloud: CloudProfile, io: Pick<Io, "env" | "clock">): LoginSource {
  const { env } = io;

  /** A token from azd, or null when azd says it isn't signed in. */
  const tokenFromAzd = async (scope: string): Promise<AccessToken | null> => {
    const result = await runTool(["azd", "auth", "token", "--output", "json", "--scope", scope], env, { timeoutCode: "AUTH_FAILED" });

    if (result === null) return null;

    if (result.exitCode !== 0) {
      // azd signed out, or reusing an az that is: either way azd holds no login.
      if (/not logged in|Please run 'az login'/i.test(plainText(result.stdout + result.stderr))) return null;

      throw toolRefusal("azd", `${result.stderr}\n${result.stdout}`);
    }

    const token = azdToken.safeParse(parseJson(result.stdout));

    if (!token.success) throw new AzineError("AUTH_FAILED", "azd gave a token azine can't read", { hint: "run azd auth token --output json to see what azd answers, then the same command again" });

    return { token: token.data.token, expiresOnTimestamp: Date.parse(token.data.expiresOn) };
  };

  return {
    name: "azd",
    async find() {
      const folder = env.AZD_CONFIG_DIR === undefined || env.AZD_CONFIG_DIR === "" ? join(homeOf(env), ".azd") : env.AZD_CONFIG_DIR;
      const read = async (file: string) => azdConfig.safeParse(await Bun.file(join(folder, file)).json().catch(() => null)).data?.auth;
      const [own, config] = await Promise.all([read("auth.json"), read("config.json")]);

      if (own?.account === undefined && config?.account === undefined && config?.useAzCliAuth !== "true") return null;

      const first = await tokenFromAzd(cloud.armScope);

      if (first === null) return null;

      const { account, tenant } = tokenIdentity(first.token);

      const credential = cachedCredential(
        io.clock,
        async (scope) => {
          const token = await tokenFromAzd(scope);

          if (token === null) throw new AzineError("AUTH_REQUIRED", "azd signed out while azine was running");

          return token;
        },
        [[cloud.armScope, first]],
      );

      return { id: "azd", source: "azd", account: account ?? "azd sign-in", tenants: tenant === undefined ? [] : [tenant], credential };
    },
  };
}
