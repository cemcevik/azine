// The remote builder (the build location `remote`): an ACR Tasks quick run
// in the registry the deploy pushes to, with
// nothing but HTTP from this machine. azine packs the source here; the
// engine's remote run (remote-run.ts) uploads it, schedules an encoded
// task by the registry's resource ID, follows the run to its end, its log
// read live into the build's sub-steps (steps.ts) and the deploy log, and
// cancels a run nobody follows any more. The task (task.ts) runs on the
// build tools copied into the registry (build-tools.ts in the engine): a
// Railpack App's `prepare` step makes Railpack's plan in the run, and the
// `build` step builds and pushes with a local build's flags, the App's env
// values reaching it only as the run's secret values.
import { mkdir, rm } from "node:fs/promises";
import { join, relative } from "node:path";

import { AzineError, cancelRemoteRun, followRemoteRun, pause, plural, registryLookupFailed, registryLookupMs, registryLookupRetryMs, registryName, runEndedElsewhere, runTimedOut, scheduleRemoteRun, sourceUploadUrl, uploadSource } from "@azine/engine";

import { sizeOf } from "../tui/count.ts";
import { nothingToBuild } from "./detect.ts";
import { holdsDotnetProject } from "./dotnet-copies.ts";
import { ignoreFileOf, modeHostOf, packSource, SourceTooLarge, uploadLimit } from "./pack.ts";
import { BuildSteps, queuedStep, uploadStep } from "./steps.ts";
import { buildsAfresh } from "./local.ts";
import { baseImageUnreachable, baseImageWords } from "./registry.ts";
import { railpackRelease, runValues, taskYaml } from "./task.ts";

import type { ImageBuild, ImagePush, Pushed } from "./build.ts";
import type { RemoteRunContext } from "@azine/engine";

/** What a build in Azure leaves: the run's ID, and the digest its log names for the push (`pushedManifest`), null when the log has none. */
export type RemoteRun = Pushed & { runId: string };

/**
 * BuildKit's line for a manifest it pushed, in a run's log:
 * `#13 pushing manifest for <registry>/<repository>:<tag>@sha256:…`, then
 * the same with ` 0.0s done` (observed 2026-11-16). The digest it names is
 * the one the registry then answered for the tag (the log's digest and the
 * tag's `Docker-Content-Digest` agreed in every run observed). A line an
 * App's build step prints carries the step's seconds after `#N`, so none
 * reads as this one. The run itself names no image: `outputImages` stayed
 * null for a push from a `cmd` step (observed 2026-11-14), which Learn's "Runs - Get"
 * (api-version 2025-03-01-preview, read 2026-12-11) has as "the list of
 * all images that were generated from the run. This is applicable if the
 * run generates base image dependencies".
 */
const manifestPushed = /^#\d+ pushing manifest for (?<reference>\S+)@(?<digest>sha256:[0-9a-f]{64})(?: |$)/;

/** The digest a line of a run's log names as BuildKit's push of `repository:tag`, in whatever registry; null for any other line. */
export function pushedManifest(line: string, repository: string, tag: string): string | null {
  const pushed = manifestPushed.exec(line)?.groups;

  return pushed?.reference?.endsWith(`/${repository}:${tag}`) === true ? (pushed.digest ?? null) : null;
}

/**
 * What a failed run's `prepare` step says went wrong, as `BUILD_FAILED` or
 * `DETECT_NONE`; null when it
 * didn't fail there.
 */
