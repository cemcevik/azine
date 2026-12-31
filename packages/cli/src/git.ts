// The CLI's one reading of git: the engine never reads git, it takes the
// branch name this hands it.

import { access } from "node:fs/promises";
import { join, resolve } from "node:path";

import { firstLine, runCommand } from "./build/run.ts";

import type { GitHubRepoName } from "@azine/engine";

/** The branch checked out in `folder`, or why git names none: no repository (or no git), or a detached HEAD. */
export type CurrentBranch = { branch: string } | { reason: "no-git" | "detached" };

/** The branch checked out in `folder`'s repository, as git names it. */
export async function currentBranch(folder: string, env: Record<string, string | undefined>): Promise<CurrentBranch> {
  const git = (args: string[]) => runCommand(["git", ...args], { cwd: folder, env });
  const inRepo = await git(["rev-parse", "--is-inside-work-tree"]);

  if (inRepo === null || inRepo.exitCode !== 0 || inRepo.stdout.trim() !== "true") return { reason: "no-git" };

  // `symbolic-ref` names the branch HEAD points to, a new one with no commit yet included; it fails quietly on a detached HEAD.
  const head = await git(["symbolic-ref", "--short", "-q", "HEAD"]);
  const branch = head?.exitCode === 0 ? head.stdout.trim() : "";

  return branch === "" ? { reason: "detached" } : { branch };
}

/** The branch `--branch` names, or, when it names none, the one checked out in `folder`. */
export async function namedOrCurrentBranch(named: string | undefined, folder: string, env: Record<string, string | undefined>): Promise<CurrentBranch> {
  return named === undefined || named === "" ? currentBranch(folder, env) : { branch: named };
}

/** Why git names no branch, as PREVIEW_NEEDS_BRANCH's message opens with it. */
export function noBranchReason(reason: "no-git" | "detached"): string {
  return reason === "no-git" ? "this folder isn't in a git repository" : "git names no branch here (detached HEAD)";
}

/**
 * The repository's default branch:
 * the one `origin/HEAD` names, else `main`, else `master`, whichever
 * exists here; in a repository without any commit, where no branch exists
 * yet, the one checked out. Null when there is none, or outside a repository.
 */
