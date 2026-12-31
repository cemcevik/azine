import { constants } from "node:fs";
import { copyFile, link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { AzineError } from "@azine/engine";
import { z } from "zod";


import type { OnMachine } from "./deploy-state.ts";

// An env command's hold on its Project on this machine: a file naming the
// command and its process, made only if none exists, removed when the
// command ends. Deploys and destroys are held by their own running
// deploy (deploy-state.ts); this one is for the commands that run in the
// foreground without a deploy log. A file whose process is gone is stale.

const lockFile = z.object({ pid: z.number(), command: z.string() });

type Holder = z.infer<typeof lockFile>;

/** How often a hold is tried for: other commands can take it and end while this one tries. */
const takeOverAttempts = 10;

function lockPath(config: string, projectId: string): string {
  return join(config, "locks", `${projectId}.json`);
}

/** The env command holding the Project on this machine, if one runs. */
export async function envCommandRunning(io: OnMachine, projectId: string): Promise<Holder | null> {
  return runningHolder(io, lockPath(io.configFolder, projectId));
}

/** The command `file` names, while its process runs; null for no file, or one that names none (what a machine that lost power can leave). */
async function runningHolder(io: OnMachine, file: string): Promise<Holder | null> {
  const holder = await readFile(file, "utf8").then((text) => lockFile.parse(JSON.parse(text))).catch(() => null);

  return holder !== null && holder.pid !== io.processes.pid && (await io.processes.running(holder.pid)) !== null ? holder : null;
}

/**
 * Puts the file `from` at `path` too, whole from the first moment it is
 * there; false when a file is there already. On a file system without hard
 * links it is a copy, whose text comes a moment after its name.
 */
async function placed(from: string, path: string): Promise<boolean> {
  const taken = (error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") return false;

    throw error;
  };

  return link(from, path)
    .then(() => true, taken)
    .catch(() => copyFile(from, path, constants.COPYFILE_EXCL).then(() => true, taken));
}

/**
 * Takes a stale file away. Another command may have taken the Project over
 * since the file was read, so the file is moved aside first, which only one
 * command can do, and goes back if its holder runs.
 */
async function removeStale(io: OnMachine, path: string): Promise<void> {
  const aside = `${path}.${crypto.randomUUID()}.stale`;

  const moved = await rename(path, aside).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;

    throw error;
  });

  if (!moved) return;

  if ((await runningHolder(io, aside)) !== null) await placed(aside, path);

  await rm(aside, { force: true });
}

/** DEPLOY_IN_PROGRESS for `command`, refused while `holder` runs. */
export function envCommandInProgress(holder: Holder, command: string, app: string): AzineError {
  return new AzineError("DEPLOY_IN_PROGRESS", `azine ${holder.command} for ${app} runs on this machine; a Project's deploys, destroys and env commands run one at a time`, {
    hint: `wait for azine ${holder.command} to end (it runs in the foreground, in seconds to minutes), then run azine ${command} again`,
    details: { command: holder.command },
  });
}

/**
 * Holds the Project for an env command until `release`; another env
 * command holding it is DEPLOY_IN_PROGRESS. A stale file (its process
 * gone) is taken over.
 */
export async function holdProject(io: OnMachine, projectId: string, command: string, app: string): Promise<{ release: () => Promise<void> }> {
  const path = lockPath(io.configFolder, projectId);

  await mkdir(join(io.configFolder, "locks"), { recursive: true, mode: 0o700 });

  // Written beside the hold's file first: a command that finds the file always finds its holder in it.
  const own = `${path}.${crypto.randomUUID()}.tmp`;

  await writeFile(own, `${JSON.stringify({ pid: io.processes.pid, command })}\n`, { mode: 0o600, flag: "wx" });

  try {
    for (let attempt = 0; attempt < takeOverAttempts; attempt += 1) {
      if (await placed(own, path)) return { release: () => rm(path, { force: true }) };

      const holder = await envCommandRunning(io, projectId);

      if (holder !== null) throw envCommandInProgress(holder, command, app);

      await removeStale(io, path);
    }
  } finally {
    await rm(own, { force: true });
  }

  throw new AzineError("INTERNAL_ERROR", `azine couldn't take over the stale lock ${path}`);
}
