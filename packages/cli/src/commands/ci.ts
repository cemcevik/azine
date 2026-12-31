// The command table's entries for `azine ci` and its subcommands.

import { groupDeleteTime } from "@azine/engine";

import { ciCopyGoneNotice, formatErrors, localFileCompletedNotice, localFileNotices, loginErrors, loginFlags, ownershipErrors, replaceSecretsFlag } from "./shared.ts";

import type { ErrorCode } from "@azine/engine";

import type { CommandDefinition, Flag } from "../command-definition.ts";

/** Who may open the Previews: on `ci init`, `ci update`, and a first deploy that sets CI up. */
export const previewLoginFlags: readonly Flag[] = [
  {
    name: "preview-access",
    value: "public|tenant|people",
    description:
      "Who can open the Previews of Apps that are public in production. `public` (default): anyone with the URL. `tenant`: anyone in your Entra tenant, after sign-in. `people`: only the people that `azine access add --previews` adds. An App with sign-in keeps it on its Previews. azine makes the registration that this needs before it writes CI, and saves the choice in `ci.previewAccess` in `azine.json`",
  },
  {
    name: "preview-registration",
    value: "shared|separate",
    description:
      "Which app registration Previews with sign-in use. `separate` (default): registrations of their own, so no Preview can receive a sign-in meant for production. azine makes `azine-<project>-previews` for the Apps that anyone in the tenant can open, and `azine-<project>-<app>-previews` for each App set to `people`. `shared`: production's registration, with that risk. Saved in `ci.previewRegistration` in `azine.json`",
  },
  {
    name: "preview-people",
    value: "production|me",
    description:
      "Who can open the Previews of each App set to `people` in production, when azine makes the registration for them. `production`: the people and groups on production's list now, copied one time. Later changes to that list do not change the Previews' list. `me`: only this login. Add others with `azine access add --previews`. Without a terminal, the command needs this flag (`CHOICE_REQUIRED`)",
  },
];

/** `--github-login`, for the commands that read or change something on GitHub. */
export const githubLoginFlag: Flag = { name: "github-login", value: "<source>", description: "Use this GitHub login for this run, with your approval: `gh` (`gh auth token`), or `env` (`GH_TOKEN`, else `GITHUB_TOKEN`)" };

/** The flags `ci init` and `ci update` share (ci update keeps ci init's). */
const ciSetUpFlags: readonly Flag[] = [
  githubLoginFlag,
  { name: "runner", value: "<label>", description: "Run the workflow's jobs on runners with this label (default: `ci.runner` in `azine.json`, else `ubuntu-latest`)" },
  { name: "previews", value: "<mode>", description: "`pull-request` (default): CI deploys a Preview for each pull request. `off`: production only, with no CI identity for Previews. Saved in `ci.previews` in `azine.json`" },
  {
    name: "sign-in",
    value: "<mode>",
    description: "How Previews sign in, for a Project whose Apps use sign-in. `wildcard` (default): the registration gets the Environment's wildcard callback one time. `production`: Previews get no redirect URI. `per-preview`: CI adds the redirect URI of each Preview. Saved in `ci.signIn` in `azine.json`, and a later run keeps it",
  },
  {
    name: "accept-registry-wide-push",
    description:
      "Accept that a pull request's run can push over or delete any image in the registry. This applies with `--previews pull-request` if the registry that CI pushes to has no repository permissions: the CI identity of the Previews then gets AcrPush and AcrDelete on the whole registry. Without the flag, the command fails with `REGISTRY_PUSH_UNSCOPED`. Saved as `ci.registryWidePush` in `azine.json`, and a later run keeps it",
  },
  replaceSecretsFlag,
  ...previewLoginFlags,
  {
    name: "preview-group",
    value: "<name>",
    description: "The Preview group's name, instead of `rg-<project>-preview` (`<group>-preview` if `azine.json` has `namingScheme: 1`). azine uses it if `azine.json` has no Preview group yet, and saves it in `stages.preview`. A name other than the saved one fails with `INVALID_ARGUMENTS`, and so does the name of production's group",
  },
  ...loginFlags,
];

