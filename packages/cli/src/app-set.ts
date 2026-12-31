import { printJson } from "./json-print.ts";
import { ArmClient, AzineError, appObject, appSettingNames, appSettingsChangeProblem, entryInOrder, fieldsListed, projectOf, setAppSettings, settingsGiven, settingsOf, sizingOf, targetOf, withSettings, isJob, plural } from "@azine/engine";

import { checkCiPin, printBumped } from "./ci-pin.tsx";
import { commandHelp } from "./help.ts";
import { commands } from "./commands.ts";
import { inProgress, runningDeploy } from "./deploy-state.ts";
import { unlistedNamed } from "./deploy-apps.ts";
import { armDeps } from "./deps.ts";
import { stringValue } from "./flag-values.ts";
import { deployedAppOf, findLink, writeLink } from "./link.ts";
import { printLinkNotices } from "./link-notices-printed.tsx";
import { loginForSubscription } from "./login/project.ts";
import { holdProject } from "./project-lock.ts";
import { hued, inMargin, whileWorking } from "./tui/look.tsx";

import type { CiBump } from "./ci-pin.tsx";
import type { Invocation } from "./cli.ts";
import type { AppEntry, AppSettingName, AppSettings, AppSettingsSet, AppSettingsStore, Link } from "@azine/engine";
import type { LinkNotice } from "./link-notices.ts";

// `azine app set`: writes an
// App's sizing to azine.json and, for an App already deployed, applies it
// at once through the engine's `setAppSettings`, which saves azine.json through
// the store `app set` gives it; a never-deployed App gets azine.json only, and
// its first deploy creates it with them. A folder root detection finds that
// azine.json doesn't list, named as a new App would be, is added to azine.json
// with its sizing, as a never-deployed App.

/** `azine app`: its help; with --json, which can't print help, INVALID_ARGUMENTS naming the subcommand. */
export async function appView(invocation: Invocation): Promise<void> {
  if (invocation.json) {
    throw new AzineError("INVALID_ARGUMENTS", "azine app needs a subcommand: add or set", { hint: "run azine app add --path <folder> --name <name> --json, or azine app set <name> --json with the settings to change" });
  }

  invocation.io.stdout(commandHelp(commands.app));
}

/** The flag of each setting, as `app set` takes it. */
const flags: Record<AppSettingName, string> = {
  minReplicas: "min-replicas",
  maxReplicas: "max-replicas",
  cpu: "cpu",
  memory: "memory",
  maxInstances: "max-instances",
  instanceMemory: "instance-memory",
};

/** The settings the flags give, each a number but memory (`1Gi`); a value that isn't one is INVALID_ARGUMENTS. */
function settingsOfFlags(invocation: Invocation): AppSettings {
  const given: AppSettings = {};

  for (const [name, flag] of Object.entries(flags)) {
    const text = stringValue(invocation.values, flag);

    if (text === undefined) continue;

    if (name === "memory") {
      given.memory = text;
      continue;
    }

    const value = text.trim() === "" ? Number.NaN : Number(text);

    if (Number.isNaN(value)) throw new AzineError("INVALID_ARGUMENTS", `--${flag} takes a number, not ${text === "" ? "nothing" : text}; nothing was written`, { hint: "run azine app set --help for each setting and its values" });

    if (name === "minReplicas" || name === "maxReplicas" || name === "cpu" || name === "maxInstances" || name === "instanceMemory") given[name] = value;
  }

  return given;
}

/** The App `name` names in azine.json; INVALID_ARGUMENTS for none, or a job (`job set` sizes a job). */
function namedApp(link: Link, name: string): AppEntry {
  const entry = link.apps.find((app) => app.name === name);

  if (entry === undefined) {
    const listed = link.apps.map((app) => app.name).join(", ");

    throw new AzineError("INVALID_ARGUMENTS", `${name} names no App in azine.json, which lists ${listed === "" ? "none" : listed}; nothing was written`, {
      hint: listed === "" ? "run azine deploy to add an App first" : `run azine app set again with one of ${listed}`,
    });
  }

  if (isJob(entry)) {
    throw new AzineError("INVALID_ARGUMENTS", `${name} is a job, and azine app set sizes web Apps; nothing was written`, { hint: `size a job with azine job set ${name}` });
  }

  return entry;
}

/**
 * The App `name` names, and the Link `app set` saves it in: azine.json's
 * App, or a folder it doesn't list, added as a new App on its detected
 * Target (a workspace library is refused).
 */
async function appToSet(link: Link, root: string, name: string): Promise<{ link: Link; entry: AppEntry }> {
  if (link.apps.some((app) => app.name === name)) return { link, entry: namedApp(link, name) };

  const folder = await unlistedNamed(root, link, name);

  if (folder === undefined) return { link, entry: namedApp(link, name) };

  const entry = entryInOrder({ name, path: folder.path, target: folder.found.detected.target });

  return { link: { ...link, apps: [...link.apps, entry] }, entry };
}

