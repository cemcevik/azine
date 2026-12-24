import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";

import { AzineError, defaultNodeVersion, defaultPort, functionAppFolder, honoServerConfig, startsTheApp } from "@azine/engine";
import { z } from "zod";

import { bundledEntry } from "./bundle-entry.ts";
import { platformOf } from "./host-platform.ts";
import { fetchFailure, railpackBinary } from "./railpack-tool.ts";
import { firstLine, runCommand } from "./run.ts";

import type { FolderFiles, FunctionsEntry, HonoEntry } from "@azine/engine";
import type { RailpackHost } from "./railpack-tool.ts";

/** What detection runs Railpack with: the environment it gets, and how azine fetches its own Railpack. */
export type BuildHost = RailpackHost & { env: Record<string, string | undefined> };

/**
 * How the App's folder becomes an image, its own Dockerfile or the plan
 * Railpack wrote for it, and the port the image listens on. A Railpack App
 * built in Azure, or not yet known to build here, has no plan on this
 * machine (`planFile` null): the build makes it.
 * `settings` are the Route's settings for Railpack
 * (`RAILPACK_*`, by name), which its `prepare` gets here or in Azure.
 * `serverConfig` is the Railpack config that adds a Hono App's server
 * entry, its `prepare` given it here or in Azure; null for
 * every other App.
 */
export type BuildRecipe =
  | { method: "dockerfile"; file: string; notice: string; port: number }
  | { method: "railpack"; planFile: string | null; port: number; commands: RailpackCommands; settings: Record<string, string>; serverConfig: string | null }
  | FunctionsRecipe;

/**
 * A Function App's build on Azure: npm's
 * lockfile or none; another package manager's lockfile with no npm one,
 * which npm doesn't use (left out of the upload, versions from
 * package.json); whether `package.json`
 * has a `build` script Azure runs (`npm run build` runs only then; never
 * for an App azine bundles, whose upload leaves the script out), and the Node
 * version Flex runs it on. `port` is the default one, which nothing reads:
 * the Functions host serves it. A Hono or Express App names what the entry
 * file azine adds to its upload imports (`FunctionsEntry`); null for a
 * native project.
 */
export type FunctionsRecipe = { method: "azure"; lockfile: "package-lock.json" | null; otherLockfile: string | null; buildScript: boolean; node: string; port: number; functionsEntry: FunctionsEntry | null; prebuilt: PrebuiltRecipe | null };

/**
 * A workspace package's build into a flat folder: Railpack at the
 * workspace's root (`root`, from the
 * App's folder) with azine's command, its manager's name, and the plan
 * Railpack made on this machine (null until a build here makes it).
 */
export type PrebuiltBuild = { root: string; buildCommand: string; manager: string };

export type PrebuiltRecipe = PrebuiltBuild & { planFile: string | null };

/** A recipe that builds an image: its Dockerfile's, or Railpack's. */
export type ImageRecipe = Exclude<BuildRecipe, FunctionsRecipe>;

/** The commands Railpack builds and starts the App with in place of the ones it works out (`--build-command`, `--start-command`, saved in `azine.json`); each only when set. */
export type RailpackCommands = { buildCommand?: string; startCommand?: string };

/**
 * How the App's Route builds it: from the Dockerfile in its
 * folder, or by Railpack with the commands set for it. The Route decides,
 * not the files alone: a saved Route that isn't a Dockerfile's is built by
 * Railpack even once a Dockerfile appears in the folder. A Railpack App
 * carries the Route's settings for Railpack too (`RAILPACK_SPA_OUTPUT_DIR`
 * for a Next.js static export) and the port its Framework
 * listens on; and, for a Hono App azine adds a server entry to on
 * Container Apps, where that entry imports the app.
 */
export type BuildMethod =
  | {
      method: "dockerfile";
      /** The build's context, from the App's folder: its JS workspace's root (`../..`) for a workspace's package, whose Dockerfile is given with `-f`; absent for the App's own folder. */
      root?: string;
    }
  | {
      method: "railpack";
      commands: RailpackCommands;
      settings: Record<string, string>;
      port: number;
      serverEntry: HonoEntry | null;
      /** The folder Railpack builds, from the App's: its JS workspace's root (`../..`) for a workspace's package; absent for the App's own. */
      root?: string;
    }
  | { method: "azure"; functionsEntry: FunctionsEntry | null; prebuilt?: PrebuiltBuild };

