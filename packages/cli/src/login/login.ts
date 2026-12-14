import { AzineError, rebuilt } from "@azine/engine";

import { loginFlags } from "../commands/shared.ts";
import { stringValue } from "../flag-values.ts";
import { readState, updateState } from "../machine-state.ts";
import { printLines } from "../tui/look.tsx";
import { azSource } from "./az.ts";
import { azdSource } from "./azd.ts";
import { githubActionsSource, inCiMode } from "./github-actions.ts";
import { isTool, listLogins, projectKeyOf, resolveLogin, savedLogin, signIn, useLogin } from "./logins.ts";
import { managedIdentitySource } from "./managed-identity.ts";
import { savedLogins } from "./saved.ts";
import { askAzOrAzd, askToSignIn, pickAnother, signedInLine, signInForAgent } from "./screens.tsx";
import { servicePrincipalFromFlags, servicePrincipalSource } from "./service-principal.ts";
import { tokenIdentity } from "./token.ts";

import type { Invocation } from "../cli.ts";
import type { LoginRef, MachineState, ProjectKey } from "../machine-state.ts";
import type { Login, LoginSource } from "./logins.ts";

// The login order: which login a command uses, and what it asks a person
// at a terminal on the way (through screens.tsx). What azine has and
// remembers is logins.ts.

const servicePrincipalFlags = loginFlags.flatMap((flag) => (flag.servicePrincipalOnly === true ? [flag.name] : []));

/**
 * The source the login flags name, or null without them: a service
 * principal or managed identity named by flags comes first in the login
 * order. Flags that don't go together are refused here.
 */
function flaggedSource(invocation: Invocation): LoginSource | null {
  const { values } = invocation;
  const hint = `run azine ${invocation.command.name} --help for the login flags`;
  const empty = [...loginFlags, { name: "account" }].find((flag) => values[flag.name] === "");

  if (empty !== undefined) throw new AzineError("INVALID_ARGUMENTS", `--${empty.name} is empty`, { hint });

  if (values["service-principal"] === true && values["managed-identity"] === true) {
    throw new AzineError("INVALID_ARGUMENTS", "--service-principal and --managed-identity can't be used together", { hint });
  }

  if ((values["service-principal"] === true || values["managed-identity"] === true) && values.account !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", "--account picks a login azine already has; it can't be used with --service-principal or --managed-identity", { hint });
  }

  if (values["service-principal"] === true) return servicePrincipalSource(invocation, servicePrincipalFromFlags(invocation));

  const stray = servicePrincipalFlags.find((flag) => values[flag] !== undefined);

  if (stray !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `--${stray} needs --service-principal`, { hint });
  }

  if (values["managed-identity"] === true) {
    return managedIdentitySource(invocation.cloud, stringValue(values, "client-id"), invocation.io);
  }

  if (values["client-id"] !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", "--client-id needs --service-principal or --managed-identity", { hint });
  }

  return null;
}

/**
 * Refuses login flags that don't go together, or a secret given as a flag's
 * value, before a command does anything else: a command may never look up
 * a login (status without azine.json), and must still refuse them.
 */
export function checkLoginFlags(invocation: Invocation): void {
  flaggedSource(invocation);
}

/** Whether the command line names a login with flags. */
export function hasLoginFlags(invocation: Invocation): boolean {
  return flaggedSource(invocation) !== null;
}

/** Shows which login a command uses, on a terminal: `✓ signed in <account> via az · not you? azine login`. */
function announce(invocation: Invocation, login: Login): Login {
  if (invocation.interactive) printLines(invocation.io, signedInLine(login));

  return login;
}

/** A saved login that can't sign in any more (its credential file gone) is AUTH_REQUIRED; anything else still fails. */
function isUnusable(error: Error): error is AzineError {
  return error instanceof AzineError && error.code === "AUTH_REQUIRED";
}

function skipUnusable(error: Error): null {
  if (isUnusable(error)) return null;

  throw error;
}

function keepUnusable(error: Error): AzineError {
  if (isUnusable(error)) return error;

  throw error;
}

/**
 * A remembered login (the login in use, or the one a Project deployed
 * with). Gone from azine (signed out, deleted, its credential file gone,
 * or az or azd signed in as someone else since): on a terminal the person
 * picks another; otherwise AUTH_REQUIRED, never another login in its place.
 */
