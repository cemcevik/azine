// Releases azine's eight binaries, tested as a draft before they're
// published, and attested:
//   bun run release [--dev <n>] [--dry-run | --publish] [--repo <owner/name>]
//   bun run release --build-only --out <folder>
//   bun run release --workflow <build|linux-help|draft|publish|npm> --out <folder>
//
// From the dev container, it compiles azine for each target in targets.ts,
// runs each Linux build's --help once in a container (linux-x64 and
// linux-x64-musl under Docker's amd64 emulation, the arm64 builds natively),
// writes one SHA256SUMS for all eight, adds a gzipped copy of the two glibc
// Linux binaries for azine-action (SHA256SUMS lists the binaries alone), and packs the nine npm packages. `--dry-run` stops there.
//
// A dev release (`--dev <n>`, <version>-dev.<n>, a prerelease on the private
// repository, unsigned) then goes on from here:
//   1. it pushes only the tag v<version> to the repository (the commit goes
//      up with it, no branch);
//   2. creates the GitHub release as a draft (`gh release create --draft
//      --verify-tag`), which nobody can download yet;
//   3. runs Platform tests' binary job on the draft's own files, on the four
//      Windows and macOS runners (`gh workflow run platform-tests.yml --ref
//      <tag> -f release=<tag>`), and waits for it;
//   4. publishes the draft only if it passed. A failure names the failed
//      checks and leaves nothing published.
// `--repo` names the repository (cemcevik/azine unless given; a throwaway
// repository tests the release itself); the tag push and every `gh` call use
// gh's login, GH_TOKEN when set.
//
// A public version (0.1.0 or later, no prerelease) is released only by the
// release workflow on cemcevik/azine (.github/workflows/release.yml), from
// the tag pushed to the clean repository: GitHub attests its binaries and npm
// adds provenance to its packages only from a workflow on a GitHub-hosted
// runner in a public repository. Here, anything but `--dry-run` is refused
// for it, `--publish` included. The workflow runs this script's steps:
//   build       the eight binaries, the two .gz, SHA256SUMS and the nine npm
//               tarballs into --out, each Linux build of this runner's
//               architecture run once (the workflow then attests SHA256SUMS'
//               binaries with actions/attest);
//   linux-help  the other architecture's Linux builds from --out, on its
//               own runner;
//   draft       the GitHub release as a draft, from --out's files;
//   publish     the draft published, once Platform tests passed on it;
//   npm         the nine packages published through trusted publishing,
//               platform packages first, the launcher last; run again, it
//               goes on after the ones npm already holds.
//
// `--build-only` is Platform tests' build job: the eight binaries and
// SHA256SUMS from the checkout into <folder>, nothing run, packed or pushed.
//
// `--publish` publishes to npm. A real publish is refused below 0.1.0 and for
// a prerelease (npm versions can't be reused, and the names go public at the
// launch; versions before it are 0.0.N),
// and a public version publishes from the release workflow, so on this
// machine `--publish` is always refused, saying where the release goes.
import { isPublicVersion } from "@azine/engine";
import { access, chmod, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { z } from "zod";

import { packedNpmPackages, packNpmPackages, publishNpmPackages } from "./npm-packages.ts";
import cliPackage from "./package.json" with { type: "json" };
import { commandLabel, devReleasesRepo, failedChecks, releaseRefusal, releasesRepo } from "./release-rules.ts";
import { type ReleaseTarget, releaseTargets } from "./targets.ts";

/** Platform tests' workflow file, which a dev release runs on its draft. */
const platformTests = "platform-tests.yml";

/** The release workflow's steps (`--workflow <step>`). */
const workflowSteps = ["build", "linux-help", "draft", "publish", "npm"] as const;

type WorkflowStep = (typeof workflowSteps)[number];

const root = join(import.meta.dir, "..", "..");

const { values } = parseArgs({
  options: {
    dev: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    publish: { type: "boolean", default: false },
    repo: { type: "string" },
    "build-only": { type: "boolean", default: false },
    workflow: { type: "string" },
    out: { type: "string" },
  },
});

const dev = values.dev;
const repo = values.repo ?? (dev === undefined ? releasesRepo : devReleasesRepo);
const buildOnly = values["build-only"];
const workflowStep = values.workflow === undefined ? undefined : readWorkflowStep(values.workflow);

if (dev !== undefined && !/^[1-9][0-9]*$/.test(dev)) fail(`--dev takes a whole number from 1: ${dev}`);

if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) fail(`--repo takes a GitHub repository as <owner>/<name>: ${repo}`);

if (buildOnly && (values.out === undefined || values.publish || values["dry-run"] || dev !== undefined || workflowStep !== undefined)) fail("--build-only takes --out <folder> and nothing else");

