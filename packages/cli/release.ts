// Releases azine's eight binaries, tested as a draft before they're
// published, and attested:
//   bun run release [--dev <n>] [--dry-run | --publish] [--repo <owner/name>]
//   bun run release --resume v<version>-dev.<n> [--repo <owner/name>] [--out <folder>]
//   bun run release --build-only --out <folder>
//   bun run release --workflow <build|linux-help|draft|publish|npm> --out <folder>
//
// On a maintainer's machine (Linux with Docker), it compiles azine for each target in targets.ts,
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
//      --verify-tag`), which nobody can download yet, and uploads its files
//      one after another, each tried again a few times when it fails; it
//      goes on once the draft holds every file at its own size;
//   3. runs Platform tests' binary job on the draft's own files, on the four
//      Windows and macOS runners (`gh workflow run platform-tests.yml --ref
//      <tag> -f release=<tag>`), and waits for it: up to an hour while a job
//      runs, and up to six for GitHub to have a runner. A run cancelled and
//      started again on GitHub is followed;
//   4. publishes the draft only if it passed and the draft still holds the
//      files it was tested with. A failure names the failed checks and
//      leaves nothing published.
// A dev release that stopped after its tag was pushed goes on with
// `--resume <tag>`, the command each stop prints. Nothing is built: the
// release is the tag's commit, whatever this checkout is at, and its files
// are the ones the first try left in dist/release/<version>, or in --out.
// They have to be the ones their SHA256SUMS names, the draft has to be of
// the tag's commit, and each file it holds the very one here (by GitHub's
// sha256 of it); anything else stops before anything is changed. Then the files the
// draft doesn't hold whole are uploaded, and steps 3 and 4 follow; Platform
// tests that already passed on these files, or still run, aren't started
// again.
// `--repo` names the repository (cemcevik/azine unless given; a throwaway
// repository tests the release itself); the tag push and every `gh` call use
// gh's login, GH_TOKEN when set.
//
// A public version (0.1.0 or later, no prerelease) is released only by the
// release workflow on cemcevik/azine (.github/workflows/release.yml), from
// the tag pushed there: GitHub attests its binaries and npm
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
// a prerelease (npm versions can't be reused), and a public version publishes
// from the release workflow, so on this machine `--publish` is always refused,
// saying where the release goes.
import { isPublicVersion } from "@azine/engine";
import { access, chmod, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { packedNpmPackages, packNpmPackages, publishNpmPackages } from "./npm-packages.ts";
import cliPackage from "./package.json" with { type: "json" };
import { testDraft } from "./release-platform-tests.ts";
import { commandLabel, devReleasesRepo, type Draft, draftUploadedAt, fillDraft, type GoingOn, isDevTag, releaseDigests, releaseRefusal, releasesRepo, taggedCommit } from "./release-rules.ts";
import { type ReleaseTarget, releaseTargets } from "./targets.ts";

/** The file in a dev release's folder that names the commit its files were built from. */
const commitFile = "COMMIT";

/** The release workflow's steps (`--workflow <step>`). */
const workflowSteps = ["build", "linux-help", "draft", "publish", "npm"] as const;

type WorkflowStep = (typeof workflowSteps)[number];

const root = join(import.meta.dir, "..", "..");

const { values } = parseArgs({
  options: {
    dev: { type: "string" },
    resume: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    publish: { type: "boolean", default: false },
    repo: { type: "string" },
    "build-only": { type: "boolean", default: false },
    workflow: { type: "string" },
    out: { type: "string" },
  },
});

const { dev, resume } = values;

/** A dev release, a new one or one that goes on. */
const isDev = dev !== undefined || resume !== undefined;
const repo = values.repo ?? (isDev ? devReleasesRepo : releasesRepo);
const buildOnly = values["build-only"];
const workflowStep = values.workflow === undefined ? undefined : readWorkflowStep(values.workflow);

if (dev !== undefined && !/^[1-9][0-9]*$/.test(dev)) fail(`--dev takes a whole number from 1: ${dev}`);

if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) fail(`--repo takes a GitHub repository as <owner>/<name>: ${repo}`);

if (buildOnly && (values.out === undefined || values.publish || values["dry-run"] || dev !== undefined || workflowStep !== undefined)) fail("--build-only takes --out <folder> and nothing else");

if (workflowStep !== undefined && (values.out === undefined || values.publish || values["dry-run"] || dev !== undefined)) fail("--workflow takes --out <folder> and nothing else");

if (resume !== undefined && !isDevTag(resume)) fail(`--resume takes a dev release's tag, as v0.1.0-dev.1: ${resume}`);

if (resume !== undefined && (dev !== undefined || values.publish || values["dry-run"] || buildOnly || workflowStep !== undefined)) fail("--resume takes --repo and --out, and nothing else");

const version = resume !== undefined ? resume.slice(1) : dev === undefined ? cliPackage.version : `${cliPackage.version}-dev.${dev}`;
const tag = `v${version}`;
const out = values.out === undefined ? join(root, "dist", "release", version) : resolve(values.out);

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

if (resume !== undefined) {
  await resumeRelease();
  process.exit(0);
}

