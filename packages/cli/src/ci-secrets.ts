import { AzineError, checkSecretSize, ciSecretNames, copyAtRisk, linkFileName, localFileName, pause, plain, rebuilt, savedCopyOf } from "@azine/engine";

import { githubClient } from "./deps.ts";

import type { CopyAtRisk, GitHubRepository, GitHubSecret, GitHubSecretHeld, Link } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { GitHubLogin } from "./github-login.ts";

// The GitHub secrets a Template's workflow reads its deployment from, as
// `azine ci init`, `ci update` and `azine template` keep them: no other
// command writes one. Each refusal says which GitHub login was refused.

/** The repository whose secrets they are, and the login azine uses for them. */
export type SecretsAt = { repository: GitHubRepository; github: GitHubLogin | null };

/** The IDs the workflow signs in with: the Previews' null where pull requests get none. */
export type CiIds = { tenantId: string; production: string; preview: string | null };

/** The tenant's secret: the one value known before CI is made. */
export const tenantSecret = (tenantId: string): GitHubSecret => ({ name: ciSecretNames.tenantId, value: tenantId, what: "the tenant ID" });

/** The secrets of the CI identities' client IDs that are given. */
export function clientIdSecrets(ids: { production: string | null; preview: string | null }): GitHubSecret[] {
  return [
    ...(ids.production === null ? [] : [{ name: ciSecretNames.production, value: ids.production, what: "production's client ID" }]),
    ...(ids.preview === null ? [] : [{ name: ciSecretNames.preview, value: ids.preview, what: "the Previews' client ID" }]),
  ];
}

/** The local file as the secret CI reads it from; `text` as `secretTextOf` gives it. */
export const localFileSecret = (text: string): GitHubSecret => ({ name: ciSecretNames.localFile, value: text, what: localFileName });

/** GITHUB_SECRETS_REFUSED for a secret larger than GitHub takes, before anything is sent; `hint`, for a caller whose way out is another than the engine's. */
export async function checkSecretFits({ repository, github }: SecretsAt, secret: GitHubSecret, hint?: string): Promise<void> {
  const checked = namingLogin(github, Promise.resolve().then(() => checkSecretSize(repository, secret)));

  await checked.catch((error: Error) => {
    throw hint !== undefined && error instanceof AzineError ? rebuilt(error, error.code, error.message, { cause: error, ...(error.details !== undefined && { details: error.details }), hint }) : error;
  });
}

/** The secrets the repository has, by name and time; GITHUB_SECRETS_REFUSED for a login that may not see them, and so save none. */
export async function secretsIn(invocation: Invocation, { repository, github }: SecretsAt, signal?: AbortSignal): Promise<GitHubSecretHeld[]> {
  return namingLogin(github, githubClient(invocation, github?.token ?? null, signal).secrets(repository));
}

/** Saves the secrets in the repository, one that is there replaced. */
export async function saveSecrets(invocation: Invocation, { repository, github }: SecretsAt, secrets: GitHubSecret[]): Promise<void> {
  await namingLogin(github, githubClient(invocation, github?.token ?? null).saveSecrets(repository, secrets));
}

/** Deletes the repository's secrets of these names. */
export async function deleteSecrets(invocation: Invocation, { repository, github }: SecretsAt, names: readonly string[]): Promise<void> {
  await namingLogin(github, githubClient(invocation, github?.token ?? null).deleteSecrets(repository, names));
}

/** `work` with GitHub's secrets, its GITHUB_SECRETS_REFUSED saying which GitHub login was refused (`details.source`, as `--github-login` takes it). */
function namingLogin<T>(github: GitHubLogin | null, work: Promise<T>): Promise<T> {
  return work.catch((error: Error) => {
    if (error instanceof AzineError && error.code === "GITHUB_SECRETS_REFUSED") throw rebuilt(error, error.code, error.message, { cause: error, details: { ...error.details, source: github?.source ?? null } });

    throw error;
  });
}

/** The way past a copy at risk: a person's word that these secrets may go, which --yes never stands in for. */
export const replaceSecretsFlag = "replace-secrets";

/** What a person reads of a copy at risk: what is certain, the question that starts on no, what a no leaves, and the refusal where nobody can be asked. */
export type RiskSaid = { said: string; question: string; declined: string; refusal: AzineError };

/** The commands that may meet one, as a hint names them. */
type Saving = "azine ci init" | "azine ci update" | "azine template";