/** What `ci init` does for a Template. */
const templateSecrets = {
  "heading": "A Template",
  "body": [
    "For a Template (`azine template`), the workflow file has no Azure IDs. azine saves them as secrets of the GitHub repository, and the workflow reads them from there:",
    "- `AZINE_LOCAL_FILE`: `azine.local.json`",
    "- `AZINE_TENANT_ID`: the Entra tenant",
    "- `AZINE_CLIENT_ID`: production's CI identity",
    "- `AZINE_PREVIEW_CLIENT_ID`: the Previews' CI identity, with Previews on",
    "The Plan names the secrets and never shows a value. azine saves them before it writes the workflow file. The `--json` output lists their names in `secrets`.",
    "Your GitHub login must be able to save secrets: the login of `gh auth login`, a classic token with the `repo` scope, or a fine-grained token with read and write access to Secrets. Otherwise the command fails with `GITHUB_SECRETS_REFUSED`. It fails with the same code if `azine.local.json` is over 48 KB, the most that GitHub takes.",
    "Only `azine ci init`, `azine ci update` and `azine template` save secrets. A deploy that changes `azine.local.json` tells you to run `azine ci update`.",
    "GitHub never shows what a secret holds. If the repository already has these secrets and `azine.local.json` does not say that CI deploys this Project from there, azine does not replace them: at a terminal it asks first, on no, and elsewhere the command fails with `GITHUB_SECRETS_IN_USE`. This occurs in a copy whose git remote is still the author's repository. Give the copy a repository of its own. If this repository must deploy this Project from now on, pass `--replace-secrets`. `--yes` does not include it."
  ]
} as const;

/** The hints `ci init` and `ci update` share, naming the one run. */
function ciSetUpErrors(command: "azine ci init" | "azine ci update") {
  return {
    ...loginErrors,
    ...formatErrors,
    ...ownershipErrors,
    PERMISSION_DENIED: `show your user each entry of details.needed (action, scope, why). Ask the owner of those groups to give this login Owner there, or a role with those actions. Then run ${command} again`,
    CHOICE_REQUIRED: `ask your user who may open the Previews of each App in details.missing. Then run ${command} again with --preview-people production or --preview-people me`,
    APP_REGISTRATION_REFUSED: `this login cannot create app registrations. Ask your user to run ${command} at a terminal, where azine asks for the client ID of a registration that their platform team makes. Or run ${command} with --previews off, or with --preview-registration shared if they accept its risk`,
    CONFIRM_REQUIRED: `show your user the Plan in details.plan, and details.diff if the workflow file there differs. Run ${command} again with --yes after they confirm`,
    REGION_NOT_ALLOWED: `ask the policy's owner for an exemption, then run ${command} again. A location policy refused a CI identity in production's region`,
    TAG_REQUIRED: `run azine deploy with the flag of each tag in details.tags (allowed lists its values if the rule limits them), then run ${command} again. A policy refused what CI needs`,
    POLICY_DENIED: `show your user details.policies (or the message, if it is empty). Ask the owner of the policy for an exemption, then run ${command} again. A policy refused what CI needs`,
    QUOTA_EXCEEDED: `free or raise the quota that the message names (role definitions or identities), then run ${command} again`,
    RESOURCE_GROUP_DELETING: `wait until Azure deletes the group details.resourceGroup, which can take ${groupDeleteTime}. Then run azine deploy, then ${command}`,
    NOT_LINKED: `run ${command} in the folder that holds the Project's azine.json`,
    NOT_DEPLOYED: "run azine deploy first. CI deploys a Project after its first deploy, never in place of it",
    // Its place orders --help's list of codes; the hint shown is commonErrors', spread after it (help.ts, envelope.ts).
    INVALID_ARGUMENTS:
      "give each flag a value that it takes: --github-login gh or env, --runner one runner label, --previews pull-request or off, --sign-in wildcard, production or per-preview, --preview-access public, tenant or people, --preview-registration shared or separate, --preview-people production or me. Give --preview-group the name of a resource group other than production's group and the group that azine.json links",
    PREVIEW_GROUP_MISSING: `ask your user to have the Preview group details.resourceGroup made in details.subscription, with Owner on it for this login. Or run ${command} again with --preview-group set to a group that this login has Owner on, or with --previews off. The group does not exist, and this login cannot create resource groups`,
    REGISTRY_PUSH_UNSCOPED: `ask your user which they want, and show them the message. Run ${command} --previews off for production only. Or use a registry with repository permissions. Or run ${command} --accept-registry-wide-push if they accept that a pull request's run can push over or delete any image in the registry details.registry`,
    GITHUB_CONSENT_REQUIRED: `ask your user if azine can use the GitHub login in details.source. Run ${command} --github-login <source> if they say yes`,
    GITHUB_LOGIN_REQUIRED: `ask your user to sign in with gh auth login, or set GH_TOKEN to a token that can push to the repository. Then run ${command} again`,
    GITHUB_REPO_NOT_FOUND: `set the git remote origin to the Project's repository on github.com (details.remote gives its value now), or give a login that can read the repository. Then run ${command} again`,
    GITHUB_PUSH_REQUIRED: "run azine ci init in a repository of your own",
    GITHUB_SECRETS_REFUSED: `ask your user for a GitHub login that can save the repository's secrets: gh auth login, a classic token with the repo scope, or a fine-grained token with read and write access to Secrets. Then run ${command} again`,
    GITHUB_SECRETS_IN_USE: "show your user the message, and ask them if this folder is a copy. If it is, give it a GitHub repository of its own, set the git remote origin to it, then run azine ci init again. If the repository deploys this very Project, ask a teammate for the newest `azine.local.json`, put it beside `azine.json`, then run azine ci update. Use --replace-secrets only if your user confirms that details.repository must deploy this Project in place of what it deploys now",
    LOCAL_FILE_OUTDATED: `ask a teammate for the newest \`azine.local.json\`, put it beside \`azine.json\`, then run ${command} again. For a Template, azine saves this file for CI, and the file lacks something that azine cannot find for certain in Azure (details.apps lists each App with the reason), or someone saved CI's copy after it (details.savedAt). Use --replace-secrets only for the second case, and only if your user confirms that nobody has a newer file. azine changed nothing. Do not add azine tags to a resource yourself`,
  } as const satisfies Partial<Record<ErrorCode, string>>;
}


