---
name: azine
description: Deploy an app to Azure with the azine CLI, and run it there afterwards (Previews, env, status, destroy). Use when asked to deploy, ship or host an app on Azure, or when a folder holds an azine.json.
metadata:
  azine-version: "0.1.3"
---

# azine

azine deploys the code in a folder to Azure Container Apps. You run the commands; the person decides what costs money or carries a name, and says yes to what changes in Azure. This skill was written for azine 0.1.3.

## 1. Check the version

Run `azine --version --json`. When the shell answers that `azine` isn't found, azine isn't installed: from then on run every azine command through npx, the same words after it (`npx azine --version --json`), and tell the person once that `npm i -g azine` installs it for good.

When its `version` is newer than 0.1.3, install the skill that matches it, then read this skill again from the top:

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

## 4. `CHOICE_REQUIRED`

`details.missing` lists each choice the deploy still needs:

- `flag`: the flag that answers it.
- `options`: what already exists that the deploy can use, at most 20. `total` counts them all; when it is larger, search the whole list with `azine choices <kind> --json --search <text>`. `options` is empty when nothing exists yet, and while a choice in `dependsOn` is still open.
- `newNeedsName: true`: a name that doesn't exist yet makes a new one. Propose a name that fits `nameRules` (its `description` says them in words).
- the `env` choice, with `flags` instead: `details.env.files` lists the app's env files and their keys. Answer with `--env-file <path>` for each file to upload (a later one wins), or `--no-env`. The keys go to production only; `--scope` adds Previews and local development (`references/env.md`).

azine settles some choices on its own, and the person still gets to change them:

- the subscription, when the login sees one: `details.subscription` names it (`--subscription`);
- the region: `details.region`, with its `source` (`--region`);
- the App's name: `package.json`'s name, else the folder's; `details.apps` lists each App with its folder (`--app`).

## 5. Ask the person, or take the recommendation

Ask the person about anything billable or anything that names something (subscription, region, resource group, Environment, registry, App name, a production deploy's Plan). Everything else, take from azine's recommendation in `CHOICE_REQUIRED`.

Ask in one message, with your recommendation for each: an existing option or a name you propose, and the value azine settled on its own. Add the env files to upload, since they send values to Azure: recommend the ones that hold production's values. Run the deploy again with each answer as its flag.

An agent's first deploy makes the App public: anyone with its URL can open it. Say so in the same message; `--access` changes it (`azine deploy --help`).

## 6. Show the Plan, then confirm

The Plan is what a command will create, change and delete in Azure. `CONFIRM_REQUIRED` carries it in `details.plan`. Show it to the person in a few plain lines (what is created, changed or deleted, by name; rows that stay unchanged can go), wait for their yes, then run the same command again with the confirmation its hint names:

- **deploy to production**: `--yes`, and `--confirm-prod` when `details.reason` is `production`. When it is `recreate`, `details.apps` were deleted from Azure outside azine: say so, and confirm only once the person wants them made again.
- **destroy**: `azine destroy --json --confirm <name>`, with the Project's name (with `--app`, the App's name).
- **`azine preview rm`** and **`azine preview prune`**: `--yes`.

A Preview deploy needs no yes from the person: run it again with `--yes`.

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

Previews never get production's values: a Preview deploy names the keys it lacks in a notice, and `references/env.md` says how to give Previews their own.

`ENV_CONFLICT` means a key changed in Azure since azine wrote it: show the person both sides and let them pick (`--env-keep-remote` or `--env-overwrite`). `references/env.md` covers scopes (production, Previews, local development).

## 10. Previews

A Preview is a git branch's own copy of the Apps, at a URL of its own, while production stays as it is. Production must be deployed first.

- `azine deploy --preview --json`: deploy this branch's Preview.
- `azine preview ls --json`: list the Project's Previews.
- `azine preview rm --json`: remove this branch's Preview (section 6).
- `azine preview prune --json`: remove the Previews whose branch is gone from origin (section 6).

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
