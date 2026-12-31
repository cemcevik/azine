import { z } from "zod";

import { groupOf, nameOf, roleAssignment, subscriptionOf, workspace } from "./arm/resources.ts";
import { conditionText, repositoryConditionVersion } from "./registry-access.ts";
import { appImagesPrefix } from "./destroy.ts";
import { projectRepositories } from "./stage.ts";
import { builtInRole } from "./roles.ts";
import { grantRefused, roleRefused } from "./role-refusal.ts";
import { AzineError } from "./errors.ts";
import { apiVersions } from "./api-versions.ts";
import { stableGuid } from "./names.ts";
import { appTags } from "./plan.ts";
import { tagsOn } from "./project-tags.ts";
import { allows, rightsAt } from "./rights.ts";
import { endedStates, executionRead, startExecution } from "./job-runs.ts";
import { purgeJobName } from "./resource-names.ts";

import type { ArmClient } from "./arm/client.ts";
import type { EngineDeps } from "./deps.ts";
import type { DestroyItem } from "./destroy.ts";
import type { AppIdentity, Tags } from "./plan.ts";
import type { ProjectTags } from "./project-tags.ts";
import type { Json } from "./http/send.ts";
import type { RoleGrant } from "./role-refusal.ts";

// The purge: a private registry that outlives the destroy is reached only
// from inside its network, so a short Container Apps Job in the Project's
// Environment deletes the Project's repositories through the registry's own
// HTTP API (`purgeScript`), as its own system-assigned identity, which holds
// AcrDelete on the registry and nothing else. Never the App's identity. The
// Job and the role assignment are deleted once the execution ends, whatever
// its end: Azure keeps a deleted principal's role assignments (Learn,
// "Troubleshoot Azure RBAC", "Symptom - Role assignments with identity not
// found", Cause 2, read 2026-11-16), so the AcrDelete would outlive the Job
// on a registry that stays.

/** The image the Job runs, for its shell and curl (not `az`, as the Job's command is plain HTTP): the Azure CLI version tried on real Azure, pinned by its index digest (`docker buildx imagetools inspect`, 2026-11-16). */
const purgeImage = "mcr.microsoft.com/azure-cli:2.79.0@sha256:4faeb3c955086c3842d4f8cf0ff1d900ce3a1c68c6e6c6430c5e8a3cb882c5aa";

/** The Job's limits: its execution ends within ten minutes, never retried. */
const purgeTimeoutSeconds = 600;

/** The rights the destroy needs on the registry to purge: give the Job's identity AcrDelete, then take it back. */
export const purgeRights = ["Microsoft.Authorization/roleAssignments/write", "Microsoft.Authorization/roleAssignments/delete"] as const;

/** The Job's resource ID, in the Project's own resource group. */
async function purgeJobId(subscription: string, resourceGroup: string, project: AppIdentity): Promise<string> {
  return `/subscriptions/${subscription}/resourceGroups/${resourceGroup}/providers/Microsoft.App/jobs/${await purgeJobName(project)}`;
}

/** The Project's repositories in the registry: its App's, where azine imports its images: exactly these, nothing listed by prefix. */
function purgeRepositories(project: AppIdentity): string[] {
  return [appImagesPrefix(project.projectId, project.app)];
}

/**
 * Why the purge can't run, or null when it can: the login can't give the
 * Job's identity AcrDelete on the registry, or take it back. Rights it
 * can't read are learned from Azure's answer to the write.
 */
async function purgeRefusedBy(arm: ArmClient, registryId: string): Promise<{ missing: string } | null> {
  const granted = await rightsAt(arm, registryId);

  if (granted === null) return null;

  const missing = purgeRights.find((action) => !allows(granted, action));

  return missing === undefined ? null : { missing };
}

// The purge's part of the destroy Plan: whether it can run, and the images
// row of a private registry that survives (destroy.ts reads the registry
// and asks).

/** Why a private registry's images can't be purged: a right the login lacks on the registry, or the Project's Environment is gone. */
type PurgeRefusal = { missing: string } | "environment-gone";

/** Whether a private registry's images can be purged: the Job, its Environment and the Project's own tags for it, or why not. */
export type PurgePlan = { job: string; environment: string; location?: string; tags?: Tags } | { refused: PurgeRefusal };

/**
 * Whether the destroy can purge the Project's images from a private
 * registry that survives it: the purge needs the Project's Environment to
 * run in (null when it is gone), and the right to give its Job's identity
 * AcrDelete on the registry and take it back.
 */
