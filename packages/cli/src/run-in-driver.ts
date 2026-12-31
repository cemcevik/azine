import { statSync } from "node:fs";

import { z } from "zod";

import { homeRelative, LogTail } from "./deploy-log.ts";
import { factEntrySchema } from "./telemetry-facts.ts";
import { watchDeploy } from "./deploy-progress.tsx";
import { printGrantWaits } from "./deploy-screens.tsx";
import { appDone, pruneDeploys, writeDriverState } from "./deploy-state.ts";
import { accepted, cancelDriver, endingOf } from "./deploy-watch.ts";
import { startDriver } from "./driver.ts";
import { describeEnvelope, envelopeFor, exitCodeFor } from "./envelope.ts";
import { showsLinks } from "./tui/links.ts";
import { Cancelled } from "./tui/look.tsx";
import { ago } from "./tui/time.ts";

import type { Invocation } from "./cli.ts";
import type { AzineError, Stage } from "@azine/engine";
import type { DeployLog } from "./deploy-log.ts";
import type { Ending } from "./deploy-progress.tsx";
import type { AppDone, Continues, DeployNotice, DeployResult, DestroyResult, Operation, Step } from "./deploy-state.ts";
import type { DestroyHandover, Handover, HandedLogin } from "./driver.ts";
import type { Login } from "./login/logins.ts";

// A deploy or a destroy once it is accepted (background driver, status and
// cancel): it gets its ID and log, the background driver runs
// it, and this process only reads the log: a person watches the
// checklist, an agent waits for the end or, past a slow step's start,
// returns the deployId.

/** The URL check's entry in the log: the URL and the status it answered with. */
const urlAnswered = z.object({ event: z.literal("url.answered"), url: z.string(), status: z.number() });

/** A resource's step once it is done: a build's or a check's has no resource ID. */
const resourceDone = z.object({ event: z.literal("step"), id: z.string().startsWith("/"), state: z.literal("done") });

/** An App of several once it is done, with what it was left with. */
const appLeft = appDone.extend({ event: z.literal("deploy.app-done") });

/** Where a run's log is, as a person reads its path, and whether this terminal shows links. */
export type FinishContext = { log: string; links: boolean };

/** A failed run's finish: where its log is, whether links show, and the HTTP status each URL answered with while it ran. */
export type FailedContext = FinishContext & { answered: ReadonlyMap<string, number> };

/** A run's finish without a terminal, with what each App of several was left with, by its name. */
export type TextContext = FinishContext & { done: ReadonlyMap<string, AppDone> };

/** A deploy or destroy to run in the driver; `Result` is what it returns when it went well. */
export type DriverRun<Result> = {
  operation: Operation;
  /** The result an ending carries when the run went well (a deploy's `done`, a destroy's `destroyed`), else null. */
  succeeded: (ending: Ending) => Result | null;
  projectId: string;
  app: string;
  /** The production or Preview the run deploys or removes, which its start records: `status` shows each Stage's own last run. */
  stage: Stage;
  /** The log the run writes from its start on; what was logged before goes in first. */
  log: DeployLog;
  steps: Step[];
  continues: Continues | null;
  login: Login;
  /** The driver's handover, once the run has its ID; `login` is the login as handed over. */
  handover: (deployId: string, login: HandedLogin) => Handover | DestroyHandover;
  /** The Plan as `--json` shows it, for an agent's run that goes on in the background. */
  plan: DeployResult["plan"] | DestroyResult["plan"];
  /** A deploy's notices, for an agent's run that goes on in the background, as its result carries them. */
  notices?: DeployNotice[];
  /** The request whose acceptance lets an agent return before the end (a slow Environment step), or null to wait for the end. */
  slow: { method: "PUT" | "DELETE"; id: string } | null;
  /** Prints the finish at a terminal, after the checklist. */
  finishAtTerminal: (result: Result, elapsedMs: number, context: FinishContext) => void;
  /**
   * Prints what is left to say, after the error, of a run that failed with
   * part of it done (a deploy of several Apps, one failing),
   * when the error's `details.apps` says so.
   */
  failedAtTerminal?: (error: AzineError, elapsedMs: number, context: FailedContext) => void;
  /** Told each resource the run has made or changed, by its ID, as its step ends. */
  made?: (id: string) => void;
  /** Whether the caller goes on after this failure at a terminal: it gets the error, and nothing is printed for it. */
  goesOn?: (error: AzineError) => boolean;
  /** Prints what comes before the error of a run that failed off a terminal (CI's Drift warnings, and of several Apps what became of each). */
  failedOffTerminal?: (error: AzineError, context: TextContext) => void;
  /** Prints the outcome off a terminal (JSON with `--json`). */
  finishOffTerminal: (result: Result, context: TextContext) => void | Promise<void>;
};

