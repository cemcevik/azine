import { printJson } from "../json-print.ts";
import { AzineError } from "@azine/engine";

import { readState } from "../machine-state.ts";
import { printLines } from "../tui/look.tsx";
import { findLogin, hasLoginFlags } from "./login.ts";
import { inUseOf, listLogins, useLogin } from "./logins.ts";
import { visibleSubscriptions } from "./project.ts";
import { loginScreens, signedInLine, signInForAgent, signInWithCode } from "./screens.tsx";

import type { Invocation } from "../cli.ts";
import type { Login } from "./logins.ts";

/** `--device-code`: a person's sign-in with a code on another device, whatever logins azine already has. */
async function signInByCode(invocation: Invocation): Promise<Login> {
  if (hasLoginFlags(invocation)) {
    throw new AzineError("INVALID_ARGUMENTS", "--device-code signs a person in; it can't be used with --service-principal or --managed-identity", {
      hint: "run azine login --help for the login flags",
    });
  }

  return invocation.interactive ? signInWithCode(invocation) : signInForAgent(invocation);
}

/**
 * `azine login`. On a terminal without login flags: the login list, or
 * the sign-in picker when azine has no login. Otherwise no questions: the
 * login flags, else the login order, checked with Entra by fetching an ARM
 * token. The login becomes the one in use, and its subscriptions are
 * remembered for finding a login that can see a Project's.
 */
export async function login(invocation: Invocation): Promise<void> {
  const { io } = invocation;
  const byCode = invocation.values["device-code"] === true;

  if (invocation.interactive && !byCode && !hasLoginFlags(invocation)) {
    await loginScreens(invocation);

    return;
  }

  const found = byCode ? await signInByCode(invocation) : await findLogin(invocation, { explicit: true });

  await found.credential.getToken(invocation.cloud.armScope);
  await useLogin(invocation, found);
  // Only kept for later lookups: a login that can't list them still signed in.
  await visibleSubscriptions(invocation, found).catch(() => null);

  if (!invocation.json) {
    // A sign-in on a terminal has already shown its line.
    if (!(byCode && invocation.interactive)) printLines(io, signedInLine(found, "in use on this machine"));

    return;
  }

  const listed = await listLogins(invocation);
  const inUse = inUseOf(listed, await readState(io.configFolder));
  const description = { id: found.id, source: found.source, account: found.account, tenants: found.tenants };
  const logins = listed.map((entry) => ({ id: entry.id, source: entry.source, account: entry.account, inUse: entry.id === inUse }));

  printJson(io, "login", { login: description, logins });
}
