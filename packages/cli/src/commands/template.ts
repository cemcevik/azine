// The command table's entry for `azine template`.

import { githubLoginFlag } from "./ci.ts";
import { ciCopyGoneNotice, localFileCompletedNotice, localFileNotices, loginErrors, loginFlags, replaceSecretsFlag, writeFormatErrors } from "./shared.ts";

import type { CommandDefinition } from "../command-definition.ts";

export const templateCommands = {
  template: {
    name: "template",
    summary: "Prepare a repository that others deploy: azine.json without your Azure details",
    description: "Makes the Project a Template: a Project whose repository says what to deploy, but not where. You do not have to deploy it first. In a folder that is not deployed, azine asks for the settings and writes `azine.json`, without an Azure login. In a deployed Project, azine moves the Azure details from `azine.json` to `azine.local.json`, and adds that file to `.gitignore`. Nothing changes in Azure, and every command works as before. At a terminal, azine shows what moves and asks first. Without a terminal, pass `--yes`.",
    details: [
      {
        "heading": "The two files",
        "body": [
          "- `azine.json` keeps what a copy of the repository starts from: the Apps, their settings, and the names of their env keys. Commit it.",
          "- `azine.local.json` holds what belongs to this one deployment: the Project ID, the subscription, the names of the resources and the app registrations. Do not commit it. It holds no secret values.",
          "To deploy the Project from a different computer, you need both files. Keep `azine.local.json` somewhere safe, such as a password manager, and send it to your team. When a command changes the file, it says so."
        ]
      },
      {
        "heading": "Before the first deploy",
        "body": [
          "You can prepare a repository that you never deploy yourself, for example a boilerplate. azine finds the Apps and Jobs as `azine deploy` does, asks for the settings, and writes `azine.json`. It needs no Azure login and no GitHub login, and sends nothing to Azure.",
          "At a terminal, azine asks for the Project's name, the Apps, the network, who can open each App, and Previews. It then lists the env keys from the env files and the example files of each App. Untick the keys that a copy does not need. azine writes the names only, never a value. It shows what it will write and asks first. Press Esc to go back one question.",
          "Commit `azine.json` and `.gitignore`. Whoever deploys a clone is asked for the rest: the subscription, the region, the names of the resources and the env values. The people who can open an App are also theirs to choose.",
          "azine does not ask for CPU, memory or replicas, and a copy gets the defaults. To change them, add `cpu`, `memory`, `minReplicas` or `maxReplicas` to the App in `azine.json`.",
          "Your own first `azine deploy` in this folder works the same way. It writes the Azure details to `azine.local.json`.",
          "Without a terminal, the command fails with `CHOICE_REQUIRED` and lists every open choice in `details.missing`. `details.azineJson` shows the file that the defaults make. Give the flags that you need. `--yes` takes the default for the others, and writes the file.",
          "At a terminal, a first deploy asks you about this itself when GitHub shows the repository to everyone. Without a terminal, it gives the notice `repository-public`."
        ]
      },
      {
        "heading": "Env keys",
        "body": [
          "azine also reads the names of the env keys in Azure, and adds those that `azine.json` does not have. It never writes a value there."
        ]
      },
      {
        "heading": "Details in the git history",
        "body": [
          "If you committed `azine.json` before, the git history still has the details, and the command gives the notice `history-has-details`. To publish the code safely, start a new repository without that history."
        ]
      },
      {
        "heading": "Run it again",
        "body": [
          "On a Template, the command repairs what is missing: the line in `.gitignore`, the names of new env keys, and Azure details that a merge put back into `azine.json`. If nothing needs a repair, it asks nothing.",
          "With CI, it also saves a GitHub secret that someone deleted, and writes the workflow again if the workflow does not read the secrets. It does not replace a secret that is there: `azine ci update` does.",
          "In a folder that is not deployed, azine compares `azine.json` with your code. At a terminal it asks about a new App, about an App whose folder is gone, and about new env keys. Everything else in `azine.json` stays, also what you wrote yourself. Without a terminal, it gives a notice for each, and changes `azine.json` only as your flags say.",
          "If `azine.json` lists Apps and `azine.local.json` is not in the folder, azine offers the copy that it kept on this computer. If it kept none, it cannot tell whether the Project is deployed somewhere. It then changes `azine.json` alone and gives the notice `not-deployed-here`. To work on a deployed Project, ask a teammate for the file first."
        ]
      },
      {
        "heading": "Restore a lost file",
        "body": [
          "Each time azine writes `azine.local.json`, it also keeps a copy on this computer, for this folder. If the file is gone, for example after `git clean`, `azine template --restore` brings it back. Azure is not asked which Project it is: the file says so. If a kept file has no details of an App that a teammate added, azine then looks for them in Azure.",
          "A git worktree without the file uses the file of the main checkout. A worktree that had a copy of its own is different: `--restore` brings that copy's file back into the worktree. To use the main checkout's Project there instead, add `--project-id` with its ID, `details.mainCheckout.projectId` of `LOCAL_FILE_MISSING`. azine then keeps the copy's file, so you can go back to it the same way.",
          "azine never replaces a file that is there. If it kept the files of more than one Project for this folder, it asks which one. Without a terminal, use `--project-id`. If the kept file is of a Project with another name than `azine.json` has, a different repository was possibly in this folder before, so azine asks first. Without a terminal, use `--yes`.",
          "azine keeps no copy for a clone in another folder or on another computer, and none in CI. Keep the file in a password manager for that."
        ]
      },
      {
        "heading": "Undo",
        "body": [
          "`azine template --undo` puts the details back into `azine.json`. A clone of the repository is then enough to deploy the Project. If GitHub shows the repository to everyone, azine warns you and asks first. If `azine.local.json` lacks an App that a teammate deployed, azine first finds it in Azure. `azine.local.json` stays in the folder, but azine no longer reads it.",
          "An App can be in Azure while its code is on a branch that is not merged yet. `azine.json` then keeps its Azure details under `otherApps`, and azine gives the notice `other-apps-kept`. After the merge brings the App into `apps`, the next deploy uses the same resources and the same sign-in.",
          "With CI, azine also writes the workflow with its IDs again. Commit it in one commit with `azine.json`. The GitHub secrets go last. While the workflow on the default branch still reads them, a push would fail without them, so azine keeps them and gives the notice `secrets-left`. After the new workflow is on the default branch, run `azine template --undo` again, and azine deletes them."
        ]
      },
      {
        "heading": "With CI",
        "body": [
          "If the Project deploys from GitHub Actions, azine first saves the deployment's details as GitHub secrets, the ones that `azine ci init` saves for a Template. Then it writes a workflow that reads them, and changes `azine.json` last. Your pushes continue to deploy the same Project, also those between these steps. Commit the workflow and `azine.json` in one commit.",
          "The secrets are for the repository that `ci.repository` names. Your GitHub login must be able to push to it, or the command fails with `GITHUB_PUSH_REQUIRED`. It must also be able to save secrets, or the command fails with `GITHUB_SECRETS_REFUSED`. In both cases azine changes nothing.",
          "If the repository still has the `AZINE_LOCAL_FILE` secret of an earlier switch, azine cannot tell whether that copy is newer than your `azine.json`. At a terminal it asks before it replaces the copy. Elsewhere the command fails with `LOCAL_FILE_OUTDATED`, unless you pass `--replace-secrets`.",
          "Open pull requests continue to deploy their Previews. If you changed the workflow yourself, azine shows the lines that differ before it asks."
        ]
      },
      {
        "heading": "JSON output",
        "body": [
          "`--json` prints these fields:",
          "- `template`: whether the Project is a Template now",
          "- `changed` and `files[]`: whether the command changed files, and which",
          "- `moved[]`: the fields that it took out of `azine.json`, or put back with `--undo`",
          "- `envKeys[]`: the env keys whose names it added, by App, with their scopes",
          "- `apps[]`: in a folder that is not deployed, the Apps that it added to `azine.json`",
          "- `restored`: with `--restore`, the Project whose file it brought back (`projectId`, `name`, `subscription`, `resourceGroup`), and the time (`savedAt`) and `folder` of the copy",
          "- `secrets[]`: the names of the GitHub secrets that it saved",
          "- `secretsDeleted[]`: the names of the GitHub secrets that it deleted, with `--undo`"
        ]
      }
    ],
    notices: [
      { "kind": "local-file-keep", "when": "The Project became a Template. `file` is the file to keep and to send to your team. Commit the other files in `files[]`." },
      { "kind": "history-has-details", "when": "The git history has the Project's Azure details." },
      { "kind": "unknown-fields-kept", "when": "`azine.json` has fields that azine does not know, and azine left them there. `fields` lists them." },
      { "kind": "env-names-unread", "when": "Your login may not read some env keys. `apps` lists the Apps, and `previews` is true for the keys of Previews and Development." },
      { "kind": "other-apps-kept", "when": "`--undo` found Apps in Azure that `azine.json` does not list, because their code is on another branch. `file` keeps their Azure details under `otherApps`, and `apps` lists them." },
      { "kind": "other-apps-unread", "when": "`--undo` could not look in Azure for Apps that this checkout does not have. The message gives the reason." },
      { "kind": "local-file-left", "when": "`--undo` left `azine.local.json` in the folder. `file` names it." },
      { "kind": "visibility-unknown", "when": "With `--undo`, GitHub did not say whether `repository` is public. If it is, `command` takes the Azure details out of `azine.json` again. Run it before you commit." },
      { "kind": "local-file-lacks", "when": "`--restore` brought the file back, but it has no details of the Apps in `apps`, and azine did not get them from Azure, for example because your login may not read there. The next `azine deploy` looks again." },
      { "kind": "other-files-kept", "when": "With `--restore`: azine also kept the files of other Projects for this folder. `projects` lists them." },
      { "kind": "secrets-left", "when": "`--undo` kept the GitHub secrets, because a run can still need them. `because` is `default-branch` (the workflow there reads them), `commit` (the workflow in your last commit reads them) or `unread` (GitHub did not let your login read the workflow). `command` deletes them later. Fields: `repository`, `secrets`, `because`, `command`." },
      { "kind": "not-deployed-here", "when": "`azine.json` lists Apps, and `file` is not in the folder. azine changed `azine.json` alone. If the Project is deployed, ask a teammate for the file." },
      { "kind": "app-not-listed", "when": "Before a deploy: a folder looks like an App, and `azine.json` does not list it. `path` gives the folder, and `command` adds it." },
      { "kind": "app-folder-gone", "when": "Before a deploy: `azine.json` lists `apps`, but the folder in `path` has no App any more. A copy cannot be deployed until you remove the entry or bring the code back." },
      { "kind": "env-local-address", "when": "Before a deploy: the env key `key` of `app` has a URL on this computer. If it is the address of an App in `targets`, the message says what to write in `azine.json`." },
      { "kind": "env-keys-not-listed", "when": "Before a deploy: the env files of `app` have `keys`, and `azine.json` does not. `--env-file` adds them." },
      { "kind": "library-skipped", "when": "Before a deploy: the package in `path` is a library, so it is not an App." },
      { "kind": "framework-unknown", "when": "Before a deploy: azine does not know the framework of an App. The message says how a copy builds it." },
      localFileCompletedNotice,
      ciCopyGoneNotice,
      ...localFileNotices,
    ],
    positionals: [],
    flags: [
      { name: "app", value: "<name>", multiple: true, description: "Before a deploy, put only this App into `azine.json`. Repeat for more Apps. If `azine.json` lists Apps already, add this one. For a folder with one App, the name to give it (default without a terminal: every App that looks like a web server)" },
      { name: "access", value: "public|tenant|people|internal", description: "Before a deploy, who can open the Apps that `--app` names, or every App that this run adds (default: `public`). See `azine deploy`. For different answers, run the command one time for each" },
      { name: "network", value: "vnet|default", description: "Before a deploy, the network a copy gets: a VNet that azine creates (`vnet`), or Azure's default network (`default`, the default)" },
      { name: "previews", value: "pull-request|off", description: "Before a deploy, whether the CI of a copy deploys a Preview for each pull request. Without this flag, `azine.json` does not say, and each copy decides" },
      { name: "preview-access", value: "public|tenant|people", description: "Before a deploy, who can open the Previews of an App that is public in production" },
      { name: "env-file", value: "<path>", multiple: true, description: "Before a deploy, take the names of the env keys from this file only. Repeat for more files. If several Apps have the file's folder, name each App that gets them with `--app`. azine never writes a value (default: all env files of the App, and its example files)" },
      { name: "no-env", description: "Before a deploy, name no env keys in `azine.json`" },
      { name: "skip-env", value: "<app>:<KEY>", multiple: true, description: "Before a deploy, leave out this env key. Repeat for more keys. A value never goes in this flag" },
      { name: "project-name", value: "<name>", description: "Before a deploy, the Project's name, which a copy starts from (default: the App's name, or the folder's name for several Apps)" },
      { name: "target", value: "container-apps|functions", description: "Before a deploy, where the Apps that this run adds run, instead of the Target azine recommends" },
      { name: "build-command", value: "<command>", description: "Before a deploy, the command that builds the App, instead of the one Railpack picks" },
      { name: "start-command", value: "<command>", description: "Before a deploy, the command that starts the App, instead of the one Railpack picks" },
      { name: "undo", description: "Put the Azure details back into `azine.json`" }, { name: "restore", description: "Bring back a lost `azine.local.json` from the copy that azine kept on this computer" }, { name: "project-id", value: "<id>", description: "With `--restore`, the Project whose file to bring back, if azine kept more than one for this folder. In a git worktree, also the main checkout's Project" }, githubLoginFlag, replaceSecretsFlag, ...loginFlags],
    examples: ["azine template", "azine template --json --yes", "azine template --json --app web --app api --access public --previews off", "azine template --json --yes --github-login gh", "azine template --undo", "azine template --restore"],
    access: "writes",
    arm: "reads",
    errors: {
      ...writeFormatErrors,
      CHOICE_REQUIRED: "if details.missing is there, ask your user about each choice in it, then run azine template again with the flags it names. If details.projects is there, ask your user which of them this folder deploys, then run azine template --restore --project-id <projectId>",
      ...loginErrors,
      NOT_LINKED: "azine template --undo works only on a Project that is deployed from this folder. If it is deployed already, ask a teammate for `azine.local.json`, put it beside `azine.json`, then run the command again",
      GITHUB_CONSENT_REQUIRED: "ask your user if azine can use the GitHub login in details.source. Run azine template --github-login <source> if they say yes",
      GITHUB_LOGIN_REQUIRED: "ask your user to sign in with gh auth login, or set GH_TOKEN to a token that can push to the repository and save its secrets. Then run azine template again",
      GITHUB_REPO_NOT_FOUND: "give a GitHub login that can read details.repository, which CI deploys from. If the Project is in a different repository now, run azine ci init there first",
      GITHUB_PUSH_REQUIRED: "ask someone who can push to details.repository to run azine template, or use a GitHub login that can",
      GITHUB_SECRETS_REFUSED: "ask your user for a GitHub login that can save the repository's secrets: gh auth login, a classic token with the repo scope, or a fine-grained token with read and write access to Secrets. Then run azine template again",
      CI_NOT_SET_UP: "run azine ci update, then azine template again. Someone deleted a CI identity in Azure",
      PREVIEW_GROUP_MISSING: "run azine ci update, then azine template again. The Preview group details.resourceGroup does not exist any more",
      LOCAL_FILE_OUTDATED: "ask a teammate for the newest `azine.local.json`, put it beside `azine.json`, then run azine template again. The file goes into the GitHub secret AZINE_LOCAL_FILE, or back into `azine.json` with --undo, and azine cannot find for certain in Azure what it lacks. details.apps lists each App with the reason. If details.savedAt is there, CI already has a copy, saved at that time, which is possibly newer: use --replace-secrets only if your user confirms that nobody has a newer file",
      CONFIRM_REQUIRED: "tell your user what details.files, details.moved, details.envKeys, details.secrets and details.secretsDeleted list, and show them details.azineJson or details.diff if it is there. Run azine template again with --yes after they confirm",
      DEPLOY_IN_PROGRESS: "wait until the running deploy, destroy or env command ends, then run azine template again. To follow a deploy, run azine status <deployId> --follow",
      RESOURCE_TAKEN: "check stages.preview in azine.json or azine.local.json. The resource that holds the env keys of Previews belongs to a different Project",
    },
  },
} as const satisfies Record<string, CommandDefinition>;
