import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { AzineError, ciSecretNames, ciWorkflowPath, plain, withPinnedVersion } from "@azine/engine";

import { ciWorkflowsOf, readsSecrets, workflowAt } from "./ci-init.ts";
import { clientIdSecrets, localFileSecret, secretsIn, tenantSecret } from "./ci-secrets.ts";
import { githubClient } from "./deps.ts";
import { pushable, shownRepository } from "./github-repository.ts";
import { stringValue } from "./flag-values.ts";
import { runCommand } from "./build/run.ts";
import { writeAtomically } from "./files.ts";
import { secretTextOf } from "./link.ts";
import { wholeLink } from "./local-details.tsx";
import { lineDiff } from "./text-diff.ts";
import { githubLogin, githubLoginFrom, githubOkQuestion, githubSources, isGitHubSource, loginHint, rememberGithubOk, settledGithubLogin } from "./github-login.ts";
import { Cancelled } from "./tui/look.tsx";
import { askNoByDefault } from "./tui/questions.tsx";
import { azineVersion } from "./version.ts";

import type { GitHubRepository, GitHubSecret, GitHubSecretHeld, Link } from "@azine/engine";
import type { CiWorkflows } from "./ci-init.ts";
import type { Invocation } from "./cli.ts";
import type { GitHubLogin } from "./github-login.ts";
import type { LocalApps } from "./link.ts";
import type { LocalFileCompleted } from "./link-notices.ts";
import type { Login } from "./login/logins.ts";
import type { Project } from "./template-write.ts";

// What `azine template` does to a Project whose pushes deploy. A push has to
// deploy the same Project before, between and after its writes, so each kind
// of file finds what it needs at every moment:
//
//   the switch:  the secrets, the workflow that reads them, azine.json last.
//                That workflow works with either azine.json; the one that
//                holds the IDs fails on a Template's.
//   the undo:    azine.json, then the workflow that holds the IDs, and the
//                secrets last, once nothing on GitHub reads them any more.

/** The Project's CI on GitHub as a run found it: the repository CI deploys from, the login for it, the secrets there of a Template's workflow, by name (`saved`) and with their times (`held`), and the workflow in this checkout. */
export type FoundCi = { ci: NonNullable<Link["ci"]>; repository: GitHubRepository; github: GitHubLogin; saved: string[]; held: GitHubSecretHeld[]; workflow: { file: string; folder: string; existing: string | null } };

const secretNames: readonly string[] = Object.values(ciSecretNames);

/**
 * The CI of a Project that has it, with the checks that stop a run before
 * any write: a GitHub login that may push to the repository CI deploys
 * from, and may see its secrets. Null without CI.
 */
export async function foundCi(invocation: Invocation, { link, root }: { link: Link; root: string }, command: string): Promise<FoundCi | null> {
  const { ci } = link;

  if (ci === undefined) return null;

  const github = await templateGithubLogin(invocation, `${ci.repository.owner}/${ci.repository.name}`, command);
  const repository = await pushableRepository(invocation, github, ci.repository, command);
  const held = (await secretsIn(invocation, { repository, github })).filter((secret) => secretNames.includes(secret.name));

  return { ci, repository, github, saved: held.map((secret) => secret.name), held, workflow: await workflowAt(root, invocation.io.env) };
}

/** The GitHub login of the run: the one `--github-login` names or this machine has an OK for; at a terminal the OK is asked. */
async function templateGithubLogin(invocation: Invocation, repository: string, command: string): Promise<GitHubLogin> {
  const named = stringValue(invocation.values, "github-login");

  if (named !== undefined && !isGitHubSource(named)) throw new AzineError("INVALID_ARGUMENTS", `--github-login takes gh or env, not ${plain(named)}`, { hint: `run ${command} --github-login gh, or --github-login env for GH_TOKEN or GITHUB_TOKEN` });

  const found = invocation.interactive ? ((await settledGithubLogin(invocation, named)) ?? (await askedGithubLogin(invocation))) : await githubLogin(invocation, named);

  if (found !== null) return found;

  throw new AzineError("GITHUB_LOGIN_REQUIRED", `This Project deploys from GitHub Actions, and ${command} needs a GitHub login that can save the secrets of ${plain(repository)}; nothing was changed`, { hint: loginHint });
}

/** The first login a person says yes to, remembered on this machine. */
async function askedGithubLogin(invocation: Invocation): Promise<GitHubLogin | null> {
  for (const source of githubSources) {
    const login = await githubLoginFrom(invocation, source);

    if (login === null || !(await askNoByDefault(invocation.io, githubOkQuestion(login), new Cancelled("Cancelled.", "Nothing was written.")))) continue;

    await rememberGithubOk(invocation, login);

    return login;
  }

  return null;
}

