// The resource group Azure makes for a VNet Environment's own parts (its
// load balancer and public IP addresses), named
// `ME_<environment>_<group>_<region>` unless the request names it. Past 90
// characters Azure cuts the Environment's name to 30 characters and the
// group's to 20, so two Environments whose long names start alike would get
// one name, and Azure refuses the second with `400
// ManagedEnvironmentInfrastructureResourceGroupConflict` (observed
// 2026-12-22: 90 characters left whole, 91 cut). The name can be chosen for
// an Environment with workload profiles as it is created (Learn, "Custom
// virtual networks" for Container Apps, read 2026-12-22); a later
// request naming another is accepted and changes nothing (observed
// 2026-12-22).

import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { managedEnvironment } from "./arm/resources.ts";
import { AzineError } from "./errors.ts";
import { environmentIdParts, regionKey, shortHash } from "./names.ts";
import { policyDenied, tagRequired } from "./policy-refusal.ts";
import { missingTags, tagsForGroup } from "./required-tags.ts";

import type { ArmClient } from "./arm/client.ts";
import type { ErrorDetails } from "./errors.ts";
import type { PlanItem } from "./plan.ts";

/** The longest name a resource group can have, past which Azure cuts its default name. */
const maxGroupName = 90;

const conflict = z.object({ azureCode: z.literal("ManagedEnvironmentInfrastructureResourceGroupConflict") });

/** The resource group's name, and whether azine has to ask for it (`custom`) or Azure gives it by itself. */
export type InfrastructureGroup = { name: string; custom: boolean };

/**
 * The name for the Environment `id` in `region`: Azure's default while it
 * fits, which is the name people look for, else `ME_`, the Environment's
 * name (at most 60 characters) and a hash of its ID, the same on every run.
 */
export async function infrastructureGroup(id: string, region: string): Promise<InfrastructureGroup> {
  const parts = environmentIdParts(id);

  if (parts === null) throw new AzineError("INTERNAL_ERROR", `${id} isn't an Environment's ID`);

  const byDefault = `ME_${parts.name}_${parts.resourceGroup}_${regionKey(region)}`;

  if (byDefault.length <= maxGroupName) return { name: byDefault, custom: false };

  return { name: `ME_${parts.name}_${await shortHash(id.toLowerCase(), 8)}`, custom: true };
}

/** The code Azure leaves on an Environment whose resource group a policy refused. */
const refusedByPolicy = "RequestDisallowedByPolicy";

/**
 * An Environment that ended Failed as a policy refused the resource group
 * Azure makes for it. Azure takes the Environment's PUT, copies its tags to
 * that group, and then names neither the tag nor the policy (observed
 * 2026-12-27), so the organisation's rules are asked for that group:
 * TAG_REQUIRED with the tags the Environment lacks, else POLICY_DENIED
 * naming the group. Any other error as it is.
 */
export async function inGroupRefusedWords(arm: ArmClient, environment: Pick<PlanItem, "id" | "name" | "tags">, region: string, error: Error): Promise<Error> {
  if (!(error instanceof AzineError) || error.retryable || !["AZURE_OPERATION_FAILED", "POLICY_DENIED"].includes(error.code)) return error;

  // A PUT refused outright says why itself.
  if (z.object({ status: z.number().min(400) }).safeParse(error.details).success) return error;

  const found = await arm.get(environment.id, apiVersions.environment, managedEnvironment);

  if (found?.properties?.provisioningState?.toLowerCase() !== "failed" || found.properties.deploymentErrors?.includes(refusedByPolicy) !== true) return error;

  const [, subscription = ""] = /^\/subscriptions\/([^/]+)\//i.exec(environment.id) ?? [];
  const group = found.properties.infrastructureResourceGroup ?? (await infrastructureGroup(environment.id, region)).name;
  const details: ErrorDetails = { ...error.details, azureCode: refusedByPolicy };
  const lacking = missingTags(await tagsForGroup(arm, subscription, group), environment.tags ?? {}, "production");

  if (lacking.length > 0) return tagRequired(environment.id, lacking, details);

  const message = `Azure couldn't make the Environment ${environment.name}: a policy refused ${group}, the resource group Azure makes for its parts, and Azure doesn't say which policy`;

  return policyDenied(`/subscriptions/${subscription}/resourceGroups/${group}`, [], message, details, error);
}

/** Azure's refusal of the Environment because its resource group's name is taken, in azine's words; any other error as it is. */
export async function inGroupTakenWords(environment: { id: string; name: string }, region: string, error: Error): Promise<Error> {
  if (!(error instanceof AzineError) || !conflict.safeParse(error.details).success) return error;

  const { name } = await infrastructureGroup(environment.id, region);

  return new AzineError("AZURE_OPERATION_FAILED", `Azure keeps the parts of the Environment ${environment.name} in a resource group of its own, and the name for it, ${name}, is already taken`, {
    next: { kind: "environment-group-taken", group: name },
    cause: error,
    ...(error.details !== undefined && { details: error.details }),
  });
}
