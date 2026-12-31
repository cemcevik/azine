// The approval people need before they can sign in, those on an App's
// list, or everyone in a tenant that lets nobody approve for themselves
// (sign-in-approval.ts in the engine): its row under a registration's, in a
// deploy's Plan and in CI's, and the notice while it is missing.

import { approvalNeeded, plain, previewApprovals, readTenant } from "@azine/engine";

import type { ApprovalPlan, CiPlanItem, GraphClient, PreviewRegistrationWanted, Tenant } from "@azine/engine";
import type { DeployNotice } from "./deploy-state.ts";

/** What the Plans call the approval. */
export const approvalLabel = "Sign-in approval";

/** Its kind in the Plan's rows, and in `--json`'s `plan[]`. */
export const approvalKind = "sign-in-approval";

/** What a row says when someone else has to give the approval. */
export function approvalLeft(tenant: string): string {
  return `an administrator of ${plain(tenant)} must give it`;
}

/** What an approval's row is about: the tenant it covers, the access and names of the Apps signing in with the registration, and whether it is their Previews that do. */
type Approved = { tenant: Pick<Tenant, "name">; access: "tenant" | "people"; apps: readonly string[]; previews: boolean };

/**
 * What the row says: whose login azine approves, for the whole tenant, and
 * who can sign in then; the login's right to it where azine could read one,
 * else that it may take an administrator. Or that an administrator has to
 * give the approval, and who can't sign in until then.
 */
export function approvalWords(approval: ApprovalPlan, { tenant, access, apps, previews }: Approved): string {
  const where = plain(tenant.name);

  if (approval.action === "needed") return `${approvalLeft(tenant.name)} · until then ${access === "people" ? "the people you add" : `people in ${where}`} can't sign in`;

  const names = apps.map(plain).join(", ");
  const login = previews ? `the login of ${names}'s Previews` : apps.length === 1 ? `${names}'s login` : `the login of ${names}`;
  const right = approval.as === null ? " · may need an administrator" : approval.as === "user" ? " · you can approve it, as an administrator" : " · this service principal can approve it";

  return `approves ${login} for all of ${where} · ${access === "people" ? "only people you add can sign in" : "people there can't approve it themselves"}${right}`;
}

/** The approvals the Previews' registrations limited to people still need, by the registration's key, and the tenant their rows name; null when none needs one. */
export type PreviewApprovals = { byKey: ReadonlyMap<string, ApprovalPlan>; tenant: Tenant } | null;

/** `PreviewApprovals` of the registrations a run makes or sets up; Graph isn't read when none is limited to people. */
export async function readPreviewApprovals(graph: GraphClient, tenantId: string, setUp: readonly PreviewRegistrationWanted[]): Promise<PreviewApprovals> {
  const byKey = await previewApprovals(graph, setUp);

  return byKey.size === 0 ? null : { byKey, tenant: await readTenant(graph, tenantId) };
}

/** The approval's row in CI's Plan, after the registration's own. */
export function approvalRow(entry: PreviewRegistrationWanted, approval: ApprovalPlan, tenant: Tenant): CiPlanItem {
  const change = approval.action === "grant" ? ({ action: "create", symbol: "+" } as const) : ({ action: "keep", symbol: "=" } as const);

  return { kind: approvalKind, id: `entra:previews/${entry.key}/approval`, name: entry.name, ...change, apps: entry.apps, reason: approvalWords(approval, { ...entry, tenant, previews: true }) };
}

/** Notice `sign-in-approval-needed` for each of the Previews' registrations an administrator still has to approve: by the command alone, as each Preview has an address of its own. */
export async function previewApprovalNotices(graph: GraphClient, tenantId: string, done: readonly { name: string; clientId: string; access: "tenant" | "people"; apps: string[]; approved: boolean }[]): Promise<Extract<DeployNotice, { kind: "sign-in-approval-needed" }>[]> {
  const waiting = done.filter((entry) => !entry.approved);

  if (waiting.length === 0) return [];

  const tenant = await readTenant(graph, tenantId);

  return waiting.map(({ name, clientId, access, apps }) => approvalNeeded(graph, { name, clientId }, { access, tenant, redirect: null, apps, stage: "preview" }));
}
