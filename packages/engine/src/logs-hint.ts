import { z } from "zod";

import { groupNameOf, nameOf } from "./arm/resources.ts";

import type { CloudProfile } from "./cloud.ts";

/**
 * Where to read an App's logs when it failed to start or a job run failed:
 * the portal page that shows them and the `az` commands that print them,
 * filled in. `--json` carries it as `details.logs` on REVISION_UNHEALTHY and
 * FUNCTIONS_NOT_LOADED, and as `logs` on a failed `job run`'s result.
 *
 * Typed, so a reader renders each line by its kind instead of matching the
 * command's text: the hint's `kind` names what failed,
 * and so which page `portalUrl` opens (a Container App's Log stream, a
 * Function App's, a job's execution history); each command's `kind` says what
 * it prints: `system` the App's system log, `live` its console stream, `run`
 * one job run's log.
 */
export const logsHintSchema = z.object({
  kind: z.enum(["container-app", "function-app", "job-run"]),
  portalUrl: z.string(),
  commands: z.array(z.object({ kind: z.enum(["system", "live", "run"]), command: z.string() })),
});

export type LogsHint = z.infer<typeof logsHintSchema>;

/** What a portal link needs of the cloud profile: its portal's origin. */
export type Portal = Pick<CloudProfile, "portalEndpoint">;

/** A resource's page in the cloud's portal (`#resource<id>`), or one of its blades. */
export function portalLink(cloud: Portal, id: string, blade?: string): string {
  return `${cloud.portalEndpoint}/#resource${id}${blade === undefined ? "" : `/${blade}`}`;
}

/**
 * A Container App's logs. Its system log first: a revision that never
 * started has no replica, so only the system log says why (observed
 * 2026-12-01: `--follow` answered "ERROR: Could not find a replica for
 * this app"). The system log carries no `--revision`: az refuses
 * `--container`, `--replica` and `--revision` with `--type system`
 * (observed the same day), as system logs are the App's. Flags: Learn, "az
 * containerapp logs"
 * (https://learn.microsoft.com/en-us/cli/azure/containerapp/logs: `--type`
 * console|system, console by default; `--follow`; core, GA). The portal's
 * Log stream blade is `#resource<id>/logstream`, which can name no
 * revision (Learn, "View log streams in Azure Container Apps",
 * https://learn.microsoft.com/en-us/azure/container-apps/log-streaming:
 * Monitoring → Log stream; the blade's address as opened in the portal).
 */
export function containerAppLogs(cloud: Portal, id: string): LogsHint {
  const where = `--name ${nameOf(id)} --resource-group ${groupNameOf(id)}`;

  return {
    kind: "container-app",
    portalUrl: portalLink(cloud, id, "logstream"),
    commands: [
      { kind: "system", command: `az containerapp logs show ${where} --type system` },
      { kind: "live", command: `az containerapp logs show ${where} --follow` },
    ],
  };
}

/**
 * One run of a Container Apps job: the job's Execution history blade,
 * `#resource<id>/executionHistory` (opened in the portal; Learn, "Jobs in Azure
 * Container Apps",
 * https://learn.microsoft.com/en-us/azure/container-apps/jobs: Monitoring
 * → Execution history), and `az containerapp job logs show` for that
 * execution. `--container` is required; the command is the `containerapp`
 * extension's, in preview (Learn, "az containerapp job logs",
 * https://learn.microsoft.com/en-us/cli/azure/containerapp/job/logs; not
 * run against Azure: no extension).
 */
export function jobRunLogs(cloud: Portal, id: string, container: string, execution: string): LogsHint {
  return {
    kind: "job-run",
    portalUrl: portalLink(cloud, id, "executionHistory"),
    commands: [{ kind: "run", command: `az containerapp job logs show --name ${nameOf(id)} --resource-group ${groupNameOf(id)} --container ${container} --execution ${execution}` }],
  };
}

/**
 * A Function App's Log stream blade, `#resource<id>/logStream` (capital S,
 * as opened in the portal).
 * az has no command for it (Learn, "Stream execution logs in Azure
 * Functions", https://learn.microsoft.com/en-us/azure/azure-functions/streaming-logs:
 * the portal, or Core Tools' `func azure functionapp logstream`), and it
 * shows logs only once Application Insights is on, which azine sets up
 * none of.
 */
export function functionAppLogs(cloud: Portal, id: string): LogsHint {
  return { kind: "function-app", portalUrl: portalLink(cloud, id, "logStream"), commands: [] };
}