/** What each operation's messages call it. */
const wording: Record<Operation, { noun: string; title: string; slow: string; cancelled: string }> = {
  deploy: {
    noun: "deploy",
    title: "Deploy",
    slow: "Deploying in the background on this machine: a new Environment can take a while.",
    cancelled: "What azine made so far is kept, and the next azine deploy reuses it.",
  },
  destroy: {
    noun: "destroy",
    title: "Destroy",
    slow: "Destroying in the background on this machine: deleting an Environment can take a while.",
    cancelled: "What is deleted stays deleted; azine destroy again carries on.",
  },
};

/** A deploy or destroy cancelled in its run, whether this command started it or follows it (`azine status <id> --follow`): what is kept, and its log. */
export function cancelledRun(operation: Operation, log: string): Cancelled {
  return new Cancelled(`${wording[operation].title} cancelled.`, wording[operation].cancelled, log);
}

/**
 * "Last deploy stopped at <row> <n> ago, continuing" (or destroy's): the
 * opening line of a run whose Project's last one of its kind was
 * interrupted or cancelled. `--json` carries it as `continues` instead.
 */
export function printContinuing(invocation: Invocation, operation: Operation, continues: Continues | null): void {
  if (continues === null || invocation.json) return;

  const line = `Last ${operation} stopped at ${continues.step} ${ago(continues.stoppedAt, invocation.io.clock.now())}, continuing`;

  invocation.io.stdout(invocation.interactive ? `  ${line}\n` : `${line}\n`);
}

/** The login as the driver gets it: a service principal as read, any other login by its id. */
function handedLogin(login: Login): HandedLogin {
  const handed: HandedLogin = { id: login.id, account: login.account };

  if (login.handover !== undefined) handed.servicePrincipal = login.handover;

  return handed;
}

/**
 * Starts the accepted run: logs its start, prunes the Project's older
 * runs, starts the background driver and follows the log to the end, or
 * until a person detaches or an agent's slow step is accepted.
 */
