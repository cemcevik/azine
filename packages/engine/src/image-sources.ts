import { isJob } from "./app-object.ts";
import { defaultTarget, targetNamed } from "./target.ts";

import type { AppSort } from "./app-object.ts";
import type { PushedImage } from "./target.ts";
import type { TargetName } from "./target-names.ts";

// Where each App's image comes from in a deploy: jobs with the same folder
// share one build per deploy, the first web App's when it has one, while
// each web App builds its own (a copy from `app add` has build-time values
// of its own); a `--from`
// job builds nothing, running its App's image. Plain data, so the
// dashboard works out the same answer the CLI does.

/** An App's entry as far as its image goes: its folder, the App a `--from` job runs the image of, its kind and Target, and the commands its image is built with. */
export type ImageEntry = { name: string; path: string; from?: string | undefined; kind?: AppSort | undefined; target?: TargetName | undefined; buildCommand?: string | undefined; startCommand?: string | undefined };

/**
 * Where one App's image comes from: `builds`, its own build; `runs`, the
 * image another App ends the deploy with, `folder` for an App or job
 * sharing its folder's build, `from` for a `--from` job.
 */
export type ImageSource = { builds: true } | { runs: string; why: "folder" | "from" };

/**
 * An App as far as whether a job's `from` may name it: its kind (or the
 * Plan side's `job`), the App it runs the image of, its Target and where it
 * moved. `from` is any value azine.json holds, read before its schema: one
 * there at all makes the App a `--from` job.
 */
export type FromCandidate = { name: string; kind?: AppSort | undefined; job?: object | undefined; from?: unknown; target?: TargetName | undefined; movedTo?: string | undefined };

/**
 * Why a job's `from` can't name an App: `missing`, no App has that name;
 * `job`, it names a job, built from its own folder or a `--from` job;
 * `functionApp`, an App whose Target runs no image; `moved`, an App that
 * moved to another Target, which azine doesn't deploy again.
 */
export type FromSourceProblem = "missing" | "job" | "functionApp" | "moved";

/**
 * What stops a job's `from` naming `from` among `apps`: the first of
 * `missing`, `job`, `functionApp`, `moved` that holds, or null for a web App
 * on Container Apps, whose image a job runs. Each front end words it: `job
 * add --from` refuses all four, reading azine.json all but `moved`.
 */
export function fromSourceProblem(apps: readonly FromCandidate[], from: string): FromSourceProblem | null {
  const source = apps.find((app) => app.name === from);

  if (source === undefined) return "missing";

  if (isJob(source) || source.from !== undefined) return "job";

  if (!targetNamed(source.target ?? defaultTarget).runsImage) return "functionApp";

  if (source.movedTo !== undefined) return "moved";

  return null;
}

/** What makes two Apps' builds one: the same folder built with the same commands, into an image (a Function App has none). */
function folderKey(entry: ImageEntry): string | null {
  if (entry.from !== undefined || !targetNamed(entry.target ?? defaultTarget).runsImage) return null;

  return JSON.stringify([entry.path, entry.buildCommand ?? null, entry.startCommand ?? null]);
}

/**
 * Each entry's build key, by its name: its folder's, but a second web App of
 * one folder (a copy from `app add`) gets one of its own, so it never shares
 * a build; a job shares the first web App's.
 */
function buildKeys(entries: ImageEntry[]): Map<string, string | null> {
  const webApps = new Set<string>();

  return new Map(
    entries.map((entry) => {
      const key = folderKey(entry);

      if (key === null || isJob(entry)) return [entry.name, key];

      const first = !webApps.has(key);

      webApps.add(key);

      return [entry.name, first ? key : JSON.stringify([key, entry.name])];
    }),
  );
}

/**
 * Each App's image source, by its name: the first of the Apps sharing a
 * build (in `entries`' order, azine.json's) builds it and the others run
 * its image; a `--from` job runs its App's. An App alone builds its own.
 */
export function imageSources(entries: ImageEntry[]): Map<string, ImageSource> {
  const keys = buildKeys(entries);
  const builders = new Map<string, string>();
  const sources = new Map<string, ImageSource>();

  for (const entry of entries) {
    if (entry.from !== undefined) {
      sources.set(entry.name, { runs: entry.from, why: "from" });

      continue;
    }

    const key = keys.get(entry.name) ?? null;
    const builder = key === null ? undefined : builders.get(key);

    if (key !== null && builder === undefined) builders.set(key, entry.name);

    sources.set(entry.name, builder === undefined ? { builds: true } : { runs: builder, why: "folder" });
  }

  return sources;
}