function prepareError(steps: BuildSteps, runId: string): AzineError | null {
  const failure = steps.prepareFailure();

  if (failure === null) return null;

  const { version, file, sha256 } = railpackRelease;

  if (failure.kind === "checksum") {
    return new AzineError("BUILD_FAILED", `The Railpack ${version} download in Azure doesn't match the SHA-256 azine pins (${sha256.slice(0, 8)}…)`, {
      hint: "try again in a few minutes; if it keeps failing, the release on GitHub has changed and azine needs an update",
      details: { runId, file, expected: sha256 },
    });
  }

  if (failure.kind === "download") {
    return new AzineError("BUILD_FAILED", `The build in Azure couldn't download Railpack ${version} from GitHub: ${failure.line}`, { hint: "try again in a few minutes", retryable: true, details: { runId, file } });
  }

  if (failure.kind === "fetch") {
    return new AzineError("BUILD_FAILED", `Railpack couldn't download the tools it plans the build with, in Azure: ${failure.line}`, { hint: "try again in a few minutes", retryable: true, details: { runId } });
  }

  return new AzineError("DETECT_NONE", `${nothingToBuild}: ${failure.line}`, { details: { runId } });
}

/**
 * Builds and pushes the image as an ACR Tasks quick run in the registry
 * `push` names (`registryId`): packs the source, then has the
 * engine upload it, schedule the run and follow it to its end. A run in a
 * registry this deploy made that fails because Azure can't look up the
 * registry's name yet (BuildKit's image not pulled: `lookup <login
 * server> … no such host`) is run again 10 s after it ended, the source
 * uploaded again, until 3 min after the first run's upload, as a Container
 * App's first write waits for the same name (pull-wait.ts). Each wait is logged as `build.waiting`.
 */