/** The folder the App's image is built from (Railpack's folder and the build's context): the App's own, or the root its build method names. */
export function buildFolderOf(folder: string, how: BuildMethod): string {
  if (how.method === "azure") return how.prebuilt === undefined ? folder : join(folder, how.prebuilt.root);

  return how.root === undefined ? folder : join(folder, how.root);
}

/** The Node versions Flex Consumption runs besides its default (Flex runtimes on 2026-11-14). */
const flexNodeVersions = ["20", "24", "26"];

/** Lockfiles of package managers Flex's build doesn't run (it runs npm): never uploaded, so Azure installs from package.json. */
export const otherLockfiles = ["yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"];

/** The other package manager's lockfile in the folder npm's build doesn't use, when it has no package-lock.json; null for none. */
export async function otherLockfileIn(folder: string): Promise<string | null> {
  const files = folderFiles(folder);

  if (await files.isFile("package-lock.json")) return null;

  for (const lockfile of otherLockfiles) if (await files.isFile(lockfile)) return lockfile;

  return null;
}

const functionsPackage = z.object({ scripts: z.object({ build: z.string().optional().catch(undefined) }).optional().catch(undefined), engines: z.object({ node: z.string().optional().catch(undefined) }).optional().catch(undefined) });

/**
 * A Function App's build on Azure from its folder's `package.json` and
 * lockfile. Another package manager's lockfile is named, not used. The
 * Node version is the one `engines.node` names when Flex runs it (`20`,
 * `>=24`, `^26.1`: its first major), else Flex's default.
 */
export async function functionsRecipe(folder: string, functionsEntry: FunctionsEntry | null = null): Promise<FunctionsRecipe> {
  const files = folderFiles(folder);
  const manifest = await functionsManifest(folder);
  const named = manifest.engines?.node === undefined ? undefined : /(\d+)/.exec(manifest.engines.node)?.[1];

  return {
    method: "azure",
    lockfile: (await files.isFile("package-lock.json")) ? "package-lock.json" : null,
    otherLockfile: await otherLockfileIn(folder),
    buildScript: runsBuildScript(manifest, functionsEntry),
    node: named !== undefined && flexNodeVersions.includes(named) ? named : defaultNodeVersion,
    port: defaultPort,
    functionsEntry,
    prebuilt: null,
  };
}

/** The folder's `package.json` as a Function App's build reads it: one that isn't JSON, or not an object, names no build script and no Node version. */
function functionsManifest(folder: string): Promise<z.infer<typeof functionsPackage>> {
  return folderFiles(folder)
    .readFile("package.json")
    .then((text) => functionsPackage.parse(JSON.parse(text)))
    .catch(() => functionsPackage.parse({}));
}

/** Whether Azure's build runs the App's `build` script: it has one, and it isn't a script that starts an App azine bundles, which the upload leaves out. */
function runsBuildScript(manifest: z.infer<typeof functionsPackage>, functionsEntry: FunctionsEntry | null): boolean {
  const build = manifest.scripts?.build;

  return build !== undefined && !(functionsEntry?.compile !== undefined && startsTheApp(build));
}

/** The command the Change screen's read-only Build command row names for a Function App: `npm run build` with a build script, else `npm install`. */
function functionsBuildCommand(buildScript: boolean): string {
  return buildScript ? "npm run build" : "npm install";
}

/** `functionsBuildCommand` for a detected recipe; null for any build but a Function App's. */
export function functionsBuildOf(recipe: BuildRecipe): string | null {
  return recipe.method === "azure" ? functionsBuildCommand(recipe.buildScript) : null;
}

/** `functionsBuildCommand` for a folder not yet detected (a later deploy's Change screen), its build script read as `functionsRecipe` reads it. */
export async function functionsBuildIn(folder: string, functionsEntry: FunctionsEntry | null): Promise<string> {
  return functionsBuildCommand(runsBuildScript(await functionsManifest(folder), functionsEntry));
}

/** `railpack prepare`'s `--env` for each of the Route's settings: Railpack reads them from `--env`, not its own environment (`RAILPACK_SPA_OUTPUT_DIR`, Railpack 0.42.0, 2026-11-17). */
export function railpackSettingFlags(settings: Record<string, string>): string[] {
  return Object.entries(settings).flatMap(([name, value]) => ["--env", `${name}=${value}`]);
}

/** `railpack prepare`'s flags for the commands set: `--build-cmd`, `--start-cmd` (Railpack 0.42.0's `railpack prepare --help`). */
export function railpackCommandFlags(commands: RailpackCommands): string[] {
  return [...(commands.buildCommand === undefined ? [] : ["--build-cmd", commands.buildCommand]), ...(commands.startCommand === undefined ? [] : ["--start-cmd", commands.startCommand])];
}

