import { Box, Text } from "ink";

import { builtInRole, ciRoleWaitEvent, ciSecretNames, ciWorkflowPath, nameOf, plain, redirectRoleName, retagWords } from "@azine/engine";
import { filesNamed } from "./link-notices.ts";
import { planReason } from "./drift-words.ts";
import { approvalLabel } from "./sign-in-approval.ts";

import { bumpReason, bumpText } from "./ci-pin.tsx";

import { rowLabels } from "./tui/kinds.ts";
import { Dim, FitRow, holdAboveQuestion, inMargin, Line, Sentence, Styled, WholeRow, printLines } from "./tui/look.tsx";

import { AnswerLine } from "./tui/questions.tsx";

import type { CiBump } from "./ci-pin.tsx";
import type { CiPlan, CiPlanItem, CiSetup, CiStage, HeldWrite, Link, Logger, PlanItem } from "@azine/engine";
import type { Invocation, Io } from "./cli.ts";
import type { DiffLine } from "./text-diff.ts";
import type { Option } from "./tui/choose.tsx";
import type { TickPrompt } from "./tui/questions.tsx";
import type { ReactNode } from "react";

/** The one history row of a first deploy's GitHub Actions choice: the offer and the GitHub login's OK fold into it, and a no is a `✓` answer like any other, with why after it where there is a why; a yes names the branch whose pushes deploy production, the repository's default branch the workflow trusts, as GitHub gave it. */
export function githubActionsLine(yes: boolean, why?: string, branch?: string): ReactNode {
  return <AnswerLine label="GitHub Actions" value={yes ? "yes" : "no"} note={yes ? `a push to ${branch === undefined ? "the default branch" : plain(branch)} deploys production` : why} />;
}

/** azine.json's `ci.previews`: whether CI deploys Previews. */
export type CiPreviews = NonNullable<NonNullable<Link["ci"]>["previews"]>;

export const previewsQuestion = "Make a Preview for each pull request?";

/** The Previews question's answers: Yes (`pull-request`), greyed out with `refused` when it says why, and No (`off`). */
export function previewsOptions(refused: string | null): Option<CiPreviews>[] {
  return [
    { value: "pull-request", label: "Yes", detail: "each pull request deploys to a Preview of its own, removed when it closes", ...(refused !== null && { refused }) },
    { value: "off", label: "No", detail: "CI deploys production alone" },
  ];
}

/** The Previews answer's row: `each pull request` or `off`, with why Yes was greyed out where it was. */
export function previewsLine(previews: "pull-request" | "off", refused?: string): ReactNode {
  return <AnswerLine label="Previews" value={previews === "pull-request" ? "each pull request" : "off"} note={refused} />;
}

/**
 * What accepting push and delete on a whole registry means, as the CI
 * Plan's line under its rows and the `registry-wide-push`
 * notice say it: the Previews' CI identity, which a pull request's run
 * signs in as, has AcrPush and AcrDelete on `registry` (a resource ID).
 */
export function registryWidePushWords(registry: string): string {
  return `A pull request's run can push over or delete any image in ${plain(nameOf(registry))}, production's too`;
}

/**
 * What Previews sharing production's app registrations risks (`names`), as
 * the CI Plan's line under its rows and the `preview-registration-shared`
 * notice say it: the registration takes sign-ins back to a Preview's
 * address, whose code a pull request writes.
 */
export function sharedRegistrationWords(names: readonly string[]): string {
  return `A pull request's Preview can receive sign-ins meant for production: both sign in with ${names.map((name) => plain(name)).join(", ")}`;
}

/** Why the Previews question's Yes is greyed out on such a registry, and where the way to accept it is: `ci init`'s own flag, or after a first deploy `ci update`'s. */
export function registryWidePushWhy(registry: string, from: "ci init" | "deploy"): string {
  return `a pull request could push over or delete any image in ${plain(nameOf(registry))} · ${from === "ci init" ? "--accept-registry-wide-push accepts it" : "see azine ci update --help"}`;
}

