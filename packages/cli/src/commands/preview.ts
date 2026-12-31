// The command table's entries for `azine preview` and its subcommands.

import { groupDeleteTime } from "@azine/engine";

import { ciRoleOutdatedHint, formatErrors, loginErrors, loginFlags, ownershipErrors } from "./shared.ts";

import type { CommandDefinition } from "../command-definition.ts";

export const previewCommands = {
  // A branch's Previews.
  preview: {
    name: "preview",
    subcommands: ["ls", "rm", "prune"],
    summary: "List the Project's Previews, or delete them",
    description: "Lists the Project's Previews, or removes them. A Preview is a copy of the Project's Container Apps for one git branch. `azine deploy` creates it on any branch other than git's default branch. It runs in production's Environment, and the Preview group holds it.",
    positionals: [],
    flags: [],
    examples: ["azine preview ls", "azine preview rm", "azine preview rm --branch <name> --json", "azine preview prune"],
    access: "destructive",
    arm: "none",
    errors: {},
  },
  "preview ls": {
    name: "preview ls",
    summary: "List the Project's Previews",
    description: "Lists every Preview of the Project in its Preview group, from wherever someone deployed it. For each Preview, azine shows its branch, its Apps, their URLs, and when each App was last deployed. For a Container App, that is its latest revision. For a Function App, it is its code.",
    details: [
      {
        "heading": "In `--json`",
        "body": [
          "`previews[]` has one entry per Preview, with its `stage` and its `apps[]`. Each App is the App object, with its `url` and `lastDeploy.at`. If the Project has no Previews, the list is empty."
        ]
      }
    ],
    positionals: [],
    flags: [...loginFlags],
    examples: ["azine preview ls", "azine preview ls --json"],
    access: "read-only",
    arm: "reads",
    errors: {
      ...formatErrors,
      ...loginErrors,
      NOT_LINKED: "run azine preview ls in the folder that holds the Project's azine.json",
    },
  },
  "preview rm": {
    name: "preview rm",
    summary: "Delete the Preview of the current branch, or of the branch that `--branch` gives",
    description: "Removes the Preview of the current git branch, or of the branch you give with `--branch`. azine deletes the Preview's Container Apps and their images. Production, the other Previews and the Preview group stay. At a terminal, azine asks first, with no as the default answer. Without a terminal, pass `--yes`.",
    details: [
      {
        "heading": "What azine deletes",
        "body": [
          "azine reads and deletes only in the Preview group and the registry. On a private registry, a short Job in production's Environment deletes the images.",
          "If the branch has no Preview, the command succeeds with the notice `preview-not-found`."
        ]
      },
      {
        "heading": "In GitHub Actions",
        "body": [
          "In a pull request's run, azine updates the pull request's comment to show its Apps as removed. If GitHub refuses the comment, the command adds the notice `pr-comment-failed`."
        ]
      },
      {
        "heading": "In `--json`",
        "body": [
          "The output is a destroy's result, with these fields:",
          "- `stage`: the Preview's branch and name",
          "- `app`: the Preview's Stage name (`stage.name`)",
          "- `plan[]`: what azine deletes",
          "- `kept[]`: what azine meant to delete and kept, such as images that a failed purge left",
          "Production, the other Previews and the Preview group are in neither list."
        ]
      }
    ],
    notices: [
      {
        "kind": "preview-not-found",
        "when": "The branch has no Preview. azine removed nothing, and the command succeeds."
      },
      {
        "kind": "pr-comment-failed",
        "when": "GitHub refused the update to the pull request's comment. The removal still succeeded."
      },
      {
        "kind": "redirect-uri-kept",
        "when": "Your login may not remove the Preview's redirect URI from its registration. An owner's `azine preview prune` or `azine destroy` removes it."
      }
    ],
    positionals: [],
    flags: [{ name: "branch", value: "<name>", description: "The branch whose Preview to remove. The branch can be deleted already or not checked out, and azine asks nothing. Use it in CI" }, ...loginFlags],
    examples: ["azine preview rm", "azine preview rm --json --yes", "azine preview rm --branch <name> --json"],
    access: "destructive",
    arm: "writes",
    errors: {
      ...formatErrors,
      ...ownershipErrors,
      ...loginErrors,
      PERMISSION_DENIED: "show your user each entry of details.needed (role, scope, why). Ask the registry's owner to give this login Reader and AcrDelete on the registry. In a registry that azine made, in ABAC mode, the roles in place of AcrDelete are Container Registry Repository Contributor on the Previews' repositories and Container Registry Repository Catalog Lister. Then run azine preview rm again",
      NOT_LINKED: "run azine preview rm in the folder that holds the Project's azine.json",
      PREVIEW_NEEDS_BRANCH: "run azine preview rm --branch <name> to name the branch",
      CI_ROLE_OUTDATED: ciRoleOutdatedHint,
      CONFIRM_REQUIRED: "show your user the Plan in details.plan. Run azine preview rm again with --yes after they confirm",
      DEPLOY_IN_PROGRESS: "run azine status <deployId> --follow, or azine cancel <deployId>. Then run azine preview rm again",
      DEPLOY_INTERRUPTED: "run azine preview rm again. It continues from the state that Azure is in",
      REGISTRY_UNREACHABLE: "allow this machine's IP on the registry's firewall, then run azine preview rm again. The Preview's images are still in the registry",
      REGION_NOT_ALLOWED: "ask the policy's owner for an exemption, then run azine preview rm again. A location policy refused the purge Job",
      TAG_REQUIRED: "run azine deploy with the flag of each tag in details.tags (allowed lists its values if the rule limits them), then run azine preview rm again. The policy refused the purge Job",
      POLICY_DENIED: "show your user details.policies (or the message, if it is empty). Ask the owner of the policy for an exemption, then run azine preview rm again. The policy refused the purge Job",
      QUOTA_EXCEEDED: "free or raise the quota that the message names, then run azine preview rm again",
      RESOURCE_GROUP_DELETING: `wait until Azure deletes the Preview group details.resourceGroup, which can take ${groupDeleteTime}. Azure deletes its Previews with the group`,
    },
  },
  "preview prune": {
    name: "preview prune",
    summary: "Delete the Previews whose branch is no longer on `origin`",
    description: "Removes each Preview whose branch is no longer on the git remote `origin`. azine reads the branches with `git ls-remote --heads origin`, and the Previews in the Preview group. It removes each Preview as `azine preview rm --branch` does. At a terminal, azine lists the Previews as a checklist, with every one selected. Without a terminal, `--yes` removes them all.",
    details: [
      {
        "heading": "What azine deletes",
        "body": [
          "For each Preview, azine deletes its Container Apps and their images. It reads and deletes only in the Preview group and the registry.",
          "If there is nothing to prune, the command succeeds."
        ]
      },
      {
        "heading": "Previews that are gone",
        "body": [
          "A Preview is gone when someone deleted its Apps outside azine. On every run, azine also deletes these without a question:",
          "- the images of the Previews that are gone",
          "- the redirect URIs that an earlier removal kept, if their Preview is gone",
          "There are two exceptions:",
          "- If someone pushed an image of a gone Preview in the last 30 minutes, azine keeps all its images. A Preview deploy elsewhere may use them.",
          "- On a private registry, azine keeps the images. Only a purge inside the registry's network can reach them."
        ]
      },
      {
        "heading": "In `--json`",
        "body": [
          "- `removed[]`: the result of each removal, as `azine preview rm --json` gives it",
          "- `kept[]`: the Stages of the Previews whose branch is still on `origin`",
          "- `redirectUris[]`: the redirect URIs of gone Previews that azine removed, if any",
          "- `images[]`: the images of gone Previews that azine deleted, if any (`preview`, `registry`, `repositories`, `deleted`)"
        ]
      }
    ],
    notices: [
      {
        "kind": "prune-skipped-recent",
        "when": "azine kept the images of a gone Preview, because someone pushed one in the last 30 minutes. `repositories` gives them. A later prune deletes them."
      },
      {
        "kind": "preview-images-unreachable",
        "when": "azine kept the images of gone Previews on a private registry. Only a purge inside its network can reach them."
      },
      {
        "kind": "redirect-uri-kept",
        "when": "With no Preview to prune, your login may not remove a gone Preview's redirect URI from its registration. Each removal's result in `removed[]` gives its own."
      }
    ],
    positionals: [],
    flags: [...loginFlags],
    examples: ["azine preview prune", "azine preview prune --json --yes"],
    access: "destructive",
    arm: "writes",
    errors: {
      ...formatErrors,
      ...ownershipErrors,
      ...loginErrors,
      NOT_LINKED: "run azine preview prune in the folder that holds the Project's azine.json",
      // Its place orders --help's list of codes; the hint shown is commonErrors', spread after it (help.ts, envelope.ts).
      INVALID_ARGUMENTS: "run azine preview rm --branch <name> to remove one Preview by name. azine preview prune compares the Previews with the branches on origin",
      NETWORK_UNREACHABLE: "make sure that git fetch origin works in this folder, then run azine preview prune again. azine deleted nothing",
      CONFIRM_REQUIRED: "show your user the Previews in details.previews. Run azine preview prune again with --yes after they confirm",
      DEPLOY_IN_PROGRESS: "run azine status <deployId> --follow, or azine cancel <deployId>. Then run azine preview prune again",
      DEPLOY_INTERRUPTED: "run azine preview prune again. It continues from the state that Azure is in",
      REGISTRY_UNREACHABLE: "allow this machine's IP on the registry's firewall, then run azine preview prune again. The Previews' images are still in the registry",
      REGION_NOT_ALLOWED: "ask the policy's owner for an exemption, then run azine preview prune again. A location policy refused the purge Job",
      TAG_REQUIRED: "run azine deploy with the flag of each tag in details.tags (allowed lists its values if the rule limits them), then run azine preview prune again. The policy refused the purge Job",
      POLICY_DENIED: "show your user details.policies (or the message, if it is empty). Ask the owner of the policy for an exemption, then run azine preview prune again. The policy refused the purge Job",
      QUOTA_EXCEEDED: "free or raise the quota that the message names, then run azine preview prune again",
      RESOURCE_GROUP_DELETING: `wait until Azure deletes the Preview group details.resourceGroup, which can take ${groupDeleteTime}. Azure deletes its Previews with the group`,
    },
  },
} as const satisfies Record<string, CommandDefinition>;
