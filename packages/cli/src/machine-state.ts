import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";

import { z } from "zod";

import { AzineError, conventionsProblem, machineConventionsSchema, projectTagsSchema } from "@azine/engine";

import { writeAtomically } from "./files.ts";
import type { Json, NamingConventions, ProjectTags } from "@azine/engine";

// What azine remembers on this machine, in ~/.azine/machine.json
// (never in azine.json): per login account, per folder not linked yet, and
// which login is used where. Keys this version doesn't know are kept as
// they are when the file is written.
const lastUsedEntry = z.looseObject({ subscription: z.string().optional(), region: z.string().optional() });

/** A login, by the id azine finds it again with, and the account it showed when chosen. */
const loginRef = z.object({ id: z.string(), account: z.string() });

export type LoginRef = z.infer<typeof loginRef>;

// Each field is read on its own: one this azine can't read
// (a newer azine's enum value or shape) is left out, the others still read.
const fields = {
  lastUsed: z.record(z.string(), lastUsedEntry).optional(),
  /** The Project ID minted for a folder before its azine.json exists, by the folder's path. */
  unlinkedProjects: z.record(z.string(), z.string()).optional(),
  /** The same for a folder that is to become a copy of a Template, until the copy has its azine.local.json. */
  unlinkedCopies: z.record(z.string(), z.string()).optional(),
  /** The login picked with azine login: used outside a Project, before azd and az. */
  inUse: loginRef.optional(),
  /** az or azd signed out of azine: no longer reused, their own sign-ins untouched. */
  signedOut: z.array(z.enum(["az", "azd"])).optional(),
  /** Which of az and azd to reuse when both are signed in as different accounts. */
  azOrAzd: z.enum(["az", "azd"]).optional(),
  /** The login each Project deployed with, by its Project ID. */
  projectLogins: z.record(z.string(), loginRef).optional(),
  /** The subscriptions each login could see when it last listed them, by login id. */
  subscriptionsSeen: z.record(z.string(), z.array(z.string())).optional(),
  /** Where each App builds when deployed from this machine, by Project ID then App name: the build question's answer (never in azine.json). */
  builds: z.record(z.string(), z.record(z.string(), z.enum(["local", "remote"]))).optional(),
  /** Subscriptions known to run no ACR Tasks, by subscription ID: the offer they were on when azine learned it, and how. */
  noTasks: z.record(z.string(), z.object({ quotaId: z.string().nullable(), seen: z.enum(["offer", "refused"]) })).optional(),
  /** The GitHub login sources a person said yes to azine using, at a terminal: `gh`'s, and `env`'s (GH_TOKEN or GITHUB_TOKEN). */
  githubConsent: z.object({ gh: z.literal(true).optional(), env: z.literal(true).optional() }).optional(),
  /** The value last given on this machine for each tag, by the tag's name and in azine.json's shape: one for production and Previews, or one for each. A new Project's questions offer them. */
  tags: projectTagsSchema.optional(),
  /** The naming conventions a new Project starts with where they differ from azine's own (`azine defaults`), in azine.json's shape. */
  names: machineConventionsSchema.optional(),
  /** This machine's telemetry setting, from `azine telemetry off|on`: false sends nothing from it. */
  telemetry: z.boolean().optional(),
  /** The telemetry notice was shown on this machine: a flag, never an ID. */
  telemetryNotice: z.literal(true).optional(),
};

const machineState = z.looseObject(fields);

export type MachineState = z.infer<typeof machineState>;

type LastUsed = z.infer<typeof lastUsedEntry>;

/** The person's home folder, where other tools keep their files (`~/.azd`, `~/.docker`): `HOME`, else `USERPROFILE` (Windows), else the OS's. */
export function homeOf(env: Record<string, string | undefined>): string {
  return env.HOME ?? env.USERPROFILE ?? homedir();
}

/** What `configFolder` needs of the OS: the person's home folder (`os.homedir()`) and the platform its paths follow. */
export type ConfigHost = { home: string; platform: NodeJS.Platform };

const configHint = "set AZINE_CONFIG_DIR to an absolute path, or unset it to use ~/.azine";

/**
 * azine's folder on this machine, which the `Io` carries to every command:
 * `AZINE_CONFIG_DIR` when set, else `<home>/.azine` on every OS. An empty
 * or relative `AZINE_CONFIG_DIR`, or a home that
 * isn't absolute, is an `INVALID_ARGUMENTS` that `run` throws before a
 * command reads anything.
 */
export function configFolder(env: Record<string, string | undefined>, host: ConfigHost): string | AzineError {
  const paths = host.platform === "win32" ? win32 : posix;
  const chosen = env.AZINE_CONFIG_DIR;

  if (chosen === "") return new AzineError("INVALID_ARGUMENTS", "AZINE_CONFIG_DIR is set but empty", { hint: configHint });

  if (chosen !== undefined) return paths.isAbsolute(chosen) ? paths.normalize(chosen) : new AzineError("INVALID_ARGUMENTS", `AZINE_CONFIG_DIR is ${chosen}, a relative path`, { hint: configHint });

  if (!paths.isAbsolute(host.home)) return new AzineError("INVALID_ARGUMENTS", "azine can't tell your home folder, where it keeps ~/.azine", { hint: "set AZINE_CONFIG_DIR to an absolute path" });

  return paths.join(host.home, ".azine");
}

