// A dev release's Platform tests, on its draft: the run on GitHub that
// tested the draft as it is now is used, whether it passed or still goes on,
// and one is started only when there is none. Followed until it passes or
// has to stop the release. A test calls this with a stand-in for gh and a
// clock of its own.
//
// Sources: docs.github.com, REST "Workflow runs" (`created_at`,
// `run_attempt`, a run's `queued` status); "Re-run workflows and jobs" (a
// re-run is the same run on the same commit, and one of the failed jobs
// alone keeps the others' results and what they handed on); "Actions limits"
// (a job waits in the queue for 24 hours at most), read 2026-12-30.
import { z } from "zod";

import { platformTargets } from "../../scripts/platform-checks.ts";
import { type Draft, failedChecks, gh, ghTried, retryWaits, stopped } from "./release-rules.ts";

/** Platform tests' workflow file, which a dev release runs on its draft. */
const platformTests = "platform-tests.yml";

/** The workflow's last job, which fails when another job didn't pass, a cancelled one included. */
const gateJob = "platform-tests";

const minute = 60_000;

/** How long the tests may run, counted while a job has a runner; a run takes about ten minutes. */
const runningLimit = 60 * minute;

/** How long they may wait with no job on a runner: GitHub has none free, or is having trouble. */
const waitingLimit = 6 * 60 * minute;

/** How often a wait for a runner is said again. */
const waitingLine = 10 * minute;

/** How long a cancelled run is given to be started again on GitHub. */
const cancelledLimit = 15 * minute;

const pollEvery = 30_000;

/** The time as this script reads it, and its waits. */
export type Clock = { now: () => number; sleep: (ms: number) => Promise<void> };

const systemClock: Clock = { now: () => Date.now(), sleep: (ms) => Bun.sleep(ms) };

type Settings = { draft: Draft; uploadedAt: number; log: (line: string) => void; clock: Clock; waits: readonly number[] };

const runList = z.array(z.object({ databaseId: z.number(), displayTitle: z.string(), headSha: z.string(), createdAt: z.string() }));

/** `gh run view --json` without `--attempt`: the newest attempt's state and jobs, those a re-run kept included, and when the run was first made (observed on a run of three attempts, 2026-12-30). */
const runView = z.object({ status: z.string(), conclusion: z.string(), attempt: z.number(), jobs: z.array(z.object({ name: z.string(), status: z.string(), conclusion: z.string() })) });

type Run = z.infer<typeof runView>;

/**
 * Returns once Platform tests passed on the draft, whose files were last
 * uploaded at `uploadedAt`; throws, naming what failed and how to go on,
 * when they didn't. Nothing here publishes.
 */
export async function testDraft(draft: Draft, uploadedAt: number, log: (line: string) => void, clock: Clock = systemClock, waits: readonly number[] = retryWaits): Promise<void> {
  const settings = { draft, uploadedAt, log, clock, waits };
  const earlier = await earlierRun(settings);
  let id = earlier ?? (await startRun(settings));
  let started = earlier === null;

  for (;;) {
    log(`Platform tests on the draft: ${runUrl(draft, id)}`);

    const end = await follow(settings, id);

    if (end === "passed") {
      log(`Platform tests passed on the draft ${draft.tag}`);

      return;
    }

    if (end === "partial") {
      if (started) throw stopped(draft, `Platform tests on the draft ${draft.tag} (${runUrl(draft, id)}) passed without checking every binary`);

      log("that run didn't check every binary: starting one that does");
      id = await startRun(settings);
      started = true;
    } else {
      id = end.newer;
      started = false;
      log("that run was cancelled for a newer one");
    }
  }
}

function runUrl({ repo }: Draft, id: number): string {
  return `https://github.com/${repo}/actions/runs/${String(id)}`;
}

