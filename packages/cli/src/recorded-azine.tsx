// azine.json's `azineVersion`, the azine that made the file, where another
// one deploys the Project. Each azine builds with one exact Railpack, so
// another version may build in another way. Every deploy says that the
// versions differ, and a failed build how to use the first one: azine never
// runs, downloads or asks for another version by itself.
//
// azine writes the field once, with a new azine.json. After that it is the
// person's to change: no command changes, adds or removes it.

import { ciWorkflowPath, compareVersions, isPublicVersion, rebuilt } from "@azine/engine";

import { inCiMode } from "./ci-mode.ts";
import { commands } from "./commands.ts";
import { runsInCi } from "./env-flags.ts";
import { asSentence, envelopeFor } from "./envelope.ts";
import { recordedAzineOf } from "./link.ts";
import { Line, printLines } from "./tui/look.tsx";
import { azineVersion } from "./version.ts";

import type { AzineError, RecordedAzine } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { DeployNotice } from "./deploy-state.ts";

type VersionNotice = Extract<DeployNotice, { kind: "azine-version" }>;

/** What a deploy by another azine says: both versions, and what to do about it. */
function differs({ version, template }: RecordedAzine, env: Record<string, string | undefined>): string {
  const both = `This ${template ? "Template" : "Project"} was made with azine ${version}, and ${runsInCi(env) ? "this run uses" : "you're running"} ${azineVersion}.`;

  if (compareVersions(azineVersion, version) > 0) return `${both} To change that, set azineVersion in azine.json.`;

  // An older azine is the one to change, not the file.
  return `${both} Update azine${inCiMode(env) ? ` in ${ciWorkflowPath}` : ""} to match.`;
}

/** Notice `azine-version`: the azine that azine.json in `root` names is another than this one; null where it isn't, or azine.json doesn't say. */
export async function azineVersionNotice(root: string, env: Record<string, string | undefined>): Promise<VersionNotice | null> {
  const recorded = await recordedAzineOf(root);

  if (recorded === null || recorded.version === azineVersion) return null;

  return { kind: "azine-version", message: differs(recorded, env), azineVersion: recorded.version, running: azineVersion };
}

/** The notice as a line above what a deploy asks and plans, in CI's log too; `--json` carries it with the others. */
export function printAzineVersion({ io, interactive, json }: Invocation, notice: VersionNotice | null): void {
  if (notice === null || json) return;

  if (interactive) printLines(io, <Line>{notice.message}</Line>);
  else io.stdout(`${notice.message}\n`);
}

/**
 * Whether another azine might build what failed with `error`. One that
 * comes with a hint of its own has a cause azine knows (a size limit, a
 * download, a Dockerfile that is gone), the same under every azine; but for
 * a source the bundler refused, as each azine has its own bundler. So is a
 * push the registry refused, and a run past Azure's time limit.
 */
function mayBuildWithAnother({ code, retryable, hint, next, details }: AzineError): boolean {
  if (code === "DETECT_NONE") return hint === undefined;

  if (code !== "BUILD_FAILED" || retryable || details?.["pushRefused"] === true || next?.kind === "build-timeout") return false;

  return hint === undefined || details?.["source"] !== undefined;
}

/**
 * A deploy's `error`, its hint naming the way to the azine that azine.json
 * names in the Project around `folder`, when a build is among `failures`
 * and this azine is another; any other error as it is. A prerelease isn't
 * named, as npm may not have it.
 */
export async function withRecordedAzine(error: AzineError, failures: readonly AzineError[], folder: string, env: Record<string, string | undefined>): Promise<AzineError> {
  if (!failures.some(mayBuildWithAnother)) return error;

  const recorded = await recordedAzineOf(folder);

  if (recorded === null || recorded.version === azineVersion || !isPublicVersion(recorded.version)) return error;

  const { version } = recorded;
  const { hint } = envelopeFor(error, commands.deploy).error;
  const how = inCiMode(env) ? `set the version: line of ${ciWorkflowPath} to ${version}` : `run npx azine@${version} deploy`;

  return rebuilt(error, error.code, error.message, { hint: `${asSentence(hint)} To build it with the azine it was made with, ${how}`, retryable: error.retryable, ...(error.details !== undefined && { details: error.details }), cause: error.cause });
}