function stateFile(config: string): string {
  return join(config, "machine.json");
}

type JsonObject = Record<string, Json>;

const jsonObject = z.record(z.string(), z.json());

/** A field this azine couldn't read, as the file had it: whole, or (a keyed field) only its unreadable entries. */
type Unreadable = { whole: Json } | { entries: JsonObject };

/** What the file holds that this azine can read, as the file has it, and what it can't. */
type Read = { readable: JsonObject; unreadable: Map<string, Unreadable> };

/** A keyed field's entries this azine can read, and those it can't. */
type KeyedRead = { readable: JsonObject; left: JsonObject };

const knownFields =new Map<string, z.ZodType>(Object.entries(fields));

// A keyed field reads each entry on its own, so a newer value under one key
// (a build location, say) leaves the others read.
function readKeyed(schema: z.ZodType, entries: JsonObject): KeyedRead {
  const readable: JsonObject = {};
  const left: JsonObject = {};

  for (const [key, entry] of Object.entries(entries)) {
    if (schema.safeParse({ [key]: entry }).success) readable[key] = entry;
    else left[key] = entry;
  }

  return { readable, left };
}

async function read(config: string): Promise<Read> {
  const file = jsonObject.safeParse(await Bun.file(stateFile(config)).json().catch(() => null));
  const readable: JsonObject = {};
  const unreadable = new Map<string, Unreadable>();

  if (!file.success) return { readable, unreadable };

  for (const [key, value] of Object.entries(file.data)) {
    const schema = knownFields.get(key);
    const entries = jsonObject.safeParse(value);

    if (schema === undefined || schema.safeParse(value).success) readable[key] = value;
    else if (schema instanceof z.ZodOptional && schema.unwrap() instanceof z.ZodRecord && entries.success) {
      const keyed = readKeyed(schema, entries.data);

      readable[key] = keyed.readable;

      if (Object.keys(keyed.left).length > 0) unreadable.set(key, { entries: keyed.left });
    } else unreadable.set(key, { whole: value });
  }

  return { readable, unreadable };
}

function stateOf(readable: JsonObject): MachineState {
  const parsed = machineState.safeParse(readable);

  return parsed.success ? parsed.data : {};
}

/** The machine state: every field this azine can read; a missing or unreadable file remembers nothing. */
export async function readState(config: string): Promise<MachineState> {
  return stateOf((await read(config)).readable);
}

/**
 * Reads the machine state, lets `change` edit it, and writes it back
 * owner-only. A field this azine couldn't read is written back as the file
 * had it unless `change` set it; a keyed field's unreadable entries, unless
 * `change` set those keys.
 */
export async function updateState(config: string, change: (state: MachineState) => void): Promise<void> {
  const { readable, unreadable } = await read(config);
  const state = stateOf(readable);

  change(state);

  const written = jsonObject.parse(JSON.parse(JSON.stringify(state)));

  for (const [key, kept] of unreadable) {
    const now = jsonObject.safeParse(written[key]);

    if ("whole" in kept) {
      if (!Object.hasOwn(written, key)) written[key] = kept.whole;
      continue;
    }

    const merged = { ...kept.entries };

    if (now.success) Object.assign(merged, now.data);
    written[key] = merged;
  }

  await writeAtomically(stateFile(config), `${JSON.stringify(written, null, 2)}\n`, 0o600);
}

/** The subscription and region this account last deployed to from this machine. */
export async function lastUsed(config: string, account: string): Promise<LastUsed> {
  return (await readState(config)).lastUsed?.[account] ?? {};
}

/** The subscription this account last deployed to from this machine. */
export async function lastSubscription(config: string, account: string): Promise<string | undefined> {
  return (await lastUsed(config, account)).subscription;
}

/** Where the Project IDs minted for folders are kept: a copy's apart, as the folder's own may be of a Project that is deployed. */
const mintedIn = (copy: boolean) => (copy ? "unlinkedCopies" : "unlinkedProjects");

/** The Project ID minted for a folder that isn't deployed from here yet, or for the `copy` it is to become; undefined before the first. */
export async function mintedProjectId(config: string, folder: string, copy: boolean): Promise<string | undefined> {
  return (await readState(config))[mintedIn(copy)]?.[folder];
}

/**
 * The Project ID for a folder with no azine.json, or for a `copy`: what a
 * Template's folder without its azine.local.json is to become, also one
 * whose azine.json lists no App yet. It is the one minted for it before, else a new one, kept so the Plan
 * an agent confirms and the Plan the `--yes` run applies name the same
 * resources. The original may have been deployed from this very folder,
 * which then lost its azine.local.json: a copy never gets the ID minted for
 * the original.
 */
