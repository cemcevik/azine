---
name: azine
description: Deploy an app to Azure with the azine CLI, and run it there afterwards (Previews, env, status, destroy). Use when asked to deploy, ship or host an app on Azure, or when a folder holds an azine.json.
metadata:
  azine-version: "0.1.4"
---

# azine

azine deploys the code in a folder to Azure Container Apps or Azure Functions. You run the commands; the person decides what costs money or carries a name, and says yes to what changes in Azure. This skill was written for azine 0.1.4.

## 1. Check the version

Run `azine --version --json`. When the shell answers that `azine` isn't found, azine isn't installed: from then on run every azine command through npx, the same words after it (`npx azine --version --json`), and tell the person once that `npm i -g azine` installs it for good.

When its `version` is newer than 0.1.4, install the skill that matches it, then read this skill again from the top:

```sh
azine skill install --json
```

When its `written` list is empty, `npx skills` manages the skill in this project: run `npx skills update azine` instead, then read this skill again. Do this once: if the skill is still older than azine, go on with it.

## 2. `--json` on every command

Add `--json` to every azine command you run. azine then never prompts, and stdout holds one JSON object: the result, or on failure

```json
{"error": {"code": "…", "message": "…", "hint": "…", "retryable": false, "details": {}}}
```

Act on `code`, follow `hint`, and read `details`, which names what the hint refers to. An error with `retryable: true` passes on its own: run the same command again. `references/errors.md` lists every code with its hints.

`notices[]`, in a result or in an error's `details`, says what azine decided on its own or offers next: pass each one on to the person in a line.

Each retry repeats every flag of the run before it, plus the new ones.

## 3. The first deploy

In the app's folder:

```sh
azine deploy --json
```

azine works out what the app is and how to build it, so the folder needs no Dockerfile. A first deploy is always production. It has choices to make, so it stops before writing anything and says which. Loop until the deploy succeeds:

- `CHOICE_REQUIRED`: section 4.
- `CONFIRM_REQUIRED`: section 6.
- `AUTH_REQUIRED`: section 7.
- Any other code: its `hint`.

On success, give the person the App's URL from the result. The deploy wrote `azine.json` (the Project: its Apps and where they run); it belongs in the repository, so offer to commit it. A later deploy reads its choices from there, and needs only the Plan's yes.

A Template is a Project whose repository doesn't say where it is deployed: its `azine.json` has `"template": true`, and `azine.local.json`, which git ignores, says where. In a clone without that file, a deploy sets up a new copy in the person's own Azure, and the error's `details` have `copy: true`. Before you answer its choices, ask the person which they want:

- a copy of their own: go on as with any first deploy. `azine.json` already names the Apps and their settings.
- the original: stop, and ask them to get `azine.local.json` from a teammate and put it beside `azine.json`.

After a deploy of a Template, commit what changed in `azine.json`, and never `azine.local.json`: tell the person to keep that file somewhere safe. `LOCAL_FILE_MISSING` with `details.restorable: true` means the file is gone and azine kept a copy: `azine template --restore --json` brings it back. When `details.projects` lists more than one, or there is a `details.mainCheckout`, ask the person which Project they want here, and add `--project-id <projectId>`. `--new-copy` makes a second site, so use it only when the person asks for one.

When a command says that `azine.local.json` changed, tell the person to send the new file to their team, after `azine ci update` if GitHub Actions deploys the Project. `GITHUB_SECRETS_IN_USE` and `LOCAL_FILE_OUTDATED` from `ci init`, `ci update` or `template` mean that the secrets there may be another Project's, or newer than this file: follow the `hint`, and pass `--replace-secrets` only after the person confirms what the `hint` asks.

## 4. `CHOICE_REQUIRED`

`details.missing` lists each choice the deploy still needs:

- `flag`: the flag that answers it.
- `options`: what already exists that the deploy can use, at most 20. `total` counts them all; when it is larger, search the whole list with `azine choices <kind> --json --search <text>`. `options` is empty when nothing exists yet, and while a choice in `dependsOn` is still open.
- `newNeedsName: true`: a name that doesn't exist yet makes a new one. Propose `suggested`, azine's own name for it; it already has a hash when the plain name is taken. Another name must fit `nameRules` (its `description` says them in words).
- `choice: "tag"`: a tag that the person's organisation requires with an Azure Policy. `name` is the tag and `allowed` its values when the policy limits them. Ask the person for the value, then pass `--tag <name>=<value>`. When Previews need another value than production, add `--preview-tag <name>=<value>`; when `flag` is `--preview-tag`, only Previews lack one. Tags can come in a second round, after the subscription and the resource group are settled.
- `choice: "preview-people"`: section 10.
- the `env` choice, with `flags` instead: `details.env.files` lists the app's env files and their keys. Answer with `--env-file <path>` for each file to upload (a later one wins), or `--no-env`. Where several Apps have the file's folder, name each App that gets it with `--app`. The keys go to production only; `--scope` adds Previews and local development (`references/env.md`).

