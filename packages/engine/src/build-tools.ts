import { z } from "zod";

import { nameOf } from "./arm/resources.ts";
import { retryThroughRefusals } from "./deps.ts";
import { AzineError } from "./errors.ts";
import { importApiVersion } from "./import.ts";

import type { ArmClient } from "./arm/client.ts";
import type { Clock, Logger } from "./deps.ts";
import type { ErrorDetails } from "./errors.ts";
import type { PlanItem } from "./plan.ts";

// Build tools: what a build in Azure runs on, copied into the registry the
// run pushes to, so a run never pulls them from a public registry that may
// throttle Azure's shared addresses (observed: Docker Hub and ECR Public
// both answered 429 now and then). Each is imported by its pinned digest
// and lands under a tag that carries the pin; azine checks for that tag,
// and the Task names the image by it. A new pin is a new tag, and a tag is
// never overwritten (import `mode: NoForce`). Referencing the copy by tag,
// not by `@<digest>`, is deliberate: a registry fed
// from a containerd image store (floci's, in the tests) holds a platform's
// manifest, not the pinned index, under another digest, so a tag carrying
// the pin is the one name that holds everywhere.
//
// By tag still, after naming each tool by digest was looked at (an
// identity with AcrPush on the whole registry can push over these tags).
// What was read: on Azure the import keeps the source's index and its
// digest, for all three tools: every recorded read of a tool's tag answers
// the pin as `Docker-Content-Digest`, an OCI image index (real Azure,
// 2026-11-30),
// and Learn's "Import container images to a container registry" says an
// import of a multi-architecture image copies every platform of its
// manifest list (read 2026-12-11). What stops it: the Task's text is what
// every recording of a build in Azure holds (a re-recording, with the
// user), and floci's registry still holds another digest under each tag,
// as above.
//
// The docker.io tools come from azine's own byte-identical copies on
// ghcr.io, made by scripts/copy-build-tools.ts at the same pins: Docker
// Hub gives anonymous pulls 100 per 6 hours per IPv4 address, one per
// architecture of a multi-arch image
// (docs.docker.com/docker-hub/usage/pulls/, read 2026-11-30), Azure's
// import pulls anonymously from addresses other imports share (a guess),
// and three first builds an hour apart stopped on that limit (observed
// 2026-11-30). No other registry holds them at their pins. Under a
// personal account until the public release, moved then.

/** One build tool: where it is imported from, by digest, and the tag its copy gets. */
export type BuildTool = {
  /** The repository's last part under `azine/build-tools/`. */
  name: "docker-cli" | "buildkit" | "railpack-frontend";
  /** The public registry it comes from, as `importImage`'s `source.registryUri` names it. */
  registryUri: string;
  /** `<repository>@sha256:<digest>` in that registry: the pin. */
  sourceImage: string;
  /**
   * Where azine's own copy on ghcr.io was copied from, by the same digest
   * (`scripts/copy-build-tools.ts`): the image as Docker Hub names it. None
   * for a tool imported from its own publisher.
   */
  copiedFrom?: string;
  /** The tag the copy gets: the source's tag and the pin's first 12 hex, so a new pin is a new tag. */
  tag: string;
};

/**
 * The pins: `docker:27-cli` (created
 * 2025-02-12), `moby/buildkit:buildx-stable-1` as of 2026-10-06 (two weeks
 * old or more, as compose.yaml's images are), and Railpack's frontend the
 * local build pins (build/local.ts, Railpack 0.42.0). Bump each with a new
 * tag. The digests are the images' indexes, as `docker image inspect`
 * names them after a pull (`RepoDigests`). A tool with `copiedFrom` is
 * copied to ghcr.io at its new pin with scripts/copy-build-tools.ts before
 * the new tag ships.
 */
