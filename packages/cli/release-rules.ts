// The parts of the release script a test can call at any version, with a
// stand-in for gh: which runs it refuses before anything happens, how it
// names a command that failed, the draft it fills file by file, or goes on
// with after a stop, and the failed checks it reads from a Platform tests
// run. release.ts runs as a script, so these live apart.
import { isPublicVersion } from "@azine/engine";
import { basename, join } from "node:path";

import { z } from "zod";

import { publishRefusal } from "./npm-packages.ts";
import type { ReleaseTarget } from "./targets.ts";

/** The repo whose releases azine-action downloads from: the public repository from 0.1.0 on. */
export const releasesRepo = "cemcevik/azine";

/** The private development repository, where dev releases (a version below 0.1.0 or with a prerelease part) go. */
export const devReleasesRepo = "cemcevik/azine-dev";

/** What a run of `bun run release` asks for, by its flags. */
export type ReleaseAsk = { publish: boolean; dryRun: boolean; buildOnly: boolean; workflow: boolean };

/**
 * Why `bun run release` refuses to release `version` as `ask` says, before
 * anything is built or checked; null when it goes on. `--publish` is
 * refused below 0.1.0 and for a prerelease (npm versions can't be reused),
 * and a public version is released by the release workflow alone, so on
 * this machine `--publish` is always refused, saying where the release goes.
 */
export function releaseRefusal(version: string, ask: ReleaseAsk): string | null {
  const refusal = ask.publish ? publishRefusal(version, undefined) : null;

  if (refusal !== null) return refusal;

  if (ask.publish && ask.dryRun) return "--publish and --dry-run together: pick one";

  // A public version is built, attested and released by the release workflow alone: from here it would be unattested, and its tag would name a commit the public repository may not hold.
  if (!ask.buildOnly && !ask.workflow && !ask.dryRun && isPublicVersion(version)) {
    return `azine ${version} is public: the release workflow on ${releasesRepo} builds, attests and releases it; push the tag v${version} from the clean clone, or run --dry-run here`;
  }

  return null;
}

/** A command as a failure names it: its first four words, each `-c <setting>` git is given left out (they carry gh's credential helper). */
export function commandLabel(command: readonly string[]): string {
  return command
    .filter((part, index) => part !== "-c" && command[index - 1] !== "-c")
    .slice(0, 4)
    .join(" ");
}

/** The `FAIL <check>: <why>` lines of a run's failed-steps log (scripts/platform-tests.ts prints one per failed check), each after its job's name. */
export function failedCheckLines(log: string): string[] {
  // A line is `<job>\t<step>\t<time> <text>`.
  return log
    .split("\n")
    .map((line) => {
      const [job = "", , text = ""] = line.split("\t");
      const check = /\bFAIL ([a-z-]+): (.*)$/.exec(text);

      return check === null ? null : `  ${job}: FAIL ${check[1] ?? ""}: ${(check[2] ?? "").slice(0, 300)}`;
    })
    .filter((line) => line !== null);
}

/** The failed checks of Platform tests run `id` on `repo`, read with gh; a line saying gh couldn't read them when it fails, so the release's failure still names the run. */
export async function failedChecks(id: number, repo: string, cwd: string): Promise<string[]> {
  const { stdout, stderr, code } = await gh(["run", "view", String(id), "--repo", repo, "--log-failed"], cwd);

  if (code !== 0) return [`  (gh run view --log-failed couldn't read the failed checks, exit ${String(code)}: ${stderr.slice(0, 300)})`];

  return failedCheckLines(stdout);
}

/** A dev release's tag, the only kind `--resume` goes on with: v<version>-dev.<n>. */
export function isDevTag(tag: string): boolean {
  return /^v\d+\.\d+\.\d+-dev\.[1-9]\d*$/.test(tag);
}

