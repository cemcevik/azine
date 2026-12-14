import { ArmClient } from "./arm/client.ts";

import type { CloudProfile } from "./cloud.ts";
import type { DeployProgress, EngineDeps, StepState } from "./deps.ts";
import type { Phase, TelemetrySink } from "./telemetry.ts";

// What a deploy's apply and a destroy share: one ARM client a cancel
// stops, and each step's state logged and saved as it changes.

/**
 * Runs `work` with an ARM client whose requests stop once `signal` aborts
 * (`work` then rejects with its reason), or once `work` fails, so a poll
 * left running in the background stops too.
 */
export async function withArm<T>(deps: EngineDeps, cloud: CloudProfile, signal: AbortSignal | undefined, work: (arm: ArmClient) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const cancelled = () => stop.abort(signal?.reason);

  signal?.addEventListener("abort", cancelled, { once: true });

  try {
    return await work(new ArmClient(deps, cloud, { signal: stop.signal }));
  } catch (error) {
    // A step may still be polling, and nothing waits for it any more.
    stop.abort(error);

    throw error;
  } finally {
    signal?.removeEventListener("abort", cancelled);
  }
}

/** A deploy's steps by their progress IDs: what is done, and how each runs. */
type StepTracker = {
  /** Whether this run already did the step. */
  done: (id: string) => boolean;
  /**
   * Runs a step, its state saved (and logged) before and after: running, then
   * done or failed. Every step names the `phase` its time counts for, so a new
   * step can't leave it out: an image's build (and buildx's push with it) or a
   * Function App's package built here or in Azure is `build`, its upload
   * `push`, and every other step `deploy`, whose time `deployTimed` counts as
   * the rest of the App's apply.
   */
  run: <T>(id: string, work: () => Promise<T>, phase: Phase) => Promise<T>;
};

/** A destroy's steps: tracked like a deploy's, with no phase to count. */
export type UntimedSteps = {
  done: StepTracker["done"];
  run: <T>(id: string, work: () => Promise<T>) => Promise<T>;
};

/** A step tracker that hands a step's time, however the step ended, to `timed` when the step has one. */
type Tracker = {
  done: StepTracker["done"];
  run: <T>(id: string, work: () => Promise<T>, timed?: (ms: number) => void) => Promise<T>;
};

/**
 * What times each phase: the step naming it (`trackSteps`), or the App's whole apply less those steps (`deployTimed`).
 * A new Phase is placed here before it is emitted, and one phase alone can be the apply's (`applyPhase`).
 */
const timedBy = { build: "step", push: "step", deploy: "apply" } as const satisfies Record<Phase, "step" | "apply">;

/** The phases a table like `timedBy` gives the apply. */
type ApplyTimed<Table> = { [P in keyof Table]: Table[P] extends "apply" ? P : never }[keyof Table];

/** `T` when it is a single value, else `never`: two apply phases would each be the same remainder of the apply. */
type OnlyOne<T, All = T> = T extends unknown ? ([All] extends [T] ? T : never) : never;

/** The one phase a table like `timedBy` gives the apply, else `never`. */
export type ApplyPhase<Table> = OnlyOne<ApplyTimed<Table>>;

/** The phase `deployTimed` emits: the one `timedBy` gives the apply, or this fails the typecheck. */
const applyPhase: ApplyPhase<typeof timedBy> = "deploy";

/**
 * The step states of the run `deployId`, from the progress store. Each
 * change is logged as a `step` entry (what the terminal and `azine status`
 * draw) and saved in order, one save at a time, since steps can run
 * alongside each other. A cancel (`signal` aborted) stops a step rather
 * than failing it: it stays running in the log, and shows as stopped.
 */
async function track(deps: EngineDeps, deployId: string, signal: AbortSignal | undefined): Promise<Tracker> {
  const progress: DeployProgress = (await deps.progress.load(deployId)) ?? { steps: [] };
  let saving = Promise.resolve();

  const mark = (id: string, state: StepState) => {
    const existing = progress.steps.find((entry) => entry.id === id);

    if (existing === undefined) progress.steps.push({ id, state });
    else existing.state = state;

    deps.logger.log("info", "step", { id, state });
    saving = saving.then(() => deps.progress.save(deployId, structuredClone(progress)));

    return saving;
  };

  return {
    done: (id) => progress.steps.some((saved) => saved.id === id && saved.state === "done"),
    run: async (id, work, timed) => {
      await mark(id, "running");

      const startedAt = deps.clock.now();

      try {
        const value = await work();

        await mark(id, "done");

        return value;
      } catch (error) {
        if (signal?.aborted !== true) await mark(id, "failed");

        throw error;
      } finally {
        timed?.(deps.clock.now() - startedAt);
      }
    },
  };
}

/**
 * A deploy's step states, each step naming the phase its time counts for
 * (`StepTracker.run`): a step's own time is emitted as its phase when
 * `timedBy` gives that phase to the step.
 */
export async function trackSteps(deps: EngineDeps, deployId: string, signal: AbortSignal | undefined): Promise<StepTracker> {
  const { done, run } = await track(deps, deployId, signal);

  return {
    done,
    run: (id, work, phase) => run(id, work, timedBy[phase] === "step" ? (ms) => deps.telemetry?.({ kind: "phase", phase, ms }) : undefined),
  };
}

/** The step states of the destroy `deployId`, kept as a deploy's are, with no phase: a destroy's time is counted nowhere. */
export const trackUntimedSteps: (deps: EngineDeps, deployId: string, signal: AbortSignal | undefined) => Promise<UntimedSteps> = track;

/**
 * Runs one App's apply, and emits its `applyPhase` as it ends: the time
 * the apply took less its build and push steps' (they run alongside the
 * others, so at least 0). Without a sink, `work` runs as it is.
 */
export async function deployTimed<T>(deps: EngineDeps, work: (deps: EngineDeps) => Promise<T>): Promise<T> {
  const sink = deps.telemetry;

  if (sink === undefined) return work(deps);

  const startedAt = deps.clock.now();
  let phased = 0;

  const counting: TelemetrySink = (fact) => {
    if (fact.kind === "phase") phased += fact.ms;

    sink(fact);
  };

  try {
    return await work({ ...deps, telemetry: counting });
  } finally {
    sink({ kind: "phase", phase: applyPhase, ms: Math.max(deps.clock.now() - startedAt - phased, 0) });
  }
}