/**
 * The Apps a deploy of `named` deploys, in `entries`' order: each one
 * named, every App or job sharing a build with one of them, and every
 * `--from` job of one of them, so none runs another version of the code.
 * A `--from` job named alone brings nothing: it runs the image its App
 * runs now.
 */
export function withCompanions(entries: ImageEntry[], named: string[]): string[] {
  const keys = buildKeys(entries);
  const taken = new Set(named);

  for (let grew = true; grew; ) {
    grew = false;

    for (const entry of entries) {
      if (taken.has(entry.name)) continue;

      const key = keys.get(entry.name) ?? null;
      const sharesBuild = key !== null && entries.some((other) => taken.has(other.name) && keys.get(other.name) === key);
      const followsApp = entry.from !== undefined && taken.has(entry.from);

      if (sharesBuild || followsApp) {
        taken.add(entry.name);
        grew = true;
      }
    }
  }

  return entries.flatMap((entry) => (taken.has(entry.name) ? [entry.name] : []));
}

/**
 * The order a deploy goes through `names`: each App whose image comes from
 * one later in the deploy (a `--from` job listed before its App) moves to
 * just after that App; every other App keeps its place. An App whose source
 * isn't in the deploy runs the image the source runs now, so it waits for
 * nothing.
 */
export function deployOrder(names: string[], sources: ReadonlyMap<string, ImageSource>): string[] {
  const inDeploy = new Set(names);
  const order: string[] = [];
  const waiting = new Map<string, string[]>();

  const place = (name: string) => {
    order.push(name);

    for (const follower of waiting.get(name) ?? []) place(follower);
    waiting.delete(name);
  };

  for (const name of names) {
    const source = sources.get(name);
    const runs = source !== undefined && "runs" in source && inDeploy.has(source.runs) ? source.runs : null;

    if (runs !== null && !order.includes(runs)) waiting.set(runs, [...(waiting.get(runs) ?? []), name]);
    else place(name);
  }

  // A source never placed would be a loop azine.json can't hold (link.ts refuses `from` naming a job): its followers keep their order at the end.
  for (const followers of waiting.values()) order.push(...followers);

  return order;
}

/** An image reference's repository, tag and digest (`<server>/azine/<projectId>/<app>:<tag>[@sha256:…]`), as a registry names them; null for one that isn't the Project's. */
export function imageParts(reference: string): { repository: string; tag: string; digest: string | null } | null {
  const [name = "", digest] = reference.split("@");
  const at = name.indexOf("/azine/");
  const colon = name.lastIndexOf(":");

  if (at === -1 || colon < at) return null;

  return { repository: name.slice(at + 1, colon), tag: name.slice(colon + 1), digest: digest ?? null };
}

/**
 * The digest a Container App or Job runs its image by: an image this deploy
 * built and pushed, or imported with `Force`, by the digest its push or
 * import gave, so a redeploy of unchanged code whose build came out another
 * digest moves to it (observed 2026-12-05: a Railpack rebuild under the same
 * tag left the App on the old digest). Otherwise (an image reused, or one
 * whose tag was already in a private registry) by the one a reference the App
 * already ran with this repository and tag names (`held`, the serving one
 * first), so a tag someone else overwrote doesn't move it; else by the one
 * the registry holds under the tag; null with neither (an image reused from a
 * private registry that no revision pinned).
 */
export function pinnedDigest(image: PushedImage, held: (string | null)[]): string | null {
  if (image.ownDigest && image.digest !== null) return image.digest;

  const same = held.flatMap((reference) => {
    const parts = reference === null ? null : imageParts(reference);

    return parts !== null && parts.repository === image.repository && parts.tag === image.tag && parts.digest !== null ? [parts.digest] : [];
  });

  return same[0] ?? image.digest;
}

/**
 * The reference a Container App or Job runs its image by,
 * `<prefix>/<repository>:<tag>@<digest>`: pinned, so a later push to the same
 * tag (a pull request's run can push to production's registry) never changes
 * what a new revision pulls; the digest is `pinnedDigest`'s, and with none,
 * the tag alone. Azure runs a tag and digest together and pulls by the digest
 * (real Azure, 2026-11-29).
 */
export function pinnedReference(prefix: string, image: PushedImage, held: (string | null)[]): string {
  const digest = pinnedDigest(image, held);

  return `${prefix}/${image.repository}:${image.tag}${digest === null ? "" : `@${digest}`}`;
}
