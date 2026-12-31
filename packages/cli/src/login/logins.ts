import { AzineError } from "@azine/engine";

import { readState, updateState } from "../machine-state.ts";
import { azSource } from "./az.ts";
import { azdSource } from "./azd.ts";
import { githubActionsSource } from "./github-actions.ts";
import { managedIdentityId, managedIdentitySource, onAzureCompute } from "./managed-identity.ts";
import { removeSavedLogin, saveLogin, savedLogins } from "./saved.ts";
import { credentialDetail, servicePrincipalFromSaved, servicePrincipalSource } from "./service-principal.ts";
import { forgetUser, userLogin } from "./user.ts";

import type { ErrorDetails } from "@azine/engine";

import type { Invocation } from "../cli.ts";
import type { LoginRef, MachineState, ProjectKey } from "../machine-state.ts";
import type { SavedLogin } from "./saved.ts";
import type { HandedServicePrincipal } from "./service-principal.ts";
import type { TokenCredential } from "@azine/engine";

// The logins azine has on this machine, and what it remembers about them:
// which is in use, which each Project deployed with, which tools are signed
// out of azine. No questions are asked here; the login order (login.ts)
// and the screens (screens.tsx) build on it.

/** Where a login comes from, in the order `--json`'s schema lists them. */
export const loginSourceNames = ["service-principal", "managed-identity", "github-actions", "azd", "az", "browser"] as const;

export type LoginSourceName = (typeof loginSourceNames)[number];

/**
 * One login azine can act as: its credential, and what the login list
 * shows about it. Whether it still works is learned by asking the
 * credential for a token.
 */
export type Login = {
  /** What azine finds it again by: `az`, `azd`, `service-principal:<tenant>:<client>`, `browser:<account>`, `managed-identity[:<client>]`. */
  id: string;
  source: LoginSourceName;
  /** Who it signs in as: a user name, or a client ID. */
  account: string;
  tenants: string[];
  credential: TokenCredential;
  /** The subscriptions its own tool lists without the network (az). */
  subscriptions?: string[];
  /** az's sign-ins that aren't its default (another account, or the same one in another tenant), by the subscription each is listed for. */
  otherSignIns?: { subscription: string; login: Login }[];
  /** One of azine's logins, saved once Entra has accepted it. */
  toSave?: { login: SavedLogin; secret?: string };
  /** A service principal, as a deploy's background driver signs in again the way this login did; any other login it finds again by `id`. */
  handover?: HandedServicePrincipal;
};

/** Where a login can come from (the login-source interface). */
export type LoginSource = {
  name: LoginSourceName;
  /** The login this source holds, or null when it holds none. */
  find(): Promise<Login | null>;
};

/** What a Project's remembered login is stored under: its Project ID (the App's name is for messages). */
export function projectKeyOf(project: ProjectKey): string {
  return project.projectId;
}

/** A login as the login list shows it, whether or not it can be used right now. */
export type Listed = {
  id: string;
  source: LoginSourceName;
  account: string;
  /** Where it comes from, in the list's second column. */
  detail: string;
  /** A warning ahead, such as a certificate about to expire. */
  note?: string | undefined;
  /** The login, or null when it can't be built (a credential file gone). */
  login: Login | null;
  problem?: string | undefined;
};

/** az's and azd's own sign-in commands, which azine names but never runs. */
export const toolCommands = {
  az: { login: "az login", logout: "az logout" },
  azd: { login: "azd auth login", logout: "azd auth logout" },
} as const;

export type Tool = keyof typeof toolCommands;

export function isTool(source: string): source is Tool {
  return Object.hasOwn(toolCommands, source);
}

/**
 * Signs in with `source` and checks the login with Entra by fetching an
 * ARM token, so a bad credential fails before anything else. A service
 * principal is then saved as one of azine's logins.
 */
export async function signIn(invocation: Invocation, source: LoginSource): Promise<Login> {
  const login = await source.find();

  if (login === null) throw new AzineError("AUTH_REQUIRED", `No ${source.name} login found`);

  await login.credential.getToken(invocation.cloud.armScope);
  await keep(invocation, login);

  return login;
}

