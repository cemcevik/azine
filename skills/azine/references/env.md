---
title: Environment variables
description: Keep your app's environment variables in Azure, with their own values for production, previews, and local development.
---

azine keeps your app's environment variables in Azure. `azine.json`, which you commit, lists only their names. Each variable can have its own value for production, for your previews, and for your computer.

## Upload your `.env` files

Your first `azine deploy` asks which of your `.env` files to upload. No file is selected by default. It offers these, if they exist:

- `.env`
- `.env.production`
- `.env.local`
- `.env.production.local`

If two files set the same variable, the file lower in the list wins.

Later deploys don't change your variables. Instead, each production deploy lists the variables that these files have and Azure doesn't:

- `.env`
- `.env.production`
- `.env.production.local`
- `.env.example`, `.env.sample`, and `.env.template`

To upload them, run:

```sh
azine env push
```

azine shows what differs between your files and Azure, and asks which variables to upload.

> **Good to know:** `azine env push` deletes a variable only when you ask it to. It lists the variables that azine wrote and your files no longer have; select one to delete it.

## Give a copy its variables

When you deploy a copy of someone else's project, its `azine.json` names the variables each app needs, but never their values. If your `.env` files don't have them all, `azine deploy` asks for the rest in one list, before it creates anything:

```text
  ? This Project needs 4 values:
  ❯ web     STRIPE_KEY    › ▏
            DATABASE_URL  ›
    api     DATABASE_URL  ›
    worker  DATABASE_URL  ›
```

What you type or paste stays hidden. If another app needs a variable that you already gave a value, the list offers that value, and you press Enter to use it. To skip a variable, press Enter on an empty row. At its end, the deploy lists the variables you skipped, with the command that sets them. azine asks only when a deploy creates the app in production. Every later deploy lists the variables that still have no value. Deploys of previews and deploys from GitHub Actions do this too.

In a script, put the values in an env file, or skip a variable with `--skip-env <app>:<KEY>`. Without either, the deploy stops with `CHOICE_REQUIRED` and lists what is missing.

## Set a variable

To add a variable or change its value, run:

```sh
azine env set FRESH
```

azine asks for the value and hides what you type. The change applies to your running app immediately, without a deploy:

```text
  ✓ 1 key changed in shop · new revision shop--3
      + FRESH
    Anything your build reads takes effect at the next deploy.
```

Variables that your build reads, such as `NEXT_PUBLIC_` variables in Next.js, are built into your app's code. They change only at your next `azine deploy`.

To delete a variable, run:

```sh
azine env rm OLD_FLAG
```

> **Good to know:** azine refuses a value passed as an argument (`azine env set API_KEY=secret`), because it would stay in your shell history and the process list.

## Point a variable at another app

If one of your apps calls another, a variable can hold the other app's address:

```sh
azine env set API_URL --address-of api --app web
```

azine works out the address on every deploy. In production it's the address of production's `api`, and in each preview it's the address of that preview's own `api`. The address isn't a secret, so azine stores it as a plain environment variable. `azine env push` and `azine env pull` leave the variable alone, so your `.env` file can keep its local address.

To give the variable a value of its own again, run `azine env set API_URL --app web`. For an example, see Call one app from another.

## View your variables

To see your variables without their values, run `azine env list`. Each variable's line names the login that last wrote the variable through azine. If someone changed the variable in Azure since then, the line says so instead. For a variable that holds another app's address, the line names that app: `api's address`.

To view and change the variables in one place, run:

```sh
azine env edit
```

azine opens an editor in your terminal:

```text
  ? Env in Azure  shop · values shown
  ❯   KEEP     from-portal  changed in Azure
      CHANGED  value-one    written by azine-screen-person <ago>
      GONE     bye-value    written by azine-screen-person <ago>
      PLAIN    plain-value
      OTHER    other-value
    0 to add · 0 changed · 0 deleted
      ↑↓ move · v hide values · a add · e edit · d delete · ⏎ apply · esc cancel · ctrl+c cancel
```

## Set a value for previews or local development

A variable can have a different value for production, for your previews, and for your computer. azine calls these places scopes, and each scope has a flag:

| Scope | Flag | Used by |
| --- | --- | --- |
| `prod` | `--prod` | Your production app |
| `preview` | `--preview` | All your previews |
| `preview`, for one branch | `--preview <branch>` | That branch's preview |
| `development` | `--development` | Your computer, through `azine env pull` |

When you add a variable, azine asks which scopes it's for. It asks only once your project has a place to store `preview` and `development` values (see [Where the values are stored](#where-the-values-are-stored)). Until then, a new variable goes to production, and azine says so. If you leave a variable with no scope selected, azine leaves it out: it writes nothing for that variable, and a value that's already in Azure stays as it is.

To work with one scope's value, add its flag to one of these commands:

- `azine env set`
- `azine env rm`
- `azine env list`
- `azine env edit`

For example, to give one branch's preview its own database:

```sh
azine env set DATABASE_URL --preview feature/login
```

A branch's value wins over the value for all previews.

### Which values your previews get

