import { GitHubClient, githubApiUrl } from "@azine/engine";

import type { Invocation } from "./cli.ts";
import type { ArmDeps, GitHubDeps, LogFields, TokenCredential } from "@azine/engine";

/** The ARM client's dependencies as the CLI passes them: the host's fetch and clock, the log on stderr with `--debug`, and the command's telemetry sink. */
export function armDeps(invocation: Invocation, credential: TokenCredential): ArmDeps {
  const { fetch, clock, logger } = httpDeps(invocation);

  const { telemetry } = invocation.io;

  return { credential, fetch, clock, logger, ...(telemetry !== undefined && { telemetry }) };
}

/** What every HTTP client of the CLI is built on: the host's fetch and clock, and the log on stderr with `--debug`; the GitHub client's whole dependencies (its token is GitHub's own), the ARM client's with its credential and telemetry added. */
function httpDeps(invocation: Invocation): GitHubDeps {
  const { io } = invocation;
  const debug = invocation.values.debug === true;

  return {
    fetch: io.fetch,
    clock: io.clock,
    logger: {
      log: (level, event, fields: LogFields = {}) => {
        if (debug) io.stderr(`${JSON.stringify({ level, event, ...fields })}\n`);
      },
    },
  };
}

/**
 * A GitHub client with `token` (null: none), at the API GITHUB_API_URL
 * names when it is set and not blank (a GitHub Enterprise Server runner
 * sets it), else github.com's; the one rule for every GitHub client.
 * `signal` ends its requests, and the waits between them, once aborted.
 */
export function githubClient(invocation: Invocation, token: string | null, signal?: AbortSignal): GitHubClient {
  const set = invocation.io.env.GITHUB_API_URL?.trim();

  return new GitHubClient(httpDeps(invocation), { apiUrl: set === undefined || set === "" ? githubApiUrl : set, token, ...(signal !== undefined && { signal }) });
}
