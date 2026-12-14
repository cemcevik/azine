import { mkdir, open, readFile, rm } from "node:fs/promises";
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

function lockPath(config: string, projectId: string): string {
  return join(config, "locks", `${projectId}.json`);
}

/** The env command holding the Project on this machine, if one runs. */
export async function envCommandRunning(io: OnMachine, projectId: string): Promise<Holder | null> {
  const parsed = lockFile.safeParse(await readFile(lockPath(io.configFolder, projectId), "utf8").then((text) => JSON.parse(text), () => null));

  return parsed.success && parsed.data.pid !== io.processes.pid && (await io.processes.running(parsed.data.pid)) !== null ? parsed.data : null;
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

  for (let attempt = 0; ; attempt += 1) {
    const made = await open(path, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return null;

      throw error;
    });

    if (made !== null) {
      await made.writeFile(`${JSON.stringify({ pid: io.processes.pid, command })}\n`);
      await made.close();

      return { release: () => rm(path, { force: true }) };
    }

    const holder = await envCommandRunning(io, projectId);

    if (holder !== null) throw envCommandInProgress(holder, command, app);

    if (attempt > 0) throw new AzineError("INTERNAL_ERROR", `azine couldn't take over the stale lock ${path}`);

    await rm(path, { force: true });
  }
}
