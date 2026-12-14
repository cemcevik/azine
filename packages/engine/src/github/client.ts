import { z } from "zod";

import { pause } from "../deps.ts";
import { AzineError, issuesText } from "../errors.ts";
import { backoff, fetchAnswer, lostToNetwork, networkRetry, parseJson, retryAfter } from "../http/send.ts";

import type { EngineDeps } from "../deps.ts";
import type { Json, SentResponse } from "../http/send.ts";

// azine's own client for GitHub's REST API (the GitHub calls in the
// engine, no `node:*`), the port beside ARM's and Graph's. It reads a
// repository; lists, creates and edits a pull request's comments and finds
// the pull requests a commit belongs to; and reads the token's own login,
// the author of the comments it writes.
// GitHub's REST docs quoted here are the github/docs sources under
// content/rest/using-the-rest-api/, read 2026-11-28.

/** What the GitHub client needs from the engine's injected dependencies: no Azure credential, its token is GitHub's own. */
export type GitHubDeps = Pick<EngineDeps, "fetch" | "clock" | "logger">;

/** GitHub's REST API on github.com, where `GITHUB_API_URL` points when it isn't set otherwise. */
export const githubApiUrl = "https://api.github.com";

/**
 * The REST API version azine's requests are written against
 * ("Getting started with the REST API": the `X-GitHub-Api-Version` header);
 * `gh` was observed sending the same.
 */
const apiVersion = "2022-11-28";

/** How many times a request GitHub failed or throttled is sent before its answer reaches the caller. */
const maxAttempts = 4;

/** The longest wait azine sits out before a retry; GitHub asking for longer (a primary rate limit's reset an hour away) reaches the caller. */
const maxRetryWaitMs = 60_000;

/** How many redirects a request follows, each on the API's own origin. */
const maxRedirects = 3;

/** GitHub's error body: `{"message", "documentation_url"}` ("Troubleshooting the REST API"). */
const errorBody = z.object({ message: z.string() });

/** GitHub's 403 to an installation token, a GitHub Actions run's GITHUB_TOKEN, on `GET /user` (observed 2026-11-30). */
const installationRefusal = "Resource not accessible by integration";

/**
 * A repository as `GET /repos/{owner}/{repo}` answers it, the fields azine
 * reads: its numeric `id`, its owner's `login` and numeric `id` (the OIDC
 * subject's IDs), whether it is
 * `private`, and its `default_branch` (REST reference, "Get a repository").
 */
const repositoryBody = z.object({
  id: z.number(),
  name: z.string(),
  private: z.boolean(),
  default_branch: z.string(),
  owner: z.object({ login: z.string(), id: z.number() }),
});

/** A comment as "List issue comments" answers it: the fields azine reads ("Issue comments", REST reference; a pull request is an issue there). */
const commentBody = z.object({ id: z.number(), body: z.string().nullish(), user: z.object({ login: z.string() }).nullish() });

/** A comment on a pull request: its numeric ID, which "Update an issue comment" takes, its Markdown, and its author's login (null for a deleted account's). */
export type GitHubComment = { id: number; body: string; author: string | null };

/** "Get the authenticated user": the field azine reads. */
const userBody = z.object({ login: z.string() });

/**
 * A pull request as "List pull requests associated with a commit" answers
 * it, the fields azine reads: its number, and when and into which commit
 * it was merged (null while open or closed unmerged).
 */
const pullBody = z.object({ number: z.number(), merged_at: z.string().nullish(), merge_commit_sha: z.string().nullish() });

/** A pull request a commit belongs to. */
export type GitHubPull = { number: number; mergedAt: string | null; mergeCommitSha: string | null };

/** "List issue comments" takes `per_page` up to 100 ("Using pagination in the REST API"). */
const perPage = 100;

/** The most pages of comments azine reads before it stops looking: 3,000 comments. */
const maxPages = 30;

/**
 * A repository as azine keeps it: its names and numeric IDs, whether it's
 * private, and its default branch.
 */
export type GitHubRepository = { owner: string; ownerId: number; name: string; id: number; private: boolean; defaultBranch: string };