/** A line under a Plan's CI rows that warns or says what to run: never cut, it goes on under itself. */
function WarnedRow({ children }: { children: string }): ReactNode {
  return (
    <WholeRow
      head={
        <>
          {"  "}
          <Styled hue="yellow">{"! "}</Styled>
        </>
      }
      lead={4}
      under={4}
    >
      {children}
    </WholeRow>
  );
}

// `azine ci init`'s screens: the Plan
// of the CI setup and the summary after its writes.

const labelWidth = 14;

/** The roles a CI identity may grant, as its assignment row says. */
const grants = `may grant AcrPull, Storage Blob Data Owner, Reader, ${builtInRole.repositoryReader.name}`;

/** The role-delay notice's words. */
export const roleDelayMessage = "The first run may stop with SUBSCRIPTION_NOT_ACCESSIBLE while Azure picks up the new role: run the job again in a few minutes.";

function trusts(stage: CiStage | undefined, branch: string): string {
  return stage === "preview" ? "trusts pull requests" : `trusts pushes to ${plain(branch)}`;
}

/**
 * The CI Plan at a terminal: a row per CI identity, the CI role and each
 * assignment, with a Trust rule row only when an identity is kept and its
 * rule is made or changed (a new identity's row covers its rule).
 */
export function printCiPlan(io: Io, setup: CiSetup, plan: CiPlan, branch: string, holder: PreviewsHolder, registryWidePush: string | null, atRisk: readonly string[], warnings: readonly string[]): number {
  const rows = ciRows(setup, plan, branch, holder);
  // A label as wide as the column or wider (`Sign-in approval`) moves the text of every row, two spaces after it.
  const width = Math.max(labelWidth, ...rows.flatMap((row) => (row.label.length < labelWidth ? [] : [row.label.length + 2])));

  return holdAboveQuestion(
    io,
    <Box flexDirection="column">
      <Text> </Text>
      <Text>
        {"  "}
        <Styled bold>Plan</Styled>
      </Text>
      {rows.map((row) => (
        <CiRow key={row.id} row={row} width={width} />
      ))}
      {registryWidePush === null ? null : <WarnedRow>{registryWidePushWords(registryWidePush)}</WarnedRow>}
      {atRisk.length === 0 ? null : <WarnedRow>{sharedRegistrationWords(atRisk)}</WarnedRow>}
      {warnings.map((warning) => (
        <WarnedRow key={warning}>{warning}</WarnedRow>
      ))}
    </Box>,
  );
}

/**
 * CI's part of a deploy's Plan: what `ci init` sets up
 * after a first deploy, or what a later deploy brings up to date as `ci
 * update` would, and the workflow's version bump the CI-pin question
 * answered. The one place its heading and rows are drawn.
 */
export type CiSection = {
  /** `<owner>/<repo>`; null where azine.json names no repository, for a section with the bump alone. */
  repository: string | null;
  previews: boolean;
  /** Null for a section with the bump or the Previews' registrations alone. */
  setup: CiSetup | null;
  items: readonly CiPlanItem[];
  holder: PreviewsHolder;
  /** The branch whose pushes deploy production. */
  branch: string;
  /** In place of rows: what to run where a later deploy doesn't bring CI up to date itself. */
  hint?: string;
  /** The registry the Previews' CI identity gets push and delete on as a whole, by resource ID, accepted by the Project's owner: a line under the rows says so. */
  registryWidePush?: string;
  /** Production's registrations that Previews share with it (`ci.previewRegistration` `shared`): a line under the rows says the risk. */
  atRisk?: readonly string[];
  /** Lines under the rows: the open Previews whose sign-in this run stops. */
  warnings?: readonly string[];
  /** The registrations a production deploy makes for its Apps' Previews before it writes anything, CI being set up. */
  registrations?: readonly CiPlanItem[];
  /** The workflow's version bump, written beside azine.json once the command goes ahead. */
  bump?: CiBump;
};

