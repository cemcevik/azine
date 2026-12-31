// The encoded task a build in Azure runs:
// a `prepare` step for a Railpack
// App that makes Railpack's plan inside the run, then a `build` step that
// builds and pushes with a local build's flags. This shape was seen
// working on Azure.
//
// Each step's script travels base64-encoded and is written to a file and
// run by `sh` inside the step, so no quoting of the YAML, the agent's
// command line or the shell can change it; the registry's name reaches it
// through the step's env (`{{.Run.Registry}}` is rendered in the YAML, not
// inside the encoded script). Env values never enter the YAML, an argument
// or a file: each is a run secret value (`isSecret: true`), base64-encoded
// so no value can break the YAML it is rendered into, and the build step
// decodes it into the variable `--secret id=KEY,env=…` reads.
import { AzineError, buildToolImage } from "@azine/engine";

import { commandsAsFlags, railpackCommandFlags, railpackSettingFlags, wrappedStartCommand } from "./detect.ts";
import { dotnetCopiesSed } from "./dotnet-copies.ts";
import { envHashArg, registryCacheRefs, secretVariable } from "./local.ts";
import { neverBuiltPatterns } from "./pack.ts";
import { railpackArchive, railpackVersion } from "./railpack-tool.ts";

import type { RailpackCommands } from "./detect.ts";
import type { EnvValue } from "@azine/engine";

/** azine's own pinned Railpack (railpack-tool.ts) for the run's linux/amd64 agent. */
const linuxArchive = railpackArchive({ platform: "linux", arch: "x64" });

if (linuxArchive === undefined) throw new AzineError("INTERNAL_ERROR", `azine pins no Railpack ${railpackVersion} for linux-x64`);

/** The Railpack release the `prepare` step downloads; its SHA-256 is the release's `checksums.txt` entry. */
export const railpackRelease = {
  version: railpackVersion,
  file: linuxArchive.url.slice(linuxArchive.url.lastIndexOf("/") + 1),
  url: linuxArchive.url,
  sha256: linuxArchive.sha256,
} as const;

/**
 * The lines the `prepare` script prints for a failure azine names: they
 * start with `azine:` and stand alone in the log.
 */
export const prepareMarkers = {
  downloadFailed: "azine: railpack download failed: ",
  checksumMismatch: "azine: railpack checksum mismatch: ",
  prepareFailed: "azine: railpack prepare failed",
} as const;

/** Where the `prepare` step unpacks Railpack: not `/tmp/railpack`, the folder Railpack keeps mise in (seen on Azure). */
const railpackFolder = "/opt/azine-railpack";

/** Where the `prepare` step writes azine's Railpack config for a Hono App's server entry: beside Railpack, outside the source it uploads. */
const serverConfigFile = `${railpackFolder}/server-railpack.json`;

/** The plan's file, in the source folder the two steps share (`/workspace`, the step's working directory). */
const planFile = "railpack-plan.json";

/** How long each step may run (the build's from a working run's `timeout: 1500`). */
const prepareTimeoutSeconds = 300;
const buildTimeoutSeconds = 1500;

/** The variable holding a value's base64 in the build step's env; once decoded, it goes into a local build's `secretVariable`, which `--secret` reads. */
const encodedVariable = (index: number) => `AZINE_BUILD_SECRET_B64_${index}`;

/** The variable that carries the i-th Railpack setting of the Route to `docker buildx` (`buildScript`). */
const settingVariable = (index: number) => `AZINE_RAILPACK_SETTING_${index}`;

/** A run value's name for the i-th env value. */
const valueName = (index: number) => `s${index}`;

