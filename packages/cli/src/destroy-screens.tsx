import { useState } from "react";

import { appKinds, isAppResource, isCiRow, nameOf, wholeGroupDelete, wholePreviewGroup } from "@azine/engine";
import { Box, Text, useInput } from "ink";

import { isRole, kindLabel, planLabels, pullDetail, rowLabel, rowLabels, withoutRoles } from "./tui/kinds.ts";
import { duration } from "./tui/time.ts";
import { Cancelled, Dim, editText, emptyField, Fact, FitRow, Hints, holdAboveQuestion, Line, Sentence, Styled, ask, printLines, replacedText, Typed, useCancel } from "./tui/look.tsx";
import { plain } from "@azine/engine";
import { registrationLabel } from "./deploy-screens.tsx";
import { CiSectionLines, grantLabels, grantText } from "./ci-init-screens.tsx";
import { ciWorkflowNext, registrationDestroyReason } from "./deploy-state.ts";
import { linkNoticesIn } from "./link-notices.ts";

import type { CiSection } from "./ci-init-screens.tsx";
import type { Io } from "./cli.ts";
import type { DestroyResult, Step } from "./deploy-state.ts";
import type { Finish, TextField } from "./tui/look.tsx";
import type { ReactNode } from "react";
import type { DestroyItem, DestroyKind, DestroyPlan, GoneResource, RegistrationDestroy } from "@azine/engine";

// What a person sees of `azine destroy`: the Plan with
// `-` for what goes and `=` for what stays and why, the Project's name
// typed to confirm, the same Checklist a deploy has, and a finish block
// listing what was kept.

/** A kind as a Plan row names it: `Container app`, `AcrPull`, `Reader`. */
function kindName(kind: DestroyKind): string {
  return rowLabels[kind];
}

/** What the row says about the resource: its name, the AcrPull's or Reader's identity and resource, where the images are. */
function described(plan: DestroyPlan, item: DestroyItem): string {
  // The AcrPull's or Reader's identity is its own App's, with several Apps.
  // The Preview identity's AcrPull is the Previews', production's is production's.
  const sameApp = (entry: DestroyItem) => entry.kind !== "identity" || (entry.app === item.app && (entry.preview === undefined) === (item.preview === undefined));
  const named = (kind: DestroyKind) => plain(plan.items.find((entry) => entry.kind === kind && sameApp(entry))?.name ?? plan.gone.find((entry) => entry.kind === kind)?.name ?? "");

  if (item.kind === "pull-grant") return pullDetail(item, named("identity"), plain(plan.registry?.name ?? ""));

  if (item.kind === "reader") return `for ${named("identity")} on ${named("environment")}`;

  if (item.kind === "images") return `${item.name} in ${plain(plan.registry?.name ?? "")}`;

  // A CI assignment names its role and identity; the row adds where it is.
  if (item.kind === "ci-assignment") return `${plain(item.name)} on ${plain(nameOf(item.id.split("/providers/Microsoft.Authorization/")[0] ?? ""))}`;

  // The Function Apps' subnet the last Function App leaves.
  if (item.addressRange !== undefined) return `${plain(item.name)} ${item.addressRange}`;

  return plain(item.name);
}

/** The checklist's rows: one per item the destroy changes, in the order it runs them. A group deleted in one request says so; what is in it is done along with it. */
export function destroySteps(plan: DestroyPlan): Step[] {
  const group = wholeGroupDelete(plan.items, `/subscriptions/${plan.subscription}/resourceGroups/${plan.resourceGroup}`);
  // The Preview group azine made reads as the Project's own does.
  const previews = wholePreviewGroup(plan.items);
  const rows = plan.items.filter((item) => item.action !== "keep");

  const resources = rows.map((item): Step => {
    const verb = item.action === "delete" ? "delete" : "hand over";
    const to = item.action === "hand-over" && item.handTo !== undefined ? ` to ${plain(item.handTo.app ?? `Project ${item.handTo.projectId}`)}` : "";
    const what = item === group || item === previews ? `${plain(item.name)} and everything in it, in one request` : `${described(plan, item)}${item.purge === undefined ? "" : ` from inside ${plain(nameOf(item.purge.environment))}`}`;

    return { id: item.id, label: rowLabel(item), detail: `${verb} ${what}${to}`, slow: false, tail: false };
  });

  // The registrations in the order the destroy runs them: redirect URIs off first, while the Apps
  // that name them are there; a registration azine made deleted last. One the login doesn't own has no step, nothing being written to it.
  const logins = (action: RegistrationDestroy["action"]) =>
    (plan.registrations ?? []).filter((row) => row.notOwned !== true && row.action === action).map((row): Step => ({ id: row.id, label: registrationLabel, detail: registrationStepDetail(row), slow: false, tail: false }));

  // The Previews' sign-in grant first, while the CI identity that holds it is there.
  const grants = (plan.signInGrants ?? []).map((row): Step => ({ id: row.id, label: grantLabels[row.kind], detail: `remove ${grantText(row)}`, slow: false, tail: false }));

  return [...grants, ...logins("update"), ...resources, ...logins("delete")].map((step, index, steps) => {
    const before = steps[index - 1];

    return before === undefined ? step : { ...step, waitsFor: before.label };
  });
}

