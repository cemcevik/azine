// The engine's next steps worded as the CLI says them: the command to run.
// The engine returns what the person does next
// as facts (`NextStep`), without the CLI's words.

import { plain, scopeWords, settingLabel } from "@azine/engine";

import { wordDeployNext } from "./next-step-deploy.ts";

import type { Again, AzineError, EnvKeysWhere, EnvScope, NextStep } from "@azine/engine";

/** `azine env list`'s place in the hint, by where the keys weren't. */
const envKeysHints: Record<EnvKeysWhere, string> = {
  app: "run azine env list for the keys the App has",
  pull: "name only keys azine env list lists, or pull every key with --all",
  scope: "run azine env list with the same scope flag for the keys there",
};

/** The flag that picks each env scope. */
const scopeFlags: Record<EnvScope, string> = { production: "--prod", preview: "--preview", development: "--development" };

/** What runs again after a fix, as the hint's closing words. */
const thenAgain: Record<Again, string> = {
  deploy: "then run azine deploy again",
  same: "then run the same command again",
};

/** ` in .env`: the file a key comes from; nothing for a key no file gave. */
function inFile(file: string | undefined): string {
  return file === undefined ? "" : ` in ${file}`;
}

/** A key that can't be an App's address: name another App, or give it a value. */
function addressHint({ key, app, targets }: Extract<NextStep, { kind: "address-unusable" }>): string {
  const value = `azine env set ${key} --app ${app} to give it a value of its own`;

  if (targets.length === 0) return `run ${value}`;

  return `run azine env set ${key} --address-of ${targets.length === 1 ? targets.join("") : `<${targets.join("|")}>`} --app ${app} to name another App, or ${value}`;
}

