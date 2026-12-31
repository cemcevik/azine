// The GitHub repository CI deploys from, as every command checks it before
// it writes anything there or lets the repository's runs change Azure.

import { AzineError, plain } from "@azine/engine";

import type { ErrorExtra, GitHubRepository } from "@azine/engine";
import type { GitHubLogin } from "./github-login.ts";

/** A repository's name on GitHub, as a screen or an error shows it. */
export const shownRepository = ({ owner, name }: { owner: string; name: string }) => `${plain(owner)}/${plain(name)}`;

/**
 * `found`, GitHub's answer on `asked` to `login`, once it is a repository
 * the login may push to. `unseen` is the caller's error for one that GitHub
 * doesn't show, given why; `refused` ends the sentence of the other.
 */
export function pushable(
  found: GitHubRepository | null,
  { asked, login, unseen, refused }: { asked: { owner: string; name: string }; login: GitHubLogin; unseen: (why: string) => AzineError; refused: { rest: string } & Pick<ErrorExtra, "hint"> },
): GitHubRepository {
  if (found === null) throw unseen(`GitHub shows the login from ${login.shown} no repository ${shownRepository(asked)}`);

  if (found.push) return found;

  const { rest, ...hint } = refused;

  throw new AzineError("GITHUB_PUSH_REQUIRED", `You can't push to ${shownRepository(found)}${rest}`, { ...hint, details: { repository: `${found.owner}/${found.name}`, source: login.source } });
}
