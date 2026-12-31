// What the switch to a Template and the undo of it share: the Project they
// work on, what they are about to change, and the write of its files.

import { inProgress, runningDeploy } from "./deploy-state.ts";
import { writeBump } from "./ci-pin.tsx";
import { readLink, writeLink } from "./link.ts";
import { holdProject } from "./project-lock.ts";
import { Cancelled } from "./tui/look.tsx";

import type { Link, LinkRead, UnnamedEnv } from "@azine/engine";
import type { CiBump } from "./ci-pin.tsx";
import type { Invocation } from "./cli.ts";
import type { LinkWrite, LocalApps } from "./link.ts";

/** A deployed Project as `azine template` works on it: its files as read, and the folder they are in. */
export type Project = { link: Link; read: LinkRead; root: string };

/** What a run is about to change: the files, the fields that leave azine.json, the env keys it names there, and the GitHub secrets it saves or deletes, by name. */
export type Changes = { files: string[]; moved: string[]; envKeys: UnnamedEnv[]; secrets?: string[]; secretsDeleted?: string[] };

export const nothingWritten = () => new Cancelled("Cancelled.", "Nothing was written.");

/** Whether the Link in the files is still the one the run planned from. */
export const sameLink = (now: Link, planned: Link) => JSON.stringify(now) === JSON.stringify(planned);

/** DEPLOY_IN_PROGRESS while a deploy or destroy of the Project runs on this machine: it writes the Link too. */
export async function refuseRunning(invocation: Invocation, link: Link): Promise<void> {
  const running = await runningDeploy(invocation.io, link.projectId);

  if (running !== null) throw inProgress(running, "template");
}

/** What goes with a write of the Link: `before` it, given the Link to write and giving the one that is written; and what `writeLink` is told. */
type Beside = { before?(next: Link): Promise<Link>; others?: LocalApps; secretSaved?: boolean };

/** Writes the Link as `change` gives it from the files as they are now, no other command of azine's writing it meanwhile; then the answered bump. */
export async function writeHeld(invocation: Invocation, { link, root }: Project, change: (now: Link) => Link, bump: CiBump | null, { before, ...options }: Beside = {}): Promise<LinkWrite> {
  const { io } = invocation;
  const held = await holdProject(io, link.projectId, "template", link.name);

  try {
    await refuseRunning(invocation, link);

    const changed = change((await readLink(root, io)) ?? link);
    const next = (await before?.(changed)) ?? changed;

    const written = await writeLink(root, next, io, options);

    await writeBump(invocation, bump);

    return written;
  } finally {
    await held.release();
  }
}
