import { ArmClient, AzineError, apiVersions, subscription as subscriptionResource } from "@azine/engine";
import { z } from "zod";

import { armDeps } from "../deps.ts";
import { readState, updateState } from "../machine-state.ts";
import { azSource, azSwitchCommand, switchAz } from "./az.ts";
import { inCiMode } from "./github-actions.ts";
import { findLogin } from "./login.ts";
import { deletedInEntra, listLogins, projectKeyOf } from "./logins.ts";
import { askToSwitchAz, explainTurnedDown, pickFrom } from "./screens.tsx";

import type { Invocation } from "../cli.ts";
import type { Login } from "./logins.ts";
import type { ProjectKey } from "../machine-state.ts";
import type { ErrorDetails } from "@azine/engine";

/** The subscriptions `login` can see, read from ARM. */
async function listSubscriptions(invocation: Invocation, login: Login): Promise<string[]> {
  const arm = new ArmClient(armDeps(invocation, login.credential), invocation.cloud);

  return (await arm.list("/subscriptions", apiVersions.subscription, subscriptionResource)).map((entry) => entry.subscriptionId.toLowerCase());
}

/** A subscription read directly: its ID is all the read needs (the list's `tenantId` isn't asked of it). */
const readSubscription = z.object({ subscriptionId: z.string() });

/**
 * Whether `login` can read `subscription`, read directly rather than
 * listed: a role given minutes ago may be missing from the list while the
 * subscription already reads. ARM's 403
 * or 404 means it can't (assumed for the direct read: what was observed is the
 * list's "No subscriptions found").
 */
async function readsSubscription(invocation: Invocation, login: Login, subscription: string): Promise<boolean> {
  const arm = new ArmClient(armDeps(invocation, login.credential), invocation.cloud);

  return arm.get(`/subscriptions/${encodeURIComponent(subscription)}`, apiVersions.subscription, readSubscription).then(
    (found) => found !== null,
    (error: Error) => {
      // SUBSCRIPTION_NOT_ACCESSIBLE: the subscription is in another tenant than the login's.
      if (error instanceof AzineError && (error.code === "PERMISSION_DENIED" || error.code === "SUBSCRIPTION_NOT_ACCESSIBLE")) return false;

      throw error;
    },
  );
}

/** Remembers the subscriptions each login could see, for the next lookup: one write for them all. */
async function rememberSeen(invocation: Invocation, seen: Record<string, string[]>): Promise<void> {
  if (Object.keys(seen).length === 0) return;

  await updateState(invocation.io.configFolder, (state) => {
    state.subscriptionsSeen = { ...state.subscriptionsSeen, ...seen };
  });
}

/** The subscriptions `login` can see, read from ARM and remembered for the next lookup. */
export async function visibleSubscriptions(invocation: Invocation, login: Login): Promise<string[]> {
  const ids = await listSubscriptions(invocation, login);

  await rememberSeen(invocation, { [login.id]: ids });

  return ids;
}

/** A login another one could switch to: as `details.canSee` names it, and `--account` takes it (by id when two share an account). */
type CanSee = { id: string; account: string; source: string };

/** The az sign-in, not az's default, that az lists `subscription` for; undefined when `login` isn't az or az knows none. */
function otherSignInFor(login: Login, subscription: string): Login | undefined {
  return login.otherSignIns?.find((entry) => entry.subscription.toLowerCase() === subscription.toLowerCase())?.login;
}

/**
 * Those of `logins` that can see `subscription`: az's own list (no
 * network), the lists azine remembered, then one parallel
 * `GET /subscriptions` for each login left, remembered in one write.
 */
export async function loginsSeeing(invocation: Invocation, logins: Login[], subscription: string): Promise<Login[]> {
  const wanted = subscription.toLowerCase();
  const seen = (await readState(invocation.io.configFolder)).subscriptionsSeen ?? {};
  const listed: Record<string, string[]> = {};

  const sees = await Promise.all(
    logins.map(async (login) => {
      if (login.subscriptions?.some((id) => id.toLowerCase() === wanted) === true) return true;

      // What azine remembered of az may be from before az's default changed: one az lists for another sign-in is read again.
      if (seen[login.id]?.includes(wanted) === true && otherSignInFor(login, wanted) === undefined) return true;

      return listSubscriptions(invocation, login).then(
        (ids) => {
          listed[login.id] = ids;

          return ids.includes(wanted);
        },
        () => false,
      );
    }),
  );

  await rememberSeen(invocation, listed);

  return logins.filter((_login, index) => sees[index] === true);
}

