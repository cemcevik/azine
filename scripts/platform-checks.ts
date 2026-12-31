// What Platform tests (.github/workflows/platform-tests.yml) run and check,
// shared by scripts/platform-tests.ts, which plans a run and runs the
// checks, and by the repository's tests, which pin azine.json's golden on
// Linux and test the plan.

/** The runners' targets, as the release names them (packages/cli/targets.ts) and the workflow's matrix lists them. */
export const platformTargets = ["win32-x64", "darwin-arm64", "win32-arm64", "darwin-x64"] as const;

export type PlatformTarget = (typeof platformTargets)[number];

/**
 * Each target's runner, GitHub's standard ones
 * (docs.github.com, "GitHub-hosted runners", read 2026-12-06), and whether
 * the `tests` job runs there too, and in how many parts: it runs on one
 * Windows and one macOS. Windows takes several times as long as macOS (over
 * 30 minutes in one job, observed 2026-12-31), so its test files are split
 * over four jobs side by side.
 */
export const platformRunners: Record<PlatformTarget, { runner: string; binary: string; testParts: number }> = {
  "win32-x64": { runner: "windows-2025", binary: "azine-win32-x64.exe", testParts: 4 },
  "darwin-arm64": { runner: "macos-15", binary: "azine-darwin-arm64", testParts: 1 },
  "win32-arm64": { runner: "windows-11-arm", binary: "azine-win32-arm64.exe", testParts: 0 },
  "darwin-x64": { runner: "macos-15-intel", binary: "azine-darwin-x64", testParts: 0 },
};

/** scripts/platform-tests.ts's checks, in the order it runs them. */
export const platformChecks = ["checksum", "help", "config-dir", "azine-json", "railpack-home", "railpack-dir"] as const;

export type PlatformCheck = (typeof platformChecks)[number];

/**
 * The commands the azine-json check runs, each with `--json`, on a copy of
 * scripts/platform-tests/project: the binary under test on Windows and macOS, this
 * checkout's azine on Linux, both compared with scripts/platform-tests/azine.json.
 */
export const platformCommands = [
  ["app", "add", "--path", "web", "--name", "platform-copy"],
  ["job", "add", "nightly", "--from", "platform-web", "--command", "node index.js --once", "--schedule", "0 2 * * *", "--cpu", "0.5", "--memory", "1Gi"],
];

/** The label that runs Platform tests on a pull request to `main`; only people with write access can add one. */
export const platformLabel = "run-platform-tests";

/**
 * The label of a release's own pull request to `main`, whose Windows and
 * macOS checks run once, on the release's draft, before anything is
 * published (the release workflow, release.yml); only people with write
 * access can add one. `platformLabel` beside it runs them here all the same.
 */
export const draftLabel = "platform-tests-on-draft";

/**
 * What the binaries and the tests are built from: a pull request that
 * changes none of these runs no Windows or macOS job (as Vercel CLI's
 * validate-binary.yml filters its paths, read 2026-12-06). A folder ends
 * in `/`; anything else is one file.
 */
export const binarySources = [
  "packages/",
  "content/",
  "skills/",
  "scripts/platform-tests/",
  "scripts/platform-tests.ts",
  "scripts/platform-checks.ts",
  "scripts/platform-plan.ts",
  "scripts/platform-docker.ts",
  "package.json",
  "bun.lock",
  "tsconfig.base.json",
  ".gitattributes",
  ".github/workflows/platform-tests.yml",
];

/** Whether a changed file is one the binaries or the tests are built from. */
export function buildsTheBinary(path: string): boolean {
  return binarySources.some((source) => (source.endsWith("/") ? path.startsWith(source) : path === source));
}

/** What started the run, as the plan job reads it from the event. */
export type PlanInput =
  /** A pull request to `main`: whether it has `platformLabel`, whether `draftLabel`, and the files it changes. */
  | { event: "pull_request"; labelled: boolean; onDraft: boolean; changed: string[] }
  /**
   * `gh workflow run platform-tests.yml`: the targets (`all`, `none` for the
   * Linux jobs alone, or a comma list), whether the tests job runs, and a
   * draft release's tag, whose own files the binary job checks instead of
   * a build of the commit.
   */
  | { event: "workflow_dispatch"; targets: string; tests: boolean; release: string };

