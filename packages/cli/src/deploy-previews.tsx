// A production deploy of a Project CI is set up for that adds an App with
// sign-in: the registration its Previews sign in with, asked about before
// the Plan and made once it is confirmed, so the App's first Preview works
// without `azine ci update` (CI's own identity may make none).

import { linkedPreviewGroup, namingOf, plain, signInAddedRegistrations, previewsSide, previewsSignIn } from "@azine/engine";

import { previewRegistrationRows, setUpPreviewRegistrations } from "./ci-preview-registrations.ts";
import { armDeps } from "./deps.ts";
import { tenantIdOf } from "./deploy-logins.tsx";
import { deployNotice } from "./deploy-state.ts";
import { previewRegistrationsToMake, withBrought, withMadePreviewRegistrations } from "./preview-access.tsx";
import { previewPeopleFlag, previewPeopleNotices, settlePreviewPeople } from "./preview-people.tsx";
import { previewApprovalNotices, readPreviewApprovals } from "./sign-in-approval.ts";
import { clientIdQuestions, previewPeopleQuestions, previewSideReads } from "./preview-questions.ts";
import { Cancelled, Line, printLines } from "./tui/look.tsx";
import { askQuestions } from "./tui/questions.tsx";

import type { ArmClient, CiPlanItem, GraphClient, Link, Plan } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { DeployNotice } from "./deploy-state.ts";
import type { Login } from "./login/logins.ts";
import type { SettledSide } from "./preview-access.tsx";
import type { PreviewSideAnswers, PreviewSideReads } from "./preview-questions.ts";
import type { Trail, WentBack } from "./tui/questions.tsx";

/** What Entra said for the questions on them, kept while the Project they were asked of (`of`) stays the same. */
export type AddedReads = { of: string; reads: PreviewSideReads };

/** The Previews' registrations a deploy makes: what was settled, their rows in the Plan, what to say of their lists, and what was read. */
export type AddedPreviews = { side: SettledSide; rows: CiPlanItem[]; notices: DeployNotice[]; read: AddedReads };

/**
 * The registrations the Previews of `apps`, those the deploy names, still
 * lack in `link`, azine.json as the deploy leaves it; null for none. At a
 * terminal a login that may not create them is asked one client ID each,
 * then who may open each App's Previews that are limited to people, esc
 * going back between them; off one, `--preview-people` or CHOICE_REQUIRED.
 * `before`: what was read when they were asked last; `trail` and `leave`: as
 * `askQuestions` takes them.
 */
export async function settleAddedPreviews(invocation: Invocation, graph: GraphClient, link: Link, apps: string[], before: AddedReads | undefined, trail: Trail<PreviewSideAnswers>, leave: WentBack | undefined): Promise<AddedPreviews | null> {
  const missing = previewsSide(link) === undefined ? [] : previewRegistrationsToMake(link).filter((entry) => entry.apps.some((app) => apps.includes(app)));

  if (missing.length === 0) return null;

  const of = JSON.stringify(link);
  const read = before?.of === of ? before : { of, reads: previewSideReads(graph, link) };
  const flag = previewPeopleFlag(invocation, "azine deploy");
  const linkOf = ({ previewBrought = [] }: PreviewSideAnswers) => previewBrought.reduce((onto, entry) => withBrought(onto, entry.key, entry.clientId), link);
  const answers = invocation.interactive ? await askQuestions<PreviewSideAnswers>(invocation.io, {}, [...clientIdQuestions<PreviewSideAnswers>(read.reads, missing, linkOf), ...previewPeopleQuestions<PreviewSideAnswers>(read.reads, link, flag, () => Promise.resolve(missing))], new Cancelled("Aborted.", "Nothing was changed."), trail, leave) : {};

  const setUp = missing.map((entry) => {
    const given = answers.previewBrought?.find((brought) => brought.key === entry.key);

    return given === undefined ? entry : { ...entry, name: given.name ?? given.clientId, clientId: given.clientId };
  });

  const side = { link: linkOf(answers), setUp };
  const lists = await settlePreviewPeople(read.reads.people, side.link, setUp, { command: "azine deploy", flag, answers: answers.previewPeople });

  const settled = { ...side, lists, approvals: await readPreviewApprovals(graph, (await graph.identity()).tenantId, setUp) };

  return { side: settled, rows: previewRegistrationRows(settled), notices: await previewPeopleNotices(graph, lists.values()), read };
}

/**
 * The registrations made or set up once the Plan is confirmed, then sign-in
 * on them as `ci.signIn` says. `saved`: azine.json with their client IDs,
 * and `ci.signIn`, absent while no App had sign-in. `notices`: what is left
 * for someone else, or for `azine ci update`.
 */
export async function applyAddedPreviews(invocation: Invocation, at: { login: Login; arm: ArmClient; graph: GraphClient }, added: AddedPreviews, plan: Plan): Promise<{ saved: (link: Link) => Link; notices: DeployNotice[] }> {
  const { login, arm, graph } = at;
  const { link } = added.side;
  const { logger } = armDeps(invocation, login.credential);
  const tenantId = await tenantIdOf(invocation, login);
  const { done } = await setUpPreviewRegistrations(invocation, { graph, logger }, { projectId: link.projectId, tenantId }, added.side);
  const unapproved = await previewApprovalNotices(graph, tenantId, done);
  const made = done.filter((entry) => entry.made);
  const { ci, stages } = link;

  const saved = (after: Link): Link => {
    const brought = done.filter((entry) => !entry.made).reduce((onto, entry) => withBrought(onto, entry.key, entry.clientId), after);
    const all = withMadePreviewRegistrations(brought, made);

    return all.ci === undefined ? all : { ...all, ci: { ...all.ci, signIn: previewsSignIn(all.ci) } };
  };

  if (ci === undefined) return { saved, notices: unapproved };

  const previews = await linkedPreviewGroup(arm, link);
  const mode = previewsSignIn(ci);

  const signedIn = await signInAddedRegistrations(
    { arm, graph },
    {
      naming: namingOf(link),
      production: stages.production,
      previewGroup: { subscription: previews.subscription, name: previews.name },
      repository: { ...ci.repository, defaultBranch: "" },
      signsIn: true,
      registrations: done.map(({ clientId, name, apps }) => ({ clientId, name, apps })),
      tenantFallback: login.tenants[0],
      registryWidePush: { accepted: true, run: "update" },
    },
    mode,
  );

  // The engine says who can give the grant, not by which command.
  const said = signedIn.map((notice) => (notice.kind === "sign-in-grant-refused" ? { ...notice, message: `${notice.message} with azine ci update` } : notice));
  const notices = [...deployNotice.array().parse(said), ...unapproved];
  const names = done.map((entry) => entry.name).join(", ");

  // An Environment this deploy makes has no address yet for the wildcard line.
  if (mode === "wildcard" && plan.items.some((item) => item.kind === "environment" && item.action === "create")) {
    notices.push({ kind: "ci-update-needed", message: `Previews can't sign in with ${names} until the new Environment's sign-in line is on it: run azine ci update after this deploy`, command: "azine ci update" });
  }

  if (invocation.interactive) {
    for (const notice of notices) printLines(invocation.io, <Line mark="notice">{plain(notice.message)}</Line>);
  }

  return { saved, notices };
}
