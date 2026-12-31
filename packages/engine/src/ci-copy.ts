// CI's copy of a Template's local file, the GitHub secret AZINE_LOCAL_FILE,
// and the secrets beside it: whether a save may replace what is there.
//
// GitHub never shows what a secret holds, so nothing here compares one with
// the file. It does say when each was last saved ("List repository secrets",
// https://docs.github.com/en/rest/actions/secrets). The local file keeps the
// time of the save it goes with (`ci.savedCopy`), and whoever gets the file
// gets it too: the same time on GitHub means nobody saved another file
// since, whichever fields it held. That covers every field that only the
// local file has, also those Azure couldn't give back.
//
// One case can't be told apart, and is accepted: GitHub's times are in whole
// seconds, and two saves within one second have the same (observed
// 2026-12-31). Someone's save right after ours, in the same second, then
// reads as ours. The hash beside the time is of our own text and GitHub
// gives none of what it holds, so nothing shows the difference. It takes two
// people saving at once: a save that starts after ours sees ours and asks.

import { ciSecretNames } from "./ci-workflow.ts";
import { sha256 } from "./names.ts";

import type { GitHubSecretHeld } from "./github/client.ts";
import type { Link } from "./link.ts";

/**
 * What a save of the secrets could take from someone. `other-project`: the
 * repository has secrets that deploy a Project, and these files don't say
 * that it is this one. `newer-copy`: CI's copy of the local file was saved
 * at `savedAt`, which isn't the save this file goes with (`known`, null
 * where it names none).
 */
export type CopyAtRisk = { kind: "other-project"; secrets: string[]; savedAt: string[] } | { kind: "newer-copy"; savedAt: string; known: string | null };

/** The secrets a deployment needs besides the tenant's. A first `ci init` that Azure stopped has saved the tenant's alone, and goes on from it: a tenant ID by itself deploys nothing. */
const deploying: readonly string[] = [ciSecretNames.production, ciSecretNames.preview, ciSecretNames.localFile];

/** Every secret azine saves. */
const ours: readonly string[] = Object.values(ciSecretNames);

const copyIn = (held: readonly GitHubSecretHeld[]) => held.find((secret) => secret.name === ciSecretNames.localFile);

/** What replacing the secrets that the repository with the ID `repository` has, `held`, with `link`'s could take from someone; null for nothing. */
export function copyAtRisk(link: Pick<Link, "ci">, repository: number, held: readonly GitHubSecretHeld[]): CopyAtRisk | null {
  if (link.ci?.repository.id !== repository) {
    if (!held.some((secret) => deploying.includes(secret.name))) return null;

    const theirs = held.filter((secret) => ours.includes(secret.name)).toSorted((one, other) => one.name.localeCompare(other.name));

    return { kind: "other-project", secrets: theirs.map((secret) => secret.name), savedAt: theirs.map((secret) => secret.updatedAt) };
  }

  const copy = copyIn(held);
  const known = link.ci.savedCopy?.at ?? null;

  return copy === undefined || copy.updatedAt === known ? null : { kind: "newer-copy", savedAt: copy.updatedAt, known };
}

/** Whether CI of a Template that has it lost its copy of the local file: a save takes nothing from it, and nobody can tell whether it was newer than the file. */
export function copyIsGone(link: Pick<Link, "ci" | "template">, repository: number, held: readonly GitHubSecretHeld[]): boolean {
  return link.template === true && link.ci?.repository.id === repository && copyIn(held) === undefined;
}

/** The save of CI's copy a local file goes with (`ci.savedCopy`): GitHub's time of it, and the hash of the text saved. */
export async function savedCopyOf(text: string, at: string): Promise<{ at: string; sha256: string }> {
  return { at, sha256: await sha256(text) };
}

/** Whether CI's copy holds `text` already: GitHub's secret is the save the file goes with, and that save's text is the same. Saving it again would only make the team's files older than CI's. */
export async function isSavedCopy(link: Pick<Link, "ci">, held: readonly GitHubSecretHeld[], text: string): Promise<boolean> {
  const saved = link.ci?.savedCopy;

  return saved !== undefined && copyIn(held)?.updatedAt === saved.at && (await sha256(text)) === saved.sha256;
}

/** The Link without the save its file goes with: as CI's copy has it, which can't name its own save, and as an azine.json alone has it. */
export function withoutSavedCopy(link: Link): Link {
  if (link.ci?.savedCopy === undefined) return link;

  const { savedCopy: _saved, ...ci } = link.ci;

  return { ...link, ci };
}