/**
 * The other logins on this machine that can see `subscription`, and the
 * az sign-in that can once az is switched to it (null when az has none, or
 * needs no switch).
 */
async function loginsThatSee(invocation: Invocation, subscription: string, except: string): Promise<{ canSee: Login[]; behindAz: Login | null }> {
  const logins = (await listLogins(invocation)).flatMap((entry) => (entry.login === null ? [] : [entry.login]));
  const canSee = await loginsSeeing(invocation, logins.filter((login) => login.id !== except), subscription);
  const az = logins.find((login) => login.id === "az");

  return { canSee, behindAz: az === undefined || canSee.includes(az) ? null : (otherSignInFor(az, subscription) ?? null) };
}

/**
 * Goes on as `login`, another of az's sign-ins, once it is known to work
 * and the person said yes to making it az's default; null, said why, to ask
 * for a login again.
 */
async function switchedTo(invocation: Invocation, login: Login, subscription: string): Promise<Login | null> {
  const { io } = invocation;

  const problem = await readsSubscription(invocation, login, subscription).then(
    (reads) => (reads ? null : `${login.account} (az) can't see subscription ${subscription}`),
    (error: Error) => {
      if (error instanceof AzineError && signInProblems.has(error.code)) return error.message;

      throw error;
    },
  );

  if (problem !== null) {
    explainTurnedDown(invocation, problem, true);

    return null;
  }

  if (!(await askToSwitchAz(invocation, login, azSwitchCommand(subscription)))) return null;

  const refusal = await switchAz(io, subscription);

  if (refusal !== null) {
    explainTurnedDown(invocation, `az didn't switch: ${refusal}`, true);

    return null;
  }

  // Where az is the login in use, it stays so as who it is now; the Projects' own logins are left as they are.
  await updateState(io.configFolder, (state) => {
    if (state.inUse?.id === login.id) state.inUse = { id: login.id, account: login.account };
  });

  return azSource(io).find();
}

/**
 * The hint of an error where one of az's sign-ins that isn't its default
 * sees the subscription: the command that switches az, for the person to
 * agree to, and how this command then uses az (`--account` where it has
 * that flag, else `azine login`).
 */
function azSwitchHint(invocation: Invocation, login: Login, behindAz: Login, subscription: string, others: boolean): string {
  const takesAccount = invocation.command.flags?.some((flag) => flag.name === "account") === true;
  const other = !others ? "" : takesAccount ? "run the same command again with --account set to the id of one of details.canSee. For az, first " : "run azine login and switch to one of the logins in details.canSee. For az, first ";
  const then = takesAccount ? "then the same command again with --account az" : login.id === "az" ? "then azine login, then the same command again" : "then pick az in azine login and run the same command again";

  return `${other}ask your user whether az may switch to ${behindAz.account}, for everything on this machine that uses az. After a yes, run ${azSwitchCommand(subscription)}, ${then}`;
}

/** A sign-in's own refusals, after which a person can pick another. */
const signInProblems = new Set<string>(["AUTH_FAILED", "AUTH_REQUIRED", "MFA_REQUIRED"]);

/**
 * The login a command uses for a Project's subscription. One that can't
 * see it, or a Project's remembered login Entra now turns down, is said
 * so with the logins that can: picked from on a terminal, else
 * SUBSCRIPTION_NOT_ACCESSIBLE, LOGIN_EXPIRED, or LOGIN_DELETED for a
 * service principal deleted in Entra, with `details.canSee`. One of az's
 * sign-ins that isn't its default is among them; az is switched to it only
 * on a person's yes, else the hint names the command.
 * A fresh MFA is MFA_REQUIRED: only a person can answer it.
 */
