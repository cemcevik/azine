// The command table's entries for `azine deploy`, `status` and `cancel`, and `choices`, the infrastructure choices a deploy takes; and deploy's
// CONFIRM_REQUIRED errors (`deployConfirmCase`, `deployConfirmHint`, `deployConfirmError`), built from the clauses its errors table entry reads too.

import { AzineError, defaultTarget, groupDeleteTime, targetNamed } from "@azine/engine";

import { previewLoginFlags } from "./ci.ts";
import { ciRoleOutdatedHint, formatErrors, localFileNotices, loginErrors, loginFlags, ownershipErrors, writeFormatErrors } from "./shared.ts";

import type { ErrorDetails } from "@azine/engine";

import type { CommandDefinition } from "../command-definition.ts";

/** Every deploy CONFIRM_REQUIRED hint's last clause, as each such error carries details.projectId: the retry elsewhere names the Project. */
const projectIdClause = "Add --project-id set to details.projectId when you run it on another machine or in a fresh sandbox";

/** The opening of each deploy CONFIRM_REQUIRED hint that shows the Plan, and of the errors table's entry. */
const showPlan = "show your user the Plan in details.plan";

/** What production's hint and the errors table's entry offer in place of --confirm-prod. */
const previewInstead = "Use --preview to deploy this branch's Preview instead";

/**
 * Which CONFIRM_REQUIRED a deploy off a terminal sends: production's by details.reason and the flags still missing; or, with --yes alone missing, by stage,
 * as that error carries no details.reason or gone Apps (the Plan shows them), so production and recreate share it, and a Preview's never names --confirm-prod.
 */
export type DeployConfirmCase = { reason: "production" | "recreate"; missing: "both" | "confirm-prod" } | { missing: "yes"; stage: "production" | "preview" };

/** What a deploy off a terminal has once its Plan is made: the stage, the flags given, whether the Plan needs a yes and whether it makes production's Apps again. */
export type DeployConfirmSituation = { stage: "production" | "preview"; confirmProd: boolean; yes: boolean; planNeedsYes: boolean; recreates: boolean };

/**
 * The CONFIRM_REQUIRED a deploy off a terminal sends, if any: production without --confirm-prod first, whatever the Plan, an App gone from
 * Azure winning the reason; then --yes when the Plan needs it. The deploy and the errors table's test
 * both read it, so the table can't drift from what is sent.
 */
export function deployConfirmCase(situation: DeployConfirmSituation): DeployConfirmCase | undefined {
  const yesMissing = situation.planNeedsYes && !situation.yes;

  if (situation.stage === "production" && !situation.confirmProd) return { reason: situation.recreates ? "recreate" : "production", missing: yesMissing ? "both" : "confirm-prod" };

  return yesMissing ? { missing: "yes", stage: situation.stage } : undefined;
}

/**
 * A deploy's CONFIRM_REQUIRED hint off a terminal: each case its exact next step, as an agent acts on a hint literally; a Preview's
 * names --yes alone, as --confirm-prod and recreate never apply to it. Each ends on --project-id, which matters most on a first
 * deploy, always production.
 */
export function deployConfirmHint(confirm: DeployConfirmCase): string {
  return `${nextStep(confirm)}. ${projectIdClause}`;
}

/** What a deploy's CONFIRM_REQUIRED says of its Plan: the Apps gone from Azure it makes again on production, and those worded (goneFromAzure); its changes worded (`creates 1, updates 0, deletes 0`). */
export type DeployConfirmPlan = { gone: string[]; goneWorded: string; changes: string; /** What the message starts with on a copy's first deploy: the alert a person sees at a terminal. */ alert?: string };

/**
 * A deploy's CONFIRM_REQUIRED off a terminal, each case's message and details beside its hint. Production goes ahead only with --confirm-prod, whatever the
 * Plan, one error naming --yes too when it is missing as well; an App gone from Azure wins the reason, as --confirm-prod covers making it
 * again and the production deploy alike. With --yes alone missing there is no details.reason.
 */
export function deployConfirmError(confirm: DeployConfirmCase, plan: DeployConfirmPlan, details: ErrorDetails): AzineError {
  const hint = deployConfirmHint(confirm);
  const said = (message: string) => (plan.alert === undefined ? message : `${plan.alert} ${message}`);

  if (confirm.missing === "yes") return new AzineError("CONFIRM_REQUIRED", said(`The Plan ${plan.changes}; azine deploy goes ahead only with --yes`), { hint, details });

  if (confirm.reason === "recreate") {
    return new AzineError("CONFIRM_REQUIRED", `${plan.goneWorded}; without a terminal azine deploy makes ${plan.gone.length === 1 ? "it" : "them"} again on production only with --confirm-prod`, {
      hint,
      details: { reason: confirm.reason, apps: plan.gone, ...details },
    });
  }

  return new AzineError("CONFIRM_REQUIRED", said("This deploy goes to production; without a terminal azine deploy goes ahead only with --confirm-prod"), {
    hint,
    details: { reason: confirm.reason, ...details },
  });
}

/** deployConfirmHint's part for each case: what to show the user, and the flags the retry adds. */
function nextStep(confirm: DeployConfirmCase): string {
  if (confirm.missing === "yes") return `${showPlan}, then run azine deploy again with ${confirm.stage === "preview" ? "--yes" : "--confirm-prod --yes"} after they confirm`;

  const both = confirm.missing === "both";
  const flags = both ? "--confirm-prod --yes" : "--confirm-prod";

  if (confirm.reason === "recreate") {
    return `show your user details.apps${both ? " and the Plan in details.plan" : ""}, then run azine deploy again with ${flags} after they agree to make the Apps again on production`;
  }

  const run = both ? `${showPlan}, then run azine deploy again with ${flags} after they confirm` : `run azine deploy again with ${flags} after your user agrees to deploy production`;

  return `${run}. ${previewInstead}`;
}

/**
 * The errors table's CONFIRM_REQUIRED for azine deploy: what deployConfirmHint's cases tell an agent, each case once and keyed by
 * details.reason, which is what the agent sees, so one reading it literally gets the right flags: --yes beside --confirm-prod only when the
 * Plan needs it, as the hint decides. A test reads it clause by clause against every case deployConfirmCase gives.
 */
const deployConfirmSummary =
  `${showPlan}, then run azine deploy again after they confirm. Keep the flags you gave. ` +
  "If details.copy is true, show your user the message first: the deploy sets up a new copy in their Azure, and does not change the original. " +
  "Add --yes if there is no details.reason. " +
  "Add --confirm-prod if details.reason is production. " +
  "Add --confirm-prod if details.reason is recreate, and first show your user details.apps, the Apps gone from Azure that azine makes again on production. " +
  "Add --yes too if details.reason is production or recreate, the Plan needs it and you did not give it. " +
  `${previewInstead} if details.reason is production. ` +
  projectIdClause;