/** A registration's checklist row: `delete azine-shop`, `remove login for web from azine-shop`, or `remove azine's redirect URIs from platform-web`. */
function registrationStepDetail(row: RegistrationDestroy): string {
  if (row.action === "delete") return `delete ${plain(row.name)}`;

  return row.madeByAzine ? `remove login for ${row.remove.map(plain).join(", ")} from ${plain(row.name)}` : `remove azine's redirect URIs from ${plain(row.name)}`;
}

/** A Preview row's note column: the branch a Preview's App is of, or why the Preview group is kept. */
function previewNote(item: DestroyItem): string | undefined {
  if (item.preview === undefined) return undefined;

  if (item.kind === "container-app" && item.preview.branch !== undefined) return `Preview of ${item.preview.branch}`;

  if (item.kind === "resource-group" && item.action === "keep") return item.reason === "borrowed" ? "borrowed · kept, with nothing of azine's in it" : item.reason;

  return undefined;
}

/** How a Plan row says a private registry's images go: from inside the Environment, by the Job. */
function purgeNote(item: DestroyItem): string | undefined {
  return item.purge === undefined ? undefined : `deleted from inside ${nameOf(item.purge.environment)} by the Job ${nameOf(item.purge.job)}`;
}

/** The finish block's purge line: what the Job deleted, or that its execution failed (the images then listed as kept). */
function purgedLine(purge: NonNullable<DestroyResult["purge"]>): string | null {
  if (purge.status !== "succeeded") return null;

  return `${purge.repositories.join(", ")} from ${plain(purge.registry)} · Job execution ${plain(purge.execution ?? purge.job)}`;
}

/** The finish block's images line: the repositories deleted in the registry, or that none were left. */
function imagesLine(images: NonNullable<DestroyResult["images"]>): string {
  return images.repositories.length === 0 ? `none left in ${plain(images.registry)}` : `${images.repositories.join(", ")} deleted in ${plain(images.registry)}`;
}

function goneNames(gone: GoneResource[]): string {
  return gone.map((entry) => `${kindName(entry.kind)} ${plain(entry.name)}`).join(", ");
}

