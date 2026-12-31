// What a person does next after an error, as facts each front end words:
// the CLI says it as the command to run. The engine never words a CLI command
// in one; `AzineError.hint` carries the hints that name no command.

import type { EnvScope } from "./env-holder.ts";

/** The run a refusal happened in, which running again repairs. */
export type Operation = "deploy" | "destroy";

/** Where `azine env list` was the way to see the keys: the App's own, a pull's `--keys`, or a scope's. */
export type EnvKeysWhere = "app" | "pull" | "scope";

/**
 * The next step of an error, by kind:
 * - `grant-role`: someone who can assign roles in `group` gives `principal`
 *   `role` on `scope` (by name), or lifts the condition on the login's role
 *   when `conditioned`, then `operation` runs again.
 * - `widen-push-grant`: someone adds `prefix` to the condition of the
 *   login's `role` assignment, or removes it, then `operation` again.
 * - `run-again`: `operation` again, nothing else to do first; `later`, in a few minutes.
 * - `ci-update`: an Owner of `ownerGroups` updates CI's setup.
 * - `ci-pin`: CI is pinned to `version` in `workflow`, then committed.
 * - `deploy-before-ci`: the Project is deployed once before CI is set up.
 * - `resume-job` / `deploy-job`: the paused or undeployed `job` is resumed
 *   in the portal, or deployed, then run again.
 * - `deploy-app-registration`: `app` is deployed, which makes its registration.
 * - `env-set-lines`: `env set`'s stdin given one KEY=VALUE line per key.
 * - `env-keys-unknown`: the keys named aren't there; `where` says which list shows them.
 * - `make-env-holder`: a Preview deploy makes the env holder. (A production
 *   deploy makes it only for the env files of an App's first deploy, so
 *   for an App an env command acts on, a Preview deploy is the way.)
 * - `replicas-together`: `app set` again with both replica ends.
 * - `size-job`: a job is sized by `job set`, not `app set`.
 * - `job-command-quote`: `job <verb>` again with the command's quote closed.
 * - `job-schedule-or-trigger`, `job-trigger`, `job-command`: `job set`
 *   again with one of when it runs, the `azure` trigger, or a command.
 * - `job-scaling`: `field` out of the job's azine.json entry, then the
 *   trigger set to `azure` again.
 * - `conventions-unusable`: `names` set right in the azine.json named, or
 *   the naming conventions set one by one.
 */
export type NextStep =
  | { kind: "grant-role"; group: string; principal: string; role: string; scope: string; conditioned: boolean; operation: Operation }
  | { kind: "widen-push-grant"; role: string; prefix: string; operation: Operation }
  | { kind: "run-again"; operation: Operation; later?: true }
  | { kind: "ci-update"; ownerGroups: string[] }
  | { kind: "ci-pin"; version: string; workflow: string }
  | { kind: "deploy-before-ci" }
  | { kind: "resume-job"; job: string }
  | { kind: "deploy-job"; job: string }
  | { kind: "deploy-app-registration"; app: string }
  | { kind: "env-set-lines" }
  | { kind: "env-keys-unknown"; where: EnvKeysWhere }
  | { kind: "make-env-holder" }
  | { kind: "replicas-together"; app: string }
  | { kind: "size-job"; job: string }
  | { kind: "job-command-quote"; job: string; verb: "add" | "set" }
  | { kind: "job-schedule-or-trigger"; job: string }
  | { kind: "job-trigger"; job: string }
  | { kind: "job-command"; job: string }
  | { kind: "job-scaling"; job: string; field: string }
  | { kind: "job-set-what"; job: string }
  | DeployNextStep
  | EnvNextStep
  | { kind: "conventions-unusable" }
  | { kind: "ci-previews-unscoped"; run: CiRun }
  | { kind: "ci-destroy-from-terminal" };

/** The CI command a refusal came from: setting CI up, or updating it. */
export type CiRun = "init" | "update";

/** What runs again after a fix: a deploy, or the same command that was refused (`env set`, `env push`…). */
export type Again = "deploy" | "same";

/** A subnet someone else made that a deploy is pointed at: the Environment's, the endpoints', or the Function Apps'. */
export type SubnetChoice = "subnet" | "endpoint-subnet" | "functions-subnet";

/** A range a VNet azine makes takes: its own, or one declared taken. */
export type RangeChoice = "address-range" | "taken-range";

/**
 * A deploy's next step: a choice made again, or something set right in
 * Azure first, then the deploy again. Each kind is one refusal's way out,
 * its facts what a front end names in it; a boolean (`exists`,
 * `production`, `previous`) picks between a refusal's two ways out.
 */