/** DETECT_NONE's sentence when Railpack finds nothing to build, here or in Azure; Railpack's own line follows it. */
export const nothingToBuild = "This folder has no Dockerfile, and Railpack found nothing it knows how to build";

/**
 * The first TCP port the Dockerfile's final stage `EXPOSE`s, else
 * `defaultPort`: an `EXPOSE` in an earlier stage isn't in the image, and
 * one naming a variable or only UDP ports says nothing azine can target.
 */
function exposedPort(dockerfile: string): number {
  const lines = dockerfile.replaceAll(/\\\r?\n/g, " ").split(/\r?\n/);
  const finalStage = lines.slice(lines.findLastIndex((line) => /^\s*FROM\s/i.test(line)) + 1);

  for (const line of finalStage) {
    const exposed = /^\s*EXPOSE\s+(.+)$/i.exec(line)?.[1] ?? "";

    for (const entry of exposed.split(/\s+/)) {
      const port = /^(\d{1,5})(?:\/tcp)?$/i.exec(entry)?.[1];

      if (port !== undefined && Number(port) >= 1 && Number(port) <= 65_535) return Number(port);
    }
  }

  return defaultPort;
}

/** The engine's detection port over a folder on this machine: paths are relative to it. */
export function folderFiles(folder: string): FolderFiles {
  const kind = (path: string) =>
    stat(join(folder, path)).then(
      (found) => (found.isFile() ? "file" : found.isDirectory() ? "folder" : "other"),
      () => null,
    );

  return {
    hasPath: async (path) => (await kind(path)) !== null,
    isFile: async (path) => (await kind(path)) === "file",
    readFile: (path) => readFile(join(folder, path), "utf8"),
    list: (path) => readdir(join(folder, path)).catch(() => []),
  };
}

/** A recipe, and how to remove what finding it left behind (Railpack's plan). */
export type Detected = { recipe: BuildRecipe; dispose(): Promise<void> };

const railpackInfo = z.object({
  success: z.boolean(),
  logs: z.array(z.object({ Level: z.string(), Msg: z.string() })).optional(),
});

const railpackPlan = z.looseObject({ deploy: z.looseObject({ startCommand: z.string().optional() }).optional() });

/**
 * Railpack's image runs its start command as `/bin/bash -c <command>`, and
 * `npm run start` puts a shell between npm and the app that doesn't pass
 * SIGTERM on: npm ends, and the app is killed without seeing it. This
 * runs the command in a process group of its own under bash as PID 1,
 * sends SIGTERM (or SIGINT) to the whole group, and once stopping waits
 * for every process in it, so the app's own handler can drain. An app
 * without a handler isn't PID 1, so the signal ends it. An app that exits
 * on its own ends the container at once. The group's own subshell only
 * notes the signal, so the container ends with the command's exit code
 * (an empty line after the command keeps a trailing `\` from joining `}`).
 */
export function wrappedStartCommand(startCommand: string): string {
  return [
    "set -m",
    "{",
    "trap : TERM INT",
    startCommand,
    "",
    "} &",
    "app=$!",
    "stopping=",
    "trap 'stopping=1; kill -TERM -- -$app 2>/dev/null' TERM",
    "trap 'stopping=1; kill -INT -- -$app 2>/dev/null' INT",
    "wait $app; status=$?",
    "while kill -0 $app 2>/dev/null; do wait $app; status=$?; done",
    'while [ -n "$stopping" ] && kill -0 -- -$app 2>/dev/null; do sleep 0.1; done',
    "exit $status",
  ].join("\n");
}

/** Makes the start command in Railpack's plan pass a replica's stop on to the app (see `wrappedStartCommand`). */
async function forwardSignalsIn(planFile: string): Promise<void> {
  const plan = railpackPlan.parse(await Bun.file(planFile).json());
  const startCommand = plan.deploy?.startCommand;

  if (plan.deploy === undefined || startCommand === undefined || startCommand.trim() === "") return;

  plan.deploy.startCommand = wrappedStartCommand(startCommand);
  await Bun.write(planFile, JSON.stringify(plan));
}

/**
 * Railpack's `--config-file`, read from the build's context: relative to it,
 * except on Windows, where the config file (in the temp folder) can be on
 * another drive than the context, which no relative path reaches
 * (cross-drive paths), so it goes absolute.
 */
