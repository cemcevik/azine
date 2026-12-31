import { isAssignmentKind, nameOf } from "@azine/engine";

import type { DestroyKind, NamingKind, PlanItem, ResourceKind } from "@azine/engine";

// What the screens call each kind of resource: one place, so a deploy's
// and a destroy's checklists, and the Plans, name a resource alike.

/** A checklist row's label, for a deploy's steps and a destroy's, and a destroy's Plan rows. */
export const rowLabels: Record<ResourceKind | DestroyKind, string> = {
  provider: "Register",
  "resource-group": "Resource group",
  "preview-group": "Resource group",
  "virtual-network": "Virtual network",
  subnet: "Subnet",
  "log-analytics": "Log Analytics",
  environment: "Environment",
  registry: "Registry",
  "staging-registry": "Staging registry",
  "private-endpoint": "Private endpoint",
  "dns-zone": "Private DNS zone",
  "dns-zone-link": "DNS zone link",
  identity: "Identity",
  "pull-grant": "AcrPull",
  "push-grant": "Push access",
  "list-grant": "List access",
  reader: "Reader",
  "holder-environment": "Holder environment",
  "env-holder": "Env storage",
  "env-values": "Env values",
  images: "Images",
  "build-tools": "Build tools",
  "container-app": "Container app",
  job: "Container apps job",
  "storage-account": "Storage account",
  "functions-plan": "Functions plan",
  "function-app": "Function app",
  "ci-assignment": "Assignment",
  "ci-identity": "CI identity",
  "ci-role": "CI role",
};

/** A deploy Plan's row label: longer names, for a person meeting these resources. */
export const planLabels: Record<ResourceKind, string> = {
  provider: "Register",
  "resource-group": "Resource group",
  "preview-group": "Resource group",
  "virtual-network": "Virtual network",
  subnet: "Subnet",
  "log-analytics": "Log Analytics",
  environment: "Container apps env",
  registry: "Container registry",
  "staging-registry": "Staging registry",
  "private-endpoint": "Private endpoint",
  "dns-zone": "Private DNS zone",
  "dns-zone-link": "DNS zone link",
  identity: "Managed identity",
  "pull-grant": "AcrPull",
  // The login's own rights in a registry in ABAC mode: the row names the role.
  "push-grant": "Push access",
  "list-grant": "List access",
  reader: "Reader",
  "holder-environment": "Holder environment",
  "env-holder": "Env storage",
  "build-tools": "Build tools",
  "container-app": "Container app",
  job: "Container apps job",
  // A Function App's own resources.
  "storage-account": "Storage account",
  "functions-plan": "Functions plan",
  "function-app": "Function app",
};

/**
 * An App identity's pull right by the registry's mode:
 * AcrPull in a classic registry, its row labelled by the role; in one in ABAC
 * mode, Pull access beside the login's Push and List access, its detail naming
 * the role (`pullRole`).
 */
function pullLabel(item: { kind: string; name: string }): string | null {
  return item.kind === "pull-grant" && pullRole(item) !== "" ? "Pull access" : null;
}

/** The role an ABAC registry's pull right names at the start of its detail (`Container Registry Repository Reader `); empty for AcrPull, which its label names. */
export function pullRole(item: { kind: string; name: string }): string {
  return item.kind === "pull-grant" && item.name !== "" && item.name !== "AcrPull" ? item.name : "";
}

/** An App identity's pull right's detail: `[<role> ]for <identity> on <registry>`. */
export function pullDetail(item: { kind: string; name: string }, identity: string, registry: string): string {
  const role = pullRole(item);

  return `${role === "" ? "" : `${role} `}for ${identity} on ${registry}`;
}

/** A deploy Plan row's label: `planLabels`, the pull right by its role. */
export function planLabel(item: { kind: ResourceKind; name: string }): string {
  return pullLabel(item) ?? planLabels[item.kind];
}

/** A checklist row's label: `rowLabels`, the pull right by its role. */
export function rowLabel(item: { kind: ResourceKind | DestroyKind; name: string }): string {
  return pullLabel(item) ?? rowLabels[item.kind];
}

/** A kind's checklist label as a finish names it, or the kind itself for one `rowLabels` doesn't know (a log another version wrote). */
export function kindLabel(kind: string): string {
  return Object.entries(rowLabels).find(([known]) => known === kind)?.[1] ?? kind;
}

