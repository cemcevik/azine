import { printJson } from "./json-print.ts";
import { ArmClient, AzineError, destroyChangesAzure, graphClient, nameOf, plain, plural, planPreviewLogins, planPreviewRemove, previewHosts, previewStage, projectOf, removedCounts, withPreviewLogins, registrationOwner, previewPlace, linkedPreviewGroup, namingOf } from "@azine/engine";
import { Box, Text } from "ink";

import { previewRemovalLogins } from "./preview-access.tsx";
import { commandHelp } from "./help.ts";
import { commands } from "./commands.ts";
import { DeployLog } from "./deploy-log.ts";
import { destroySummary, inProgress, lastStopped, runningDeploy } from "./deploy-state.ts";
import { RegistryClient } from "./build/registry.ts";
import { armDeps } from "./deps.ts";
import { checkCiRightsFor } from "./ci-run.ts";
import { destroySteps } from "./destroy-screens.tsx";
import { stringValue } from "./flag-values.ts";
import { namedOrCurrentBranch, noBranchReason } from "./git.ts";
import { readLink } from "./link.ts";
import { loginForSubscription } from "./login/project.ts";
import { envCommandInProgress, envCommandRunning } from "./project-lock.ts";
import { printContinuing, runInDriver } from "./run-in-driver.ts";
import { PrComment } from "./pr-comment.ts";
import type { PrCommentFailed } from "./pr-comment.ts";
import { confirmNoByDefault } from "./tui/questions.tsx";
import { duration } from "./tui/time.ts";
import { Cancelled, Dim, Line, Styled, inMargin, printLines } from "./tui/look.tsx";

import type { Invocation, Io } from "./cli.ts";
import type { Continues, DestroyResult } from "./deploy-state.ts";
import type { DestroyHandover } from "./driver.ts";
import type { Login } from "./login/logins.ts";
import type { FinishContext } from "./run-in-driver.ts";
import type { DestroyItem, DestroyPlan, Leftovers, Link, PreviewStage, RegistrationNaming } from "@azine/engine";

// `azine preview rm [--branch <name>]`: the branch's Preview goes, its Apps
// and their images, read and deleted only in the Preview group and the
// registry. The current branch's is asked about at a terminal, `(y/N)`;
// `--branch` names one without git and without a question, for CI's
// clean-up of a closed pull request whose branch may be gone.

/** What `preview rm --json` prints when the branch has no Preview: a success, with notice `preview-not-found`. */
type NotFoundOutput = { stage: PreviewStage; plan: []; notices: ({ kind: "preview-not-found"; message: string } | PrCommentFailed)[] };

/** `azine preview`: its help; with --json, which can't print help, INVALID_ARGUMENTS naming a subcommand. */
export async function preview(invocation: Invocation): Promise<void> {
  if (invocation.json) throw new AzineError("INVALID_ARGUMENTS", "azine preview needs a subcommand: ls, rm or prune", { hint: "run azine preview ls --json, azine preview rm --json --yes, azine preview rm --branch <name> --json, or azine preview prune --json --yes" });

  invocation.io.stdout(commandHelp(commands.preview));
}

