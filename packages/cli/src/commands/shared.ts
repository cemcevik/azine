// Flags and hints the command groups share: the login flags every command
// that calls Azure takes, and the hints of the codes a login can return.

import type { ErrorCode } from "@azine/engine";

import type { Flag, Notice } from "../command-definition.ts";

/**
 * Flags that pick the login, on every command that calls Azure. They come
 * first in the login order, so they last for the one run that carries them.
 */
export const loginFlags: readonly Flag[] = [
  { name: "service-principal", description: "Sign in as a service principal" },
  { name: "managed-identity", description: "Sign in as the managed identity of this Azure machine" },
  { name: "tenant", value: "<id>", description: "The service principal's tenant", servicePrincipalOnly: true },
  { name: "client-id", value: "<id>", description: "The client ID of the service principal or of the user-assigned identity" },
  { name: "certificate", value: "<file>", description: "The service principal's certificate and private key (PEM)", servicePrincipalOnly: true },
  { name: "client-secret-file", value: "<file>", description: "A file with the service principal's secret", servicePrincipalOnly: true },
  { name: "client-secret", value: "-", description: "Read the service principal's secret from stdin", servicePrincipalOnly: true },
  { name: "federated-token-file", value: "<file>", description: "A file with a federated token", servicePrincipalOnly: true },
  { name: "from-env", description: "Read the `AZURE_*` variables (with `--service-principal`)", servicePrincipalOnly: true },
];


/**
 * AUTH_REQUIRED's hint off a terminal, where an agent reads it, in place of
 * each hint that says to sign in: `azine login` without a terminal walks
 * the login order down to
 * the browser, which opens for the person; the service-principal tail stays
 * for a run without one.
 */
export const agentSignInHint =
  "run azine login. It opens the browser for the person to sign in. Run azine login --device-code if no browser can open. Without a person, run azine login --service-principal or --managed-identity";

/** AUTH_REQUIRED's hint in `azine login`'s own table. */
export const loginCommandSignInHint = "ask your user to run azine login in a terminal. Without a person, run azine login --service-principal or --managed-identity";

/** AUTH_REQUIRED's hint when the secret azine saved for a service principal is gone. */
export const savedSecretGoneHint = "run azine login to sign the service principal in again, or to choose a different login";

/** AUTH_REQUIRED's hint when the login a deploy (or another background `command`) started with is gone before its driver signs in again. */
export function loginGoneHint(command: string): string {
  return `run azine login, then run azine ${command} again`;
}

// Hints shared by every command that reads Azure with the user's login.
export const loginErrors = {
  AUTH_REQUIRED: "run azine login",
  AUTH_FAILED: "run azine login to sign in again",
  MFA_REQUIRED: "ask your user to run azine login in a terminal and complete the MFA prompt",
  LOGIN_EXPIRED: "run azine login to sign in again, or switch to one of the logins in details.canSee",
  LOGIN_DELETED: "run azine login with a different login, because azine cannot renew this one. Use --service-principal for a different service principal. Or switch to a login in details.canSee if it lists one",
  SUBSCRIPTION_NOT_ACCESSIBLE: "run azine login and switch to one of the logins in details.canSee. Azure can take a few minutes to show a new role",
  GITHUB_OIDC_UNAVAILABLE: "set permissions: id-token: write on the GitHub Actions job. Use azine-action in the job, because it sets AZINE_CLIENT_ID and AZINE_TENANT_ID. A run from a fork gets no OIDC token",
  NETWORK_UNREACHABLE: "allow details.host through your firewall or proxy, then run the same command again",
  PERMISSION_DENIED: "ask the subscription's owner for a role that allows the action in the message, then run the same command again",
  AZURE_OPERATION_FAILED:
    "if retryable is true, Azure was busy, so run the same command again later. Otherwise, fix what Azure's message (details.azureCode) names, then run the same command again",
} as const satisfies Partial<Record<ErrorCode, string>>;


/**
 * The hints of the codes every command that reads azine.json can return;
 * FORMAT_NEWER's own hint names the version CI deploys with
 * when the workflow pins one newer than this azine.
 */
export const formatErrors = {
  FORMAT_NEWER: "update azine (to details.ciVersion or newer, if it is set), then run the same command again",
  LOCAL_FILE_MISSING: "if details.restorable is true, run azine template --restore: azine.local.json is gone from the folder, and azine kept a copy of it (details.projects). If details.mainCheckout is set, the folder is a git worktree that had a copy of its own, and the main checkout deploys that other Project: ask your user before you use it with --restore --project-id. To set up a new copy instead, run azine deploy --new-copy. In CI, the GitHub secret AZINE_LOCAL_FILE is missing or empty: run azine ci update on a computer that has azine.local.json, then run the job again. azine changed nothing",
} as const satisfies Partial<Record<ErrorCode, string>>;

/**
 * The codes of a command that writes a store with a format:
 * FORMAT_NEWER's, and CI_VERSION_OLDER, when the azine CI is pinned to
 * can't read what it would write.
 */
export const writeFormatErrors = {
  ...formatErrors,
  CI_VERSION_OLDER: "run azine ci update to pin CI to this azine, and commit .github/workflows/azine.yml",
} as const satisfies Partial<Record<ErrorCode, string>>;

/**
 * The hint of the code a command that writes a resource by the name azine
 * computes for the Project can return; the error carries
 * the same one.
 */
export const ownershipErrors = {
  RESOURCE_TAKEN: "rename or remove the resource in Azure, or deploy from the Project it belongs to",
} as const satisfies Partial<Record<ErrorCode, string>>;

/** CI_ROLE_OUTDATED's next step, where a CI run stops on it. */
export const ciRoleOutdatedHint =
  "ask an Owner of the Project's groups to run azine ci update, then run the workflow again. In CI, the CI role, the CI identity's assignment or one of its built-in roles outside its group lacks what this azine needs (details.missing, details.role). azine changed nothing";


/** The notices of a command that writes a Template's `azine.local.json`. */
/** Notice `local-file-completed` of the commands that save CI's copy of the local file. */
export const localFileCompletedNotice: Notice = { kind: "local-file-completed", when: "`azine.local.json` lacked Apps, or the sign-in of Apps, that a teammate deployed. azine found them in Azure and added them to the file. `apps` lists them." };

/** Notice `ci-copy-gone` of the same commands. */
export const ciCopyGoneNotice: Notice = { kind: "ci-copy-gone", when: "Someone deleted the GitHub secret `AZINE_LOCAL_FILE`, and azine saves `azine.local.json` there again. The deleted copy was possibly newer than your file. `file` names it." };

/** The flag that lets a save replace GitHub secrets that azine can't tell are this Project's, or as old as this file. */
export const replaceSecretsFlag: Flag = {
  name: "replace-secrets",
  description:
    "For a Template: replace the GitHub secrets also if they possibly belong to a different Project, or if CI's copy of `azine.local.json` is possibly newer than yours. Without the flag, azine asks at a terminal, and elsewhere the command fails with `GITHUB_SECRETS_IN_USE` or `LOCAL_FILE_OUTDATED`. `--yes` does not include it",
};

export const localFileNotices: readonly Notice[] = [
  { kind: "local-file-changed", when: "The command changed `azine.local.json`, in a Project that is a Template. Your team's copies of the file are now out of date. `file` names it." },
  { kind: "local-file-tracked", when: "git tracks `azine.local.json`, so a commit would publish where the Project is deployed. `command` takes the file out of git." },
  { kind: "azure-details-removed", when: "`azine.json` of a Template had Azure details in it again, for example after a merge from an older branch. azine did not use them and removed them. `fields` lists them. Commit `azine.json`." },
];