export async function defaultBranch(folder: string, env: Record<string, string | undefined>): Promise<string | null> {
  const git = (args: string[]) => runCommand(["git", ...args], { cwd: folder, env });
  const remoteHead = await git(["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
  const named = remoteHead?.exitCode === 0 ? remoteHead.stdout.trim().replace(/^origin\//, "") : "";

  if (named !== "") return named;

  const fallbacks = ["main", "master"];
  const found = await Promise.all(fallbacks.map((branch) => git(["rev-parse", "--verify", "-q", `refs/heads/${branch}`])));

  const existing = fallbacks.find((_branch, index) => found[index]?.exitCode === 0);

  if (existing !== undefined) return existing;

  // A new branch without a commit beside others that have one isn't the default.
  const commits = await git(["rev-list", "--all", "--max-count=1"]);

  if (commits === null || commits.exitCode !== 0 || commits.stdout.trim() !== "") return null;

  const current = await currentBranch(folder, env);

  return "branch" in current ? current.branch : null;
}

/** The branches on the remote named `origin`, or why git gives none: no such remote (or no repository, or no git), or `ls-remote` failing, with its first line. */
export type OriginBranches = { branches: string[] } | { reason: "no-origin" } | { reason: "failed"; message: string };

/**
 * The branches on `origin` as `git ls-remote --heads origin` lists them:
 * what `preview prune` compares the
 * Previews' branches with. It asks the remote itself, not the local
 * `refs/remotes/origin/*`, which a branch deleted on the remote outlives.
 */
export async function originBranches(folder: string, env: Record<string, string | undefined>): Promise<OriginBranches> {
  // No credential prompt: a remote that wants one fails here instead of waiting on a terminal azine's screen holds.
  const git = (args: string[]) => runCommand(["git", ...args], { cwd: folder, env: { ...env, GIT_TERMINAL_PROMPT: "0" } });
  const origin = await git(["remote", "get-url", "origin"]);

  if (origin === null || origin.exitCode !== 0) return { reason: "no-origin" };

  const listed = await git(["ls-remote", "--heads", "origin"]);

  if (listed === null || listed.exitCode !== 0) return { reason: "failed", message: firstLine(listed?.stderr ?? "") };

  const branches = listed.stdout.split("\n").flatMap((line) => {
    const ref = line.split("\t")[1]?.trim() ?? "";

    return ref.startsWith("refs/heads/") ? [ref.slice("refs/heads/".length)] : [];
  });

  return { branches };
}

/** A GitHub repository named by a git remote: its owner and name, the remote's name, and its URL with any user or token taken out. */
export type GitHubRemote = { owner: string; name: string; remote: string; url: string };

/** Why no GitHub repository came from the remotes: none (or no repository, or no git), or the one read isn't on github.com, with its URL. */
export type RemoteRepository = GitHubRemote | { reason: "no-remote" } | { reason: "not-github"; remote: string; url: string };

/**
 * The GitHub repository the folder's git remote names: the remote named
 * `origin`, else the only remote there is. Its
 * URL in any form git takes for github.com: `https://github.com/o/r(.git)`,
 * `git@github.com:o/r(.git)`, `ssh://git@github.com/o/r(.git)`.
 */
export async function remoteRepository(folder: string, env: Record<string, string | undefined>): Promise<RemoteRepository> {
  const git = (args: string[]) => runCommand(["git", ...args], { cwd: folder, env });
  const listed = await git(["remote"]);

  if (listed === null || listed.exitCode !== 0) return { reason: "no-remote" };

  const remotes = listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

  const remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : undefined;

  if (remote === undefined) return { reason: "no-remote" };

  const read = await git(["remote", "get-url", remote]);

  if (read === null || read.exitCode !== 0) return { reason: "no-remote" };

  const url = withoutCredentials(read.stdout.trim());
  const named = githubRepositoryOf(url);

  return named === null ? { reason: "not-github", remote, url } : { ...named, remote, url };
}

/** The hosts a github.com remote is on: the site, and the SSH host GitHub offers on port 443. */
const githubHosts = new Set(["github.com", "www.github.com", "ssh.github.com"]);

/** A GitHub name: an owner (letters, digits, hyphens) or a repository (letters, digits, `-`, `_`, `.`). */
const githubName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The owner and repository a github.com remote URL names, or null for any other host or form. */
export function githubRepositoryOf(url: string): GitHubRepoName | null {
  const place = hostAndPath(url);

  if (place === null || !githubHosts.has(place.host.toLowerCase())) return null;

  const [owner, repo, ...rest] = place.path.replace(/^\/+/, "").replace(/\/+$/, "").split("/");
  const name = repo?.replace(/\.git$/, "") ?? "";

  if (rest.length > 0 || owner === undefined || !githubName.test(owner) || !githubName.test(name)) return null;

  return { owner, name };
}

/** A remote URL's host and path: a URL's, or scp-like SSH's (`[user@]host:owner/repo`, no scheme). */
function hostAndPath(url: string): { host: string; path: string } | null {
  if (!url.includes("://")) {
    const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(url);

    return scp === null ? null : { host: scp[1] ?? "", path: scp[2] ?? "" };
  }

  const parsed = URL.parse(url);

  if (parsed === null || !["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return null;

  return { host: parsed.hostname, path: parsed.pathname };
}

/** The URL with an https remote's user and password (which may be a token) taken out, so it can be shown and put in an error's details. */
function withoutCredentials(url: string): string {
  const parsed = url.includes("://") ? URL.parse(url) : null;

  // An SSH remote's user (`ssh://git@github.com/…`, `git@github.com:…`) names no secret.
  if (parsed === null || parsed.protocol === "ssh:" || (parsed.username === "" && parsed.password === "")) return url;

  parsed.username = "";
  parsed.password = "";

  return parsed.href;
}

/**
 * The repository's root holding `folder`, the folder GitHub reads
 * `.github/workflows/` from (`git rev-parse --show-toplevel`); null outside
 * git. `ci init` writes its workflow there.
 */
export async function repositoryRoot(folder: string, env: Record<string, string | undefined>): Promise<string | null> {
  const read = await runCommand(["git", "rev-parse", "--show-toplevel"], { cwd: folder, env });

  return read === null || read.exitCode !== 0 || read.stdout.trim() === "" ? null : read.stdout.trim();
}

/**
 * The folder of the repository's main checkout that corresponds to
 * `folder`, one in a linked worktree: a worktree has the files git tracks
 * and none it ignores, so those are in the main checkout. Null in the main
 * checkout itself, outside git, and where the repository is bare and has no
 * main checkout.
 */
export async function inMainCheckout(folder: string, env: Record<string, string | undefined>): Promise<string | null> {
  const git = async (args: string[]) => {
    const ran = await runCommand(["git", ...args], { cwd: folder, env });

    return ran?.exitCode === 0 ? ran.stdout : "";
  };

  const [own = "", common = "", prefix = ""] = (await git(["rev-parse", "--git-dir", "--git-common-dir", "--show-prefix"])).split(/\r?\n/);

  // A linked worktree has a git folder of its own beside the one all share (https://git-scm.com/docs/gitrepository-layout, commondir); a submodule has one.
  if (own === "" || common === "" || resolve(folder, own) === resolve(folder, common)) return null;

  // The main worktree is listed first, with a line that says bare when it has no files (https://git-scm.com/docs/git-worktree, Porcelain Format).
  const [main = ""] = (await git(["worktree", "list", "--porcelain"])).split(/\r?\n\r?\n/);
  const lines = main.split(/\r?\n/);
  const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);

  if (path === undefined || lines.includes("bare")) return null;

  // A submodule's worktree lists the submodule's git folder there, which holds no files of the Project.
  const isCheckout = await access(join(path, ".git")).then(() => true, () => false);

  return isCheckout ? join(path, prefix) : null;
}