/** `azine preview rm`: removes the branch's Preview, once confirmed. */
export async function previewRm(invocation: Invocation): Promise<number | void> {
  const { io, values } = invocation;
  const link = await readLink(io.cwd, io);

  if (link === null) throw new AzineError("NOT_LINKED", "No azine.json in this folder: azine preview rm removes a Preview of the Project a folder is linked to");

  const named = stringValue(values, "branch");
  const branch = await namedOrCurrentBranch(named, io.cwd, io.env);

  if ("reason" in branch) {
    const why = noBranchReason(branch.reason);

    throw new AzineError("PREVIEW_NEEDS_BRANCH", `${why}, so azine can't tell which Preview to remove`, { hint: "run azine preview rm --branch <name> to name the branch", details: { reason: branch.reason } });
  }

  const stage = await previewStage(link.projectId, branch.branch);
  const app = stage.name;

  // One deploy or destroy of a Project at a time on this machine, checked before anything else.
  const running = await runningDeploy(io, link.projectId);

  if (running !== null) throw inProgress(running, "destroy");

  const holder = await envCommandRunning(io, link.projectId);

  if (holder !== null) throw envCommandInProgress(holder, "preview rm", app);

  const continues = await lastStopped(io, link.projectId, "destroy");

  printContinuing(invocation, "destroy", continues);

  const login = await loginForSubscription(invocation, projectOf(link), link.stages.production.subscription);
  const place = previewPlace(link, (await linkedPreviewGroup(new ArmClient(armDeps(invocation, login.credential), invocation.cloud), link)).name);

  // A closed pull request's run checks CI's rights before anything is read for the removal.
  await checkCiRightsFor(invocation, login, link, place, stage.kind);

  const log = new DeployLog(invocation);
  const { plan, others } = await planRemoval(invocation, link, stage, login, log);
  // In a `closed` run, the pull request's comment: its Apps 🗑️ once the Preview is gone.
  const comment = await PrComment.forPullRequest(invocation, stage.branch);

  // Nothing of the branch's in Azure: a success, so CI can call it on every closed pull request.
  if (!destroyChangesAzure(plan)) {
    const message = `${stage.branch} has no Preview; nothing to remove`;
    const found: NotFoundOutput = { stage, plan: [], notices: [{ kind: "preview-not-found", message }] };
    const output = comment === null ? found : await comment.removed(found);

    if (invocation.json) printJson(io, "preview rm", output);
    else io.stdout(inMargin([`✓ ${message}`, ...output.notices.slice(1).map((notice) => `! ${notice.message}`)].join("\n") + "\n"));

    return;
  }

  // `--branch` and `--yes` don't ask; the current branch's is asked about at a terminal, and needs --yes without one.
  const given = named !== undefined && named !== "";
  const confirmed = given || values.yes === true;

  if (invocation.interactive) {
    printPreviewPlan(io, plan, place.resourceGroup, others, namingOf(link));

    if (!confirmed) await confirmNoByDefault(io, `Remove the Preview of ${plain(stage.branch)}?`, new Cancelled("Aborted.", "Nothing was deleted."));
  } else if (!confirmed) {
    throw new AzineError("CONFIRM_REQUIRED", `azine preview rm deletes the Preview of ${stage.branch}; it goes ahead only with --yes`, {
      hint: commands["preview rm"].errors.CONFIRM_REQUIRED,
      details: { stage, plan: destroySummary(plan) },
    });
  }

  try {
    await runRemoval(invocation, {
      projectId: link.projectId,
      plan,
      log,
      login,
      continues,
      finishAtTerminal: (result, elapsedMs, finish) => printRemovalFinish(io, [`Removed the Preview of ${plain(stage.branch)}`, ` in ${duration(elapsedMs)}`], removedFacts(result, finish.log)),
      finishOffTerminal: async (result, finish) => {
        const shown = comment === null ? result : await comment.removed(result);

        if (invocation.json) printJson(io, "preview rm", shown);
        else io.stdout(removalFinishText(`Removed the Preview of ${plain(stage.branch)}`, removedFacts(shown, finish.log)));
      },
    });
  } catch (error) {
    if (comment !== null) {
      await comment.removed({}, true);

      // The error is what the run prints; a comment GitHub refused is said beside it.
      if (comment.failed !== null) io.stderr(`! ${comment.failed.message}\n`);
    }

    throw error;
  }
}

/**
 * Reads what the Preview of `stage` has and returns its removal's Plan
 * and the Project's other Previews: in the Preview group and the registry
 * alone, each request in `log`. `preview rm` and `preview prune` share it.
 */
export async function planRemoval(invocation: Invocation, link: Link, stage: PreviewStage, login: Login, log: DeployLog, leftovers?: Leftovers): Promise<{ plan: DestroyPlan; others: string[] }> {
  const arm = new ArmClient({ ...armDeps(invocation, login.credential), logger: log.logger }, invocation.cloud);
  const place = previewPlace(link, (await linkedPreviewGroup(arm, link)).name);

  const removal = await planPreviewRemove(
    arm,
    namingOf(link),
    stage,
    {
      subscription: place.subscription,
      resourceGroup: place.resourceGroup,
      productionGroup: link.stages.production.resourceGroup,
      region: place.region,
      environment: place.environment,
      registry: place.registry,
      tags: link.tags,
    },
    (registry, prefix) => new RegistryClient(registry.loginServer, invocation.cloud, login.credential, invocation.io.fetch, "destroy").taggedUnder(prefix),
  );

  // Its Apps' callbacks come off the registrations they sign in with; with `leftovers`, also those whose Preview is gone.
  const graph = graphClient({ ...armDeps(invocation, login.credential), logger: log.logger }, invocation.cloud);
  // As the Preview signed in: `ci.previewAccess` for an App public in production, the Previews' own registration as one brought.
  const side = previewRemovalLogins(link);
  const logins = await planPreviewLogins(graph, { projectId: link.projectId, brought: side.brought, signIn: link.ci?.signIn }, side.apps, await previewHosts(arm, removal.plan), leftovers);

  return { plan: withPreviewLogins(removal.plan, logins), others: removal.others };
}