/** Saves a login azine keeps itself, once it has worked. */
export async function keep(invocation: Invocation, login: Login): Promise<void> {
  if (login.toSave !== undefined) await saveLogin(invocation.io.configFolder, login.toSave.login, login.toSave.secret);
}

/**
 * Makes `login` the one in use on this machine; picking az or azd again
 * lets azine reuse it again. The Projects whose login is gone (signed out,
 * deleted, or az or azd now signed in as someone else) take this one: they
 * asked, or were AUTH_REQUIRED, until azine login picked another.
 */
export async function useLogin(invocation: Invocation, login: LoginRef): Promise<void> {
  const { io, cloud } = invocation;
  const before = await readState(io.configFolder);
  const remembered = Object.values(before.projectLogins ?? {});
  const saved = await savedIds(io.configFolder);
  const signedOut = new Set((before.signedOut ?? []).filter((tool) => tool !== login.id));

  // Only the tools a Project remembers are asked who they are signed in as.
  const toolAccount = async (tool: Tool) => (remembered.some((ref) => ref.id === tool) && !signedOut.has(tool) ? ((await (tool === "az" ? azSource(io) : azdSource(cloud, io)).find().catch(() => null))?.account ?? null) : null);
  const accounts = { az: await toolAccount("az"), azd: await toolAccount("azd") };

  const gone = (ref: LoginRef) => {
    if (isTool(ref.id)) return signedOut.has(ref.id) || accounts[ref.id]?.toLowerCase() !== ref.account.toLowerCase();

    return !findableAgain(ref.id, saved);
  };

  await updateState(io.configFolder, (state) => {
    state.inUse = { id: login.id, account: login.account };
    state.signedOut = (state.signedOut ?? []).filter((tool) => tool !== login.id);

    if (state.signedOut.length === 0) delete state.signedOut;

    if (state.projectLogins !== undefined) {
      state.projectLogins = Object.fromEntries(Object.entries(state.projectLogins).map(([key, ref]) => [key, gone(ref) ? { id: login.id, account: login.account } : ref]));
    }
  });
}

/** The ids of the logins azine saved on this machine. */
async function savedIds(config: string): Promise<ReadonlySet<string>> {
  return new Set((await savedLogins(config)).map((entry) => entry.id));
}

/** azine can find the login `id` names again: az or azd, a managed identity, or a login it saved. */
function findableAgain(id: string, saved: ReadonlySet<string>): boolean {
  return isTool(id) || id.startsWith("managed-identity") || saved.has(id);
}

/**
 * Remembers the login a Project deployed with, for its next deploy on this
 * machine; one azine didn't keep (a `--from-env` service principal) is
 * not remembered, so the next deploy without flags isn't stuck on it.
 */
export async function rememberProjectLogin(invocation: Invocation, project: ProjectKey, login: Login): Promise<void> {
  if (!findableAgain(login.id, await savedIds(invocation.io.configFolder))) return;

  await updateState(invocation.io.configFolder, (state) => {
    state.projectLogins = { ...state.projectLogins, [projectKeyOf(project)]: { id: login.id, account: login.account } };
  });
}

/**
 * The login a saved entry signs in as. One whose credential file can't be
 * read any more is AUTH_REQUIRED, naming the list's keys that fix it: not
 * a mistyped command line. A service principal Entra no longer knows
 * (deletedInEntra: AADSTS700016 or AADSTS7000229) is LOGIN_DELETED at its
 * first token, whichever way it was picked; one given as login flags stays
 * AUTH_FAILED, as a mistyped client ID would be.
 */