export async function loginForSubscription(invocation: Invocation, project: ProjectKey | null, subscription: string | undefined): Promise<Login> {
  const login = await findLogin(invocation, { project });

  if (subscription === undefined) return login;

  // CI mode reads the named subscription itself: the CI identity is the runner's only login, and its role may be minutes old.
  if (inCiMode(invocation.io.env)) {
    if (await readsSubscription(invocation, login, subscription)) return login;

    throw new AzineError("SUBSCRIPTION_NOT_ACCESSIBLE", `${login.account} (${login.source}) can't read subscription ${subscription}`, {
      hint: "a role given in the last few minutes may not show yet: run the job again in a few minutes; if it still fails, a Project group's Owner runs azine ci update",
      details: { account: login.account, subscription, canSee: [] },
    });
  }

  const remembered = project === null ? undefined : (await readState(invocation.io.configFolder)).projectLogins?.[projectKeyOf(project)];
  const own = remembered?.id === login.id;

  // On a terminal the login order has already asked Entra; off one, a Project's own az is asked here, before its list answers for it.
  const refused = own && !invocation.interactive && login.subscriptions !== undefined ? await login.credential.getToken(invocation.cloud.armScope).then(() => null, (error: Error) => error) : null;

  // az's own list answers without the network, but only for what az knew at its last sign-in.
  if (refused === null && login.subscriptions?.some((id) => id.toLowerCase() === subscription.toLowerCase()) === true) return login;

  const outcome =
    refused ??
    (await visibleSubscriptions(invocation, login).then(
      (ids) => (ids.includes(subscription.toLowerCase()) ? "sees" : "blind"),
      (error: Error) => error,
    ));

  if (outcome === "sees") return login;

  const turnedDown = outcome instanceof AzineError && (outcome.code === "AUTH_FAILED" || outcome.code === "LOGIN_DELETED");

  // Only a Project's own login, turned down, is LOGIN_EXPIRED; anything else stays what it is.
  if (outcome !== "blind" && !(turnedDown && own)) throw outcome;

  const { canSee, behindAz } = await loginsThatSee(invocation, subscription, login.id);
  const offered = behindAz === null ? canSee : [...canSee, behindAz];
  const who = `${login.account} (${login.source})`;

  // Entra no longer has its service principal (deletedInEntra): no new credential brings it back.
  const deletion = outcome !== "blind" && outcome.code === "LOGIN_DELETED" ? deletedInEntra(outcome.details?.aadsts) : null;
  const deployedWith = `${who}, the login ${project?.app ?? "this Project"} deployed with`;

  // A subscription is in one tenant: az's list says which, where another of its sign-ins has it.
  const elsewhere = behindAz !== null && login.tenants[0] !== undefined && login.tenants[0] !== behindAz.tenants[0] ? ", which belongs to another tenant than this login" : "";

  const why = outcome === "blind" ? `${who} can't see subscription ${subscription}${elsewhere}` : deletion !== null ? `${deployedWith}, was deleted in Entra (${deletion.why}), so it can't sign in again` : `${deployedWith}, was turned down: ${outcome.message}`;

  if (invocation.interactive) {
    explainTurnedDown(invocation, why, offered.length > 0);

    for (;;) {
      const picked = await pickFrom(
        invocation,
        `Which login should ${project?.app ?? "this deploy"} use?`,
        offered.map((entry) => ({ id: entry.id, source: entry.source, account: entry.account, detail: entry === behindAz ? "another of az's sign-ins · azine asks before it switches az" : `can see ${subscription}`, login: entry })),
        { becomesInUse: false },
      );

      if (picked === behindAz) {
        const switched = await switchedTo(invocation, picked, subscription);

        if (switched !== null) return switched;

        continue;
      }

      // One signed in just now is read with first: where it can't see the subscription either, the question is asked again.
      if (canSee.some((entry) => entry.id === picked.id) || (await readsSubscription(invocation, picked, subscription))) return picked;

      explainTurnedDown(invocation, `${picked.account} (${picked.source}) can't see subscription ${subscription}`, offered.length > 0);
    }
  }

  const aadsts = outcome === "blind" ? undefined : outcome.details?.aadsts;
  const listedCanSee: CanSee[] = offered.map((entry) => ({ id: entry.id, account: entry.account, source: entry.source }));
  const details: ErrorDetails = { account: login.account, subscription, canSee: listedCanSee };

  if (aadsts !== undefined) details.aadsts = aadsts;

  const names = offered.map((entry) => (entry === behindAz ? `${entry.account} (another of az's sign-ins)` : entry.account)).join(", ");
  const options: ConstructorParameters<typeof AzineError>[2] = { details };

  if (behindAz !== null) options.hint = azSwitchHint(invocation, login, behindAz, subscription, canSee.length > 0);

  throw new AzineError(outcome === "blind" ? "SUBSCRIPTION_NOT_ACCESSIBLE" : deletion !== null ? "LOGIN_DELETED" : "LOGIN_EXPIRED", `${why}; ${names === "" ? "no other login on this machine can" : `${names} can`}`, options);
}