if (!buildOnly) {
  // A release is one commit, as committed: nothing uncommitted goes into it.
  if ((await run(["git", "status", "--porcelain"])).trim() !== "") fail("the working tree has changes: commit them first");

  if ((await run(["git", "tag", "--list", tag])).trim() !== "") fail(`the tag ${tag} exists here already${dev === undefined ? "" : `: if its release stopped, ${goOnWith(repo)}; else release the next --dev`}`);

  if ((await run([...withGh, "ls-remote", "--tags", remote, `refs/tags/${tag}`])).trim() !== "") fail(`the tag ${tag} exists on ${repo} already${dev === undefined ? "" : `: if its release stopped, ${goOnWith(repo)}; else release the next --dev`}`);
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

await run([...withGh, "push", remote, `refs/tags/${tag}`], `Delete the tag here (git tag --delete ${tag}) and release again; if the push reached ${repo}, ${goOnWith(repo)}`);

console.log(`release: ${tag} is tagged; if this run is stopped, ${goOnWith(repo)}`);

await finishDevRelease(draftOf(repo, commit, binaries, sumsFile), await releaseDigests(out, releaseTargets).catch((error: Error) => fail(error.message)));

/** Goes on with the dev release `--resume` names: finds its tag's commit and its files, and checks that they belong together before anything is changed. */
async function resumeRelease(): Promise<void> {
  const refs = [`refs/tags/${tag}`, `refs/tags/${tag}^{}`];
  const from = taggedCommit(await run([...withGh, "ls-remote", "--tags", remote, ...refs]), tag);

  if (from === null) fail(`${repo} has no tag ${tag}: its release stopped before anything was there. Delete the tag here if there is one (git tag --delete ${tag}) and release again`);

  const { binaries, sumsFile } = releaseAssets(true);
  const digests = await releaseDigests(out, releaseTargets).catch((error: Error) => fail(`${error.message}\n--resume needs the release's files as they were built; --out names their folder`));
  const record = Bun.file(join(out, commitFile));
  const builtFrom = (await record.exists()) ? (await record.text()).trim() : null;

  if (builtFrom !== null && builtFrom !== from) fail(`the files in ${out} were built from ${builtFrom}, and ${tag} on ${repo} is ${from}; nothing was changed`);

  console.log(`release: going on with ${tag} on ${repo}, built from ${from.slice(0, 12)}`);

  await finishDevRelease(draftOf(repo, from, binaries, sumsFile), digests, { digests, fromCommit: builtFrom !== null });
}

/** A dev release from its pushed tag on: the draft filled, tested and published. */
async function finishDevRelease(draft: Draft, digests: ReadonlyMap<string, string>, goingOn?: GoingOn): Promise<void> {
  const log = (line: string) => console.log(`release: ${line}`);

  try {
    await createDraft(draft, goingOn);

    const uploadedAt = await draftUploadedAt(draft, digests, log);

    await testDraft(draft, uploadedAt, log);

    // The tests may have waited for hours: what goes out is what they tested.
    if ((await draftUploadedAt(draft, digests, log)) !== uploadedAt) fail(`a file of the draft ${tag} was uploaded again while Platform tests ran, so they don't count; nothing was published. To go on, ${draft.goOn}`);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  await publishDraft(repo, `Platform tests passed, and the draft isn't published. To go on, ${draft.goOn}`);
}

/** Runs a command in the repo's root; its stdout, or the script stops with its stderr, and `goOn` when there is something to do about it. */
async function run(command: string[], goOn?: string): Promise<string> {
  const child = Bun.spawn(command, { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);

  if (code !== 0) fail(`${commandLabel(command)} failed (exit ${code}):\n${stderr.trim()}${goOn === undefined ? "" : `\n${goOn}`}`);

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
 * which Linux builds run their --help: every one (a maintainer's machine,
 * emulating the other architecture), the runner's own architecture's (the
 * release workflow), or none.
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

  // What --resume checks the files against.
  if (dev !== undefined) await Bun.write(join(out, commitFile), `${from}\n`);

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

/** The release of `tag` on `where`, built from `from`: what its draft holds and says, and how to go on when it stops. */
function draftOf(where: string, from: string, binaries: string[], sumsFile: string): Draft {
  const notes = `azine ${version}, built from ${from} for ${releaseTargets.map((target) => target.name).join(", ")}. Check a binary against SHA256SUMS (sha256sum --check --ignore-missing SHA256SUMS); azine-action does.`;
  const draft = { tag, repo: where, commit: from, title: `azine ${version}`, notes, prerelease: isDev, files: [...binaries, sumsFile], cwd: root };

  if (!isDev) return { ...draft, goOn: `re-run the failed job, which fills the same draft; a draft of another commit is deleted first (gh release delete ${tag} --repo ${where} --yes, which keeps the tag)` };

  return { ...draft, goOn: goOnWith(where), startOver: `release the next --dev, or delete the draft and its tag (${deleteDraft(where)}) and release again` };
}

/** Fills the draft, created unless an earlier try left it; a failure says what the draft holds and how to go on. */
async function createDraft(draft: Draft, goingOn?: GoingOn): Promise<void> {
  await fillDraft(draft, (line) => console.log(`release: ${line}`), undefined, goingOn).catch((error: Error) => fail(error.message));

  console.log(`release: Platform tests run on the draft's files before it's published`);
}

/** The command that goes on with this dev release from any checkout on this machine. */
function goOnWith(where: string): string {
  const folder = /^[\w./-]+$/.test(out) ? out : `'${out.replaceAll("'", "'\\''")}'`;

  return `run ${process.env["GH_TOKEN"] === undefined ? "" : "with the same GH_TOKEN: "}bun run release --resume ${tag} --repo ${where} --out ${folder}`;
}

/** The commands that take a dev release's draft and tag away again. */
function deleteDraft(where: string): string {
  return `gh release delete ${tag} --repo ${where} --cleanup-tag --yes; git tag --delete ${tag}`;
}

async function publishDraft(where: string, goOn?: string): Promise<void> {
  await run(["gh", "release", "edit", tag, "--repo", where, "--draft=false"], goOn);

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

    await createDraft(draftOf(where, sha, binaries, sumsFile));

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
