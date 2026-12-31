// The command table's entries for `azine destroy`.

import { groupDeleteTime } from "@azine/engine";

import { localFileNotices, loginErrors, loginFlags, writeFormatErrors } from "./shared.ts";

import type { CommandDefinition } from "../command-definition.ts";

/** CONFIRM_REQUIRED's hint, with what --confirm takes: the Project's name for a whole destroy, the App's with --app. */
export function destroyConfirmHint(confirm: string): string {
  return `show your user the Plan in details.plan. Run azine destroy again with --confirm ${confirm} after they confirm`;
}

export const destroyCommands = {
  destroy: {
    name: "destroy",
    summary: "Delete what this Project created in Azure",
    description: "Deletes the resources that azine created for this Project, one at a time: the resources of each App, and the shared ones. azine never touches resources that it did not create. With `--app`, azine removes one App and keeps the rest.",
    details: [
      {
        "heading": "Shared resources",
        "body": [
          "If another Project also uses a shared resource, azine transfers the resource to that Project and does not delete it."
        ]
      },
      {
        "heading": "Apps that azine.json does not list",
        "body": [
          "An App of this Project that runs in Azure and is not in `apps` of `azine.json`, for example because its code is on another branch, keeps running. azine also keeps its images and the shared resources that it uses. The Plan names the App on those rows. To delete it, run `azine destroy` on the branch whose `azine.json` lists it."
        ]
      },
      {
        "heading": "Confirm",
        "body": [
          "At a terminal, type the Project's name to confirm. Without a terminal, for example as an agent, pass the name with `--confirm`. With `--app`, give the App's name instead."
        ]
      }
    ],
    notices: [
      {
        "kind": "redirect-uri-kept",
        "when": "Your login may not remove azine's redirect URI from a registration. `uri` and `registration` give it. An owner's `azine destroy` removes it."
      },
      {
        "kind": "ci-workflow-left",
        "when": "azine removed the Project's CI setup in Azure. Delete the workflow file at `path`, then commit and push. Its runs can no longer sign in to Azure."
      },
      ...localFileNotices,
    ],
    positionals: [],
    flags: [
      { name: "app", value: "<name>", description: "Remove this App only: its Container App, identity and images. The other Apps and the shared resources stay" },
      { name: "confirm", value: "<name>", description: "The Project's name, to confirm the destroy without a prompt. With `--app`, the App's name" },
      ...loginFlags,
    ],
    examples: ["azine destroy", "azine destroy --json --confirm <name>", "azine destroy --app <app> --json --confirm <app>"],
    access: "destructive",
    arm: "writes",
    errors: {
      ...writeFormatErrors,
      ...loginErrors,
      NOT_LINKED: "run azine destroy in the folder that holds the Project's azine.json",
      REGION_NOT_ALLOWED: "ask the policy's owner for an exemption, then run azine destroy again. A location policy refused a new tag on a shared resource that azine transfers to a different Project",
      TAG_REQUIRED: "run azine deploy with the flag of each tag in details.tags (allowed lists its values if the rule limits them), then run azine destroy again. The policy refused a new tag on a shared resource that azine transfers to a different Project",
      POLICY_DENIED: "show your user details.policies (or the message, if it is empty). Ask the owner of the policy for an exemption, then run azine destroy again. The policy refused a new tag on a shared resource that azine transfers to a different Project",
      QUOTA_EXCEEDED: "free or raise the quota that the message names, then run azine destroy again",
      RESOURCE_GROUP_DELETING: `wait until Azure deletes details.resourceGroup and all that it holds, which can take ${groupDeleteTime}. Then run azine destroy again`,
      CONFIRM_REQUIRED: destroyConfirmHint("set to details.project"),
      DEPLOY_IN_PROGRESS: "run azine status <deployId> --follow, or azine cancel <deployId>. Then run azine destroy again",
      DEPLOY_INTERRUPTED: "run azine destroy again. It continues from the state that Azure is in",
      REGISTRY_UNREACHABLE: "allow this machine's IP on the registry's firewall, then run azine destroy again. The Project's images are still in the registry",
      APP_REGISTRATION_NOT_OWNER: "ask your platform team to remove azine's redirect URIs from the registration (details.message). Or run azine destroy again after the ownership change applies. Entra refused the login's change to a registration that the login brought, more than once",
    },
  },
} as const satisfies Record<string, CommandDefinition>;
