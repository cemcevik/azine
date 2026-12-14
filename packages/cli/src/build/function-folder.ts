// A workspace Function App's build on this machine: Railpack's plan for the workspace's
// root built by `docker buildx` for linux/amd64 (emulated on an ARM
// machine) with BuildKit's local exporter, as `railpack build --output`
// exports a build's final filesystem, without the BuildKit endpoint of
// its own `railpack build` needs; the flat folder is then read from it.
// Nothing is pushed: no registry is used.
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { AzineError, functionAppFolder } from "@azine/engine";

import { buildxFailureReason, railpackFrontend, runBuildx, writeRailpackPlan } from "./local.ts";

import type { Docker } from "./docker.ts";
import type { Logger } from "@azine/engine";

/** What the folder's build runs with. */
export type FunctionFolderBuild = {
  /** The workspace's root: Railpack's folder and the build's context. */
  context: string;
  /** Railpack's plan for it, prepared on this machine. */
  planFile: string;
  docker: Docker;
  env: Record<string, string | undefined>;
  /** The deploy's own folder, where the build's export goes; removed with it. */
  scratch: string;
  signal: AbortSignal;
  logger: Logger;
};

/**
 * Builds the workspace package's flat folder on this machine and returns
 * where it is. The env files never go into the build, and no env value
 * is given to it. BUILD_FAILED with the build log's tail when it fails.
 */
export async function buildFunctionFolder(build: FunctionFolderBuild): Promise<string> {
  const recipe = join(build.scratch, "function-recipe");
  const out = join(build.scratch, "function-folder");
  const file = join(recipe, "railpack-plan.json");

  await mkdir(recipe, { recursive: true, mode: 0o700 });
  await rm(out, { recursive: true, force: true });
  await writeRailpackPlan(build.planFile, file, []);

  const command = ["docker", "buildx", "build", "--platform", "linux/amd64", "--provenance=false", "--progress", "plain", "--file", file, "--build-arg", `BUILDKIT_SYNTAX=${railpackFrontend}`, "--output", `type=local,dest=${out}`, build.context];

  build.logger.log("info", "build.start", { folder: functionAppFolder, method: "railpack" });
  build.signal.throwIfAborted();

  const env = { ...build.env, DOCKER_HOST: build.docker.host };
  const { exitCode, tail } = await runBuildx(command, { cwd: build.context, env, signal: build.signal, logger: build.logger });

  if (exitCode !== 0) throw new AzineError("BUILD_FAILED", `The build failed: ${buildxFailureReason(tail, exitCode)}`, { details: { logTail: tail } });

  const folder = join(out, functionAppFolder);

  if (!(await Bun.file(join(folder, "package.json")).exists())) throw new AzineError("BUILD_FAILED", `The build left no package in ${functionAppFolder}`, { details: { logTail: tail } });

  build.logger.log("info", "build.done", { folder: functionAppFolder });

  return folder;
}