/** A repository by its owner's name and its own: `owner/name` in GitHub's URLs and `GITHUB_REPOSITORY`. */
export type GitHubRepoName = Pick<GitHubRepository, "owner" | "name">;

export type GitHubOptions = {
  /** The API's base URL (`GITHUB_API_URL`), default github.com's; tests point it at a stand-in. */
  apiUrl?: string;
  /** The token requests are sent with; null sends none, as for a public repository. */
  token: string | null;
  signal?: AbortSignal;
};

type Method = "GET" | "POST" | "PATCH";

/**
 * GitHub's REST API with one token, or none. A throttled request (403 or
 * 429 with `retry-after`, or `x-ratelimit-remaining: 0` until
 * `x-ratelimit-reset`) and GitHub's own failures (5xx) are sent again after
 * the wait GitHub names ("Rate limits for the REST API", "Exceeding the rate
 * limit"); a redirect is followed on the API's own origin only, so the token
 * goes nowhere else ("Best practices": "you should follow the redirect").
 */
export class GitHubClient {
  readonly #deps: GitHubDeps;
  readonly #origin: string;
  readonly #base: string;
  readonly #token: string | null;
  readonly #signal: AbortSignal | undefined;

  constructor(deps: GitHubDeps, options: GitHubOptions) {
    const url = new URL(options.apiUrl ?? githubApiUrl);

    this.#deps = deps;
    this.#origin = url.origin;
    // GitHub Enterprise Server's API sits under a path (`/api/v3`); github.com's at the root.
    this.#base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
    this.#token = options.token;
    this.#signal = options.signal;
  }

  /**
   * The repository `owner/name`, or null when GitHub answers 404: it isn't
   * there, or it is private and this token (or no token) may not see it,
   * which GitHub answers alike ("Troubleshooting the REST API": "404 Not
   * Found for an existing resource").
   */
  async repository(owner: string, name: string): Promise<GitHubRepository | null> {
    const path = repoPath(owner, name);
    const answer = await this.#send("GET", path);

    if (answer.status === 404) return null;

    const read = this.#parsed("GET", path, answer, repositoryBody);

    return { owner: read.owner.login, ownerId: read.owner.id, name: read.name, id: read.id, private: read.private, defaultBranch: read.default_branch };
  }

  /**
   * Every comment on pull request `number`, oldest first, page by page
   * ("List issue comments": a pull request is an issue to this endpoint;
   * "Using pagination in the REST API": `per_page` up to 100, `page` from
   * 1, a short page is the last). Null when GitHub answers 404.
   */
  async comments(owner: string, name: string, number: number): Promise<GitHubComment[] | null> {
    const found: GitHubComment[] = [];

    for (let page = 1; page <= maxPages; page += 1) {
      const path = `${repoPath(owner, name)}/issues/${number}/comments?per_page=${perPage}&page=${page}`;
      const answer = await this.#send("GET", path);

      if (answer.status === 404) return null;

      const read = this.#parsed("GET", path, answer, z.array(commentBody));

      found.push(...read.map(commentOf));

      if (read.length < perPage) break;
    }

    return found;
  }