/** A section of CI's Plan with the workflow's bump or the Previews' registrations alone, under the repository azine.json names, if it names one. */
export function sectionAlone(ci: Link["ci"], rows: Pick<CiSection, "bump" | "registrations">): CiSection {
  return { repository: ci === undefined ? null : `${ci.repository.owner}/${ci.repository.name}`, previews: ci?.previews === "pull-request", setup: null, items: [], holder: { items: [], set: [] }, branch: "", ...rows };
}

/** Whether CI's section draws a row: its own, or the bump's. */
export function ciSectionHasRows(section: CiSection): boolean {
  return section.items.length > 0 || section.bump !== undefined || (section.registrations ?? []).length > 0;
}

/** The `CI` heading of a deploy's Plan: the repository and what deploys from it. */
function ciSectionHeading(section: Pick<CiSection, "repository" | "previews">): string {
  if (section.repository === null) return "GitHub Actions";

  return `GitHub Actions for ${plain(section.repository)}: production on each push${section.previews ? ", a Preview for each pull request" : ""}`;
}

/** The `CI` section under a deploy's rows, on their columns (`width`, the deploy Plan's label width). */
export function CiSectionLines({ section, width }: { section: CiSection; width: number }): ReactNode {
  return (
    <Box flexDirection="column">
      <Text> </Text>
      <FitRow>
        {"  "}
        <Styled bold>CI</Styled>
        <Dim>{`  ${ciSectionHeading(section)}`}</Dim>
      </FitRow>
      {section.setup === null
        ? null
        : ciRows(section.setup, { items: [...section.items] }, section.branch, section.holder).map((row) => <CiRow key={row.id} row={row} width={width} />)}
      {(section.registrations ?? []).map((item) => (
        <CiRow key={item.id} row={{ id: item.id, symbol: item.symbol, label: labels[item.kind], text: item.kind === "sign-in-approval" ? plain(item.name) : registrationText(item), reason: item.reason, whole: wholeKinds.has(item.kind), waits: waits(item) }} width={width} />
      ))}
      {section.bump === undefined || section.items.some((item) => item.kind === "workflow") ? null : <CiRow row={bumpRow(section.bump)} width={width} />}
      {section.registryWidePush === undefined ? null : <WarnedRow>{registryWidePushWords(section.registryWidePush)}</WarnedRow>}
      {section.atRisk === undefined ? null : <WarnedRow>{sharedRegistrationWords(section.atRisk)}</WarnedRow>}
      {(section.warnings ?? []).map((warning) => (
        <WarnedRow key={warning}>{warning}</WarnedRow>
      ))}
      {/* A hint names a command. */}
      {section.hint === undefined ? null : <WarnedRow>{section.hint}</WarnedRow>}
    </Box>
  );
}

/** The `CI` section on its own, after a deploy whose run read other CI rows than its Plan showed. */
export function printCiSection(io: Io, section: CiSection, width: number): void {
  printLines(io, <CiSectionLines section={section} width={width} />);
}

/** The bump's row: `~ Workflow  .github/workflows/azine.yml  azine 0.1.0 → 0.13.0 · commit it with azine.json`. A workflow `ci init` writes covers it. */
function bumpRow(bump: CiBump): ShownRow {
  return { id: "workflow-bump", symbol: "~", label: labels.workflow, text: `${ciWorkflowPath}  ${bumpText(bump)}`, reason: bumpReason(bump), whole: true };
}

/** One row of CI's Plan: its mark, its label on `width` columns, its text and why. */
function CiRow({ row, width }: { row: ShownRow; width: number }): ReactNode {
  const head = (
    <>
      {"  "}
      {row.waits === true ? <Styled hue="yellow">{"! "}</Styled> : row.symbol === "=" ? <Dim>{"= "}</Dim> : <Styled hue={symbolHues[row.symbol]}>{`${row.symbol} `}</Styled>}
      {row.label.padEnd(width)}
    </>
  );

  const reason = row.reason === undefined ? "" : <Dim>{` · ${plain(row.reason)}`}</Dim>;
  const lead = 4 + Math.max(width, row.label.length);

  // A path, a URL or a role, with who gets it where, is never cut: the row goes on under its column.
  if (row.whole === true) {
    return (
      <WholeRow head={head} lead={lead} under={4}>
        {row.text}
        {reason}
      </WholeRow>
    );
  }

  return (
    <FitRow lead={lead}>
      {head}
      {row.text}
      {reason}
    </FitRow>
  );
}