export const buildTools: readonly BuildTool[] = [
  { name: "docker-cli", registryUri: "ghcr.io", sourceImage: "cemcevik/azine-build-tools/docker-cli@sha256:851f91d241214e7c6db86513b270d58776379aacc5eb9c4a87e5b47115e3065c", tag: "27-cli-851f91d24121", copiedFrom: "docker.io/library/docker" },
  { name: "buildkit", registryUri: "ghcr.io", sourceImage: "cemcevik/azine-build-tools/buildkit@sha256:b059f8d7226d0b326bc871af489a5dddf65e36af4d20d14251b072974d9ee87c", tag: "buildx-stable-1-b059f8d7226d", copiedFrom: "docker.io/moby/buildkit" },
  { name: "railpack-frontend", registryUri: "ghcr.io", sourceImage: "railwayapp/railpack-frontend@sha256:a42a12399fa9e83a09e475f69dbf8a45a8a74ea38a4485fcb401356d84317a14", tag: "v0.42.0-a42a12399fa9" },
];

/** Where the build tools live in a registry. */
export const buildToolsPrefix = "azine/build-tools/";

/** A build tool's repository in the registry. */
export function buildToolRepository(tool: Pick<BuildTool, "name">): string {
  return `${buildToolsPrefix}${tool.name}`;
}

/** A build tool's copy as `<repository>:<tag>`, as the Task names it after the registry's login server. */
export function buildToolImage(name: BuildTool["name"]): string {
  const tool = buildTools.find((entry) => entry.name === name);

  if (tool === undefined) throw new Error(`No build tool ${name}`);

  return `${buildToolRepository(tool)}:${tool.tag}`;
}

/**
 * The Plan's row for the build tools a registry lacks: after the
 * registry, `+`, its ownership null as a provider's (the tools are no Project's resource), naming the missing
 * tools. None when nothing is missing.
 */
export function buildToolsItem(registry: Pick<PlanItem, "id" | "name">, missing: readonly BuildTool["name"][]): PlanItem | null {
  if (missing.length === 0) return null;

  return { kind: "build-tools", id: `${registry.id}/repositories/${buildToolsPrefix}`, name: "azine/build-tools", ownership: null, action: "create", symbol: "+", tools: [...missing], into: registry.name };
}

/**
 * How long copying the build tools waits out refusals before it gives up,
 * counted from the first refusal, across all the tools of one deploy: a
 * source that throttles Azure's shared addresses throttles every tool it
 * serves.
 */
const buildToolsRetryMs = 3 * 60_000;

/** The wait before the next try: 10 s, doubling, at most 60 s (10, 20, 40, 60, then past the three minutes). */
function retryWait(attempt: number): number {
  return Math.min(10_000 * 2 ** (attempt - 1), 60_000);
}

/** Azure's code as an ARM refusal carries it in its details. */
const refusalDetails = z.object({ azureCode: z.string() });

/** Why an import may go through on a later try: the source's rate limit, or Azure failing in a way that says to try again. */
type ImportRefusal = "rate-limit" | "failed";

/**
 * Whether a failed import is worth trying again. A public registry's rate
 * limit, relayed in the failed import's message: Docker Hub's `429
 * TOOMANYREQUESTS … You have reached your unauthenticated pull rate limit`
 * and ECR Public's `429 Rate exceeded` (observed 2026-11-16, az acr
 * import). The failed import's poll is HTTP 429, code InvalidParameters,
 * Docker Hub's answer in the message ("An error occurred when getting
 * manifest. StatusCode: 429, Reason: Too Many Requests, Details:
 * {…TOOMANYREQUESTS…}": observed 2026-11-18), so the message decides and
 * a 429 status counts too. ghcr.io's own refusal has not been seen from
 * Azure and can't be provoked on demand: a 429 poll in any wording counts.
 * Otherwise a failure the ARM client calls retryable: throttling or a
 * server error that outlasted its own tries, an operation still running
 * past its wait.
 * A connection of this machine's that drops stays NETWORK_UNREACHABLE, as
 * everywhere else.
 */
function refusalOf(error: Error): ImportRefusal | null {
  if (!(error instanceof AzineError)) return null;

  if (/toomanyrequests|rate exceeded|rate limit|\b429\b/i.test(error.message) || error.details?.status === 429) return "rate-limit";

  if (error.code === "AZURE_OPERATION_FAILED" && error.retryable) return "failed";

  return null;
}

/** What copying the build tools runs with besides ARM: the clock its waits go by, the log its waits are told in (under the step's progress ID), and a cancel. */
type BuildToolsRun = { clock: Clock; logger: Logger; stepId: string; signal?: AbortSignal | undefined };

