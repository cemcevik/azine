// The build module: what every build location shares (the source and env
// hashes, the image's tag, the registry it goes to, the digest after the
// push, the `build.*` and `image.*` log events) around the builder of the
// location the deploy chose: `local` (local.ts) or `remote`, an ACR Tasks
// run (remote.ts); later CI's and the dashboard's plug in here.
import { AzineError, envHash, imageKey, imageRepository, pause, rebuildTag } from "@azine/engine";

import { buildLocally } from "./local.ts";
import { buildRemotely } from "./remote.ts";
import { RegistryClient } from "./registry.ts";
import { imageSourceHash } from "./source-hash.ts";

import type { BuildMethod, ImageRecipe } from "./detect.ts";
import type { Docker } from "./docker.ts";
import type { ArmDeps, CloudProfile, EnvValue, ImageStep, Stage } from "@azine/engine";

/** The image a deploy pushed, or found already pushed. */
export type BuiltImage = {
  /** `<loginServer>/azine/<projectId>/<app>:<sourceHash>-<envHash>`, marked as a rebuild's after `--rebuild`. */
  reference: string;
  sourceHash: string;
  /** The hash of every env key name and value the build got. */
  envHash: string;
  /** False when the tag was already in the registry and the build was skipped. */
  built: boolean;
  /** The digest of the manifest the registry holds under the tag; null for one a private registry holds, which nothing outside its network can read. */
  digest: string | null;
  /** The ACR Tasks run that built it in Azure; absent for a local build, or none. */
  runId?: string;
  /** Set when the tag held another digest than this build's push right after it. */
  tagMoved?: TagMoved;
};

/**
 * A tag that held another digest than the build's own push when azine read
 * it right after: the tag as `<login server>/<repository>:<tag>`
 * in the registry the build pushed to (the staging registry for a private
 * one), that registry's login server, the digest the build's push reported
 * and the one the tag held.
 */
export type TagMoved = { tag: string; registry: string; pushed: string; holds: string };

export type ImageBuild = {
  folder: string;
  projectId: string;
  /** The Stage the image is for: a Preview's go to a repository of their own (`imageRepository`). */
  stage: Stage;
  app: string;
  recipe: ImageRecipe;
  /** How the Route builds the App, which the image's key holds beside its source tree. */
  how: BuildMethod;
  /** The Project's azine.json, left out of the source tree's hash: the image never reads it. */
  link: string;
  /** Where the image is built, with what that location builds on: the Docker found for `local`. */
  at: { location: "local"; docker: Docker } | { location: "remote" };
  cloud: CloudProfile;
  /** What the registry and ACR Tasks calls run with; its clock waits between reads of a build in Azure. */
  deps: ArmDeps;
  env: Record<string, string | undefined>;
  /** Every env key the build gets as a BuildKit secret, with the value the App has after this deploy. */
  buildEnv: EnvValue[];
  /** `--rebuild`: the deploy's ID, which marks the image's tag; null to reuse an image of this code and env. */
  rebuild: { deployId: string } | null;
  /** The env hash of the image the App runs, null for none: a Dockerfile build for another one, or with none running, skips BuildKit's cache, which never notices a secret's value change. */
  runningEnvHash: string | null;
  /** Aborted when the person cancels the deploy: the build is stopped. */
  signal: AbortSignal;
  /**
   * The deploy's own folder for docker's throwaway registry login, removed
   * after the build, and with the deploy's state file if the build is killed.
   */
  scratch: string;
  /**
   * Each build started, until it settles: a deploy that fails elsewhere
   * ends before its build has tidied up (a run in Azure cancelled), so the
   * driver waits for these before it exits.
   */
  builds?: Set<Promise<unknown>>;
  /** Told what a build in Azure learned of the subscription: Azure refused ACR Tasks there, or a run went through. */
  tasksAnswer?: (answer: "ran" | "refused") => Promise<void>;
};