export async function savedLogin(invocation: Invocation, saved: SavedLogin): Promise<Login | null> {
  if (saved.kind === "user") return userLogin(invocation.cloud, invocation.io, saved);

  const login = await servicePrincipalSource(invocation, servicePrincipalFromSaved(saved))
    .find()
    .catch((cause: Error) => {
      if (!(cause instanceof AzineError) || cause.code !== "INVALID_ARGUMENTS") throw cause;

      throw new AzineError("AUTH_REQUIRED", `${saved.clientId} can't sign in: ${cause.message}`, {
        hint: "run azine login in a terminal to replace its credential (e) or sign it out (x)",
        cause,
      });
    });

  if (login === null) return null;

  const getToken: TokenCredential["getToken"] = (scope) =>
    login.credential.getToken(scope).catch((error: Error) => {
      const deletion = error instanceof AzineError ? deletedInEntra(error.details?.aadsts) : null;

      if (deletion === null) throw error;

      throw new AzineError("LOGIN_DELETED", `${saved.clientId}, a service principal saved on this machine, was deleted in Entra (${deletion.why}), so it can't sign in again`, {
        details: { account: saved.clientId, aadsts: deletion.aadsts },
        cause: error,
      });
    });

  return { ...login, credential: { getToken } };
}

/**
 * Entra's answers for a service principal it no longer has, which no new
 * credential brings back: the app registration deleted, and with it the
 * service principal (AADSTS700016), or the service principal alone, as
 * Entra says seconds into deleting the app registration (AADSTS7000229,
 * observed 2026-11-10).
 */
const deletions = new Map<ErrorDetails[string] | undefined, { aadsts: string; why: string }>(
  [
    { aadsts: "AADSTS700016", why: "its app registration is gone, AADSTS700016" },
    { aadsts: "AADSTS7000229", why: "its service principal is gone, AADSTS7000229" },
  ].map((deletion) => [deletion.aadsts, deletion]),
);

/** What was deleted, when Entra's AADSTS code (an error's `details.aadsts`) says the login was deleted; null otherwise. */
export function deletedInEntra(aadsts: ErrorDetails[string] | undefined): { aadsts: string; why: string } | null {
  return deletions.get(aadsts) ?? null;
}

/** The login `id` names, or null when azine no longer has it (signed out, deleted, az no longer signed in). */
export async function resolveLogin(invocation: Invocation, id: string, state?: MachineState): Promise<Login | null> {
  const { io, cloud } = invocation;
  const signedOut = (state ?? (await readState(io.configFolder))).signedOut ?? [];

  if (isTool(id)) {
    if (signedOut.includes(id)) return null;

    return id === "az" ? azSource(io).find() : azdSource(cloud, io).find();
  }

  // A CI run's driver signs in again from the run's GitHub variables, which it inherits.
  if (id.startsWith("github-actions:")) return githubActionsSource(cloud, io).find();

  if (id.startsWith("managed-identity")) {
    const clientId = id.includes(":") ? id.slice(id.indexOf(":") + 1) : undefined;

    return managedIdentitySource(cloud, clientId, io).find();
  }

  const saved = (await savedLogins(io.configFolder)).find((entry) => entry.id === id);

  return saved === undefined ? null : savedLogin(invocation, saved);
}

/**
 * Every login azine can use on this machine, for the login list: its own
 * saved ones, azd's and az's sign-ins unless signed out of azine, and a
 * managed identity only on Azure compute.
 */
export async function listLogins(invocation: Invocation): Promise<Listed[]> {
  const { io, cloud } = invocation;
  const state = await readState(io.configFolder);
  const signedOut = new Set(state.signedOut ?? []);

  const saved = await Promise.all(
    (await savedLogins(io.configFolder)).map(async (entry): Promise<Listed> => {
      if (entry.kind === "user") return { id: entry.id, source: "browser", account: entry.account, detail: "azine's own sign-in", login: userLogin(cloud, io, entry) };

      const { detail, note } = await credentialDetail(entry.credential, io.clock);
      const base = { id: entry.id, source: "service-principal" as const, account: entry.clientId, detail, note };

      return savedLogin(invocation, entry).then(
        (login) => ({ ...base, login }),
        (error: Error) => ({ ...base, login: null, problem: error.message }),
      );
    }),
  );

  const [azd, az, azure] = await Promise.all([
    signedOut.has("azd") ? null : azdSource(cloud, io).find().catch(() => null),
    signedOut.has("az") ? null : azSource(io).find().catch(() => null),
    onAzureCompute(io),
  ]);

  const tools = [azd, az].flatMap((login): Listed[] => (login === null ? [] : [{ id: login.id, source: login.source, account: login.account, detail: `${login.source}'s sign-in`, login }]));
  const identity = managedIdentitySource(cloud, undefined, io);

  const managed: Listed[] = azure
    ? [{ id: managedIdentityId(undefined), source: "managed-identity", account: "managed identity", detail: "this Azure machine's identity", login: await identity.find().catch(() => null) }]
    : [];

  return [...saved, ...tools, ...managed];
}