- `choice: "env-value"`: an env key (`key`) of an App (`app`) that a Template's `azine.json` names, without a value. `files` lists the env files in the folder that have one. Ask the person to write the values into an env file in the App's folder themselves, so no value passes through this chat, then pass `--env-file <path>`. For a key they want to leave out, pass `--skip-env <app>:<KEY>`. A value never goes in a flag, and a value of one App is never used for another unless the person says so.

azine settles some choices on its own, and the person still gets to change them:

- the subscription, when the login sees one: `details.subscription` names it (`--subscription`);
- the region: `details.region`, with its `source` (`--region`);
- a new Project's name, which the new resources are named after: `details.project` (`--project-name`). It cannot change later;
- the App's name: `package.json`'s name, else the folder's; `details.apps` lists each App with its folder (`--name`, for a first deploy of one App).

## 5. Ask the person, or take the recommendation

Ask the person about anything billable or anything that names something (subscription, region, resource group, Environment, registry, Project name, App name, a production deploy's Plan), about each required tag's value, and about who may open the Previews (section 10). Everything else, take from azine's recommendation in `CHOICE_REQUIRED`.

The Project's name goes into the name of nearly every resource and can't change after the first deploy, so ask about it even though azine settles it. A tag's value is the organisation's own (a cost center, an owner): never make one up. azine saves both in `azine.json`, so ask once.

A person whose organisation has naming rules can set them before the first deploy with `azine defaults set`, or take another Project's with `azine defaults import <its azine.json>`; `azine defaults --json` lists them. Only new Projects follow them.

Ask in one message, with your recommendation for each: an existing option or a name you propose, and the value azine settled on its own. Add the env files to upload, since they send values to Azure: recommend the ones that hold production's values. Run the deploy again with each answer as its flag.

An agent's first deploy makes the App public: anyone with its URL can open it. Say so in the same message; `--access` changes it (`azine deploy --help`). For an App that only the Project's other Apps on Container Apps call, such as an API behind a site, use `--access internal`: it has no public address, `url` is null, and the other Apps call it at `internalUrl` from their servers, never from a browser.

An App with `--access people` needs an administrator's approval before the people you add can sign in. So does one with `--access tenant` in a tenant that lets nobody approve apps for themselves. azine gives it when the login is allowed to. Otherwise the deploy succeeds with notice `sign-in-approval-needed`: tell the person who can't sign in yet (`access` `people`: the people added to the App; `tenant`: everyone in the tenant), and give them its `link` and `command` for an administrator. Every deploy returns it again until the approval is there. Don't run `command` yourself. `ci init`, `ci update` and a deploy that adds an App can return the same notice for the Previews.

## 6. Show the Plan, then confirm

The Plan is what a command will create, change and delete in Azure. `CONFIRM_REQUIRED` carries it in `details.plan`. Show it to the person in a few plain lines (what is created, changed or deleted, by name; rows that stay unchanged can go), wait for their yes, then run the same command again with the confirmation its hint names:

- **deploy to production**: `--yes`, and `--confirm-prod` when `details.reason` is `production`. When it is `recreate`, `details.apps` were deleted from Azure outside azine: say so, and confirm only once the person wants them made again.
- **destroy**: `azine destroy --json --confirm <name>`, with the Project's name (with `--app`, the App's name).
- **`azine preview rm`** and **`azine preview prune`**: `--yes`.

A first deploy's `details.notices` can hold `repository-public`: the GitHub repository is public, and `azine.json` would show anyone where the Project runs. Ask the person whether to keep those Azure details out of it, before their yes to the Plan. If they want that, run `azine template --json --yes` first, then the deploy again: the details go to `azine.local.json`, which git ignores, and the person keeps that file somewhere safe. `visibility-unknown` means GitHub didn't say whether the repository is public: ask the person, and do the same when it is. `ci init` and `ci update` give `repository-public` too.

A Preview deploy needs no yes from the person: run it again with `--yes`.

Azure can still refuse a resource during the deploy, over an organisation's policy:

- `TAG_REQUIRED`: ask the person for the value of each tag in `details.tags` (`allowed` lists what the policy takes, `value` is the one Azure refused), and run the deploy again with each tag's `flag`. It carries on from what it made.
- `POLICY_DENIED`: no tag helps. Show the person `details.policies`, or the message when that is empty: the policy's owner has to grant an exemption, or the deploy goes to another subscription or resource group.

The confirmation flags belong to the person's yes: add `--yes`, `--confirm-prod` or `--confirm` once they have agreed to the Plan you showed them.

## 7. `AUTH_REQUIRED`

Run `azine login --json`. It opens the browser; tell the person to sign in there, and it returns once they have. Where no browser can open (an SSH session, a container), run `azine login --device-code --json` and give the person the code and the address it shows. Then run the failed command again.