/** A planned removal handed to the driver, and how its end is told. */
export type Removal = {
  projectId: string;
  plan: DestroyPlan;
  log: DeployLog;
  login: Login;
  continues: Continues | null;
  finishAtTerminal: (result: DestroyResult, elapsedMs: number, finish: FinishContext) => void;
  finishOffTerminal: (result: DestroyResult, finish: FinishContext) => void | Promise<void>;
};

/**
 * Runs a Preview's removal in the background driver as a destroy of its
 * Stage, once no deploy of the Project started meanwhile (nothing is
 * deleted then), and follows it to its end.
 */
export async function runRemoval(invocation: Invocation, removal: Removal): Promise<void> {
  const { plan, continues } = removal;
  const started = await runningDeploy(invocation.io, removal.projectId);

  if (started !== null) throw inProgress(started, "destroy");

  // What the removal's Plan removes, for the command's event, however it ends.
  invocation.io.telemetry?.({ kind: "resources", change: "removed", counts: removedCounts(plan) });

  await runInDriver(invocation, {
    operation: "destroy",
    succeeded: (ending) => (ending.kind === "destroyed" ? ending.result : null),
    projectId: removal.projectId,
    app: plan.app,
    stage: plan.stage,
    log: removal.log,
    steps: destroySteps(plan),
    continues,
    login: removal.login,
    handover: (deployId, handedLogin) => {
      const handover: DestroyHandover = { operation: "destroy", deployId, cloud: stringValue(invocation.values, "cloud") ?? null, plan, login: handedLogin };

      if (continues !== null) handover.continues = continues;

      return handover;
    },
    plan: destroySummary(plan),
    slow: null,
    finishAtTerminal: removal.finishAtTerminal,
    finishOffTerminal: removal.finishOffTerminal,
  });
}

/** A Plan row's label column. */
const labelWidth = 16;

const labels: Partial<Record<DestroyItem["kind"], string>> = { "container-app": "Container app", images: "Images", "env-values": "Env values" };

/** The Plan: each App and the images going, then what stays: production, the other Previews, the Preview group. */
function printPreviewPlan(io: Io, plan: DestroyPlan, group: string, others: string[], project: RegistrationNaming): void {
  const branch = plan.stage.kind === "preview" ? plan.stage.branch : plan.app;
  const uris = redirectUriRows(plan, project);

  const firstAfter = plan.items.findIndex((item) => item.kind !== "container-app" && item.kind !== "function-app" && item.kind !== "images");
  const before = firstAfter === -1 ? plan.items : plan.items.slice(0, firstAfter);
  const after = firstAfter === -1 ? [] : plan.items.slice(firstAfter);

  const itemRow = (item: DestroyItem) => (
    <Text key={item.id}>
      {"  "}
      {item.symbol === "-" ? <Styled hue="red">{"- "}</Styled> : <Dim>{"= "}</Dim>}
      {(labels[item.kind] ?? item.kind).padEnd(labelWidth)}
      {rowText(plan, item)}
      {item.reason === undefined ? "" : <Dim>{` · ${plain(item.reason)}`}</Dim>}
      {item.purge === undefined ? "" : <Dim>{` · deleted from inside ${plain(nameOf(item.purge.environment))} by the Job ${plain(nameOf(item.purge.job))}`}</Dim>}
    </Text>
  );

  printLines(
    io,
    <Box flexDirection="column">
      <Text> </Text>
      <Text>
        {"  "}
        <Styled bold>Plan</Styled>
        <Dim>{`  remove the Preview of ${plain(branch)}`}</Dim>
      </Text>
      {before.map(itemRow)}
      {uris.map((row) => (
        <Text key={row.uri}>
          {"  "}
          {row.kept ? <Dim>{"= "}</Dim> : <Styled hue="red">{"- "}</Styled>}
          {"Redirect URI".padEnd(labelWidth)}
          {`${plain(row.label)} on ${plain(row.registration)}`}
          {row.note === null ? "" : <Dim>{` · ${row.note}`}</Dim>}
        </Text>
      ))}
      {after.map(itemRow)}
      <Text>
        {"  "}
        <Dim>{`= ${"Kept".padEnd(labelWidth)}${keptLine(others, group)}`}</Dim>
      </Text>
      <Text> </Text>
    </Box>,
  );
}

/** A row's text: the App's name, or the images as `web, api for fix-login in shopacr`. */
function rowText(plan: DestroyPlan, item: DestroyItem): string {
  if (item.kind !== "images") return plain(item.name);

  const branch = plan.stage.kind === "preview" ? plan.stage.branch : plan.app;

  return `${(plan.apps ?? []).map(plain).join(", ")} for ${plain(branch)} in ${plain(plan.registry?.name ?? "")}`.replace(/^ for /, "");
}

