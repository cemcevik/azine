#!/usr/bin/env bun
// Usage: bun scripts/platform-plan.ts
//
// The first job of Platform tests (.github/workflows/platform-tests.yml):
// it plans the run (scripts/platform-checks.ts planRun) from the event
// GitHub hands the job, and writes the plan to $GITHUB_OUTPUT and the run's
// summary. It imports nothing but platform-checks.ts, so the job needs no
// `bun install`.
//
// The event (docs.github.com, "Events that trigger workflows", read
// 2026-12-07): `pull_request`'s payload holds the pull request with its
// labels, which the workflow passes in as PR_NUMBER, PR_LABELLED
// (whether run-platform-tests is among them, by `contains()`) and
// PR_ON_DRAFT (the same for platform-tests-on-draft): a test checks they
// name platformLabel and draftLabel;
// `workflow_dispatch`'s inputs come in as INPUT_TARGETS,
// INPUT_TESTS and INPUT_RELEASE. A pull request's changed files come from
// the REST API (`GET /repos/{owner}/{repo}/pulls/{number}/files`, up to
// 3,000 files), with the run's own token. Called by the release workflow
// (`workflow_call`), the event is the caller's (`push` of a
// tag; "Reusing workflows": the called workflow's `github` context is the
// caller's), so the workflow sets PLATFORM_CALLED=true and the inputs are
// read as a dispatch's.
//
// A checkout without the tests (cemcevik/azine holds none)
// plans no tests job: its runs are the binary checks.

import { existsSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";

import { draftLabel, planRun, platformLabel } from "./platform-checks.ts";

import type { Plan, PlanInput } from "./platform-checks.ts";

const event = process.env["GITHUB_EVENT_NAME"];
let input: PlanInput;

if (event === "pull_request") {
  const number = process.env["PR_NUMBER"] ?? "";
  const labelled = process.env["PR_LABELLED"];
  const onDraft = process.env["PR_ON_DRAFT"];

  if (!/^[0-9]+$/.test(number) || (labelled !== "true" && labelled !== "false")) fail(`PR_NUMBER and PR_LABELLED are ${number} and ${labelled ?? ""}: the workflow passes the pull request's number and whether it has the label ${platformLabel}`);

  if (onDraft !== "true" && onDraft !== "false") fail(`PR_ON_DRAFT is ${onDraft ?? ""}: the workflow passes whether the pull request has the label ${draftLabel}`);

  const files = Bun.spawnSync(["gh", "api", "--paginate", `repos/${process.env["GITHUB_REPOSITORY"] ?? ""}/pulls/${number}/files`, "--jq", ".[].filename"], { stdout: "pipe", stderr: "pipe" });

  if (files.exitCode !== 0) fail(`listing the pull request's files failed: ${files.stderr.toString().trim()}`);

  const changed = files.stdout.toString().split("\n").filter((line) => line !== "");

  input = { event, labelled: labelled === "true", onDraft: onDraft === "true", changed };
} else if (event === "workflow_dispatch" || process.env["PLATFORM_CALLED"] === "true") {
  input = { event: "workflow_dispatch", targets: process.env["INPUT_TARGETS"] ?? "all", tests: process.env["INPUT_TESTS"] !== "false", release: process.env["INPUT_RELEASE"] ?? "" };
} else {
  fail(`Platform tests run on a pull request or workflow_dispatch, not ${event ?? "no event"}`);
}

let plan: Plan;

try {
  plan = planRun(input, existsSync(join(import.meta.dir, "..", "packages", "cli", "test")));
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

const matrix = (runners: Plan["binary"] | Plan["tests"]) => JSON.stringify({ include: runners });

const outputs = [
  `source=${plan.source}`,
  `release=${plan.release}`,
  `binary=${matrix(plan.binary)}`,
  `run-binary=${String(plan.binary.length > 0)}`,
  `tests=${matrix(plan.tests)}`,
  `run-tests=${String(plan.tests.length > 0)}`,
  `refused=${plan.refused ?? ""}`,
];

const lines = [`Platform tests: ${plan.refused ?? plan.summary}`, `- binary: ${plan.binary.map((each) => each.target).join(", ") || "none"}`, `- tests: ${plan.tests.map((each) => `${each.target} ${each.part}`).join(", ") || "none"}`];

for (const line of lines) console.log(line);

await appendFile(process.env["GITHUB_OUTPUT"] ?? fail("no GITHUB_OUTPUT"), `${outputs.join("\n")}\n`);

if (process.env["GITHUB_STEP_SUMMARY"] !== undefined) await appendFile(process.env["GITHUB_STEP_SUMMARY"], `${lines.join("\n")}\n`);

/** The plan stops on an input it can't read, as an error annotation on the run. */
function fail(why: string): never {
  console.log(`::error::${why}`);
  process.exit(1);
}
