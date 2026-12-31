import { rm } from "node:fs/promises";

import { CryptoProvider, InteractionRequiredAuthError, PublicClientApplication } from "@azure/msal-node";
import { AzineError } from "@azine/engine";

import { childEnv, startedAs, windowsProgram } from "../command.ts";
import { writeAtomically } from "../files.ts";
import { aadstsOf, needsInteraction, withoutTrace } from "./entra.ts";
import { userTokenCacheFile } from "./saved.ts";
import { cachedCredential, parseJson } from "./token.ts";

import type { HostClock, Io } from "../cli.ts";
import type { Env } from "../command.ts";
import type { Login } from "./logins.ts";
import type { SavedUser } from "./saved.ts";
import type { AccountInfo, AuthenticationResult, DeviceCodeRequest, ICachePlugin, INetworkModule, NetworkResponse } from "@azure/msal-node";
import type { CloudProfile, Fetch } from "@azine/engine";

// A person's own sign-in through azine: the browser, or a device
// code on another device, through MSAL with the Azure CLI's client ID. MSAL
// is handed azine's fetch and the authority's metadata up front, so it
// never runs instance discovery; its token cache is an owner-only file.

/** The Azure CLI's public client: every tenant already trusts it for ARM. */
const azureCliClientId = "04b07795-8ddb-461a-bbee-02f9e1bf7b46";

/** How long an explicit `azine login` waits for the browser, and for a device code. */
export const browserWaitMs = 5 * 60_000;
export const deviceCodeWaitMs = 15 * 60_000;


/** Where MSAL runs: its token cache in the host's config folder, its requests through the host's fetch. */
type Host = Pick<Io, "fetch" | "clock" | "configFolder">;

/** MSAL's requests through the host's fetch. */
function networkOf(fetch: Fetch): INetworkModule {
  return {
    sendGetRequestAsync: (url, options) => send(fetch, url, "GET", options?.headers, undefined),
    sendPostRequestAsync: (url, options) => send(fetch, url, "POST", options?.headers, options?.body),
  };
}

async function send<T>(fetch: Fetch, url: string, method: string, headers: Record<string, string> | undefined, body: string | undefined): Promise<NetworkResponse<T>> {
  const host = new URL(url).host;

  const response = await fetch(new Request(url, { method, headers: headers ?? {}, body: body ?? null })).catch((cause: Error) => {
    throw new AzineError("NETWORK_UNREACHABLE", `Could not reach ${host}: ${cause.message}`, { details: { host }, cause });
  });

  const text = await response.text();

  // SAFETY: MSAL checks the body against the response it asked for, as with its own network module; an answer that isn't JSON is an empty one, and MSAL reports its status.
  return { headers: Object.fromEntries(response.headers), body: (parseJson(text) ?? {}) as T, status: response.status };
}

/** MSAL's token cache, kept in an owner-only file between runs. */
function fileCache(config: string): ICachePlugin {
  const file = userTokenCacheFile(config);

  return {
    async beforeCacheAccess(context) {
      const text = await Bun.file(file)
        .text()
        .catch(() => null);

      if (text !== null) context.tokenCache.deserialize(text);
    },
    async afterCacheAccess(context) {
      if (context.cacheHasChanged) await writeAtomically(file, context.tokenCache.serialize(), 0o600);
    },
  };
}

function client(cloud: CloudProfile, io: Host): PublicClientApplication {
  const authority = `${cloud.authorityHost}/organizations`;
  const host = new URL(cloud.authorityHost).host;

  return new PublicClientApplication({
    auth: {
      clientId: azureCliClientId,
      authority,
      knownAuthorities: [host],
      authorityMetadata: JSON.stringify({
        authorization_endpoint: `${authority}/oauth2/v2.0/authorize`,
        token_endpoint: `${authority}/oauth2/v2.0/token`,
        end_session_endpoint: `${authority}/oauth2/v2.0/logout`,
        issuer: `${cloud.authorityHost}/{tenantid}/v2.0`,
        jwks_uri: `${authority}/discovery/v2.0/keys`,
      }),
      cloudDiscoveryMetadata: JSON.stringify({
        tenant_discovery_endpoint: `${authority}/v2.0/.well-known/openid-configuration`,
        "api-version": "1.1",
        metadata: [{ preferred_network: host, preferred_cache: host, aliases: [host] }],
      }),
    },
    system: { networkClient: networkOf(io.fetch) },
    cache: { cachePlugin: fileCache(io.configFolder) },
  });
}

/** The id azine's own sign-in of a person is saved and found again under. */
function userId(homeAccountId: string): string {
  return `browser:${homeAccountId}`;
}

