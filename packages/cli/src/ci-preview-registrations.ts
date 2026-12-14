// The Previews' app registrations in `azine ci init` and `ci update`:
// those the setup makes, deletes or shares with
// production, as rows of CI's Plan, and the step that makes and deletes
// them once the Plan is confirmed, before the CI writes.

import { deletePreviewsRegistration, makePreviewRegistrations, previewsRegistrationName } from "@azine/engine";

import { previewRegistrationsToMake, previewsRegistrationLeft, registrationsSharedWithProduction, sharedRegistrationReason, withMadePreviewRegistrations, withoutMadePreviewRegistration } from "./preview-access.tsx";

import type { CiPlanItem, GraphClient, Link } from "@azine/engine";

/** The Previews' registrations of one CI setup: their Plan rows, whether any is made or deleted, and the step doing it. */
export type PreviewRegistrationsStep = {
  /** Each registration made (`+`) or deleted (`-`), then each shared with production (`=`). */
  rows: CiPlanItem[];
  /** Whether the step makes or deletes one. */
  changes: boolean;
  /**
   * Makes the registrations `azine.json` has no client ID for and deletes
   * the Previews' own one no longer wanted: `link` as it is after, with the
   * made ones' client IDs, and whether any was made (CI's Plan is then read
   * again, so its sign-in rows name them).
   */
  apply(graph: GraphClient, tenantId: string): Promise<{ link: Link; made: boolean }>;
};

/** The step for `sided`, `azine.json` with the Previews' login settled, from `before`, as it was. */
export function previewRegistrationsStep(before: Link, sided: Link): PreviewRegistrationsStep {
  const toMake = previewRegistrationsToMake(sided);
  const leftOver = previewsRegistrationLeft(before, sided);

  const changed: CiPlanItem[] = [
    ...toMake.map((entry): CiPlanItem => ({ kind: "app-registration", id: `entra:previews/${entry.key}`, name: entry.name, action: "create", symbol: "+", apps: entry.apps })),
    ...(leftOver ? [{ kind: "app-registration" as const, id: "entra:previews/:previews", name: previewsRegistrationName(before.name), action: "delete" as const, symbol: "-" as const }] : []),
  ];

  // A registration the Previews share with production: who may sign in is its enterprise app's setting, so a change applies to both; a row of its own says so.
  const shared = registrationsSharedWithProduction(sided).map((entry): CiPlanItem => ({ kind: "app-registration", id: `entra:previews/shared/${entry.key}`, name: entry.name, action: "keep", symbol: "=", apps: entry.previews, production: entry.production, reason: sharedRegistrationReason }));

  return {
    rows: [...changed, ...shared],
    changes: changed.length > 0,
    async apply(graph, tenantId) {
      const made = await makePreviewRegistrations(graph, { projectId: before.projectId, tenantId }, toMake);
      const link = withMadePreviewRegistrations(leftOver ? withoutMadePreviewRegistration(sided) : sided, made);

      if (leftOver) await deletePreviewsRegistration(graph, before.projectId);

      return { link, made: made.length > 0 };
    },
  };
}
