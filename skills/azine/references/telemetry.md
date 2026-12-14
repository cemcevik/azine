---
title: What azine sends, and how to turn it off
description: See what azine's anonymous usage data holds and what the server keeps of it, and turn telemetry off.
---

Each azine command sends one anonymous event when it ends: which command ran, whether it failed, how long it took. The event holds nothing that names you, your project or your code. To turn telemetry off on your computer, run:

```sh
azine telemetry off
```

Telemetry is on by default. Before azine sends the first event from your computer, it prints this notice on stderr. It never prints the notice on stdout, so `--json` output stays valid:

```text azine-names=skip
azine sends anonymous usage data (commands, error codes, timings), stripped of personal and secret data, to help improve it. Turn it off with azine telemetry off. Details: azine.dev/telemetry
```

> **Good to know:** The `azine telemetry` commands send no event.

## What an event holds

Each field of an event is one of these:

- `true` or `false`
- a whole number with a limit
- a value from a fixed list
- azine's version, such as `0.1.0`

No field takes free text, so a name, a path or a secret can't get into an event. azine builds the event with a schema that lists every field and value. Before it sends an event, azine checks it against that schema, and sends nothing if the check fails.

Every event holds these fields:

| Field | What it says |
| --- | --- |
| `command` | The command's name, such as `deploy` or `env push` |
| `flags` | The names of the options you gave, such as `json` or `env-file`. Never their values: `env-file` is sent, the file's path isn't |
| `errorCode` | The error code, if the command failed |
| `durationMs` | How long the command ran |
| `version`, `os`, `cpu` | azine's version, the operating system and the CPU type |
| `caller` | Who ran the command: `terminal` for a person, `agent:<name>` for a coding agent, `github-actions`, `ci:<name>` for another build service, or `unknown`. Each `<name>` comes from a fixed list |
| `launchedBy` | How azine started: `npx`, `npm`, `action` (azine's GitHub Action) or `binary` |

A deploy also sends what it deployed and how:

| Field | What it says |
| --- | --- |
| `firstDeploy` | Whether the project had no `azine.json` yet |
| `stage` | `production` or `preview` |
| `appCount`, `frameworks`, `targets` | How many apps, their frameworks, and whether they run on Azure Container Apps or Azure Functions |
| `build` | Whether the images were built on your computer or in Azure |
| `privateNetwork` | Whether the apps are in a virtual network, or reached through a private endpoint: a private address for a service inside your virtual network |
| `region` | The Azure region, if it is on azine's list of regions; `other` if it isn't |
| `loginKind` | How the deploy signed in to Azure, such as `browser` or `service-principal` |
| `phaseSeconds` | How long the build, the push and the deploy took |

Some commands add more:

| Field | Sent by | What it says |
| --- | --- | --- |
| `missedChoice` | A command that failed with `CHOICE_REQUIRED` | Which choices it needed, such as `subscription` or `registry` |
| `azineJsonVersion`, `tagGeneration` | A command that read `azine.json` or azine's tags | Which format versions it read, so azine knows when an old format is no longer used |
| `created`, `removed` | `azine deploy`, `azine destroy`, `azine preview rm`, `azine preview prune` | How many resources of each kind it created or deleted, such as resource groups or container apps |

An internal error is a bug in azine. Its event holds only the error code and the version: `{"errorCode": "INTERNAL_ERROR", "version": "0.1.0"}`.

## What azine never sends

- Names of your apps, projects, resource groups, registries, subscriptions, tenants or branches
- IDs of subscriptions, tenants, resources or projects
- Environment variables, their names or their values
- Paths, file names, your git remote, or anything else from your code
- Option values and arguments
- Messages, hints, error details and stack traces

azine stores no ID on your computer. In `~/.azine/machine.json` it keeps two telemetry settings: whether you turned telemetry off, and whether it showed the notice. azine sends neither setting, and no field of an event comes from them. It also keeps the last event it sent, for `azine telemetry status --show`, and doesn't send that copy.

Reinstalling azine leaves `~/.azine` in place, with your settings in it. In a container, such as a dev container, `~/.azine` is inside the container. A new container started from the same image has no `~/.azine`, so azine shows the notice again, and a setting from `azine telemetry off` is gone. To keep the folder across containers, set `AZINE_CONFIG_DIR` to a folder that outlives the container, such as a mounted volume. azine then keeps its settings, logins and logs there.

## Turn telemetry off

Each of these settings turns telemetry off. A setting that turns it off always wins: no other setting turns it back on.

| Where | How | Turns telemetry off for |
| --- | --- | --- |
| Your computer | `azine telemetry off`. To turn it back on, run `azine telemetry on` | Every command you run on this computer, in every project |
| A project | `"telemetry": false` in its `azine.json` | Everyone who runs azine in the project, including its GitHub Actions workflow |
| A shell or a workflow | `AZINE_TELEMETRY=0` | Every command that runs with the variable set |
| Every tool that reads `DO_NOT_TRACK` | `DO_NOT_TRACK=1` | azine and every other tool that reads `DO_NOT_TRACK` |

When telemetry is off on your computer, a project's first deploy writes `"telemetry": false` into its new `azine.json`. Commit the file, and everyone who clones the project gets the setting. In a project that already has an `azine.json`, add `"telemetry": false` to that file yourself, and commit the file.

### In GitHub Actions

In GitHub Actions, turn telemetry off in `azine.json` or in the workflow, not with `azine telemetry off`. That command saves the setting on the runner. Each GitHub-hosted runner is a new virtual machine, so the setting is gone on the next run. To check how GitHub runs its runners, see [GitHub-hosted runners](https://docs.github.com/en/actions/concepts/runners/github-hosted-runners).

A new runner has no `~/.azine` either, so while telemetry is on, azine prints the notice on each run.

To turn telemetry off for one workflow, set `AZINE_TELEMETRY` in the workflow's `env`:

```yaml
env:
  AZINE_TELEMETRY: 0
```

## Check what azine sends

`azine telemetry status` shows whether telemetry is on, and which setting decided it. `--show` adds the last event your computer sent, exactly as it was sent:

```text
$ azine telemetry status --show
Telemetry is on by default
  azine telemetry off turns it off on this machine
Last event sent from this machine:
{"command":"status","flags":["json","yes"],"errorCode":"NOT_LINKED","durationMs":<ms>,"version":"<version>","os":"<os>","cpu":"<cpu>","caller":"unknown","launchedBy":"binary"}
```

## How an event is sent

azine posts the event to `https://t.azine.dev/v1/events` in one HTTPS request. Telemetry uses no other address. azine waits for the answer for one second at most and never sends the event again. If you are offline, or a firewall blocks the address, the request fails without a message. The command's output and exit code don't change.

## What the server keeps

The events go to azine's telemetry server, a Cloudflare Worker. Its source is public with the rest of azine. The Worker checks each event against the same schema azine builds it with. It refuses an event with any other field or value, and stores nothing from it.

The Worker keeps:

- each event for 30 days. Then the Worker deletes it. The Worker stores the event exactly as azine sent it, and adds only the day it arrived.
- for each day, how often each field had each value, such as how many deploys ran or how often each command failed. It keeps these counts with no end date.

Who runs the server and how to use your rights over this data are on the Privacy page.

### How computers are counted without an ID

The Worker counts how many computers sent events each day. It never stores your IP address, and its logs are turned off. For each event, the Worker:

1. makes a hash of a salt, the request's IP address, and the event's `os` and `cpu`. The salt is a random value that changes every day.
2. keeps the hash, so the same computer counts once that day.

Until the day ends, the salt and the hashes stay in the Worker's own storage. At the end of the day, the Worker stores the number of different hashes, then deletes the salt and every hash. After that, no one can tell which computer a hash came from, or match a computer from one day to the next. A computer that runs azine on two days counts once on each day.

No event says whether your computer ran azine before, so the Worker can't tell which computers are new either.

## Reference

- The telemetry event gives every field and every value it can have. It is written from the same schema azine builds the event with, so it lists exactly what azine can send.
- `azine telemetry` gives the commands' `--json` output and the settings that `azine telemetry status` names.
