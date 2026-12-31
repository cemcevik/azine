import { readFile } from "node:fs/promises";

import { AzineError, GitHubClient, mergedPullRequest, prCommentAuthor, prFailedRow, prCommentStateSchema, prRowsOf, upsertPrComment, withoutSignInIds } from "@azine/engine";
import { z } from "zod";

import { writeRunnerFile } from "./ci-hiding.ts";
import { ciRunOf } from "./ci-run.ts";
import { githubClient } from "./deps.ts";

import type { Invocation, Io } from "./cli.ts";
import type { DeployNotice, DeployResult } from "./deploy-state.ts";
import type { GitHubRepoName, PrCommentChange, PrCommentState, PrRow, PrSignIn } from "@azine/engine";

// The pull request comment from a CI run: a Preview deploy sets its Apps
// to 🔄 before the Plan
// and to ✅ / ❌ at its end, a `closed` run's `preview rm` to 🗑️, and the
// production run after a merge adds the Production row. The comment is
// written with the run's own GITHUB_TOKEN (azine-action exports it as AZINE_GITHUB_TOKEN) through
// the engine's GitHub port, which finds the comment and writes it;
// a write GitHub refuses is notice `pr-comment-failed`, never
// a failed deploy.

export type PrCommentFailed = Extract<DeployNotice, { kind: "pr-comment-failed" }>;

/** What azine reads of the event that started the run (`GITHUB_EVENT_PATH`, the webhook payload: "Webhook events and payloads", pull_request). */
const eventSchema = z.looseObject({ pull_request: z.looseObject({ number: z.number(), head: z.looseObject({ sha: z.string(), ref: z.string() }) }).optional() });

type Event = z.infer<typeof eventSchema>;

/** The Apps a failed deploy's error names in `details.apps`, each as it ended (deploy's "partial failure" envelope). */
export const endedApps = z.array(z.looseObject({ name: z.string(), outcome: z.string(), url: z.string().nullable() }));

export type EndedApps = z.infer<typeof endedApps>;

/** The pull request event's payload, or nothing when the run has none azine can read. */
async function eventOf(path: string | undefined): Promise<Event> {
  if (path === undefined || path === "") return {};

  const text = await readFile(path, "utf8").catch(() => null);

  if (text === null) return {};

  try {
    return eventSchema.safeParse(JSON.parse(text)).data ?? {};
  } catch {
    return {};
  }
}

/** The repository the run is for, `GITHUB_REPOSITORY`'s `owner/name`. */
function repositoryOf(env: Record<string, string | undefined>): GitHubRepoName | null {
  const [owner, name, ...rest] = (env.GITHUB_REPOSITORY ?? "").split("/");

  return owner === undefined || owner === "" || name === undefined || name === "" || rest.length > 0 ? null : { owner, name };
}

/**
 * One CI run's hand on its pull request's comment; built only in CI mode.
 * Every write reads the comment again first, so a run that ran meanwhile
 * keeps its rows; the first failure becomes the run's notice and the
 * later writes go on (a refused 🔄 may be followed by a ✅ that passes).
 */
export class PrComment {
  readonly #invocation: Invocation;
  readonly #client: GitHubClient | null;
  readonly #repository: GitHubRepoName | null;
  readonly #log: string | null;
  #number: number | null;
  readonly #branch: string;
  readonly #commit: string;
  #failed: PrCommentFailed | null = null;
  #login: string | null = null;

  private constructor(invocation: Invocation, fields: { number: number | null; branch: string; commit: string }) {
    const { env } = invocation.io;
    const token = env.AZINE_GITHUB_TOKEN === undefined || env.AZINE_GITHUB_TOKEN === "" ? (env.GITHUB_TOKEN ?? "") : env.AZINE_GITHUB_TOKEN;

    this.#invocation = invocation;
    this.#repository = repositoryOf(env);
    this.#client = token === "" ? null : githubClient(invocation, token);
    this.#log = ciRunOf(env)?.run ?? null;
    this.#number = fields.number;
    this.#branch = fields.branch;
    this.#commit = fields.commit;
  }

