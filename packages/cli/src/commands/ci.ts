// The command table's entries for `azine ci` and its subcommands.

import { groupDeleteTime } from "@azine/engine";

import { formatErrors, loginErrors, loginFlags, ownershipErrors } from "./shared.ts";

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
      "Which app registration Previews with sign-in use. `shared` (default): production's registration. `separate`: a registration of their own, `azine-<project>-previews`, so Previews can let in different people. Saved in `ci.previewRegistration` in `azine.json`. If Previews go off, go public or go back to `shared`, azine deletes the Previews' own registration",
  },
];

/** The flags `ci init` and `ci update` share (ci update keeps ci init's). */
const ciSetUpFlags: readonly Flag[] = [
  { name: "github-login", value: "<source>", description: "Use this GitHub login for this run, with your approval: `gh` (`gh auth token`), or `env` (`GH_TOKEN`, else `GITHUB_TOKEN`)" },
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
  ...previewLoginFlags,
  {
    name: "preview-group",
    value: "<name>",
    description: "The Preview group's name, instead of `<group>-preview`. azine uses it if `azine.json` has no Preview group yet, and saves it in `stages.preview`. A name other than the saved one fails with `INVALID_ARGUMENTS`, and so does the name of production's group",
  },
  ...loginFlags,
];

/** The hints `ci init` and `ci update` share, naming the one run. */
function ciSetUpErrors(command: "azine ci init" | "azine ci update") {
  return {
    ...loginErrors,
    ...formatErrors,
    ...ownershipErrors,
    PERMISSION_DENIED: `show your user each entry of details.needed (action, scope, why). Ask the owner of those groups to give this login Owner there, or a role with those actions. Then run ${command} again`,
    CONFIRM_REQUIRED: `show your user the Plan in details.plan, and details.diff if the workflow file there differs. Run ${command} again with --yes after they confirm`,
    REGION_NOT_ALLOWED: `ask the policy's owner for an exemption, then run ${command} again. A location policy refused a CI identity in production's region`,
    QUOTA_EXCEEDED: `free or raise the quota that the message names (role definitions or identities), then run ${command} again`,
    RESOURCE_GROUP_DELETING: `wait until Azure deletes the group details.resourceGroup, which can take ${groupDeleteTime}. Then run azine deploy, then ${command}`,
    NOT_LINKED: `run ${command} in the folder that holds the Project's azine.json`,
    NOT_DEPLOYED: "run azine deploy first. CI deploys a Project after its first deploy, never in place of it",
    // Its place orders --help's list of codes; the hint shown is commonErrors', spread after it (help.ts, envelope.ts).
    INVALID_ARGUMENTS:
      "give each flag a value that it takes: --github-login gh or env, --runner one runner label, --previews pull-request or off, --sign-in wildcard, production or per-preview, --preview-access public, tenant or people, --preview-registration shared or separate. Give --preview-group the name of a resource group other than production's group and the group that azine.json links",
    PREVIEW_GROUP_MISSING: `ask your user to have the Preview group details.resourceGroup made in details.subscription, with Owner on it for this login. Or run ${command} again with --preview-group set to a group that this login has Owner on, or with --previews off. The group does not exist, and this login cannot create resource groups`,
    REGISTRY_PUSH_UNSCOPED: `ask your user which they want, and show them the message. Run ${command} --previews off for production only. Or use a registry with repository permissions. Or run ${command} --accept-registry-wide-push if they accept that a pull request's run can push over or delete any image in the registry details.registry`,
    GITHUB_CONSENT_REQUIRED: `ask your user if azine can use the GitHub login in details.source. Run ${command} --github-login <source> if they say yes`,
    GITHUB_LOGIN_REQUIRED: `ask your user to sign in with gh auth login, or set GH_TOKEN to a token that can read the repository. Then run ${command} again`,
    GITHUB_REPO_NOT_FOUND: `set the git remote origin to the Project's repository on github.com (details.remote gives its value now), or give a login that can read the repository. Then run ${command} again`,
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
          "azine reads the repository's IDs from GitHub. It uses your GitHub login from `gh`, else `GH_TOKEN`, else `GITHUB_TOKEN`. A public repository needs no login.",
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
          "With `--previews off`, azine sets up production only. If CI had Previews before, azine also removes the Previews' CI identity (if azine made it), its trust rule, its grants and its sign-in grant. It then removes `ci.signIn` from `azine.json`."
        ]
      },
      {
        "heading": "The workflow file",
        "body": [
          "azine writes `.github/workflows/azine.yml` at the repository's root. The workflow deploys production on a push to the default branch, and a Preview for each pull request. It pins each action to a commit, and azine to this version.",
          "If a different workflow file is already there, azine shows the diff and replaces the file only after you say yes. Without a terminal, it replaces the file only with `--yes`."
        ]
      },
      {
        "heading": "What azine saves",
        "body": [
          "azine saves the repository, the runner and the Previews choice in `ci` in `azine.json`, and the Preview group in `stages.preview`. A later run keeps the saved choice, unless `--previews` gives a different one.",
          "With `--accept-registry-wide-push`, azine saves `ci.registryWidePush: \"accepted\"` while the Previews' CI identity has AcrPush and AcrDelete on the whole registry. A later `azine ci update` or deploy then does not refuse it.",
          "To repair what someone deleted, run `azine ci init` again. If nothing needs a change, it asks nothing."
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
        "kind": "redirect-uri-needed",
        "when": "The app registration's owner must add the wildcard sign-in line for the Previews. Fields: `registration`, `line`, `uris`, `command`, `apps`, `stage`."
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
      }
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
          "It shows the same CI Plan as `azine ci init`. The Plan updates the CI role's actions to this version's list. It also creates again each CI identity, trust rule, role assignment or workflow file that is missing.",
          "azine asks before it changes anything. Without a terminal, pass `--yes`. If nothing needs a change, it asks nothing.",
          "If `azine.json` has no `ci`, the command fails with `CI_NOT_SET_UP`. The `--json` output is the same as `azine ci init`'s."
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
        "kind": "redirect-uri-needed",
        "when": "The app registration's owner must add the wildcard sign-in line for the Previews. Fields: `registration`, `line`, `uris`, `command`, `apps`, `stage`."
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
      }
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
