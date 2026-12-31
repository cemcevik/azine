---
title: Concepts
description: Look up the words that azine's screens use, and what each one is in Azure.
---

azine's screens, its `--json` output and these docs use the words below with one meaning each. Look a word up here when you meet it on a screen.

## Project

A project is a group of apps that azine deploys together. It holds one app or several, each in a folder of its own.

Your first deploy asks for the project's name. azine names the project's resources in Azure after it, such as `rg-shop` for the project `shop`. You can't change the project's name later, because Azure can't rename the resources. To make the names follow your company's rules, see Naming conventions.

The first deploy also writes `azine.json` in the project's root folder. Commit it. Your teammates' clones and GitHub Actions then deploy to the same project. `azine.json` records the project's ID, its apps, and where they run. It has the names of your environment variables, never their values. In a [template](#template), another file says where the project runs, and a clone alone doesn't deploy to it. For each field, see the `azine.json` reference.

## Template

A template is a project whose repository doesn't say where it is deployed, so its author can publish it. `azine template` makes a project a template, deployed or not, and `azine.json` then has the field `"template": true`.

The project's Azure details are in `azine.local.json`, beside `azine.json`. These are its ID, its subscription and the names of its resources, for example. Git ignores the file. With it, `azine deploy` updates the project. Without it, `azine deploy` sets up a copy: a new project in your own Azure, with the same apps and settings.

To publish a project, see Publish your repository without your Azure details. To deploy one that someone else published, see Deploy a copy of someone else's project.

## App and job

An app is one part of your project that azine builds and deploys, such as a website or an API. Most apps serve requests at their own URL. Each app runs on one Azure service, its target.

A job is an app that runs a task to the end and then stops, instead of serving requests. It runs on a schedule, or when you start it with `azine job run`. To add one, run `azine job add`. Jobs run on Azure Container Apps.

## Target

A target is the Azure service that your app runs on: Azure Container Apps or Azure Functions. On your first deploy, azine detects what your app is built with and recommends a target. The `Hosted on` line shows the target, and the other target if your app can run there:

```text
  Detected  in ./
  ✓ App        api  / · Hono
  …
  → Hosted on  Azure Functions · Hono   or --target container-apps
```

azine recommends Functions for two kinds of app:

- A folder with its own `host.json` and `package.json`, written for Azure Functions. It runs only on Functions.
- A Hono app that exports its app. It can also run on Container Apps.

azine recommends Container Apps for an Express app, which can also run on Functions. An app of any other kind runs only on Container Apps, so azine recommends Container Apps for it. To choose a Hono or Express app's target yourself, run one of these:

```sh
azine deploy --target container-apps
azine deploy --target functions
```

azine saves the target in `azine.json`, so later deploys use it.

## Plan

The plan is the list of changes that a command makes in Azure. `azine deploy` and `azine destroy` show the plan before they change anything:

```text
  Plan  first deploy of acme-portal → production  · Contoso Platform · West Europe
  + Resource group      rg-acme-portal
  + Resource group      rg-acme-portal-preview  for every Preview
  + Log Analytics       log-acme-portal
  + Container apps env  cae-acme
  …
  + Container app       acme-portal · port 8080
                        env · 3 keys from .env.production

  ? Deploy to production? (Y/n) ▏
```

Each row starts with a mark that says what happens to the resource:

| Mark | What happens |
| --- | --- |
| `+` | created |
| `~` | changed |
| `-` | deleted |
| `=` | kept as it is |

In a terminal, azine asks you to confirm before it creates or deletes a resource. When a plan creates nothing and deletes nothing, azine doesn't ask.

In GitHub Actions or a script, confirm with these flags:

- a deploy: `azine deploy --yes`
- a production deploy: `azine deploy --yes --confirm-prod`
- a destroy: `azine destroy --confirm <project name>`

Without them, the command stops before it changes anything, because nobody is there to answer the question.

### Which resources azine deletes

azine deletes only the resources that it created. A plan row that doesn't end in `borrowed` or `shared` is a resource that azine created for this project. When you destroy the project, azine deletes it.

A row can also end in one of these words:

- **`borrowed`**: the resource existed before azine used it, such as a resource group that your platform team gave you. A resource group is a container in Azure that holds related resources. azine uses a borrowed resource and never deletes it.
- **`shared`**: azine created the resource for another project, and this project uses it too. The last project that uses it deletes it.

To see how azine tells its own resources apart, see Tags and removal.

## Deploy

A deploy is one run of `azine deploy`. azine gives each deploy an ID and keeps its state, such as running, failed or succeeded.

To see the last deploy you started on your computer, and any deploy that's still running, run `azine status`. To see one deploy's steps and its error, run `azine status <deployId>`.

To stop a running deploy, run `azine cancel`. What the deploy already made in Azure stays, and your next `azine deploy` uses it.

## Stage: production and previews

A stage is one copy of your project's apps. Every project has production. Each preview is another stage.

A preview is a copy of your app, built from one git branch, at its own URL. GitHub Actions can also deploy one for each pull request. A preview has its own copy of each app, so production stays as it is while you test a branch. Your project's jobs don't get a preview.

You find a preview's apps in a resource group of their own, separate from production's. A preview of a container app runs in production's Container Apps environment, the secure boundary around production's container apps. To deploy and remove previews, see [Previews](previews.md).

Pull requests from forks and from Dependabot get no preview, because GitHub gives their runs no token to sign in to Azure with. To see what a pull request's run can reach, see Pull request runs.

## Environment

On azine's screens, `Environment` means an Azure Container Apps environment: the secure boundary that Azure puts around a group of container apps and jobs. Production's container apps and their previews run in the same environment. That's why azine never calls a stage an environment.

In a plan, the `Container apps env` row is this environment. A line that starts with `env` alone is about your app's environment variables. For example, `env · 3 keys from .env.production` counts the variables azine read from that file.

## Environment variables

Each environment variable has one or more scopes. A scope says where the variable's value is used:

- `prod`: your production app
- `preview`: all your previews, or one branch's preview
- `development`: your computer. `azine env pull` writes these values to a file such as `.env.local`, which your development server reads.

`azine.json` lists each variable's scopes, never its value. azine keeps production's values in Azure, as secrets on your container app, or as app settings on your function app. To set variables, and to see where azine stores the values of the other scopes, see [Environment variables](env.md).

## Login

A login is one Azure identity that azine signs in as:

- your own account, through the browser
- a service principal: an identity for a script, a build server or a coding agent. It signs in with a secret, a certificate or a token file.
- a managed identity: an identity that Azure gives to a virtual machine or a container app in Azure, with no secret to store
- your sign-in to the Azure CLI (`az`) or the Azure Developer CLI (`azd`)

To sign in and choose the login a command uses, see Sign in to Azure.
