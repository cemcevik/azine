import { Box, Text } from "ink";

import { ciRoleWaitEvent, ciWorkflowPath, nameOf, plain, redirectRoleName, shortRoleName } from "@azine/engine";

import { bumpReason, bumpText } from "./ci-pin.tsx";

import { Cancelled, Dim, FitRow, holdAboveQuestion, Line, Sentence, Styled, WholeRow, printLines } from "./tui/look.tsx";
import { tick } from "./tui/checklist.tsx";
import { AnswerLine } from "./tui/questions.tsx";

import type { CiBump } from "./ci-pin.tsx";
import type { CiPlan, CiPlanItem, CiSetup, CiStage, HeldWrite, Link, Logger, PlanItem } from "@azine/engine";
import type { Invocation, Io } from "./cli.ts";
import type { DiffLine } from "./text-diff.ts";
import type { ReactNode } from "react";

/** The one history row of a first deploy's GitHub Actions choice: the offer and the GitHub login's OK fold into it, and a no is a `✓` answer like any other, with why after it where there is a why; a yes names the branch whose pushes deploy production, the repository's default branch the workflow trusts, as GitHub gave it. */
export function githubActionsLine(yes: boolean, why?: string, branch?: string): ReactNode {
  return <AnswerLine label="GitHub Actions" value={yes ? "yes" : "no"} note={yes ? `a push to ${branch === undefined ? "the default branch" : plain(branch)} deploys production` : why} />;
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
const grants = "may grant AcrPull, Storage Blob Data Owner, Reader, Repository Reader";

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
export function printCiPlan(io: Io, setup: CiSetup, plan: CiPlan, branch: string, holder: PreviewsHolder, registryWidePush: string | null): void {
  holdAboveQuestion(
    io,
    <Box flexDirection="column">
      <Text> </Text>
      <Text>
        {"  "}
        <Styled bold>Plan</Styled>
      </Text>
      {ciRows(setup, plan, branch, holder).map((row) => (
        <CiRow key={row.id} row={row} width={labelWidth} />
      ))}
      {registryWidePush === null ? null : <WarnedRow>{registryWidePushWords(registryWidePush)}</WarnedRow>}
    </Box>,
  );
}

/**
 * CI's part of a deploy's Plan: what `ci init` sets up
 * after a first deploy, or what a later deploy brings up to date as `ci
 * update` would, and the workflow's version bump the CI-pin question
 * answered. The one place its heading and rows are drawn, for
 * the rows CI's Plan gains later.
 */
export type CiSection = {
  /** `<owner>/<repo>`; null where azine.json names no repository, for a section with the bump alone. */
  repository: string | null;
  previews: boolean;
  /** Null for a section with the bump alone. */
  setup: CiSetup | null;
  items: readonly CiPlanItem[];
  holder: PreviewsHolder;
  /** The branch whose pushes deploy production. */
  branch: string;
  /** In place of rows: what to run where a later deploy doesn't bring CI up to date itself. */
  hint?: string;
  /** The registry the Previews' CI identity gets push and delete on as a whole, by resource ID, accepted by the Project's owner: a line under the rows says so. */
  registryWidePush?: string;
  /** The workflow's version bump, written beside azine.json once the command goes ahead. */
  bump?: CiBump;
};

/** A section of CI's Plan with the workflow's bump alone, under the repository azine.json names, if it names one. */
export function bumpSection(bump: CiBump, ci: Link["ci"]): CiSection {
  return { repository: ci === undefined ? null : `${ci.repository.owner}/${ci.repository.name}`, previews: ci?.previews === "pull-request", setup: null, items: [], holder: { items: [], set: [] }, branch: "", bump };
}

/** Whether CI's section draws a row: its own, or the bump's. */
export function ciSectionHasRows(section: CiSection): boolean {
  return section.items.length > 0 || section.bump !== undefined;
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
      {section.bump === undefined || section.items.some((item) => item.kind === "workflow") ? null : <CiRow row={bumpRow(section.bump)} width={width} />}
      {section.registryWidePush === undefined ? null : <WarnedRow>{registryWidePushWords(section.registryWidePush)}</WarnedRow>}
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
      {row.symbol === "=" ? <Dim>{"= "}</Dim> : <Styled hue={symbolHues[row.symbol]}>{`${row.symbol} `}</Styled>}
      {row.label.padEnd(width)}
    </>
  );

  const reason = row.reason === undefined ? "" : <Dim>{` · ${plain(row.reason)}`}</Dim>;
  const lead = 4 + Math.max(width, row.label.length);

  // A path, a URL or the roles a CI identity may grant are never cut: the row goes on under its column.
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
  const pullRole = plain(shortRoleName(setup.previews?.pull?.role.name ?? "AcrPull"));

  const shown = [
    ...plan.items.filter(
      (item) =>
        // A deleted identity's row covers its trust rule; a brought one that stays shows its rule's `-` row.
        (item.kind !== "trust-rule" || (item.action === "delete" ? identityRow(item.stage) === undefined : identityRow(item.stage)?.action === "keep" && item.action !== "keep")) &&
        // A new Preview identity's row covers its AcrPull, as a Preview deploy's Plan says it.
        (item.kind !== "pull-grant" || (previewIdentityRow?.action === "keep" && item.action !== "keep")) &&
        item.kind !== "workflow" && !signInKinds.has(item.kind),
    ),
    // How Previews sign in, after the assignments.
    ...plan.items.filter((item) => signInKinds.has(item.kind)),
    // The workflow's row last.
    ...plan.items.filter((item) => item.kind === "workflow"),
  ];

  const nameWidth = Math.max(...identities.map((identity) => identity.name.length)) + 2;
  const groupWidth = Math.max(...identities.map((identity) => nameOf(identity.group).length)) + 2;
  const grantName = (item: CiPlanItem) => `${shortRoleName(item.name)} → ${identityOf(item.stage)?.name ?? ""}`;
  const grantWidth = Math.max(0, ...plan.items.filter((item) => item.kind === "ci-grant").map((item) => grantName(item).length)) + 2;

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
        return `${pullRole} → ${plain(item.name).padEnd(nameWidth)} ${registry}`;
      case "ci-grant":
        return `${plain(grantName(item)).padEnd(grantWidth)} ${plain(nameOf(item.scope ?? ""))}`;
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
      case "workflow":
        return plain(item.name);
      case "app-registration":
        return `${plain(item.name)}   ${(item.apps ?? []).map((app) => plain(app)).join(", ")} on Previews${item.production === undefined ? "" : `, ${item.production.map((app) => plain(app)).join(", ")} in production`}`;
    }
  };

  const rowOf = (item: CiPlanItem): ShownRow => ({ id: item.id, symbol: item.symbol, label: labels[item.kind], text: text(item), reason: item.reason, whole: wholeKinds.has(item.kind) });
  const last = (item: CiPlanItem) => item.kind === "workflow";

  // The env holder's rows as Previews turn on, before the workflow's.
  return [...shown.flatMap((item) => (last(item) ? [] : [rowOf(item)])), ...holderRows(holder), ...shown.flatMap((item) => (last(item) ? [rowOf(item)] : []))];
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
  workflow: "Workflow",
  "app-registration": "Registration",
};