/** The destroy Plan as a person reads it, before the question, styled as a deploy's: `-` in red for what goes, `=` dim for what stays, and why. `destroy --app`'s shows the workflow's bump the CI-pin question answered as its CI section. */
export function printDestroyPlan(io: Io, plan: DestroyPlan, removed: Removed | null = null, ci?: CiSection): void {
  io.hiding?.learnPlan(plan);

  if (removed !== null) {
    printAppPlan(io, plan, removed, ci);

    return;
  }

  // CI's rows first, as they are applied; then the Previews' above production's, their AcrPull shown; production's roles stay hidden.
  const ciRows = plan.items.filter(isCiRow);
  const previewRows = plan.items.filter((item) => item.preview !== undefined);
  const shown = [...ciRows, ...previewRows, ...withoutRoles(plan.items.filter((item) => item.preview === undefined && !isCiRow(item)))];
  const gone = plan.gone.filter((entry) => !isRole(entry));
  const logins = plan.registrations ?? [];
  const label = (item: DestroyItem) => (item.preview !== undefined && item.kind === "identity" ? planLabels.identity : rowLabel(item));
  const grants = plan.signInGrants ?? [];
  const width = Math.max(14, ...shown.map((item) => label(item).length), ...(logins.length === 0 ? [] : [registrationLabel.length])) + 2;
  const previews = new Set(previewRows.flatMap((item) => (item.kind === "container-app" && item.symbol === "-" && item.preview?.name !== undefined ? [item.preview.name] : []))).size;
  const noted = previewRows.filter((item) => previewNote(item) !== undefined);
  const nameWidth = Math.max(0, ...noted.map((item) => described(plan, item).length)) + 3;

  holdAboveQuestion(
    io,
    <Box flexDirection="column">
      <Text> </Text>
      <FitRow>
        {"  "}
        <Styled bold>Plan</Styled>
        <Dim>{`  destroy ${plain(plan.app)} → `}</Dim>
        <Styled hue="blue" bold>
          production
        </Styled>
        {previews === 0 ? "" : <Dim>{` and ${previews} ${previews === 1 ? "Preview" : "Previews"}`}</Dim>}
      </FitRow>
      {plan.items.length === 0 && logins.length === 0 && grants.length === 0 ? (
        <Sentence>
          <Dim>{plan.deleting === undefined ? "= nothing left in Azure to delete" : `= ${plain(plan.deleting.name)} is still being deleted by Azure, with everything in it; azine status shows when it's gone`}</Dim>
        </Sentence>
      ) : null}
      {shown.map((item) => (
        <FitRow key={item.id} lead={4 + width}>
          {"  "}
          {item.symbol === "-" ? <Styled hue="red">{"- "}</Styled> : <Dim>{"= "}</Dim>}
          {label(item).padEnd(width)}
          {previewNote(item) === undefined ? described(plan, item) : described(plan, item).padEnd(nameWidth)}
          {previewNote(item) === undefined ? "" : <Dim>{plain(previewNote(item) ?? "")}</Dim>}
          {item.reason === undefined || previewNote(item) !== undefined ? "" : <Dim>{` · ${plain(item.reason)}`}</Dim>}
          {purgeNote(item) === undefined ? "" : <Dim>{` · ${plain(purgeNote(item) ?? "")}`}</Dim>}
        </FitRow>
      ))}
      {grants.map((row) => (
        <FitRow key={row.id} lead={4 + width}>
          {"  "}
          <Styled hue="red">{"- "}</Styled>
          {grantLabels[row.kind].padEnd(width)}
          {grantText(row)}
        </FitRow>
      ))}
      {logins.map((row) => (
        <RegistrationDestroyRow key={row.id} row={row} width={width} />
      ))}
      {gone.length === 0 ? null : (
        <FitRow>
          {"  "}
          <Dim>{`already gone: ${goneNames(gone)}`}</Dim>
        </FitRow>
      )}
      <Text> </Text>
    </Box>,
  );
}

/** A login's row in a destroy's Plan: `- Entra registration  azine-shop  made by azine`, or `~ … − login for web`. */
function RegistrationDestroyRow({ row, width }: { row: RegistrationDestroy; width: number }) {
  // One the login doesn't own any more, or Graph won't let it read: a notice in the row's place, nothing written to it.
  if (row.notOwned === true) {
    return (
      <Sentence>
        <Styled hue="yellow">{`! ${plain(row.name)} ${registrationDestroyReason(row)}`}</Styled>
      </Sentence>
    );
  }

  return (
    <FitRow lead={4 + width}>
      {"  "}
      {row.symbol === "-" ? <Styled hue="red">{"- "}</Styled> : <Styled hue="yellow">{"~ "}</Styled>}
      {registrationLabel.padEnd(width)}
      {`${plain(row.name)}  `}
      {registrationDestroyReason(row)}
    </FitRow>
  );
}

/** The App `destroy --app` removes: its name, its folder as azine.json has it, and whether it is the Project's last. */
export type Removed = { app: string; path: string; last: boolean };

/** The label column of `destroy --app`'s Plan: a deploy Plan's labels and width. */
const appPlanLabels: Partial<Record<DestroyKind, string>> = { "container-app": "Container app", job: "Container apps job", identity: "Managed identity", "pull-grant": "AcrPull", reader: "Reader", images: "Images" };