/** One runner of the binary job, as the matrix's include lists it. */
export type PlatformRunner = { target: PlatformTarget; runner: string; binary: string };

/** One runner of the tests job, and the part of the test files it runs, as `bun test --shard` takes it (`1/4`). */
export type TestRunner = PlatformRunner & { part: string };

/**
 * What the run does: the Linux job that hands the binaries over (`build`
 * from the commit, `draft` from a release's draft, `none`), each job's
 * runners, and, when the gate fails before anything runs, why.
 */
export type Plan = { source: "build" | "draft" | "none"; release: string; binary: PlatformRunner[]; tests: TestRunner[]; refused: string | null; summary: string };

/**
 * The run's plan, or an error naming the input it can't read. Without
 * `treeHasTests` (cemcevik/azine holds no tests), no tests
 * job is planned: the run is the binary checks alone.
 */
export function planRun(input: PlanInput, treeHasTests = true): Plan {
  const plan = planFor(input);

  return treeHasTests ? plan : { ...plan, tests: [] };
}

function planFor(input: PlanInput): Plan {
  if (input.event === "pull_request") {
    const touched = input.changed.filter(buildsTheBinary);

    if (touched.length === 0) return none(`nothing the binaries are built from changed (${input.changed.length} files), so no Windows or macOS job runs`);

    if (!input.labelled && input.onDraft) return none(`the label ${draftLabel}: the release workflow runs the Windows and macOS checks on the release's draft, before it is published`);

    if (!input.labelled) return { ...none(""), refused: `this pull request changes what the binaries are built from (${touched.slice(0, 3).join(", ")}${touched.length > 3 ? ", …" : ""}); add the label ${platformLabel} to run Platform tests on Windows and macOS` };

    return planned("build", "", [...platformTargets], true, `the label ${platformLabel}: ${touched.length} of ${input.changed.length} changed files are built into the binaries`);
  }

  const targets = readTargets(input.targets);
  const release = input.release.trim();

  // `none` still builds: the Linux jobs alone, for a change to the workflow itself.
  if (release === "") return planned("build", "", targets, input.tests, `dispatched: ${describe(targets)}${input.tests ? "" : ", no tests"}`);

  if (!/^v[0-9]+\.[0-9]+\.[0-9]+(-dev\.[0-9]+)?$/.test(release)) throw new Error(`the release input is ${release}; give a release tag, v<major>.<minor>.<patch> or v<major>.<minor>.<patch>-dev.<n>, as v0.0.15-dev.1`);

  return planned("draft", release, targets, false, `the draft ${release}: ${describe(targets)}`);
}

function none(summary: string): Plan {
  return { source: "none", release: "", binary: [], tests: [], refused: null, summary };
}

function planned(source: "build" | "draft", release: string, targets: PlatformTarget[], tests: boolean, summary: string): Plan {
  const runners = targets.map((target) => ({ target, runner: platformRunners[target].runner, binary: platformRunners[target].binary }));

  const parts = runners.flatMap((each) => {
    const { testParts } = platformRunners[each.target];

    return Array.from({ length: testParts }, (_, index) => ({ ...each, part: `${String(index + 1)}/${String(testParts)}` }));
  });

  return { source, release, binary: runners, tests: tests ? parts : [], refused: null, summary };
}

function describe(targets: PlatformTarget[]): string {
  return targets.length === 0 ? "the Linux jobs alone" : targets.join(", ");
}

/** The targets input: `all`, `none`, or a comma list of platformTargets. */
function readTargets(text: string): PlatformTarget[] {
  const trimmed = text.trim();

  if (trimmed === "" || trimmed === "all") return [...platformTargets];

  if (trimmed === "none") return [];

  const named = trimmed.split(",").map((each) => each.trim());
  const unknown = named.filter((each) => !platformTargets.some((target) => target === each));

  if (unknown.length > 0) throw new Error(`no target ${unknown.join(", ")}; the targets input is all, none, or a comma list of ${platformTargets.join(", ")}`);

  return platformTargets.filter((target) => named.includes(target));
}