/** CI's Plan's rows as shown, in their order. */
function ciRows(setup: CiSetup, plan: CiPlan, branch: string, holder: PreviewsHolder): ShownRow[] {
  // The Previews' CI identity going as Previews go off is named too.
  const identities = [...setup.identities, ...(setup.retired === undefined ? [] : [setup.retired.identity])];
  const identityOf = (stage: CiStage | undefined) => identities.find((identity) => identity.stage === stage);
  const identityRow = (stage: CiStage | undefined) => plan.items.find((item) => item.kind === "ci-identity" && item.stage === stage);
  const previewIdentityRow = plan.items.find((item) => item.kind === "preview-identity");
  const acrPullRow = plan.items.find((item) => item.kind === "pull-grant");
  const registry = plain(nameOf(setup.previews?.pull?.scope ?? ""));
  const pullRole = plain(setup.previews?.pull?.role.name ?? "AcrPull");

  const shown = [
    ...plan.items.filter(
      (item) =>
        // A deleted identity's row covers its trust rule; a brought one that stays shows its rule's `-` row.
        (item.kind !== "trust-rule" || (item.action === "delete" ? identityRow(item.stage) === undefined : identityRow(item.stage)?.action === "keep" && item.action !== "keep")) &&
        // A new Preview identity's row covers its AcrPull, as a Preview deploy's Plan says it.
        (item.kind !== "pull-grant" || (previewIdentityRow?.action === "keep" && item.action !== "keep")) &&
        !lastKinds.has(item.kind) && !signInKinds.has(item.kind),
    ),
    // How Previews sign in, after the assignments.
    ...plan.items.filter((item) => signInKinds.has(item.kind)),
    // What goes to the repository last: the secrets, then the workflow that reads them.
    ...plan.items.filter((item) => lastKinds.has(item.kind)),
  ];

  const nameWidth = Math.max(...identities.map((identity) => identity.name.length)) + 2;
  const groupWidth = Math.max(...identities.map((identity) => nameOf(identity.group).length)) + 2;

  const text = (item: CiPlanItem): string => {
    const group = plain(nameOf(identityOf(item.stage)?.group ?? "")).padEnd(groupWidth);

    switch (item.kind) {
      case "preview-group":
        return `${plain(item.name).padEnd(nameWidth)} ${item.action === "create" ? "for every Preview" : "every Preview's"}`;
      case "preview-identity":
        return `${plain(item.name).padEnd(nameWidth)} every Preview's${acrPullRow !== undefined && acrPullRow.action !== "keep" ? ` · ${pullRole} on ${registry}` : ""}`;
      case "ci-identity":
        return `${plain(item.name).padEnd(nameWidth)} ${group} ${trusts(item.stage, branch)}`;
      case "trust-rule":
        return `${plain(item.name)} on ${plain(identityOf(item.stage)?.name ?? "")}  ${trusts(item.stage, branch)}`;
      case "ci-role":
        return `${plain(item.name)}   ${setup.role.assignableScopes.map((scope) => plain(nameOf(scope))).join(", ")}`;
      case "ci-assignment":
        return `CI role → ${plain(item.name).padEnd(nameWidth)} ${group} ${grants}`;
      case "pull-grant":
        return `${pullRole} → ${plain(item.name)} on ${registry}`;
      case "ci-grant":
        return `${plain(item.name)} → ${plain(identityOf(item.stage)?.name ?? "")} on ${plain(nameOf(item.scope ?? ""))}`;
      case "sign-in":
        return `${plain(item.name).padEnd(nameWidth)} ${signInWords.get(item.name) ?? ""}`;
      case "redirect-uri":
        return `${plain(item.name)} on ${plain(item.registration ?? "")}`;
      case "directory-role":
        return `${plain(item.name)}   redirect URIs only`;
      case "graph-permission":
      case "registration-owner":
      case "role-assignment":
        return grantText({ kind: item.kind, name: item.name, registration: item.registration });
      case "github-secret":
        return `secret ${item.name.padEnd(secretWidth)}   ${secretWords.get(item.name) ?? ""}`;
      case "workflow":
        return plain(item.name);
      case "app-registration":
        return registrationText(item);
      case "sign-in-approval":
        return plain(item.name);
    }
  };

  const rowOf = (item: CiPlanItem): ShownRow => ({ id: item.id, symbol: item.symbol, label: labels[item.kind], text: text(item), reason: item.reason, whole: wholeKinds.has(item.kind), waits: waits(item) });
  const last = (item: CiPlanItem) => lastKinds.has(item.kind);

  // The env holder's rows as Previews turn on, before the repository's.
  return [...shown.flatMap((item) => (last(item) ? [] : [rowOf(item)])), ...holderRows(holder), ...shown.flatMap((item) => (last(item) ? [rowOf(item)] : []))];
}