function savedUserOf(result: AuthenticationResult, clock: Pick<HostClock, "now">): SavedUser {
  const account = result.account;

  if (account === null) throw new AzineError("AUTH_FAILED", "Entra signed you in without saying who you are", { hint: "run azine login again" });

  return { kind: "user", id: userId(account.homeAccountId), account: account.username, tenant: account.tenantId, homeAccountId: account.homeAccountId, savedAt: new Date(clock.now()).toISOString() };
}

/** An MSAL failure as azine's error: Entra wanting a fresh MFA, a sign-in turned down, or the network. */
function refusal(error: Error, account: string): AzineError {
  if (error instanceof AzineError) return error;

  const text = error.message;
  const aadsts = aadstsOf(text);
  const line = withoutTrace(text).slice(0, 400);

  if (needsInteraction(aadsts)) {
    return new AzineError("MFA_REQUIRED", `${account}'s sign-in needs a fresh MFA: ${line}`, { hint: "ask your user to run azine login in a terminal and complete the MFA prompt", details: { aadsts } });
  }

  const extra = aadsts === undefined ? {} : { details: { aadsts } };

  if (error instanceof InteractionRequiredAuthError || aadsts !== undefined) {
    return new AzineError("AUTH_FAILED", `${account}'s sign-in was turned down: ${line}`, { hint: "run azine login to sign in again", ...extra });
  }

  return new AzineError("AUTH_FAILED", `Signing in ${account} failed: ${line}`, { hint: "run azine login to sign in again" });
}

/** A saved sign-in of a person as a login: tokens from MSAL's cache, refreshed silently. */
export function userLogin(cloud: CloudProfile, io: Host, saved: SavedUser): Login {
  const app = client(cloud, io);

  const fetchToken = async (scope: string) => {
    const account: AccountInfo | null = await app.getTokenCache().getAccountByHomeId(saved.homeAccountId);

    if (account === null) {
      throw new AzineError("AUTH_FAILED", `${saved.account}'s sign-in is no longer in azine's token cache`, { hint: "run azine login to sign in again" });
    }

    const result = await app.acquireTokenSilent({ account, scopes: [scope] }).catch((error: Error) => {
      throw refusal(error, saved.account);
    });

    return { token: result.accessToken, expiresOnTimestamp: result.expiresOn?.getTime() ?? io.clock.now() + 3_600_000 };
  };

  return { id: saved.id, source: "browser", account: saved.account, tenants: [saved.tenant], credential: cachedCredential(io.clock, fetchToken) };
}

/** Removes a person's sign-in from MSAL's cache; the file goes when it holds no one else. */
export async function forgetUser(cloud: CloudProfile, io: Host, saved: SavedUser): Promise<void> {
  const cache = client(cloud, io).getTokenCache();
  const account = await cache.getAccountByHomeId(saved.homeAccountId);

  if (account !== null) await cache.removeAccount(account);

  if ((await cache.getAllAccounts()).length === 0) await rm(userTokenCacheFile(io.configFolder), { force: true });
}

/** Whether a browser can open here: a desktop, or $BROWSER (VS Code sets one in a dev container); not SSH without a display. */
export function browserAvailable(env: Env, platform: NodeJS.Platform = process.platform): boolean {
  if ((env.BROWSER ?? "") !== "") return true;

  if (platform === "darwin" || platform === "win32") return (env.SSH_CONNECTION ?? "") === "";

  return (env.DISPLAY ?? "") !== "" || (env.WAYLAND_DISPLAY ?? "") !== "";
}

/**
 * The command that opens `url` in the person's browser: $BROWSER when set,
 * else the OS's opener. On Windows that is `rundll32 url.dll,FileProtocolHandler`,
 * which takes the URL as one argument; `cmd /c start` would end it at its
 * first `&`, and a sign-in link has several.
 */
export function browserCommand(url: string, env: Env, platform: NodeJS.Platform = process.platform): string[] {
  if ((env.BROWSER ?? "") !== "") return [env.BROWSER ?? "", url];

  if (platform === "darwin") return ["open", url];

  if (platform === "win32") return [windowsProgram(env, "rundll32.exe"), "url.dll,FileProtocolHandler", url];

  return ["xdg-open", url];
}

/** Opens `url` in the person's browser, without waiting on it; the URL is shown too, for when none opens. */
export function openBrowser(url: string, env: Env): void {
  const command = browserCommand(url, env);
  const started = startedAs(command, env);

  // No such program: the printed URL is the way in.
  if (started === null) return;

  try {
    // Nothing waits on it: the URL is printed too, for when no browser opens.
    Bun.spawn(started.cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv(env), windowsHide: true, windowsVerbatimArguments: started.windowsVerbatimArguments });
  } catch {
    // It couldn't start: the printed URL is the way in.
  }
}