if (workflowStep !== undefined && (values.out === undefined || values.publish || values["dry-run"] || dev !== undefined)) fail("--workflow takes --out <folder> and nothing else");

const version = dev === undefined ? cliPackage.version : `${cliPackage.version}-dev.${dev}`;
const tag = `v${version}`;
const out = values.out ?? join(root, "dist", "release", version);

// Refused before anything is built or checked, so a release below 0.1.0 never gets as far as npm.
const refusal = releaseRefusal(version, { publish: values.publish, dryRun: values["dry-run"], buildOnly, workflow: workflowStep !== undefined });

if (refusal !== null) fail(refusal);

if (workflowStep !== undefined) {
  await runWorkflowStep(workflowStep);
  process.exit(0);
}

/** The repository as git reaches it, with gh's login as the credential (GH_TOKEN when set), so `--repo` needs no remote of its own. */
const remote = `https://github.com/${repo}.git`;
const withGh = ["git", "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

if (!buildOnly) {
  // A release is one commit, as committed: nothing uncommitted goes into it.
  if ((await run(["git", "status", "--porcelain"])).trim() !== "") fail("the working tree has changes: commit them first");

  if ((await run(["git", "tag", "--list", tag])).trim() !== "") fail(`the tag ${tag} exists here already`);

  if ((await run([...withGh, "ls-remote", "--tags", remote, `refs/tags/${tag}`])).trim() !== "") fail(`the tag ${tag} exists on ${repo} already`);
}

const commit = (await run(["git", "rev-parse", "HEAD"])).trim();

const { binaries, sumsFile } = await build(commit, buildOnly ? { runs: "none", gzipped: false } : { runs: "all", gzipped: true });

if (buildOnly) process.exit(0);

await packAndDryRun();

if (values["dry-run"]) {
  console.log("release: --dry-run, nothing tagged or released");
  process.exit(0);
}

await run(["git", "tag", "--annotate", tag, "--message", `azine ${version}`, commit]);

await run([...withGh, "push", remote, `refs/tags/${tag}`]);

await createDraft(repo, commit, binaries, sumsFile);

await testDraft(commit);

await publishDraft(repo);

/** Runs a command in the repo's root; its stdout, or the script stops with its stderr. */
async function run(command: string[]): Promise<string> {
  const child = Bun.spawn(command, { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);

  if (code !== 0) fail(`${commandLabel(command)} failed (exit ${code}):\n${stderr.trim()}`);

  return stdout;
}

function fail(message: string): never {
  console.error(`release: ${message}`);
  process.exit(1);
}

function readWorkflowStep(step: string): WorkflowStep {
  const found = workflowSteps.find((each) => each === step);

  if (found === undefined) fail(`--workflow takes one of ${workflowSteps.join(", ")}: ${step}`);

  return found;
}

/** Docker's platform for this machine's own Linux builds, which it runs without emulation. */
function hostLinuxPlatform(): "linux/amd64" | "linux/arm64" | null {
  if (process.arch === "x64") return "linux/amd64";

  if (process.arch === "arm64") return "linux/arm64";

  return null;
}

/** Runs a Linux build's --help once on its machine (no login and no network needed); anything but azine's help stops the release. */
async function runOnLinux(target: ReleaseTarget, binary: string): Promise<void> {
  if (target.linuxRun === null) return;

  const { platform, image } = target.linuxRun;
  const help = await run(["docker", "run", "--rm", "--platform", platform, "--network", "none", "--volume", `${binary}:/azine:ro`, image, "/azine", "--help"]);

  if (!help.startsWith("azine:")) fail(`the ${target.name} binary's --help printed something else in ${image} (${platform}):\n${help.slice(0, 300)}`);

  console.log(`release: ${target.binary} ran --help in ${image} (${platform})`);
}

/**
 * Builds the eight binaries into `out` with their SHA256SUMS, and with
 * `gzipped` the two gzipped copies (all but `--build-only`). `runs` says
 * which Linux builds run their --help: every one (the dev container,
 * emulating amd64), the runner's own architecture's (the release
 * workflow), or none.
 */
async function build(from: string, { runs, gzipped }: { runs: "all" | "host" | "none"; gzipped: boolean }): Promise<{ binaries: string[]; sumsFile: string }> {
  console.log(`release: azine ${version} from ${from.slice(0, 12)} for ${releaseTargets.length} platforms`);

  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });

  const sums: string[] = [];
  const host = hostLinuxPlatform();
  const leftToOtherRunner: string[] = [];

  for (const target of releaseTargets) {
    const binary = join(out, target.binary);

    await run(["bun", join(root, "packages", "cli", "build.ts"), binary, target.name, version]);

    if (runs === "all" || (runs === "host" && target.linuxRun?.platform === host)) await runOnLinux(target, binary);
    else if (runs === "host" && target.linuxRun !== null) leftToOtherRunner.push(target.binary);

    const bytes = new Uint8Array(await Bun.file(binary).arrayBuffer());
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

    // sha256sum's own format; azine-action checks its binary's line with `sha256sum --check`.
    sums.push(`${sha256}  ${target.binary}\n`);

    if (target.gzipped !== null && gzipped) {
      const packed = Bun.gzipSync(bytes, { level: 9 });

      // azine-action checks what it unpacks against the binary's SHA256SUMS line, so the copy must unpack to the very same bytes.
      if (new Bun.CryptoHasher("sha256").update(Bun.gunzipSync(packed)).digest("hex") !== sha256) fail(`${target.gzipped} doesn't unpack to ${target.binary}`);

      await Bun.write(join(out, target.gzipped), packed);
      console.log(`release: ${target.gzipped} is ${String(Math.round((packed.length / bytes.length) * 100))}% of ${target.binary}`);
    }
  }

  if (leftToOtherRunner.length > 0) console.log(`release: ${leftToOtherRunner.join(" and ")} run --help on the ${host === "linux/amd64" ? "arm64" : "x64"} runner`);

  const files = releaseAssets(gzipped);

  await Bun.write(files.sumsFile, sums.join(""));

  console.log(`release: ${out}`);

  for (const line of sums) console.log(`release: ${line.trimEnd()}`);

  return files;
}

