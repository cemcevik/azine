import { ArmClient, AzineError, apiVersions, subscription as subscriptionResource } from "@azine/engine";
import { z } from "zod";

import { armDeps } from "../deps.ts";
import { readState, updateState } from "../machine-state.ts";
import { inCiMode } from "./github-actions.ts";
import { findLogin } from "./login.ts";
import { deletedInEntra, listLogins, projectKeyOf } from "./logins.ts";
import { explainTurnedDown, pickFrom } from "./screens.tsx";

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
 * or 404 means it can't (a guess: only the list's "No subscriptions
 * found" was observed, not the direct read).
 */
async function readsSubscription(invocation: Invocation, login: Login, subscription: string): Promise<boolean> {
  const arm = new ArmClient(armDeps(invocation, login.credential), invocation.cloud);

  return arm.get(`/subscriptions/${encodeURIComponent(subscription)}`, apiVersions.subscription, readSubscription).then(
    (found) => found !== null,
    (error: Error) => {
      if (error instanceof AzineError && error.code === "PERMISSION_DENIED") return false;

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

/**
 * The other logins on this machine that can see `subscription`: az's own
 * list (no network), the lists azine remembered, then one parallel
 * `GET /subscriptions` for each login left, remembered in one write.
 */
async function loginsThatSee(invocation: Invocation, subscription: string, except: string): Promise<Login[]> {
  const wanted = subscription.toLowerCase();
  const seen = (await readState(invocation.io.configFolder)).subscriptionsSeen ?? {};
  const others = (await listLogins(invocation)).flatMap((entry) => (entry.login === null || entry.id === except ? [] : [entry.login]));
  const listed: Record<string, string[]> = {};

  const sees = await Promise.all(
    others.map(async (login) => {
      if (login.subscriptions?.some((id) => id.toLowerCase() === wanted) === true) return true;

      if (seen[login.id]?.includes(wanted) === true) return true;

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

  return others.filter((_login, index) => sees[index] === true);
}

/**
 * The login a command uses for a Project's subscription. One that can't
 * see it, or a Project's remembered login Entra now turns down, is said
 * so with the logins that can: picked from on a terminal, else
 * SUBSCRIPTION_NOT_ACCESSIBLE, LOGIN_EXPIRED, or LOGIN_DELETED for a
 * service principal deleted in Entra, with `details.canSee`.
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

  const canSee = await loginsThatSee(invocation, subscription, login.id);
  const who = `${login.account} (${login.source})`;

  // Entra no longer has its service principal (deletedInEntra): no new credential brings it back.
  const deletion = outcome !== "blind" && outcome.code === "LOGIN_DELETED" ? deletedInEntra(outcome.details?.aadsts) : null;
  const deployedWith = `${who}, the login ${project?.app ?? "this Project"} deployed with`;

  const why = outcome === "blind" ? `${who} can't see subscription ${subscription}` : deletion !== null ? `${deployedWith}, was deleted in Entra (${deletion.why}), so it can't sign in again` : `${deployedWith}, was turned down: ${outcome.message}`;

  if (invocation.interactive) {
    explainTurnedDown(invocation, why, canSee.length > 0);

    return pickFrom(
      invocation,
      `Which login should ${project?.app ?? "this deploy"} use?`,
      canSee.map((entry) => ({ id: entry.id, source: entry.source, account: entry.account, detail: `can see ${subscription}`, login: entry })),
      { becomesInUse: false },
    );
  }

  const aadsts = outcome === "blind" ? undefined : outcome.details?.aadsts;
  const listedCanSee: CanSee[] = canSee.map((entry) => ({ id: entry.id, account: entry.account, source: entry.source }));
  const details: ErrorDetails = { account: login.account, subscription, canSee: listedCanSee };

  if (aadsts !== undefined) details.aadsts = aadsts;

  throw new AzineError(outcome === "blind" ? "SUBSCRIPTION_NOT_ACCESSIBLE" : deletion !== null ? "LOGIN_DELETED" : "LOGIN_EXPIRED", `${why}; ${canSee.length === 0 ? "no other login on this machine can" : `${canSee.map((entry) => entry.account).join(", ")} can`}`, { details });
}