/** A registration's row: its name and the Apps that sign in with it, on Previews and in production. */
function registrationText(item: CiPlanItem): string {
  if (item.apps === undefined) return plain(item.name);

  return `${plain(item.name)}   ${item.apps.map((app) => plain(app)).join(", ")} on Previews${item.production === undefined ? "" : `, ${item.production.map((app) => plain(app)).join(", ")} in production`}`;
}

const labels: Record<CiPlanItem["kind"], string> = {
  "preview-group": "Preview group",
  "preview-identity": "Identity",
  "ci-identity": "CI identity",
  "trust-rule": "Trust rule",
  "ci-role": "CI role",
  "ci-assignment": "Assignment",
  "pull-grant": "Assignment",
  "ci-grant": "Assignment",
  "sign-in": "Sign-in",
  "redirect-uri": "Redirect URI",
  "graph-permission": "Graph right",
  "registration-owner": "Owner",
  "directory-role": "Entra role",
  "role-assignment": "Assignment",
  "github-secret": "GitHub",
  workflow: "Workflow",
  "app-registration": "Registration",
  "sign-in-approval": approvalLabel,
};

/** The rows whose text is never cut: the workflow's path, a redirect URI, a role with who gets it where, an approval and whom it covers. */
const wholeKinds: ReadonlySet<CiPlanItem["kind"]> = new Set(["workflow", "redirect-uri", "ci-assignment", "ci-grant", "pull-grant", "preview-identity", "sign-in-approval"]);

/** Whether a row waits for someone else: an approval an administrator has to give. */
function waits(item: CiPlanItem): boolean {
  return item.kind === "sign-in-approval" && item.action === "keep";
}

/** A row of CI's Plan as printed. */
type ShownRow = { id: string; symbol: CiPlanItem["symbol"]; label: string; text: string; reason: string | undefined; /** A path, a URL or a role in its text: never cut. */ whole?: boolean; /** Left to someone else: marked `!`. */ waits?: boolean };

/** The env holder's rows of CI's Plan and the values written to it as Previews turn on. */
export type PreviewsHolder = { items: readonly PlanItem[]; set: readonly HeldWrite[] };

/**
 * The env holder's rows as Previews turn on: the holder
 * Environment where the Project has none, then the holder with the keys
 * whose production values go to it, by App where there are several.
 */