/** The order the Plan shows an App's rows in: its own kinds as its Target lists them (the identity before its AcrPull), then its images. */
function appPlanOrder(): DestroyKind[] {
  return [...appKinds(), "images"];
}

/** Kept resources on one line, as the Plan's Kept rows name them: an App by its name, anything else by its kind and name. */
function keptNames(kept: { kind: string; name: string }[]): string {
  return kept.map((entry) => (isAppResource(entry.kind) ? plain(entry.name) : `${kindLabel(entry.kind)} ${plain(entry.name)}`)).join(", ");
}

/**
 * The kept rows of `destroy --app`'s Plan, grouped by reason: the other
 * Apps go with the shared resources' reason (one Kept line); a
 * resource kept for another reason (borrowed, another Project's) gets a
 * line of its own.
 */
function keptGroups(items: DestroyItem[]): { names: string; reason: string }[] {
  const kept = items.filter((item) => item.action === "keep");
  const shared = kept.filter((item) => !isAppResource(item.kind));
  const lead = shared[0]?.reason ?? kept[0]?.reason ?? "";
  const groups = new Map<string, DestroyItem[]>();

  for (const item of kept) {
    const reason = isAppResource(item.kind) ? lead : (item.reason ?? "");

    groups.set(reason, [...(groups.get(reason) ?? []), item]);
  }

  return [...groups].map(([reason, entries]) => ({ names: keptNames(entries), reason }));
}

/** `destroy --app`'s Plan: the App's rows, AcrPull and Reader included, its images, then what is kept and why; the last App says what removes the rest. */
function printAppPlan(io: Io, plan: DestroyPlan, removed: Removed, ci: CiSection | undefined): void {
  const order = appPlanOrder();
  const own = plan.items.filter((item) => item.action !== "keep").toSorted((one, other) => order.indexOf(one.kind) - order.indexOf(other.kind));
  const width = Math.max(...Object.values(appPlanLabels).map((label) => label.length), "Container registry".length) + 2;
  const gone = plan.gone.filter((entry) => !isRole(entry));

  holdAboveQuestion(
    io,
    <Box flexDirection="column">
      <Text> </Text>
      <FitRow>
        {"  "}
        <Styled bold>Plan</Styled>
        <Dim>{`  remove ${plain(removed.app)} from `}</Dim>
        <Styled hue="blue" bold>
          production
        </Styled>
      </FitRow>
      {own.length === 0 && (plan.registrations ?? []).length === 0 ? (
        <FitRow>
          {"  "}
          <Dim>{`= nothing of ${plain(removed.app)} left in Azure to delete`}</Dim>
        </FitRow>
      ) : null}
      {own.map((item) => (
        <FitRow key={item.id} lead={4 + width}>
          {"  "}
          <Styled hue="red">{"- "}</Styled>
          {(item.kind === "pull-grant" ? rowLabel(item) : (appPlanLabels[item.kind] ?? kindName(item.kind))).padEnd(width)}
          {described(plan, item)}
          {purgeNote(item) === undefined ? "" : <Dim>{` · ${plain(purgeNote(item) ?? "")}`}</Dim>}
        </FitRow>
      ))}
      {(plan.registrations ?? []).map((row) => (
        <RegistrationDestroyRow key={row.id} row={row} width={width} />
      ))}
      {keptGroups(plan.items).map((group, index) => (
        <FitRow key={group.reason} lead={4 + width}>
          {"  "}
          <Dim>{"= "}</Dim>
          {(index === 0 ? "Kept" : "").padEnd(width)}
          {group.names}
          <Dim>{`  ${plain(group.reason)}`}</Dim>
        </FitRow>
      ))}
      {gone.length === 0 ? null : (
        <FitRow>
          {"  "}
          <Dim>{`already gone: ${goneNames(gone)}`}</Dim>
        </FitRow>
      )}
      {removed.last ? (
        <Sentence>
          <Dim>{`${plain(removed.app)} is this Project's last App; azine destroy removes it and the shared resources`}</Dim>
        </Sentence>
      ) : null}
      {ci === undefined ? null : <CiSectionLines section={ci} width={width} />}
    </Box>,
  );
}