  /**
   * A pull request run's comment (a Preview deploy, a `closed` run's
   * `preview rm`): its number from the event, else `GITHUB_REF`; null
   * outside CI mode or in a run for no pull request.
   */
  static async forPullRequest(invocation: Invocation, branch: string): Promise<PrComment | null> {
    const run = ciRunOf(invocation.io.env);

    if (run === null) return null;

    const event = await eventOf(invocation.io.env.GITHUB_EVENT_PATH);
    const number = event.pull_request?.number ?? run.pullRequest;

    if (number === null) return null;

    return new PrComment(invocation, { number, branch: event.pull_request?.head.ref ?? branch, commit: event.pull_request?.head.sha ?? invocation.io.env.GITHUB_SHA ?? "" });
  }

  /** A production run's comment: the pull request merged into `GITHUB_SHA`, found when the deploy ends; null outside CI mode or with no commit to look for. */
  static forProduction(invocation: Invocation): PrComment | null {
    const sha = invocation.io.env.GITHUB_SHA ?? "";

    if (ciRunOf(invocation.io.env) === null || sha === "") return null;

    return new PrComment(invocation, { number: null, branch: "", commit: sha });
  }

  /** The run's notice `pr-comment-failed`, once a write failed. */
  get failed(): PrCommentFailed | null {
    return this.#failed;
  }

  /** Before the Plan: every App the deploy names is 🔄 Deploying. */
  async deploying(apps: string[]): Promise<void> {
    const at = this.#now();

    await this.#write(this.#previewChange(Object.fromEntries(apps.map((app): [string, PrRow] => [app, { status: "deploying", url: null, log: null, at, deployed: null }])), []), true);
  }

  /** The deploy's end: ✅ Ready with its Preview, ⏭️ Unchanged, and the sign-in lines its deploy named; the result gains the notice if a write failed. */
  async deployed<Result extends DeployResult>(result: Result): Promise<Result> {
    const at = this.#now();
    const signIn = (result.notices ?? []).flatMap((notice): PrSignIn[] => (notice.kind === "redirect-uri-needed" ? [{ registration: notice.registration.name, clientId: notice.registration.clientId, line: notice.line, command: notice.command }] : []));

    await this.#write(this.#previewChange(this.#rowsOf(result.apps ?? [], at), signIn), true);

    return this.#noticed(result);
  }