/** Runs gh for its answer, as JSON text, trying again when it fails; a stop when it goes on failing. */
async function answer({ draft, log, waits }: Settings, args: string[], what: string): Promise<string> {
  const { stdout, failure } = await ghTried([...args, "--repo", draft.repo], draft.cwd, what, log, waits);

  if (failure !== null) throw stopped(draft, `${what} failed: ${failure}`);

  return stdout;
}

/** The draft's runs of Platform tests, newest first: started for this tag, on its commit. */
async function draftRuns(settings: Settings) {
  const { tag, commit } = settings.draft;
  const runs = runList.parse(JSON.parse(await answer(settings, ["run", "list", "--workflow", platformTests, "--event", "workflow_dispatch", "--commit", commit, "--json", "databaseId,displayTitle,headSha,createdAt", "--limit", "50"], "listing Platform tests' runs")));

  return runs.filter((run) => run.headSha === commit && run.displayTitle === `Platform tests: draft ${tag}`).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/**
 * The draft's runs that can only have tested its files as they are now: first
 * made after the last upload. When a run was started again doesn't count,
 * as a re-run of the failed jobs tests the files its first attempt fetched.
 */
async function currentRuns(settings: Settings) {
  return (await draftRuns(settings)).filter((run) => Date.parse(run.createdAt) >= settings.uploadedAt);
}

async function viewRun(settings: Settings, id: number): Promise<Run> {
  return runView.parse(JSON.parse(await answer(settings, ["run", "view", String(id), "--json", "status,conclusion,attempt,jobs"], "reading Platform tests' run")));
}

/** Whether a passed run checked the binary on each of the four runners: one started by hand may name fewer. */
function checkedAll({ jobs }: Run): boolean {
  return platformTargets.every((target) => jobs.some((job) => job.name === `binary ${target}` && job.conclusion === "success"));
}

/** Whether a completed run was cancelled, not failed: GitHub's word for it, or jobs that were cancelled (GitHub found no runner for them) and none that failed but the gate. */
function wasCancelled({ conclusion, jobs }: Run): boolean {
  if (conclusion === "cancelled") return true;

  const others = jobs.filter((job) => job.name !== gateJob && job.conclusion !== "success" && job.conclusion !== "skipped");

  return others.length > 0 && others.every((job) => job.conclusion === "cancelled");
}

/** The newest run that says something about the draft as it is now: one that goes on, or passed on every runner. Null when there is none, or the newest one failed. */
async function earlierRun(settings: Settings): Promise<number | null> {
  for (const { databaseId } of await currentRuns(settings)) {
    const run = await viewRun(settings, databaseId);

    if (run.status !== "completed" || (run.conclusion === "success" && checkedAll(run))) return databaseId;

    if (run.conclusion === "success" || wasCancelled(run)) continue;

    settings.log(`Platform tests failed on this draft before (${runUrl(settings.draft, databaseId)}): starting them again`);

    return null;
  }

  return null;
}

/** Starts Platform tests on the draft and finds the run, which gh doesn't name: the one of this draft that wasn't there before. Started once: a second try after a lost answer would cancel the first. */
async function startRun(settings: Settings): Promise<number> {
  const { draft, clock } = settings;
  const { tag, repo, cwd } = draft;
  const known = new Set((await draftRuns(settings)).map((run) => run.databaseId));
  const { stderr, code } = await gh(["workflow", "run", platformTests, "--repo", repo, "--ref", tag, "-f", `release=${tag}`], cwd);

  if (code !== 0) throw stopped(draft, `gh workflow run ${platformTests} failed (exit ${String(code)}): ${stderr}`);

  for (let attempt = 0; attempt < 24; attempt += 1) {
    await clock.sleep(5_000);

    const found = (await draftRuns(settings)).find((run) => !known.has(run.databaseId));

    if (found !== undefined) return found.databaseId;
  }

  throw stopped(draft, `no Platform tests run started for ${tag} on ${repo} within two minutes`);
}

/** Waits for a run to end: `passed`, `partial` when it passed without checking every binary, or the newer run that took its place. Throws when it failed or took too long. */
async function follow(settings: Settings, id: number): Promise<"passed" | "partial" | { newer: number }> {
  const { draft, log, clock } = settings;
  let attempt = 0;
  let spent = { running: 0, waiting: 0, cancelled: 0 };
  let said = 0;
  let reported = new Set<string>();
  let last = clock.now();

  for (;;) {
    const run = await viewRun(settings, id);
    const now = clock.now();
    const since = now - last;

    last = now;

    if (run.attempt !== attempt) {
      if (attempt !== 0) log(`Platform tests were started again on GitHub (attempt ${String(run.attempt)})`);

      attempt = run.attempt;
      spent = { running: 0, waiting: 0, cancelled: 0 };
      said = 0;
      reported = new Set();
    }

    for (const job of run.jobs) {
      if (job.status !== "completed" || reported.has(job.name)) continue;

      reported.add(job.name);
      log(`Platform tests ${job.name}: ${job.conclusion}`);
    }

    if (run.status === "completed") {
      if (run.conclusion === "success") return checkedAll(run) ? "passed" : "partial";

      if (!wasCancelled(run)) throw await failed(draft, id, run);

      const newer = await newerRun(settings, id);

      if (newer !== null) return { newer };

      if (spent.cancelled === 0) log(`Platform tests were cancelled on GitHub; waiting ${span(cancelledLimit)} for them to be started again there`);

      spent.cancelled += Math.max(since, 1);

      if (spent.cancelled > cancelledLimit) throw stopped(draft, `Platform tests on the draft ${draft.tag} were cancelled (${runUrl(draft, id)}) and not started again within ${span(cancelledLimit)}`);
    } else if (run.jobs.some((job) => job.status === "in_progress")) {
      spent.running += since;

      if (spent.running > runningLimit) throw stopped(draft, `Platform tests on the draft ${draft.tag} ran for over ${span(runningLimit)} (${runUrl(draft, id)})`);
    } else {
      spent.waiting += since;

      if (spent.waiting > waitingLimit) throw stopped(draft, `Platform tests on the draft ${draft.tag} waited over ${span(waitingLimit)} for a runner on GitHub (${runUrl(draft, id)})`);

      if (spent.waiting - said >= waitingLine) {
        said = spent.waiting;
        log(`Platform tests have waited ${span(spent.waiting)} for a runner on GitHub (${span(waitingLimit)} at most)`);
      }
    }

    await clock.sleep(pollEvery);
  }
}

/** The newest run of the draft as it is now made after run `id`: starting the tests again as a new run cancels the one before it (the workflow's concurrency group). */
async function newerRun(settings: Settings, id: number): Promise<number | null> {
  const runs = await currentRuns(settings);
  const index = runs.findIndex((run) => run.databaseId === id);
  const newest = runs[0];

  return newest === undefined || index <= 0 ? null : newest.databaseId;
}

/** Why the release stops at a failed run: its failed jobs and their failed checks, then what to do. */
async function failed(draft: Draft, id: number, run: Run): Promise<Error> {
  const jobs = run.jobs.filter((job) => job.conclusion !== "success" && job.conclusion !== "skipped").map((job) => job.name);

  return new Error(
    [
      `Platform tests failed on the draft ${draft.tag} (${runUrl(draft, id)}): ${jobs.join(", ") || run.conclusion}`,
      ...(await failedChecks(id, draft.repo, draft.cwd)),
      `The draft stays unpublished and npm untouched. When azine is at fault, fix it, then ${draft.startOver ?? "release again"}. When it isn't, test the same files again: ${draft.goOn}.`,
    ].join("\n"),
  );
}

/** A time in words: whole hours, else minutes. */
function span(ms: number): string {
  const minutes = Math.round(ms / minute);

  if (minutes % 60 !== 0) return `${String(minutes)} minutes`;

  return minutes === 60 ? "an hour" : `${String(minutes / 60)} hours`;
}