function holderRows(holder: PreviewsHolder): ShownRow[] {
  const apps = [...new Set(holder.set.map((value) => value.app))];
  const keysOf = (app: string) => holder.set.filter((value) => value.app === app).map((value) => plain(value.name)).join(", ");
  const keys = apps.length === 1 ? keysOf(apps[0] ?? "") : apps.map((app) => `${plain(app)}: ${keysOf(app)}`).join(" · ");

  return holder.items.flatMap((item): ShownRow[] => {
    if (item.kind === "holder-environment" && item.action !== "keep") return [{ id: item.id, symbol: item.symbol, label: "Environment", text: `${plain(item.name)}   Consumption only · runs the env holder alone`, reason: planReason(item) }];

    if (item.kind === "env-holder") return [{ id: item.id, symbol: item.symbol === "=" ? "~" : item.symbol, label: rowLabels["env-holder"], text: `${plain(item.name)}   Preview values from production: ${keys}`, reason: retagWords(item) }];

    return [];
  });
}

/** The keys Previews get as they turn on: one App's checklist, every key ticked; `named`, the App where the Project has several. */
export function previewsKeysPrompt<T>(keys: readonly string[], named: string | null, settle: (ticked: string[]) => T): TickPrompt<T> {
  return {
    title: "Which keys do Previews get?",
    subtitle: named === null ? "production's values are copied to them" : `${plain(named)}'s keys; production's values are copied to them`,
    rows: keys.map((key) => ({ key, label: plain(key) })),
    ticked: [...keys],
    keeps: true,
    confirm: "continue",
    answer: (ticked) => ({ answers: settle(ticked), line: previewsKeysLine(ticked, named) }),
  };
}

/** The answer's row: the keys Previews get, `none` for none. */
function previewsKeysLine(keys: readonly string[], named: string | null): ReactNode {
  const value = keys.length === 0 ? "none" : keys.join(", ");

  return <AnswerLine label="Preview keys" value={named === null ? value : `${named}: ${value}`} />;
}

const symbolHues = { "+": "green", "~": "yellow", "-": "red" } as const;

/** The kinds of the rows that go to the repository. */
const lastKinds: ReadonlySet<CiPlanItem["kind"]> = new Set(["github-secret", "workflow"]);

/** What each of a Template's GitHub secrets holds, on its row: never the value. */
const secretWords = new Map<string, string>([
  [ciSecretNames.tenantId, "the Entra tenant that CI signs in to"],
  [ciSecretNames.production, "production's CI identity"],
  [ciSecretNames.preview, "the Previews' CI identity"],
  [ciSecretNames.localFile, "azine.local.json, which says where the Project is deployed"],
]);

const secretWidth = Math.max(...[...secretWords.keys()].map((name) => name.length));

/** The sign-in rows' kinds. */
const signInKinds = new Set<CiPlanItem["kind"]>(["sign-in", "redirect-uri", "graph-permission", "registration-owner", "directory-role", "role-assignment"]);

/** The sign-in grant's labels, as `ci init`'s and `destroy`'s Plans show its rows. */
export const grantLabels = { "graph-permission": labels["graph-permission"], "registration-owner": labels["registration-owner"], "role-assignment": labels["role-assignment"] } as const;

/** A row of the Previews' sign-in grant: OwnedBy for the CI identity, the identity as a registration's owner, or the P1 role on a registration. */
export function grantText(row: { kind: "graph-permission" | "registration-owner" | "role-assignment"; name: string; registration?: string | undefined }): string {
  switch (row.kind) {
    case "graph-permission":
      return `Application.ReadWrite.OwnedBy → ${plain(row.name)}`;
    case "registration-owner":
      return `${plain(row.name)} of ${plain(row.registration ?? "")}`;
    case "role-assignment":
      return `${plain(redirectRoleName)} → ${plain(row.name)} on ${plain(row.registration ?? "")}`;
  }
}

/** What each `ci.signIn` means, on its row. */
const signInWords = new Map([
  ["wildcard", "Previews sign in through the wildcard line"],
  ["production", "Previews get no redirect URI"],
  ["per-preview", "CI adds each Preview's redirect URI"],
]);