  /** Posts a comment on pull request `number` ("Create an issue comment": 201 with the comment). */
  async createComment(owner: string, name: string, number: number, body: string): Promise<GitHubComment> {
    const path = `${repoPath(owner, name)}/issues/${number}/comments`;
    const answer = await this.#send("POST", path, { body });

    if (answer.status === 404) throw notFound("POST", path);

    return commentOf(this.#parsed("POST", path, answer, commentBody));
  }

  /** Replaces comment `id`'s Markdown ("Update an issue comment": 200 with the comment); null when it is gone (404). */
  async updateComment(owner: string, name: string, id: number, body: string): Promise<GitHubComment | null> {
    const path = `${repoPath(owner, name)}/issues/comments/${id}`;
    const answer = await this.#send("PATCH", path, { body });

    if (answer.status === 404) return null;

    return commentOf(this.#parsed("PATCH", path, answer, commentBody));
  }

  /**
   * The token's own login ("Get the authenticated user"), the author its
   * comments carry; null for a token that is no user's, as a GitHub
   * Actions run's GITHUB_TOKEN, an app installation's, which GitHub answers
   * 403 "Resource not accessible by integration" (observed 2026-11-30).
   * Any other 403 (a person's token an organisation's SSO hasn't
   * authorised, a rate limit) refuses, so a person's token is never taken
   * for the bot.
   */
  async tokenLogin(): Promise<string | null> {
    const path = "/user";
    const answer = await this.#send("GET", path, undefined, [403]);

    if (answer.status === 403) {
      const error = errorBody.safeParse(parseJson(answer.text));

      if (!rateLimited(answer) && error.success && error.data.message === installationRefusal) return null;

      throw refusal("GET", path, answer, this.#origin);
    }

    if (answer.status === 404) throw notFound("GET", path);

    return this.#parsed("GET", path, answer, userBody).login;
  }

  /**
   * The pull requests commit `sha` belongs to ("List pull requests
   * associated with a commit": the merged one for a merge's commit on the
   * default branch, open ones for a branch's). Empty for a 404.
   */
  async commitPulls(owner: string, name: string, sha: string): Promise<GitHubPull[]> {
    const path = `${repoPath(owner, name)}/commits/${encodeURIComponent(sha)}/pulls`;
    const answer = await this.#send("GET", path);

    if (answer.status === 404) return [];

    return this.#parsed("GET", path, answer, z.array(pullBody)).map((pull) => ({ number: pull.number, mergedAt: pull.merged_at ?? null, mergeCommitSha: pull.merge_commit_sha ?? null }));
  }

  #parsed<T>(method: Method, path: string, answer: SentResponse, schema: z.ZodType<T>): T {
    const parsed = schema.safeParse(parseJson(answer.text));

    if (!parsed.success) throw new AzineError("INTERNAL_ERROR", `GitHub answered ${method} ${path} with a body azine can't read: ${issuesText(parsed.error)}`);

    return parsed.data;
  }

  /** Sends a request, retried and redirected as the class says; a 2xx, a 404 or a status in `passed` reaches the caller, any other refusal throws. */
  async #send(method: Method, path: string, body?: Json, passed: number[] = []): Promise<SentResponse> {
    if (!path.startsWith("/") || path.startsWith("//")) throw new AzineError("INTERNAL_ERROR", `A GitHub path starts with a single /, got ${path}`);

    let url = `${this.#base}${path}`;

    for (let redirects = 0, attempt = 1; ; ) {
      this.#signal?.throwIfAborted();

      // A network error sends a GET or a PATCH (`updateComment` sets the body to a value) again; never a POST, which would leave a second comment.
      const sent = await this.#fetchOnce(method, url, body).catch((error: Error) => lostToNetwork(error, method === "GET" || method === "PATCH", attempt, maxAttempts));

      if (sent instanceof AzineError) {
        await pause(this.#deps.clock, networkRetry(this.#deps, "github", { method, path }, attempt, sent), this.#signal);
        attempt += 1;
        continue;
      }

      const answer = sent;

      this.#deps.logger.log("debug", "github.request", { method, path: new URL(url).pathname, status: answer.status });

      const location = answer.headers.get("location");

      if ([301, 302, 307, 308].includes(answer.status) && location !== null && redirects < maxRedirects) {
        const next = new URL(location, url);

        // A redirect off the API's origin would carry the token there: it reaches the caller as a refusal instead.
        if (next.origin !== this.#origin) throw refusal(method, path, answer, this.#origin);

        url = next.href;
        redirects += 1;
        continue;
      }

      const wait = this.#retryWait(answer, attempt);

      if (wait === null) {
        if (answer.status >= 200 && answer.status < 300) return answer;

        if (answer.status === 404 || passed.includes(answer.status)) return answer;

        throw refusal(method, path, answer, this.#origin);
      }

      this.#deps.logger.log("debug", "github.retry", { method, path, status: answer.status, attempt, delayMs: wait });
      await pause(this.#deps.clock, wait, this.#signal);
      attempt += 1;
    }
  }

  /** How long to wait before sending again, or null when the answer goes to the caller as it is. */
  #retryWait(answer: SentResponse, attempt: number): number | null {
    if (attempt >= maxAttempts) return null;

    const throttled = (answer.status === 403 || answer.status === 429) && rateLimited(answer);

    if (!throttled && answer.status < 500) return null;

    const reset = Number(answer.headers.get("x-ratelimit-reset") ?? "");
    const named = retryAfter(answer.headers, this.#deps.clock.now()) ?? (answer.headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset) ? Math.max(0, reset * 1_000 - this.#deps.clock.now()) : null);
    const wait = named ?? backoff(attempt);

    return wait > maxRetryWaitMs ? null : wait;
  }

  async #fetchOnce(method: Method, url: string, body: Json | undefined): Promise<SentResponse> {
    // "All API requests must include a valid User-Agent header" ("Getting started with the REST API").
    const headers = new Headers({ accept: "application/vnd.github+json", "x-github-api-version": apiVersion, "user-agent": "azine" });

    if (this.#token !== null) headers.set("authorization", `Bearer ${this.#token}`);

    if (body !== undefined) headers.set("content-type", "application/json");

    return fetchAnswer(this.#deps.fetch, new Request(url, { method, headers, body: body === undefined ? null : JSON.stringify(body), redirect: "manual", signal: this.#signal ?? null }), this.#signal);
  }
}

/** A comment as azine keeps it. */
function commentOf(read: z.infer<typeof commentBody>): GitHubComment {
  return { id: read.id, body: read.body ?? "", author: read.user?.login ?? null };
}

/** A repository's API path, its names encoded. */
function repoPath(owner: string, name: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

/** Whether a 403 or 429 is GitHub's rate limit ("Rate limits for the REST API": `retry-after`, or `x-ratelimit-remaining: 0`), not a refusal. */
function rateLimited(answer: SentResponse): boolean {
  return answer.headers.get("x-ratelimit-remaining") === "0" || answer.headers.has("retry-after");
}

/** A 404 where azine needs the resource: a pull request the token may not see. */
function notFound(method: Method, path: string): AzineError {
  return new AzineError("INTERNAL_ERROR", `GitHub answered ${method} ${path} with 404: not there, or not visible to this token`, { details: { request: `${method} ${path}`, githubStatus: 404 } });
}

/**
 * GitHub's refusal as an AzineError, its status in `details.githubStatus`:
 * a token GitHub doesn't take (401) is AUTH_FAILED; a request it forbids,
 * or a rate limit longer than azine waits (403, 429), PERMISSION_DENIED;
 * GitHub failing (5xx) after azine's tries NETWORK_UNREACHABLE, which
 * running the command again may fix, its `details.host` the host the
 * client asked (`origin`: GHES's own, not github.com's); anything else
 * INTERNAL_ERROR.
 *
 * A 403 an organisation's SAML SSO sends a token it hasn't authorised
 * carries an `X-GitHub-SSO` header, and `details.githubSso` is true: GitHub
 * documents the header, not the message (read 2026-12-02).
 */
function refusal(method: Method, path: string, answer: SentResponse, origin: string): AzineError {
  const parsed = errorBody.safeParse(parseJson(answer.text));
  const message = parsed.success ? parsed.data.message : `HTTP ${answer.status}`;
  const sso = answer.status === 403 && answer.headers.has("x-github-sso");
  const details = { request: `${method} ${path}`, githubStatus: answer.status, ...(sso && { githubSso: true }) };

  if (answer.status === 401) return new AzineError("AUTH_FAILED", `GitHub refused the login's token: ${message}`, { details });

  if (answer.status === 403 || answer.status === 429) {
    return new AzineError("PERMISSION_DENIED", rateLimited(answer) ? `GitHub's rate limit refused ${method} ${path} for now: ${message}` : `GitHub refused ${method} ${path}: ${message}`, { details });
  }

  if (answer.status >= 500) return new AzineError("NETWORK_UNREACHABLE", `GitHub answered ${method} ${path} with ${message}`, { details: { ...details, host: new URL(origin).host } });

  return new AzineError("INTERNAL_ERROR", `GitHub answered ${method} ${path} with ${answer.status}: ${message}`, { details });
}
