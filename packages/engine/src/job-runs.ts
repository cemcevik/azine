// A job's runs: `job run` starts one (`POST …/start` with a `{}` body)
// and reads its execution until it ends; `status` reads the last ones.
// Executions are read at api-version 2026-07-01, the one whose `reason`
// and `detailedStatus` say why a run ended (observed; at 2024-03-01 to
// 2026-01-01 both are null).

import { z } from "zod";

import { appObject } from "./app-object.ts";
import { jobApiVersion } from "./arm/resources.ts";
import { AzineError, whenRefused } from "./errors.ts";
import { defaultJobTimeout } from "./job-spec.ts";
import { readOwnApp } from "./settled-names.ts";

import type { ArmClient } from "./arm/client.ts";
import type { Clock } from "./deps.ts";
import type { DeployedApp } from "./env-apply.ts";

/** A run as azine reports it: Azure's seven execution states folded into three. */
export const jobRunStates = ["Running", "Succeeded", "Failed"] as const;

export type JobRunState = (typeof jobRunStates)[number];

/**
 * One run of a job: its execution's name, its state, Azure's start and end
 * (a failed execution has no `endTime`: observed), Azure's `reason` as
 * sent (`CompletionsReached`, `BackoffLimitExceeded`, `DeadlineExceeded`;
 * null while it runs), and its container's exit code, null when Azure
 * reports none.
 */
export type JobRun = { execution: string; status: JobRunState; start: string | null; end: string | null; reason: string | null; exitCode: number | null };

/**
 * An execution as Job Execution - Get and the executions list read it at
 * 2026-07-01 (observed: both carry `detailedStatus`, `endTime`
 * when Succeeded, `message`, `reason`, `startTime`, `status`, `template`).
 * While it runs, a container's `code` is -1. The purge reads its Job's at
 * its own api-version with it too (purge.ts).
 */