/** What became of the workflow file: written, kept as it was at a no to its diff, or already what azine writes. */
export type WorkflowOutcome = "written" | "kept" | "bumped" | "same";

/** The workflow-not-committed notice's words. `others`: the other files the command changed; azine.json is always named, as the workflow reads it. */
export function workflowNotCommitted(path: string, others: readonly string[]): string {
  return `Next: commit and push ${path} with ${filesNamed([...new Set(["azine.json", ...others])])}.`;
}

/** The tags a CI run gave a value, by name, and which side of the Project has resources on Azure that only its own next deploy puts them on. */
export type TagsLater = { names: readonly string[]; production: boolean; previews: boolean };

function tagsLaterWords({ names, production, previews }: TagsLater): string {
  const tags = `the ${names.length === 1 ? "tag" : "tags"} ${names.map((name) => plain(name)).join(", ")}`;

  if (!production) return `Any Preview already on Azure gets ${tags} on its next deploy.`;

  return previews ? `Production and any Preview already on Azure get ${tags} on their next deploy.` : `Production gets ${tags} on its next deploy.`;
}

/** What the summary of a CI run is made of (`printCiDone`). */
type CiDone = { changed: boolean; workflow: WorkflowOutcome; path: string; notices: { message: string }[]; otherChanges: boolean; tagsLater: TagsLater | null; toCommit: readonly string[]; ofDeploy: boolean };

/**
 * The summary after the writes: CI set up, the file to commit when it was
 * written (or kept as it was), and the role-delay line when the role or an
 * assignment was written. `otherChanges`: a write outside the CI identities
 * and roles (a Previews' registration made or deleted; the env holder),
 * which counts as a change but brings no role delay. `tagsLater`: the tags
 * this run asked for, which the next deploy puts on what is there.
 * `toCommit`: the other files the command changed, named with the workflow;
 * without it only after a deploy, which left them to this summary
 * (`ofDeploy`).
 */
export function printCiDone(io: Io, { changed, workflow, path, notices, otherChanges, tagsLater, toCommit, ofDeploy }: CiDone): void {
  printLines(
    io,
    <Box flexDirection="column">
      <Text> </Text>
      <Line mark="ok">{changed || otherChanges || workflow === "written" || workflow === "bumped" ? "CI is set up." : "CI is set up; nothing to change."}</Line>
      {workflow === "written" ? <Sentence>{workflowNotCommitted(plain(path), toCommit)}</Sentence> : null}
      {workflow !== "written" && ofDeploy ? <Sentence>{`Next: commit and push ${filesNamed(toCommit)}.`}</Sentence> : null}
      {workflow === "kept" ? <Sentence>{`Kept ${plain(path)} as it was: GitHub runs the workflow the repository holds.`}</Sentence> : null}
      {tagsLater === null ? null : <Sentence>{tagsLaterWords(tagsLater)}</Sentence>}
      {changed ? <Sentence>{roleDelayMessage}</Sentence> : null}
      {notices.map((notice) => (
        <Line key={notice.message} mark="notice">
          {plain(notice.message)}
        </Line>
      ))}
    </Box>,
  );
}

/** What a CI run without a terminal says it did (`ciDoneText`). `secrets`: the names of those it saved. */
type CiDoneText = Pick<CiDone, "changed" | "workflow" | "path" | "otherChanges" | "tagsLater" | "toCommit"> & { section: CiSection; secrets: readonly string[]; notices: readonly { kind: string; message: string }[] };

/** The notices that say what comes next: a sentence, where the others warn. */
const sentenceKinds: ReadonlySet<string> = new Set(["role-delay", "workflow-not-committed"]);

/**
 * The summary of a CI run without a terminal, which showed no Plan: the
 * rows it changed in Azure and Entra, the secrets it saved, the workflow,
 * the files to commit and every notice.
 */