/** The login a command outside a Project would use now, among `listed`: the one in use, else the login order's first. */
export function inUseOf(listed: Listed[], state: MachineState): string | undefined {
  const inUse = state.inUse?.id;

  if (inUse !== undefined) return listed.some((entry) => entry.id === inUse) ? inUse : undefined;

  const tools = listed.filter((entry) => isTool(entry.source));
  const chosenTool = tools.find((entry) => entry.source === state.azOrAzd) ?? tools.find((entry) => entry.source === "azd") ?? tools[0];

  return (listed.find((entry) => entry.source === "service-principal" || entry.source === "browser") ?? chosenTool)?.id;
}

/**
 * Removes a login from azine's use. azine's own is deleted; az or azd is
 * no longer reused, their own files untouched. Whatever used it (the
 * login in use, a Project) now asks again: nothing falls back silently.
 */
export async function signOut(invocation: Invocation, entry: Listed, inUse: boolean): Promise<void> {
  const { io, cloud } = invocation;
  const { source } = entry;

  await updateState(io.configFolder, (state) => {
    if (isTool(source)) state.signedOut = [...new Set([...(state.signedOut ?? []), source])];

    // Kept as the login in use, which no longer resolves: the next command asks, or is AUTH_REQUIRED.
    if (inUse) state.inUse = { id: entry.id, account: entry.account };
  });

  if (isTool(source)) return;

  const saved = (await savedLogins(io.configFolder)).find((login) => login.id === entry.id);

  if (saved?.kind === "user") await forgetUser(cloud, io, saved);

  await removeSavedLogin(io.configFolder, entry.id);
}

/** A login as the list shows it after checking it: in use, or turned down by Entra; `deleted` when Entra no longer has it (deletedInEntra). */
export type CheckedLogin = Listed & { expired: boolean; inUse: boolean; deleted: boolean };

/**
 * Checks each listed login by asking it for an ARM token: one Entra turns
 * down (or that can't be built) is expired; one the network kept from
 * answering is only unchecked. In use first, expired last.
 */
export async function checkLogins(invocation: Invocation, listed: Listed[]): Promise<CheckedLogin[]> {
  const inUse = inUseOf(listed, await readState(invocation.io.configFolder));

  const rows = await Promise.all(
    listed.map(async (entry): Promise<CheckedLogin> => {
      const refused = entry.login === null ? new Error(entry.problem) : await entry.login.credential.getToken(invocation.cloud.armScope).then(() => null, (error: Error) => error);
      const expired = refused !== null && (!(refused instanceof AzineError) || refused.code !== "NETWORK_UNREACHABLE");
      const deleted = refused instanceof AzineError && deletedInEntra(refused.details?.aadsts) !== null;
      const turnedDown = refused instanceof AzineError && refused.code === "MFA_REQUIRED" ? "needs a fresh MFA" : "turned down";
      const problem = refused instanceof AzineError && expired ? (deleted ? "deleted in Entra" : turnedDown) : entry.problem;

      return { ...entry, expired, inUse: entry.id === inUse && !expired, deleted, problem };
    }),
  );

  const rank = (row: CheckedLogin) => (row.inUse ? 0 : row.expired ? 2 : 1);

  return rows.toSorted((a, b) => rank(a) - rank(b));
}
