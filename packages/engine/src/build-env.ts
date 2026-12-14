// The build's env: every key the App will have after the deploy goes to the
// build, and the image is named by its source tree and a hash of those keys,
// so a changed value builds again and anything else reuses the image. The CLI
// runs the build; the engine says what it gets.

import { byName } from "./env-change.ts";
import { shortHash } from "./names.ts";
import { madeForProject } from "./plan.ts";

import type { RanImage } from "./apply.ts";
import type { ArmClient } from "./arm/client.ts";
import type { AzureEnv } from "./env-change.ts";
import type { EnvValue } from "./env-files.ts";
import type { AppIdentity } from "./plan.ts";
import type { EnvApp, Target } from "./target.ts";

/**
 * The env of an App of this Project as Azure has it, read through the
 * Target it runs on with its values (a Container App's secrets,
 * `listSecrets`): what a later deploy diffs the files against and builds
 * with. Null when the App doesn't exist, never ran (a failed create,
 * created again as on a first deploy), or wasn't made by this Project (its
 * values are never read; the Plan refuses it). A login refused the values
 * is PERMISSION_DENIED, before anything is written.
 */
export async function readAppEnv(arm: ArmClient, target: Target, app: Pick<EnvApp, "id" | "name">, project: AppIdentity): Promise<AzureEnv | null> {
  const read = await target.env.read(arm, { ...app, app: project.app });

  if (read === null || !madeForProject(read.tags, project.projectId)) return null;

  return read.values();
}

/**
 * The keys an App runs with and their values, as the build gets them:
 * every env var of its container but `PORT`, a secret-backed one with the
 * secret's value; a key whose value azine can't read (a Key Vault
 * reference) is left out.
 */
export function buildValuesOf(azure: AzureEnv): EnvValue[] {
  return azure.keys.flatMap((key) => (key.value === null ? [] : [{ name: key.name, value: key.value }]));
}

/** The tag an image reference names (`…/app:<tag>`, or `…/app:<tag>@sha256:…` as azine names it), or null for one without. */
export function tagOf(image: string): string | null {
  const name = image.split("@")[0] ?? "";
  const last = name.split("/").at(-1) ?? "";
  const colon = last.lastIndexOf(":");

  return colon === -1 ? null : last.slice(colon + 1);
}

/** The image `image` names, as a run from the registry whose images start with `prefix`: its repository, tag and digest; none for an image from elsewhere or without a tag. */
export function ranImageOf(image: string, prefix: string): RanImage[] {
  const [name = "", digest = null] = image.startsWith(prefix) ? image.slice(prefix.length).split("@") : [];
  const [repository = "", tag = ""] = name.split(":");

  return repository === "" || tag === "" ? [] : [{ repository, tag, digest }];
}

/**
 * The env hash the image the App runs was built with, from its tag
 * (`<source>-<env>`, or a rebuild's); null for an image azine didn't name.
 */
export function runningEnvHash(azure: AzureEnv): string | null {
  const tag = tagOf(azure.image ?? "") ?? "";
  const [, env] = tag.split(rebuildMark)[0]?.split("-") ?? [];

  return env !== undefined && new RegExp(`^[0-9a-f]{${envHashLength}}$`).test(env) ? env : null;
}

/** How many hex characters of the SHA-256 the env hash keeps: 128 bits, so a tag stays under Docker's 128 characters with a SHA-256 source hash. */
const envHashLength = 32;

/** What a `--rebuild`'s tag adds to the image key, so the App gets a new revision with the new image. */
const rebuildMark = "-rebuild-";


/**
 * A hash of every key name and value given to the build, in name order,
 * as lowercase hex. The same keys give the same hash on any machine; it
 * names the image, so no value can be read back from it but by guessing.
 */
export async function envHash(keys: EnvValue[]): Promise<string> {
  const pairs = keys.map(({ name, value }) => [name, value]).toSorted(([a = ""], [b = ""]) => byName(a, b));

  return shortHash(JSON.stringify(pairs), envHashLength);
}

/** The image key, which tags the image: the source hash (the tree without azine.json, and the build method), then the env hash. */
export function imageKey(sourceHash: string, env: string): string {
  return `${sourceHash}-${env}`;
}

/** A `--rebuild`'s tag: the image key marked with the deploy, so the image is new to the App. */
export function rebuildTag(key: string, deployId: string): string {
  return `${key}${rebuildMark}${deployId.replaceAll("-", "").slice(0, 12)}`;
}

/** Whether an image tag holds the image of this key: the key itself, or a rebuild of it. */
function tagHoldsKey(tag: string, key: string): boolean {
  return tag === key || tag.startsWith(`${key}${rebuildMark}`);
}

/**
 * Whether an App's or job's write changes for a new image: one that runs
 * nothing yet, or whose running image's tag doesn't hold `imageTag`, the
 * image key it ends the deploy with (undefined when that isn't known
 * before the build, which then changes it). A job following another App's
 * image takes that App's key.
 */
export function runsOtherImage(runningTag: string | undefined, imageTag: string | undefined): boolean {
  return imageTag === undefined || runningTag === undefined || !tagHoldsKey(runningTag, imageTag);
}