export async function planPurge(arm: ArmClient, at: { registryId: string; environment: string | null; subscription: string; resourceGroup: string; project: AppIdentity; location?: string; tags?: ProjectTags | undefined }): Promise<PurgePlan> {
  if (at.environment === null) return { refused: "environment-gone" };

  const refused = await purgeRefusedBy(arm, at.registryId);

  if (refused !== null) return { refused };

  const job = await purgeJobId(at.subscription, at.resourceGroup, at.project);

  const tags = tagsOn(at.tags ?? {}, at.project.stage.kind);

  return { job, environment: at.environment, ...(at.location !== undefined && { location: at.location }), ...(Object.keys(tags).length > 0 && { tags }) };
}

/**
 * The images row of a private registry that survives the destroy: a Job in
 * the Environment deletes them from inside its network; without one, they
 * are kept, saying why.
 */
export function privateImagesItem(registry: { id: string; name: string }, purge: PurgePlan | undefined, prefix: string): DestroyItem {
  const plan = purge ?? { refused: "environment-gone" };
  const images = { kind: "images", id: `${registry.id}/repositories/${prefix}`, name: prefix, ownership: "owned" } as const;

  if ("job" in plan) return { ...images, action: "delete", symbol: "-", purge: plan };

  return { ...images, action: "keep", symbol: "=", reason: privateImagesReason(registry.name, plan.refused) };
}

/**
 * Why the Project's images in a private registry that survives are kept:
 * its data plane is out of reach from here, and the purge can't run: the login
 * lacks a right it needs on the registry, or the Project's Environment is gone,
 * when azine can't tell whether an earlier destroy purged them.
 */
function privateImagesReason(registryName: string, why: PurgeRefusal): string {
  const reached = `in the private registry ${registryName}, which only its network reaches`;

  // An Environment gone is most often an earlier destroy's doing, whose purge may have deleted them: azine can't look.
  return why === "environment-gone"
    ? `azine can't tell whether they are still there: only ${registryName}'s network reaches them, and the Project's Environment is gone; an earlier destroy that purged them said so`
    : `${reached}; purging them needs ${why.missing} on ${registryName}, which this login lacks`;
}

/** Why the Project's images are kept after a purge that failed. */
export function purgeFailedReason(registryName: string, failure: string): string {
  return `left in the private registry ${registryName}: ${failure}`;
}

/** Tries of a delete while the new AcrDelete takes effect, shared by the repositories: 18 tries 10 s apart, about three minutes. */
const roleWaitTries = 18;

/**
 * The Job's command, plain HTTP with curl and no `az`: a fresh
 * system-assigned identity's `az login` is a tenant-level account for
 * minutes, and `az acr repository delete`
 * then fails `SubscriptionNotFound` (338 s seen), while this sequence
 * worked 2 s after the start. The Job's identity endpoint gives a token for
 * `https://containerregistry.azure.net`; for each repository the registry
 * exchanges it (`POST /oauth2/exchange`) for a refresh token, then a token
 * scoped `repository:<repo>:delete` (`POST /oauth2/token`), and
 * `DELETE /acr/v1/<repo>` answers 202 with what went. A `404 NAME_UNKNOWN`
 * is a repository the registry lacks, counted as deleted. A 401 or 403 is tried again for about three minutes, as a
 * just-made role assignment can take a while to reach the registry (Learn,
 * "Troubleshoot Azure RBAC"; not observed); anything else fails
 * the execution. Each answer's status and error are printed for the log;
 * a token never is.
 */