/** What a builder builds and where it pushes it, whatever its location. */
export type ImagePush = {
  /** The registry's login server: the deploy's registry, or the staging registry that feeds a private one. */
  loginServer: string;
  /** The repository the image goes to, as the builder pushes to it (the registry front on floci). */
  target: string;
  /** The repository inside the registry (`azine/<projectId>/<app>`). */
  repository: string;
  /** The registry's resource ID, which a build in Azure runs in. */
  registryId: string;
  /** Whether this deploy made that registry: a build in Azure there is run again while Azure can't look up its name yet. */
  registryCreated: boolean;
  /** Whether the build cache goes to the registry beside the image (`:buildcache`); never for a staging registry, nor for production in a registry not in ABAC mode (the image target's `buildCache`). */
  remoteCache: boolean;
  /** The tags the image is pushed under, and the env hash the build's secrets have. */
  image: { tags: string[]; envHash: string };
  /** The registry's refresh token, from the ARM-to-ACR token exchange. */
  refreshToken: string;
};

/**
 * What a builder leaves: the digest of the manifest its push sent, as
 * BuildKit reported it (a local build's metadata file, local.ts; a build
 * in Azure's log, remote.ts), `null` when it reported none, and for a
 * build in Azure its run's ID.
 */
export type Pushed = { digest: string | null; runId?: string };

/** Builds and pushes the image where the deploy chose. */
function buildAndPush(build: ImageBuild, push: ImagePush): Promise<Pushed> {
  const building = buildAt(build, push);

  const settled = building.then(
    () => undefined,
    () => undefined,
  );

  build.builds?.add(settled);
  void settled.then(() => build.builds?.delete(settled));

  return building;
}

/** The builder of the location the deploy chose. */
async function buildAt(build: ImageBuild, push: ImagePush): Promise<Pushed> {
  if (build.at.location === "local") return buildLocally(build, build.at.docker, push);

  const ran = await buildRemotely(build, push).catch(async (error: Error) => {
    // Azure refused the run on this subscription: the next build question greys In Azure out. Remembering it never hides the refusal.
    if (error instanceof AzineError && error.code === "REMOTE_BUILD_UNSUPPORTED" && error.details?.azureCode === "TasksOperationsNotAllowed") await build.tasksAnswer?.("refused").catch(() => undefined);

    throw error;
  });

  await build.tasksAnswer?.("ran").catch(() => undefined);

  return ran;
}

/** How long a registry may refuse a login a grant the deploy just gave it: the same wait as destroy's wipe (observed: the Catalog Lister took about 75 s). */
const grantSettles = { every: 15_000, within: 180_000 };

/**
 * Looks `repository:tag` up in a registry where this deploy just gave the
 * login its push grant, or widened it: a 401 then is the
 * grant not reaching the registry yet (observed 2026-11-29: a lookup 3 s
 * after a new Repository Contributor answered 401), waited out for up to
 * 3 minutes. Any other refusal, or one after that, fails as before.
 */
async function grantSettled(build: ImageBuild, client: RegistryClient, refreshToken: string, repository: string, tag: string): Promise<string | null> {
  for (let waited = 0; ; waited += grantSettles.every) {
    try {
      return await client.digestOf(refreshToken, repository, tag);
    } catch (error) {
      if (waited >= grantSettles.within || !(error instanceof AzineError) || error.details?.["status"] !== 401) throw error;

      build.deps.logger.log("info", "build.waiting-for-grant", { repository, waited });
      await pause(build.deps.clock, grantSettles.every, build.signal);
    }
  }
}

/**
 * Builds and pushes where this deploy just gave the login its push grant, or
 * widened it: a pull lookup can answer before the push right reaches the
 * registry (observed 2026-11-29: lookup 404, then BuildKit's push refused
 * insufficient_scope 1 s later), so a push refused for the login's rights is
 * built again every 15 s, from BuildKit's cache, for up to 3 minutes.
 */
async function pushSettled(build: ImageBuild, push: ImagePush, granted: boolean): Promise<Pushed> {
  for (let waited = 0; ; waited += grantSettles.every) {
    try {
      return await buildAndPush(build, push);
    } catch (error) {
      if (!granted || waited >= grantSettles.within || !(error instanceof AzineError) || error.details?.["pushRefused"] !== true) throw error;

      build.deps.logger.log("info", "build.waiting-for-grant", { repository: push.repository, waited });
      await pause(build.deps.clock, grantSettles.every, build.signal);
    }
  }
}