export type DeployNextStep =
  // The network: an Environment never changes its network or subnet, and a VNet azine makes takes its range once.
  | { kind: "environment-in-vnet" }
  | { kind: "environment-in-subnet" }
  | { kind: "project-on-default-network" }
  | { kind: "functions-subnet-refused" }
  | { kind: "address-band-full" }
  | { kind: "range-invalid"; range: RangeChoice }
  | { kind: "address-range-fixed" }
  | { kind: "ranges-need-vnet"; ranges: RangeChoice[] }
  | { kind: "taken-range-unused" }
  | { kind: "environment-no-vnet" }
  | { kind: "private-registry-no-vnet"; exists: boolean }
  | { kind: "subnet-implies-vnet"; subnet: "subnet" | "functions-subnet" }
  | { kind: "ranges-with-brought-vnet" }
  | { kind: "endpoint-subnet-alone" }
  | { kind: "private-registry-default-network" }
  | { kind: "subnet-other"; subnet: SubnetChoice }
  | { kind: "subnet-full-id"; subnet: SubnetChoice }
  | { kind: "subnet-custom-dns" }
  | { kind: "endpoint-subnet-needed" }
  | { kind: "functions-subnet-needed"; vnet: string }
  // Names and IDs the deploy was given.
  | { kind: "environment-subscription"; subscription: string; deploySubscription: string }
  | { kind: "registry-id-invalid" }
  | { kind: "environment-id-invalid" }
  | { kind: "name-invalid"; choice: "resource-group" | "environment" | "registry"; rules: string }
  | { kind: "environment-id-not-found" }
  | { kind: "registry-id-not-found" }
  | { kind: "registry-is-staging"; privateRegistry: string }
  | { kind: "registry-not-private" }
  | { kind: "new-group" }
  // Regions.
  | { kind: "group-region-not-allowed" }
  | { kind: "region-unsupported"; regions: string[] }
  | { kind: "functions-region-fixed"; regions: string[]; fixedBy: "project" | "resource-group" }
  | { kind: "region-not-allowed"; regions: string[] }
  | { kind: "linked-region-not-allowed"; region: string }
  // Resource groups and what they hold.
  | { kind: "preview-before-production" }
  | { kind: "preview-group-missing"; group: string; subscription: string; production: boolean }
  | { kind: "group-deleting"; group: string }
  | { kind: "group-deleting-holds"; group: string; wait: string; instead: "registry" | "dns-zone" | "subnet" | null }
  | { kind: "failed-not-owned"; name: string }
  | { kind: "picked-gone"; what: string; name: string; field: string }
  | { kind: "environment-failed"; environment: string }
  | { kind: "environment-group-taken"; group: string }
  // The registry's private DNS zone and endpoints.
  | { kind: "dns-zone-not-found" }
  | { kind: "dns-zone-unused"; zone: string }
  | { kind: "dns-zone-linked"; zone: string; linked: string }
  | { kind: "dns-zone-clash"; vnet: string | null }
  | { kind: "endpoint-removed"; resource: string; endpoint: string }
  | { kind: "endpoint-rejected"; resource: string }
  | { kind: "endpoint-pending"; resource: string; approveCommand: string }
  // Builds.
  | { kind: "remote-build-unsupported" }
  | { kind: "remote-build-forbidden"; registry: string; role: string }
  | { kind: "build-timeout" }
  | { kind: "build-cancelled" }
  | { kind: "build-run-error" }
  | { kind: "build-tools-later"; source: string; registry: string }
  | { kind: "build-failed" }
  // Sign-in's app registrations.
  | { kind: "app-registration-refused" }
  | { kind: "registration-unread" }
  | { kind: "registration-client-id" }
  | { kind: "registration-fix" }
  | { kind: "registration-owner-request" }
  // Function Apps.
  | { kind: "storage-taken" }
  | { kind: "function-app-taken" }
  | { kind: "function-app-renamed" }
  | { kind: "subnet-join-slow" }
  // Container Apps and jobs: a new revision, a URL, a pull right.
  | { kind: "revision-crashing"; app: string; port: number | null; path: string | null }
  | { kind: "revision-unhealthy" }
  | { kind: "url-settling"; previous: boolean }
  | { kind: "job-write-again" }
  | { kind: "pull-right-settling" };

/**
 * An env change's next step: a key renamed, left out or made smaller in
 * the file it comes from (`file`, when one gave it), then `again` runs again;
 * or the scope and conflict choices a write takes.
 */
export type EnvNextStep =
  | { kind: "env-key-reserved"; key: string; file?: string; again: Again }
  | { kind: "env-port-removed"; key: string }
  | { kind: "env-key-invalid"; key: string; file?: string; store: "secrets" | "app-settings"; again: Again }
  | { kind: "env-keys-collide"; key: string; file?: string; other: string; otherFile?: string; secret: string; again: Again }
  | { kind: "env-secret-in-portal"; other: string; secret: string }
  | { kind: "env-value-too-large"; key: string; file?: string }
  | { kind: "env-values-too-large"; files: string[] }
  | { kind: "env-scope-use"; scopes: EnvScope[] }
  | { kind: "env-scope-flags"; scopes: EnvScope[] }
  | { kind: "env-scope-one"; command: "set" | "push"; scopes: EnvScope[] }
  | { kind: "env-off-production" }
  | { kind: "address-unusable"; key: string; app: string; targets: string[] }
  | { kind: "env-conflict"; keys: string[] }
  | { kind: "env-keys-unset" };
