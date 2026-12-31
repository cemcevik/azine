import type { EngineDeps } from "./deps.ts";
import type { AzineError } from "./errors.ts";

/**
 * Where a cloud's endpoints are: ARM, the Entra authority, and how a
 * registry's login server is reached. Public Azure is one profile;
 * floci-az is another, as a sovereign cloud would be.
 */
export type CloudProfile = {
  name: string;
  /** Origin of Azure Resource Manager, without a trailing slash. */
  armEndpoint: string;
  /** Scope an ARM access token is requested for. */
  armScope: string;
  /** Origin of the Entra authority that issues tokens, without a trailing slash. */
  authorityHost: string;
  /** Origin of Entra's pages a person opens in a browser, without a trailing slash: the page where an administrator approves an app. */
  entraPagesEndpoint: string;
  /** Origin of Microsoft Graph, without a trailing slash: app registrations and the tenant's name. */
  graphEndpoint: string;
  /** Scope a Graph access token is requested for, from the same login as the ARM token. */
  graphScope: string;
  /**
   * Origin of the cloud's portal, without a trailing slash: a resource's
   * page is `<portal>/#resource<id>` (every portal link azine prints reads
   * it from here).
   */
  portalEndpoint: string;
  /**
   * What images in the registry with this login server (`<name>.azurecr.io`)
   * are named after: a host, and a path in front of their repositories
   * where the cloud keeps several registries in one.
   */
  registryImagePrefix(loginServer: string): string;
  /**
   * Where the registry's own API (token exchange, manifests) answers: an
   * origin, and the Host to send when the origin serves several registries.
   */
  registryEndpoint(loginServer: string): Endpoint;
  /**
   * Where a Container App's ingress with this FQDN answers: an origin, and
   * the Host to send when the origin serves several Apps.
   */
  appEndpoint(fqdn: string): Endpoint;
  /** How long a new revision may take to become healthy; a cold start pulls the image first. */
  healthTimeoutMs: number;
  /** How long a healthy revision's URL may take to answer: how fast the cloud's ingress and DNS settle. */
  urlTimeoutMs: number;
  /**
   * How long a write Azure refuses for a moment waits before it is sent
   * again: a Function App's upload through Azure's passing storage failure,
   * a new Environment's PUT while Container Apps can't see the subnet this
   * deploy just made. 30 s on Azure, shorter on floci when asked, so a test
   * doesn't wait minutes.
   */
  retryWaitMs: number;
  /**
   * How long azine keeps reading the functions list of a Function App that
   * served before, after a change to it ends (functions.ts): 30 s on Azure,
   * where a crashing version's list can go back to the previous version's
   * functions. floci's Function Apps (a test double's) list a version's
   * functions, or none, from its first read, so a few seconds there.
   */
  functionsSettleMs: number;
};

/** An origin to send requests to, and the Host header to send when it serves several names. */
export type Endpoint = { origin: string; host?: string };

export const azureCloud: CloudProfile = {
  name: "azure",
  armEndpoint: "https://management.azure.com",
  armScope: "https://management.azure.com/.default",
  authorityHost: "https://login.microsoftonline.com",
  entraPagesEndpoint: "https://login.microsoftonline.com",
  graphEndpoint: "https://graph.microsoft.com",
  graphScope: "https://graph.microsoft.com/.default",
  portalEndpoint: "https://portal.azure.com",
  registryImagePrefix: (loginServer) => loginServer,
  registryEndpoint: (loginServer) => ({ origin: `https://${loginServer}` }),
  appEndpoint: (fqdn) => ({ origin: `https://${fqdn}` }),
  healthTimeoutMs: 10 * 60_000,
  // A new ingress or DNS name can lag.
  urlTimeoutMs: 3 * 60_000,
  retryWaitMs: 30_000,
  functionsSettleMs: 30_000,
};

/** Whether a login server is one of Azure's registries (`*.azurecr.io`); host names are case-insensitive. */
function isAzureRegistry(loginServer: string): boolean {
  return loginServer.toLowerCase().endsWith(".azurecr.io");
}

/** Whether an App's host is answered on floci's own origin: a Container App's ingress, or a Function App's own or scm host. */
function servedHere(fqdn: string): boolean {
  const host = fqdn.toLowerCase();

  return host.endsWith(".azurecontainerapps.io") || host.endsWith(".azurewebsites.net");
}