export async function runInDriver<Result>(invocation: Invocation, run: DriverRun<Result>): Promise<number | void> {
  const { io, values } = invocation;
  const words = wording[run.operation];
  const deployId = crypto.randomUUID();

  io.hiding?.showDeploy(deployId);

  const logFile = run.log.start(deployId);
  const startedAt = io.clock.now();
  const log = homeRelative(logFile, io.env);
  const start = { deployId, projectId: run.projectId, app: run.app, stage: run.stage, steps: run.steps };

  // Running from here on, before the log says so: a second deploy of the Project started now is refused.
  await writeDriverState(io.configFolder, deployId, { driverPid: io.processes.pid, starting: true });

  // A destroy's start says so; a deploy's doesn't.
  run.log.record("info", "deploy.start", run.operation === "destroy" ? { ...start, operation: run.operation } : start);

  // The machine keeps the Project's last 20 runs, this one among them.
  await pruneDeploys(io, run.projectId);

  // The driver's entries are read from here on: what this process wrote is already shown or mirrored.
  const tail = new LogTail(logFile, io, { from: statSync(logFile).size, mirror: values.debug === true ? io.stderr : null });
  // The HTTP status each URL answered with, for a finish that names it after a failure.
  const answered = new Map<string, number>();
  const done = new Map<string, AppDone>();

  tail.subscribe((entry) => {
    const found = urlAnswered.safeParse(entry);

    if (found.success) answered.set(found.data.url, found.data.status);

    const resource = resourceDone.safeParse(entry);

    if (resource.success) run.made?.(resource.data.id);

    const app = appLeft.safeParse(entry);

    if (app.success) done.set(app.data.app, app.data);

    // The driver's engine facts, to this command's event.
    const fact = factEntrySchema.safeParse(entry);

    if (fact.success) io.telemetry?.(fact.data.fact);
  });

  /** The error for a run that ended other than in success or detached. */
  const endedError = (ending: Ending): Error => {
    if (ending.kind === "failed" || ending.kind === "interrupted") return ending.error;

    return cancelledRun(run.operation, log);
  };

  try {
    await startDriver(invocation, run.handover(deployId, handedLogin(run.login)));

    const ending = endingOf(tail, io, deployId);

    if (invocation.interactive) {
      const links = showsLinks(io);

      const watched = await watchDeploy(io, {
        what: run.operation,
        steps: run.steps,
        subscribe: (listener) => tail.subscribe(listener),
        links,
        startedAt,
        ending,
        cancel: () => cancelDriver(io, deployId, ending, () => run.log.logger.log("info", "deploy.cancelled", {})),
      });

      const result = run.succeeded(watched);

      if (result !== null) {
        run.finishAtTerminal(result, io.clock.now() - startedAt, { log, links });

        return;
      }

      if (watched.kind === "detached") {
        io.stdout(`\n  ✓ Detached. The ${words.noun} keeps running in the background on this machine.\n    follow it: azine status ${deployId} --follow\n`);

        return;
      }

      if (watched.kind === "failed" && run.goesOn?.(watched.error) === true) throw watched.error;

      if (watched.kind === "failed" && run.failedAtTerminal !== undefined && watched.error.details?.["apps"] !== undefined) {
        // The error first, as any failure's; then what became of each part, which points at it.
        io.stderr(describeEnvelope(envelopeFor(watched.error, invocation.command), io));
        run.failedAtTerminal(watched.error, io.clock.now() - startedAt, { log, links, answered });

        return exitCodeFor(watched.error.code);
      }

      throw endedError(watched);
    }

    // Off a terminal, a wait for a grant in the driver (its Plan again after a sleep) is said once; nothing with --json. The tail's stop ends it.
    printGrantWaits(invocation, tail);

    const { slow } = run;
    const settled = await Promise.race([ending, ...(slow === null ? [] : [accepted(tail, slow.method, slow.id)])]);

    if (settled.kind === "accepted") {
      const follow = `azine status ${deployId} --follow`;
      const detached: DetachedRun = { deployId, status: "running", projectId: run.projectId, plan: run.plan, log: logFile, follow: `${follow} --json` };

      if (run.notices !== undefined && run.notices.length > 0) detached.notices = run.notices;

      if (run.continues !== null) detached.continues = run.continues;

      io.stdout(invocation.json ? `${JSON.stringify(detached)}\n` : `${words.slow}\n  follow: ${follow}\n  log: ${log}\n`);

      return;
    }

    const result = run.succeeded(settled);

    if (result === null) {
      if (settled.kind === "failed") run.failedOffTerminal?.(settled.error, { log, links: false, done });

      throw endedError(settled);
    }

    await run.finishOffTerminal(result, { log, links: false, done });
  } finally {
    tail.stop();
  }
}

/** What an agent's run that goes on in the background prints with `--json`. */
export type DetachedRun = {
  deployId: string;
  status: "running";
  projectId: string;
  plan: DeployResult["plan"] | DestroyResult["plan"];
  log: string;
  /** The command that waits for its end. */
  follow: string;
  notices?: DeployNotice[];
  continues?: Continues;
};