export function configFlagPath(context: string, configFile: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? configFile : posix.relative(context, configFile);
}

/** DETECT_NONE for a folder whose build azine can't ready: its Dockerfile gone, or Railpack unable to plan it. */
function notReadied(message: string): AzineError {
  return new AzineError("DETECT_NONE", message);
}

/**
 * Readies the folder's build the way its Route says (`how`): the Dockerfile
 * in it, or Railpack with the commands set for the App. Built on this
 * machine (`location` local), `railpack prepare` writes a plan for the
 * Railpack BuildKit frontend, the commands given as its flags, its
 * start command wrapped so a replica's stop reaches the app; neither is
 * DETECT_NONE, which a deploy returns before anything is created. Built in
 * Azure, or with the location still to be asked, Railpack doesn't run
 * here: the build makes the plan.
 */
export async function detectBuild(folder: string, host: BuildHost, location: "local" | "remote" | null, how: BuildMethod): Promise<Detected> {
  const dockerfile = join(folder, "Dockerfile");

  // A Function App is built on Azure: nothing runs here; a workspace's package is prepared here when it is built here.
  if (how.method === "azure") return functionsBuild(folder, host, location, how);

  if (how.method === "dockerfile") {
    const text = await Bun.file(dockerfile)
      .text()
      .catch(() => null);

    if (text === null) throw notReadied("This App is built from its Dockerfile, and the folder has no Dockerfile");

    const port = exposedPort(text);

    return { recipe: { method: "dockerfile", file: dockerfile, notice: "Using the Dockerfile in this folder instead of Railpack", port }, dispose: () => Promise.resolve() };
  }

  const { commands, settings, port } = how;
  // A workspace's package is prepared at the workspace's root.
  const context = buildFolderOf(folder, how);
  // A Hono App's server entry: azine's Railpack config, made from the folder's own railpack.json.
  // A TypeScript App azine bundles: the bundle goes into the image beside its source, for the entry to import.
  const bundle = how.serverEntry === null ? null : await bundledEntry(folder, { kind: "hono", ...how.serverEntry });
  const serverConfig = how.serverEntry === null ? null : honoServerConfig(how.serverEntry, await Bun.file(join(folder, "railpack.json")).text().catch(() => null), commands.buildCommand, bundle);

  if (location !== "local") return { recipe: { method: "railpack", planFile: null, port, commands, settings, serverConfig }, dispose: () => Promise.resolve() };

  const { planFile, dispose } = await railpackPrepare(context, host, (configFile) => [...railpackSettingFlags(settings), ...railpackCommandFlags(commandsAsFlags(commands, serverConfig)), ...(serverConfig === null ? [] : ["--config-file", configFlagPath(context, configFile, platformOf(host).platform)])], serverConfig);

  try {
    await forwardSignalsIn(planFile);

    return { recipe: { method: "railpack", planFile, port, commands, settings, serverConfig }, dispose };
  } catch (error) {
    await dispose();

    throw error;
  }
}

/**
 * `railpack prepare` of `context` into a folder of its own, with the flags
 * `flagsOf` gives (told where the config file goes, which Railpack reads
 * relative to the folder it prepares): the plan, and how to remove it.
 * Railpack is azine's own (`railpackBinary`, downloaded when this machine
 * doesn't keep it yet). DETECT_NONE when it finds nothing to build,
 * BUILD_FAILED when it couldn't download its own tools.
 */
async function railpackPrepare(context: string, host: BuildHost, flagsOf: (configFile: string) => string[], serverConfig: string | null = null): Promise<{ planFile: string; dispose(): Promise<void> }> {
  const scratch = await mkdtemp(join(tmpdir(), "azine-railpack-"));
  const dispose = () => rm(scratch, { recursive: true, force: true });
  const planFile = join(scratch, "railpack-plan.json");
  const infoFile = join(scratch, "railpack-info.json");
  const configFile = join(scratch, "railpack.json");

  try {
    if (serverConfig !== null) await writeFile(configFile, serverConfig, { mode: 0o600 });

    const railpack = await railpackBinary(host);
    const prepared = await runCommand([railpack, "prepare", context, ...flagsOf(configFile), "--plan-out", planFile, "--info-out", infoFile, "--hide-pretty-plan"], { env: host.env });

    if (prepared === null) throw notReadied(`This folder has no Dockerfile, and azine's Railpack at ${railpack}, which builds folders without one, can't be run`);

    const info = railpackInfo.safeParse(await Bun.file(infoFile).json().catch(() => null));

    if (prepared.exitCode !== 0 || !info.success || !info.data.success) {
      const reason = info.success ? info.data.logs?.find((log) => log.Level === "error")?.Msg : undefined;
      // With `--info-out`, the `✖` line and what follows it are in the info file alone (observed 2026-12-23).
      const unfetched = fetchFailure(reason === undefined ? prepared.stderr : `✖ ${reason}`);

      if (unfetched !== null) throw new AzineError("BUILD_FAILED", `Railpack couldn't download the tools it plans the build with: ${unfetched}`, { hint: "check this machine's network, then run azine deploy again", retryable: true });

      throw notReadied(`${nothingToBuild}: ${firstLine(reason ?? prepared.stderr)}`);
    }

    return { planFile, dispose };
  } catch (error) {
    await dispose();

    throw error;
  }
}