export function purgeScript(registryName: string, repositories: string[]): string {
  const server = `${registryName}.azurecr.io`;

  const lines = [
    "set -u",
    `server=${server}`,
    String.raw`field() { sed -n "s/.*\"$1\": *\"\([^\"]*\)\".*/\1/p"; }`,
    // The identity's token for the registries' audience (observed: api-version 2019-08-01, header X-IDENTITY-HEADER).
    `aad=$(curl -sS -H "X-IDENTITY-HEADER: $IDENTITY_HEADER" "$IDENTITY_ENDPOINT?api-version=2019-08-01&resource=https://containerregistry.azure.net" | field access_token)`,
    `[ -n "$aad" ] || { echo "no token from the Job's identity endpoint"; exit 1; }`,
    // A POST to the registry's token endpoints: the answer's body in /tmp/answer, its status printed with the step's name; 0 for 200, 2 for 401/403, else 1.
    `post() { status=$(curl -sS -o /tmp/answer -w '%{http_code}' -X POST "https://$server/oauth2/$1" -H "Content-Type: application/x-www-form-urlencoded" --data "$2"); echo "POST /oauth2/$1 for $3: $status"; case $status in 200) return 0;; 401|403) cat /tmp/answer; echo; return 2;; esac; cat /tmp/answer; echo; return 1; }`,
    // One repository: its own token, then its DELETE; 0 when gone, 2 to try again, 1 to fail.
    `purge() { post exchange "grant_type=access_token&service=$server&access_token=$aad" "$1" || return $?; refresh=$(field refresh_token < /tmp/answer); post token "grant_type=refresh_token&service=$server&scope=repository:$1:delete&refresh_token=$refresh" "$1" || return $?; token=$(field access_token < /tmp/answer); status=$(curl -sS -o /tmp/answer -w '%{http_code}' -X DELETE -H "Authorization: Bearer $token" "https://$server/acr/v1/$1"); echo "DELETE /acr/v1/$1: $status $(cat /tmp/answer)"; case $status in 200|202) echo "deleted $1"; return 0;; 404) grep -q NAME_UNKNOWN /tmp/answer && { echo "not there: $1"; return 0; }; return 1;; 401|403) return 2;; esac; return 1; }`,
    "try=1",
    ...repositories.map((repository) => `while :; do purge '${repository}'; code=$?; [ $code -eq 2 ] && [ $try -lt ${String(roleWaitTries)} ] || break; echo "waiting for AcrDelete to take effect"; try=$((try+1)); sleep 10; done; [ $code -eq 0 ] || exit 1`),
  ];

  return lines.join("\n");
}

/** The Job's ARM body (defined by its body, not CLI flags, which mis-parse `-c`). */
function purgeJobBody(at: { location: string; environmentId: string; registryName: string; repositories: string[]; project: AppIdentity; tags?: Tags | undefined }): Json {
  return {
    location: at.location,
    tags: { ...at.tags, ...appTags(at.project) },
    identity: { type: "SystemAssigned" },
    properties: {
      environmentId: at.environmentId,
      configuration: {
        triggerType: "Manual",
        replicaTimeout: purgeTimeoutSeconds,
        replicaRetryLimit: 0,
        manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 },
      },
      template: {
        containers: [{ name: "purge", image: purgeImage, command: ["/bin/sh", "-c"], args: [purgeScript(at.registryName, at.repositories)], resources: { cpu: 0.5, memory: "1Gi" } }],
      },
    },
  };
}

const jobRead = z.object({ id: z.string(), name: z.string(), identity: z.object({ principalId: z.string().nullish() }).nullish() });

/** How the purge ended: the execution's name when one started, and `failed` naming what went wrong and why (the Job's own last line, when its log could be read). */
export type PurgeOutcome = { registry: string; repositories: string[]; job: string; execution: string | null; status: "succeeded" | "failed"; failure?: string; reason?: string };

type PurgeAt = {
  project: AppIdentity;
  /** The repositories it deletes: each removed App's (a whole destroy of several Apps, or `destroy --app`'s one); absent, the App's own (`purgeRepositories`). */
  repositories?: string[];
  jobId: string;
  environmentId: string;
  /** The Project's own tags, which the organisation may require on the Job. */
  tags?: Tags | undefined;
  /** `abac` from the destroy Plan, read with the registry: no second read here. */
  registry: { id: string; name: string; abac?: boolean };
  /**
   * The Job's region, from a caller kept to its own group and the registry (`preview rm`): the Environment isn't read
   * for it. Only a failed execution tries to read the Environment and its workspace for the reason, and a refusal there
   * points to the workspace instead. Absent, the Environment is read up front.
   */
  location?: string | undefined;
  /** Whether the Job is deleted here (one resource at a time); false when the group's one delete takes it. */
  deleteJob: boolean;
};

/** How often the execution is read while it runs, and how long beyond its timeout the destroy waits. */
const executionPollMs = 5_000;
const executionMarginMs = 120_000;

/**
 * Runs the purge: the Job, its identity's AcrDelete, the execution waited
 * for, then the role assignment (and the Job) deleted. Never throws for
 * Azure's refusals: a purge that fails leaves the images, and the destroy
 * goes on. A cancel still stops it.
 */