/**
 * floci-az at `endpoint` (ARM and authority on one origin). floci keeps
 * every `*.azurecr.io` registry in its one plain registry on
 * `localhost:<registryPort>`, under the registry's name, and answers each
 * registry's API, and each Container App's ingress
 * (`*.azurecontainerapps.io`), on its own origin, told apart by the Host
 * header; a Function App's own and scm hosts (`*.azurewebsites.net`) go
 * there too, where a test double answers them in floci's place (floci has
 * no Function Apps). Its ingress is local and answers as soon as a
 * revision runs, so its URL deadline is short. Its health deadline stays
 * above the minute floci takes to mark a crashed revision Failed, so that
 * answer, not the deadline, ends the wait.
 */
export function flociCloud(endpoint: string, registryPort: number, healthTimeoutMs = 2 * 60_000, retryWaitMs = 30_000): CloudProfile {
  const origin = new URL(endpoint).origin;

  return {
    name: "floci",
    armEndpoint: origin,
    armScope: "https://management.azure.com/.default",
    authorityHost: origin,
    // floci has no such pages: its links name public Azure's, as its portal links do.
    entraPagesEndpoint: "https://login.microsoftonline.com",
    // One origin for Graph too: a test double answers it.
    graphEndpoint: origin,
    graphScope: "https://graph.microsoft.com/.default",
    // floci has no portal: its links name public Azure's, which only a person reads.
    portalEndpoint: "https://portal.azure.com",
    registryImagePrefix: (loginServer) => (isAzureRegistry(loginServer) ? `localhost:${registryPort}/${loginServer.split(".")[0]?.toLowerCase() ?? ""}` : loginServer),
    registryEndpoint: (loginServer) => (isAzureRegistry(loginServer) ? { origin, host: loginServer.toLowerCase() } : { origin: `https://${loginServer}` }),
    appEndpoint: (fqdn) => (servedHere(fqdn) ? { origin, host: fqdn.toLowerCase() } : { origin: `https://${fqdn}` }),
    healthTimeoutMs,
    urlTimeoutMs: 20_000,
    retryWaitMs,
    functionsSettleMs: 3_000,
  };
}

/**
 * The `URL answers` step a Target waits on: `https://<host>/` answers with
 * any status below 500, asked every `pollMs` while a new ingress or host
 * name catches up. Returns the status; one that never answers within the
 * cloud's `urlTimeoutMs` throws what `unreachable` makes of the last
 * failure (an error's message, or `HTTP <status>`).
 *
 * `until` asks more of an answer: `notYet` reads its body and says why it
 * isn't the App's (null when it is), and `times` is how many of the App's
 * answers must come in a row, a second apart.
 */
export async function waitForUrl(deps: Pick<EngineDeps, "clock" | "fetch" | "logger">, cloud: CloudProfile, host: string, pollMs: number, unreachable: (last: string) => AzineError, until: { notYet?: (body: string) => string | null; times?: number } = {}): Promise<number> {
  const endpoint = cloud.appEndpoint(host);
  const deadline = deps.clock.now() + cloud.urlTimeoutMs;
  let last = "no answer";
  let inARow = 0;

  for (;;) {
    const answered = await deps
      .fetch(new Request(new URL("/", endpoint.origin).href, { headers: endpoint.host === undefined ? {} : { host: endpoint.host }, redirect: "manual" }))
      // The body is read whatever it is, so the connection is freed.
      .then(async (answer) => ({ status: answer.status, body: await answer.text() }))
      .catch((error: Error) => {
        last = error.message;

        return null;
      });

    if (answered !== null) {
      const notYet = answered.status >= 500 ? `HTTP ${answered.status}` : (until.notYet?.(answered.body) ?? null);

      if (notYet === null) {
        inARow += 1;

        if (inARow >= (until.times ?? 1)) return answered.status;

        await deps.clock.sleep(1_000);

        continue;
      }

      last = notYet;
    }

    inARow = 0;

    deps.logger.log("info", "url.waiting", { url: `https://${host}`, last });

    if (deps.clock.now() >= deadline) throw unreachable(last);

    await deps.clock.sleep(pollMs);
  }
}