/** The step of Railpack's plan that runs the build command (Railpack 0.42.0 names it `build`). */
const railpackBuildStep = "build";

/** A Function App's plan's final filesystem: the flat folder alone, from the build step (Railpack's `deploy.inputs`). */
const functionAppInputs = [{ step: railpackBuildStep, include: [functionAppFolder] }];

const deployPlan = z.looseObject({ deploy: z.looseObject({ inputs: z.array(z.unknown()).optional() }).optional() });

/**
 * A Function App's build, or a workspace package's: Railpack at
 * the workspace's root with azine's command and `RAILPACK_NODE_VERSION`
 * set to the Function App's Node, prepared here when it is built here.
 * The plan's final filesystem is Railpack's runtime base with the flat
 * folder alone (`deploy.inputs`), so the build's export to this machine
 * holds no copy of the workspace (seen with Railpack 0.42.0, 2026-11-23:
 * 103 MB exported, the folder 2.9 MB).
 */
async function functionsBuild(folder: string, host: BuildHost, location: "local" | "remote" | null, how: Extract<BuildMethod, { method: "azure" }>): Promise<Detected> {
  const recipe = await functionsRecipe(folder, how.functionsEntry);

  // A TypeScript source azine bundles is bundled once here, so one that can't be fails the deploy before anything is written.
  await bundledEntry(folder, how.functionsEntry);
  const noPlan = () => Promise.resolve();

  if (how.prebuilt === undefined) return { recipe, dispose: noPlan };

  // Built with its workspace's lock file: no lockfile of its own folder is named.
  const prebuilt: FunctionsRecipe = { ...recipe, lockfile: null, otherLockfile: null, prebuilt: { ...how.prebuilt, planFile: null } };

  if (location !== "local") return { recipe: prebuilt, dispose: noPlan };

  const { planFile, dispose } = await railpackPrepare(join(folder, how.prebuilt.root), host, () => ["--env", `RAILPACK_NODE_VERSION=${recipe.node}`, ...railpackCommandFlags({ buildCommand: how.prebuilt?.buildCommand ?? "" })]);

  try {
    const plan = deployPlan.parse(await Bun.file(planFile).json());

    plan.deploy = { ...plan.deploy, inputs: functionAppInputs };
    await Bun.write(planFile, JSON.stringify(plan));

    return { recipe: { ...prebuilt, prebuilt: { ...how.prebuilt, planFile } }, dispose };
  } catch (error) {
    await dispose();

    throw error;
  }
}

/**
 * The Railpack config a workspace Function App's build in Azure is
 * prepared with (`--config-file`, as a Hono App's server entry is): the
 * folder command as the build step's one command (a config's commands win
 * over `--build-cmd`), and the flat folder alone as the plan's final
 * filesystem, as `functionsBuild` makes it here (`deploy.inputs`; a
 * config's inputs replace Railpack's, seen with Railpack 0.42.0 on
 * 2026-11-23), so the image's top layer is the folder and nothing of the
 * workspace.
 */
export function functionsRailpackConfig(buildCommand: string): string {
  return `${JSON.stringify({ steps: { [railpackBuildStep]: { commands: [buildCommand] } }, deploy: { inputs: functionAppInputs } }, null, 2)}\n`;
}

/** The commands `railpack prepare` gets as flags: none beside a server entry's config, which holds the build command (a config's build commands win over `--build-cmd`, Railpack 0.42.0, seen 2026-11-21) and the start command. */
export function commandsAsFlags(commands: RailpackCommands, serverConfig: string | null): RailpackCommands {
  return serverConfig === null ? commands : {};
}
