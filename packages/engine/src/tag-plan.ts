import { apiVersions } from "./api-versions.ts";
import { groupOf, nameOf, workspace } from "./arm/resources.ts";
import { madeForProject } from "./plan.ts";
import { tagItems, tagsOn, withoutRetag } from "./project-tags.ts";
import { allows, rightsAt, writeActions } from "./rights.ts";
import { listedIn } from "./settled-names.ts";
import { kindAccessOf } from "./target.ts";

import type { ArmClient } from "./arm/client.ts";
import type { Plan, PlanItem, PlanNotice, ResourceKind } from "./plan.ts";
import type { ProjectTags } from "./project-tags.ts";

// The Project's own tags on a Plan's resources: those it makes get them as
// they are made, those that are there by a write of the tags alone, which
// leaves every other tag, and the resource itself, as it is.

/** The right to write any resource's tags; the right to write the resource is enough too (Learn, "Use tags to organize your Azure resources", "Required access", read 2026-12-27). */
const tagsWriteAction = "Microsoft.Resources/tags/write";

const groupWriteAction = "Microsoft.Resources/subscriptions/resourceGroups/write";

function writeOf(kind: ResourceKind): string | undefined {
  return kind === "resource-group" || kind === "preview-group" ? groupWriteAction : (writeActions[kind] ?? kindAccessOf(kind)?.write);
}

/** The notice for the resources whose tags this login may not write. */
function notSet(items: readonly PlanItem[]): Extract<PlanNotice, { kind: "tags-not-set" }> {
  const words = items.map((item) => `${item.name} (${Object.entries(item.retag ?? {}).map(([name, value]) => `${name}=${value}`).join(", ")})`);

  return {
    kind: "tags-not-set",
    message: `This login may not set the tags on ${words.join(", ")}: an azine deploy by someone who may write there sets them`,
    resources: items.map((item) => ({ id: item.id, name: item.name, tags: item.retag ?? {} })),
  };
}

/**
 * The Plan with the Log Analytics workspace of the Project's own Environment,
 * where a production deploy has tags to give it. A deploy into an Environment
 * that is there has no other use for the workspace and leaves it out, so it
 * is read only then: one list of the Environment's group, which also finds
 * the workspace of an Environment that another Project handed over, named
 * after that Project. It goes before the Environment, as in a first deploy.
 */
async function withWorkspace(arm: ArmClient, plan: Plan, own: ProjectTags | undefined): Promise<Plan> {
  const at = plan.items.findIndex((item) => item.kind === "environment" && item.ownership === "owned" && item.has !== undefined);
  const environment = plan.items[at];
  const tagged = own !== undefined && Object.keys(tagsOn(own, "production")).length > 0;

  if (!tagged || environment === undefined || plan.stage.kind !== "production" || plan.items.some((item) => item.kind === "log-analytics")) return plan;

  const listed = await listedIn(arm, `${groupOf(environment.id)}/providers/Microsoft.OperationalInsights/workspaces`, apiVersions.workspace, workspace);

  const mine = listed.flatMap((entry): PlanItem[] => {
    const has = entry.tags ?? {};

    return madeForProject(has, plan.projectId) ? [{ kind: "log-analytics", id: entry.id, name: nameOf(entry.id), ownership: "owned", action: "keep", symbol: "=", has }] : [];
  });

  return { ...plan, items: plan.items.toSpliced(at, 0, ...mine) };
}

/**
 * The Plan with the Project's own tags on what it makes, and a tags write on
 * each of the Project's resources that lacks one or has another value. One
 * the login may not write (CI's role on a resource group) keeps its tags,
 * and a notice names it: a missing tag there stops no deploy. Rights are
 * read only when there is a tag to write. Safe to repeat with other values.
 */
export async function planTags(arm: ArmClient, planned: Plan, own: ProjectTags | undefined): Promise<Plan> {
  const plan = await withWorkspace(arm, planned, own);
  const { notices: before, ...rest } = plan;
  const others = (before ?? []).filter((notice) => notice.kind !== "tags-not-set");
  const items = tagItems(plan.items, own, plan.stage.kind);
  const groups = [...new Set(items.flatMap((item) => (item.retag === undefined ? [] : [groupOf(item.id).toLowerCase()])))];
  const granted = new Map(await Promise.all(groups.map(async (group) => [group, await rightsAt(arm, group)] as const)));

  const refused = (item: PlanItem): boolean => {
    const rights = granted.get(groupOf(item.id).toLowerCase()) ?? null;
    const write = writeOf(item.kind);

    // Rights the login can't read: Azure's own answer says.
    return item.retag !== undefined && rights !== null && !allows(rights, tagsWriteAction) && (write === undefined || !allows(rights, write));
  };

  const left = items.filter(refused);
  const notices = left.length === 0 ? others : [...others, notSet(left)];

  return { ...rest, items: items.map((item) => (refused(item) ? withoutRetag(item) : item)), ...(notices.length > 0 && { notices }) };
}