/**
 * The Plan's redirect URI rows:
 * `- Redirect URI    web-fix-login-a1b2 on shop's app registration`, one
 * per callback the removal takes off (a Preview's gone before it marked
 * so), and `=` for one it keeps, the login having no right to change it.
 */
function redirectUriRows(plan: DestroyPlan, project: RegistrationNaming): { uri: string; label: string; registration: string; kept: boolean; note: string | null }[] {
  const removed = (plan.registrations ?? []).flatMap((row) =>
    row.keepIfRefused === true ? row.redirectUris.map((uri) => ({ uri, label: callbackLabel(uri), registration: registrationWords(row.name, row.madeByAzine, project), kept: false, note: row.gone?.includes(uri) === true ? "its Preview is gone" : null })) : [],
  );

  const kept = (plan.redirectUrisKept ?? []).map((entry) => ({ uri: entry.uri, label: callbackLabel(entry.uri), registration: entry.registration, kept: true, note: "kept: this login may not change it" }));

  return [...removed, ...kept];
}

/** A callback's App, its host's first label: `web-fix-login-a1b2`. */
export function callbackLabel(uri: string): string {
  return /^https:\/\/([^./]+)/.exec(uri)?.[1] ?? uri;
}

/** A registration as the screens name it: `shop's app registration` for the Project's azine made, `web's app registration` for an App's own, a brought one by its name. */
export function registrationWords(name: string, madeByAzine: boolean, project: RegistrationNaming): string {
  if (!madeByAzine) return name;

  const owner = registrationOwner(name, project);

  return owner === null ? name : `${owner}'s app registration`;
}

/** `production, 2 other Previews, rg-shop-preview`. */
function keptLine(others: string[], group: string): string {
  const previews = others.length === 0 ? [] : [plural(others.length, "other Preview")];

  return ["production", ...previews, plain(group)].join(", ");
}

/** The finish's lines after its title: what was kept and why (a purge that failed), the images, the next command, the log. */
export function removedFacts(result: DestroyResult, log: string): [string, string][] {
  const purged = result.purge?.status === "succeeded" ? result.purge : null;
  const wiped: [string, string][] = result.images === null ? [] : [["Images", result.images.repositories.length === 0 ? `none left in ${plain(result.images.registry)}` : `${result.images.deleted} deleted in ${plain(result.images.registry)}`]];
  const purgedRow: [string, string][] = purged === null ? [] : [["Images", `${purged.repositories.length} purged from ${plain(purged.registry)} · Job execution ${plain(purged.execution ?? purged.job)}`]];

  return [
    ...result.kept.map((entry, index): [string, string] => [index === 0 ? "Kept" : "", `${plain(entry.name)} · ${plain(entry.reason)}`]),
    // Redirect URIs the login may not take off (notice `redirect-uri-kept`).
    ...(result.notices ?? []).flatMap((notice, index): [string, string][] =>
      notice.kind === "redirect-uri-kept" ? [[index === 0 && result.kept.length === 0 ? "Kept" : "", `redirect URI of ${plain(callbackLabel(notice.uri))} on ${plain(notice.registration)} · this login may not change it; an owner's azine preview prune removes it`]] : [],
    ),
    ...wiped,
    ...purgedRow,
    ["Next", "azine deploy --preview makes it again"],
    ["Log", log],
  ];
}

/**
 * A removal's finish at a terminal, preview rm's and preview
 * prune's: its bold title and dim rest (`✓ Removed the Preview of
 * fix-login in 41 s`, `✓ No Preview to prune: …`), then each fact, its
 * label dim in a column of 10 under the title's text, Next's value dim too.
 */
export function printRemovalFinish(io: Io, [title, rest]: [string, string], facts: readonly [string, string][]): void {
  printLines(
    io,
    <Box flexDirection="column">
      <Text> </Text>
      <Line mark="ok">
        <Styled bold>{title}</Styled>
        <Dim>{rest}</Dim>
      </Line>
      {facts.map(([label, value], index) => (
        <Text key={`${label}-${index}`}>
          <Dim>{`    ${label.padEnd(10)}`}</Dim>
          {label === "Next" ? <Dim>{value}</Dim> : value}
        </Text>
      ))}
      <Text> </Text>
    </Box>,
  );
}

/** The same finish off a terminal, as plain lines: `  ✓ <title>`, then each fact's label in a column of 10 after 4 spaces. */
export function removalFinishText(title: string, facts: readonly [string, string][]): string {
  return `${[`  ✓ ${title}`, ...facts.map(([label, value]) => `    ${label.padEnd(10)}${value}`)].join("\n")}\n`;
}
