import { ArmClient, checkCiRights, namingOf } from "@azine/engine";
import { z } from "zod";

import { armDeps } from "./deps.ts";
import { withCiRoleWaitLine } from "./ci-init-screens.tsx";
import { inCiMode } from "./login/github-actions.ts";

import type { Link, Stage, StagePlace } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { Login } from "./login/logins.ts";

/**
 * The CI run a deploy or a removal ran in, as `--json` names it: the
 * provider, the run's page,
 * and the pull request it ran for (null for a push).
 */
export const ciRunSchema = z.object({ provider: z.literal("github"), run: z.string().nullable(), pullRequest: z.number().nullable() });

export type CiRun = z.infer<typeof ciRunSchema>;

/**
 * The GitHub Actions run azine runs in, from GitHub's default variables;
 * null outside CI mode. The run's page is
 * `$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID`
 * (null if GitHub left one out, which a
 * runner doesn't); a pull request's run has `GITHUB_REF`
 * `refs/pull/<number>/merge` (GitHub's docs, "Events that trigger workflows",
 * pull_request).
 */
export function ciRunOf(env: Record<string, string | undefined>): CiRun | null {
  if (!inCiMode(env)) return null;

  const { GITHUB_SERVER_URL: server = "https://github.com", GITHUB_REPOSITORY: repository = "", GITHUB_RUN_ID: runId = "" } = env;
  const pullRequest = /^refs\/pull\/(\d+)\/merge$/.exec(env.GITHUB_REF ?? "")?.[1];

  return {
    provider: "github",
    run: repository === "" || runId === "" ? null : `${server.replace(/\/+$/, "")}/${repository}/actions/runs/${runId}`,
    pullRequest: pullRequest === undefined ? null : Number(pullRequest),
  };
}

/**
 * CI's rights check before the Plan: in CI mode, for a
 * Project `ci init` set CI up for, the CI role and the assignment of the
 * CI identity of the Stage at hand (production's for production, the
 * Previews' for a Preview), and its built-in roles outside its group,
 * checked against this version's shape. A
 * Project with no `ci` in azine.json has no CI identity of azine's to
 * check, so the run is left to the login it signed in as.
 */
export async function checkCiRightsFor(invocation: Invocation, login: Login, link: Link, place: StagePlace, stage: Stage["kind"]): Promise<void> {
  if (!inCiMode(invocation.io.env) || link.ci === undefined) return;

  const production = link.stages.production;
  const ownerGroups = [production.resourceGroup, ...(link.stages.preview === undefined ? [] : [link.stages.preview.resourceGroup])];
  const deps = armDeps(invocation, login.credential);
  // A role Azure still reads without an action is read again for a while, the wait shown.
  const arm = new ArmClient({ ...deps, logger: withCiRoleWaitLine(invocation, deps.logger) }, invocation.cloud);
  const where = { resourceGroup: production.resourceGroup, environment: production.environment, registry: production.registry, stagingRegistry: production.stagingRegistry };

  await checkCiRights(arm, { projectId: link.projectId, naming: namingOf(link), subscription: place.subscription, group: place.resourceGroup, stage: stage, ownerGroups, production: where });
}
