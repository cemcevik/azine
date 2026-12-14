import { ciWorkflowPath } from "@azine/engine";

import { launchedByOf } from "./env-flags.ts";
import { inCiMode } from "./login/github-actions.ts";

// How to update azine, for the way this azine was started:
// FORMAT_NEWER's hint ends with it, the same
// line in `--json`'s hint and on the screen. The npm launcher
// (packages/cli/npm/azine.js) tells the binary how it was started in
// AZINE_LAUNCHED_BY: `npx` for a one-off runner, `npm` for an installed azine.

/** Where a downloaded binary comes from: the GitHub releases of azine's repository (packages/cli/release.ts tags each release `v<version>`). */
const releasesPage = "https://github.com/cemcevik/azine/releases";

/** How to update this azine, in this order: on a GitHub Actions runner, by npx, from an npm install, else a downloaded binary. */
type UpdateRoute = "ci" | "npx" | "npm" | "binary";

/** How to update this azine, from how it was started (the telemetry event's `launchedBy`); azine-action runs on a GitHub Actions runner, in CI already. */
function updateRouteOf(env: Record<string, string | undefined>): UpdateRoute {
  if (inCiMode(env)) return "ci";

  const launched = launchedByOf(env);

  return launched === "action" ? "binary" : launched;
}

/**
 * FORMAT_NEWER's hint: update azine, how for the way it was started, and
 * to `ciVersion` or newer when the repository's workflow pins an azine
 * newer than this one (null otherwise), the npm lines and the releases
 * page then naming that version. In CI, the workflow's pin is what to update.
 */
export function updateHint(ciVersion: string | null, env: Record<string, string | undefined>): string {
  const update = ciVersion === null ? "update azine" : `update azine to ${ciVersion} or newer`;
  const tag = ciVersion ?? "latest";

  switch (updateRouteOf(env)) {
    case "ci":
      return `in CI, set the version: line of ${ciWorkflowPath} to a newer azine, or run azine ci update with a newer azine and commit the workflow, then run the workflow again`;
    case "npx":
      return `${update}: run the same command again with npx azine@${tag}`;
    case "npm":
      return `${update} with npm i -g azine@${tag} (or your package manager's equivalent), then run the same command again`;
    case "binary":
      return `${update} from ${ciVersion === null ? releasesPage : `${releasesPage}/tag/v${ciVersion}`}, then run the same command again`;
  }
}