export function ciDoneText({ section, changed, workflow, path, otherChanges, tagsLater, toCommit, secrets, notices }: CiDoneText): string {
  const items = section.items.filter((item) => !lastKinds.has(item.kind));
  const rows = section.setup === null ? [] : ciRows(section.setup, { items }, section.branch, section.holder).filter((row) => row.symbol !== "=");
  const width = Math.max(0, ...rows.map((row) => row.label.length)) + 2;
  const written = workflow === "written";
  const nothing = !changed && !otherChanges && !written && toCommit.length === 0;

  const lines = [
    ...rows.map((row) => `${row.symbol} ${row.label.padEnd(width)}${row.text.trimEnd()}${row.reason === undefined ? "" : ` · ${plain(row.reason)}`}`),
    `✓ ${nothing ? "CI is set up; nothing to change." : "CI is set up."}`,
    ...(secrets.length === 0 ? [] : [`  Saved the GitHub ${secrets.length === 1 ? "secret" : "secrets"} ${filesNamed(secrets)}.`]),
    ...(nothing ? [] : [written ? `  Wrote ${plain(path)}.` : `  ${plain(path)} is as it was.`]),
    // With the workflow written, its own notice names every file.
    ...(written || toCommit.length === 0 ? [] : [`  Next: commit and push ${filesNamed(toCommit)}.`]),
    ...(tagsLater === null ? [] : [`  ${tagsLaterWords(tagsLater)}`]),
    ...notices.map((notice) => `${sentenceKinds.has(notice.kind) ? " " : "!"} ${plain(notice.message)}`),
  ];

  return inMargin(`${lines.join("\n")}\n`);
}

/** What a first deploy left for the end, after a CI setup that was refused, failed or was left. */
export function printDeployEnd(io: Io, { commit, keep }: { commit: string; keep: { message: string } | null }): void {
  printLines(
    io,
    <Box flexDirection="column">
      <Sentence>{`Next: commit ${commit}.`}</Sentence>
      {keep === null ? null : <Line mark="notice">{plain(keep.message)}</Line>}
    </Box>,
  );
}

/** After a later deploy's outcome, its CI brought up to date. */
export function printCiUpdated(io: Io): void {
  printLines(
    io,
    <Box flexDirection="column">
      <Text> </Text>
      <Line mark="ok">CI is up to date.</Line>
      <Sentence>The next CI run may wait a few minutes while Azure picks up the change.</Sentence>
    </Box>,
  );
}

/** The diff of the workflow file there and the one azine writes, before the question whether to replace it. */
export function printWorkflowDiff(io: Io, path: string, lines: DiffLine[]): void {
  printLines(
    io,
    <Box flexDirection="column">
      <Text> </Text>
      <Text>{`  ${plain(path)} differs from the one azine writes:`}</Text>
      {lines.map((line, index) => (
        <Text key={index}>
          {"  "}
          {line.kind === "gap" ? <Dim>…</Dim> : line.kind === "same" ? <Dim>{`  ${plain(line.text)}`}</Dim> : <Styled hue={line.kind === "out" ? "red" : "green"}>{`${line.kind === "out" ? "-" : "+"} ${plain(line.text)}`}</Styled>}
        </Text>
      ))}
    </Box>,
  );
}

/** The line a CI run prints as it reads its CI role again while Azure's read lacks `missing`, worded as the grant wait's. */
export function ciRoleWaitLine(role: string, missing: string): string {
  return `Waiting for Azure to show CI's role ${role} with ${missing}…`;
}

/**
 * `logger`, and without --json the line a CI run's wait for its CI role
 * prints once as it starts (`ci.role-waiting`): the check
 * runs before any screen is up, so at a terminal too.
 */
export function withCiRoleWaitLine(invocation: Invocation, logger: Logger): Logger {
  if (invocation.json) return logger;

  return {
    log: (level, event, fields = {}) => {
      logger.log(level, event, fields);

      const said = ciRoleWaitEvent.safeParse({ event, ...fields }).data;

      if (said?.event === "ci.role-waiting") printLines(invocation.io, <Line mark="step">{ciRoleWaitLine(said.role, said.missing)}</Line>);
    },
  };
}