/** A kind in a Plan printed off a terminal, on 15 columns; a longer one (`staging-registry`) keeps two spaces before the name. */
export function kindColumn(kind: string): string {
  return kind.length < 15 ? kind.padEnd(15) : `${kind}  `;
}

/** Where a role assignment is given: the last segment of the resource its ID sits on. */
export function grantedOn(id: string): string {
  return nameOf(id.split("/providers/Microsoft.Authorization/")[0] ?? id);
}

/** How wide the Plan's label column is: the longest label and a gap. */
export const planLabelWidth = Math.max(...Object.values(planLabels).map((label) => label.length)) + 2;

/**
 * The rows without the role assignments (AcrPull, Reader): rights, not
 * resources a person looks for in Azure. A Plan that changes only those
 * still shows them, so it never reads as empty.
 */
export function withoutRoles<T extends { kind: string }>(rows: T[]): T[] {
  const resources = rows.filter((row) => !isRole(row));

  return resources.length === 0 ? rows : resources;
}

/** Whether a row is a role assignment (AcrPull, Reader, the login's push and list rights) rather than a resource. */
export function isRole(row: { kind: string }): boolean {
  return isAssignmentKind(row.kind);
}

/** A registry the Plan creates, as its row names it: `<name> (Premium · private)` or `<name> (Basic)`; null for any other item. */
export function newRegistryName(item: PlanItem): string | null {
  if ((item.kind !== "registry" && item.kind !== "staging-registry") || item.action !== "create") return null;

  return `${item.name} (${item.private === true ? "Premium · private" : "Basic"})`;
}

/**
 * When a job runs, as its Plan row and the deploy's finish name it: its
 * cron as azine.json has it (`0 2 * * *`), or
 * `trigger set in Azure` for a `trigger: azure` job, which starts only when
 * started or by a trigger set in the portal.
 */
export function jobWhen(job: NonNullable<PlanItem["job"]>): string {
  return job.schedule ?? "trigger set in Azure";
}

/** A `trigger: azure` job the deploy created: its name in azine.json and its portal page, where its trigger is set. */
export type TriggerMade = { name: string; portal: string };

/**
 * The `trigger: azure` jobs a deploy's Plan creates, by the App each is
 * made for (`app`, else the one App deployed), with their portal pages: the
 * deploy that creates one says where its trigger is set (`triggerLines`);
 * a later deploy doesn't repeat it.
 */
export function triggersMade(items: readonly PlanItem[], onlyApp: string, portal: (id: string) => string): TriggerMade[] {
  return items.flatMap((item) => (item.kind === "job" && item.action === "create" && item.job?.trigger === "azure" ? [{ name: item.app ?? onlyApp, portal: portal(item.id) }] : []));
}

/**
 * Each job a deploy created on a trigger set in Azure:
 * `✓ consumer: trigger set in Azure · starts only with azine job
 * run, or by a trigger you set in the Azure portal`, then its portal link
 * on a line of its own (as `job run` puts it), printed as it is so a
 * terminal's width never breaks the link.
 */
export function triggerLines(made: readonly TriggerMade[]): string[] {
  return made.flatMap((job) => [`✓ ${job.name}: trigger set in Azure · starts only with azine job run, or by a trigger you set in the Azure portal`, `  portal: ${job.portal}`]);
}

/** What `azine defaults` calls each kind that has a naming convention; its key (`resourceGroup`) is for `azine.json` and `azine defaults set`. */
export const namingLabels: Record<NamingKind, string> = {
  resourceGroup: rowLabels["resource-group"],
  environment: "Container apps environment",
  registry: rowLabels.registry,
  logAnalytics: rowLabels["log-analytics"],
  vnet: rowLabels["virtual-network"],
  containerApp: rowLabels["container-app"],
  job: rowLabels.job,
  functionApp: rowLabels["function-app"],
  functionPlan: rowLabels["functions-plan"],
  storageAccount: rowLabels["storage-account"],
  identity: "App identity",
  previewIdentity: "Previews' identity",
  ciIdentity: rowLabels["ci-identity"],
  envHolder: rowLabels["env-holder"],
  appRegistration: "Sign-in for whole tenant",
  limitedAppRegistration: "Sign-in for chosen people",
};