export async function unlinkedProjectId(config: string, folder: string, copy: boolean): Promise<string> {
  const minted = await mintedProjectId(config, folder, copy);

  if (minted !== undefined) return minted;

  const projectId = crypto.randomUUID();

  await updateState(config, (state) => {
    state[mintedIn(copy)] = { ...state[mintedIn(copy)], [folder]: projectId };
  });

  return projectId;
}

/** A copy has its azine.local.json, which holds its Project ID from now on: should the file go missing, the folder's next copy is another Project. */
export async function forgetMintedCopy(config: string, projectId: string): Promise<void> {
  const held = Object.entries((await readState(config)).unlinkedCopies ?? {});

  if (!held.some(([, id]) => id === projectId)) return;

  await updateState(config, (state) => {
    state.unlinkedCopies = Object.fromEntries(Object.entries(state.unlinkedCopies ?? {}).filter(([, id]) => id !== projectId));
  });
}

/** Where a build happens: on this machine's Docker, or in Azure. */
export type BuildLocation = "local" | "remote";

/** A Project's App as this machine remembers things by it (where it builds, the login it deployed with): the Project's ID, and the App's name. */
export type ProjectKey = { projectId: string; app: string };

/** Where this machine builds the Project's App, as the build question answered; undefined when it was never answered here. */
export async function rememberedBuild(config: string, key: ProjectKey): Promise<BuildLocation | undefined> {
  return (await readState(config)).builds?.[key.projectId]?.[key.app];
}

/** Remembers where this machine builds the Project's App, for its later deploys. */
export async function rememberBuild(config: string, key: ProjectKey, location: BuildLocation): Promise<void> {
  await updateState(config, (state) => {
    state.builds = { ...state.builds, [key.projectId]: { ...state.builds?.[key.projectId], [key.app]: location } };
  });
}

/** How this machine learned a subscription runs no ACR Tasks: its offer is one that runs none, or Azure refused a run there; with the offer's `quotaId` then (null when it couldn't be read). */
export type NoTasks = NonNullable<MachineState["noTasks"]>[string];

/** What this machine knows about the subscription's ACR Tasks: undefined when nothing says it runs none. */
export async function noTasksOf(config: string, subscription: string): Promise<NoTasks | undefined> {
  return (await readState(config)).noTasks?.[subscription.toLowerCase()];
}

/** Remembers that the subscription runs no ACR Tasks (`entry`), or forgets it (null). */
export async function rememberNoTasks(config: string, subscription: string, entry: NoTasks | null): Promise<void> {
  await updateState(config, (state) => {
    const known = Object.entries(state.noTasks ?? {}).filter(([id]) => id !== subscription.toLowerCase());

    state.noTasks = Object.fromEntries(entry === null ? known : [...known, [subscription.toLowerCase(), entry]]);
  });
}

/** Remembers these tags' values, each in place of the one remembered under its name, whatever the case. */
export async function rememberTags(config: string, given: ProjectTags): Promise<void> {
  if (Object.keys(given).length === 0) return;

  await updateState(config, (state) => {
    const added = new Map(Object.entries(given).map((entry) => [entry[0].toLowerCase(), entry]));

    // One remembered already keeps its place in the list.
    const kept = Object.entries(state.tags ?? {}).map((entry) => {
      const now = added.get(entry[0].toLowerCase());

      added.delete(entry[0].toLowerCase());

      return now ?? entry;
    });

    state.tags = Object.fromEntries([...kept, ...added.values()]);
  });
}

/** Forgets the value remembered for a tag, whatever the name's case. */
export async function forgetTag(config: string, name: string): Promise<void> {
  await updateState(config, (state) => {
    const kept = Object.entries(state.tags ?? {}).filter(([tag]) => tag.toLowerCase() !== name.toLowerCase());

    if (kept.length === 0) delete state.tags;
    else state.tags = Object.fromEntries(kept);
  });
}

/**
 * This machine's naming conventions, which a new Project takes. Two that
 * would give one name to two resources, as only an edit of the file leaves
 * them, are INVALID_ARGUMENTS.
 */
export async function machineConventions(config: string): Promise<NamingConventions> {
  const names = (await readState(config)).names ?? {};
  const found = conventionsProblem(names);

  if (found !== null) throw new AzineError("INVALID_ARGUMENTS", `This machine's naming conventions can't be used together: ${found.problem}`, { hint: `run azine defaults reset ${found.kind}, then the same command again` });

  return names;
}

/** Changes this machine's naming conventions: `change` gets those it has and gives those it keeps from now on, or throws, which changes nothing. */
export async function changeConventions(config: string, change: (names: NamingConventions) => NamingConventions): Promise<void> {
  await updateState(config, (state) => {
    const names = change(state.names ?? {});

    if (Object.keys(names).length === 0) delete state.names;
    else state.names = names;
  });
}

/** Remembers the subscription and region this account deployed to, for its next first deploy. */
export async function rememberLastUsed(config: string, account: string, used: { subscription: string; region: string }): Promise<void> {
  await updateState(config, (state) => {
    state.lastUsed = { ...state.lastUsed, [account]: { ...state.lastUsed?.[account], ...used } };
  });
}