/** The commit a tag names, from `git ls-remote`'s lines for it: an annotated tag's own object comes first and its commit on the line ending in `^{}` (git's gitrevisions, "<rev>^{}"). Null when the remote has no such tag. */
export function taggedCommit(lsRemote: string, tag: string): string | null {
  const refs = new Map(
    lsRemote
      .split("\n")
      .map((line) => line.split("\t"))
      .map(([sha = "", ref = ""]) => [ref, sha]),
  );

  return refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`) ?? null;
}

/**
 * The sha256 of each file of the release in `folder`, by its name, once
 * they are the ones its SHA256SUMS names: exactly the targets' binaries, each
 * with its line's sum, and each gzipped copy unpacking to its binary. Throws
 * naming the first file that isn't.
 */
export async function releaseDigests(folder: string, targets: readonly Pick<ReleaseTarget, "binary" | "gzipped">[]): Promise<Map<string, string>> {
  const read = async (name: string) => {
    const file = Bun.file(join(folder, name));

    if (!(await file.exists())) throw new Error(`${join(folder, name)} is missing`);

    return new Uint8Array(await file.arrayBuffer());
  };

  const sumsBytes = await read("SHA256SUMS");
  const sums = new TextDecoder().decode(sumsBytes);
  const digests = new Map<string, string>();
  const lines: string[] = [];

  for (const { binary, gzipped } of targets) {
    const digest = sha256(await read(binary));
    const line = `${digest}  ${binary}\n`;

    if (!sums.includes(line)) throw new Error(`${join(folder, binary)} isn't the file its SHA256SUMS names`);

    lines.push(line);
    digests.set(binary, digest);

    if (gzipped === null) continue;

    const packed = await read(gzipped);

    if (unpackedSha256(packed) !== digest) throw new Error(`${join(folder, gzipped)} doesn't unpack to ${binary}`);

    digests.set(gzipped, sha256(packed));
  }

  if (sums !== lines.join("")) throw new Error(`${join(folder, "SHA256SUMS")} names other files than this release's binaries`);

  return digests.set("SHA256SUMS", sha256(sumsBytes));
}