/**
 * Copies the named build tools into the registry with `importImage`, one at
 * a time, each from its public registry by digest under its pin-carrying
 * tag, never overwriting (`NoForce`). The body as `az acr import --source
 * docker.io/library/docker@sha256:…` sends it (az 2.91.0's
 * `acr/import.py`: `ImportSource(registry_uri=…, source_image=…)`, read
 * 2026-11-16), as run against real Azure. A tag already there counts as
 * copied: an earlier deploy copied it.
 *
 * A refused import (`refusalOf`) is tried again after a wait, each wait
 * logged as `build-tools.waiting` (the source, why, when it tries next)
 * and each new try as `build-tools.trying`, for the progress row. Once the
 * next try would start more than three minutes after the first refusal, it
 * stops with `BUILD_TOOLS_UNAVAILABLE` naming the source; the tools copied
 * before stay in the registry, so the next deploy copies only the rest.
 */
export async function importBuildTools(arm: ArmClient, registryId: string, names: readonly BuildTool["name"][], at: BuildToolsRun): Promise<void> {
  let deadline: number | null = null;
  let attempt = 0;

  for (const tool of buildTools.filter((entry) => names.includes(entry.name))) {
    const body = { source: { registryUri: tool.registryUri, sourceImage: tool.sourceImage }, targetTags: [`${buildToolRepository(tool)}:${tool.tag}`], mode: "NoForce" };

    await retryThroughRefusals(at.clock, at.signal, {
      send: () =>
        arm.post(`${registryId}/importImage`, importApiVersion, body, z.unknown()).then(
          () => ({ done: null }),
          (error: Error) => {
            if (/already exists/i.test(error.message)) return { done: null };

            const refusal = refusalOf(error);

            if (refusal === null) throw error;

            return { refused: { refusal, failure: error } };
          },
        ),
      // The waits grow across the tools, and the three minutes count from the first refusal of any.
      waitFor: ({ refusal, failure }) => {
        attempt += 1;
        deadline ??= at.clock.now() + buildToolsRetryMs;

        const wait = retryWait(attempt);

        if (at.clock.now() + wait > deadline) throw unavailable(tool, registryId, refusal, failure);

        return wait;
      },
      waiting: ({ refusal, failure }, _next, retryAt) => {
        at.logger.log("info", "build-tools.waiting", {
          id: at.stepId,
          tool: tool.name,
          source: tool.registryUri,
          reason: refusal,
          retryAt: new Date(retryAt).toISOString(),
          message: failure.message,
        });
      },
      trying: () => at.logger.log("info", "build-tools.trying", { id: at.stepId, tool: tool.name, source: tool.registryUri }),
    });
  }
}

/** The tool's image as its publisher names it, by its tag rather than its digest: `docker:27-cli`, `moby/buildkit:buildx-stable-1`, also for azine's copy on ghcr.io. */
function shownSource(tool: BuildTool): string {
  const repository = (tool.copiedFrom?.replace(/^docker\.io\//, "") ?? tool.sourceImage.slice(0, tool.sourceImage.indexOf("@"))).replace(/^library\//, "");

  return `${repository}:${tool.tag.slice(0, tool.tag.lastIndexOf("-"))}`;
}

/** `BUILD_TOOLS_UNAVAILABLE` for the tool whose import still failed: retryable, as the code is, since a rate limit passes. */
function unavailable(tool: BuildTool, registryId: string, refusal: ImportRefusal, failure: Error): AzineError {
  const registryName = nameOf(registryId);
  const why = refusal === "rate-limit" ? `${tool.registryUri} kept refusing it for its rate limit` : "Azure kept failing to copy it";
  const details: ErrorDetails = { source: tool.registryUri, registry: registryName, tool: tool.name };
  const refused = failure instanceof AzineError ? refusalDetails.safeParse(failure.details) : null;

  if (refused?.success === true) details.azureCode = refused.data.azureCode;

  return new AzineError("BUILD_TOOLS_UNAVAILABLE", `Could not copy the build tool ${shownSource(tool)} from ${tool.registryUri} into ${registryName}: ${why} for about three minutes. The build tools already copied stay there`, {
    next: { kind: "build-tools-later", source: tool.registryUri, registry: registryName },
    details,
    cause: failure,
  });
}
