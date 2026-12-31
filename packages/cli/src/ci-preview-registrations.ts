// The Previews' app registrations in `azine ci init` and `ci update`, and
// in a production deploy that adds an App after CI is set up: those made,
// brought by a client ID or shared with production, as rows of
// CI's Plan, and the step that does it once the Plan is confirmed.

import { AzineError, makePreviewRegistrations, readTenant, setUpBroughtRegistration } from "@azine/engine";

import { askRefusedClientId, registrationsSharedWithProduction, sharedRegistrationReason, withMadePreviewRegistrations } from "./preview-access.tsx";
import { previewPeopleNotices, registrationRow } from "./preview-people.tsx";
import { approvalRow, previewApprovalNotices } from "./sign-in-approval.ts";

import type { CiPlanItem, GraphClient, Link, Logger, PreviewRegistrationWanted } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { SettledSide } from "./preview-access.tsx";

/** What the Previews' registrations are written through: Graph, and the log its waits go in. */
type RegistrationPorts = { graph: GraphClient; logger: Logger };

/** The Previews' registrations of one CI setup: their Plan rows, whether any is made or brought, and the step doing it. */
export type PreviewRegistrationsStep = {
  /** Each registration made (`+`) or brought (`~`), then each shared with production (`=`). */
  rows: CiPlanItem[];
  /** Whether the step makes or sets up one. */
  changes: boolean;
  /**
   * Makes the registrations `azine.json` has no client ID for, and sets up
   * those brought: `link` with the made ones' client IDs, and whether any was
   * made (CI's Plan is then read again, so its sign-in rows name them).
   * `notices`: those an administrator still has to approve.
   */
  apply(invocation: Invocation, ports: RegistrationPorts, tenantId: string): Promise<{ link: Link; made: boolean; notices: Awaited<ReturnType<typeof previewApprovalNotices>> }>;
  /** What to say of the lists made. */
  notices(graph: GraphClient): ReturnType<typeof previewPeopleNotices>;
};

/**
 * APP_REGISTRATION_REFUSED for a registration of the Previews', with the
 * ways out: a terminal, where a client ID is asked for, no Previews, or
 * production's registration chosen on purpose.
 */
function previewsRefused(error: AzineError, apps: string[]): AzineError {
  return new AzineError("APP_REGISTRATION_REFUSED", `${error.message}, and the Previews of ${apps.join(", ")} need one of their own`, {
    hint: "ask your user which they want. Their platform team makes the registration, with this login as its owner, and they run this command at a terminal, where azine asks for its client ID. Or run azine ci update --previews off for production only. Or run azine ci update --preview-registration shared, if they accept that a pull request's Preview can then receive sign-ins meant for production. Before CI is set up, run azine ci init with the same flags",
    details: { ...error.details, apps },
    cause: error,
  });
}

/** A registration of the Previews' as a run left it: made by azine, or brought by its client ID; `approved` false while its people wait for an administrator. */
type SetUpRegistration = PreviewRegistrationWanted & { clientId: string; made: boolean; approved: boolean };

/**
 * The registrations of `side` made or set up, each with its list, and
 * `link` with their client IDs. One the tenant refuses is asked for by its
 * client ID at a terminal, else APP_REGISTRATION_REFUSED; never
 * production's instead.
 */
export async function setUpPreviewRegistrations(invocation: Invocation, ports: RegistrationPorts, project: { projectId: string; tenantId: string }, side: SettledSide): Promise<{ link: Link; done: SetUpRegistration[] }> {
  const { graph, logger } = ports;
  const wait = { clock: invocation.io.clock, logger };
  // Each App's Previews' own, never taken for the `tenant` Apps'.
  const taken = new Set(side.link.apps.flatMap((app) => [app.madePreviewRegistration ?? [], app.previewAppRegistration ?? []].flat()));
  const done: SetUpRegistration[] = [];
  let { link } = side;

  const bring = async (entry: PreviewRegistrationWanted, clientId: string) => {
    const { approved } = await setUpBroughtRegistration(graph, wait, project.tenantId, { clientId, access: entry.access, people: side.lists.get(entry.key)?.people.map((person) => person.id), needsApproval: side.approvals?.byKey.has(entry.key) === true });
    done.push({ ...entry, clientId, made: false, approved });
  };

  for (const entry of side.setUp) {
    if (entry.clientId !== undefined) {
      await bring(entry, entry.clientId);
      continue;
    }

    try {
      const made = await makePreviewRegistrations(graph, project, [{ ...entry, people: side.lists.get(entry.key)?.people.map((person) => person.id), approval: side.approvals?.byKey.get(entry.key) }], taken);

      link = withMadePreviewRegistrations(link, made);
      done.push(...made.map(({ clientId, approved }) => ({ ...entry, clientId, made: true, approved })));
    } catch (error) {
      if (!(error instanceof AzineError) || error.code !== "APP_REGISTRATION_REFUSED") throw error;

      if (!invocation.interactive) throw previewsRefused(error, entry.apps);

      const answered = await askRefusedClientId(invocation, graph, await readTenant(graph, project.tenantId), link, entry);

      link = answered.link;
      await bring(answered.given, answered.clientId);
    }
  }

  return { link, done };
}

/** Each registration `side` makes or sets up, on a row of its own, then the approval its people still need. */
export function previewRegistrationRows(side: Pick<SettledSide, "setUp" | "lists" | "approvals">): CiPlanItem[] {
  const { approvals } = side;

  return side.setUp.flatMap((entry) => {
    const approval = approvals?.byKey.get(entry.key);

    return [registrationRow(entry, side.lists.get(entry.key)), ...(approvals === null || approval === undefined ? [] : [approvalRow(entry, approval, approvals.tenant)])];
  });
}

/** The step for `side`, `azine.json` with the Previews' login settled, from `before`, as it was. */
export function previewRegistrationsStep(before: Link, side: SettledSide): PreviewRegistrationsStep {
  const changed = previewRegistrationRows(side);

  // A registration the Previews share with production: who may sign in is its enterprise app's setting, so a change applies to both; a row of its own says so.
  const shared = registrationsSharedWithProduction(side.link).map((entry): CiPlanItem => ({ kind: "app-registration", id: `entra:previews/shared/${entry.key}`, name: entry.name, action: "keep", symbol: "=", apps: entry.previews, production: entry.production, reason: sharedRegistrationReason }));

  return {
    rows: [...changed, ...shared],
    changes: changed.length > 0,
    async apply(invocation, ports, tenantId) {
      const { link, done } = await setUpPreviewRegistrations(invocation, ports, { projectId: before.projectId, tenantId }, side);

      return { link, made: link !== side.link, notices: await previewApprovalNotices(ports.graph, tenantId, done) };
    },
    notices: (graph) => previewPeopleNotices(graph, side.lists.values()),
  };
}
