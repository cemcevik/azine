---
title: Previews
description: Deploy a branch to its own URL so you can test it before you merge, then remove it when you're done.
---

A preview is a copy of your app, built from one git branch, at its own URL. Use it to test a change and let others review the change before you merge, while your production app stays as it is.

## Deploy a preview

Deploy production once before your first preview. A preview gets its own apps, in a resource group of its own that is separate from production's. It shares some of what the production deploy creates:

- A preview of a container app runs in production's Azure Container Apps environment, the secure boundary that Azure puts around a group of container apps and jobs. It uses production's Azure Container Registry.
- A preview of a function app on Azure Functions runs in production's region, and joins production's subnet if production uses one.

To deploy a preview, run this on your branch:

```sh
azine deploy --preview
```

azine shows the resources it will create and asks you to confirm. When it finishes, it prints the preview's URL:

```text
  ✓ Deployed the Preview of feature/login in 1m 05s
    parcel   https://parcel-feature-login-hhhh.preview-env.westeurope.azurecontainerapps.io
    Remove   azine preview rm, once feature/login is merged
    Commit   azine.json, so the next deploy, from here or a clone, finds rg-parcel-preview
```

To update the preview after new commits, run `azine deploy --preview` again.

> **Good to know:**
>
> - `azine.json`, the project file that azine writes, names the resource group that holds all your previews. Commit it after your first preview, so your teammates and GitHub Actions deploy their previews into that group.
> - On a branch other than your default branch, `azine deploy` without `--preview` asks in the terminal whether you want a preview or production. Preview is the default answer. Without a terminal, it deploys the preview.
> - A preview's container apps scale to zero when nobody uses them, even if production keeps replicas running.

## Set environment variables

Set your previews' environment variables yourself: a preview deploy doesn't copy production's values. When production has a variable that your previews don't, each preview deploy names the variable and prints the command that sets it. It never reads production's value.

To set a variable for all previews, use `--preview`:

```sh
azine env set DATABASE_URL --preview
```

azine asks for the value and hides what you type. To set the variable for one branch only, add the branch name:

```sh
azine env set DATABASE_URL --preview feature/login
```

A branch's value wins over the value for all previews.

A variable that holds another app's address needs no preview value: in each preview, azine sets it to the address of that preview's own app. If that app isn't in the preview yet, the deploy says so and prints the command that deploys it.

For how variables work across production, previews, and local development, see [Environment variables](env.md#set-a-value-for-previews-or-local-development).

## See your previews

To see every preview of your project, run `azine preview ls`:

```text
$ azine preview ls
  project · 2 Previews · resource group rg-project-preview

  feature/login   api   https://api-feature-login-hhhh.duo-env.westeurope.azurecontainerapps.io   deployed 4 min ago
                  web   https://web-feature-login-hhhh.duo-env.westeurope.azurecontainerapps.io   deployed 4 min ago
  …
```

The list includes previews deployed from other computers and from GitHub Actions.

On a branch, `azine status` shows that branch's preview, or production if the branch has no preview. To see production, run `azine status --prod`.

## Remove a preview

When you no longer need a preview, remove it:

```sh
azine preview rm
```

azine shows what it will delete and asks you to confirm. It deletes:

- the preview's apps
- their images
- the environment variable values set for this preview's branch only, if there are any

Production and your other previews stay.

To remove a preview by its branch's name, for example after you deleted the branch on your computer, run:

```sh
azine preview rm --branch feature/login
```

With `--branch`, azine deletes without asking, so that a workflow can run the command. When a pull request closes, azine's GitHub Actions workflow runs this command to remove its preview. It works even if the branch is already deleted. Production and your other previews stay.

To remove the previews whose branch is gone from `origin`, run `azine preview prune`:

```text
$ azine preview prune
  ✓ Branches on origin  2 · from git ls-remote
  ? Remove these Previews?  their branch is gone from origin
  ❯ ● feature/login   parcel   deployed 5 min ago
```

Every preview in the list is selected by default. azine removes the ones you leave selected.

## Get a preview for every pull request

When you set up GitHub Actions with `azine ci init`, it asks whether pull requests get previews. With previews turned on, the workflow gives each pull request its own preview:

- Each push to the pull request updates its preview.
- A comment on the pull request links to the preview.
- Closing the pull request removes the preview.

To set up the workflow, see [Deploy from GitHub Actions](ci.md). Pull requests from forks and from Dependabot get no preview; [Forks and Dependabot](ci.md#forks-and-dependabot) explains why.

A pull request's run can push and delete only the previews' images. azine limits the run's rights to those images with your registry's repository permissions: an Azure Container Registry setting that lets a role apply to some of the registry's repositories instead of all of them. Every registry that azine creates uses repository permissions.

There is one exception: a registry you bring without repository permissions. On such a registry, `azine ci init` sets up previews for pull requests only when you run `azine ci init --accept-registry-wide-push`. With that flag, a pull request's run can push and delete any image in the registry, production's too. To see everything a pull request's run can reach, and who could use these rights, see What a pull request's run can reach.

## How a preview differs from production

A preview deploys your apps but not your jobs. In a function app's preview, timer functions are turned off; its other functions stay on.

### When someone changes a preview in Azure

Someone may change a preview's app in the Azure portal, for example its CPU and memory. For a setting that `azine.json` holds, the next preview deploy doesn't ask you about the change and leaves `azine.json` as it is:

- If only Azure changed a setting, the preview keeps Azure's value.
- If both `azine.json` and Azure changed a setting, the preview gets the value in `azine.json`.

A production deploy from your computer handles these changes differently: it writes Azure's value into `azine.json`, and asks you when both sides changed. For the rules of every deploy, see Changes made in Azure.

### Who can open a preview

If your app has a Microsoft Entra sign-in in production, its previews have the same kind of sign-in. If your app is public in production, its previews are public too, unless you choose otherwise. To choose who can open your previews, see the previews section of access control. The previews of an app that's open only to people you add also need an administrator's approval before people can sign in. If your tenant lets nobody approve apps for themselves, all previews with a sign-in need it.

## Reference

For every flag, the `--json` output, and the error codes, see `azine preview` and `azine deploy`.
