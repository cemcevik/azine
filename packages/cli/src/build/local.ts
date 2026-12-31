// The local builder (the build location `local`): `docker buildx build
// --push` on this machine's Docker, for the image step in build.ts.
import { copyFile, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { AzineError } from "@azine/engine";
import { z } from "zod";

import { plain } from "@azine/engine";

import { spawnTree, startedAs } from "../command.ts";
import { homeOf } from "../machine-state.ts";
import { keepDotnetFileNames, planSteps } from "./dotnet-copies.ts";
import { ignoreFileOf, neverBuiltPatterns } from "./pack.ts";
import { railpackVersion } from "./railpack-tool.ts";
import { baseImageUnreachable, baseImageWords, lostConnectionTo, sha256Digest, pushRefused, refreshTokenUser, refusedForNetwork, registryUnreachable } from "./registry.ts";

import type { ImageBuild, ImagePush, Pushed } from "./build.ts";
import type { Docker } from "./docker.ts";
import type { Logger } from "@azine/engine";

/**
 * The Railpack BuildKit frontend that builds a `railpack prepare` plan,
 * at azine's own Railpack version (railpack-tool.ts); its digest is the
 * one image of that version, so bump both together.
 */
export const railpackFrontend = `ghcr.io/railwayapp/railpack-frontend:v${railpackVersion}@sha256:a42a12399fa9e83a09e475f69dbf8a45a8a74ea38a4485fcb401356d84317a14`;

/** Lines of build output BUILD_FAILED carries (`details.logTail`), a local build's and one in Azure's (steps.ts). */
export const tailLines = 20;

/**
 * The build arg that makes a changed env value build the steps that read
 * secrets again, BuildKit's cache ignoring a secret's value: the env hash,
 * as Railpack's frontend (`secrets-hash`) or a Dockerfile's ARG
 * (`AZINE_ENV_HASH`) folds it in. A local build's and one in Azure's.
 */
export function envHashArg(method: ImageBuild["recipe"]["method"], envHash: string): string {
  return method === "railpack" ? `secrets-hash=${envHash}` : `AZINE_ENV_HASH=${envHash}`;
}

/**
 * Whether a build goes with `--no-cache`: a Dockerfile has no hook for the
 * env hash unless it declares the ARG, so one built for other env values
 * than the running image's, or with none running (BuildKit's cache may
 * hold a step another build ran with other values), builds every step afresh.
 */
export function buildsAfresh(build: Pick<ImageBuild, "recipe" | "runningEnvHash">, envHash: string): boolean {
  return build.recipe.method === "dockerfile" && build.runningEnvHash !== envHash;
}

/** The registry build cache `cache` names (`<image>:buildcache`), as `--cache-from` reads it and `--cache-to` writes it: every layer, as an OCI image manifest. */
export function registryCacheRefs(cache: string) {
  return { from: `type=registry,ref=${cache}`, to: `type=registry,ref=${cache},mode=max,image-manifest=true,oci-mediatypes=true` };
}

/** The variable that carries the i-th env value to `docker buildx` (`--secret id=KEY,env=…`), so no value is ever in its arguments; a build in Azure decodes each value into it too (task.ts). */
export function secretVariable(index: number): string {
  return `AZINE_BUILD_SECRET_${index}`;
}

/**
 * What `docker buildx` builds from, in a folder of azine's own: a copy of
 * the Dockerfile with a Dockerfile-specific ignore file (the user's
 * `Dockerfile.dockerignore` or `.dockerignore`, then the env files), which
 * BuildKit reads in place of the folder's; or Railpack's plan, told the
 * env keys (as secrets, by name) and to leave the env files out.
 */
async function buildRecipe(build: ImageBuild, folder: string): Promise<{ file: string; buildArgs: string[] }> {
  await mkdir(folder, { recursive: true, mode: 0o700 });

  const names = build.buildEnv.map((entry) => entry.name);

  if (build.recipe.method === "dockerfile") {
    const file = join(folder, "Dockerfile");
    const own = await ignoreFileOf(build.folder, build.recipe.file);

    await copyFile(build.recipe.file, file);
    // Last, so no rule of the user's can let an env file or azine.local.json back in.
    await writeFile(`${file}.dockerignore`, [own, ...neverBuiltPatterns, ""].join("\n"));

    return { file, buildArgs: [] };
  }

  if (build.recipe.planFile === null) throw new AzineError("INTERNAL_ERROR", "A Railpack build on this machine needs the plan Railpack made here");

  const file = join(folder, "railpack-plan.json");

  await writeRailpackPlan(build.recipe.planFile, file, names);

  return { file, buildArgs: ["--build-arg", `BUILDKIT_SYNTAX=${railpackFrontend}`] };
}

/** The parts of Railpack's plan azine changes; the rest is kept as Railpack wrote it. */
const railpackPlan = z.looseObject({ exclude: z.array(z.string()).nullish(), secrets: z.array(z.string()).nullish(), steps: planSteps });

/** Writes the Railpack plan at `planFile` to `file`, told to leave the env files out and the env keys it gets as secrets, by name, a .NET project's files keeping their names. */
export async function writeRailpackPlan(planFile: string, file: string, secrets: string[]): Promise<void> {
  const plan = railpackPlan.parse(await Bun.file(planFile).json());

  plan.exclude = [...(plan.exclude ?? []), ...neverBuiltPatterns];
  plan.secrets = secrets;
  keepDotnetFileNames(plan.steps);
  await writeFile(file, JSON.stringify(plan));
}

/** Why a `docker buildx build` failed, as BUILD_FAILED's message gives it: the output's last error line, else its last line, else the exit code. */
export function buildxFailureReason(tail: string[], exitCode: number): string {
  const reason = tail.findLast((line) => /^ERROR\b|error:/i.test(line)) ?? tail.at(-1) ?? `docker buildx exited with ${exitCode}`;

  return reason.trim().slice(0, 300);
}

/**
 * What `docker buildx build --metadata-file` writes of a pushed image, as
 * far as azine reads it: `containerimage.digest`, the digest of the
 * manifest the build pushed. Docker's reference, "Write build result
 * metadata to a file (--metadata-file)": "To output build metadata such as
 * the image digest" (docs.docker.com/reference/cli/docker/buildx/build,
 * read 2026-12-11). Seen equal to the registry's `Docker-Content-Digest`
 * for each tag of a two-tag `--push` with `--provenance=false`, on the
 * `docker` driver (buildx v0.37.1, BuildKit v0.34.0) and on the
 * `docker-container` driver of the build tools' docker CLI (buildx
 * v0.20.1), observed 2026-12-11.
 */
const buildMetadata = z.object({ "containerimage.digest": sha256Digest });

/** The digest of the manifest a build pushed, from the metadata file BuildKit wrote; null when the file isn't there or names none. */
async function pushedDigestIn(file: string): Promise<string | null> {
  const parsed = buildMetadata.safeParse(await Bun.file(file).json().catch(() => null));

  return parsed.success ? parsed.data["containerimage.digest"] : null;
}

/**
 * Runs `docker buildx build --push` against `docker`, with a docker
 * config of its own that holds only the registry's refresh token (so the
 * user's config is never written) and is removed afterwards.
 * `remoteCache`: the build cache goes to the registry beside the image
 * (`:buildcache`); off for a staging registry, which the internet can
 * reach and a full cache would turn into a copy of every image, so only the local BuildKit's own cache is used; off too for
 * production in a registry not in ABAC mode, whose build
 * then names no registry cache at all. Answers the digest of the manifest
 * it pushed, as BuildKit wrote it to the build's metadata file.
 */
export async function buildLocally(build: ImageBuild, docker: Docker, push: ImagePush): Promise<Pushed> {
  const { target, image, refreshToken } = push;
  const config = await dockerConfig(target.split("/")[0] ?? "", refreshToken, build.env, build.scratch);
  const cache = `${target}:buildcache`;
  // In the deploy's own folder, which goes with the docker config below.
  const metadata = join(build.scratch, "metadata.json");
  const refs = registryCacheRefs(cache);
  const registryCache = push.remoteCache ? ["--cache-from", refs.from, "--cache-to", refs.to] : [];
  const cacheKey = envHashArg(build.recipe.method, image.envHash);
  const noCache = buildsAfresh(build, image.envHash);
  const secrets = build.buildEnv.flatMap((entry, index) => ["--secret", `id=${entry.name},env=${secretVariable(index)}`]);
  const values = Object.fromEntries(build.buildEnv.map((entry, index) => [secretVariable(index), entry.value]));

  try {
    const recipe = await buildRecipe(build, join(build.scratch, "recipe"));

    const command = [
      "docker", "buildx", "build",
      "--platform", "linux/amd64",
      "--provenance=false",
      "--push",
      "--metadata-file", metadata,
      ...image.tags.flatMap((tag) => ["--tag", `${target}:${tag}`]),
      ...(noCache ? ["--no-cache"] : []),
      ...registryCache,
      "--progress", "plain",
      "--file", recipe.file,
      ...recipe.buildArgs,
      "--build-arg", cacheKey,
      ...secrets,
      build.folder,
    ];

    build.deps.logger.log("info", "build.start", { image: `${target}:${image.tags[0] ?? ""}`, method: build.recipe.method });

    build.signal.throwIfAborted();

    const env = { ...build.env, ...values, DOCKER_CONFIG: config.folder, DOCKER_HOST: docker.host };
    const run = { cwd: build.folder, env, signal: build.signal, logger: build.deps.logger };
    const first = await runBuildx(command, run);
    const lost = first.exitCode === 0 ? undefined : first.tail.find((line) => lostJob(line));

    // Built once more, from BuildKit's cache: under load BuildKit lost the build's session, not anything the build did.
    // However far the build got: a finished layer comes from the cache and a pushed one goes again as the same blob,
    // while a guard on BuildKit's `#N DONE` lines would miss a build lost after its internal steps finished.
    if (lost !== undefined) build.deps.logger.log("info", "build.lost-job", { line: lost });

    const { exitCode, tail } = lost === undefined ? first : await runBuildx(command, run);

    if (exitCode !== 0) {
      const refused = tail.find((line) => refusedForNetwork(line));

      if (refused !== undefined) throw registryUnreachable(push.loginServer, refused, "deploy");

      // BuildKit's fetch of a base image the network lost (ghcr.io's Railpack images, seen 2026-11-30): before the push, which goes to the same host on floci.
      const base = tail.map((line) => baseImageUnreachable(line)).findLast((found) => found !== null);

      if (base !== undefined) {
        throw new AzineError("NETWORK_UNREACHABLE", `Couldn't fetch ${baseImageWords(base)}`, {
          details: { host: base.host, logTail: tail },
        });
      }

      // Where docker pushes: the login server on Azure, the registry front on floci.
      const host = push.target.split("/")[0] ?? push.loginServer;
      const lost = tail.map((line) => lostConnectionTo(host, line)).findLast((cause) => cause !== null);

      // Docker's own line, with the URL it lost, stays in the log tail.
      if (lost !== undefined) throw new AzineError("NETWORK_UNREACHABLE", `Lost the connection to ${host} while pushing the image (${lost})`, { details: { host, logTail: tail } });

      // A push the registry refused for the login's rights: a grant this deploy just gave may not have reached it yet (build.ts, pushSettled).
      const message = `The image build failed: ${buildxFailureReason(tail, exitCode)}`;

      if (tail.some((line) => pushRefused(line))) throw new AzineError("BUILD_FAILED", message, { details: { logTail: tail, pushRefused: true } });

      throw new AzineError("BUILD_FAILED", message, { details: { logTail: tail } });
    }

    return { digest: await pushedDigestIn(metadata) };
  } finally {
    await config.dispose();
  }
}

/**
 * BuildKit's line for a build whose session didn't register within the 3 s
 * BuildKit allows (`util/registrar/registrar.go:34`, BuildKit v0.34.0), as
 * on a machine under load: seen 13 s in, before the build began (observed
 * 2026-12-07: `ERROR: failed to build: NotFound: forwarding Ping: no such job
 * <id>`).
 */
function lostJob(line: string): boolean {
  return /^ERROR\b.*\bno such job\b/.test(line);
}

/** Where a `docker buildx build` runs and what it reports to. */
export type BuildxRun = { cwd: string; env: Record<string, string | undefined>; signal: AbortSignal; logger: Logger };

/**
 * Runs a `docker buildx build` command, logging each line of its output,
 * and returns its exit code with the output's last lines. An abort ends
 * docker with every process it started (`spawnTree`): on Windows docker's
 * `.cmd` launcher runs it under cmd.exe, and ending cmd.exe alone would
 * leave the build running. Throws the abort's reason once docker is gone.
 */
export async function runBuildx(command: string[], run: BuildxRun): Promise<{ exitCode: number; tail: string[] }> {
  const started = startedAs(command, run.env) ?? { cmd: command, windowsVerbatimArguments: false };
  const { child, stop } = spawnTree(started, { cwd: run.cwd, env: run.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });

  run.signal.addEventListener("abort", stop, { once: true });

  const tail: string[] = [];

  const follow = async (stream: ReadableStream<Uint8Array>) => {
    for await (const line of lines(stream)) {
      const text = plain(line);

      run.logger.log("info", "build.output", { line: text });
      tail.push(text);

      if (tail.length > tailLines) tail.shift();
    }
  };

  try {
    const [exitCode] = await Promise.all([child.exited, follow(child.stdout), follow(child.stderr)]);

    run.signal.throwIfAborted();

    return { exitCode, tail };
  } finally {
    run.signal.removeEventListener("abort", stop);
  }
}

/** A stream's lines as they arrive. */
export async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let pending = "";

  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });

    const parts = pending.split("\n");

    pending = parts.pop() ?? "";
    yield* parts;
  }

  if (pending !== "") yield pending;
}

