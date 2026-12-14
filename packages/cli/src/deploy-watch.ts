import { appendFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";

import { AzineError } from "@azine/engine";
import { z } from "zod";

import { logFileOf, LogTail } from "./deploy-log.ts";
import { cancelRequestOf, driverAlive, errorOf, loggedEnding, readDeploy, readDriverState, removeDriverState } from "./deploy-state.ts";

import type { Io } from "./cli.ts";
import type { LogEntry } from "./deploy-log.ts";
import type { OnMachine } from "./deploy-state.ts";
import type { Ending } from "./deploy-progress.tsx";

// Watching a deploy its background driver runs, from its log: how it ends,
// and how a person at a terminal cancels it.

/**
 * How the deploy its driver runs ends, as its log says (`deploy.succeeded`,
 * `deploy.failed`, `deploy.cancelled`), or `interrupted` once the driver
 * is gone without an end.
 */
export function endingOf(tail: LogTail, io: OnMachine, deployId: string): Promise<Ending> {
  return new Promise((resolve) => {
    let settled = false;
    // Set before anything can end the watch: the tail replays what it has
    // read at once, so a deploy that already ended settles inside `subscribe`
    // (CI, 2026-11-16: "Cannot access 'timer' before initialization").
    let timer: ReturnType<typeof setInterval> | undefined;
    let stop: (() => void) | undefined;

    const done = (ending: Ending) => {
      if (settled) return;

      settled = true;
      clearInterval(timer);
      stop?.();
      resolve(ending);
    };

    stop = tail.subscribe((entry) => {
      const ending = endingFrom(entry);

      if (ending !== null) done(ending);
    });

    if (settled) {
      stop();

      return;
    }

    timer = setInterval(() => {
      void driverAlive(io, deployId).then(async (alive) => {
        if (alive || settled) return;

        // The driver logs its end before it goes: read the rest of the log first.
        await tail.read();

        if (settled) return;

        const summary = await readDeploy(io, deployId);

        done({ kind: "interrupted", error: errorOf(summary?.error ?? { code: "DEPLOY_INTERRUPTED", message: "The deploy's background process is gone", retryable: true }) });
      });
    }, 1_000);

    // Nobody watches once the tail stops (the person detached): nothing keeps this process alive for the driver.
    tail.stopped.addEventListener(
      "abort",
      () => {
        clearInterval(timer);
        stop?.();
      },
      { once: true },
    );
  });
}

/** The ending a log entry says, if it says one. */
function endingFrom(entry: LogEntry): Ending | null {
  if (entry.event === "deploy.cancelled") return { kind: "cancelled" };

  const read = loggedEnding(entry);

  if (entry.event === "deploy.succeeded") {
    if (read.result !== null) return { kind: "done", result: read.result };

    return read.destroyed !== null ? { kind: "destroyed", result: read.destroyed } : { kind: "failed", error: new AzineError("INTERNAL_ERROR", "The deploy's log holds a result azine can't read") };
  }

  if (entry.event === "deploy.failed") {
    return { kind: "failed", error: read.error !== null ? errorOf(read.error) : new AzineError("INTERNAL_ERROR", "The deploy's log holds a failure azine can't read") };
  }

  return null;
}

/**
 * Cancels the deploy: SIGTERM to its driver, or on Windows the cancel file
 * it polls (`cancelRequestOf`), and it stops at once and logs
 * `deploy.cancelled`; a driver that doesn't within 10 s is killed, and
 * `logCancelled` logs the cancel for it. A deploy that ended first ends as
 * it did.
 */
export async function cancelDriver(io: OnMachine & Pick<Io, "clock">, deployId: string, ending: Promise<Ending>, logCancelled: () => void): Promise<Ending> {
  // A deploy still starting its driver: wait for the driver's own entry, since the one there names the command that started it.
  for (let waited = 0; waited < 5_000 && (await readDriverState(io.configFolder, deployId))?.starting === true; waited += 100) await io.clock.sleep(100);

  // Only this deploy's own driver is signalled, never a process that took its ID since, nor the command that started it.
  const found = (await driverAlive(io, deployId)) ? await readDriverState(io.configFolder, deployId) : null;
  const state = found?.starting === true ? null : found;

  const signal = (name: "SIGTERM" | "SIGKILL") => {
    if (state !== null) io.processes.signal(state.driverPid, name);
  };

  if (io.processes.cancelsBySignal) signal("SIGTERM");
  else if (state !== null) await writeFile(cancelRequestOf(io.configFolder, deployId), "", { mode: 0o600 });

  // A timer of its own, cleared once the driver ends: a pending one would keep this process alive for the full 10 s.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([ending, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), 10_000)))]);

  clearTimeout(timer);

  if (settled !== null) {
    // The driver logs its end, then tidies up and exits: the cancel is done once it is gone.
    for (let waited = 0; waited < 5_000 && (await driverAlive(io, deployId)); waited += 100) await io.clock.sleep(100);

    return settled;
  }

  signal("SIGKILL");
  logCancelled();
  await removeDriverState(io.configFolder, deployId);

  return { kind: "cancelled" };
}

/** A response the ARM client logged. */
const armRequest = z.object({ event: z.literal("arm.request"), method: z.string(), path: z.string(), status: z.number() });

/** Resolves once the log shows Azure accepted a request: the Environment's create (PUT) for a deploy, its delete for a destroy. */
export function accepted(tail: LogTail, method: "PUT" | "DELETE", resourceId: string): Promise<{ kind: "accepted" }> {
  return new Promise((resolve) => {
    // The tail replays what it has read inside `subscribe`, so a request
    // already logged resolves before `stop` is set (a merge check under load,
    // 2026-11-23: "Cannot access 'stop' before initialization").
    let settled = false;
    let stop: (() => void) | undefined;

    stop = tail.subscribe((entry) => {
      const request = armRequest.safeParse(entry);

      if (!settled && request.success && request.data.method === method && request.data.path.toLowerCase() === resourceId.toLowerCase() && request.data.status < 300) {
        settled = true;
        stop?.();
        resolve({ kind: "accepted" });
      }
    });

    if (settled) stop();
  });
}

/** Logs the cancel of a deploy whose driver was killed before it could log it itself. */
export function logCancelledFor(io: Pick<Io, "configFolder" | "clock">, deployId: string): void {
  appendFileSync(logFileOf(io.configFolder, deployId), `${JSON.stringify({ time: new Date(io.clock.now()).toISOString(), level: "info", event: "deploy.cancelled" })}\n`);
}

/**
 * Cancels a running deploy nobody here watches (`azine cancel`, a second
 * deploy's c); returns how it ended: `cancelled`, unless it ended first.
 */
export async function cancelDeploy(io: OnMachine & Pick<Io, "clock">, deployId: string): Promise<Ending> {
  const tail = new LogTail(logFileOf(io.configFolder, deployId));

  try {
    return await cancelDriver(io, deployId, endingOf(tail, io, deployId), () => logCancelledFor(io, deployId));
  } finally {
    tail.stop();
  }
}