function sha256(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** The sha256 of what a gzipped file unpacks to; null when it doesn't unpack. */
function unpackedSha256(packed: Uint8Array<ArrayBuffer>): string | null {
  try {
    return sha256(Bun.gunzipSync(packed));
  } catch {
    return null;
  }
}

/** Runs gh with `args`; what it printed (stderr trimmed) and its exit code. */
export async function gh(args: string[], cwd: string): Promise<{ stdout: string; stderr: string; code: number }> {
  const child = Bun.spawn(["gh", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);

  return { stdout, stderr: stderr.trim(), code };
}

/**
 * The release a run drafts: its tag on `repo`, the commit it was built from
 * (`notes` name it), its files, and `goOn`, what to do when it stops;
 * `startOver` is what to do instead when the draft itself can't be used.
 */
export type Draft = { tag: string; repo: string; commit: string; title: string; notes: string; prerelease: boolean; files: readonly string[]; goOn: string; startOver?: string; cwd: string };

/**
 * What a run that goes on after a stop knows of its files: the sha256 of
 * each, and whether their folder says they were built from the draft's
 * commit. Without that nothing is uploaded: the draft must hold them all.
 */
export type GoingOn = { digests: ReadonlyMap<string, string>; fromCommit: boolean };

/** The seconds waited before a gh call that failed is made again: four tries in all. */
export const retryWaits: readonly number[] = [5, 15, 45];

/**
 * A release as `gh release view --json` prints it. An upload that broke off
 * may leave its file there, empty and in the state `starter`; a whole one is
 * `uploaded` (docs.github.com, REST "Release assets", "Upload a release
 * asset", read 2026-12-30). `digest` is GitHub's own sum of the file,
 * `sha256:<hex>` (the same page's example; observed on azine 0.1.3,
 * 2026-12-30).
 */
const releaseView = z.object({ isDraft: z.boolean(), body: z.string(), assets: z.array(z.object({ name: z.string(), size: z.number(), state: z.string(), digest: z.string().nullish(), updatedAt: z.string().optional() })) });

type ReleaseView = z.infer<typeof releaseView>;

/**
 * Makes the GitHub release of `draft.tag` as a draft and uploads its files
 * one after another, so a slow line carries one at a time, trying each again
 * when it fails; returns once the draft holds every file at its own size.
 * A draft an earlier try of the same commit left is filled again: every file
 * of it, or with `goingOn` only those it doesn't hold whole, once the ones
 * it holds are known to be this release's. Throws with what the draft holds
 * and how to go on when it can't; nothing here publishes.
 */
export async function fillDraft(draft: Draft, log: (line: string) => void, waits: readonly number[] = retryWaits, goingOn?: GoingOn): Promise<void> {
  const { tag, repo, files, cwd } = draft;
  const sizes = new Map(files.map((file) => [basename(file), Bun.file(file).size]));

  const held = await openDraft(draft, sizes, log, waits, goingOn);

  for (const [index, file] of files.entries()) {
    const name = basename(file);

    if (held.includes(name)) continue;

    log(`uploading ${name} (${String(index + 1)} of ${String(files.length)}, ${((sizes.get(name) ?? 0) / 1_000_000).toFixed(1)} MB)`);

    // --clobber deletes a file of that name first (gh release upload --help), a half uploaded one included: GitHub refuses a second one of the same name.
    const failure = (await ghTried(["release", "upload", tag, file, "--repo", repo, "--clobber"], cwd, name, log, waits)).failure;

    if (failure !== null) throw stopped(draft, `${name} didn't upload in ${String(waits.length + 1)} tries: ${failure}\n${await draftHolds(draft, sizes)}`);
  }

  const viewed = await ghTried(viewArgs(draft), cwd, "reading the draft", log, waits);

  if (viewed.failure !== null) throw stopped(draft, `every file was uploaded, but the draft ${tag} on ${repo} couldn't be read to check them: ${viewed.failure}`);

  const whole = wholeFiles(viewed.stdout, sizes);
  const missing = [...sizes.keys()].filter((name) => !whole.includes(name));

  if (missing.length > 0) throw stopped(draft, `the draft ${tag} on ${repo} doesn't hold ${missing.join(", ")} at full size after the upload`);

  log(`the draft holds all ${String(files.length)} files, each at its own size`);
}

/** Creates the draft, or goes on with the one an earlier try of the same commit left; the files it holds that aren't uploaded again. A published release, or a draft of another commit, is never touched. */
async function openDraft(draft: Draft, sizes: ReadonlyMap<string, number>, log: (line: string) => void, waits: readonly number[], goingOn: GoingOn | undefined): Promise<string[]> {
  const { tag, repo, commit, title, notes, prerelease, cwd } = draft;
  const found = await ghTried(viewArgs(draft), cwd, "looking for an earlier draft", log, waits, noRelease);

  if (found.failure === null) {
    const view = releaseView.parse(JSON.parse(found.stdout));

    refuseOther(draft, view);

    if (goingOn === undefined) {
      log(`${tag} has a draft on ${repo} from an earlier try: uploading its files again`);

      return [];
    }

    const held = heldFiles(draft, view, sizes, goingOn.digests);

    if (held.length < sizes.size && !goingOn.fromCommit) {
      throw stopped({ ...draft, goOn: draft.startOver ?? draft.goOn }, `the draft ${tag} on ${repo} holds ${String(held.length)} of ${String(sizes.size)} files whole, and nothing says the files here were built from ${commit}; the draft is left as it is`);
    }

    log(`${tag} has a draft on ${repo} that holds ${String(held.length)} of ${String(sizes.size)} files whole; they stay as they are`);

    return held;
  }

  if (!noRelease(found.failure)) throw stopped(draft, `couldn't read whether ${repo} has a release of ${tag}: ${found.failure}`);

  if (goingOn !== undefined && !goingOn.fromCommit) throw stopped({ ...draft, goOn: draft.startOver ?? draft.goOn }, `${repo} has no draft of ${tag}, and nothing says the files here were built from ${commit}`);

  // Made once: a second try after a lost answer could make a second draft of the same tag.
  const created = await gh(["release", "create", tag, "--repo", repo, "--draft", "--verify-tag", "--title", title, "--notes", notes, ...(prerelease ? ["--prerelease"] : [])], cwd);

  if (created.code !== 0) throw stopped(draft, `gh release create ${tag} failed (exit ${String(created.code)}): ${created.stderr}`);

  log(`${tag} drafted on ${repo}`);

  return [];
}

/** Throws when `view` is a published release, or a draft of another commit. */
function refuseOther(draft: Draft, { isDraft, body }: ReleaseView): void {
  const { tag, repo, commit } = draft;

  if (!isDraft) throw new Error(`${tag} is released on ${repo} already; its files are left as they are`);

  if (!body.includes(commit)) throw stopped({ ...draft, goOn: draft.startOver ?? draft.goOn }, `${repo} has a draft of ${tag} built from another commit; it is left as it is`);
}

/** The files the draft holds whole, by name. Throws when one of them isn't the very file of `digests`, or when the draft holds a file this release doesn't have. */
function heldFiles(draft: Draft, { assets }: ReleaseView, sizes: ReadonlyMap<string, number>, digests: ReadonlyMap<string, string>): string[] {
  const { tag, repo } = draft;
  const other = assets.filter(({ name }) => !sizes.has(name)).map(({ name }) => name);
  const whole = assets.filter(({ name, size, state }) => state === "uploaded" && size === sizes.get(name));
  const changed = whole.filter(({ name, digest }) => digest !== `sha256:${digests.get(name) ?? ""}`).map(({ name, digest }) => `${name} (GitHub's sum: ${digest ?? "none"})`);

  if (other.length > 0) throw stopped({ ...draft, goOn: draft.startOver ?? draft.goOn }, `the draft ${tag} on ${repo} holds ${other.join(", ")}, which this release doesn't have; the draft is left as it is`);

  if (changed.length > 0) throw stopped({ ...draft, goOn: draft.startOver ?? draft.goOn }, `the draft ${tag} on ${repo} holds another ${changed.join(", ")} than the one here; the draft is left as it is`);

  return whole.map(({ name }) => name);
}

/**
 * Checks that the release is still a draft of its commit holding exactly the
 * files of `digests`, and says when the last of them was uploaded, as GitHub
 * dates it. A dev release asks before its tests and again before it is
 * published: the same answer means the tests ran on what goes out.
 */
export async function draftUploadedAt(draft: Draft, digests: ReadonlyMap<string, string>, log: (line: string) => void, waits: readonly number[] = retryWaits): Promise<number> {
  const { tag, repo, files, cwd } = draft;
  const viewed = await ghTried(viewArgs(draft), cwd, "reading the draft", log, waits);

  if (viewed.failure !== null) throw stopped(draft, `the draft ${tag} on ${repo} couldn't be read: ${viewed.failure}`);

  const view = releaseView.parse(JSON.parse(viewed.stdout));

  refuseOther(draft, view);

  const held = heldFiles(draft, view, new Map(files.map((file) => [basename(file), Bun.file(file).size])), digests);

  if (held.length < files.length) throw stopped(draft, `the draft ${tag} on ${repo} holds ${String(held.length)} of ${String(files.length)} files whole`);

  const uploadedAt = Math.max(...view.assets.map(({ updatedAt }) => Date.parse(updatedAt ?? "")));

  if (Number.isNaN(uploadedAt)) throw stopped(draft, `GitHub doesn't say when the files of the draft ${tag} on ${repo} were uploaded`);

  return uploadedAt;
}

/** Why a release stopped, with how to go on. */
export function stopped({ goOn }: Pick<Draft, "goOn">, why: string): Error {
  return new Error(`${why}\nThis run published nothing, on GitHub or npm. To go on, ${goOn}.`);
}

function viewArgs({ tag, repo }: Draft): string[] {
  return ["release", "view", tag, "--repo", repo, "--json", "isDraft,body,assets"];
}

/** Whether gh failed because the tag has no release, draft or published: gh's own words for it (cli/cli v2.102.0, pkg/cmd/release/shared/fetch.go). */
function noRelease(failure: string): boolean {
  return failure.includes("release not found");
}

/** Runs gh, again after each of `waits` while it fails, saying so; `failure` is its last error, or null. An error `final` accepts is an answer, not tried again. */
export async function ghTried(args: string[], cwd: string, what: string, log: (line: string) => void, waits: readonly number[], final: (failure: string) => boolean = () => false): Promise<{ stdout: string; failure: string | null }> {
  for (let attempt = 0; ; attempt += 1) {
    const { stdout, stderr, code } = await gh(args, cwd);

    if (code === 0) return { stdout, failure: null };

    const failure = stderr === "" ? `gh exited with ${String(code)}` : stderr;
    const wait = waits[attempt];

    if (wait === undefined || final(failure)) return { stdout, failure };

    log(`${what} failed (try ${String(attempt + 1)} of ${String(waits.length + 1)}): ${failure}; trying again in ${String(wait)} s`);
    await Bun.sleep(wait * 1000);
  }
}

/** The files of `sizes` that `view` (gh's JSON) shows uploaded at their full size. */
function wholeFiles(view: string, sizes: ReadonlyMap<string, number>): string[] {
  const { assets } = releaseView.parse(JSON.parse(view));

  return [...sizes.keys()].filter((name) => assets.some((asset) => asset.name === name && asset.state === "uploaded" && asset.size === sizes.get(name)));
}

/** What the draft holds, for a run that stops; when gh can't read it, that. */
async function draftHolds(draft: Draft, sizes: ReadonlyMap<string, number>): Promise<string> {
  const { stdout, stderr, code } = await gh(viewArgs(draft), draft.cwd);

  if (code !== 0) return `What the draft ${draft.tag} on ${draft.repo} holds couldn't be read: ${stderr}`;

  const whole = wholeFiles(stdout, sizes);

  return `The draft ${draft.tag} on ${draft.repo} holds ${String(whole.length)} of ${String(sizes.size)} files whole${whole.length === 0 ? "" : `: ${whole.join(", ")}`}`;
}