/** The sizing a line shows: replicas as a range (or the one end known), memory in GiB; a Function App's instances and their memory in MB. */
function sizingText(settings: AppSettings): string[] {
  const { minReplicas, maxReplicas, cpu, memory, maxInstances, instanceMemory } = settings;

  const replicas =
    minReplicas !== undefined && maxReplicas !== undefined
      ? [`replicas ${minReplicas}–${maxReplicas}`]
      : minReplicas !== undefined
        ? [`at least ${plural(minReplicas, "replica")}`]
        : maxReplicas !== undefined
          ? [`up to ${plural(maxReplicas, "replica")}`]
          : [];

  return [
    ...replicas,
    ...(cpu === undefined ? [] : [`${cpu} CPU`]),
    ...(memory === undefined ? [] : [memory.replace(/Gi$/, " GiB")]),
    ...(maxInstances === undefined ? [] : [`up to ${plural(maxInstances, "instance")}`]),
    ...(instanceMemory === undefined ? [] : [`${instanceMemory} MB each`]),
  ];
}

/** Azure's value of each field after the change, else azine.json's: what the App runs with now. */
function runsWith(fields: AppSettingsSet["fields"]): AppSettings {
  return Object.fromEntries(Object.entries(fields).flatMap(([name, pair]) => (pair.azure ?? pair.azine) === null ? [] : [[name, pair.azure ?? pair.azine]]));
}

/**
 * `azine app set <name> [--min-replicas n] [--max-replicas n] [--cpu n
 * --memory <n>Gi] [--max-instances n] [--instance-memory MB]`: checks the
 * settings before anything is read, then, holding the Project on this
 * machine as an env command does, applies them to the deployed App and
 * writes azine.json once Azure took them; for an App never deployed,
 * writes azine.json only.
 */
export async function appSet(invocation: Invocation): Promise<void> {
  const { io } = invocation;
  const [name = ""] = invocation.positionals;
  const found = await findLink(io.cwd, io);

  if (found === null) throw new AzineError("NOT_LINKED", "No azine.json in this folder: azine app set works on the Apps of the Project a folder is linked to");

  const { root } = found;
  const { link, entry } = await appToSet(found.link, root, name);
  const target = targetOf(entry);
  const given = settingsOfFlags(invocation);

  if (settingsGiven(appSettingNames, given).length === 0) {
    throw new AzineError("INVALID_ARGUMENTS", `azine app set needs a setting to change; nothing was written`, { hint: `size the ${target.resource} ${name} with ${fieldsListed(target.name, "flags")}` });
  }

  // Checked before signing in; `setAppSettings` checks the same again.
  const refused = appSettingsChangeProblem(name, target.name, given, settingsOf(entry));

  if (refused !== null) throw refused;

  const running = await runningDeploy(io, link.projectId);

  if (running !== null) throw inProgress(running, "app set");

  // Before the first write: the App resource's tags in Azure, then azine.json.
  const bump = await checkCiPin(invocation, { command: "app set", root, writes: ["azine.json", "tag"] });

  const held = await holdProject(io, link.projectId, "app set", name);

  try {
    const started = await runningDeploy(io, link.projectId);

    if (started !== null) throw inProgress(started, "app set");

    const stage = link.stages.production;
    const login = await loginForSubscription(invocation, projectOf(link), stage.subscription);
    const deps = armDeps(invocation, login.credential);
    const arm = new ArmClient(deps, invocation.cloud);
    const app = await deployedAppOf(arm, link, entry);
    // The bump, once written with azine.json: said before the result.
    let bumped: CiBump | null = null;
    const notices: LinkNotice[] = [];

    // azine.json is this machine's copy of the Project's settings: the engine saves through it once Azure took the change.
    const store: AppSettingsStore = {
      saved: settingsOf(entry),
      // The answered bump goes with azine.json, once it is written.
      save: async (settings) => {
        const written = await writeLink(root, { ...link, apps: link.apps.map((other) => (other.name === name ? withSettings(entry, settings) : other)) }, io);

        notices.push(...written.notices);
        await bump?.write();
        bumped = bump;
      },
    };

    const whileApplying = <T>(work: Promise<T>) => (invocation.interactive ? whileWorking(io, sizingOf(target, name).applying(name), work) : work);
    const set = await setAppSettings(arm, deps, invocation.cloud, app, given, store, { whileApplying });

    if (invocation.json) {
      printJson(io, "app set", { app: appObject(name, app.id), target: target.name, applied: set.applied, revision: set.revision, settings: set.fields, ...(notices.length > 0 && { notices }) });

      return;
    }

    // The bump, written with azine.json, said before the result as `app add` says it.
    printBumped(invocation, bumped);

    const parts = sizingText(set.applied ? runsWith(set.fields) : set.saved);

    io.stdout(
      inMargin(
        set.applied
          ? `${hued(io, "green", "✓")} ${[`${name}:`, parts.join(" · ")].filter((part) => part !== "").join(" ")} · applied in ${Math.round(set.elapsedMs / 1000)} s\n`
          : `${["Saved " + name, ...parts, "run azine deploy to create it"].join(" · ")}\n`,
      ),
    );
    printLinkNotices(invocation, notices);
  } finally {
    await held.release();
  }
}