A preview only gets the variables that have a `preview` value. A deploy never copies production's values to a preview. If production has a variable that your previews don't, every preview deploy warns you and prints the command that sets it. If your project is a [template](concepts.md#template), a preview deploy also lists the preview variables that `azine.json` names and that have no value yet.

One command does copy production's values: `azine ci init`, when you turn on previews for pull requests. It asks which of production's variables your previews should start with. All of them are selected by default. It copies the values you leave selected, and only those.

## Pull variables for local development

To write the `development` values to a local `.env` file, run this in your app's folder:

```sh
azine env pull
```

By default, azine writes to `.env.local` for a Next.js or Vite app, because their development servers read that file. For any other app, it writes to `.env`. To choose the file yourself, use `--env-file <path>`.

To pull another scope's values instead, add `--prod`, `--preview`, or `--preview <branch>`.

If the file already exists, azine asks whether to update it or to save to a new file. An update changes only the variables you pull.

In a Git repository, azine writes only to a file that Git ignores, so no value goes into Git. If Git doesn't ignore the file, azine offers to add it to `.gitignore`.

## Resolve a conflict

A variable conflicts when your files set one value and Azure holds another that azine didn't write. That happens when someone changed or created the variable in Azure, for example in the Azure portal.

`azine env push` marks each conflict with `!` and names the login that last wrote the variable. Select the variable to use your file's value; leave it unselected to keep Azure's.

## Use `azine env` in scripts and GitHub Actions

In a script, pass each answer as a flag. Without a terminal, azine can't ask you.

To choose the files for the first deploy, pass each one with `--env-file`:

```sh
azine deploy --env-file .env --env-file .env.production
```

If several of your apps use the folder that the file is in, name each app that gets the file with `--app`:

```sh
azine deploy --app admin --app ops --env-file .env
```

Without `--app`, azine stops before it changes anything, so no app gets another app's secrets.

To deploy without uploading any variables, use `azine deploy --no-env`.

To push, pass the files with `--env-file` and upload every difference with `--all`:

```sh
azine env push --env-file .env.production --all
```

To upload only some variables, use `--keys` instead of `--all`. To delete the variables that azine wrote and your files no longer have, add `--prune-env`.

When a push finds a conflict, it stops with [`ENV_CONFLICT`](#env_conflict) before it writes anything.

To set a variable, pipe `KEY=VALUE` lines to `azine env set`, and choose its scopes with `--scope`:

```sh
printf 'API_URL=%s\n' "$API_URL" | azine env set --scope prod,preview,development
```

Without `--scope`, a new variable gets `prod` only.

`--scope` is for new variables. If a variable already has other scopes, azine changes nothing and says where it applies. To give one scope its own value, name that scope instead. This sets the development value and leaves production's as it is:

```sh
printf 'API_URL=%s\n' "$API_URL" | azine env set --development
```

To pull, select variables with `--keys` or `--all`. One of them is required:

```sh
azine env pull --prod --all
```

If the file already exists, add `--update`. Only the variables you pull change.

When you turn on previews with `azine ci init` in a script, azine can't ask which variables to copy, so it copies all of production's variables to your previews. Its output lists them, with the command that deletes one from your previews: `azine env rm <KEY> --preview`.

`azine env edit` needs a terminal.

## Choose the app in a project with several apps

An `azine env` command works on the app whose folder you run it in. From another folder, pass `--app <name>`.

At the project's root without `--app`, azine asks which app you mean.

## Where the values are stored

| Scope | Stored as |
| --- | --- |
| `prod`, on Azure Container Apps | Secrets on your production Container App |
| `prod`, on Azure Functions | App settings on your production Function App |
| `preview`, `development` | Secrets on a Container Apps job named `azine-env-<project>` in the resource group that holds your previews |

azine uses this job only as a place to store the values: it has no schedule and azine never starts it. Each project has a job of its own. azine creates the job:

- on your first preview deploy
- on an app's first deploy, when you give a variable from its `.env` files the `preview` or `development` scope
- when `azine ci init` copies production values to your previews

Beside the values, azine keeps a record of each value it wrote: a hash of the value, when azine wrote it, and the login that wrote it. That record is how azine tells its own writes from changes made in Azure, such as in the Azure portal.

## Troubleshooting

### `ENV_CONFLICT`

A push without a terminal found a conflict and wrote nothing. Run it again with one of these flags:

| Flag | Result |
| --- | --- |
| `--env-overwrite` | Uses the value from your `.env` files |
| `--env-keep-remote` | Keeps the value in Azure |

Each flag applies to every conflict. To apply it to some variables only, list them, separated by commas: `--env-overwrite=STRIPE_KEY,DATABASE_URL`.

### `ENV_FILE_EXISTS`

`azine env pull` ran without a terminal, and the file it would write already exists. It wrote nothing. To update only the variables you pull in that file, add `--update`. To write a new file, name it with `--env-file`.

### `ENV_FILE_NOT_IGNORED`

Git doesn't ignore the file that `azine env pull` would write, so the values in it could be committed. azine wrote nothing. Add the file to `.gitignore`, then run the command again.

### `APP_REQUIRED`

Your project has several apps and the command didn't say which one. Run the command in the app's folder, or pass `--app <name>`.

### `NOT_DEPLOYED`

azine has no place to store `preview` and `development` values yet, because the job that holds them doesn't exist. Create it with a preview deploy (`azine deploy --preview`), then run the command again. To pull production's values in the meantime, use `azine env pull --prod`.

The same code means that the branch you named with `--preview <branch>` has no preview and no values of its own. Check the branch's name with `azine preview ls`.

## Reference

For every flag, the `--json` output, and the error codes, see `azine env` and its subcommands:

- `azine env push`
- `azine env set`
- `azine env rm`
- `azine env list`
- `azine env edit`
- `azine env pull`