/** The repository CI was set up for, which its ID names through a rename; the folder's remote may be another. */
async function pushableRepository(invocation: Invocation, github: GitHubLogin, asked: FoundCi["ci"]["repository"], command: string): Promise<GitHubRepository> {
  const { owner, name, id } = asked;
  const shown = shownRepository(asked);
  const found = await githubClient(invocation, github.token).repository(owner, name);

  const unseen = (why: string) =>
    new AzineError("GITHUB_REPO_NOT_FOUND", `CI deploys this Project from ${shown}, and ${why}; nothing was changed`, {
      hint: `give a GitHub login that can read the repository. If the Project is in another repository now, run azine ci init there, then ${command} again`,
      details: { repository: `${owner}/${name}`, source: github.source },
    });

  // The secrets go where Azure trusts the runs, which it does by the ID: a new repository under the old name isn't that one.
  if (found !== null && found.id !== id) throw unseen(`GitHub has another repository under the name ${shown} now`);

  return pushable(found, { asked, login: github, unseen, refused: { rest: ", which CI deploys this Project from; nothing was changed" } });
}

/** Both workflows and the IDs in them, from Azure. */
export const workflowsOf = (invocation: Invocation, login: Login, link: Link, { ci, repository, workflow }: FoundCi, command: string): Promise<CiWorkflows> => ciWorkflowsOf(invocation, login, { link, ci, repository, folder: workflow.folder, command });

/** The secrets the workflow reads, the tenant's first: the order they are saved in. */
function secretsFor({ ids }: CiWorkflows, localText: string): GitHubSecret[] {
  return [tenantSecret(ids.tenantId), ...clientIdSecrets(ids), localFileSecret(localText)];
}

/** Whether `workflow` is `azines` but for the azine version it pins: written by azine and changed by nobody. */
function isAzines(workflow: string, azines: string): boolean {
  const lf = workflow.replaceAll("\r\n", "\n");

  return withPinnedVersion(lf, azineVersion) === azines;
}

/** Whether a push may still need the secrets: `null` for no; else why, for a person. */
export type SecretsInUse = { by: "default-branch" | "commit" | "unread" } | null;

/**
 * Whether a run on GitHub may read the secrets: the default branch's
 * workflow does, which every push to it and every pull request into it
 * runs; or the commit this checkout is on does, which a push may bring
 * there. Deleting them then would fail the next run, a teammate's too.
 */
export async function secretsInUse(invocation: Invocation, root: string, { repository, github }: FoundCi): Promise<SecretsInUse> {
  const onGitHub = await githubClient(invocation, github.token).defaultBranchFile(repository, ciWorkflowPath);

  if (onGitHub === "unread") return { by: "unread" };

  if (onGitHub !== null && readsSecrets(onGitHub)) return { by: "default-branch" };

  const committed = await runCommand(["git", "show", `HEAD:${ciWorkflowPath}`], { cwd: root, env: invocation.io.env });

  return committed?.exitCode === 0 && readsSecrets(committed.stdout) ? { by: "commit" } : null;
}

/** The workflow a run writes: its file, the text there now, null for none, the one to write, and the lines that differ where a person changed azine's. */
export type WorkflowDue = { file: string; existing: string | null; text: string; diff: ReturnType<typeof lineDiff> | null };

/** What the run changes of the Project's CI: the secrets GitHub lacks, all of them at the switch, and the workflow where it doesn't read them; with the Link they are saved from. */
type GitHubDue = { value: Link; others: LocalApps; notices: LocalFileCompleted[]; secrets: GitHubSecret[]; workflow: WorkflowDue | null; secretsOf(next: Link): Promise<GitHubSecret[]> };

export async function githubDue(invocation: Invocation, login: Login, { link, read, root }: Project, found: FoundCi): Promise<GitHubDue> {
  const isNew = link.template !== true;
  const { existing, file } = found.workflow;
  const workflows = await workflowsOf(invocation, login, link, found, "azine template");
  // On a Template a workflow that reads the secrets is left as it is: it may be another azine's, or a person's.
  const isDue = isNew ? existing !== workflows.withSecrets : existing === null || !readsSecrets(existing);
  const names = secretsFor(workflows, "").flatMap((secret) => (isNew || !found.saved.includes(secret.name) ? [secret.name] : []));
  // GitHub never had a copy at the first switch: azine.json is as git has it. Any other time this folder may be older than the copy.
  const isFirst = isNew && !found.saved.includes(ciSecretNames.localFile);
  const { link: value, others, notices } = isFirst || !names.includes(ciSecretNames.localFile) ? { link, others: [], notices: [] } : await wholeLink(invocation, login, read, { ...link, template: true }, "azine template");
  const secretsOf = async (next: Link) => secretsFor(workflows, await secretTextOf(root, next, invocation.io, others)).filter((secret) => names.includes(secret.name));

  return { value, others, notices, secretsOf, secrets: await secretsOf({ ...value, template: true }), workflow: isDue ? workflowDue(file, existing, workflows.withSecrets, workflows.withIds) : null };
}

/** The write of a workflow over `existing`; `azines`, the one azine wrote there: a file that differs is shown before it is replaced. */
export function workflowDue(file: string, existing: string | null, text: string, azines: string): WorkflowDue {
  return { file, existing, text, diff: existing === null || isAzines(existing, azines) || isAzines(existing, text) ? null : lineDiff(existing, text) };
}

export async function writeWorkflow({ file, text }: Pick<WorkflowDue, "file" | "text">): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeAtomically(file, text);
}