export async function runPurge(arm: ArmClient, at: PurgeAt, deps: Pick<EngineDeps, "logger" | "clock">, signal?: AbortSignal): Promise<PurgeOutcome> {
  const repositories = at.repositories ?? purgeRepositories(at.project);
  const job = nameOf(at.jobId);
  const outcome: PurgeOutcome = { registry: at.registry.name, repositories, job, execution: null, status: "failed" };
  let assignmentId: string | null = null;
  let stage = "the Job's creation";
  let logsTo: string | null = null;

  /** The Environment's region, and its workspace for a failed execution's reason. */
  const environmentLocation = async (): Promise<string> => {
    const environment = await arm.get(at.environmentId, apiVersions.environment, purgeEnvironment);

    if (environment === null) throw new AzineError("AZURE_OPERATION_FAILED", `The Environment ${at.environmentId} is gone`);

    logsTo = environment.properties?.appLogsConfiguration?.logAnalyticsConfiguration?.customerId ?? null;

    return environment.location;
  };

  try {
    const location = at.location ?? (await environmentLocation());
    const made = await arm.put(at.jobId, apiVersions.job, purgeJobBody({ location, environmentId: at.environmentId, registryName: at.registry.name, repositories, project: at.project, tags: at.tags }), jobRead);
    const principalId = made.identity?.principalId ?? (await arm.get(at.jobId, apiVersions.job, jobRead))?.identity?.principalId;

    if (principalId === undefined || principalId === null) throw new AzineError("AZURE_OPERATION_FAILED", `The Job ${job} has no identity`);

    stage = "the role assignment";
    // In a registry in ABAC mode AcrDelete deletes nothing: Repository Contributor on the Project's repositories instead (observed).
    const abac = at.registry.abac === true;
    const role = abac ? builtInRole.repositoryContributor : builtInRole.acrDelete;
    const condition = abac ? { condition: conditionText({ reads: [projectRepositories(at.project.projectId)], writes: [projectRepositories(at.project.projectId)] }), conditionVersion: repositoryConditionVersion } : {};

    assignmentId = `${at.registry.id}/providers/Microsoft.Authorization/roleAssignments/${await stableGuid(`${at.registry.id}|${at.jobId}|${principalId}|${role.id}`.toLowerCase())}`;

    await arm.put(
      assignmentId,
      apiVersions.roleAssignment,
      {
        properties: {
          roleDefinitionId: `/subscriptions/${subscriptionOf(at.registry.id) ?? ""}/providers/Microsoft.Authorization/roleDefinitions/${role.id}`,
          principalId,
          // Named so the Job's new identity isn't looked up before Entra has replicated it (Learn, "Troubleshoot Azure RBAC", PrincipalNotFound).
          principalType: "ServicePrincipal",
          description: at.jobId,
          ...condition,
        },
      },
      roleAssignment,
    ).catch((error: Error) => {
      // The destroy goes on without the purge, its row saying why: what Azure refused, not what to run again.
      const grant: RoleGrant = { role: role.name, principal: job, scope: at.registry.id, operation: "destroy" };
      const refused = grantRefused(error, grant);

      throw refused === error ? error : new AzineError("PERMISSION_DENIED", roleRefused(grant), { cause: refused });
    });

    stage = "the Job's start";

    const execution = await startExecution(arm, at.jobId, apiVersions.job);

    if (execution === null) throw new AzineError("AZURE_OPERATION_FAILED", `The Job ${job} started no execution`);

    outcome.execution = execution;
    stage = `the Job's execution ${execution}`;
    deps.logger.log("info", "destroy.purge.started", { job: at.jobId, execution });

    const status = await executionEnd(arm, `${at.jobId}/executions/${execution}`, deps);

    deps.logger.log("info", "destroy.purge.ended", { job: at.jobId, execution, status });

    if (status === "succeeded") outcome.status = "succeeded";
    else {
      outcome.failure = `the purge Job's execution ${execution} ${status === "timeout" ? "didn't end in time" : "failed"}`;

      // Read now: a destroy that deletes the Environment's group takes the workspace along.
      // A caller kept to its own group (`location` given) hasn't read the Environment: it tries to now, and a refusal points to the workspace instead.
      const reason = await executionReason(arm, { jobId: at.jobId, environmentId: at.environmentId, customerId: at.location === undefined ? logsTo : undefined, execution }, deps, signal);

      if (reason !== null) outcome.reason = reason;
    }
  } catch (error) {
    if (signal?.aborted === true) throw error;

    const message = error instanceof Error ? error.message : String(error);

    deps.logger.log("warn", "destroy.purge.failed", { job: at.jobId, stage, message });
    outcome.failure = outcome.execution === null ? `${stage} failed: ${message}` : `the purge Job's execution ${outcome.execution} failed`;
  }

  await cleanUp(arm, at, assignmentId, deps);

  return outcome;
}