const signedInPage = "<!doctype html><title>azine</title><p style=\"font: 16px system-ui; margin: 3em\">Signed in to azine. You can close this tab and go back to the terminal.</p>";

/** A signed-in person, ready to be saved as one of azine's logins. */
export type SignedInUser = { login: Login; saved: SavedUser };

function signedIn(cloud: CloudProfile, io: Host, result: AuthenticationResult): SignedInUser {
  const saved = savedUserOf(result, io.clock);
  const login = userLogin(cloud, io, saved);

  return { login, saved };
}

/**
 * Signs a person in through the browser: Entra's authorization code with
 * PKCE, redirected to a one-off listener on localhost. `showUrl` gets the
 * address once the listener waits, to show and to open (`openBrowser`):
 * at a terminal after the person presses Enter. Aborting `signal`
 * (ctrl+c, or a switch to a code) stops the wait and closes the listener.
 */
export async function signInWithBrowser(cloud: CloudProfile, io: Host, showUrl: (url: string) => void, signal?: AbortSignal, waitMs = browserWaitMs): Promise<SignedInUser> {
  const app = client(cloud, io);
  const { verifier, challenge } = await new CryptoProvider().generatePkceCodes();
  const state = crypto.randomUUID();
  const { promise: answered, resolve } = Promise.withResolvers<URLSearchParams>();

  const listener = Bun.serve({
    hostname: "localhost",
    port: 0,
    fetch(request) {
      const query = new URL(request.url).searchParams;

      if (query.get("state") !== state) return new Response("Not found", { status: 404 });

      resolve(query);

      return new Response(signedInPage, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });

  const redirectUri = `http://localhost:${listener.port}`;
  const scopes = [cloud.armScope];

  try {
    const url = await app.getAuthCodeUrl({ scopes, redirectUri, codeChallenge: challenge, codeChallengeMethod: "S256", state, prompt: "select_account" });

    showUrl(url);

    const timer = Promise.withResolvers<null>();
    const timeout = setTimeout(() => timer.resolve(null), waitMs);
    const stopped = Promise.withResolvers<"stopped">();

    signal?.addEventListener("abort", () => stopped.resolve("stopped"), { once: true });

    const query = await Promise.race([answered, timer.promise, stopped.promise]);

    clearTimeout(timeout);

    if (query === "stopped") throw new AzineError("AUTH_REQUIRED", "The browser sign-in was stopped before it finished");

    if (query === null) {
      throw new AzineError("AUTH_REQUIRED", `No sign-in arrived from the browser within ${waitMs / 60_000} minutes`, { hint: "run azine login again, or azine login --device-code to use a code on another device" });
    }

    const code = query.get("code");

    if (code === null) {
      const reason = withoutTrace(query.get("error_description") ?? query.get("error") ?? "no code");

      throw refusal(new Error(reason), "the browser");
    }

    return signedIn(cloud, io, await app.acquireTokenByCode({ code, redirectUri, scopes, codeVerifier: verifier }).catch((error: Error) => Promise.reject(refusal(error, "the browser"))));
  } finally {
    await listener.stop(true);
  }
}

/** What a person needs to approve a device code elsewhere. */
export type DeviceCode = { userCode: string; verificationUri: string; expiresInSeconds: number };

/**
 * Signs a person in with a code they enter on another device; `showCode`
 * gets the code as soon as Entra hands it out. Aborting `signal` stops
 * the polling at its next turn.
 */
export async function signInWithDeviceCode(cloud: CloudProfile, io: Host, showCode: (code: DeviceCode) => void, signal?: AbortSignal, waitMs = deviceCodeWaitMs): Promise<SignedInUser> {
  const app = client(cloud, io);

  const request: DeviceCodeRequest = {
    scopes: [cloud.armScope],
    timeout: Math.round(waitMs / 1_000),
    deviceCodeCallback: (response) => showCode({ userCode: response.userCode, verificationUri: response.verificationUri, expiresInSeconds: response.expiresIn }),
  };

  // MSAL polls with this same request object and stops once `cancel` is set.
  signal?.addEventListener("abort", () => {
    request.cancel = true;
  });

  const result = await app
    .acquireTokenByDeviceCode(request)
    .catch((error: Error) => Promise.reject(refusal(error, "the device code")));

  if (result === null) throw new AzineError("AUTH_REQUIRED", "The device code expired before it was approved", { hint: "run azine login again" });

  return signedIn(cloud, io, result);
}
