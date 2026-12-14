import { printJson } from "./json-print.ts";
import { useEffect, useState } from "react";

import { ArmClient, AzineError, appObject, jobRunLogs, jobToRun, plain, portalLink, productionStage, projectOf, readJobRun, runFailure, stagePlace, startJobRun, waitJobRun, appResourceId } from "@azine/engine";
import { Text } from "ink";

import { armDeps } from "./deps.ts";
import { namedJob } from "./job.tsx";
import { findLink, groupIdAt } from "./link.ts";
import { loginForSubscription } from "./login/project.ts";
import { logsBlock, logsRows } from "./logs-block.ts";
import { inMargin, whileWorking } from "./tui/look.tsx";
import { runLength } from "./tui/time.ts";

import type { Invocation } from "./cli.ts";
import type { NotAJob } from "./job.tsx";
import type { JobRun, JobToRun } from "@azine/engine";
import type { JsonOutput } from "./json-output.ts";

// `azine job run <name> [--no-wait]`: starts one run of a deployed job
// now and waits for it, one row
// updating in place, then `✓ seed ran in 41 s` or why it failed, from
// Azure's `reason` and exit code, with
// the portal link; exit 1 on a failed run. The wait ends at the job's own
// timeout and a margin, leaving a run still going to the portal.

/** `job run`'s refusals, each pointing to the jobs there are. */
function notAJobToRun(name: string): NotAJob {
  const others = (jobs: string[]) => (jobs.length === 0 ? "add one with azine job add <name> --path <folder> --schedule \"<cron>\"" : `run azine job run again with one of ${jobs.join(", ")}`);

  return {
    missing: (jobs) => new AzineError("INVALID_ARGUMENTS", `${plain(name)} names no job in azine.json, which lists ${jobs.length === 0 ? "none" : jobs.join(", ")}`, { hint: others(jobs) }),
    webApp: (jobs) => new AzineError("INVALID_ARGUMENTS", `${name} is a web App, and azine job run runs jobs`, { hint: others(jobs) }),
  };
}

/** How long a run took: Azure's start to its end when it gives both (a Succeeded run), else azine's own clock since it started it. */
function tookMs(run: JobRun, elapsed: number): number {
  return run.start !== null && run.end !== null ? Date.parse(run.end) - Date.parse(run.start) : elapsed;
}

/**
 * The run's last line: ✓ with its
 * time, or why it ended as Azure says, no more: an exit code, a kill
 * (137), the job's timeout (`DeadlineExceeded`, also a command that never
 * started), else the bare failure.
 */
function endedLine(name: string, run: JobRun, took: number, timeoutSeconds: number): string {
  if (run.status === "Succeeded") return `✓ ${name} ran in ${runLength(took)}`;

  const failure = runFailure(run);

  if (failure?.kind === "timeout") return `✗ ${name} was stopped at its ${timeoutSeconds} s timeout`;

  if (failure?.kind === "killed") return `✗ ${name} was stopped after ${runLength(took)} · killed (code 137, usually out of memory)`;

  if (failure?.kind === "exit") return `✗ ${name} failed after ${runLength(took)} · its command exited with code ${failure.code}`;

  return `✗ ${name} failed after ${runLength(took)}`;
}

/** The row while the run goes on: `•  seed  running · 18 s`, its time counted each second from azine's start of it. */
function RunningRow({ name, since, now }: { name: string; since: number; now: () => number }) {
  const [, setTick] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => setTick((tick) => tick + 1), 1000);

    return () => clearInterval(timer);
  }, []);

  return <Text>{` ${name}  running · ${runLength(now() - since)}`}</Text>;
}

/**
 * `azine job run <name>`: reads the job (NOT_DEPLOYED when no deploy made
 * it, the paused refusal), starts a run with Start's `{}` body, then, unless
 * --no-wait, reads it until it ends or the wait runs out.
 */
export async function jobRun(invocation: Invocation): Promise<number> {
  const { io } = invocation;
  const [name = ""] = invocation.positionals;
  const found = await findLink(io.cwd, io);

  if (found === null) throw new AzineError("NOT_LINKED", "No azine.json in this folder or above it: azine job run runs a job of the Project a folder is linked to");

  const { link } = found;
  const entry = namedJob(link, name, notAJobToRun(name));
  const stage = stagePlace(link, productionStage);
  const login = await loginForSubscription(invocation, projectOf(link), stage.subscription);
  const arm = new ArmClient(armDeps(invocation, login.credential), invocation.cloud);
  const id = appResourceId(entry, groupIdAt(stage));
  const job = await jobToRun(arm, id, name);
  const startedAt = io.clock.now();
  const execution = await startJobRun(arm, job);
  const portal = portalLink(invocation.cloud, id);

  if (invocation.values["no-wait"] === true) {
    const read = await readJobRun(arm, id, execution);

    print(invocation, job, { execution, status: "Running", start: read?.start ?? null, end: null, reason: null, exitCode: null }, startedAt, portal);

    return 0;
  }

  const waiting = waitJobRun(arm, io.clock, job, execution, startedAt);
  const run = io.tty && !invocation.json ? await whileWorking(io, <RunningRow name={plain(name)} since={startedAt} now={() => io.clock.now()} />, waiting) : await waiting;

  print(invocation, job, run, startedAt, portal);

  return run.status === "Failed" ? 1 : 0;
}

/** The run as `--json` gives it (the App object), or its line for a person: ended, still running when the wait ran out, or just started (--no-wait). */
function print(invocation: Invocation, job: JobToRun, run: JobRun, startedAt: number, portal: string): void {
  const { io } = invocation;
  const now = io.clock.now();
  const ended = run.status !== "Running";
  // Where to read a failed run's output: its execution history and the run's own log.
  const logs = run.status === "Failed" ? jobRunLogs(invocation.cloud, job.id, job.container, run.execution) : null;

  if (invocation.json) {
    const start = run.start ?? new Date(startedAt).toISOString();
    // A failed execution has no endTime: its end is when azine saw it ended.
    const end = ended ? { end: run.end ?? new Date(now).toISOString() } : {};

    const result: JsonOutput<"job run"> = { app: appObject(job.app, job.id, "job"), target: "container-apps", execution: run.execution, status: run.status, start, ...end, reason: run.reason, exitCode: run.exitCode, portalUrl: portal };

    printJson(io, "job run", logs === null ? result : { ...result, logs });

    return;
  }

  const name = plain(job.app);

  if (ended) {
    const under = logs === null ? `  portal: ${portal}\n` : logsBlock(logsRows(logs, null));

    io.stdout(inMargin(`${endedLine(name, run, tookMs(run, now - startedAt), job.timeoutSeconds)}\n${under}`));

    return;
  }

  io.stdout(inMargin(invocation.values["no-wait"] === true ? `• ${name} started · follow it in the portal ${portal}\n` : `• ${name} still running after ${runLength(now - startedAt)} · follow it in the portal ${portal}\n`));
}