/** The release's files in `out`: each target's binary and, with `gzipped`, its gzipped copy, then SHA256SUMS. */
function releaseAssets(gzipped: boolean) {
  const binaries = releaseTargets.flatMap((target) => [join(out, target.binary), ...(gzipped && target.gzipped !== null ? [join(out, target.gzipped)] : [])]);

  return { binaries, sumsFile: join(out, "SHA256SUMS") };
}

/** Packs the nine npm packages from `out`'s binaries and dry-runs each publish. */
async function packAndDryRun() {
  const packages = await packNpmPackages(version, join(out, "npm"), (target) => join(out, target.binary));

  await publishNpmPackages(packages, version, undefined, true).catch((error: Error) => fail(error.message));

  for (const each of packages) console.log(`release: npm publish --dry-run ${each.name}: ${each.tarball}`);

  return packages;
}

/** The release's files in `out` as the build step wrote them: the eight binaries, their gzipped copies, and SHA256SUMS. */
async function releaseFiles(): Promise<{ binaries: string[]; sumsFile: string }> {
  const files = releaseAssets(true);

  for (const file of [...files.binaries, files.sumsFile]) await access(file).catch(() => fail(`${file} is missing: the build step writes it`));

  return files;
}

/** Creates the GitHub release of `tag` on `where` as a draft, with `binaries` and `sumsFile`. */
async function createDraft(where: string, from: string, binaries: string[], sumsFile: string): Promise<void> {
  const notes = `azine ${version}, built from ${from} for ${releaseTargets.map((target) => target.name).join(", ")}. Check a binary against SHA256SUMS (sha256sum --check --ignore-missing SHA256SUMS); azine-action does.`;

  await run(["gh", "release", "create", tag, "--repo", where, "--draft", "--verify-tag", "--title", `azine ${version}`, "--notes", notes, ...(dev === undefined ? [] : ["--prerelease"]), ...binaries, sumsFile]);

  console.log(`release: ${tag} drafted on ${where}; Platform tests run on its files before it's published`);
}

async function publishDraft(where: string): Promise<void> {
  await run(["gh", "release", "edit", tag, "--repo", where, "--draft=false"]);

  console.log(`release: ${tag} released on ${where}`);
}

/**
 * One step of the release workflow on cemcevik/azine. Each one first checks
 * it runs there, on the tag of this checkout's public version, as GitHub
 * Actions sets GITHUB_REPOSITORY, GITHUB_REF and GITHUB_SHA.
 */