`MFA_REQUIRED` needs the person at a terminal: ask them to run `azine login` there.

## 8. A deploy that keeps running

A slow deploy (one that makes a new Environment takes minutes) returns with `status: running` while it goes on in the background, naming its deploy ID. Poll it every 30 seconds or so, and tell the person how it is going:

```sh
azine status <deployId> --json
```

Its `state` ends `succeeded` (the URL in `result.url`) or `failed`, with the error and what to run next; `steps[]` says how far it got. `azine status --json` alone shows the App's URL, the last deploy or destroy of the production or Preview it shows (`stage`) and any deploy in flight. One deploy of a Project runs at a time: `DEPLOY_IN_PROGRESS` means another is running.

A destroy can return while Azure still deletes the resource group (`deleting` in its result). Poll `azine status --json` until its last operation's state is `succeeded` before telling the person it is gone.

When the person no longer wants a running deploy, stop it with `azine cancel <deployId> --json`. What it already made in Azure stays, and the next deploy reuses it.

## 9. Env

An App's env values live in Azure, never in a command's arguments, where shell history and logs would keep them:

- **from env files**: a first deploy uploads the files `--env-file` names. After that, `azine env push --json --env-file <path> --all` (or `--keys <keys>`) pushes the differences, without a deploy.
- **a value you already hold**: `azine env set --json` reads `KEY=VALUE` lines on stdin; pipe them in from a file or a variable.
- **a secret the person types**: ask them to run `azine env edit` at their own terminal, so the value never passes through you.

A deploy never copies production's values to a Preview: it names the keys the Previews lack in a notice, and `references/env.md` says how to give them their own. `azine ci init` does copy them when it turns Previews on, so ask first (section 10).

`ENV_CONFLICT` means a key changed in Azure since azine wrote it: show the person both sides and let them pick (`--env-keep-remote` or `--env-overwrite`). `references/env.md` covers scopes (production, Previews, local development).

## 10. Previews

A Preview is a git branch's own copy of the Apps, at a URL of its own, while production stays as it is. Production must be deployed first.

- `azine deploy --preview --json`: deploy this branch's Preview.
- `azine preview ls --json`: list the Project's Previews.
- `azine preview rm --json`: remove this branch's Preview (section 6).
- `azine preview prune --json`: remove the Previews whose branch is gone from origin (section 6).

Pull requests get Previews of their own once `azine ci init` has set up GitHub Actions (`references/ci.md`). Previews then start with a copy of production's env values, secrets included, and a pull request's code can read them. Without a terminal, `ci init` copies every production key that has no Preview value yet; at a terminal, the person ticks which. Ask the person before you run it whether they want that:

- Yes: the `previews-env` notice names the keys copied. `azine env rm <KEY> --preview` takes one off the Previews and leaves production's.
- No Previews for pull requests: `azine ci init --previews off` sets up production alone and copies nothing. `azine ci update --previews pull-request` turns Previews on later, and copies the same way.

With Previews on, also ask who may open them:

- An App open to `people` in production: the same people as production, copied once (`--preview-people production`), or this login alone for now (`--preview-people me`). Without the flag the command stops with `CHOICE_REQUIRED` and `choice: "preview-people"`, its `apps` naming them. A production deploy that adds such an App later stops the same way and takes the same flag.
- An App that is public in production: its Previews are public too, unless the person wants `--preview-access tenant` or `--preview-access people`.
- A tag the organisation requires that `azine.json` has no value for: the command stops with `CHOICE_REQUIRED` and `choice: "tag"`, naming every one. It takes no tag flags: ask the person for the values, run `azine deploy` with each `flag`, then run the command again. At a terminal it asks the person itself.

Previews sign in with app registrations of their own. Leave `--preview-registration shared` to the person: with it, a pull request's Preview can receive sign-ins meant for production.

`references/previews.md` has the rest.

## 11. Flags

This skill names the flows; each command's flags, examples and error codes are in `azine <command> --help`. Search it for a flag you haven't used before you add it: `deploy`'s help is long.

## 12. Telemetry

azine sends anonymous usage data; the first run says so in one line on stderr, which you can leave out of what you tell the person. When they ask what is sent, or want it off, `references/telemetry.md` answers: `azine telemetry off` turns it off on their machine, and `azine telemetry status --show --json` shows the last event sent.

## References

- `references/concepts.md`: Look up the words that azine's screens use, and what each one is in Azure.
- `references/errors.md`: Each error code that azine returns, with its hint, and whether the same command can work when you run it again.
- `references/previews.md`: Deploy a branch to its own URL so you can test it before you merge, then remove it when you're done.
- `references/env.md`: Keep your app's environment variables in Azure, with their own values for production, previews, and local development.
- `references/ci.md`: Deploy production on every push and a preview for every pull request with GitHub Actions, without storing an Azure secret.
- `references/telemetry.md`: See what azine's anonymous usage data holds and what the server keeps of it, and turn telemetry off.