  /** A deploy that failed: the Apps it deployed as they ended, the others ❌ Failed linking the run's log. */
  async deployFailed(apps: string[], ended: EndedApps | undefined): Promise<void> {
    const at = this.#now();
    const rows = ended === undefined ? Object.fromEntries(apps.map((app): [string, PrRow] => [app, this.#failedRow(at)])) : this.#rowsOf(ended, at);

    await this.#write(this.#previewChange(rows, []), true);
  }

  /** A `closed` run's `preview rm`: every App 🗑️ Removed, or ❌ Failed when the removal failed; the result gains the notice if the write failed. */
  async removed<Result extends { notices?: unknown[] }>(result: Result, failed = false): Promise<Result> {
    await this.#write({ kind: "removed", at: this.#now(), failed: failed ? { log: this.#log } : null }, false);

    return this.#noticed(result);
  }

  /** The production run's end: ✅ live at its address, or ❌ with the log, on the merged pull request's comment. */
  async production<Result extends DeployResult | null>(result: Result): Promise<Result> {
    const url = result === null ? null : firstUrl(result);

    await this.#write({ kind: "production", production: result === null ? { status: "failed", url: null, log: this.#log, at: this.#now() } : { status: "live", url, log: null, at: this.#now() } }, false);

    return result === null ? result : this.#noticed(result);
  }

  #now(): string {
    return new Date(this.#invocation.io.clock.now()).toISOString();
  }

  #failedRow(at: string): PrRow {
    return prFailedRow(at, this.#log);
  }

  /** The rows of the Apps as a deploy's `apps[]` left them. */
  #rowsOf(apps: { name: string; outcome: string; url: string | null }[], at: string): Record<string, PrRow> {
    return prRowsOf(apps, at, this.#log);
  }

  #previewChange(rows: Record<string, PrRow>, signIn: PrSignIn[]): PrCommentChange {
    return { kind: "preview", branch: this.#branch, commit: this.#commit, rows, signIn };
  }

  #noticed<Result extends { notices?: unknown[] }>(result: Result): Result {
    if (this.#failed === null) return result;

    return { ...result, notices: [...(result.notices ?? []), this.#failed] };
  }

  /** Writes `change` on the comment, made when `create` and none is found; a failure is kept as the notice. */
  async #write(change: PrCommentChange, create: boolean): Promise<void> {
    try {
      await this.#writeOnce(change, create);
    } catch (error) {
      this.#failed ??= this.#notice(error instanceof Error ? error.message : String(error), error instanceof AzineError && error.details?.["githubSso"] === true);
    }
  }

  async #writeOnce(change: PrCommentChange, create: boolean): Promise<void> {
    const client = this.#client;
    const repository = this.#repository;

    if (repository === null) throw new Error("GITHUB_REPOSITORY doesn't name a repository as owner/name");

    if (client === null) throw new Error("no token: azine-action hands azine the run's token as AZINE_GITHUB_TOKEN");

    const number = this.#number ?? (await mergedPullRequest(client, repository, this.#commit));

    // A push with no pull request touches no comment.
    if (number === null) return;

    this.#number = number;

    await upsertPrComment(client, { repository, number, branch: this.#branch, commit: this.#commit }, change, { create, author: () => this.#author(client), shown: (state) => this.#shown(state) });
  }

  /** The comment as this run may show it: a Template's without IDs and the names of resources, in the state its marker carries too. */
  #shown(state: PrCommentState): PrCommentState {
    const { hiding } = this.#invocation.io;

    return hiding === undefined ? state : prCommentStateSchema.parse(hiding.json(withoutSignInIds(state)));
  }

  /** The login the token's comments carry, lowercased, asked once a run. */
  async #author(client: GitHubClient): Promise<string> {
    this.#login ??= await prCommentAuthor(client);

    return this.#login;
  }

  /** The notice for a refusal saying `why`, its closing sentence the fix: a token an organisation's SAML SSO refused (`sso`) needs authorising there, any other refusal `pull-requests: write`. */
  #notice(why: string, sso: boolean): PrCommentFailed {
    const on = this.#number === null ? "the pull request comment" : `the comment on pull request #${this.#number}`;
    const fix = sso ? "the token needs authorising for the organisation's SSO" : "the workflow's token needs pull-requests: write";

    return { kind: "pr-comment-failed", message: `azine couldn't write ${on}: ${why}. The deploy itself is unaffected; ${fix}`, pullRequest: this.#number };
  }
}

/** A deploy's address: its first App with one, else the run's own; null when it has none. */
function firstUrl(result: DeployResult): string | null {
  return (result.apps ?? []).find((app) => app.url !== null)?.url ?? result.url;
}

/**
 * A Preview deploy on a GitHub runner writes `url=<the Preview's URL>` to
 * `$GITHUB_OUTPUT`, the `deploy` step's output the workflow's
 * `preview-url` job names for "View deployment" (GitHub's docs,
 * "Workflow commands", setting an output parameter). The
 * first App with an address gives it.
 */
export async function writePreviewOutput(io: Pick<Io, "env" | "hiding">, result: DeployResult): Promise<void> {
  const url = firstUrl(result);

  if (ciRunOf(io.env) === null || url === null || /[\r\n]/.test(url)) return;

  await writeRunnerFile(io, "GITHUB_OUTPUT", `url=${url}`);
}
