import { AzineError } from "@azine/engine";
import { z } from "zod";

import type { CloudProfile, Fetch, Json, TokenCredential } from "@azine/engine";

const refreshAnswer = z.object({ refresh_token: z.string() });
const accessAnswer = z.object({ access_token: z.string() });

/** Manifest types a registry may hold an image tag as. */
const manifestTypes = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** A content digest as registries and BuildKit write it: `sha256:` and 64 lowercase hex digits. */
export const sha256Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** An image's manifest (its `layers`), or a list of them by platform (`manifests`): OCI image spec, "Image Manifest" and "Image Index", which Docker's v2 types share. */
const imageManifest = z.object({
  layers: z.array(z.object({ digest: sha256Digest })).optional(),
  manifests: z.array(z.object({ digest: sha256Digest, platform: z.object({ os: z.string(), architecture: z.string() }).optional() })).optional(),
});

/** How a registry's firewall words its refusal of a client outside its network rules: `client with IP '…' is not allowed access. Refer https://aka.ms/acr/firewall …`. */
const firewallRefusal = /client with IP '[^']*' is not allowed access|aka\.ms\/acr\/firewall/i;

/** Whether a registry's answer, or docker's output, is the registry's firewall refusing this machine. */
export function refusedForNetwork(text: string): boolean {
  return firewallRefusal.test(text);
}

/**
 * How Go's HTTP client, in docker and BuildKit, words a connection that
 * broke off, never came up, or got no answer in time (`net/http: timeout
 * awaiting response headers`: ghcr.io's).
 */
const brokenConnection = /: EOF\b|unexpected EOF|broken pipe|connection reset by peer|connection refused|i\/o timeout|TLS handshake timeout|timeout awaiting response headers|no such host|context deadline exceeded/i;

