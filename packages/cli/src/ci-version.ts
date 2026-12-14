import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { ciWorkflowPath, compareVersions, pinnedAzineVersion, rebuilt } from "@azine/engine";

import { repositoryRoot } from "./git.ts";
import { updateHint } from "./update-hint.ts";
import { azineVersion } from "./version.ts";

import type { AzineError } from "@azine/engine";

// The azine version CI deploys with: the
// `version:` line of .github/workflows/azine.yml at the repository's root,
// the file `ci init` writes. FORMAT_NEWER names it; the CI-pin
// check reads it too.

/** The workflow file of `folder`'s repository, at its root (at the folder itself outside git, where `ci init` writes it too). */
async function ciWorkflowFile(folder: string, env: Record<string, string | undefined>): Promise<string> {
  return join((await repositoryRoot(folder, env)) ?? folder, ciWorkflowPath);
}

/** The workflow that pins CI's azine: its file, its text, and the version its `version:` line pins. */
export type PinnedWorkflow = { file: string; text: string; version: string };

/**
 * The workflow of `folder`'s repository (`ciWorkflowFile`) and the azine
 * version it pins; null when the file is missing, has no `version:` line,
 * or its value isn't a semver version.
 */
export async function pinnedWorkflow(folder: string, env: Record<string, string | undefined>): Promise<PinnedWorkflow | null> {
  const file = await ciWorkflowFile(folder, env);
  const text = await readFile(file, "utf8").catch(() => null);
  const version = text === null ? null : pinnedAzineVersion(text);

  return text === null || version === null ? null : { file, text, version };
}

/** The azine version the workflow of `folder`'s repository pins (`pinnedWorkflow`); null when it pins none. */
async function ciVersionOf(folder: string, env: Record<string, string | undefined>): Promise<string | null> {
  return (await pinnedWorkflow(folder, env))?.version ?? null;
}

/** Whether CI's azine, `ciVersion`, is newer than this one: only then is it what to update to. */
export function ciIsNewer(ciVersion: string): boolean {
  return compareVersions(ciVersion, azineVersion) > 0;
}

/**
 * FORMAT_NEWER with the version CI deploys with in `details.ciVersion`
 * when the workflow pins one, and the hint to update azine for the way it
 * was started, to CI's version when it is newer than this
 * azine; any other error as it is.
 */
export async function withUpdateHint(error: AzineError, folder: string, env: Record<string, string | undefined>): Promise<AzineError> {
  if (error.code !== "FORMAT_NEWER") return error;

  const ciVersion = await ciVersionOf(folder, env);
  const details = ciVersion === null ? { ...error.details } : { ...error.details, ciVersion };

  return rebuilt(error, error.code, error.message, { hint: updateHint(ciVersion !== null && ciIsNewer(ciVersion) ? ciVersion : null, env), details, retryable: error.retryable, cause: error.cause });
}