async function runWorkflowStep(step: WorkflowStep): Promise<void> {
  const where = process.env["GITHUB_REPOSITORY"] ?? "";
  const ref = process.env["GITHUB_REF"] ?? "";
  const sha = process.env["GITHUB_SHA"] ?? "";
  const expected = `refs/tags/${tag}`;
  const found = !isPublicVersion(version) ? `azine ${version} isn't a public version` : process.env["GITHUB_ACTIONS"] !== "true" ? "not in GitHub Actions" : where !== releasesRepo ? `the repository is ${where || "unset"}` : ref !== expected ? `GITHUB_REF is ${ref || "unset"}` : null;

  if (found !== null) fail(`--workflow runs in the release workflow on ${releasesRepo} (GITHUB_REF ${expected}): ${found}`);

  if (step === "build") {
    await build(sha, { runs: "host", gzipped: true });
    await packAndDryRun();

    return;
  }

  if (step === "linux-help") {
    const host = hostLinuxPlatform();

    for (const target of releaseTargets.filter((each) => each.linuxRun !== null && each.linuxRun.platform === host)) {
      const binary = join(out, target.binary);

      // A workflow artifact keeps no file modes (actions/upload-artifact's README, "Permission Loss").
      await chmod(binary, 0o755);
      await runOnLinux(target, binary);
    }

    return;
  }

  if (step === "draft") {
    const { binaries, sumsFile } = await releaseFiles();

    await createDraft(where, sha, binaries, sumsFile);

    return;
  }

  if (step === "publish") {
    await publishDraft(where);

    return;
  }

  const packages = await packedNpmPackages(version, join(out, "npm"));

  await publishNpmPackages(packages, version, undefined, false, (line) => console.log(`release: ${line}`)).catch((error: Error) => fail(`${error.message}\nEach of the nine packages' trusted publishers on npmjs.com must allow npm publish (Allowed actions). Once the cause is fixed, re-run the npm job: it goes on after the packages npm already holds. A package published wrong is fixed by the next patch version, as npm versions can't be reused`));

  console.log(`release: ${packages.length} npm packages are on npm at ${version}`);
}

/**
 * Runs Platform tests' binary job on a dev release's draft and waits for it
 * (up to an hour; a run takes about ten minutes); stops the release,
 * naming the failed checks, unless it passed. The release workflow calls
 * Platform tests as a job of its own instead.
 */
async function testDraft(from: string): Promise<void> {
  const started = Date.now();

  await run(["gh", "workflow", "run", platformTests, "--repo", repo, "--ref", tag, "-f", `release=${tag}`]);

  const id = await findRun(from, started);
  const url = `https://github.com/${repo}/actions/runs/${String(id)}`;

  console.log(`release: Platform tests on the draft: ${url}`);

  const reported = new Set<string>();
  const view = z.object({ status: z.string(), conclusion: z.string(), jobs: z.array(z.object({ name: z.string(), status: z.string(), conclusion: z.string() })) });

  for (;;) {
    if (Date.now() - started > 60 * 60_000) fail(`Platform tests on the draft ${tag} took over an hour (${url}); the draft stays unpublished`);

    const state = view.parse(JSON.parse(await run(["gh", "run", "view", String(id), "--repo", repo, "--json", "status,conclusion,jobs"])));

    for (const job of state.jobs) {
      if (job.status !== "completed" || reported.has(job.name)) continue;

      reported.add(job.name);
      console.log(`release: Platform tests ${job.name}: ${job.conclusion}`);
    }

    if (state.status === "completed") {
      if (state.conclusion === "success") {
        console.log(`release: Platform tests passed on the draft ${tag}`);

        return;
      }

      const failedJobs = state.jobs.filter((job) => job.conclusion !== "success" && job.conclusion !== "skipped").map((job) => job.name);

      fail(
        [
          `Platform tests failed on the draft ${tag} (${url}): ${failedJobs.join(", ") || state.conclusion}`,
          ...(await failedChecks(id, repo, root)),
          `The draft stays unpublished and npm untouched. Fix it, then delete the draft and its tag (gh release delete ${tag} --repo ${repo} --cleanup-tag --yes; git tag --delete ${tag}) and release again${dev === undefined ? "" : ", or release the next --dev"}.`,
        ].join("\n"),
      );
    }

    await Bun.sleep(30_000);
  }
}

/** The run `gh workflow run` started: the newest dispatch of Platform tests on this commit for this tag since `started` (gh prints no run ID). */
async function findRun(from: string, started: number): Promise<number> {
  const list = z.array(z.object({ databaseId: z.number(), displayTitle: z.string(), headSha: z.string(), createdAt: z.string() }));

  for (let attempt = 0; attempt < 24; attempt += 1) {
    await Bun.sleep(5_000);

    const runs = list.parse(JSON.parse(await run(["gh", "run", "list", "--repo", repo, "--workflow", platformTests, "--event", "workflow_dispatch", "--json", "databaseId,displayTitle,headSha,createdAt", "--limit", "20"])));
    // The clock of GitHub and this machine may differ by a little.
    const found = runs.find((each) => each.headSha === from && each.displayTitle === `Platform tests: draft ${tag}` && Date.parse(each.createdAt) >= started - 60_000);

    if (found !== undefined) return found.databaseId;
  }

  fail(`no Platform tests run started for ${tag} on ${repo} within two minutes; the draft stays unpublished`);
}