/** BuildKit's request for a base image, as its error line quotes it: `failed to do request: Head "https://ghcr.io/v2/<repository>/manifests/<tag>": …` (a push's is a Put, Post or Patch). */
const baseImageRequest = /failed to do request: (?:Head|Get) "https?:\/\/([^/"]+)(\/[^"]*)"(: .*)$/i;

/** A base image's manifest path in the registry API: `/v2/<repository>/manifests/<tag or digest>`. */
const manifestPath = /^\/v2\/(.+)\/manifests\/([^/]+)$/;

/** Where BuildKit's fetch of a base image broke off: the registry's host, the image when the manifest was what it asked for, and Go's words. */
export type BaseImageFailure = { host: string; image?: string; cause: string };

/** What a lost base-image fetch was, as its error names it after "couldn't fetch": `the base image node:22 from ghcr.io (i/o timeout)`. */
export function baseImageWords(base: BaseImageFailure): string {
  return `${base.image === undefined ? "a base image's layer" : `the base image ${base.image}`} from ${base.host} (${base.cause})`;
}

/**
 * Whether a line of BuildKit's output is its fetch of a base image (the
 * manifest, or a layer) that the network lost: the registry didn't answer
 * in time or the connection broke off. Not the user's build, so not
 * BUILD_FAILED. Null for any other line.
 */
export function baseImageUnreachable(line: string): BaseImageFailure | null {
  const request = baseImageRequest.exec(line);

  if (request === null) return null;

  const [, host = "", path = "", said = ""] = request;
  const cause = brokenConnection.exec(said)?.[0].replace(/^: /, "");

  if (cause === undefined) return null;

  const manifest = manifestPath.exec(path);

  if (manifest === null) return { host, cause };

  const [, repository = "", reference = ""] = manifest;

  return { host, image: `${host}/${repository}${reference.startsWith("sha256:") ? "@" : ":"}${reference}`, cause };
}

/**
 * How docker's connection to `host` broke off (`EOF`, `broken pipe`…), if
 * this line of its output says so: a network that dropped, not a build that
 * failed. Null for any other line.
 */
export function lostConnectionTo(host: string, line: string): string | null {
  if (!line.includes(`//${host}/`)) return null;

  return brokenConnection.exec(line)?.[0].replace(/^: /, "") ?? null;
}

/**
 * Whether a line of docker's output is the registry refusing the push for
 * the login's rights: BuildKit's `failed to push …: push access denied, …
 * insufficient_scope: authorization failed` (observed 2026-11-29: an ABAC
 * registry 4 s after the login's new Repository Contributor, while a pull
 * lookup already answered 404), or a 401.
 */
export function pushRefused(line: string): boolean {
  return /failed to push/i.test(line) && /insufficient_scope|push access denied|401 Unauthorized/i.test(line);
}

/** The command that reaches a registry, which a registry error's hint says to run again. */
export type RegistryCommand = "deploy" | "destroy";

/** What REGISTRY_UNREACHABLE carries: the registry, and the IP it refused when it names one. */
type RegistryRefusalDetails = { host: string; ip?: string };

/**
 * REGISTRY_UNREACHABLE: the registry's network rules refuse this machine.
 * The registry stays the Project's (azine.json keeps it), and the next
 * deploy, or destroy, tries it again.
 */
export function registryUnreachable(loginServer: string, said: string, command: RegistryCommand): AzineError {
  // The registry's own sentence, not the JSON or docker's prefix around it; its JSON escapes quotes as \u0027.
  const sentence = (/client with IP[^"\n]*/i.exec(said.replaceAll("\\u0027", "'"))?.[0] ?? said).trim().slice(0, 300);
  const ip = /client with IP '([^']+)'/i.exec(sentence)?.[1];
  const name = loginServer.split(".")[0] ?? loginServer;
  const allow = `in ${name}'s Networking settings, allow public access from selected networks and add ${ip ?? "this machine's IP"}`;
  const details: RegistryRefusalDetails = { host: loginServer };

  if (ip !== undefined) details.ip = ip;

  return new AzineError("REGISTRY_UNREACHABLE", `The registry ${loginServer} refuses this machine for network access: ${sentence}`, {
    hint:
      command === "deploy"
        ? `${allow}, or pick another registry in azine.json's stages.production.registry, then run azine deploy again`
        : `${allow}, then run azine destroy again; the Project's images are still in it`,
    details,
  });
}

/**
 * The username a registry refresh token goes with, as `az acr login`
 * passes it to docker: the token is the password.
 */
export const refreshTokenUser = "00000000-0000-0000-0000-000000000000";

/**
 * Whether `repository` is under `prefix`: a prefix ending in `/` (the
 * Project's `azine/<projectId>/`) takes every repository below it; one
 * without (an App's `azine/<projectId>/<app>`) takes that
 * repository and those below it, never `<app>-2`.
 */
export function isUnder(repository: string, prefix: string): boolean {
  return prefix === "" || prefix.endsWith("/") ? repository.startsWith(prefix) : repository === prefix || repository.startsWith(`${prefix}/`);
}

/**
 * One registry's own API, reached as the cloud profile says, with a token
 * azine trades for itself: the login's ARM token exchanged for a registry
 * refresh token, then an access token per repository. Never the
 * registry's admin credentials.
 */
export class RegistryClient {
  readonly #loginServer: string;
  readonly #cloud: CloudProfile;
  readonly #credential: TokenCredential;
  readonly #fetch: Fetch;
  readonly #command: RegistryCommand;
  /** The refresh token and every repository, read once for `taggedUnder`. */
  #listed: Promise<{ token: string; repositories: string[] }> | undefined;

  /** `command` is the one reaching the registry, which a refusal's hint says to run again. */
  constructor(loginServer: string, cloud: CloudProfile, credential: TokenCredential, fetchFor: Fetch, command: RegistryCommand) {
    this.#loginServer = loginServer;
    this.#cloud = cloud;
    this.#credential = credential;
    this.#fetch = fetchFor;
    this.#command = command;
  }

  /** A refresh token for the registry, from the login's ARM token. */
  async refreshToken(): Promise<string> {
    const arm = await this.#credential.getToken(this.#cloud.armScope);

    if (arm === null) throw new AzineError("AUTH_FAILED", "The login handed out no token for the registry exchange");

    const answer = await this.#post("/oauth2/exchange", { grant_type: "access_token", service: this.#loginServer, access_token: arm.token });

    return refreshAnswer.parse(answer).refresh_token;
  }

  /** The digest of the manifest `repository` holds as `tag`, or null when it doesn't hold the tag. */
  async digestOf(refreshToken: string, repository: string, tag: string): Promise<string | null> {
    const access = await this.#accessToken(refreshToken, `repository:${repository}:pull`);

    const answer = await this.#send(`/v2/${repository}/manifests/${tag}`, { method: "HEAD", headers: { authorization: `Bearer ${access}`, accept: manifestTypes } });

    if (answer.status === 404) return null;

    const digest = answer.headers.get("docker-content-digest");

    if (answer.ok && digest !== null && sha256Digest.safeParse(digest).success) return digest;

    throw this.#refused(`looking up ${repository}:${tag}`, answer.status, answer.ok ? "no Docker-Content-Digest in the answer" : "");
  }

  /**
   * Deletes each repository under `prefix` (`azine/<projectId>/`) whole,
   * one request each: every manifest in it, tagged or not (an image a
   * redeploy superseded, a build's attestations), its tags and the build
   * cache, so nobody with access to the registry can read them and nothing
   * of the Project's stays behind. A repository nested
   * under another (`<app>/x`) is a repository of its own, deleted on its
   * own. Returns the repositories it found and how many manifests the
   * registry said went; one already gone counts as deleted, with none.
   *
   * `DELETE /acr/v1/<repository>` with a token scoped
   * `repository:<repository>:delete` answers `202` with
   * `{"manifestsDeleted":[…],"tagsDeleted":[…]}`, the untagged manifests
   * among them, and the repository is gone at once (a `GET /acr/v1/` right
   * after is `404`, the catalog no longer lists it); one gone or never
   * pushed `404 NAME_UNKNOWN`; a nested repository stays (observed
   * 2026-12-06 on classic and ABAC Basic registries). Learn, "Delete
   * container images in Azure Container Registry": deleting a repository
   * deletes all of its images, tags, unique layers and manifests.
   */
  async deleteUnder(prefix: string): Promise<{ repositories: string[]; deleted: number }> {
    const refreshToken = await this.refreshToken();
    const ours = await this.#repositoriesUnder(refreshToken, prefix);
    let deleted = 0;

    for (const repository of ours) {
      const access = await this.#accessToken(refreshToken, `repository:${repository}:delete`);
      const answer = await this.#send(`/acr/v1/${repository}`, { method: "DELETE", headers: { authorization: `Bearer ${access}` } });

      // Gone since the catalog listed it: nothing of it is left to read.
      if (answer.status === 404) continue;

      if (!answer.ok) throw this.#refused(`deleting the repository ${repository}`, answer.status, await answer.text());

      deleted += z.object({ manifestsDeleted: z.array(z.string()).nullish() }).catch({ manifestsDeleted: [] }).parse(await answer.json().catch(() => null)).manifestsDeleted?.length ?? 0;
    }

    return { repositories: ours, deleted };
  }

  /** An access token that may pull from `repository`, from a refresh token traded for now. */
  async pullToken(repository: string): Promise<string> {
    return this.#accessToken(await this.refreshToken(), `repository:${repository}:pull`);
  }

  /**
   * The layers of the image `repository` holds at `digest`, bottom first,
   * by digest: a manifest list or index gives its linux/amd64 image's (OCI
   * image spec, "Image Index"; the build pushes that platform alone).
   */
  async layersOf(access: string, repository: string, digest: string): Promise<string[]> {
    const manifest = await this.#manifest(access, repository, digest);
    const image = manifest.manifests?.find((entry) => entry.platform?.os === "linux" && entry.platform.architecture === "amd64");

    if (manifest.layers !== undefined) return manifest.layers.map((layer) => layer.digest);

    if (image === undefined) throw new AzineError("AZURE_OPERATION_FAILED", `The registry ${this.#loginServer} holds ${repository}@${digest} with no linux/amd64 image in it`);

    return (await this.#manifest(access, repository, image.digest)).layers?.map((layer) => layer.digest) ?? [];
  }

  /**
   * A blob's bytes, checked against its digest. Azure's registry answers a
   * blob's GET with a redirect to the storage account it keeps layers in
   * (Learn, "Configure rules to access an Azure container registry behind a
   * firewall", read 2026-11-23: "When a client accesses image layers …, it
   * makes requests using a storage account endpoint provided by the
   * registry"; the redirect's status is unconfirmed on Azure): followed
   * without the registry's token, which is for the
   * registry alone. A redirect back to the registry keeps it. Bytes that
   * don't match name what came back in `details` (status, host, length,
   * types, the first bytes), so a proxy that changed them shows.
   */
  async blob(access: string, repository: string, digest: string): Promise<Uint8Array<ArrayBuffer>> {
    const auth = { authorization: `Bearer ${access}` };
    let answer = await this.#send(`/v2/${repository}/blobs/${digest}`, { method: "GET", headers: auth });
    const location = answer.status >= 300 && answer.status < 400 ? answer.headers.get("location") : null;

    if (location !== null) {
      const origin = new URL(this.#cloud.registryEndpoint(this.#loginServer).origin);
      const to = new URL(location, origin);

      answer =
        to.origin === origin.origin
          ? await this.#send(`${to.pathname}${to.search}`, { method: "GET", headers: auth })
          : await this.#fetch(new Request(to.href, { method: "GET" })).catch((cause: Error) => {
              throw new AzineError("NETWORK_UNREACHABLE", `Could not reach ${to.host}, where the registry ${this.#loginServer} keeps its layers: ${cause.message}`, { details: { host: to.host }, cause });
            });
    }

    if (!answer.ok) throw this.#refused(`reading ${repository}@${digest}`, answer.status, await answer.text());

    const bytes = new Uint8Array(await answer.arrayBuffer());
    const sha = `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;

    if (sha !== digest) {
      const answered = { status: answer.status, from: new URL(answer.url || "http://unknown").host, length: bytes.length, contentType: answer.headers.get("content-type"), contentEncoding: answer.headers.get("content-encoding"), opens: Buffer.from(bytes.subarray(0, 8)).toString("hex") };

      throw new AzineError("AZURE_OPERATION_FAILED", `The registry ${this.#loginServer} answered ${repository}@${digest} with bytes whose digest is ${sha}`, { retryable: true, details: answered });
    }

    return bytes;
  }

  async #manifest(access: string, repository: string, reference: string): Promise<z.infer<typeof imageManifest>> {
    const answer = await this.#send(`/v2/${repository}/manifests/${reference}`, { method: "GET", headers: { authorization: `Bearer ${access}`, accept: manifestTypes } });

    if (!answer.ok) throw this.#refused(`reading ${repository}@${reference}`, answer.status, await answer.text());

    return imageManifest.parse(await answer.json());
  }

  /** Deletes one manifest by digest, with every tag on it (an image imported from the staging registry); one already gone counts as deleted. */
  async deleteManifest(repository: string, digest: string): Promise<void> {
    const access = await this.#accessToken(await this.refreshToken(), `repository:${repository}:delete`);
    const answer = await this.#send(`/v2/${repository}/manifests/${digest}`, { method: "DELETE", headers: { authorization: `Bearer ${access}` } });

    if (!answer.ok && answer.status !== 404) throw this.#refused(`deleting ${repository}@${digest}`, answer.status, await answer.text());
  }

  /** The repositories the registry lists under `prefix`: where a prune looks for gone Previews' images. */
  async listUnder(prefix: string): Promise<string[]> {
    return this.#repositoriesUnder(await this.refreshToken(), prefix);
  }

  /**
   * When `repository` was last updated, as the registry says (`lastUpdateTime`):
   * how a prune tells a gone Preview's images from those a deploy elsewhere
   * just pushed. Null when the repository is gone.
   *
   * Source: `GET /acr/v1/{name}` (getProperties) in Azure's REST API specs,
   * specification/containerregistry/data-plane/Registry/routes.tsp, its body as
   * examples/2021-07-01/GetRepositoryAttributes.json gives it (`lastUpdateTime`
   * `2018-09-07T16:30:46.6583219Z`); its scope `metadata_read`, the action
   * `metadata/read` behind `az acr repository show` (Learn, "Token-based
   * repository permissions"). The 404 for a repository gone is a guess, as
   * `DELETE /acr/v1/{name}` answers one (purge.ts).
   */
  async lastUpdated(repository: string): Promise<string | null> {
    const access = await this.#accessToken(await this.refreshToken(), `repository:${repository}:metadata_read`);
    const answer = await this.#send(`/acr/v1/${repository}`, { method: "GET", headers: { authorization: `Bearer ${access}` } });

    if (answer.status === 404) return null;

    if (!answer.ok) throw this.#refused(`reading ${repository}'s attributes`, answer.status, await answer.text());

    return z.object({ lastUpdateTime: z.string() }).parse(await answer.json()).lastUpdateTime;
  }

  /**
   * Whether any repository under `prefix` still holds a tagged image: a
   * wiped one stays listed with no tags, and a destroy has nothing to
   * delete in it.
   */
  async taggedUnder(prefix: string): Promise<boolean> {
    // Asked for several prefixes at once (the Project's images, the build tools), the client trades its token and reads the catalog once.
    this.#listed ??= this.refreshToken().then(async (token) => ({ token, repositories: await this.#repositoriesUnder(token, "") }));

    const { token: refreshToken, repositories } = await this.#listed;

    for (const repository of repositories.filter((name) => isUnder(name, prefix))) {
      const access = await this.#accessToken(refreshToken, `repository:${repository}:pull`);

      if ((await this.#tagsOf(repository, { authorization: `Bearer ${access}` })).length > 0) return true;
    }

    return false;
  }

  /** The repositories the registry lists under `prefix`, every page of its catalog. */
  async #repositoriesUnder(refreshToken: string, prefix: string): Promise<string[]> {
    const catalog = await this.#accessToken(refreshToken, "registry:catalog:*");
    const repositories: string[] = [];
    let page: string | null = "/v2/_catalog?n=100";

    const seen = new Set<string>();

    while (page !== null) {
      // A registry that links back to a page it gave already would loop forever.
      if (seen.has(page)) throw new AzineError("AZURE_OPERATION_FAILED", `The registry ${this.#loginServer} lists its repositories in a loop (${page})`);

      seen.add(page);

      const answer = await this.#send(page, { method: "GET", headers: { authorization: `Bearer ${catalog}` } });

      if (!answer.ok) throw this.#refused("listing its repositories", answer.status, await answer.text());

      repositories.push(...z.object({ repositories: z.array(z.string()).nullish() }).parse(await answer.json()).repositories ?? []);
      // The next page, as the registry links it: `</v2/_catalog?last=…&n=100>; rel="next"`.
      page = /<([^>]+)>;\s*rel="next"/.exec(answer.headers.get("link") ?? "")?.[1] ?? null;
    }

    return repositories.filter((repository) => isUnder(repository, prefix));
  }

  /** The tags `repository` holds; none when it is gone. */
  async #tagsOf(repository: string, auth: { authorization: string }): Promise<string[]> {
    const listed = await this.#send(`/v2/${repository}/tags/list`, { method: "GET", headers: auth });

    if (listed.status === 404) return [];

    if (!listed.ok) throw this.#refused(`listing ${repository}'s tags`, listed.status, await listed.text());

    return z.object({ tags: z.array(z.string()).nullish() }).parse(await listed.json()).tags ?? [];
  }

  async #accessToken(refreshToken: string, scope: string): Promise<string> {
    return accessAnswer.parse(await this.#post("/oauth2/token", { grant_type: "refresh_token", service: this.#loginServer, scope, refresh_token: refreshToken })).access_token;
  }

  async #post(path: string, form: Record<string, string>): Promise<Json> {
    const answer = await this.#send(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
    const text = await answer.text();

    if (!answer.ok) throw this.#refused(path === "/oauth2/exchange" ? "the token exchange" : "a repository token", answer.status, text);

    return z.json().parse(JSON.parse(text));
  }

  async #send(path: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Response> {
    const endpoint = this.#cloud.registryEndpoint(this.#loginServer);
    const headers = endpoint.host === undefined ? init.headers : { ...init.headers, host: endpoint.host };
    const url = new URL(path, endpoint.origin);

    // Only a path on the registry's own origin: a link the registry hands back (the next page) never takes its token elsewhere.
    if (!path.startsWith("/") || path.startsWith("//") || url.origin !== new URL(endpoint.origin).origin) {
      throw new AzineError("AZURE_OPERATION_FAILED", `The registry ${this.#loginServer} pointed azine at ${path}, off its own address, so azine didn't follow it`);
    }

    return this.#fetch(new Request(url.href, { ...init, headers, redirect: "manual" })).catch((cause: Error) => {
      throw new AzineError("NETWORK_UNREACHABLE", `Could not reach the registry ${this.#loginServer}: ${cause.message}`, { details: { host: this.#loginServer }, cause });
    });
  }

  #refused(what: string, status: number, body: string): AzineError {
    if (refusedForNetwork(body)) return registryUnreachable(this.#loginServer, body, this.#command);

    return new AzineError("AZURE_OPERATION_FAILED", `The registry ${this.#loginServer} refused ${what} (HTTP ${status})${body === "" ? "" : `: ${body.slice(0, 300)}`}`, {
      details: { status },
    });
  }
}
