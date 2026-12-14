import { AzineError } from "@azine/engine";

import { runTool } from "./login/tool.ts";
import { readState, updateState } from "./machine-state.ts";
import { askNoByDefault } from "./tui/questions.tsx";
import { Cancelled } from "./tui/look.tsx";

import type { Invocation } from "./cli.ts";

// The GitHub login `ci init` uses:
// `gh`'s, else GH_TOKEN, else GITHUB_TOKEN, each used only once a person
// said yes to it at a terminal (remembered per source in machine.json) or
// `--github-login` names it for the run. The CLI
// reads the token; the engine's GitHub client only sends it.

/** Where a GitHub login comes from, as `--github-login` and machine.json's `githubConsent` name it: `gh`'s, or `env`'s (GH_TOKEN, else GITHUB_TOKEN). */
export type GitHubSource = "gh" | "env";

export const githubSources: readonly GitHubSource[] = ["gh", "env"];

/** A GitHub login found: its source, what a person reads it as (`gh`, `GH_TOKEN`, `GITHUB_TOKEN`), and its token. */
export type GitHubLogin = { source: GitHubSource; shown: "gh" | "GH_TOKEN" | "GITHUB_TOKEN"; token: string };

/** Whether `value` is a GitHub login source `--github-login` takes. */
export function isGitHubSource(value: string): value is GitHubSource {
  return githubSources.some((source) => source === value);
}

/**
 * The GitHub login to read the repository with, or null to read it with
 * none (a public repository needs none). `named` (`--github-login`) uses
 * that source alone, with no question and nothing saved; GITHUB_LOGIN_REQUIRED
 * when it has no login. Otherwise each source is tried in order: one this
 * machine has an OK for is used at once; at a terminal each other one is
 * asked about, a yes remembered and a no going on to the next; off a
 * terminal the first one found is GITHUB_CONSENT_REQUIRED, before anything
 * reads GitHub, even when the repository would need no login.
 */
export async function githubLogin(invocation: Invocation, named: GitHubSource | undefined): Promise<GitHubLogin | null> {
  const { io } = invocation;

  if (named !== undefined) {
    const found = await githubLoginFrom(invocation, named);

    if (found === null) {
      const where = named === "gh" ? "gh has no GitHub login on this machine" : "neither GH_TOKEN nor GITHUB_TOKEN is set";

      throw new AzineError("GITHUB_LOGIN_REQUIRED", `--github-login ${named} names a GitHub login, but ${where}`, { hint: loginHint, details: { source: named } });
    }

    return found;
  }

  const remembered = await rememberedGithubLogin(invocation);

  if (remembered !== null) return remembered;

  const found: GitHubLogin[] = [];

  for (const source of githubSources) {
    const login = await githubLoginFrom(invocation, source);

    if (login !== null) found.push(login);
  }

  for (const login of found) {
    if (!invocation.interactive) {
      throw new AzineError("GITHUB_CONSENT_REQUIRED", `azine would use the GitHub login from ${login.shown}, and this machine has no OK for it`, {
        hint: `ask your user whether azine may use it to read the repository's IDs; once they say yes, run the same command with --github-login ${login.source}`,
        details: { source: login.source },
      });
    }

    if (await askNoByDefault(io, githubOkQuestion(login), new Cancelled("Cancelled.", "Nothing was changed."))) {
      await rememberGithubOk(invocation, login);

      return login;
    }
  }

  return null;
}

/** The GitHub login this machine has an OK for, or null: nothing asked, so the CI offer may read the repository with it before "Set up GitHub Actions?". */
export async function rememberedGithubLogin(invocation: Invocation): Promise<GitHubLogin | null> {
  const consent = (await readState(invocation.io.configFolder)).githubConsent ?? {};

  for (const source of githubSources) {
    if (consent[source] !== true) continue;

    const login = await githubLoginFrom(invocation, source);

    if (login !== null) return login;
  }

  return null;
}

/** Whether this machine has a GitHub login from any source, OK'd or not: read only, nothing asked (a first deploy's CI offer). */
export async function githubLoginFound(invocation: Invocation): Promise<boolean> {
  for (const source of githubSources) if ((await githubLoginFrom(invocation, source)) !== null) return true;

  return false;
}

/** The OK a person gives for `login`, as the question puts it. */
export function githubOkQuestion(login: GitHubLogin): string {
  return `azine will use your GitHub login from ${login.shown} to read this repo's IDs. OK?`;
}

/** Remembers the OK for `login`'s source on this machine: at a terminal's yes, or a first deploy's once the deploy is confirmed. */
export async function rememberGithubOk(invocation: Invocation, login: GitHubLogin): Promise<void> {
  await updateState(invocation.io.configFolder, (state) => {
    state.githubConsent = { ...state.githubConsent, [login.source]: true };
  });
}

/** How a person gets a GitHub login azine can use. */
export const loginHint = "sign in with gh auth login, or set GH_TOKEN to a token that can read the repository, then run the same command again";

/** The GitHub login `source` has on this machine, OK'd or not, or null when it has none: read only, nothing asked (a first deploy's CI questions). */
export async function githubLoginFrom(invocation: Invocation, source: GitHubSource): Promise<GitHubLogin | null> {
  const { env } = invocation.io;

  if (source === "env") {
    const variable = nonEmpty(env.GH_TOKEN) ? "GH_TOKEN" : nonEmpty(env.GITHUB_TOKEN) ? "GITHUB_TOKEN" : null;

    return variable === null ? null : { source, shown: variable, token: (env[variable] ?? "").trim() };
  }

  // gh's own login: without GH_TOKEN and GITHUB_TOKEN, which gh would print back as its token.
  const { GH_TOKEN: _ghToken, GITHUB_TOKEN: _githubToken, ...rest } = env;
  const result = await runTool(["gh", "auth", "token", "--hostname", "github.com"], rest, { timeoutCode: "GITHUB_LOGIN_REQUIRED" });
  const token = result?.exitCode === 0 ? result.stdout.trim() : "";

  return token === "" ? null : { source, shown: "gh", token };
}

function nonEmpty(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}