/**
 * How long a tag may stay unseen right after its push: the registry
 * answered the read 404 0.3 s after BuildKit's push of a new repository
 * (observed 2026-11-30). A plain docker push showed no lag in 22 tries,
 * so the minute is insurance, not a measured lag.
 */
const tagSettles = { every: 2_000, within: 60_000 };

/**
 * The digest of what the build just pushed, read through `lookup`: a 404
 * (null) is read again every 2 s for up to a minute, logged as
 * `build.waiting-for-tag`; still none after that is null.
 */
export async function pushedDigest(deps: Pick<ArmDeps, "clock" | "logger">, signal: AbortSignal, repository: string, tag: string, lookup: () => Promise<string | null>): Promise<string | null> {
  for (let waited = 0; ; waited += tagSettles.every) {
    const digest = await lookup();

    if (digest !== null || waited >= tagSettles.within) return digest;

    deps.logger.log("info", "build.waiting-for-tag", { repository, tag, waited });
    await pause(deps.clock, tagSettles.every, signal);
  }
}

/**
 * The digest a deploy pins after its own push: the one the
 * builder's push reported (`reported`), not what the tag holds by then,
 * since where a pull request's run can push to the whole registry, a push
 * to the same tag right after the deploy's would otherwise be what
 * production runs. The tag is still read through `lookup`, as
 * `pushedDigest` waits for it: the registry answers for the push before a
 * revision pulls it, and a tag that holds another digest than the push's
 * is logged as `build.tag-moved` and answered as `holds`, for the deploy's
 * notice. A builder that reported none leaves the
 * tag's digest, logged as `build.digest-from-tag`.
 */
export async function digestAfterPush(
  deps: Pick<ArmDeps, "clock" | "logger">,
  signal: AbortSignal,
  image: { repository: string; tag: string },
  reported: string | null,
  lookup: () => Promise<string | null>,
): Promise<{ digest: string | null; holds: string | null }> {
  const held = await pushedDigest(deps, signal, image.repository, image.tag, lookup);

  if (reported === null) {
    deps.logger.log("warn", "build.digest-from-tag", image);

    return { digest: held, holds: null };
  }

  if (held === null) return { digest: null, holds: null };

  if (held === reported) return { digest: reported, holds: null };

  deps.logger.log("warn", "build.tag-moved", { ...image, pushed: reported, holds: held });

  return { digest: reported, holds: held };
}

/** The moved tag an image's result carries, when `digestAfterPush` found another digest under it. */
function tagMovedOf(loginServer: string, image: { repository: string; tag: string }, pushed: string, holds: string | null): { tagMoved?: TagMoved } {
  return holds === null ? {} : { tagMoved: { tag: `${loginServer}/${image.repository}:${image.tag}`, registry: loginServer, pushed, holds } };
}

/**
 * The deploy's image step: names the image by its key (the source tree's
 * hash and the env's), skips the build when the registry already holds
 * that tag and the target lets it run (`reuse`: never production in a
 * registry not in ABAC mode), otherwise builds where the deploy chose for `linux/amd64` and
 * pushes the image and its build cache under `azine/<projectId>/<app>`
 * (no registry build cache, read or written, for that same production:
 * the target's `buildCache`). The digest it answers after
 * a build is the one the build's push reported (`digestAfterPush`).
 * For a private registry it builds and pushes to the staging registry
 * every time (staging is never trusted for reuse), with no build cache
 * there (only the builder's own), unless a revision of the App ran this very tag from the private registry
 * already: then nothing is built and the digest is null.
 * `--rebuild` builds whatever the registry holds, under the key and a tag
 * of its own marked with the deploy, which the App then runs (the same tag
 * would make no new revision); asked again in the same deploy, that tag is
 * found. `onImage` receives the result; the engine gets where the image is
 * and its digest.
 */
