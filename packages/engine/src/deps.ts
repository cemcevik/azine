// What the engine receives from its caller. The CLI passes real ones; the
// background driver and any other host pass their own. The engine never reads
// files, env vars, ~/.azine or the TTY itself.

import type { TelemetrySink } from "./telemetry.ts";

/** An access token, as `@azure/core-auth` returns it. */
export type AccessToken = {
  token: string;
  /** Milliseconds since the epoch. */
  expiresOnTimestamp: number;
};

/** Structurally `@azure/core-auth`'s `TokenCredential`, so `@azure/identity` credentials fit as they are. */
export type TokenCredential = {
  getToken(scopes: string | string[]): Promise<AccessToken | null>;
};

export type Fetch = (request: Request) => Promise<Response>;

export type Clock = {
  /** Milliseconds since the epoch. */
  now(): number;
  sleep(milliseconds: number): Promise<void>;
};

/** Waits `milliseconds` on the clock, or rejects with the abort's reason once `signal` aborts: a cancel during a wait ends it at once. */
export function pause(clock: Clock, milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return clock.sleep(milliseconds);

  signal.throwIfAborted();

  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);

    signal.addEventListener("abort", aborted, { once: true });
    clock.sleep(milliseconds).then(
      () => {
        signal.removeEventListener("abort", aborted);
        resolve();
      },
      (error: Error) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}

/** What one try of a retried send answered: done, with its result, or refused, with what refused it. */
export type TryAnswer<Done, Refusal> = { done: Done } | { refused: Refusal };

/**
 * A send tried again through refusals that pass: `send` makes one try (its number, 1 for the first);
 * `waitFor` reads a refusal and the try it ended (1 for the first) and gives
 * the wait before the next, or throws the error that ends the loop; each
 * wait is announced with `waiting` (the next try's number and when it
 * starts) and each new try with `trying`, for a progress row.
 */
export type RetryLoop<Done, Refusal> = {
  send(attempt: number): Promise<TryAnswer<Done, Refusal>>;
  waitFor(refused: Refusal, attempt: number): number;
  waiting(refused: Refusal, next: number, retryAt: number): void;
  trying(next: number): void;
};

/** Runs `loop` until a try is done, waiting on the clock between tries; a cancel during a wait ends it at once (`pause`). */
export async function retryThroughRefusals<Done, Refusal>(clock: Clock, signal: AbortSignal | undefined, loop: RetryLoop<Done, Refusal>): Promise<Done> {
  for (let attempt = 1; ; attempt += 1) {
    const answer = await loop.send(attempt);

    if ("done" in answer) return answer.done;

    const wait = loop.waitFor(answer.refused, attempt);

    loop.waiting(answer.refused, attempt + 1, clock.now() + wait);
    await pause(clock, wait, signal);
    loop.trying(attempt + 1);
  }
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogFields = Record<string, string | number | boolean | null>;

/** Structured events; the CLI writes them to the deploy's JSONL log. */
export type Logger = {
  log(level: LogLevel, event: string, fields?: LogFields): void;
};

export type StepState = "pending" | "running" | "done" | "failed";

/** What a deploy has done so far: only what Azure can't tell, such as an in-flight operation URL. */
export type DeployProgress = {
  steps: { id: string; state: StepState; operationUrl?: string }[];
};

/** Saves progress after each step, so an interrupted deploy carries on where it stopped. */
export type ProgressStore = {
  load(deployId: string): Promise<DeployProgress | null>;
  save(deployId: string, progress: DeployProgress): Promise<void>;
};

export type EngineDeps = {
  credential: TokenCredential;
  fetch: Fetch;
  clock: Clock;
  logger: Logger;
  progress: ProgressStore;
  /** Where the engine emits its telemetry facts; none, and it emits nothing. */
  telemetry?: TelemetrySink;
};