async function remembered(invocation: Invocation, ref: LoginRef, what: string, state: MachineState, pickBecomesInUse: boolean): Promise<Login> {
  const login = await resolveLogin(invocation, ref.id, state).catch(keepUnusable);
  const noSwitch = "and azine doesn't switch to another login on its own";

  // az or azd signed in as someone else since is not the login remembered.
  const someoneElse = login !== null && !(login instanceof AzineError) && isTool(ref.id) && login.account.toLowerCase() !== ref.account.toLowerCase();

  if (login !== null && !(login instanceof AzineError) && !someoneElse) return login;

  const message =
    login instanceof AzineError
      ? `${login.message}; it is ${what}, ${noSwitch}`
      : someoneElse
        ? `${ref.account} via ${ref.id}, ${what}, is no longer who ${ref.id} is signed in as (now ${login.account}), ${noSwitch}`
        : `${ref.account}, ${what}, is no longer signed in to azine, ${noSwitch}`;

  if (!invocation.interactive) throw login instanceof AzineError ? rebuilt(login, "AUTH_REQUIRED", message) : new AzineError("AUTH_REQUIRED", message);

  const picked = await pickAnother(invocation, message, await listLogins(invocation), pickBecomesInUse);

  // A Project's pick is remembered for it once it deploys; only the login in use is machine-wide.
  if (pickBecomesInUse) await useLogin(invocation, picked);

  return picked;
}

/** The login `--account` names: an account (user name or client ID), a login id, or az or azd. */
async function byAccount(invocation: Invocation, account: string): Promise<Login> {
  const listed = await listLogins(invocation);
  const wanted = account.toLowerCase();
  const byId = listed.find((entry) => entry.id.toLowerCase() === wanted);
  const named = listed.filter((entry) => entry.account.toLowerCase() === wanted || entry.source === wanted);

  // Two logins with one account (one client ID in two tenants, az and azd as one person) are told apart by id.
  if (byId === undefined && named.length > 1) {
    throw new AzineError("INVALID_ARGUMENTS", `--account ${account} names ${named.length} logins on this machine: ${named.map((entry) => entry.id).join(", ")}`, {
      hint: "run azine deploy again with --account set to one of those ids",
    });
  }

  const match = byId ?? named[0];

  if (match?.login === null) throw new AzineError("AUTH_REQUIRED", `--account ${account} can't sign in: ${match.problem ?? "its credential is gone"}`);

  if (match?.login === undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `No login ${account} on this machine; azine has ${listed.map((entry) => entry.account).join(", ") || "none"}`, {
      hint: "run azine login to see the logins on this machine, then pass one as --account",
    });
  }

  return match.login;
}

/**
 * Whether two logins that show different names are one person: a guest
 * from a personal Microsoft account is its sign-in name in az and its
 * email in azd. Told by the tokens' object ID and tenant; a login whose
 * token can't be had now counts as someone else, so the person is asked.
 */
async function samePerson(invocation: Invocation, a: Login, b: Login): Promise<boolean> {
  const who = (login: Login) =>
    login.credential.getToken(invocation.cloud.armScope).then(
      (token) => (token === null ? null : tokenIdentity(token.token)),
      () => null,
    );

  const [first, second] = await Promise.all([who(a), who(b)]);

  return first?.objectId !== undefined && first.objectId === second?.objectId && first.tenant === second.tenant;
}

/**
 * azd's and az's sign-ins, unless signed out of azine: azd comes first,
 * unless both are signed in as different people, which a person is asked
 * about once (remembered on this machine).
 */
async function toolLogin(invocation: Invocation, state: MachineState): Promise<Login | "another" | null> {
  const { io, cloud } = invocation;
  const signedOut = new Set(state.signedOut ?? []);
  const [azd, az] = await Promise.all([signedOut.has("azd") ? null : azdSource(cloud, io).find(), signedOut.has("az") ? null : azSource(io).find()]);

  if (azd === null || az === null || azd.account.toLowerCase() === az.account.toLowerCase() || (await samePerson(invocation, azd, az))) return azd ?? az;

  if (state.azOrAzd !== undefined) return state.azOrAzd === "az" ? az : azd;

  if (!invocation.interactive) return azd;

  const choice = await askAzOrAzd(invocation, azd, az);

  if (choice === "another") return "another";

  await updateState(io.configFolder, (current) => {
    current.azOrAzd = choice;
  });

  return choice === "az" ? az : azd;
}