/** A word for `sh`, single-quoted. */
function quoted(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** Text as a sed replacement writes it: `\`, `&` and the `/` delimiter escaped. */
function sedReplacement(text: string): string {
  return text.replaceAll("\\", "\\\\").replaceAll("&", "\\&").replaceAll("/", "\\/");
}

/**
 * The sed script that wraps the plan's start command as a local build's
 * plan is wrapped (`wrappedStartCommand`, detect.ts), on the JSON as
 * Railpack writes it (`"startCommand": "<command>"`, one per plan): the
 * wrapper's text before and after the command, JSON-escaped, around the
 * command as it stands. An empty command is left alone, as locally.
 */
function startCommandSed(): string {
  const [before = "", after = ""] = wrappedStartCommand("\u0000").split("\u0000");
  const json = (text: string) => JSON.stringify(text).slice(1, -1);

  return `s/^([[:space:]]*"startCommand":[[:space:]]*")(([^"\\\\]|\\\\.)+)"/\\1${sedReplacement(json(before))}\\2${sedReplacement(json(after))}"/`;
}

/**
 * The `prepare` step's script: downloads Railpack's pinned
 * release, checks its SHA-256, unpacks it outside `/tmp/railpack`, leaves
 * the plan's file and the env files out of the build as a local build's
 * plan does (Railpack puts `.dockerignore`'s lines in the plan's
 * `exclude`), runs `railpack prepare` with a placeholder per env key (the
 * plan records the names, never a value; an empty value would drop the
 * name, as seen on Azure), wraps the start command and, for a .NET project
 * (`dotnet`), keeps its files' names (dotnet-copies.ts).
 * `RAILPACK_*` keys get no placeholder: Railpack would read it as its own
 * setting. Nor does a key that isn't a shell name
 * (`a.b-c`, which azine's key rule allows): Railpack records `--env
 * a.b-c=x` as a secret named `a` (seen 2026-11-16 with Railpack 0.42.0).
 * So once the plan is made, its `secrets` become every key, as a local
 * build's plan has them (local.ts):
 * Railpack's steps then get each one as a local build's do.
 * The App's build and start commands, when set, go as `--build-cmd` and
 * `--start-cmd`, single-quoted as any other word. The
 * Route's own settings for Railpack (`RAILPACK_SPA_OUTPUT_DIR` for a
 * Next.js static export) go first, with their values, as a
 * local `railpack prepare` gets them.
 */
export function prepareScript(keys: string[], commands: RailpackCommands = {}, settings: Record<string, string> = {}, serverConfig: string | null = null, dotnet = false): string {
  const placeholders = [
    ...railpackSettingFlags(settings).map((word, index) => (index % 2 === 0 ? word : quoted(word))),
    ...keys.filter((key) => !key.startsWith("RAILPACK_") && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)).flatMap((key) => ["--env", quoted(`${key}=x`)]),
    // Flag, value, flag, value: each value quoted.
    ...railpackCommandFlags(commandsAsFlags(commands, serverConfig)).map((word, index) => (index % 2 === 0 ? word : quoted(word))),
    // A Hono App's server entry: azine's config, outside the source; Railpack reads it relative to the folder it prepares.
    ...(serverConfig === null ? [] : ["--config-file", `..${serverConfigFile}`]),
  ];

  const archive = `${railpackFolder}/railpack.tar.gz`;

  return [
    "set -e",
    `mkdir -p ${railpackFolder}`,
    `if ! wget -q -O ${archive} ${quoted(railpackRelease.url)} 2> ${railpackFolder}/wget.err; then echo "${prepareMarkers.downloadFailed}$(tail -n 1 ${railpackFolder}/wget.err)"; exit 1; fi`,
    `if ! echo ${quoted(`${railpackRelease.sha256}  ${archive}`)} | sha256sum -c -s; then echo "${prepareMarkers.checksumMismatch}$(sha256sum ${archive} | cut -d ' ' -f 1)"; exit 1; fi`,
    `tar -xzf ${archive} -C ${railpackFolder} railpack`,
    "cd /workspace",
    ...(serverConfig === null ? [] : [`echo ${Buffer.from(serverConfig).toString("base64")} | base64 -d > ${serverConfigFile}`]),
    `printf '\\n%s\\n' ${[planFile, ...neverBuiltPatterns].map(quoted).join(" ")} >> .dockerignore`,
    `if ! ${railpackFolder}/railpack prepare . ${placeholders.join(" ")}${placeholders.length > 0 ? " " : ""}--plan-out ${planFile}; then echo "${prepareMarkers.prepareFailed}"; exit 1; fi`,
    `cat > ${railpackFolder}/start.sed <<'AZINE_SED'`,
    startCommandSed(),
    "AZINE_SED",
    `sed -i -E -f ${railpackFolder}/start.sed ${planFile}`,
    ...(dotnet ? [`cat > ${railpackFolder}/dotnet.sed <<'AZINE_SED'`, dotnetCopiesSed(), "AZINE_SED", `sed -i -f ${railpackFolder}/dotnet.sed ${planFile}`] : []),
    ...(keys.length > 0 ? [`cat > ${railpackFolder}/secrets.sed <<'AZINE_SED'`, secretsSed(keys), "AZINE_SED", `sed -i -f ${railpackFolder}/secrets.sed ${planFile}`] : []),
    "",
  ].join("\n");
}

/**
 * The sed script (POSIX, busybox's as GNU's) that makes the plan's
 * top-level `secrets` exactly `keys`, on the JSON as Railpack 0.42.0
 * writes it (seen 2026-11-18): two-space indent, keys sorted, so a
 * top-level `"secrets": [` list (on one line or several) is followed by
 * `steps`, and is absent without `--env`. The list Railpack wrote goes;
 * the new one opens the object, before `steps`.
 */
function secretsSed(keys: string[]): string {
  return [String.raw`/^  "secrets": \[[^]]*\],*$/d`, String.raw`/^  "secrets": \[$/,/^  \],*$/d`, `1s/^{$/{"secrets": ${sedReplacement(JSON.stringify(keys))},/`].join("\n");
}

/** What the `build` step builds: a Dockerfile (its path in the folder) or Railpack's plan. */
export type TaskRecipe = { method: "dockerfile"; file: string } | { method: "railpack"; commands: RailpackCommands; settings: Record<string, string>; serverConfig: string | null; dotnet: boolean };

export type TaskInput = {
  recipe: TaskRecipe;
  repository: string;
  tags: string[];
  /** The env hash the build folds into the steps that read secrets: `secrets-hash` for Railpack's frontend, `AZINE_ENV_HASH` for a Dockerfile, as locally. */
  envHash: string;
  /** Every env key the build gets as a secret, in order; their values go as run values (`runValues`). */
  keys: string[];
  /** The registry build cache beside the image (`:buildcache`); off for a staging registry, and for production in a registry not in ABAC mode. */
  cache: boolean;
  noCache: boolean;
};

/**
 * The `build` step's script: each value decoded exactly (trailing line
 * breaks kept) into its variable, then `docker buildx create` with the
 * copied BuildKit and `docker buildx build --push` with a local build's
 * flags (local.ts): Railpack's frontend from the registry's copy, the env
 * hash, a `--secret` per key, the registry cache (none for production in
 * a registry not in ABAC mode), `--provenance=false`.
 * Railpack records each `--env` its `prepare` got as a secret of the plan,
 * so a Railpack setting of the Route's goes as one too, its value in the
 * script (it is no env value), unless an env key of the same name does.
 */
export function buildScript(input: TaskInput): string {
  const registry = "$AZINE_REGISTRY";
  const image = `${registry}/${input.repository}`;
  const refs = registryCacheRefs(`${image}:buildcache`);
  const railpack = input.recipe.method === "railpack";
  const settings = input.recipe.method === "railpack" ? Object.entries(input.recipe.settings).filter(([name]) => !input.keys.includes(name)) : [];

  const build = [
    "docker buildx build",
    "--progress=plain",
    "--platform linux/amd64",
    "--provenance=false",
    "--push",
    ...input.tags.map((tag) => `--tag "${image}:${tag}"`),
    ...(input.noCache ? ["--no-cache"] : []),
    ...(input.cache ? [`--cache-from "${refs.from}"`, `--cache-to "${refs.to}"`] : []),
    `--file ${quoted(input.recipe.method === "dockerfile" ? input.recipe.file : planFile)}`,
    ...(railpack ? [`--build-arg "BUILDKIT_SYNTAX=${registry}/${buildToolImage("railpack-frontend")}"`] : []),
    `--build-arg ${quoted(envHashArg(input.recipe.method, input.envHash))}`,
    ...input.keys.map((key, index) => `--secret ${quoted(`id=${key},env=${secretVariable(index)}`)}`),
    ...settings.map(([name], index) => `--secret ${quoted(`id=${name},env=${settingVariable(index)}`)}`),
    ".",
  ].join(" ");

  return [
    "set -e",
    ...input.keys.map((_, index) => `v=$(printf '%s' "$${encodedVariable(index)}" | base64 -d; printf x); export ${secretVariable(index)}="\${v%x}"; unset ${encodedVariable(index)} v`),
    ...settings.map(([, value], index) => `export ${settingVariable(index)}=${quoted(value)}`),
    `docker buildx create --name azine --driver docker-container --driver-opt "image=${registry}/${buildToolImage("buildkit")}" --use`,
    build,
    "",
  ].join("\n");
}

/** A step's `cmd`: the copied docker CLI running the script it carries. */
function stepCommand(id: string, script: string): string {
  return `{{.Run.Registry}}/${buildToolImage("docker-cli")} sh -c "echo ${Buffer.from(script).toString("base64")} | base64 -d > /tmp/azine-${id}.sh && sh /tmp/azine-${id}.sh"`;
}

/** The task's YAML: `prepare` for a Railpack App, then `build`, whose env names the registry and holds each value's base64 from the run's secret values. */
export function taskYaml(input: TaskInput): string {
  const env = ['"AZINE_REGISTRY={{.Run.Registry}}"', ...input.keys.map((_, index) => `"${encodedVariable(index)}={{.Values.${valueName(index)}}}"`)];

  const prepare =
    input.recipe.method === "railpack"
      ? ["  - id: prepare", "    cmd: >-", `      ${stepCommand("prepare", prepareScript(input.keys, input.recipe.commands, input.recipe.settings, input.recipe.serverConfig, input.recipe.dotnet))}`, `    timeout: ${prepareTimeoutSeconds}`]
      : [];

  return ["version: v1.1.0", "steps:", ...prepare, "  - id: build", `    env: [${env.join(", ")}]`, "    cmd: >-", `      ${stepCommand("build", buildScript(input))}`, `    timeout: ${buildTimeoutSeconds}`, ""].join("\n");
}

/** The run's values: each env value base64-encoded, a secret (az 2.91.0, `SetValue`: `name`, `value`, `isSecret`; az's `--set-secret`). */
export function runValues(buildEnv: EnvValue[]): { name: string; value: string; isSecret: true }[] {
  return buildEnv.map((entry, index) => ({ name: valueName(index), value: Buffer.from(entry.value).toString("base64"), isSecret: true }));
}
