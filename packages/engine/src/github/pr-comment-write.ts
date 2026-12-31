import { emptyPrComment, isPrComment, prCommentState, renderPrComment, withPrChange } from "./pr-comment.ts";

import type { GitHubClient, GitHubRepoName } from "./client.ts";
import type { PrCommentChange, PrCommentState, PrRow } from "./pr-comment.ts";

// Finding and writing azine's pull request comment: the merge lookup, the
// comment found by its marker and its author, and the edit or the new
// comment. The CLI's CI run keeps the env, the token and the failure notice.

/**
 * The author of a comment written with a GitHub Actions run's GITHUB_TOKEN
 * (observed 2026-11-30).
 */
const actionsBot = "github-actions[bot]";

/** Where a comment goes: the repository, the pull request, and the branch and commit a new comment starts from. */
export type PrCommentTarget = { repository: GitHubRepoName; number: number; branch: string; commit: string };

/**
 * The login the token's comments carry, lowercased (GitHub's logins match
 * whatever the case): a person's token's own, or `github-actions[bot]` for
 * a token that is no user's, the run's GITHUB_TOKEN azine-action hands
 * over by default.
 */
export async function prCommentAuthor(client: GitHubClient): Promise<string> {
  return ((await client.tokenLogin()) ?? actionsBot).toLowerCase();
}

/** The pull request merged into `commit` ("List pull requests associated with a commit"), or null for a push of no pull request. */
export async function mergedPullRequest(client: GitHubClient, repository: GitHubRepoName, commit: string): Promise<number | null> {
  const pulls = await client.commitPulls(repository.owner, repository.name, commit);
  const merged = pulls.find((pull) => pull.mergeCommitSha === commit) ?? pulls.find((pull) => pull.mergedAt !== null);

  return merged?.number ?? null;
}

/**
 * Writes `change` on azine's comment, read again first so a run that ran
 * meanwhile keeps its rows; made when `create` and none is found. The
 * author is asked only once the comments are read. `shown`: the state as the
 * comment may show it, since anyone reads a public repository's.
 */
export async function upsertPrComment(client: GitHubClient, target: PrCommentTarget, change: PrCommentChange, options: { create: boolean; author: () => Promise<string>; shown: (state: PrCommentState) => PrCommentState }): Promise<void> {
  const { owner, name } = target.repository;
  const { number } = target;
  const comments = await client.comments(owner, name, number);

  if (comments === null) throw new Error(`GitHub found no pull request #${number} in ${owner}/${name}`);

  // The first comment with the marker by the token's own author is azine's, whatever has been edited around it;
  // anyone who may comment can post the marker, so another author's is never edited or read.
  const author = await options.author();
  const found = comments.find((comment) => comment.author?.toLowerCase() === author && isPrComment(comment.body));

  if (found === undefined && !options.create) return;

  const state = options.shown(withPrChange((found === undefined ? null : prCommentState(found.body)) ?? emptyPrComment(target.branch, target.commit), change));
  const body = renderPrComment(state);

  if (found !== undefined) {
    if (found.body === body) return;

    // Gone between the read and the edit: written anew below.
    if ((await client.updateComment(owner, name, found.id, body)) !== null) return;
  }

  await client.createComment(owner, name, number, body);
}

/** An App's row when its deploy failed: ❌ linking the run's log. */
export function prFailedRow(at: string, log: string | null): PrRow {
  return { status: "failed", url: null, log, at, deployed: null };
}

/** The rows of the Apps as a deploy left them (deployed ✅, unchanged ⏭️, else ❌): a job or a moved App has none. */
export function prRowsOf(apps: { name: string; outcome: string; url: string | null }[], at: string, log: string | null): Record<string, PrRow> {
  return Object.fromEntries(
    apps.flatMap((app): [string, PrRow][] => {
      if (app.outcome === "moved") return [];

      if (app.outcome === "deployed") return [[app.name, { status: "ready", url: app.url, log: null, at, deployed: at }]];

      if (app.outcome === "unchanged") return [[app.name, { status: "unchanged", url: app.url, log: null, at, deployed: null }]];

      return [[app.name, prFailedRow(at, log)]];
    }),
  );
}