/** The rows whose text is never cut: the workflow's path, a redirect URI, the roles the CI role may grant. */
const wholeKinds: ReadonlySet<CiPlanItem["kind"]> = new Set(["workflow", "redirect-uri", "ci-assignment"]);

/** A row of CI's Plan as printed. */
type ShownRow = { id: string; symbol: CiPlanItem["symbol"]; label: string; text: string; reason: string | undefined; /** A path, a URL or a role list in its text: never cut. */ whole?: boolean };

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
    if (item.kind === "holder-environment" && item.action !== "keep") return [{ id: item.id, symbol: item.symbol, label: "Environment", text: `${plain(item.name)}   Consumption only · runs the env holder alone`, reason: undefined }];

    if (item.kind === "env-holder") return [{ id: item.id, symbol: item.symbol === "=" ? "~" : item.symbol, label: "Env holder", text: `${plain(item.name)}   Preview values from production: ${keys}`, reason: undefined }];

    return [];
  });
}

/** The keys Previews get as they turn on: one App's checklist, every key ticked; `named`, the App where the Project has several. */
export async function askPreviewsKeys(io: Io, keys: readonly string[], named: string | null): Promise<string[]> {
  return tick(
    io,
    {
      title: "Which keys do Previews get?",
      subtitle: named === null ? "production's values are copied to them" : `${plain(named)}'s keys; production's values are copied to them`,
      rows: keys.map((key) => ({ key, label: plain(key) })),
      ticked: [...keys],
      confirm: "continue",
      escape: "cancel",
    },
    (ticked) => previewsKeysLine(ticked, named),
    new Cancelled("Cancelled.", "Nothing was changed."),
  );
}

/** The answer's row: the keys Previews get, `none` for none. */
function previewsKeysLine(keys: readonly string[], named: string | null): ReactNode {
  const value = keys.length === 0 ? "none" : keys.join(", ");

  return <AnswerLine label="Preview keys" value={named === null ? value : `${named}: ${value}`} />;
}

const symbolHues = { "+": "green", "~": "yellow", "-": "red" } as const;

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
export type WorkflowOutcome = "written" | "kept" | "same";

/** The workflow-not-committed notice's words. */
export const workflowNotCommitted = (path: string) => `Next: commit and push ${path} with azine.json.`;

/**
 * The summary after the writes: CI set up, the file to commit when it was
 * written (or kept as it was), and the role-delay line when the role or an
 * assignment was written. `otherChanges`: a write outside the CI identities
 * and roles (a Previews' registration made or deleted; the env holder),
 * which counts as a change but brings no role delay.
 */
export function printCiDone(io: Io, changed: boolean, workflow: WorkflowOutcome, path: string, notices: { message: string }[], otherChanges: boolean): void {
  printLines(
    io,
    <Box flexDirection="column">
      <Text> </Text>
      <Line mark="ok">{changed || otherChanges || workflow === "written" ? "CI is set up." : "CI is set up; nothing to change."}</Line>
      {workflow === "written" ? <Sentence>{workflowNotCommitted(plain(path))}</Sentence> : null}
      {workflow === "kept" ? <Sentence>{`Kept ${plain(path)} as it was: GitHub runs the workflow the repository holds.`}</Sentence> : null}
      {changed ? <Sentence>{roleDelayMessage}</Sentence> : null}
      {notices.map((notice) => (
        <Line key={notice.message} mark="notice">
          {plain(notice.message)}
        </Line>
      ))}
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