/** A copy at risk in words: `from`, the file its replacement comes from. */
export function riskSaid(risk: CopyAtRisk, { command, project, repository, from = localFileName }: { command: Saving; project: string; repository: Pick<GitHubRepository, "owner" | "name">; from?: typeof localFileName | typeof linkFileName }): RiskSaid {
  const where = `${plain(repository.owner)}/${plain(repository.name)}`;
  const name = plain(project);
  const anyway = `run ${command} again with --${replaceSecretsFlag}`;

  if (risk.kind === "other-project") {
    const said = `The GitHub secrets of ${where} already deploy a Project, and ${localFileName} doesn't say that it is ${name}. GitHub never shows what a secret holds`;
    const ownRepository = "give it a GitHub repository of its own, set the git remote origin to it, then run azine ci init again";

    return {
      said: `${said}. If this folder is a copy, ${ownRepository}.`,
      question: `Let ${where} deploy ${name} from now on, in place of what it deploys now?`,
      declined: "Nothing was changed. A copy needs a GitHub repository of its own.",
      refusal: new AzineError("GITHUB_SECRETS_IN_USE", `${said}. Nothing was changed`, {
        hint: `if this folder is a copy, ${ownRepository}. If the repository deploys this very Project, ask a teammate for the newest ${localFileName}, put it beside ${linkFileName}, then run azine ci update. If your user confirms that the repository must deploy this Project in place of what it deploys now, or that an earlier run stopped halfway after it saved these secrets, ${anyway}`,
        details: { repository: `${repository.owner}/${repository.name}`, secrets: risk.secrets },
      }),
    };
  }

  const at = timeSaid(risk.savedAt);
  const said = risk.known === null ? `CI has a copy of ${localFileName} that was saved ${at}, and azine can't tell whether it is newer than ${from === localFileName ? "this file" : from}` : `CI's copy of ${localFileName} was saved again ${at}, after the one this file goes with (${timeSaid(risk.known)})`;
  const loses = "What it has and this folder lacks would be gone from CI: tags, Apps, names in Azure, settings";

  return {
    said: `${said}. ${loses}.`,
    question: "Replace CI's copy with what this folder has?",
    declined: `Nothing was changed. Ask a teammate for the newest ${localFileName}, and put it beside ${linkFileName}.`,
    refusal: new AzineError("LOCAL_FILE_OUTDATED", `${said}. ${loses}. Nothing was changed`, {
      hint: `ask a teammate for the newest ${localFileName}, put it beside ${linkFileName}, then run ${command} again. If your user confirms that nobody has a newer one, or that an earlier run stopped halfway after it saved CI's copy, ${anyway}`,
      details: { file: localFileName, apps: [], savedAt: risk.savedAt },
    }),
  };
}

/** GitHub's time of a save, for a person: `on 2026-12-31 at 09:00:12 UTC`. Its text as it is where it isn't in GitHub's form. */
function timeSaid(at: string): string {
  const [, date, time] = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(at) ?? [];

  return date === undefined || time === undefined ? plain(at) : `on ${date} at ${time} UTC`;
}

/** The secrets as they are right before a run's first save, refused where they are at risk in another way than the run was told to pass over: someone saved them while its Plan stood. */
export async function checkStillThere(invocation: Invocation, at: SecretsAt, link: Pick<Link, "ci" | "name">, { passed, command, from }: { passed: CopyAtRisk | null; command: Saving; from?: typeof localFileName | typeof linkFileName }): Promise<void> {
  const risk = copyAtRisk(link, at.repository.id, await secretsIn(invocation, at));

  if (risk !== null && JSON.stringify(risk) !== JSON.stringify(passed)) throw riskSaid(risk, { command, project: link.name, repository: at.repository, ...(from !== undefined && { from }) }).refusal;
}

/** How often, and how many times, the time of a save is read before azine leaves it out. */
const savedReads = { every: 1_000, most: 5 };

/**
 * The save just made of CI's copy, `text`, as the local file keeps it.
 * `before`: the secret's time before it, null for none. Undefined where
 * GitHub gives no newer time: the secret is saved all the same, and the
 * next save asks.
 */
export async function savedCopy(invocation: Invocation, at: SecretsAt, text: string, before: string | null): Promise<{ at: string; sha256: string } | undefined> {
  for (let read = 1; ; read += 1) {
    const held = await secretsIn(invocation, at).catch((error: Error) => (error instanceof AzineError ? [] : Promise.reject(error)));
    const saved = held.find((secret) => secret.name === ciSecretNames.localFile)?.updatedAt;

    if (saved !== undefined && saved !== before) return savedCopyOf(text, saved);

    if (read === savedReads.most) return undefined;

    await pause(invocation.io.clock, savedReads.every, undefined);
  }
}