export const executionRead = z.object({
  name: z.string(),
  properties: z
    .object({
      status: z.string().nullish(),
      startTime: z.string().nullish(),
      endTime: z.string().nullish(),
      reason: z.string().nullish(),
      detailedStatus: z
        .object({
          replicas: z.array(z.object({ containers: z.array(z.object({ code: z.number().nullish(), status: z.string().nullish() })).nullish() })).nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

type ExecutionRead = z.infer<typeof executionRead>;

/** Execution states that end it (Learn, "Job Execution - Get": Running, Processing, Stopped, Degraded, Failed, Unknown, Succeeded); every one but Succeeded is a failed run. */
export const endedStates = new Set(["succeeded", "failed", "stopped", "degraded"]);

/**
 * The exit code of the run's last replica that reports one: a container
 * `Terminated` with its `code` (3 for `exit 3`, 137 when killed:
 * observed). Best effort: read later, one of two runs observed had lost it.
 */
function exitCodeOf(read: ExecutionRead): number | null {
  const containers = (read.properties?.detailedStatus?.replicas ?? []).flatMap((replica) => replica.containers ?? []);

  // A running container's code is -1 (observed): only a terminated one's counts.
  const codes = containers.flatMap((container) => {
    const code = container.code ?? -1;

    return container.status?.toLowerCase() === "terminated" && code >= 0 ? [code] : [];
  });

  return codes.at(-1) ?? null;
}

/** A run as an execution reads. */
function runOf(read: ExecutionRead): JobRun {
  const state = (read.properties?.status ?? "").toLowerCase();
  const status: JobRunState = !endedStates.has(state) ? "Running" : state === "succeeded" ? "Succeeded" : "Failed";

  return {
    execution: read.name,
    status,
    start: read.properties?.startTime ?? null,
    end: read.properties?.endTime ?? null,
    reason: status === "Running" ? null : (read.properties?.reason ?? null),
    exitCode: status === "Running" ? null : exitCodeOf(read),
  };
}

/** The job's runs, newest first: Azure keeps the last 100 (Learn, "Jobs"). Read at the Jobs api-version, or the purge's own (purge.ts). */
export async function readJobRuns(arm: ArmClient, jobId: string, apiVersion = jobApiVersion): Promise<JobRun[]> {
  const executions = await arm.list(`${jobId}/executions`, apiVersion, executionRead);

  return executions.map(runOf).toSorted((a, b) => (b.start ?? "").localeCompare(a.start ?? ""));
}

/** One run of the job, or null when Azure has no such execution (observed: 404 `ContainerAppJobsExecutionNotFound`). */
export async function readJobRun(arm: ArmClient, jobId: string, execution: string): Promise<JobRun | null> {
  const read = await arm.get(`${jobId}/executions/${execution}`, jobApiVersion, executionRead);

  return read === null ? null : runOf(read);
}

/**
 * The job to run: its Job's ID, its name in azine.json, its timeout in
 * seconds, which bounds the wait, and its container's name, which a failed
 * run's logs command names (`jobRunLogs`).
 */
export type JobToRun = { id: string; app: string; timeoutSeconds: number; container: string };

/** A Job as `job run` reads it before starting it: paused or not (2026-07-01 only: observed), and its timeout. */
const jobRead = z.object({
  tags: z.record(z.string(), z.string()).nullish(),
  properties: z
    .object({
      runningState: z.string().nullish(),
      configuration: z.object({ replicaTimeout: z.number().nullish() }).nullish(),
      template: z.object({ containers: z.array(z.object({ name: z.string().nullish() })).nullish() }).nullish(),
    })
    .nullish(),
});

/** Whether the Job as read is paused (`runningState` Suspended, at 2026-07-01 only: observed). */
function suspended(job: z.infer<typeof jobRead> | null): boolean {
  return job?.properties?.runningState?.toLowerCase() === "suspended";
}

/** A job paused in the portal: Azure refuses its start with a bare 400 (observed), which azine turns into the way out. */
function paused(app: string, id: string): AzineError {
  return new AzineError("AZURE_OPERATION_FAILED", `${app} is paused in the portal`, {
    next: { kind: "resume-job", job: app },
    retryable: false,
    details: { app: appObject(app, id, "job") },
  });
}

/**
 * Reads the job before its run: NOT_DEPLOYED when its Job doesn't exist
 * (azine.json has it, no deploy made it yet) or isn't the Project's, the paused refusal when
 * someone paused it in the portal; otherwise its timeout.
 */
export async function jobToRun(arm: ArmClient, job: Pick<DeployedApp, "id" | "app" | "projectId">): Promise<JobToRun> {
  const { id, app } = job;
  const found = await readOwnApp(arm, job, jobApiVersion, jobRead);

  if (found === null) {
    throw new AzineError("NOT_DEPLOYED", `The Container Apps job ${app} doesn't exist yet: there is nothing to run until the job is deployed`, {
      next: { kind: "deploy-job", job: app },
      details: { app: appObject(app, id, "job") },
    });
  }

  if (suspended(found)) throw paused(app, id);

  // azine names the container after the job (container-apps-job.ts, `jobBody`); one renamed in the portal is named as Azure has it.
  const names = (found.properties?.template?.containers ?? []).flatMap((entry) => (entry.name === undefined || entry.name === null ? [] : [entry.name]));
  const container = names.find((name) => name === app) ?? names[0] ?? app;

  return { id, app, timeoutSeconds: found.properties?.configuration?.replicaTimeout ?? defaultJobTimeout, container };
}

/** Jobs - Start's answer: `200 {id, name}` (observed), or `202` with a Location to poll (Learn, "Jobs - Start"). */
const startedRead = z.looseObject({ name: z.string().optional() }).nullable();

/**
 * Starts one execution of the Job at `jobId` (`POST …/start` with a `{}`
 * body) and names it: as Start answered, else the newest of its runs;
 * null when there is none. `job run` and the purge (at its own
 * api-version) each word the failure.
 */
export async function startExecution(arm: ArmClient, jobId: string, apiVersion = jobApiVersion): Promise<string | null> {
  const started = await arm.post(`${jobId}/start`, apiVersion, {}, startedRead);

  return started?.name ?? (await readJobRuns(arm, jobId, apiVersion))[0]?.execution ?? null;
}

/**
 * Starts one run now, alongside the schedule (observed: a manual start
 * and a scheduled one run side by side): `POST …/start` with a `{}` body
 * (no body answers 411). Returns the execution's name. A
 * job paused between the read and the start: Azure's 400, read again.
 */
export async function startJobRun(arm: ArmClient, job: JobToRun): Promise<string> {
  try {
    const execution = await startExecution(arm, job.id);

    if (execution === null) throw new AzineError("AZURE_OPERATION_FAILED", `Azure started no run of the job ${job.app}`, { details: { app: appObject(job.app, job.id, "job") } });

    return execution;
  } catch (error) {
    if (error instanceof AzineError && error.details?.status === 400 && (await isPaused(arm, job.id))) throw paused(job.app, job.id);

    throw error;
  }
}

/** Whether the Job is paused now. */
async function isPaused(arm: ArmClient, id: string): Promise<boolean> {
  return suspended(await arm.get(id, jobApiVersion, jobRead));
}

/** How often the run is read while it runs. */
const jobRunPollMs = 5_000;

/** How long past the job's own timeout `job run` waits before it leaves the run to the portal. */
const jobRunMarginMs = 60_000;

/**
 * Reads the run until it ends, or until the job's timeout and a margin have
 * passed since `startedAt` (on `clock`): then it returns it `Running`. The
 * exit code is read as the run ends, as it may be gone later (observed).
 * `onPoll` hears each read.
 */
export async function waitJobRun(arm: ArmClient, clock: Clock, job: JobToRun, execution: string, startedAt: number, onPoll?: (run: JobRun) => void): Promise<JobRun> {
  const deadline = startedAt + job.timeoutSeconds * 1000 + jobRunMarginMs;
  let last: JobRun = { execution, status: "Running", start: null, end: null, reason: null, exitCode: null };

  for (;;) {
    // An execution Start named but the list hasn't caught up with yet reads as still running.
    last = (await readJobRun(arm, job.id, execution)) ?? last;
    onPoll?.(last);

    if (last.status !== "Running" || clock.now() >= deadline) return last;

    await clock.sleep(Math.min(jobRunPollMs, Math.max(0, deadline - clock.now())));
  }
}

/** How many runs `status --json` lists per job; the table shows the first. */
export const shownRuns = 5;

/** A run as `status --json` lists it in `lastRuns`: a `JobRun` without its execution's name. */
export type LastRun = Omit<JobRun, "execution">;

/** Why a run failed, as Azure says it: its timeout (`DeadlineExceeded`), killed (code 137), or its command's exit code. */
export type RunFailure = { kind: "timeout" } | { kind: "killed" } | { kind: "exit"; code: number };

/**
 * Why a failed run failed, or null when Azure says nothing that tells:
 * no reason and no exit code, or exit 0, which names no failure. Both
 * `job run`'s last line and `status`'s row say it from here.
 */
export function runFailure(run: Pick<JobRun, "reason" | "exitCode">): RunFailure | null {
  if (run.reason === "DeadlineExceeded") return { kind: "timeout" };

  if (run.exitCode === 137) return { kind: "killed" };

  return run.exitCode === null || run.exitCode === 0 ? null : { kind: "exit", code: run.exitCode };
}

/** A deployed job as `status` reads it: whether someone paused it in the portal, and its last runs, newest first. */
export type JobState = { paused: boolean; lastRuns: LastRun[] };

/**
 * The job's state and its last `shownRuns` runs (`readJobRuns`), for
 * `status`; a login that may not read the runs sees none. Null when the
 * Job isn't there.
 */
export async function readJobState(arm: ArmClient, jobId: string): Promise<JobState | null> {
  const job = await arm.get(jobId, jobApiVersion, jobRead);

  if (job === null) return null;

  const runs = await whenRefused(readJobRuns(arm, jobId), []);

  return { paused: suspended(job), lastRuns: runs.slice(0, shownRuns).map(({ execution: _execution, ...run }) => run) };
}
