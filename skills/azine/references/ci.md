---
title: Deploy from GitHub Actions
description: Deploy production on every push and a preview for every pull request with GitHub Actions, without storing an Azure secret.
---

`azine ci init` sets up GitHub Actions for a project whose code is on GitHub:

- A push to the default branch deploys production.
- Every pull request gets its own [preview](previews.md), which is removed when the pull request closes.

The workflow signs in to Azure with the short-lived token that GitHub issues to each workflow run (OpenID Connect), so you don't store an Azure secret in your repository.

## How it works

1. Run `azine ci init` once. azine shows what it will create, in Azure and in your repository, and you confirm.
2. Commit and push the workflow file together with `azine.json`.

From then on, the workflow runs by itself. When someone opens a pull request, it deploys a preview and posts the preview's link as a comment on the pull request. When the pull request closes, it removes the preview. A merge also pushes to the default branch, so the workflow deploys production.

## Before you start

You need:

- Your project deployed once, with `azine deploy`. The workflow updates a deployment that already exists; it doesn't make the first one.
- A remote on github.com. azine uses `origin`, or the only remote if there is no `origin`.
- The Owner role on your project's resource group and on your previews' resource group. Your previews go in a resource group of their own. If it doesn't exist yet, you also need the right to create resource groups in the subscription.

azine creates a role for the workflow and assigns it. The Contributor role can manage every resource but can't assign roles, so it isn't enough.

If your login lacks a right, `azine ci init` stops with `PERMISSION_DENIED` before it changes anything. The error lists each action that the command needs. Whoever manages your project's resource group and your previews' resource group can give you a role with only those actions, instead of the Owner role.

## Set up GitHub Actions

In your project's folder, run:

```sh
azine ci init
```

azine asks whether to make previews and how people sign in to them. If your company requires a tag that `azine.json` has no value for, azine asks for that too. Then it shows everything it will create and asks you to confirm. Press Esc to go back one question; your other answers stay.

```text azine-names=skip
  Plan
  + Preview group rg-parcel-preview      for every Preview
  + Identity      id-parcel-preview      every Preview's · Container Registry Repository Reader on shopacr
  + CI identity   id-parcel-ci           shop                trusts pushes to main
  + CI identity   id-parcel-ci-preview   rg-parcel-preview   trusts pull requests
  + CI role       azine CI <uuid>   shop, rg-parcel-preview
  …
  + Workflow      .github/workflows/azine.yml
  ? Apply? (y/N)
```

The `Identity` row is the managed identity your previews run as: an identity in Azure whose credentials Azure manages. azine creates this identity and your previews' resource group only when they don't exist yet. The two `CI identity` rows are the identities the workflow signs in as.