/** Reads the execution until it ends: its state lowercased, or `timeout` past the Job's own timeout and a margin. */
async function executionEnd(arm: ArmClient, executionId: string, deps: Pick<EngineDeps, "clock">): Promise<string> {
  const deadline = deps.clock.now() + purgeTimeoutSeconds * 1000 + executionMarginMs;

  while (deps.clock.now() < deadline) {
    const read = await arm.get(executionId, apiVersions.job, executionRead);
    const status = (read?.properties?.status ?? "").toLowerCase();

    if (endedStates.has(status)) return status;

    await deps.clock.sleep(executionPollMs);
  }

  return "timeout";
}

/** The Environment as the purge reads it: where it is, and the workspace ID its logs go to. */
const purgeEnvironment = z.object({
  location: z.string(),
  properties: z.object({ appLogsConfiguration: z.object({ logAnalyticsConfiguration: z.object({ customerId: z.string().nullish() }).nullish() }).nullish() }).nullish(),
});

/** The workspace ID an Environment's logs go to, for a caller that hasn't read the Environment; a refusal throws. */
async function environmentWorkspace(arm: ArmClient, environmentId: string): Promise<string | null> {
  const environment = await arm.get(environmentId, apiVersions.environment, purgeEnvironment);

  if (environment === null) throw new Error(`the Environment ${nameOf(environmentId)} is gone`);

  return environment.properties?.appLogsConfiguration?.logAnalyticsConfiguration?.customerId ?? null;
}

/**
 * The Log Analytics query API reached through ARM: `POST <workspace ID>/api/query`,
 * api-version 2017-01-01-preview, its answer's keys capitalised (`Tables`,
 * `Columns`, `Rows`), as the purge Job's console logs read on real Azure,
 * 2026-11-16. A column's `ColumnName`, as real Azure answered azine's
 * query on 2026-11-30 (the result in `Table_0`, three metadata tables
 * beside it); `name` is taken too.
 */
const logQueryApiVersion = "2017-01-01-preview";

/** A console line worth keeping: text, not blank. */
const logLine = z.string().trim().min(1);

const logQueryAnswer = z.object({ Tables: z.array(z.object({ Columns: z.array(z.object({ ColumnName: z.string().optional(), name: z.string().optional() })), Rows: z.array(z.array(z.json())) })) });

/**
 * The execution's console lines: Container Apps' console table with the
 * `log-analytics` destination azine sets (Learn, "Monitor logs in Azure
 * Container Apps with Log Analytics": `ContainerAppConsoleLogs_CL`, the line
 * in `Log_s`, read 2026-11-30; a Job's execution's lines there too,
 * observed 2026-11-30), every row naming the execution (its replicas are
 * named after it). A workspace that has no such table yet answers 400 even
 * so (`queryLines`).
 */
function executionLogQuery(execution: string): string {
  return `union isfuzzy=true ContainerAppConsoleLogs_CL | where * has "${execution}" | order by TimeGenerated asc`;
}

/**
 * One read of the execution's console lines. A 400 is a workspace without
 * the console table yet, answered as no lines: with `union isfuzzy=true`,
 * "If no resolutions were successful, the query returns an error" (Learn,
 * "union operator", Azure Monitor, read 2026-11-25). Real Azure answered
 * azine's query so on 2026-11-25, "The request had some invalid
 * properties" (while a query unioning `ContainerAppSystemLogs_CL` too was
 * warned "Failed to resolve table expression named
 * 'ContainerAppConsoleLogs_CL'"). Matched on the status alone: the query
 * is azine's own fixed text, and the Azure code a 400 carries isn't known. Any
 * other refusal throws.
 *
 * A workspace a few minutes old answers 204 with no body (observed on real
 * Azure, 2026-11-28): no lines yet, read again. The ARM client reads an
 * empty body as null, as it does a body that isn't JSON; either one is
 * taken as no tables.
 */
async function queryLines(arm: ArmClient, workspaceId: string, execution: string): Promise<z.infer<typeof logQueryAnswer> | { unresolved: string }> {
  try {
    return (await arm.post(`${workspaceId}/api/query`, logQueryApiVersion, { query: executionLogQuery(execution) }, logQueryAnswer.nullable())) ?? { Tables: [] };
  } catch (error) {
    if (error instanceof AzineError && error.details?.["status"] === 400) return { unresolved: error.message };

    throw error;
  }
}