export async function buildRemotely(build: ImageBuild, push: ImagePush): Promise<RemoteRun> {
  const context: RemoteRunContext = { deps: build.deps, cloud: build.cloud, signal: build.signal };
  const { clock, logger } = build.deps;
  const { registryId } = push;
  /** The run Azure queued, until azine has seen it end: what a cancel, or the deploy's failure, cancels. */
  let going: string | null = null;
  // A Railpack App has no file of its own the upload must keep.
  const dockerfile = build.recipe.method === "dockerfile" ? relative(build.folder, build.recipe.file).split("\\").join("/") : "";
  const folder = join(build.scratch, "source");

  await mkdir(folder, { recursive: true, mode: 0o700 });

  let steps = new BuildSteps(logger);

  try {
    logger.log("info", "build.start", { image: `${push.target}:${push.image.tags[0] ?? ""}`, method: build.recipe.method, location: "remote" });
    steps.set(uploadStep, "upload source", "packing", "running");

    const packed = await packSource(build.folder, await ignoreFileOf(build.folder, build.recipe.method === "dockerfile" ? build.recipe.file : null), dockerfile, join(folder, "source.tar.gz"), uploadLimit, modeHostOf(build.env)).catch((error: Error) => {
      if (!(error instanceof SourceTooLarge)) throw error;

      throw new AzineError("BUILD_FAILED", `The App's folder packs to over ${sizeOf(uploadLimit)}, the most azine uploads for a build in Azure`, {
        hint: "add a .dockerignore that leaves out what the image doesn't need (node_modules, build output), then run azine deploy again",
        details: { size: error.size, limit: uploadLimit },
      });
    });

    logger.log("info", "build.packed", { files: packed.files, bytes: packed.size });

    const packedDetail = `${plural(packed.files, "file")} · ${sizeOf(packed.size)}`;

    const yaml = taskYaml({
      recipe: build.recipe.method === "dockerfile" ? { method: "dockerfile", file: dockerfile } : { method: "railpack", commands: build.recipe.commands, settings: build.recipe.settings, serverConfig: build.recipe.serverConfig, dotnet: await holdsDotnetProject(build.folder) },
      repository: push.repository,
      tags: push.image.tags,
      envHash: push.image.envHash,
      keys: build.buildEnv.map((entry) => entry.name),
      cache: push.remoteCache,
      noCache: buildsAfresh(build, push.image.envHash),
    });

    const firstRun = clock.now();

    for (;;) {
      steps.set(uploadStep, "upload source", packedDetail, "running");

      const upload = await sourceUploadUrl(context, registryId);

      await uploadSource(context, upload.uploadUrl, Bun.file(packed.file));
      steps.set(uploadStep, "upload source", packedDetail, "done");

      const scheduled = await scheduleRemoteRun(context, registryId, { yaml, values: runValues(build.buildEnv), sourceLocation: upload.relativePath });
      const { runId } = scheduled;

      going = runId;
      logger.log("info", "build.run", { runId, registry: registryName(registryId) });
      steps.set(queuedStep, "queued", "", "running");

      // Cancelled while `scheduleRun` was answering: the run it queued is cancelled below.
      build.signal.throwIfAborted();

      const watched = steps;
      /** Whether the run's log said Azure can't look up the registry's name yet. */
      let lookupFailed = false;
      /** The digest BuildKit's log named for its push of the image's tag: the last one, as a run pushes once. */
      let digest: string | null = null;

      const end = await followRemoteRun(context, registryId, runId, scheduled.status, {
        line: (text) => {
          watched.line(text);
          lookupFailed ||= registryLookupFailed(text, push.loginServer);
          digest = pushedManifest(text, push.repository, push.image.tags[0] ?? "") ?? digest;
        },
        started: () => watched.started(),
      });

      const { status } = end;

      going = null;
      steps.finish(status === "Succeeded");

      if (status === "Succeeded") return { runId, digest };

      if (status === "Timeout") throw runTimedOut(runId, steps.tail());

      if (status === "Failed" && lookupFailed && push.registryCreated) {
        if (clock.now() >= firstRun + registryLookupMs) {
          throw new AzineError(
            "AZURE_OPERATION_FAILED",
            `Azure still can't look up the registry ${push.loginServer} after ${registryLookupMs / 60_000} min, so it can't build ${build.app}'s image: a new registry's name takes a while to resolve inside Azure`,
            { hint: "run azine deploy again in a few minutes; it carries on where this one stopped", retryable: true, details: { runId, registry: push.loginServer, logTail: steps.tail() } },
          );
        }

        logger.log("info", "build.waiting", { reason: "registry-lookup", registry: push.loginServer, runId, retryAt: new Date(clock.now() + registryLookupRetryMs).toISOString() });
        await pause(clock, registryLookupRetryMs, build.signal);
        steps = new BuildSteps(logger);

        continue;
      }

      if (status === "Failed") {
        const prepared = prepareError(steps, runId);

        if (prepared !== null) throw prepared;

        // BuildKit's own `ERROR: failed to solve` line says what failed, the lines before it why; the agent's closing lines only that the step did.
        const tail = steps.tail();
        const reason = steps.reason() ?? tail.findLast((line) => /^ERROR\b/.test(line)) ?? tail.findLast((line) => /error:/i.test(line)) ?? tail.at(-1) ?? `run ${runId} ended ${status}`;
        const base = baseImageUnreachable(reason);

        // Azure's network to a public registry, not the user's code or network: named, and the next deploy tries again (as the Railpack download above).
        if (base !== null) {
          throw new AzineError("BUILD_FAILED", `The build in Azure couldn't fetch ${baseImageWords(base)}`, {
            hint: "try again in a few minutes",
            retryable: true,
            details: { runId, status, host: base.host, logTail: tail },
          });
        }

        throw new AzineError("BUILD_FAILED", `The image build in Azure failed: ${reason.trim().slice(0, 300)}`, { details: { runId, status, logTail: tail } });
      }

      throw runEndedElsewhere(runId, end);
    }
  } catch (error) {
    // A cancelled deploy's row stops and folds; a failure leaves the sub-step it stopped at failed.
    if (!build.signal.aborted) steps.abandon();

    // A run azine no longer follows (the deploy cancelled, failed elsewhere, or lost the run's trail) would build and bill for nothing.
    if (going !== null) await cancelRemoteRun(context, registryId, going);

    throw error;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