/**
 * On a terminal, a reused az or azd, or azine's own sign-in of a person,
 * that Entra now turns down (an expired sign-in, a fresh MFA) is explained
 * with its AADSTS code, and azine signs in itself, leaving a tool's login
 * alone. Other logins, and any login off a terminal, go on as they are.
 */
async function checked(invocation: Invocation, login: Login): Promise<Login> {
  if (!invocation.interactive || !(isTool(login.source) || login.source === "browser")) return login;

  const refused = await login.credential.getToken(invocation.cloud.armScope).then(
    () => null,
    (error: Error) => error,
  );

  if (refused === null) return login;

  if (!(refused instanceof AzineError) || (refused.code !== "MFA_REQUIRED" && refused.code !== "AUTH_FAILED")) throw refused;

  const aadsts = refused.details?.aadsts;
  const why = refused.code === "MFA_REQUIRED" ? `Entra asks for MFA again${aadsts === undefined ? "" : ` (${String(aadsts)})`}` : refused.message;

  if (!isTool(login.source)) return askToSignIn(invocation, { title: `Your sign-in as ${login.account} needs renewing: `, why });

  return askToSignIn(invocation, { title: `Your ${login.source} login needs a fresh sign-in: `, why, aside: `azine signs in itself this time; your ${login.source} login is left alone.` });
}

export type FindOptions = {
  /** The Project the command runs for: the login it deployed with comes first. */
  project?: ProjectKey | null;
  /** `azine login` itself: only it signs in without a terminal, and it picks past a login signed out of. */
  explicit?: boolean;
};

/**
 * The login a command uses, in the login order: login flags, `--account`,
 * on a GitHub runner the CI identity (CI mode: no other login is tried),
 * the Project's remembered login, the login in use, azine's own saved
 * logins, azd, az; with none, a sign-in on a terminal (or for an explicit
 * `azine login`), else AUTH_REQUIRED.
 */
export async function findLogin(invocation: Invocation, options: FindOptions = {}): Promise<Login> {
  const { io } = invocation;
  const flagged = flaggedSource(invocation);

  // azine login prints its own line, which names the login in use (it showed twice).
  if (flagged !== null) return options.explicit === true ? signIn(invocation, flagged) : announce(invocation, await signIn(invocation, flagged));

  const account = stringValue(invocation.values, "account");

  if (account !== undefined) return options.explicit === true ? byAccount(invocation, account) : announce(invocation, await byAccount(invocation, account));

  // CI mode signs in as the CI identity from the run's OIDC token, never as another login on the runner.
  if (inCiMode(io.env)) return signIn(invocation, githubActionsSource(invocation.cloud, io));

  const state = await readState(io.configFolder);
  const project = options.project === undefined || options.project === null ? undefined : state.projectLogins?.[projectKeyOf(options.project)];

  if (project !== undefined && options.explicit !== true) {
    return announce(invocation, await checked(invocation, await remembered(invocation, project, `the login ${options.project?.app ?? "this Project"} deployed with`, state, false)));
  }

  if (state.inUse !== undefined) {
    if (options.explicit !== true) return announce(invocation, await checked(invocation, await remembered(invocation, state.inUse, "the login in use", state, true)));

    // azine login itself goes past a login in use that can't sign in, to the order's next.
    const inUse = await resolveLogin(invocation, state.inUse.id, state).catch(skipUnusable);

    if (inUse !== null) return inUse;
  }

  for (const saved of await savedLogins(io.configFolder)) {
    // A saved login whose credential file is gone is skipped: the login list offers to fix it.
    const login = await savedLogin(invocation, saved).catch(skipUnusable);

    if (login !== null) return announce(invocation, await checked(invocation, login));
  }

  const tool = await toolLogin(invocation, state);

  if (tool === "another") return askToSignIn(invocation, null);

  if (tool !== null) return announce(invocation, await checked(invocation, tool));

  if (invocation.interactive) {
    return askToSignIn(invocation, { title: "Not signed in to Azure. ", why: "azine looked for its own login, azd and az." });
  }

  if (options.explicit === true) return signInForAgent(invocation);

  throw new AzineError("AUTH_REQUIRED", "No login found: azine looked for its own login, an azd sign-in and an az sign-in");
}