/** How often the workspace is asked, and for how long (12 reads, 15 s apart): Container Apps' logs reach it minutes after they're written, and the destroy waits on it, so no longer than 3 minutes. Counted in reads, not timed, so a slow answer still gets its reads. */
const logPollMs = 15_000;
const logWaitMs = 180_000;

/** The most console lines of one execution the deploy log keeps. */
const keptLines = 200;

/**
 * Why a purge execution failed, in the Job's own words: the last line it
 * printed (`purgeScript` prints each refusal with its answer), read from
 * the Environment's Log Analytics workspace before the destroy deletes it.
 * Its lines are kept in the deploy log (`destroy.purge.reason`, `log` one
 * string of them). Null when none could be read; never throws.
 *
 * `customerId` undefined: the Environment wasn't read (`preview rm`, kept
 * to the Preview group), so it is read here. A read the login is refused,
 * there or in the workspace, leaves `problem` naming the refusal and
 * where the execution's lines are.
 */
async function executionReason(arm: ArmClient, at: { jobId: string; environmentId: string; customerId: string | null | undefined; execution: string }, deps: Pick<EngineDeps, "logger" | "clock">, signal?: AbortSignal): Promise<string | null> {
  let workspaceId: string | null = null;
  let lines: string[] = [];
  let problem: string | null = null;
  let customerId = at.customerId ?? null;

  try {
    if (at.customerId === undefined) customerId = await environmentWorkspace(arm, at.environmentId);

    if (customerId === null) throw new Error(`the Environment ${nameOf(at.environmentId)} names no Log Analytics workspace`);

    const group = groupOf(at.environmentId);
    const workspaces = await arm.list(`${group}/providers/Microsoft.OperationalInsights/workspaces`, apiVersions.workspace, workspace);

    workspaceId = workspaces.find((found) => found.properties?.customerId === customerId)?.id ?? null;

    if (workspaceId === null) throw new Error(`no workspace in ${group} has the Environment's workspace ID ${customerId}`);

    // Azure's message when the last read was a 400: the workspace has no console table yet.
    let unresolved: string | null = null;

    for (let read = 1; ; read += 1) {
      const answer = await queryLines(arm, workspaceId, at.execution);

      unresolved = "unresolved" in answer ? answer.unresolved : null;
      lines = ("unresolved" in answer ? [] : answer.Tables).flatMap((table) => {
        const column = table.Columns.findIndex((found) => (found.ColumnName ?? found.name) === "Log_s");

        return column === -1 ? [] : table.Rows.flatMap((row) => logLine.safeParse(row[column]).data ?? []);
      });

      if (lines.length > 0 || signal?.aborted === true || read * logPollMs >= logWaitMs) break;

      await deps.clock.sleep(logPollMs);
    }

    if (lines.length === 0) problem = `no log lines for ${at.execution} within ${String(logWaitMs / 1000)} s${unresolved === null ? "" : ` (the workspace last answered: ${unresolved})`}`;
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);

    // Refused: what the login can't read, and where the lines are for someone who can.
    if (error instanceof AzineError && error.code === "PERMISSION_DENIED") {
      const holder =
        workspaceId !== null
          ? `the workspace ${workspaceId}`
          : customerId !== null
            ? `the workspace with ID ${customerId}, the Environment ${nameOf(at.environmentId)}'s`
            : `the Log Analytics workspace of the Environment ${at.environmentId}`;

      problem = `${problem}; the execution ${at.execution}'s lines are in ${holder}`;
    }
  }

  const reason = lines.at(-1) ?? null;

  deps.logger.log(reason === null ? "warn" : "info", "destroy.purge.reason", { job: at.jobId, execution: at.execution, workspace: workspaceId, reason, log: lines.slice(-keptLines).join("\n"), problem });

  return reason;
}

/** Takes the AcrDelete back, and deletes the Job unless the group's one delete takes it; a failure is logged, never thrown. */
async function cleanUp(arm: ArmClient, at: PurgeAt, assignmentId: string | null, deps: Pick<EngineDeps, "logger">): Promise<void> {
  const deletes = [...(assignmentId === null ? [] : [{ id: assignmentId, apiVersion: apiVersions.roleAssignment }]), ...(at.deleteJob ? [{ id: at.jobId, apiVersion: apiVersions.job }] : [])];

  for (const { id, apiVersion } of deletes) {
    await arm.delete(id, apiVersion).catch((error: Error) => deps.logger.log("warn", "destroy.purge.cleanup-failed", { id, message: error.message }));
  }
}