export const deployCommands = {
  deploy: {
    name: "deploy",
    summary: `Build this folder and run it on ${targetNamed(defaultTarget).label}`,
    description: "Builds the App in this folder and deploys it to Azure. azine first shows what it detected and the Plan, then asks for any choice it still needs. Without a terminal, give those choices as flags. The image builds with Docker on this machine, or in Azure with `--remote`.",
    details: [
      {
        "heading": "Production or a Preview",
        "body": [
          "`--prod` deploys production, and `--preview` deploys the Preview of the current git branch.",
          "Without either flag, azine deploys production in these cases:",
          "- on git's default branch (`origin/HEAD`, else `main`, else `master`)",
          "- outside git, or on a detached HEAD",
          "- on the Project's first deploy",
          "On any other branch, azine asks at a terminal, with Preview as the default answer. Without a terminal, it deploys the branch's Preview.",
          "A production deploy without a terminal also needs `--confirm-prod`."
        ]
      },
      {
        "heading": "Previews",
        "body": [
          "Each Container App gets its own Preview App, named `<app>-<branch-slug>-<hash4>`. It runs in production's Environment, pulls from production's registry, and scales to zero when nobody uses it.",
          "Previews live in the Preview group, `rg-<project>-preview` (`<group>-preview` if `azine.json` has `namingScheme: 1`), which azine records in `stages.preview` in `azine.json`. If someone else made that group, azine uses it as it is and never deletes it. Otherwise the first Preview deploy creates it, together with the Preview identity and its AcrPull role. If the group does not exist and your login cannot create resource groups, the deploy fails with `PREVIEW_GROUP_MISSING`.",
          "To use another name for the group, pass `--preview-group`. The first deploy with this flag saves the name in `stages.preview`. A Preview deploy then creates or finds the group, and so does a production deploy that has keys for Preview or Development. Any other production deploy only saves the name for the first Preview deploy to use.",
          "Once `azine.json` records a group, you cannot change its name: a different name fails with `INVALID_ARGUMENTS`. The same happens if you give the name of production's group.",
          "Previews have no Jobs. A Preview deploy skips any Job it would otherwise deploy. If you name a Job with `--app`, the deploy fails with `INVALID_ARGUMENTS`.",
          "A Function App's Preview gets its own plan, storage account and identity in the Preview group, and joins the same Functions subnet as production. Once it serves requests, azine turns off its timer functions so the Preview does not run scheduled work."
        ]
      },
      {
        "heading": "Which Apps",
        "body": [
          "After the first deploy, azine deploys one of these:",
          "- the App in the current folder, or in the folder you give",
          "- the only App, in a Project with one App",
          "- the Apps you name with `--app`",
          "- every App, with `--all`",
          "At the root of a Project with more than one App, azine asks at a terminal which Apps to deploy, with all of them selected. Without a terminal, it stops with `APP_REQUIRED` before it changes anything.",
          "If a folder looks like an App but `azine.json` does not list it, azine asks about it at a terminal. Without a terminal, azine prints its path. `--all` never adds such a folder. To add it, run `azine deploy <folder>`, or pass its folder name to `--app`.",
          "A library is not an App. The first deploy skips libraries. If you name a library, the deploy fails with `INVALID_ARGUMENTS`. A folder with no Dockerfile and no `host.json` is a library if it is one of these:",
          "- a package of a JS workspace with no start script and no framework",
          "- a JS package with no start script whose framework is only in `peerDependencies` or `devDependencies`, with none of the framework's config files or folders",
          "- a .NET project that builds a library",
          "If one App fails to build or update, the Apps already deployed stay deployed, and azine exits with a non-zero code. The error's `details.apps` says what happened to each App: `deployed`, `failed` or `skipped`."
        ]
      },
      {
        "heading": "Names",
        "body": [
          "The first deploy names the Project and, if it has one App, the App. azine names the resources it creates after them: `rg-<project>`, `cae-<project>` and `cr<project>` for the resource group, the Environment and the registry. At a terminal, azine asks for these names and fills in its own proposal. Without a terminal, use `--project-name` and `--name`.",
          "If a name is taken, azine adds a short hash to it. A name that you type instead applies to that resource only.",
          "With more than one App, each App keeps the name that azine detected."
        ]
      },
      {
        "heading": "A copy of someone else's Project",
        "body": [
          "A Template is a Project whose `azine.json` says what to deploy but not where. If you clone one and `azine.local.json` is not in the folder, `azine deploy` sets up a new copy in your Azure. It never touches the original. azine says so before it asks anything.",
          "The copy gets every App and Job in `azine.json`, with the access, scaling, commands and schedule written there. azine does not ask what `azine.json` answers. A flag still wins over it.",
          "An App that only chosen people may visit starts with you as its only visitor. `azine access add` adds others.",
          "`azine.json` names the env keys of each App, never their values. azine asks for every value that production needs and your env files do not give, in one list for all Apps, before the Plan. What you type stays hidden. Press Enter on an empty row to skip a key.",
          "The list offers a value from an env file of the App, or the value you gave another App for the same key. azine never takes one until you press Enter on it.",
          "Without a terminal, the deploy stops with `CHOICE_REQUIRED` and lists the keys by App. Give the values in an env file, or skip a key with `--skip-env <app>:<KEY>`. Never put a value in a flag.",
          "At its end, the deploy names each key without a value, with the command that sets it.",
          "`azine.json` never names a VNet, DNS zones or a private registry that someone else made for the original, so the copy gets azine's own instead. If your copy's network can differ from the original's, the Plan says so.",
          "The deploy writes `azine.local.json`, which says where your copy is, and adds it to `.gitignore`. Keep a second copy of the file somewhere safe.",
          "If this folder deployed the original before and its `azine.local.json` is gone, azine offers to restore the file first. Without a terminal, the deploy fails with `LOCAL_FILE_MISSING`. Run `azine template --restore` to bring the file back, or add `--new-copy` to set up a new copy. In a git worktree without the file, azine uses the file of the main checkout. A new copy that you set up from a git worktree belongs to that worktree alone: its `azine.local.json` stays there, and the main checkout and the other worktrees do not deploy it. If that file is then gone, azine offers to restore it, or fails with `LOCAL_FILE_MISSING` without a terminal. It never deploys the main checkout's Project instead, unless you choose that one.",
          "In CI, a Template without its `azine.local.json` fails with `LOCAL_FILE_MISSING` before azine changes anything, whatever flags you give."
        ]
      },
      {
        "heading": "What azine remembers about the App",
        "body": [
          "azine saves the App's framework in `azine.json` (`route.framework`: `nextjs`, `express`, `dockerfile`, `railpack`…), along with any `--start-command` and `--build-command`. Later deploys build the App the same way.",
          "If detection later finds a different framework, azine asks at a terminal whether to keep the saved one or switch. Without a terminal, it keeps the saved one. To detect the App from scratch, pass `--redetect`.",
          "At a terminal, a deploy runs until it finishes. Ctrl+C asks whether to detach or cancel: a detached deploy keeps running in the background on this machine. Without a terminal, a deploy that creates an Environment returns once Azure accepts the create, and keeps running in the background; in CI it waits for the end. `azine status` shows a running deploy's progress."
        ]
      },
      {
        "heading": "Env",
        "body": [
          "The first deploy uploads your env files. Later deploys never change the env. They only list the keys that your env files have and Azure does not. Upload those with `azine env push`.",
          "azine writes keys that are not valid shell variable names, such as `MY.KEY`, and lists them. The env commands do the same. Your app cannot read such a key when it starts through `sh`, for example with `npm start` or a shell-form `CMD`. The same goes for a Railpack build that runs through `sh`, such as `npm run build`."
        ]
      },
      {
        "heading": "Changes made in Azure",
        "body": [
          "If a setting changed both in `azine.json` and in Azure (in the portal or with `az`) since the last deploy, the two conflict.",
          "For production, azine asks about each conflict at a terminal. Without a terminal and outside CI, the deploy stops with `DRIFT_CONFLICT` before it changes anything. Pass `--prefer-file` or `--prefer-azure` to pick a side.",
          "In CI and for Previews, the value in `azine.json` always wins."
        ]
      },
      {
        "heading": "Networks",
        "body": [
          "The first deploy puts a new Environment on Azure's default network. With `--network vnet`, azine creates a VNet for it instead. A VNet costs more, because it adds a load balancer and a public IP. You cannot add a VNet after the first deploy.",
          "azine picks a free `/24` for the VNet, from `10.27.0.0` up. A hash of the resource group's ID sets where the search starts. It skips every VNet your login can see and every range you pass with `--taken-range`. To choose the range yourself, pass `--address-range`. If that range overlaps a network azine can see, azine warns you but still uses it.",
          "Your login may not be allowed to approve its private endpoint to a registry, for example another team's registry. In that case azine sends the endpoint as a request, does all the other work, and stops before the Container App with `PRIVATE_ENDPOINT_PENDING`. Once the registry's owner approves the endpoint, run `azine deploy` again to finish."
        ]
      },
      {
        "heading": "Sign-in",
        "body": [
          "For an App with sign-in, azine adds the App's callback to its app registration, with your login's own rights.",
          "Graph may refuse your login, for example a CI identity or a platform team's service principal. Even a registration's owner cannot always read it. The deploy then continues. azine takes the client ID from `azine.json` (`madeAppRegistration`, else `appRegistration`) and writes the Easy Auth config. A production deploy that creates or reads azine's own registration saves it as `madeAppRegistration`.",
          "The deploy that first sets up sign-in prints the line the registration's owner must add: the App's own callback. Only where Previews sign in through the wildcard `https://*.<Environment's default domain>/.auth/login/aad/callback` on that same registration, the line is the wildcard. If the registration already has the wildcard, azine treats that as the App's callback.",
          "`ci.signIn` in `azine.json` sets how Previews sign in, and `azine ci init` asks for it:",
          "- `wildcard` (default): the registration that Previews sign in with gets the wildcard line once. It covers every Preview on the Environment, but it also makes every App on that Environment a valid redirect for the registration.",
          "- `production`: Preview deploys leave the registration alone and print nothing about it.",
          "- `per-preview`: azine adds each Preview's callback, and `azine preview rm` removes it. If Graph refuses your login, the notice gives that callback.",
          "With `production` and `per-preview`, production's notice gives production's own callback."
        ]
      },
      {
        "heading": "In GitHub Actions",
        "body": [
          "A pull request's Preview deploy keeps a single comment on the pull request up to date. The comment lists the Apps as they deploy, then shows ready with the Preview's link, or failed with a link to the run's log. It also gives any sign-in line the registration still needs.",
          "The deploy writes `url=<the Preview's URL>` to `$GITHUB_OUTPUT`. After the merge, the production deploy adds a Production row to the merged pull request's comment.",
          "If GitHub refuses the comment, the deploy still succeeds. The workflow's token needs `pull-requests: write` to post it."
        ]
      }
    ],
    notices: [
      {
        "kind": "preview-default",
        "when": "A deploy without a terminal, on a branch other than the default branch, deployed the branch's Preview."
      },
      {
        "kind": "jobs-not-in-preview",
        "when": "A Preview deploy skipped the Jobs it selected. One notice per deploy."
      },
      {
        "kind": "timers-off",
        "when": "azine turned off the timer functions of a Function App's Preview. `functions` lists them, and is empty if the App has none."
      },
      {
        "kind": "tag-replaced",
        "when": "`--tag` also replaced the saved value of the Stage that this deploy is not for. `stage` had `from` and now gets `to`. To keep a value for each Stage, use `--tag` with `--preview-tag`."
      },
      {
        "kind": "tags-not-set",
        "when": "Resources of the project lack a tag from `azine.json`, or have another value, and this login may not change their tags. The deploy goes on. `resources` lists each with the tags it should have."
      },
      {
        "kind": "preview-group-saved",
        "when": "A production deploy saved the `--preview-group` name. The first Preview deploy creates the group."
      },
      {
        "kind": "preview-keys-missing",
        "when": "A Preview deploy found keys that production has and the Previews do not. A deploy never copies production's values."
      },
      {
        "kind": "app-not-listed",
        "when": "A folder looks like an App, `azine.json` does not list it, and the deploy did not ask about it. `path` gives the folder."
      },
      {
        "kind": "new-copy",
        "when": "The first deploy of a Template in this folder, without a terminal: in a clone, or where `azine template` wrote `azine.json` before any deploy. azine sets up a new Project in your Azure. If the original is deployed, it stays as it is."
      },
      {
        "kind": "azine-version",
        "when": "`azine.json` names a different version of azine, the one that made the file. `azineVersion` gives that version and `running` gives yours. azine deploys with yours, and does not change the file. If a build fails, the hint gives the command for the other one."
      },
      {
        "kind": "copy-network",
        "when": "The network of your copy differs from the one `azine.json` asks for, or can differ from the author's."
      },
      {
        "kind": "local-file-keep",
        "when": "The first deploy of a Template wrote `azine.local.json`. `file` names it. Keep it somewhere safe, because git ignores it. The message says if it is in a git worktree alone."
      },
      {
        "kind": "repository-public",
        "when": "A first deploy without a terminal, or with `--yes`, from a `repository` that GitHub shows to everyone. After a push, anyone can read the Azure details in `azine.json`. `command` keeps them out. Run it before the deploy, or before you commit."
      },
      {
        "kind": "visibility-unknown",
        "when": "On a first deploy, GitHub did not say whether `repository` is public. If it is, `command` keeps the Azure details out of it."
      },
      {
        "kind": "library-skipped",
        "when": "The first deploy skipped a folder because it is a library. `path` gives the folder."
      },
      {
        "kind": "apps-unchanged",
        "when": "In a deploy of several Apps, these Apps already match Azure, so azine neither builds nor sends them."
      },
      {
        "kind": "framework-unknown",
        "when": "azine found no framework in the folder, so Railpack works out how to build and start the App."
      },
      {
        "kind": "framework-disagrees",
        "when": "Without a terminal, detection found a different framework than the saved one. azine kept the saved one."
      },
      {
        "kind": "lockfile-not-used",
        "when": "A Function App has another package manager's lockfile but no npm lockfile, so azine builds it with npm from the versions in `package.json`."
      },
      {
        "kind": "local-build-ignored",
        "when": "This machine's build setting is `local`, but azine builds Function Apps in Azure."
      },
      {
        "kind": "address-changed-in-azure",
        "when": "The value of a key that holds another App's address was changed in Azure. The deploy leaves it. The message gives the command that sets the address again."
      },
      {
        "kind": "address-not-deployed",
        "when": "A key holds the address of an App (`target`) that is not in this Preview, or not in production, yet. The message gives the command that deploys it."
      },
      {
        "kind": "env-local-address",
        "when": "A first deploy without a terminal, or with `--yes`, uploaded a key whose value is a URL on your computer, such as `http://localhost:5000`. `targets` lists the Apps that it can be. Ask your user, then run the command in the message."
      },
      {
        "kind": "env-missing",
        "when": "Your env files have keys that Azure does not. `keys` gives each key with the first file that has it. In a deploy of several Apps, `app` is the App that lacks them, with a notice for each. A key that `env-no-value` names is not here too."
      },
      {
        "kind": "env-no-value",
        "when": "The `azine.json` of a Template names env keys that have no value for an App (`app`) of this deploy: in production, or in Previews if this deploy is a Preview. A deploy asks for values only when it creates the App in production, so it gives this notice for keys that you skipped, for an App that is in Azure already, in a Preview and in CI. `keys` lists them, and `command` sets them. azine does not count a key that your login may not read."
      },
      {
        "kind": "env-not-shell-name",
        "when": "azine wrote a key that is not a valid shell variable name."
      },
      {
        "kind": "env-scope-default",
        "when": "A first deploy without a terminal and without `--scope` sent its env keys to Production only."
      },
      {
        "kind": "network-default",
        "when": "An agent's first deploy, without network flags, put a new Environment on Azure's default network. You cannot add a VNet to it later."
      },
      {
        "kind": "address-range-overlap",
        "when": "The VNet's range overlaps a network azine can see."
      },
      {
        "kind": "networks-unseen",
        "when": "azine cannot see the networks in a resource group, so it cannot check them for overlaps."
      },
      {
        "kind": "environment-outside-vnet",
        "when": "The Project's Functions are in a VNet, but its first Container App went into an Environment outside that VNet. The Function Apps cannot reach it privately."
      },
      {
        "kind": "endpoint-approval",
        "when": "azine sent a private endpoint as a request to the resource's owner. The deploy stopped before the Container App."
      },
      {
        "kind": "staging-image-kept",
        "when": "azine could not delete an imported image from the staging registry. The deploy continued."
      },
      {
        "kind": "sign-in-keys-refused",
        "when": "Azure refused the setting that keeps people signed in to an ASP.NET Core App across deploys. The deploy continued without it, so people may have to sign in again after each deploy. Field: `app`."
      },
      {
        "kind": "image-tag-moved",
        "when": "Right after a production deploy pushed its image, the tag held another image. The deploy runs the image it pushed. Fields: `app`, `tag`, `registry`, `pushed`, `holds`."
      },
      {
        "kind": "redirect-uri-needed",
        "when": "The registration's owner must add a line. Fields: `registration`, `line`, `uris`, `command`, `apps`, `stage`."
      },
      {
        "kind": "sign-in-approval-needed",
        "when": "People cannot approve the sign-in to an App themselves, and its app registration does not have the approval of an administrator. Until it has, the people added to the App (`access` is `people`) or everyone in the tenant (`access` is `tenant`, in a tenant that lets nobody approve apps for themselves) cannot sign in. An administrator opens `link` (null if no address is on the registration yet) or runs `command`. Fields: `registration`, `link`, `command`, `access`, `apps`, `stage`."
      },
      {
        "kind": "preview-people",
        "when": "The deploy made the list of people who can open the Previews of an App that it added after CI was set up. The list has only you or nobody on it, or it is production's list and you are not on it. `command` adds a person. One for each App. Fields: `app`, `command`."
      },
      {
        "kind": "sign-in-grant-refused",
        "when": "The deploy made a registration for the Previews, and could not give their CI identity the right to add each Preview's redirect URI on it. Previews sign in there through the wildcard line."
      },
      {
        "kind": "ci-update-needed",
        "when": "The deploy made a registration for the Previews and also a new Environment. Run `command` after the deploy, so that the Previews can sign in."
      },
      {
        "kind": "ci-offer",
        "when": "A first deploy without a terminal, from a folder whose git remote is on github.com. `command` sets up CI. azine leaves the notice out if it knows that your GitHub login cannot push to that repository."
      },
      {
        "kind": "pr-comment-failed",
        "when": "GitHub refused the comment on the pull request. The deploy still succeeded."
      },
      {
        "kind": "drift-taken",
        "when": "A deploy on someone's machine copied values that changed only in Azure into `azine.json`. Commit the file."
      },
      {
        "kind": "drift-ci",
        "when": "A CI deploy kept values that changed only in Azure, or replaced Azure's values with those in `azine.json`."
      },
      {
        "kind": "local-file-completed",
        "when": "`azine.json` of a Template listed Apps that your `azine.local.json` did not have, for example because a teammate deployed them. azine found them in Azure by their tags and added them to the file. `apps` lists them."
      },
      ...localFileNotices,
    ],
    positionals: [{ name: "folder", description: "The folder of the App to deploy, relative to here. If `azine.json` has no App for that folder, azine adds a new App", required: false }],
    flags: [
      { name: "account", value: "<login>", description: "Login to deploy with" },
      { name: "subscription", value: "<id>", description: "Subscription to deploy into" },
      { name: "resource-group", value: "<name>", description: "The resource group to use. azine creates it if it does not exist" },
      { name: "environment", value: "<name>", description: "The Container Apps Environment to use. azine creates it if it does not exist" },
      { name: "region", value: "<region>", description: "The region for new resources" },
      { name: "registry", value: "<name>", description: "The container registry to use. azine creates it if it does not exist. For a registry in another subscription, give its resource ID" },
      { name: "app", value: "<name>", multiple: true, description: "The App to deploy, by its name in `azine.json`. Repeat for more Apps. On an App's first deploy, the name to give it, as `--name` does (default: the name in `package.json`, else the folder's name)" },
      { name: "all", description: "Deploy every App in `azine.json`. Never adds a folder that `azine.json` does not list" },
      { name: "project-id", value: "<id>", description: "The `details.projectId` from `CONFIRM_REQUIRED`. Pass it with `--yes` on another machine or in a new sandbox" },
      { name: "new-copy", description: "Set up a new copy of a Template in your own Azure, although azine can restore the lost `azine.local.json` of the Project that this folder deployed. Without a terminal, the deploy otherwise stops with `LOCAL_FILE_MISSING`. azine refuses the flag in a folder that already deploys a Project" },
      { name: "env-file", value: "<path>", multiple: true, description: "On a first deploy, upload only this env file. Repeat for more files. A later file wins. If several Apps have the file's folder, name each App that gets it with `--app`. Refused on later deploys, where `azine env push` changes the env" },
      { name: "no-env", description: "On a first deploy, upload no env files. Later deploys never change the env" },
      {
        name: "skip-env",
        value: "<app>:<KEY>",
        multiple: true,
        description: "Deploy without a value for a key that a Template's `azine.json` names. Repeat for more keys. azine does not upload the key, even if an env file has it. Set it later with `azine env set`. A value never goes in this flag. Previews refuse it",
      },
      { name: "scope", value: "<scopes>", description: "Where a first deploy's env keys apply, the same for every key: a comma list of `prod`, `preview` and `development`. `preview` and `development` keys go on the env holder in the Preview group. A Job's keys get `prod` and `development` only. Without this flag, azine asks per key at a terminal, with every scope selected. Without a terminal, the keys go to Production only. A later deploy and a Preview refuse this flag" },
      { name: "start-command", value: "<command>", description: "The command that starts the App, instead of the one Railpack picks. Saved in `azine.json` for later deploys (`\"\"` clears it). Not for an App built from its Dockerfile" },
      { name: "build-command", value: "<command>", description: "The command that builds the App, instead of the one Railpack picks. Saved in `azine.json` for later deploys (`\"\"` clears it). Not for an App built from its Dockerfile" },
      { name: "redetect", description: "Detect the App again and replace the saved framework in `azine.json`. Also clears the saved start and build commands (`route.saved` is `false`)" },
      {
        name: "target",
        value: "container-apps|functions",
        description: "Where the App runs, `container-apps` or `functions`, instead of the Target azine recommends. Saved in `azine.json`. If the App already runs on the other Target, azine creates a new App next to it, named by `--name`",
      },
      { name: "project-name", value: "<name>", description: "On a first deploy, the Project's name, which azine names the new resources after (default: the App's name, or the folder's name for several Apps). Saved in `azine.json`. You cannot change it later" },
      { name: "name", value: "<new>", description: "On a first deploy of one App, the App's name (default: the Project's name). With `--target` on a later deploy, the name of the new App on the other Target (default: the App's name plus `-ca` or `-fn`)" },
      { name: "rebuild", description: "Build the image even if the registry already has one for this code and env. Use it when the build pulls data from the network, or to pick up a newer base image" },
      {
        name: "preview",
        description:
          "Deploy the Preview of this git branch instead of production. Production must be deployed first (`NOT_DEPLOYED`). If git gives no branch here, also pass `--branch` (`PREVIEW_NEEDS_BRANCH`). See Previews",
      },
      { name: "prod", description: "Deploy production, from any git branch" },
      {
        name: "confirm-prod",
        description:
          "Confirm a production deploy without a terminal (CI, a script, an agent). Without it, the deploy stops with `CONFIRM_REQUIRED` before it changes anything. `details.reason` is `production`, or `recreate` when an App azine made is gone from Azure (deleted in the portal). `details.apps` lists those Apps, and `--confirm-prod` creates them again. At a terminal, the Plan's question applies and this flag is ignored. Preview deploys never need it",
      },
      {
        name: "prefer-file",
        description:
          "Settle every conflict with the value in `azine.json`. azine replaces Azure's value (`drift[]` action `replaced`). See Changes made in Azure",
      },
      {
        name: "prefer-azure",
        description: "Settle every conflict with Azure's value. azine writes it into `azine.json` for you to commit (`drift[]` action `taken`). Production only, on a person's or an agent's machine: CI and Previews never write `azine.json`. Not with `--prefer-file`",
      },
      { name: "branch", value: "<name>", description: "With `--preview`, the Preview's branch, when git gives none here (no repository, or a detached HEAD in CI)" },
      {
        name: "preview-group",
        value: "<name>",
        description: "The Preview group's name, instead of `rg-<project>-preview` (`<group>-preview` if `azine.json` has `namingScheme: 1`). See Previews",
      },
      {
        name: "access",
        value: "public|tenant|people|internal",
        description:
          "Who can open the Apps in this deploy (`--app`, or every App with `--all`). `public`: anyone with the URL. `tenant`: anyone in your Entra tenant, after sign-in (Easy Auth in front of the App, with an app registration azine creates). `people`: only the people and groups added with `azine access add` (the App gets its own registration, and whoever deploys is first on the list). `internal`: only the Project's other Apps on Container Apps, which call it at `http://<app>` (it has no public address, and azine sends it no request after the deploy). An App on Azure Functions can't be `internal`. azine saves it in `azine.json`, and a later `--access` changes it. Without this flag, the first deploy asks at a terminal. An agent's deploy adds no sign-in",
      },
      {
        name: "app-registration",
        value: "<client-id>",
        description:
          "An Entra app registration that your platform team made, by its client ID. The Apps in this deploy use it for sign-in. azine saves it in `azine.json`: on the Project for Apps set to `tenant`, or on the App for a single App set to `people`. Before it changes anything, azine checks that your login owns the registration and its enterprise app (`APP_REGISTRATION_NOT_OWNER`). It then adds the redirect URIs it needs and turns on ID tokens. azine never deletes the registration",
      },
      ...previewLoginFlags,
      {
        name: "tag",
        value: "<name>=<value>",
        multiple: true,
        description: "A tag for everything azine creates for the Project, for example `--tag costcenter=4711`. Give one for each tag that your organisation requires, or add a tag of your own. The value is for production and Previews. azine saves them in `azine.json`, so later deploys do not need the flag. A new value replaces the saved one and goes on what azine creates from then on. You cannot set `azine`, `azine-project` or `azine-branch`, which azine sets itself",
      },
      {
        name: "preview-tag",
        value: "<name>=<value>",
        multiple: true,
        description: "A tag's value for Previews, if it is not the same as in production. For example, `--tag environment=prod --preview-tag environment=dev`. azine saves it in `azine.json` beside production's value, and puts it on each Preview and on the Preview group",
      },
      { name: "local", description: "Build the image with Docker on this machine, for this deploy only" },
      { name: "remote", description: "Build the image in Azure with ACR Tasks, for this deploy only. Your login needs Container Registry Tasks Contributor on the registry (Owner on its group includes it). Azure for Students subscriptions cannot run ACR Tasks" },
      { name: "network", value: "vnet|default", description: "On a first deploy, put the new Environment in a VNet that azine creates (`vnet`) or on Azure's default network (`default`, the default)" },
      { name: "private-registry", description: "On a first deploy, make the registry private: Premium, with public access off. azine imports images into it from a Basic staging registry it creates next to it (`<registry>stg`). Implies `--network vnet`" },
      { name: "address-range", value: "<cidr>", description: "With `--network vnet`, the VNet's range, `/25` or larger (default: a free `/24` from `10.27.0.0` up). azine warns if it overlaps a network it can see" },
      { name: "taken-range", value: "<cidr>", multiple: true, description: "With `--network vnet`, a range the VNet must not overlap, such as on-premises, a VPN or another subscription. Repeat for more ranges" },
      {
        name: "functions-subnet",
        value: "<id>",
        description:
          "Join the Function Apps to this subnet of a VNet someone else made, by its full resource ID. For example, use a subnet that your platform team made for them. The subnet must be `/27` or larger, delegated to `Microsoft.App/environments` or not delegated (azine then delegates it), and hold no Environment or endpoint. Implies `--network vnet`. With `--subnet`, it must be in the same VNet (default there: a free `/27` azine creates, `azine-functions`). azine never deletes this subnet",
      },
      {
        name: "subnet",
        value: "<id>",
        description:
          "On a first deploy, put the new Environment in this subnet of a VNet someone else made, by its full resource ID. The subnet must be `/27` or larger, delegated to `Microsoft.App/environments` or not delegated (azine then delegates it), and hold no other Environment. Implies `--network vnet`. azine never deletes this VNet or subnet",
      },
      { name: "endpoint-subnet", value: "<id>", description: "With `--subnet` and `--private-registry`, the subnet in the same VNet for the registry's private endpoint (default: a free `/27` azine creates there, `azine-endpoints`)" },
      {
        name: "dns-zone",
        value: "<name>=<id>",
        multiple: true,
        description: "With `--private-registry`, a private DNS zone someone else made for the endpoint's records, as `privatelink.azurecr.io=<zone ID>`. Without it, azine uses a zone with that name that is linked to the VNet",
      },
      ...loginFlags,
    ],
    examples: [
      "azine deploy",
      "azine deploy --json --yes --confirm-prod --subscription <id> --resource-group shop --environment shop-env --region westeurope --registry shopacr --env-file .env --env-file .env.production",
    ],
    access: "writes",
    arm: "writes",
    errors: {
      ...writeFormatErrors,
      ...ownershipErrors,
      ...loginErrors,
      PERMISSION_DENIED:
        "ask for a role that allows the action in the message, then run azine deploy again. If details.missing exists, azine found the gap before any write. Then ask the owner of details.scope (its resource group) for every action in details.missing at once. If details.needed lists a role, show your user each entry (role, principal, scope, repositories if given, why). The owner of the group makes those assignments, or lets this login make them. In a registry with repository permissions (as azine makes one, the staging registry of a private registry included), the push role in details.needed is Container Registry Repository Contributor, limited by a condition to the repositories in its repositories field (the Project's, or for a preview the previews'), never AcrPush, which such a registry ignores",
      LOGIN_EXPIRED: "run azine deploy again with --account set to the id of one of details.canSee. If details.canSee is empty, ask your user to renew the credential of this login in azine login (e)",
      LOGIN_DELETED:
        "azine cannot renew this login. Run azine deploy again with --account set to another login (the id of one of details.canSee, if it lists any). Or run it again with --service-principal and the credentials of another service principal",
      SUBSCRIPTION_NOT_ACCESSIBLE: "run azine deploy again without login flags, with --account set to the id of one of details.canSee. Azure can take a few minutes to show a role that someone gave recently",
      CHOICE_REQUIRED:
        "ask your user for each choice in details.missing. Tell them what azine chose on its own: the name of the Project in details.project, the App names in details.apps and the subscription in details.subscription. --project-name <name> renames a new Project, --name <name> renames the one App of a first deploy, and --subscription picks another subscription. suggested is the name azine proposes for a new resource. An entry with choice tag is a tag the organisation requires: allowed lists its values if the rule limits them. An entry with choice env-value is an env key without a value: put the value in an env file in the App's folder and pass --env-file, or pass --skip-env <app>:<KEY>, never the value itself. Then run azine deploy again with their flags",
      CONFIRM_REQUIRED: deployConfirmSummary,
      DOCKER_REQUIRED: "install or start Docker, then run azine deploy again",
      LOCAL_FILE_OUTDATED:
        "ask a teammate for the newest `azine.local.json`, put it beside `azine.json`, then run azine deploy again. In CI, run azine ci update on a computer that has the newest file, then run the workflow again. details.apps lists each App azine could not find for certain, with the reason. azine changed nothing. Do not add azine tags to a resource yourself",
      DETECT_NONE: "add a Dockerfile to this folder, then run azine deploy again",
      RAILPACK_DOWNLOAD_FAILED:
        "if details.reason is network, let this machine reach details.url (github.com and its downloads), then run azine deploy again. If it is checksum, the file at details.url changed or something altered it on the way. Tell your user that azine kept nothing. If it is platform, deploy from Linux or macOS on x64 or arm64, or add a Dockerfile to this folder",
      APP_REGISTRATION_REFUSED: "ask your platform team for an app registration, then run azine deploy again with --app-registration <client-id>",
      APP_REGISTRATION_NOT_OWNER: "send details.message to your platform team. Run azine deploy again after they make you an owner of what details.missing names",
      APP_REQUIRED: "ask your user which of details.apps to deploy. Then run azine deploy again with --app <name> for each of them (repeatable), or with --all for all of them",
      NOT_DEPLOYED:
        "if you gave --preview, run azine deploy (production) first. A Preview runs in the Environment of production and uses its registry. If not, a --from job runs the image of its App. Then run azine deploy --app details.app.name, which deploys the job with the App",
      PREVIEW_NEEDS_BRANCH: "run azine deploy again with --preview --branch <name> to name the branch",
      CI_ROLE_OUTDATED: ciRoleOutdatedHint,
      REGISTRY_PUSH_UNSCOPED:
        "ask your user which they want, and show them the message. Run azine ci update --previews off for production only. Or use a registry with repository permissions. Or run azine ci update --accept-registry-wide-push if they accept that a pull request's run can push over or delete any image in the registry details.registry. Then run azine deploy again. The deploy has CI changes to apply, and azine.json does not record that this was accepted. azine changed nothing",
      PREVIEW_GROUP_MISSING:
        "the Preview group details.resourceGroup does not exist, and this login possibly cannot create resource groups. Ask your user to have the group made in details.subscription, with Owner on it for this login. Or run azine deploy again with --preview-group set to a group this login has Owner on",
      APP_SKIPPED: "run azine deploy again with --app set to each of details.apps whose outcome is skipped",
      DRIFT_CONFLICT:
        "show your user each of details.conflicts (the setting, the value in azine.json and the value in Azure). Then run azine deploy again with --prefer-file to keep the value in azine.json, or with --prefer-azure to keep the value in Azure",
      WORKSPACE_APP_UNSUPPORTED:
        "ask your user for the commands that build and start the package from the root of its workspace. Then run azine deploy again with --build-command and --start-command. Or leave the package out, and name the other Apps with --app",
      WORKSPACE_VERSION_MISSING: 'ask your user to add a "version" to the package.json in details.path, then run azine deploy again. Yarn 1 ignores a workspace package without one',
      PROVIDER_NOT_REGISTERED: "ask someone with rights on the subscription to register details.providers with the az provider register command in the message. Then run azine deploy again",
      REGION_NOT_ALLOWED: "run azine deploy again with --region set to a region that the policy of your subscription allows",
      TAG_REQUIRED:
        "ask your user for a value for each tag in details.tags. allowed lists the values if the rule limits them, and value is the one that Azure refused. Then run azine deploy again with the flag of each tag. The deploy keeps what it made and continues from there",
      POLICY_DENIED:
        "show your user details.policies (or the message, if it is empty). Ask the owner of the policy for an exemption for details.resource, then run azine deploy again. Or deploy to a different subscription or resource group. A tag does not solve this",
      RESOURCE_GROUP_NOT_FOUND:
        "create the resource group again yourself, or name another one in azine.json's stages.production.resourceGroup. Remove \"resourceGroup\" from stages.production.existing if azine must create the group. Then run azine deploy again",
      RESOURCE_GROUP_DELETING:
        `wait until details.resourceGroup is gone, then run azine deploy again. Azure can take ${groupDeleteTime}. In the Project that destroyed the group, azine status --json gives lastDeploy.state deleting until the group is gone, then succeeded. If it is not the deploy's own group, but holds the registry, subnet or zone that the deploy names, you can instead run azine deploy again with one in another group`,
      ENVIRONMENT_NOT_FOUND:
        "create the Environment again yourself, or name another one in azine.json's stages.production.environment. Remove \"environment\" from stages.production.existing if azine must create the Environment. Then run azine deploy again",
      ENVIRONMENT_EXPRESS:
        "run azine deploy again with --environment set to another Environment or a new name. In a folder that azine.json links, name it in stages.production.environment instead",
      ENVIRONMENT_NO_VNET:
        "run azine deploy again with --environment set to a new name and --network vnet to make an Environment in a VNet. Or run it again without --network vnet to use details.environment as it is. In that case, if details.registry is set, also give a public registry in place of the private details.registry",
      ADDRESS_BAND_FULL: "run azine deploy again with --address-range set to a range of your own. Or declare fewer ranges as taken with --taken-range",
      REGISTRY_NOT_PRIVATE:
        "run azine deploy again with --registry set to a private registry, or to a new name that azine makes private. Or run it again without --private-registry to use details.registry as a public registry. azine cannot make an existing registry private yet",
      DNS_ZONE_CONFLICT:
        "if details.linked is set, the VNet already uses that zone. Then run azine deploy again with --dns-zone privatelink.azurecr.io=<details.linked>, or without --dns-zone. If not, run it again with one of these: --resource-group set to a new group (with its own zone), --registry set to another private registry, or --environment set to the Environment of details.vnet to share its endpoint. A second endpoint here would overwrite details.record in details.zone and disconnect details.endpoint",
      SUBNET_INVALID:
        "ask the owner of the VNet (often the platform team) for a subnet that fits details.problem. Then run azine deploy again with its ID in --functions-subnet, --subnet or --endpoint-subnet, as the message names",
      VNET_CUSTOM_DNS:
        "run azine deploy again with --subnet set to a subnet of a VNet on Azure-provided DNS. Or run it again without --subnet, and azine makes a VNet. The DNS servers in details.dnsServers ignore the private zones linked to the VNet of the Environment",
      PRIVATE_ENDPOINT_PENDING:
        "tell your user that the owner of details.resource must approve the private endpoint details.endpoint with the command in details.approveCommand. azine did all the other work. Run azine deploy again after the owner approves the endpoint. The deploy then creates the Container App",
      PRIVATE_ENDPOINT_REJECTED:
        "tell your user that the owner of details.resource rejected the private endpoint details.endpoint. details.description gives their reason. Run azine deploy again after the owner approves the endpoint",
      REGISTRY_NOT_FOUND:
        "create the registry again yourself, or name another one in azine.json's stages.production.registry. Remove \"registry\" from stages.production.existing if azine must create the registry. Then run azine deploy again",
      REGISTRY_UNREACHABLE:
        "in the Networking settings of the registry, allow public access from selected networks and add details.ip. Or name another registry in azine.json's stages.production.registry. Then run azine deploy again",
      CONTAINER_APP_TAKEN:
        "remove containerApp from the apps entry in azine.json, so that azine names the App again. Or name a Container App there that this Project made. Then run azine deploy again",
      FUNCTION_APP_TAKEN: "delete or rename the Functions plan in Azure, then run azine deploy again",
      BUILD_FAILED: "fix the build error in the log tail, then run azine deploy again",
      TARGET_UNSUPPORTED: "tell your user that details.app cannot run on details.target. details.reason gives the cause. Run azine deploy again on a Target in details.supported, or fix what the message names",
      FUNCTIONS_NOT_LOADED: "the app loaded no functions, possibly because it stops on start. Run it locally with func start, or read its Log stream (details.logs). Fix the app, then run azine deploy again",
      REMOTE_BUILD_UNSUPPORTED:
        "tell your user that details.subscription runs no ACR Tasks, so azine cannot build in Azure there. Run azine deploy again with --local on a machine where Docker runs. Or run it again with --subscription set to a pay-as-you-go subscription",
      REMOTE_BUILD_FORBIDDEN:
        "ask your user to get the Container Registry Tasks Contributor role on details.registry. The role allows details.action, and every action in details.missing if it exists. If details.needed exists, show your user each entry (action or role, scope, why). It lists every right that the login does not have, the Tasks actions too, so that their owners can give them at once. Then run azine deploy again. Or run it again with --local on a machine where Docker runs",
      BUILD_TOOLS_UNAVAILABLE: "run azine deploy again in a few minutes, after details.source lets Azure copy from it again. azine copies only the build tools that details.registry does not have yet",
      REVISION_UNHEALTHY: "read the logs of the app (details.logs says where), fix the app, then run azine deploy again",
      URL_UNREACHABLE: "run azine deploy again in a minute. A new URL can take some time to answer",
      QUOTA_EXCEEDED: "free or raise the quota that the message names, then run azine deploy again",
      DEPLOY_IN_PROGRESS: "run azine status <deployId> --follow. Or run azine cancel <deployId>, then deploy again",
      DEPLOY_INTERRUPTED: "run azine deploy again. It continues from the state that Azure is in",
      ENV_NAME_INVALID:
        "rename the key in details.key in your env file so that azine can store it, then run azine deploy again. On a Container App, a key contains a letter or digit, has at most 253 characters and is not AZINE_ENV_STATE. On a Function App, a key has only letters, digits, _ and dots",
      ENV_NAME_COLLISION: "rename one of details.keys in your env files, then run azine deploy again. Both keys become the secret details.secret",
      ENV_NAME_RESERVED:
        "rename the key in details.key in your env file, then run azine deploy again. azine keeps that name for itself. On a Container App, the key maps to azine-env-state, the secret that holds the record of azine. On a Function App, it is one of details.reserved: FUNCTIONS_*, AzureWebJobsStorage*, or AZINE_ENV_STATE, the app setting that holds the record of azine",
      ENV_TOO_LARGE: "make the value of details.key smaller than 64 KiB, or all values together smaller than 512 KiB (details.totalBytes). Then run azine deploy again",
    },
  },
  status: {
    name: "status",
    summary: "Show what is deployed and what a deploy is doing",
    description: "Shows what is deployed and what a deploy is doing. Without a `deployId`, it shows the App, its URL and its last deploy. With a `deployId`, it shows the steps of that deploy, its error and the command to run next.",
    details: [
      {
        "heading": "What it shows",
        "body": [
          "Without a `deployId`, `azine status` shows:",
          "- the App's URL",
          "- the last deploy or destroy on this machine, of production or of the Preview it shows (`lastDeploy` in `--json`). Removing a Preview is never production's last destroy.",
          "- any deploy of the Project that is running now",
          "In a Project with more than one App, it shows one row for each App, and then the resources that the Apps share. A row gives the App's folder, URL, state, latest revision and when Azure made it. For a Function App, it also gives when its code was deployed. The state is `healthy`, `unhealthy`, `updating`, `failed`, `stopped` or `not-deployed`. In `--json`, the rows are `apps[]`, and `shared` is next to the first App's fields."
        ]
      },
      {
        "heading": "Production or a Preview",
        "body": [
          "On a git branch other than the default branch, `azine status` shows that branch's Preview, with a row for each App. An App that is not in this Preview says so. If the branch has no Preview, azine shows production and says so.",
          "In `--json`, `stage` gives what azine shows: `{kind: production}`, or `{kind: preview, branch, name}`."
        ]
      }
    ],
    positionals: [{ name: "deployId", description: "The deploy to show (default: this Project's)", required: false }],
    flags: [
      { name: "follow", description: "Show progress until the deploy ends" },
      { name: "prod", description: "Show production, on any git branch" },
      { name: "preview", description: "Show the Preview of this git branch, also if it has no App yet. If git gives no branch here, also pass `--branch` (`PREVIEW_NEEDS_BRANCH`)" },
      { name: "branch", value: "<name>", description: "With `--preview`, the branch of the Preview to show, from any branch or from no branch" },
      ...loginFlags,
    ],
    examples: ["azine status", "azine status --prod", "azine status --preview --branch fix-login --json", "azine status <deployId> --follow --json"],
    access: "read-only",
    arm: "reads",
    errors: {
      ...formatErrors,
      ...ownershipErrors,
      ...loginErrors,
      NOT_LINKED: "run azine status <deployId>, or run azine deploy to link this folder",
      PREVIEW_NEEDS_BRANCH: "run azine status again with --preview --branch <name> to name the branch",
      DEPLOY_INTERRUPTED: "run azine deploy. It continues from the state that Azure is in",
    },
  },
  cancel: {
    name: "cancel",
    summary: "Stop a running deploy",
    description: "Stops a running deploy on this machine. Everything that the deploy made in Azure stays, and the next `azine deploy` uses it again.",
    positionals: [{ name: "deployId", description: "The deploy to stop (default: this Project's running deploy)", required: false }],
    flags: [],
    examples: ["azine cancel", "azine cancel <deployId> --json"],
    access: "writes",
    arm: "none",
    errors: {
      ...formatErrors,
      NOT_LINKED: "run azine cancel <deployId>, or run azine cancel in the folder that you deployed from",
    },
  },
} as const satisfies Record<string, CommandDefinition>;

export const choicesCommands = {
  choices: {
    name: "choices",
    summary: "List the choices that a deploy can use",
    description: "Lists the subscriptions, resource groups, Environments or registries that a deploy can use. Use it when the list of choices in `CHOICE_REQUIRED` is too long. It gives only the names that match.",
    positionals: [
      {
        name: "kind",
        description: "What to list",
        required: true,
        choices: ["subscription", "resource-group", "environment", "registry"],
      },
    ],
    flags: [
      { name: "subscription", value: "<id>", description: "The subscription to look in" },
      { name: "resource-group", value: "<name>", description: "The resource group to look in" },
      { name: "search", value: "<text>", description: "List only names that contain this text" },
      ...loginFlags,
    ],
    examples: ["azine choices subscription --json", "azine choices registry --subscription <id> --search shop --json"],
    access: "read-only",
    arm: "reads",
    errors: {
      ...formatErrors,
      ...loginErrors,
      RESOURCE_GROUP_NOT_FOUND: "run azine choices resource-group --json to list the groups, then give one of them with --resource-group",
    },
  },
} as const satisfies Record<string, CommandDefinition>;
