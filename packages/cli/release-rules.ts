// The release script's rules that need no build, tag or network to check:
// which runs it refuses before anything happens, how it
// names a command that failed, and the failed checks it reads from a
// Platform tests run. release.ts runs as a script; these live apart so a
// test can call them at any version.
import { isPublicVersion } from "@azine/engine";

import { publishRefusal } from "./npm-packages.ts";

/** The repo whose releases azine-action downloads from: the clean public repository from 0.1.0 on. */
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

  // A public version is built, attested and released by the release workflow alone: from here it would be unattested, and its tag would name a commit the clean repository doesn't hold.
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
  const child = Bun.spawn(["gh", "run", "view", String(id), "--repo", repo, "--log-failed"], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  const [log, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);

  if (code !== 0) return [`  (gh run view --log-failed couldn't read the failed checks, exit ${String(code)}: ${stderr.trim().slice(0, 300)})`];

  return failedCheckLines(log);
}