/** The question that confirms a destroy: a whole one by the Project's name, `destroy --app` by the App's. */
function ConfirmName({ name, what, finish }: { name: string; what: "project" | "app"; finish: Finish<string> }) {
  const [field, setField] = useState<TextField>(emptyField);
  const [refused, setRefused] = useState<string | null>(null);
  const [answered, setAnswered] = useState(false);
  const label = what === "app" ? `Remove ${name}?` : `Type ${name} to destroy it:`;

  useCancel(finish.cancel);

  useInput((input, key) => {
    if (answered) return;

    if (key.return) {
      const typed = field.text.trim();

      if (typed === name) {
        setAnswered(true);
        finish.done(name);
      } else if (typed !== "") {
        setRefused(typed);
        setField(replacedText(field, ""));
      }

      return;
    }

    setField((current) => editText(current, input, key) ?? current);
  });

  if (answered) {
    return (
      <Line mark="ok">
        <Dim>{what === "app" ? `${label}  ` : `${label} `}</Dim>
        {name}
      </Line>
    );
  }

  if (what === "app") {
    return (
      <Box flexDirection="column">
        <Line mark="ask">
          <Styled bold>{label}</Styled>
          <Dim>{`  type ${name} to confirm`}</Dim>
        </Line>
        <Text>
          {"    › "}
          <Typed field={field} />
        </Text>
        {refused === null ? null : <Hints>{`✗ ${plain(refused)} isn't ${name}; type the App's name as it is, or ctrl+c to keep everything`}</Hints>}
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{`${label} `}</Styled>
        <Typed field={field} />
      </Line>
      {refused === null ? <Hints>ctrl+c keeps everything</Hints> : <Hints>{`✗ ${plain(refused)} isn't ${name}; type the Project's name as it is, or ctrl+c to keep everything`}</Hints>}
    </Box>
  );
}

/** The Project's name typed to confirm the destroy; ctrl+c is `✗ Aborted. Nothing was deleted.` */
export async function askConfirmName(io: Io, name: string, what: "project" | "app"): Promise<void> {
  await ask<string>(io, (finish) => <ConfirmName name={name} what={what} finish={finish} />).catch((error: Error) => Promise.reject(error instanceof Cancelled ? nothingDeleted() : error));
}

function nothingDeleted(): Cancelled {
  return new Cancelled("Aborted.", "Nothing was deleted.");
}

/**
 * The finish at a terminal, styled as a deploy's: a green ✓ and the title
 * in bold, the labels dim, each kept resource with its reason dim; the same
 * facts as `describeDestroyed`, but for the role assignments already gone,
 * which are rights, not resources, and left out as in the Plan.
 */
export function printDestroyed(io: Io, result: DestroyResult, finish: { elapsedMs: number; log: string; removed?: Removed | null }): void {
  const removed = finish.removed ?? null;
  // The role assignments (AcrPull, Reader) are rights, not resources: left out, as in the Plan.
  const gone = result.gone.filter((entry) => !isRole(entry));

  // Cut to the terminal; `whole`, a command or a path, goes on under its column.
  const fact = (label: string, value: ReactNode, key: string, whole = false) => (
    <Fact key={key} label={label} width={10} whole={whole}>
      {value}
    </Fact>
  );

  printLines(
    io,
    <Box flexDirection="column">
      <Text> </Text>
      <Line mark="ok">
        <Styled bold>{doneTitle(result, removed)}</Styled>
        {result.plan.length === 0 ? "" : <Dim>{` in ${duration(finish.elapsedMs)}`}</Dim>}
      </Line>
      {removed !== null && result.kept.length > 0 ? fact("Kept", keptNames(result.kept), "kept") : null}
      {removed !== null ? null : result.kept.map((entry, index) =>
        fact(
          index === 0 ? "Kept" : "",
          <>
            {`${plain(entry.name)} `}
            <Dim>{`(${kindLabel(entry.kind)}) · ${plain(entry.reason)}`}</Dim>
          </>,
          entry.id,
        ),
      )}
      {gone.length === 0 ? null : fact("Gone", <Dim>{gone.map((entry) => `${kindLabel(entry.kind)} ${plain(entry.name)}`).join(", ")}</Dim>, "gone")}
      {result.deleting === undefined
        ? null
        : fact(
            "Deleting",
            <>
              {`${plain(result.deleting.name)} `}
              <Dim>· Azure finishes it without this machine; azine status shows when it's gone</Dim>
            </>,
            "deleting",
            true,
          )}
      {result.images === null
        ? null
        : fact("Images", imagesLine(result.images), "images")}
      {result.purge === null ? null : purgedLine(result.purge) === null ? null : fact("Purged", purgedLine(result.purge), "purge")}
      {fact("Next", <Dim>{nextLine(removed)}</Dim>, "next", true)}
      {workflowLeft(result) ? fact("", <Dim>{ciWorkflowNext}</Dim>, "workflow", true) : null}
      {fact("Log", finish.log, "log", true)}
      {linkNoticesIn(result.notices ?? []).map((notice) => (
        <Line key={notice.kind} mark="notice">
          {notice.message}
        </Line>
      ))}
      <Text> </Text>
    </Box>,
  );
}

/** The headline of a destroy that planned nothing: the group still being deleted by Azure, or nothing left at all; null when it planned something. */
function emptyTitle(result: DestroyResult): string | null {
  if (result.plan.length > 0) return null;

  return result.deleting === undefined ? `Nothing left to destroy for ${plain(result.app)}` : `${plain(result.app)} is already being deleted`;
}

/** The finish's headline: `Destroyed <Project>`, or `Removed <app> from production` for `destroy --app`. */
function doneTitle(result: DestroyResult, removed: Removed | null): string {
  if (removed !== null) return `Removed ${plain(removed.app)} from production`;

  return emptyTitle(result) ?? `Destroyed ${plain(result.app)}`;
}

/** Whether the destroy removed CI's setup, so the finish says to delete the workflow file. */
function workflowLeft(result: DestroyResult): boolean {
  return (result.notices ?? []).some((notice) => notice.kind === "ci-workflow-left");
}

/** The finish's Next line: a whole destroy leaves azine.json as it is; `destroy --app` takes the App out of it (the last App's keeps the Project). */
function nextLine(removed: Removed | null): string {
  if (removed === null) return "azine.json is untouched: azine deploy recreates everything, after the usual confirmation";

  const again = `azine.json no longer lists ${plain(removed.app)}; azine deploy ${plain(removed.path)} would deploy it again`;

  return removed.last ? `${again}, and azine destroy removes the shared resources` : again;
}

/**
 * The finish: what was destroyed, what was kept and why, what was already
 * gone, the images wiped, that azine.json is untouched and the next deploy
 * recreates everything, and the log.
 */
export function describeDestroyed(result: DestroyResult, finish: { elapsedMs: number | null; log: string; removed?: Removed | null }): string {
  const removed = finish.removed ?? null;
  const empty = emptyTitle(result);
  const title = empty !== null && removed === null ? `  ✓ ${empty}` : `  ✓ ${doneTitle(result, removed)}${finish.elapsedMs === null ? "" : ` in ${duration(finish.elapsedMs)}`}`;
  const fact = (label: string, value: string, index = 0) => `    ${(index === 0 ? label : "").padEnd(10)}${value}`;

  const lines = [
    title,
    ...(removed === null
      ? result.kept.map((entry, index) => fact("Kept", `${plain(entry.name)} (${kindLabel(entry.kind)}) · ${plain(entry.reason)}`, index))
      : result.kept.length === 0
        ? []
        : [fact("Kept", keptNames(result.kept))]),
    ...(result.gone.length === 0 ? [] : [fact("Gone", `already gone: ${result.gone.map((entry) => (entry.kind === "pull-grant" ? plain(entry.name) : `${kindLabel(entry.kind)} ${plain(entry.name)}`)).join(", ")}`)]),
    ...(result.deleting === undefined ? [] : [fact("Deleting", `${plain(result.deleting.name)} · Azure finishes it without this machine; azine status shows when it's gone`)]),
    ...(result.images === null ? [] : [fact("Images", imagesLine(result.images))]),
    ...(result.purge === null ? [] : [purgedLine(result.purge)].flatMap((line) => (line === null ? [] : [fact("Purged", line)]))),
    fact("Next", nextLine(removed)),
    ...(workflowLeft(result) ? [fact("Next", ciWorkflowNext, 1)] : []),
    fact("Log", finish.log),
    ...linkNoticesIn(result.notices ?? []).map((notice) => `  ! ${notice.message}`),
    "",
  ];

  return `${lines.join("\n")}\n`;
}