const userDockerConfig = z.object({ cliPluginsExtraDirs: z.array(z.string()).optional() });

/** The parts of docker's `config.json` azine writes for a build. */
type DockerSettings = { auths: Record<string, { auth: string }>; cliPluginsExtraDirs?: string[] };

/**
 * An owner-only docker config folder holding the registry login (the
 * refresh token as `az acr login` gives it to docker) and where the user's
 * docker CLI plugins are, so buildx is still found.
 */
async function dockerConfig(registryHost: string, refreshToken: string, env: Record<string, string | undefined>, folder: string): Promise<{ folder: string; dispose(): Promise<void> }> {
  const dispose = () => rm(folder, { recursive: true, force: true });

  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });

    const own = env.DOCKER_CONFIG ?? join(homeOf(env), ".docker");
    const parsed = userDockerConfig.safeParse(await Bun.file(join(own, "config.json")).json().catch(() => ({})));
    const auth = Buffer.from(`${refreshTokenUser}:${refreshToken}`).toString("base64");
    const settings: DockerSettings = { auths: { [registryHost]: { auth } } };

    if (parsed.success && parsed.data.cliPluginsExtraDirs !== undefined) settings.cliPluginsExtraDirs = parsed.data.cliPluginsExtraDirs;

    await writeFile(join(folder, "config.json"), JSON.stringify(settings), { mode: 0o600 });
    // A folder link on Windows is a junction, which needs no Developer Mode.
    await symlink(join(own, "cli-plugins"), join(folder, "cli-plugins"), process.platform === "win32" ? "junction" : undefined).catch(() => undefined);

    return { folder, dispose };
  } catch (error) {
    await dispose();

    throw error;
  }
}