export const ciCommands = {
  // `ci init` reads the repository, then makes the CI identities, role and trust.
  ci: {
    name: "ci",
    subcommands: ["init", "update"],
    summary: "Set up GitHub Actions to deploy the Project",
    description: "CI deploys the Project from its GitHub repository with GitHub Actions. A push to the default branch deploys production, and each pull request gets a Preview. `azine ci init` sets CI up for a Project that is already in production. `azine ci update` brings CI's role up to a newer azine, and creates again what someone deleted.",
    positionals: [],
    flags: [],
    examples: ["azine ci init", "azine ci init --json --yes --github-login gh", "azine ci update"],
    access: "writes",
    arm: "none",
    errors: {},
  },
  "ci init": {
    name: "ci init",
    summary: "Set up GitHub Actions for the Project's GitHub repository",
    description: "Sets up GitHub Actions to deploy the Project from its GitHub repository. azine shows the CI Plan and asks before it changes anything. Then it writes the workflow file `.github/workflows/azine.yml`. Commit and push that file afterwards.",
    details: [
      {
        "heading": "Before you start",
        "body": [
          "Deploy production first: `azine ci init` reads Azure before it plans. The folder also needs a git remote on github.com (`origin`, else the only remote).",
          "Your login needs Owner on production's group and on the Preview group, or a role with the actions that `PERMISSION_DENIED` lists."
        ]
      },
      {
        "heading": "GitHub login",
        "body": [
          "azine reads the repository's IDs from GitHub. It uses your GitHub login from `gh`, else `GH_TOKEN`, else `GITHUB_TOKEN`.",
          "The login must be able to push to the repository, a public one too. In a clone of someone else's repository, the command fails with `GITHUB_PUSH_REQUIRED` and changes nothing: CI there would let that repository deploy to your Azure.",
          "At a terminal, azine asks before it uses a login. It remembers a yes for each source on this machine. Without a terminal, pass `--github-login` for a login that you did not approve yet."
        ]
      },
      {
        "heading": "The CI Plan",
        "body": [
          "The CI Plan lists what azine creates in Azure:",
          "- a CI identity in production's group, which trusts pushes to the default branch",
          "- a CI identity in the Preview group, which trusts pull requests",
          "- the CI role and its assignments",
          "With Previews on (`--previews pull-request`, the default), the Plan also has:",
          "- the Preview group, the Preview identity and its pull right on the registry, if they are missing",
          "- for the Previews' CI identity: Container Apps Operator on production's Environment, and Reader on its registries",
          "- with a staging registry: Container Registry Data Importer and Data Reader",
          "- where CI pushes images: in a registry with repository permissions (as azine makes one), Container Registry Repository Contributor on the Previews' repositories and Container Registry Repository Catalog Lister. In a registry without them, AcrPush and AcrDelete on the whole registry, only after `--accept-registry-wide-push`.",
          "With AcrPush and AcrDelete on the whole registry, a pull request's run can push over or delete any image in it, production's too. azine refuses that: the command fails with `REGISTRY_PUSH_UNSCOPED`, and at a terminal the Previews question greys out Yes. To accept it, pass `--accept-registry-wide-push`. The Plan then says it in a line under its rows.",
          "Production's CI identity gets the same two roles on the Project's repositories in a registry with repository permissions. On an Environment or registry outside production's group (a borrowed one), it gets the Previews' roles, with AcrPush but not AcrDelete.",
          "azine asks before it creates these. Without a terminal, pass `--yes`."
        ]
      },
      {
        "heading": "Production only",
        "body": [
          "With `--previews off`, azine sets up production only. If CI had Previews before, azine also removes the Previews' CI identity (if azine made it), its trust rule, its grants and its sign-in grant. It then removes `ci.signIn` from `azine.json`. It also deletes the app registrations that azine made for the Previews, and removes the Previews' addresses that it added to other registrations."
        ]
      },
      {
        "heading": "The Previews' app registrations",
        "body": [
          "Previews with sign-in use app registrations of their own. If Previews signed in with production's registration before, for example because you deployed them from your machine, the Plan removes their addresses from it. Addresses that azine did not add stay.",
          "Sign-in on the open Previews then stops until their next deploy, and the output names them."
        ]
      },
      {
        "heading": "The workflow file",
        "body": [
          "azine writes `.github/workflows/azine.yml` at the repository's root. The workflow deploys production on a push to the default branch, and a Preview for each pull request. It pins each action to a commit, and azine to this version.",
          "The jobs run only in the repository that you ran `azine ci init` in. azine writes the repository's numeric ID into each job's condition, so in a copy of the repository GitHub skips them. To deploy from a copy, run `azine ci init` there: it replaces the workflow file with the copy's own.",
          "If a different workflow file is already there, azine shows the diff and replaces the file only after you say yes. Without a terminal, it replaces the file only with `--yes`."
        ]
      },
      {
        "heading": "What azine saves",
        "body": [
          "azine saves the repository, the runner and the Previews choice in `ci` in `azine.json`, and the Preview group in `stages.preview`. A later run keeps the saved choice, unless `--previews` gives a different one.",
          "With `--accept-registry-wide-push`, azine saves `ci.registryWidePush: \"accepted\"` while the Previews' CI identity has AcrPush and AcrDelete on the whole registry. A later `azine ci update` or deploy then does not refuse it.",
          "To repair what someone deleted, run `azine ci init` again. If nothing needs a change, it asks nothing. For a Template, it always asks, because GitHub does not show what a secret holds."
        ]
      },
      templateSecrets
    ],
    notices: [
      {
        "kind": "role-delay",
        "when": "azine changed Azure. Until Azure uses the change, a CI run can stop with `SUBSCRIPTION_NOT_ACCESSIBLE` (run it again in a few minutes), or wait up to 5 minutes for a changed role."
      },
      {
        "kind": "workflow-not-committed",
        "when": "azine wrote the workflow file. Commit and push it with `azine.json`."
      },
      {
        "kind": "repository-public",
        "when": "GitHub shows `repository` to everyone, and the Project is not a Template. After a push, anyone can read the Azure details in `azine.json` and the workflow. `command` keeps them out."
      },
      {
        "kind": "redirect-uri-needed",
        "when": "The app registration's owner must add the wildcard sign-in line for the Previews. Fields: `registration`, `line`, `uris`, `command`, `apps`, `stage`."
      },
      {
        "kind": "sign-in-approval-needed",
        "when": "People cannot approve the sign-in to the Previews of an App themselves, and their app registration does not have the approval of an administrator. Until it has, the people added to the Previews (`access` is `people`) or everyone in the tenant (`access` is `tenant`, in a tenant that lets nobody approve apps for themselves) cannot sign in. An administrator opens `link` (null if no address is on the registration yet) or runs `command`. Fields: `registration`, `link`, `command`, `access`, `apps`, `stage`."
      },
      {
        "kind": "preview-people",
        "when": "azine made the list of people who can open the Previews of an App. The list has only you or nobody on it, or it is production's list and you are not on it. `command` adds a person. One for each App. Fields: `app`, `command`."
      },
      {
        "kind": "sign-in-grant-refused",
        "when": "azine could not give the Previews' CI identity the right to add each Preview's redirect URI. Previews sign in through the wildcard line (`ci.signIn` is `wildcard`)."
      },
      {
        "kind": "sign-in-grant-kept",
        "when": "Entra refused to remove the per-preview sign-in grant. A Global Administrator can remove it in the Entra admin center."
      },
      {
        "kind": "previews-env",
        "when": "Without a terminal, the Previews got production's env keys. `keys` lists them, and `command` removes a key from the Previews."
      },
      {
        "kind": "registry-wide-push",
        "when": "You accepted it with `--accept-registry-wide-push`: a pull request's run can push over or delete any image in the registry. `registry` is the registry's resource ID."
      },
      {
        "kind": "preview-registration-shared",
        "when": "Previews sign in with production's app registrations (`--preview-registration shared`), so a pull request's Preview can receive sign-ins meant for production. `registrations` names them."
      },
      {
        "kind": "preview-sign-in-stopped",
        "when": "azine removed the sign-in addresses or the registration of Previews that are open. Nobody can sign in to them until their next deploy. `previews` lists each `branch` and its `apps`."
      },
      {
        "kind": "redirect-uri-left",
        "when": "Redirect URIs of the Previews stay on an app registration: Entra refused your login the change, or azine cannot tell who added the wildcard. The registration's owner removes them with `command`. Fields: `registration`, `uris`, `command`."
      },
      {
        "kind": "registration-left",
        "when": "An app registration that nothing uses any more stays in Entra ID, because azine could not delete it. Field: `registration`."
      },
      localFileCompletedNotice,
      ciCopyGoneNotice,
      ...localFileNotices,
    ],
    positionals: [],
    flags: ciSetUpFlags,
    examples: ["azine ci init", "azine ci init --json --yes --github-login gh", "azine ci init --json --yes --github-login env", "azine ci init --runner self-hosted"],
    access: "writes",
    arm: "writes",
    errors: ciSetUpErrors("azine ci init"),
  },
  // ci init for a Project CI is set up for, run by a group Owner when CI's role or a part of CI's setup falls behind.
  "ci update": {
    name: "ci update",
    summary: "Update CI's role and setup in Azure to match this azine",
    description: "Brings CI's role and setup in Azure up to this version of azine. Run it as an Owner of the Project's groups, after a CI run stops with `CI_ROLE_OUTDATED`, or after someone deleted a part of CI.",
    details: [
      {
        "heading": "What it does",
        "body": [
          "azine keeps the choices in `ci` in `azine.json` (repository, runner, Previews, sign-in), unless a flag gives a different one.",
          "Your GitHub login must be able to push to the repository, a public one too. Otherwise the command fails with `GITHUB_PUSH_REQUIRED` and changes nothing.",
          "It shows the same CI Plan as `azine ci init`. The Plan updates the CI role's actions to this version's list. It also creates again each CI identity, trust rule, role assignment or workflow file that is missing.",
          "azine asks before it changes anything. Without a terminal, pass `--yes`. If nothing needs a change, it asks nothing.",
          "For a Template, it saves the GitHub secrets again, so CI gets the `azine.local.json` of this machine. Before that, it looks in Azure for the Apps that your file lacks, and adds them to the file. If it cannot find something for certain, it fails with `LOCAL_FILE_OUTDATED` and saves nothing. Run the command after a different command says that the file changed, or after a CI run stops with `LOCAL_FILE_MISSING` or `LOCAL_FILE_OUTDATED`.",
          "An older file does not replace a newer one. `azine.local.json` keeps the time of the last save (`ci.savedCopy`), and GitHub gives the time of the secret. If someone saved CI's copy after yours, azine asks first at a terminal, on no. Elsewhere the command fails with `LOCAL_FILE_OUTDATED`. Ask your team for the newest file. If nobody has a newer one, pass `--replace-secrets`. If GitHub already has the same file, azine does not save it again.",
          "If `azine.json` has no `ci`, the command fails with `CI_NOT_SET_UP`. The `--json` output is the same as `azine ci init`'s."
        ]
      },
      {
        "heading": "Stop sharing production's app registration",
        "body": [
          "`azine ci update --preview-registration separate` gives the Previews app registrations of their own. The Plan removes the wildcard and the Previews' addresses that azine added from production's registrations, and makes sure that production's own address is there. Addresses that azine did not add stay.",
          "If your login may not change a registration, the command continues, and a notice names the addresses and the command for the registration's owner.",
          "Sign-in on the open Previews stops until their next deploy, and the output names them."
        ]
      }
    ],
    notices: [
      {
        "kind": "role-delay",
        "when": "azine changed Azure. Until Azure uses the change, a CI run can stop with `SUBSCRIPTION_NOT_ACCESSIBLE` (run it again in a few minutes), or wait up to 5 minutes for a changed role."
      },
      {
        "kind": "workflow-not-committed",
        "when": "azine wrote the workflow file. Commit and push it with `azine.json`."
      },
      {
        "kind": "repository-public",
        "when": "GitHub shows `repository` to everyone, and the Project is not a Template. After a push, anyone can read the Azure details in `azine.json` and the workflow. `command` keeps them out."
      },
      {
        "kind": "redirect-uri-needed",
        "when": "The app registration's owner must add the wildcard sign-in line for the Previews. Fields: `registration`, `line`, `uris`, `command`, `apps`, `stage`."
      },
      {
        "kind": "sign-in-approval-needed",
        "when": "People cannot approve the sign-in to the Previews of an App themselves, and their app registration does not have the approval of an administrator. Until it has, the people added to the Previews (`access` is `people`) or everyone in the tenant (`access` is `tenant`, in a tenant that lets nobody approve apps for themselves) cannot sign in. An administrator opens `link` (null if no address is on the registration yet) or runs `command`. Fields: `registration`, `link`, `command`, `access`, `apps`, `stage`."
      },
      {
        "kind": "preview-people",
        "when": "azine made the list of people who can open the Previews of an App. The list has only you or nobody on it, or it is production's list and you are not on it. `command` adds a person. One for each App. Fields: `app`, `command`."
      },
      {
        "kind": "sign-in-grant-refused",
        "when": "azine could not give the Previews' CI identity the right to add each Preview's redirect URI. Previews sign in through the wildcard line (`ci.signIn` is `wildcard`)."
      },
      {
        "kind": "sign-in-grant-kept",
        "when": "Entra refused to remove the per-preview sign-in grant. A Global Administrator can remove it in the Entra admin center."
      },
      {
        "kind": "previews-env",
        "when": "Without a terminal, the Previews got production's env keys. `keys` lists them, and `command` removes a key from the Previews."
      },
      {
        "kind": "registry-wide-push",
        "when": "You accepted it with `--accept-registry-wide-push`: a pull request's run can push over or delete any image in the registry. `registry` is the registry's resource ID."
      },
      {
        "kind": "preview-registration-shared",
        "when": "Previews sign in with production's app registrations (`--preview-registration shared`), so a pull request's Preview can receive sign-ins meant for production. `registrations` names them. `command` gives the Previews registrations of their own."
      },
      {
        "kind": "preview-sign-in-stopped",
        "when": "azine removed the sign-in addresses or the registration of Previews that are open. Nobody can sign in to them until their next deploy. `previews` lists each `branch` and its `apps`."
      },
      {
        "kind": "redirect-uri-left",
        "when": "Redirect URIs of the Previews stay on an app registration: Entra refused your login the change, or azine cannot tell who added the wildcard. The registration's owner removes them with `command`. Fields: `registration`, `uris`, `command`."
      },
      {
        "kind": "registration-left",
        "when": "An app registration that nothing uses any more stays in Entra ID, because azine could not delete it. Field: `registration`."
      },
      localFileCompletedNotice,
      ciCopyGoneNotice,
      ...localFileNotices,
    ],
    positionals: [],
    flags: ciSetUpFlags,
    examples: ["azine ci update", "azine ci update --json --yes --github-login gh"],
    access: "writes",
    arm: "writes",
    errors: {
      ...ciSetUpErrors("azine ci update"),
      CI_NOT_SET_UP: "run azine ci init to set up CI. This Project has no CI yet",
    },
  },
} as const satisfies Record<string, CommandDefinition>;