export function imageStep(build: ImageBuild, onImage: (image: BuiltImage) => void): ImageStep {
  return async (registry, stop) => {
    // The deploy's own stop, or the engine's once the deploy failed elsewhere.
    const stoppable = { ...build, signal: AbortSignal.any([build.signal, stop]) };
    const sourceHash = await imageSourceHash(build.folder, build.how, build.link, build.env);
    const env = await envHash(build.buildEnv);
    const key = imageKey(sourceHash, env);
    const tag = build.rebuild === null ? key : rebuildTag(key, build.rebuild.deployId);
    const repository = imageRepository(build.projectId, build.stage, build.app);
    const client = new RegistryClient(registry.loginServer, build.cloud, build.deps.credential, build.deps.fetch, "deploy");
    const target = `${build.cloud.registryImagePrefix(registry.loginServer)}/${repository}`;

    if (registry.kind === "staging") {
      // Named where the App runs it from: the private registry.
      const reference = `${registry.runsFrom}/${repository}:${tag}`;

      if (registry.ran.some((image) => image.repository === repository && image.tag === tag)) {
        build.deps.logger.log("info", "build.skipped", { image: reference });
        onImage({ reference, sourceHash, envHash: env, built: false, digest: null });

        return { repository, tag, digest: null, ownDigest: false };
      }

      const refreshToken = await client.refreshToken();

      if (registry.granted) await grantSettled(stoppable, client, refreshToken, repository, tag);

      const { digest: reported, ...ran } = await pushSettled(stoppable, { loginServer: registry.loginServer, target, repository, registryId: registry.id, registryCreated: registry.created, remoteCache: false, image: { tags: [tag], envHash: env }, refreshToken }, registry.granted);

      const { digest, holds } = await digestAfterPush(build.deps, stoppable.signal, { repository, tag }, reported, () => client.digestOf(refreshToken, repository, tag));

      if (digest === null) throw new AzineError("AZURE_OPERATION_FAILED", `The staging registry ${registry.loginServer} doesn't hold ${repository}:${tag} right after the push`, { retryable: true });

      build.deps.logger.log("info", "image.pushed", { image: `${registry.loginServer}/${repository}:${tag}`, digest, built: true });
      // The tag that moved is the staging registry's: the private registry gets the image by its digest.
      onImage({ reference, sourceHash, envHash: env, built: true, digest, ...ran, ...tagMovedOf(registry.loginServer, { repository, tag }, digest, holds) });

      return { repository, tag, digest, ownDigest: true };
    }

    const refreshToken = await client.refreshToken();
    const reference = `${registry.loginServer}/${repository}:${tag}`;
    // Production in a registry not in ABAC mode never runs what is there: a Preview's CI could have pushed it.
    const found = !registry.reuse ? null : registry.granted ? await grantSettled(stoppable, client, refreshToken, repository, tag) : await client.digestOf(refreshToken, repository, tag);

    if (found !== null) {
      build.deps.logger.log("info", "build.skipped", { image: reference });
      build.deps.logger.log("info", "image.pushed", { image: reference, digest: found, built: false });
      onImage({ reference, sourceHash, envHash: env, built: false, digest: found });

      return { repository, tag, digest: found, ownDigest: false };
    }

    // Production in a registry not in ABAC mode takes no layer from the registry's cache either: a Preview's CI could have written it.
    const { digest: reported, ...ran } = await pushSettled(stoppable, { loginServer: registry.loginServer, target, repository, registryId: registry.id, registryCreated: registry.created, remoteCache: registry.buildCache, image: { tags: [...new Set([tag, key])], envHash: env }, refreshToken }, registry.granted);

    const { digest, holds } = await digestAfterPush(build.deps, stoppable.signal, { repository, tag }, reported, () => client.digestOf(refreshToken, repository, tag));

    if (digest === null) throw new AzineError("AZURE_OPERATION_FAILED", `The registry ${registry.loginServer} doesn't hold ${reference} right after the push`, { retryable: true });

    build.deps.logger.log("info", "image.pushed", { image: reference, digest, built: true });
    onImage({ reference, sourceHash, envHash: env, built: true, digest, ...ran, ...tagMovedOf(registry.loginServer, { repository, tag }, digest, holds) });

    return { repository, tag, digest, ownDigest: true };
  };
}