If your repository is public, anyone can read your Azure details in `azine.json` and the workflow. To keep them out, run `azine template` before you commit. It [saves them as GitHub secrets](#keep-your-azure-details-out-of-the-workflow).

When `azine ci init` finishes, commit and push `.github/workflows/azine.yml` together with `azine.json`.

> **Good to know:**
>
> - Your first production deploy in a terminal asks whether to set up GitHub Actions in the same step, if your project's folder has a remote on github.com.
> - azine reads your repository's numeric IDs and its default branch from GitHub, for the trust rules below. It uses your GitHub login from `gh`, `GH_TOKEN`, or `GITHUB_TOKEN`, and asks before it uses one of them for the first time on your computer.
> - Your GitHub login must be able to push to the repository. For a clone of someone else's project, make a repository of your own.

## What access the workflow gets

The workflow gets the access a deploy needs. To check every action of the CI role, every role it may grant, and where each applies, see Roles and identities.

- **Two CI identities.** The workflow signs in as one of two managed identities. Azure manages their credentials, so there is no password or key for you to store. The production CI identity trusts only runs on the default branch, and the previews' CI identity trusts only runs for pull requests.
- **Trust rules.** Each identity trusts GitHub's tokens from your repository only. The rules match the numeric IDs of the repository and its owner. Suppose you rename or delete your repository, and someone creates a new one with its old name. The new repository can't sign in as either identity. After you rename your repository, the workflow can't sign in either, until you run `azine ci update`. It updates the trust rules to the new name.
- **A CI role.** azine creates a custom Azure role with the actions a deploy needs. It assigns the role to the production CI identity on your project's resource group, and to the previews' CI identity on your previews' resource group. The role can be assigned only on these two resource groups, so no one can use it to give rights elsewhere in your subscription.
- **Push rights for previews.** The previews' CI identity pushes each preview's image to your Azure Container Registry, and deletes the image when the pull request closes. Your registry may use repository permissions: a registry setting that lets a role apply to some of the registry's repositories instead of all of them. Every registry that azine creates uses them. On such a registry, azine limits the identity's rights to the previews' images.

On a registry without repository permissions, the identity would need the AcrPush and AcrDelete roles, which cover every image in the registry, production's too. So azine doesn't set up previews for pull requests there, unless you accept that a pull request's run could change production's images. To choose what to do, see [`REGISTRY_PUSH_UNSCOPED`](#registry_push_unscoped). To see who could use those rights and how, see Pull request runs.

## What the workflow does

azine writes the workflow to `.github/workflows/azine.yml`. The file pins each action to a commit and pins azine to the release that wrote the file. The workflow's code then changes only when you commit a change to the file. If a different workflow file already exists, azine shows the diff and replaces the file only if you agree.

The workflow runs one command for each event. Before it, the job checks out your repository and installs azine with `azine-action`:

| Event | Command |
| --- | --- |
| A push to the default branch | `azine deploy --prod --confirm-prod --all --yes` |
| A pull request opens, reopens, or gets a push | `azine deploy --preview --branch "$BRANCH" --all --yes` |
| A pull request closes | `azine preview rm --branch "$BRANCH" --yes` |

`azine-action` installs azine on a Linux x64 or arm64 runner and checks the binary against its release's checksums and its attestation:

```yaml
      - uses: cemcevik/azine-action@404c7fd339ab3e334a98c7b6b5940250a71c7df5 # v1.0.3
        with:
          version: "0.1.4"
          client-id: <uuid>
          tenant-id: <uuid>
```

### Pull request comments

On a pull request, azine keeps one comment up to date. While the workflow deploys, the comment shows each app's progress. When the deploy finishes, the comment shows the preview's link, or the run's log if the deploy failed. After you merge, the production deploy adds a row for production to the same comment.

The workflow file gives each job that runs azine the `pull-requests: write` permission that the comment needs. If GitHub refuses the comment, azine prints a notice and the deploy continues.

### Forks and Dependabot

Pull requests from forks and from Dependabot get no preview: the workflow skips them. A fork's run gets no token from GitHub to sign in to Azure with, and GitHub runs a Dependabot pull request as if it came from a fork.

### Copies of your repository

The workflow runs only in the repository that you set up. In a fork or another copy, GitHub skips its jobs, so a copy never deploys to your project. The owner of a copy sets up a workflow of their own: see Deploy a copy of someone else's project.

### Changes made in the Azure portal

When someone changed a setting in the Azure portal, a workflow run keeps Azure's value. If `azine.json` changed that setting too, the value in `azine.json` wins. A workflow run has no terminal to ask you which value to keep.

A workflow run leaves `azine.json` as it is. The next time you deploy production from your computer, azine shows the change again and writes it into the file. Commit the file then. For the rules on your computer, see Deploy changes.

## Keep your Azure details out of the workflow

After `azine template`, neither `azine.json` nor the workflow file says where your project is deployed. The workflow reads that from secrets of your GitHub repository:

| Secret | What it holds |
| --- | --- |
| `AZINE_LOCAL_FILE` | Your `azine.local.json`, the file that says where your project is deployed |
| `AZINE_TENANT_ID` | The ID of your Entra tenant |
| `AZINE_CLIENT_ID` | The client ID of the production CI identity |
| `AZINE_PREVIEW_CLIENT_ID` | The client ID of the previews' CI identity, if you make previews |

None of them is a password or a key. If you set up GitHub Actions before you ran `azine template`, that command saves them and changes the workflow. Otherwise, `azine ci init` saves them. Commit the workflow together with `azine.json`.

### The GitHub login you need

To save secrets, azine needs one of these GitHub logins:

- The login of the GitHub CLI, from `gh auth login`
- A classic personal access token with the `repo` scope
- A fine-grained personal access token with read and write access to **Secrets** on the repository. To [put the details back](#put-the-details-back), add read access to **Contents**

### When azine.local.json changes

When a deploy changes `azine.local.json`, for example because it added an app, azine tells you. Save the file for the workflow again:

```sh
azine ci update
```

Then send the new file to your team. Don't send it earlier, because the command changes the file too.

If a teammate saved a newer file for the workflow, azine asks before it replaces that one. Answer no, because yours may lack an app or a setting. Get the newest file from your teammate, then run the command again.

### What the workflow's logs show

Anyone can read the workflow logs and pull request comments of a public repository. After `azine template`, azine shows `***` there in place of these details:

- IDs, such as those of your subscription and your tenant
- The names of your Azure resources, such as resource groups and the registry
- The address ranges of your virtual networks

To see them when a run fails, run the failed command on your computer.

Some details stay visible:

- **An app's name and URL.** The URL also shows the Azure region.
- **The address of an app's sign-in page.** It holds your tenant ID and a client ID.
- **Tags and naming conventions**, if the log shows them.
- **Logs, comments and commits from before `azine template`.** To leave them behind, publish from a new repository.
- **What other tools print**, such as your build.

### Put the details back

`azine template --undo` puts the details back into `azine.json` and the workflow. Run it twice, because the workflow needs the secrets until its new version is on GitHub:

1. Run `azine template --undo`, then commit and push `azine.json` and the workflow together.
2. Run `azine template --undo` again when both are on your default branch. It deletes the secrets.

## Change the setup

To change the setup, run `azine ci init` again with a flag:

| Flag | Result |
| --- | --- |
| `--previews off` | Sets up production only, without a CI identity for previews |
| `--runner <label>` | Runs the jobs on runners with that label, such as `self-hosted`. The default is `ubuntu-latest` |

azine saves your choices in the `ci` field of `azine.json`. When you run `azine ci init` again, pass only the flags you want to change. If your apps have a sign-in, `azine ci init` also creates app registrations for their previews, separate from production's. For an app that's open only to people you add, or in a tenant that lets nobody approve apps for themselves, the previews' registration needs an administrator's approval, which azine gives if your login is allowed to. To choose who can open the previews, see Choose who can open your previews. To see how their sign-in works, and the risk of each flag that changes it, see Sign-in for each preview.

## Set up from a script

Without a terminal, `azine ci init` asks no questions. Pass `--yes` to confirm the changes, and `--github-login` to name the GitHub login it may use:

```sh
azine ci init --yes --github-login gh
```

`--github-login gh` uses your GitHub login from `gh`, and `--github-login env` uses `GH_TOKEN` or `GITHUB_TOKEN`. Without `--yes`, the command stops with `CONFIRM_REQUIRED` and changes nothing. Without `--github-login`, it stops with `GITHUB_CONSENT_REQUIRED` when it finds a GitHub login that you haven't approved on your computer.

If an app in production is open only to people you add, also say who can open its previews: `--preview-people production` for the same people, or `--preview-people me` for you alone. Without it, the command stops with `CHOICE_REQUIRED`.

## Keep the workflow up to date

When a workflow run stops with `CI_ROLE_OUTDATED`, run this as an Owner of your project's resource group and your previews' resource group, or ask an Owner to run it:

```sh
azine ci update
```

Then commit the workflow file it writes. `azine ci update`:

- Updates the CI role to the actions your version of azine needs
- Pins the workflow to your version of azine
- Creates again any CI identity, trust rule, or role assignment that someone deleted

A workflow run stops with `CI_ROLE_OUTDATED` when the CI role or its assignments don't give what the workflow's version of azine needs, for example after someone deleted an assignment. The run stops before it changes anything.

After `azine ci update` changes the CI role, the next workflow run can wait a few minutes while Azure picks up the change. The run reads the role again for up to five minutes. If the role still lacks an action after that, the run stops with `CI_ROLE_OUTDATED`.

> **Good to know:**
>
> - When the CI role or its assignments are out of date, a production deploy from your computer shows the changes in its plan. If your login has the rights to change the CI role and its assignments, the deploy makes the changes when you confirm. Otherwise, its plan says to run `azine ci update`.
> - After you update azine on your computer, a command such as `azine deploy` may save `azine.json` or your Azure resources in a newer format. The workflow's older version of azine can't read that format. In a terminal, the command offers to update the workflow file to your version of azine too. Commit the workflow file with the command's other changes. Without a terminal, it stops with `CI_VERSION_OLDER` before it writes anything.

## Remove the setup

To remove previews for pull requests and keep production's workflow, run:

```sh
azine ci init --previews off
```

azine removes the previews' CI identity, its trust rule, and its role assignments. It also deletes the app registrations that it created for the previews.

To remove the whole setup, run `azine destroy`. `azine destroy` deletes your whole project in Azure, your apps included. Along with the project, it deletes:

- The CI identities
- Their trust rules
- The CI role
- The CI role's assignments
- The app registrations that azine created

`azine destroy` leaves `.github/workflows/azine.yml` in your repository. Delete the file, commit, and push. Otherwise its runs fail, because they can no longer sign in to Azure.

## Troubleshooting

### `client-id` or `tenant-id` is empty

The job stopped in `azine-action`, before azine ran, because the workflow gave it no ID. Nothing changed in Azure. Choose what fits:

- **The workflow reads the IDs from [secrets of your GitHub repository](#keep-your-azure-details-out-of-the-workflow).** Check in the repository's settings that the secrets are there. If one is missing or empty, run `azine ci update` on a computer that has `azine.local.json`, then run the job again.
- **The workflow holds the IDs itself.** Run `azine ci update`, then commit the workflow file it writes.
- **The run is for a pull request from a fork or from Dependabot.** GitHub doesn't pass your repository's secrets to these runs. The workflow that azine writes [skips them](#forks-and-dependabot).
- **The repository is your own copy of someone else's project.** Run `azine ci init` to set up a workflow of its own.

### `CHOICE_REQUIRED` for a tag

An Azure Policy, a rule that Azure enforces, requires a tag that has no value in `azine.json`. A workflow run and a command without a terminal can't ask for the value, so they stop before they change anything. Run `azine deploy --tag <name>=<value>` on your computer, then commit `azine.json`. In a terminal, `azine deploy`, `azine ci init` and `azine ci update` ask for the value and save it. See Tags your company requires.

### `GITHUB_OIDC_UNAVAILABLE`

The workflow run got no token from GitHub. Check that the job has the `id-token: write` permission and installs azine with `azine-action`.

### `GITHUB_SECRETS_IN_USE`

The repository's secrets belong to a deployed project, and azine can't tell whether that's the project in your folder. Choose what fits:

- **Your folder is a copy of someone else's project.** Make a repository of your own, then run `azine ci init` there.
- **It's the same project.** Get the newest `azine.local.json` from a teammate, then run `azine ci update`.
- **This project should replace the other one.** Run `azine ci init --replace-secrets`. The repository then stops deploying the other one.

### `LOCAL_FILE_OUTDATED`

Your `azine.local.json` is older than the workflow's, or lacks an app that `azine.json` lists. Get the newest file from a teammate, put it beside `azine.json`, then run the command again. If a workflow run stopped, run `azine ci update` on a computer that has the newest file, then run the job again.

If the error says that the workflow's copy may be newer, and nobody has a newer file than yours, run `azine ci update --replace-secrets`. The workflow then loses what only the newer file had, such as a tag.

### `CI_VERSION_OLDER`

A command on your computer would save a format that the workflow's version of azine can't read. Without a terminal, it couldn't ask you whether to update the workflow. To fix it:

1. Run `azine ci update`.
2. Commit the workflow file it writes.
3. Run the command again.

### `CI_ROLE_OUTDATED`

The CI role or one of its assignments is missing, or lacks an action that the workflow's version of azine needs. Run `azine ci update`.

### `REGISTRY_PUSH_UNSCOPED`

Your registry doesn't use repository permissions. With previews for pull requests, the previews' CI identity would get the AcrPush and AcrDelete roles on the whole registry. A pull request's run could then overwrite or delete any image in it, production's too. azine changed nothing. Choose one of these:

- Set up production only, with `azine ci init --previews off`.
- Use a registry with repository permissions. Every registry that azine creates uses them.
- Accept the risk with `azine ci init --accept-registry-wide-push`.

When you accept the risk, azine saves your choice in `azine.json`. A production deploy from your computer can also stop with `REGISTRY_PUSH_UNSCOPED`. It does when its plan changes the CI setup and `azine.json` doesn't hold your choice. To accept the risk, run `azine ci update --accept-registry-wide-push`. To see who could use the AcrPush and AcrDelete roles, see Pull request runs.

### `SUBSCRIPTION_NOT_ACCESSIBLE` on the first run

A workflow run first checks that its CI identity can read your subscription. Azure can take a few minutes to show a new role to the identity. Run the job again in a few minutes. If it still fails, run `azine ci update` as an Owner of your project's resource group and your previews' resource group, or ask an Owner to run it.

## Reference

For every flag of `azine ci init`, see `azine ci init`, and for `azine ci update`, see `azine ci update`. [Error codes](errors.md) lists every code, and JSON output shows what `--json` prints.