/** `next` as the hint azine prints and `--json` carries. */
export function wordNext(next: NextStep): string {
  switch (next.kind) {
    case "grant-role":
      return `ask someone who can assign roles in ${next.group} to give ${next.principal} ${next.role} on ${next.scope}${next.conditioned ? ", or to lift the condition on your role" : ""}, then run azine ${next.operation} again`;
    case "widen-push-grant":
      return `ask someone who can assign roles there to add ${next.prefix} to its condition, or remove it, then run azine ${next.operation} again`;
    case "run-again":
      return `run azine ${next.operation} again${next.later === true ? " in a few minutes" : ""}`;
    case "ci-update":
      return `Ask an Owner of ${next.ownerGroups.join(" and ")} to run: azine ci update`;
    case "ci-pin":
      return `run azine ci update to pin CI to ${next.version}, and commit ${next.workflow}`;
    case "deploy-before-ci":
      return "run azine deploy first: CI deploys a Project after its first deploy, never in place of it";
    case "resume-job":
      return `resume it there, then run azine job run ${next.job} again`;
    case "deploy-job":
      return `run azine deploy to create it, then azine job run ${next.job} again`;
    case "deploy-app-registration":
      return `run azine deploy --app ${next.app} first: it makes ${next.app}'s registration`;
    case "env-set-lines":
      return "pipe one KEY=VALUE line per key to azine env set, such as printf 'KEY=%s\\n' \"$VALUE\" | azine env set";
    case "env-keys-unknown":
      return envKeysHints[next.where];
    case "make-env-holder":
      return "run azine deploy --preview to make it, then run the same command again";
    case "replicas-together":
      return `run azine app set ${next.app} again with ${settingLabel("minReplicas", "flags")} and ${settingLabel("maxReplicas", "flags")} together`;
    case "size-job":
      return `size a job with azine job set ${next.job}`;
    case "job-command-quote":
      return `run azine job ${next.verb} ${plain(next.job)} again with the quote closed in --command`;
    case "job-schedule-or-trigger":
      return `run azine job set ${next.job} again with --schedule "<cron>" to run it on a schedule, or --trigger azure for a trigger set in the Azure portal`;
    case "job-trigger":
      return `run azine job set ${next.job} again with --trigger azure`;
    case "job-command":
      return `give ${next.job} its command: azine job set ${next.job} --command "<command>"`;
    case "job-scaling":
      return `in azine.json, take ${next.field} out of ${next.job}'s entry, then run azine job set ${next.job} --trigger azure again`;
    case "job-set-what":
      return `change ${next.job} with --schedule, --trigger, --command, --timeout, --retries, --parallelism, or --cpu with --memory`;
    case "env-key-reserved":
      return `rename ${next.key}${inFile(next.file)}, ${thenAgain[next.again]}`;
    case "env-port-removed":
      return `leave ${next.key} out, then run the same command again`;
    case "env-key-invalid":
      return next.store === "app-settings"
        ? `rename ${next.key}${inFile(next.file)} to a name of letters, digits, _ and ., ${thenAgain[next.again]}`
        : `rename ${next.key}${inFile(next.file)} to a name with a letter or digit, at most 253 characters, other than AZINE_ENV_STATE, ${thenAgain[next.again]}`;
    case "env-keys-collide":
      return `rename ${next.other}${inFile(next.otherFile)} or ${next.key}${inFile(next.file)}, since both become the secret ${next.secret}, ${thenAgain[next.again]}`;
    case "env-secret-in-portal":
      return `name the key so it maps to another secret than ${next.secret}, or rename ${next.other} in the portal`;
    case "env-value-too-large":
      return `make the value of ${next.key}${inFile(next.file)} smaller than 64 KiB, ${thenAgain.deploy}`;
    case "env-values-too-large":
      return `make the values${next.files.length > 0 ? ` in ${next.files.join(", ")}` : ""} smaller than 512 KiB together, ${thenAgain.deploy}`;
    case "env-scope-use":
      return `use --scope ${next.scopes.map((scope) => scopeWords[scope]).join(",")}`;
    case "env-scope-flags":
      return next.scopes.length === 0 ? "run the same command without a scope flag" : `run the same command with ${next.scopes.map((scope) => scopeFlags[scope]).join(" or ")}, or with neither`;
    case "env-scope-one": {
      const flags = next.scopes.map((scope) => scopeFlags[scope]);
      const each = flags.length === 1 ? `with ${flags.join("")}` : flags.map((flag) => `once with ${flag}`).join(" and ");

      return next.command === "set"
        ? `run azine env set ${flags.length === 1 ? "again " : ""}${each} in place of --scope: ${flags.length === 1 ? "it" : "each"} writes that scope alone and adds it to the key; without --scope, azine writes every scope the key has`
        : `run azine env push again without --scope to write every scope the key has; to write one scope alone and add it to the key, run azine env set ${each}`;
    }

    case "env-off-production":
      return "run azine env set for a key that isn't on production: it writes every scope the key has";
    case "address-unusable":
      return addressHint(next);
    case "env-conflict":
      return `keep Azure's ${next.keys.length === 1 ? "value" : "values"} with --env-keep-remote or use the files' with --env-overwrite, each for every conflict or for the keys listed (--env-overwrite=${next.keys[0] ?? "KEY"})`;
    case "env-keys-unset":
      return "name only keys the --env-file files set; to delete keys azine wrote that the files no longer set, add --prune-env";
    case "conventions-unusable":
      return "fix names in that file, or set the conventions with azine defaults set <kind> <convention>";
    case "ci-previews-unscoped":
      return `run azine ci ${next.run} --previews off for production alone; or use a registry with repository permissions (roleAssignmentMode AbacRepositoryPermissions, as azine makes one); or accept it with azine ci ${next.run} --accept-registry-wide-push`;
    case "ci-destroy-from-terminal":
      return "run azine destroy from a terminal, signed in as an Owner of the Project's groups: CI's identity may not remove CI's setup or the groups";
    default:
      return wordDeployNext(next);
  }
}

/** The error's own hint: the one it words, else its next step worded; undefined when it has neither, and the command's hint for its code applies. */
export function hintOf(error: AzineError): string | undefined {
  return error.hint ?? (error.next === undefined ? undefined : wordNext(error.next));
}
