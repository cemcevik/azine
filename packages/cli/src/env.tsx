import { printJson } from "./json-print.ts";
import { stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { ArmClient, AzineError, appObject, askedScopesFor, applyScopedEdit, askedPushRows, checkPullKeys, envDiff, envEditChange, envHolderId, envPull as pullDiff, envPullDiff, envPush as pushDiff, heldByScope, heldEnv, heldListing, heldPushWrites, heldWrites, heldScopes, holderMissing, holderState, isOnProduction, keyScopesFor, linkedPreviewGroup, parseEnvFiles, parseEnvLines, portIsAzines, previewResources, previewStage, productionStage, previewValues, projectOf, pulledValues, reachesPreviews, readHolder, readDeployedEnv, readDeployedNames, readDeployedListing, readDeployedValues, readDeployedView, refuseMissingScope, refuseMissingScopes, refuseOffProduction, refuseOtherScopes, refusePushedPort, sameScopes, scopeNames, scopesAfter, scopesOf, shellNameNotices, targetNamed, targetOf, tickedPushChoices, withFields, writeEnvChange, writeHolder, nameOf, namingOf } from "@azine/engine";
import { z } from "zod";

import { oneApp } from "./app-choice.tsx";
import { checkCiPin, writeBump } from "./ci-pin.tsx";
import { inProgress, runningDeploy } from "./deploy-state.ts";
import { armDeps } from "./deps.ts";
import { appEnvFiles, appPulledEnvFile, pullFlagsOf, pushChoicesOf, pushFlagsOf, pullKeysOf, readIfThere, readNamedEnvFiles } from "./env-files.ts";
import { askExistingFile, askNewFile, askPullKeys, askPushFiles, askPushKeys, pullRows, pushRows } from "./env-questions.tsx";
import { askEnvEdit } from "./env-view.tsx";
import { stringValues, tookPositional } from "./flag-values.ts";
import { addressEndedNotice, addressFlag, addressScopeProblem, addressSetNotice, changedAddresses, isAddress, noAddressChange, refuseAddressScope, refuseAddressSet, refuseNamedAddress, withAddressRows, withAddressScopes, withoutAddresses, workedOut } from "./env-addresses.ts";
import { addToGitignore, gitIgnores } from "./gitignore.ts";
import { envPlaceOf, noHolderNotice, scopeDefaultNotice, scopeFlag } from "./env-scopes.ts";
import { deployedAppOf, findLink, writeLink } from "./link.ts";
import { linkNotices } from "./link-notices.ts";
import { askScopes, leftOutLine, withoutLeftOut } from "./tui/scope-grid.tsx";
import { loginForSubscription } from "./login/project.ts";
import { loginWriter } from "./login/token.ts";
import { holdProject } from "./project-lock.ts";
import { ask, Cancelled, inMargin, Type, whileWorking } from "./tui/look.tsx";
import { AnswerLine, choose, confirm } from "./tui/questions.tsx";
import { plain, plural } from "@azine/engine";
import { ago } from "./tui/time.ts";

import type { Invocation, Io } from "./cli.ts";
import type { PullFlags, PullScope } from "./env-files.ts";
import type { AppAddress, AppEntry, ArmDeps, AzureEnv, EnvApplied, EnvChangeSummary, EnvEdit, EnvFileText, EnvKey, EnvListed, EnvPlace, EnvPullDiff, EnvPushChoices, EnvScope, EnvStore, DeployedApp, EnvValue, EnvView, EnvWriter, HeldByScope, HeldPlace, HeldValue, HeldWrite, KeyScopes, Link, PreviewStage, PullSource, RunningPreview, ScopedApplied, ScopesChange, Stage, Written } from "@azine/engine";
import type { AddressChange } from "./env-addresses.ts";
import type { ScopeDefaultNotice } from "./env-scopes.ts";
import type { LinkHost } from "./link.ts";
import type { LinkNotice } from "./link-notices.ts";
import type { SettledScopes } from "./tui/scope-grid.tsx";

// The env commands: `env list`, `env set`, `env rm`
// and `env push` for scripts, CI and agents; at a terminal, `env`'s menu,
// `env push`'s checklists and the Azure env view (`env edit`). Off a
// terminal `env` prints `env list`. The CLI reads
// stdin and the terminal; the engine reads the App, makes the change and
// applies it (env-change.ts, env-apply.ts). Each runs in the foreground,
// holding the Project on this machine as a deploy does.

/** Every env command's last line: env reaches the running App, not the image already built. */
const buildNotice = "Anything your build reads takes effect at the next deploy.";

/**
 * Every notice an env command's `--json` `notices[]` may carry, shaped as a
 * deploy's: `message` is what to tell the user as it is; `kind` lets a
 * caller that knows it treat it its own way. `env-scope-default`: keys
 * `env push` added with no terminal to ask their scopes and no `--scope`,
 * gone to Production alone.
 */
export const envNotice = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("env-scope-default"), message: z.string(), keys: z.array(z.object({ name: z.string() })) }),
  z.object({ kind: z.literal("env-not-shell-name"), message: z.string(), keys: z.array(z.object({ name: z.string() })) }),
  /** Keys that now stand for the address of `app`. */
  z.object({ kind: z.literal("address-set"), message: z.string(), app: z.string(), keys: z.array(z.object({ name: z.string() })) }),
  /** Keys that no longer stand for an App's address, with the App each stood for. */
  z.object({ kind: z.literal("address-ended"), message: z.string(), keys: z.array(z.object({ name: z.string(), app: z.string() })) }),
  z.object({ kind: z.literal("build-env-next-deploy"), message: z.literal(buildNotice) }),
  /** A Template's local file changed by this command, or tracked by git. */
  ...linkNotices,
]);

export type EnvNotice = z.infer<typeof envNotice>;

/** The closing notice of every env command's `--json`. */
const buildNotices: EnvNotice[] = [{ kind: "build-env-next-deploy", message: buildNotice }];

/** A write's notices: keys it wrote that an app started through `sh` won't see, then the build's. */
function appliedNotices(applied: EnvApplied): EnvNotice[] {
  return [...shellNameNotices([...applied.add, ...applied.change]), ...buildNotices];
}

type EnvCommand = "env" | "env list" | "env set" | "env rm" | "env push" | "env edit" | "env pull";

/** The Project an env command works in, the folder its azine.json is in, and the App it acts on (none once `destroy --app` removed the last). */
type EnvProject = { link: Link; root: string; app: AppEntry | undefined; host: LinkHost };

/**
 * The scope columns a terminal's grid asks for the App's new keys: its
 * Target's, Preview left out while azine.json's `ci.previews` isn't on, as
 * a first deploy's grid does.
 * `--scope` and the off-terminal default keep every column the App takes.
 */
function askedColumns(project: EnvProject): readonly EnvScope[] {
  return askedScopesFor(project.app ?? {}, project.link.ci?.previews === "pull-request");
}

/**
 * The columns a grid asks new keys in; the scopes left out of them because
 * the env holder is out of reach, and why: not there, or not readable by
 * this login.
 */
type GridColumns = { columns: readonly EnvScope[]; noHolder: readonly EnvScope[]; why: "missing" | "denied" };

/** New keys' scopes as a terminal settled them, those left out with no scope ticked, and the notice when they went to Production alone for want of the env holder. */
type NewKeyScopes = SettledScopes & { notice: ScopeDefaultNotice | null };

/**
 * `askedColumns`, read against Azure: without the env holder, which env
 * commands never make, or with one this login can't read, Preview and
 * Development are left out, so the grid's defaults can be written. The
 * holder is read only when a column needs it.
 */
async function gridColumns(arm: ArmClient, project: EnvProject): Promise<GridColumns> {
  const app = project.app ?? {};
  const previewsOn = project.link.ci?.previews === "pull-request";
  const columns = askedScopesFor(app, previewsOn);

  if (!columns.some((scope) => heldScopes.includes(scope))) return { columns, noHolder: [], why: "missing" };

  const state = await holderState(arm, await holderIdOf(arm, project.link));

  if (state === "there") return { columns, noHolder: [], why: "missing" };

  const reachable = askedScopesFor(app, previewsOn, false);

  return { columns: reachable, noHolder: columns.filter((scope) => !reachable.includes(scope)), why: state };
}

/**
 * New keys' scopes at a terminal: the grid's answer, or, with the env
 * holder out of reach, Production alone with the notice saying why nothing
 * was asked.
 */
async function askNewKeys(io: Io, keys: readonly string[], grid: GridColumns, at: { confirm: string; app?: string | undefined }, cancelled: Cancelled): Promise<NewKeyScopes> {
  if (keys.length === 0) return { scopes: {}, leftOut: [], notice: null };

  if (grid.noHolder.length > 0) return { scopes: sameScopes(keys, ["production"]), leftOut: [], notice: noHolderNotice(keys, grid.noHolder, grid.why) };

  return { ...withoutLeftOut(await askScopes(io, keys, { confirm: at.confirm, escape: false, app: at.app, columns: grid.columns }, cancelled)), notice: null };
}

/** An edit without the keys left out in the grid: whatever Azure holds under their names stays. */
function editWithout(edit: EnvEdit, leftOut: readonly string[]): EnvEdit {
  return { ...edit, set: edit.set.filter((key) => !leftOut.includes(key.name)) };
}

/** What an env command says when every key it had was left out. */
function printLeftOut(io: Io, leftOut: readonly string[]): void {
  io.stdout(inMargin(`${plain(leftOutLine(leftOut))}; nothing was written.\n`));
}

/** The App's folder from the Project's root: the root's for a Project whose last App is gone. */
function appPath(project: EnvProject): string {
  return project.app?.path ?? ".";
}

/** Where the App the command acts on keeps its env: a Container App's secrets, a Function App's app settings. */
function storeOf(project: EnvProject): EnvStore {
  return targetOf(project.app ?? {}).env.store;
}

/** What a person sees while a change is applied: a Container App's replicas start again; Azure restarts a Function App. */
function applyingText(target: DeployedApp): string {
  return targetNamed(target.target).env.store === "app-settings" ? "Applying the change; the Function App restarts to pick it up" : "Applying the change; the App picks it up as its replicas start again";
}

/**
 * The Project whose azine.json is in this folder or one above it, and the
 * App the command acts on (`oneApp`: `--app`, the folder's App, the one
 * App, a person's pick, else APP_REQUIRED); outside a Project, NOT_LINKED.
 */
async function linkedProject(invocation: Invocation, command: EnvCommand): Promise<EnvProject> {
  const found = await findLink(invocation.io.cwd, invocation.io);

  if (found === null) throw new AzineError("NOT_LINKED", "No azine.json in this folder: azine env works on the App of the Project a folder is linked to");

  return { link: found.link, root: found.root, app: await oneApp(invocation, found.link, found.root, command), host: invocation.io };
}

/** The linked Project and its App, for a command on the place a scope flag names: refused when the App takes no such scope. */
async function projectAt(invocation: Invocation, command: EnvCommand, place: EnvPlace): Promise<EnvProject> {
  const project = await linkedProject(invocation, command);

  refuseMissingScope(scopedApp(project), place);

  return project;
}

/** The keys a push reads from `files`, as the App's Target keeps env: `PORT` a key where azine doesn't set it, else refused. */
function pushedKeys(project: EnvProject, files: EnvFileText[]): EnvKey[] {
  const store = storeOf(project);
  const { keys, leftOut } = parseEnvFiles(files, { keepPort: !portIsAzines(store) });

  refusePushedPort(leftOut, store);

  return keys;
}

/** Where `env pull` writes for `flags`, and that file as it is (null when there is none): refused first when the App takes no such scope. */
async function pullTarget(invocation: Invocation, flags: PullFlags): Promise<{ project: EnvProject; pullFile: string; local: EnvFileText | null }> {
  const project = await linkedProject(invocation, "env pull");

  refusePullScope(project, flags.scope);

  // Development's value, or a branch's own, is no address.
  if (flags.scope.scope === "production" || flags.scope.scope === "preview") refuseNamedAddress(project, flags.keys, "pull");

  const pullFile = pulledInto(invocation.io.cwd, flags, project);

  return { project, pullFile, local: await readIfThere(invocation.io.cwd, pullFile) };
}

/** The env commands that write: their env record, and keys' scopes in azine.json. */
const envWrites: ReadonlySet<EnvCommand> = new Set(["env set", "env rm", "env push", "env edit"]);

/** An env command's work on the App: given the ARM client, the App, the client's deps and who the login writes as. */
type OnAppWork<T> = (arm: ArmClient, target: DeployedApp, deps: ArmDeps, by: EnvWriter) => Promise<T>;

/**
 * Runs `work` on the App's own resource (its Container App, job or
 * Function App), holding the Project on this machine: refused while its deploy or
 * destroy runs here, or another env command, and a deploy started
 * meanwhile is refused in turn.
 */
async function onApp<T>(invocation: Invocation, project: EnvProject, command: EnvCommand, work: OnAppWork<T>): Promise<T> {
  const { io } = invocation;
  const { link } = project;
  const appName = project.app?.name ?? link.name;
  const running = await runningDeploy(io, link.projectId);

  if (running !== null) throw inProgress(running, command);

  // Each env write writes the App's env record, and may record keys' scopes in azine.json: the CI-pin check before it.
  const bump = envWrites.has(command) ? await checkCiPin(invocation, { command, root: project.root, writes: ["azine.json", "env-record"] }) : null;

  const held = await holdProject(io, link.projectId, command, appName);

  try {
    // A deploy accepted between the check and the hold.
    const started = await runningDeploy(io, link.projectId);

    if (started !== null) throw inProgress(started, command);

    const done = await withApp(invocation, project, work);

    // The answered bump, once the env write went ahead.
    await writeBump(invocation, bump);

    return done;
  } finally {
    await held.release();
  }
}

/** The App as every env command's `--json` names it, with its Target beside it. */
function appJson(target: DeployedApp) {
  return { app: appObject(target.app, target.id), target: target.target };
}

/** Runs `work` on the App's own resource (its Container App or Function App), signed in for its subscription; holds nothing. */
async function withApp<T>(invocation: Invocation, { link, app }: EnvProject, work: OnAppWork<T>): Promise<T> {
  const stage = link.stages.production;
  const appName = app?.name ?? link.name;
  const login = await loginForSubscription(invocation, projectOf(link), stage.subscription);
  const deps = armDeps(invocation, login.credential);
  const arm = new ArmClient(deps, invocation.cloud);
  const target = await deployedAppOf(arm, link, app ?? { name: appName });

  return work(arm, target, deps, await loginWriter(invocation.cloud, login.credential));
}

/**
 * Why the engine would refuse `edit` (a name with no valid secret name,
 * one colliding with another key's secret, `PORT`, a value too large), so
 * the view says it and keeps the changes; null when it can be written.
 */
async function editRefusal(view: EnvView, edit: EnvEdit, written: Written): Promise<string | null> {
  if (view.azure === null || edit.set.length + edit.remove.length === 0) return null;

  // Shown in the view whatever it is: the person is still there to read it, with the changes kept.
  return envEditChange(view.azure, edit, written).then(
    () => null,
    (error: Error) => error.message,
  );
}

/** What `azine env`'s menu opens. */
type MenuEntry = "push" | "edit" | "pull";

/** The menu's entries, in the order shown. */
const menuEntries = [
  { value: "push", label: "Push env files to Azure", detail: "tick the files, then the keys to write" },
  { value: "edit", label: "See and edit env in Azure", detail: "Azure's copy; your files aren't touched" },
  { value: "pull", label: "Pull Development values into a file", detail: "tick the keys to write into your local env file" },
] as const satisfies { value: MenuEntry; label: string; detail: string }[];

/** The command each menu entry opens. */
const menuCommands = { push: envPush, edit: envEdit, pull: envPull } satisfies Record<MenuEntry, (invocation: Invocation) => Promise<void>>;

/**
 * `azine env`: at a terminal, a menu of `env push`, the Azure env view
 * and `env pull`; off one (or with ACCESSIBLE=1), what `env list` prints.
 */
export async function envView(invocation: Invocation): Promise<void> {
  if (!invocation.interactive) {
    await listKeys(invocation, "env");

    return;
  }

  const entry = await choose<MenuEntry>(
    invocation.io,
    {
      title: "Env",
      subtitle: "what would you like to do?",
      options: [...menuEntries],
      answered: (value) => <AnswerLine label="Env" value={menuEntries.find((option) => option.value === value)?.label ?? value} />,
    },
    new Cancelled("Cancelled.", "Nothing was written."),
  );

  await menuCommands[entry](invocation);
}

/**
 * `azine env edit`, a terminal's Azure env view: every key with its value
 * hidden and who wrote it; the changes the person makes there are applied
 * at once, as `env set` applies them. A login that can't read the secret
 * values gets the names, read-only. Off a terminal: `env set`, `env rm`.
 */
export async function envEdit(invocation: Invocation): Promise<void> {
  if (!invocation.interactive) {
    throw new AzineError("INVALID_ARGUMENTS", "azine env edit is a view for a person at a terminal; nothing was written", {
      hint: "pipe KEY=VALUE lines to azine env set to set keys, and run azine env rm KEY to delete one; azine env list --json lists them",
    });
  }

  const { io } = invocation;
  const place = envPlaceOf(invocation.values);
  const project = await projectAt(invocation, "env edit", place);
  const cancelled = new Cancelled("Cancelled.", "Nothing was written.");
  const held = heldPlaceOf(place);

  // The Project stays held while the person edits; the change is worked out on the App as Azure has it when applied.
  const outcome = await onApp(invocation, project, "env edit", async (arm, target, deps, by) => {
    const view = held === null ? await appView(io, arm, project, target) : await heldView(io, arm, project.link, target.app, held);
    const written = { at: new Date(deps.clock.now()).toISOString(), by };
    const label = held === null ? target.name : `${target.name} · ${placeHeading(held)}`;
    const wanted = await askEnvEdit(io, label, view, async (asked) => addressScopeProblem(project, editedNames(asked), place) ?? (await editRefusal(view, asked, written)), cancelled);

    if (wanted.set.length + wanted.remove.length === 0) return { kind: "none" as const, read: view.azure !== null };

    // A key the view adds with no scopes yet gets them as an upload does: the grid for it, or Production alone without the env holder.
    const recorded = recordedScopes(project);
    const fresh = place.kind === "all" ? wanted.set.map((key) => key.name).filter((name) => recorded[name] === undefined && !view.keys.some((key) => key.name === name)) : [];
    const asked = fresh.length === 0 ? { scopes: {}, leftOut: [], notice: null } : await askNewKeys(io, fresh, await gridColumns(arm, project), { confirm: "set", app: project.app?.name }, cancelled);
    const edit = editWithout(wanted, asked.leftOut);

    if (edit.set.length + edit.remove.length === 0) return { kind: "left-out" as const, leftOut: asked.leftOut };

    const ending = await endingAddresses(arm, project, edit, place);
    const chosen: KeyScopes = { ...asked.scopes, ...ending.scopes };
    const standing = place.kind === "preview" || place.kind === "development" ? await standingScopes(arm, target, edit.set.map((key) => key.name), recorded) : {};
    const scopes: KeyScopes = { ...recorded, ...standing, ...chosen };
    const previews = reachesPreviews(edit, place, scopes) ? await runningPreviews(arm, project.link, target.app) : [];
    const holder = await holderIdOf(arm, project.link);
    const { addressIn } = await workedOut(project, project.app?.addresses, previews);
    const applied = await whileWorking(io, applyingText(target), applyScopedEdit(arm, deps, invocation.cloud, { production: target, holder, projectId: project.link.projectId, previews, scopes, addressIn }, edit, place, by));

    return { kind: "scoped" as const, target, applied, notices: [...(asked.notice === null ? [] : [asked.notice]), ...ending.notices], addresses: ending.change, after: scopesAfter(edit, place, scopes, chosen) };
  });

  if (outcome.kind === "none") {
    if (outcome.read) io.stdout(inMargin("Nothing changed; nothing was written.\n"));

    return;
  }

  if (outcome.kind === "left-out") {
    printLeftOut(io, outcome.leftOut);

    return;
  }

  const saved = await recordScopes(project, outcome.after, outcome.addresses);

  await printScoped(invocation, project, { target: outcome.target, applied: outcome.applied, notices: [...outcome.notices, ...saved] }, place);
}

/** What the Azure env view shows of production's App, each key that stands for another App's address marked. */
async function appView(io: Io, arm: ArmClient, project: EnvProject, target: DeployedApp): Promise<EnvView> {
  const view = await whileWorking(io, `Reading ${target.name}'s env in Azure…`, readDeployedView(arm, target));

  return { ...view, keys: withAddressRows(project, view.keys, null, unwrittenRow) };
}

/** What the Azure env view shows of a place the env holder keeps: its keys and values, as written there; NOT_DEPLOYED when the holder isn't there. */
async function heldView(io: Invocation["io"], arm: ArmClient, link: Link, app: string, held: HeldPlace): Promise<EnvView> {
  const { held: values } = await whileWorking(io, "Reading the env holder in Azure…", holderOf(arm, link));

  return { keys: await heldListing(values, app, held), azure: heldEnv(values, app, held), valuesAction: null };
}

/**
 * `azine env list [--json]`: every key the App runs with, when and by whom
 * azine wrote it and whether Azure changed it since; never a value. A
 * login that can't read the secret values gets the names alone.
 */
export async function envList(invocation: Invocation): Promise<void> {
  await listKeys(invocation, "env list");
}

/** A key as listed before anything is known of it: one the env holder doesn't keep. */
function unwrittenRow(name: string): EnvListed {
  return { name, writtenAt: null, writtenBy: null, changedInAzure: null };
}

/** What a listing says after a key's name: the App whose address it is, else who wrote it and when; and that Azure changed it since. */
function saidOf(key: EnvListed, now: number): string {
  const changed = key.changedInAzure === true ? "changed in Azure" : null;

  if (key.addressOf !== undefined) return [`${plain(key.addressOf)}'s address`, changed].filter((part) => part !== null).join(", ");

  return changed ?? (key.writtenAt === null ? "" : `written by ${plain(key.writtenBy?.name ?? "")} ${ago(key.writtenAt, now)}`);
}

async function listKeys(invocation: Invocation, command: EnvCommand): Promise<void> {
  const { io } = invocation;
  const place = envPlaceOf(invocation.values);
  const project = await projectAt(invocation, command, place);
  const held = heldPlaceOf(place);

  if (held !== null) {
    await listHeld(invocation, project, command, place, held);

    return;
  }

  const { target, keys: listed, secretsReadable, valuesAction } = await onApp(invocation, project, command, async (arm, found) => ({ target: found, ...(await readDeployedListing(arm, found)) }));
  const keys = withAddressRows(project, listed, null, unwrittenRow);

  if (invocation.json) {
    printJson(io, "env list", { ...appJson(target), stage: productionStage, scope: "production", keys, secretsReadable, notices: buildNotices });

    return;
  }

  const now = io.clock.now();
  const width = Math.max(0, ...keys.map((key) => key.name.length)) + 2;

  const rows = keys.map((key) => {
    const said = saidOf(key, now);

    return `  ${plain(key.name).padEnd(width)}${said}`.trimEnd();
  });

  // The action the login lacks, as the App's Target refused it (listSecrets on a Container App).
  const unreadable = secretsReadable ? [] : ["", `  Who wrote these needs secret read access${valuesAction === null ? "" : ` (${valuesAction})`}.`];

  io.stdout(`${[...(rows.length === 0 ? [`  ${plain(target.name)} runs with no env keys${portIsAzines(targetNamed(target.target).env.store) ? " but PORT" : ""}.`] : rows), ...unreadable, "", `  ${buildNotice}`].join("\n")}\n`);
}

/** The holder place a scope flag names: null for production's App and no flag. */
function heldPlaceOf(place: EnvPlace): HeldPlace | null {
  return place.kind === "preview" || place.kind === "development" ? { scope: place.kind } : place.kind === "branch" ? { scope: "branch", branch: place.branch } : null;
}

/** A held place as `env list`'s heading names it. */
function placeHeading(held: HeldPlace): string {
  return held.scope === "preview" ? "all Previews" : held.scope === "development" ? "Development" : `Preview of ${plain(held.branch)}`;
}

/**
 * `env list --preview [branch] | --development`: the keys the env holder
 * keeps for the App at that place, never a value; for a branch, what its Preview gets, each key's source
 * beside it. NOT_DEPLOYED when the holder isn't there, or the branch has
 * neither a Preview nor values of its own.
 */
async function listHeld(invocation: Invocation, project: EnvProject, command: EnvCommand, place: EnvPlace, held: HeldPlace): Promise<void> {
  const { io } = invocation;

  const { target, keys } = await onApp(invocation, project, command, async (arm, found) => {
    const { held: values } = await holderOf(arm, project.link);

    if (held.scope === "branch") await refuseUnknownBranch(arm, project.link, values, held.branch);

    return { target: found, keys: withAddressRows(project, await heldListing(values, found.app, held), held, (name) => ({ ...unwrittenRow(name), own: false })) };
  });

  if (invocation.json) {
    const listed = keys.map(({ own, ...key }) => (held.scope === "branch" ? { ...key, own } : key));

    printJson(io, "env list", { ...appJson(target), stage: await stageJson(project.link, place), scope: scopeJson(place), keys: listed, secretsReadable: true, notices: [] });

    return;
  }

  const now = io.clock.now();
  const width = Math.max(0, ...keys.map((key) => key.name.length)) + 2;
  const sources = keys.map((key) => (held.scope !== "branch" || key.addressOf !== undefined ? "" : key.own ? `${plain(held.branch)}'s own` : "all Previews"));
  const sourceWidth = Math.max(0, ...sources.map((source) => source.length)) + 2;

  const rows = keys.map((key, index) => {
    const said = saidOf(key, now);
    const source = held.scope === "branch" ? (sources[index] ?? "").padEnd(sourceWidth) : "";

    return `  ${plain(key.name).padEnd(width)}${source}${said}`.trimEnd();
  });

  const heading = `  ${plain(project.link.name)} · ${placeHeading(held)} · ${plain(target.app)}`;
  const none = held.scope === "branch" ? `  ${plain(held.branch)}'s Preview gets no env keys.` : `  ${placeHeading(held)} ${held.scope === "preview" ? "have" : "has"} no env keys for ${plain(target.app)}.`;

  io.stdout(`${[heading, "", ...(rows.length === 0 ? [none] : rows)].join("\n")}\n`);
}

/** How to give `env set` its values, for every refusal of how they were given. */
const stdinHint = "pipe KEY=VALUE lines to azine env set, such as printf 'KEY=%s\\n' \"$VALUE\" | azine env set; at a terminal, azine env set KEY asks for the value";

/**
 * `azine env set`: `KEY=VALUE` lines on stdin, or at a terminal the value
 * of each key named, typed hidden. A value is never taken as an argument.
 */
export async function envSet(invocation: Invocation): Promise<void> {
  const named = invocation.positionals;
  const inline = named.find((key) => key.includes("="));

  // Only the key is named: the value is what must never be echoed.
  if (inline !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `azine env set takes no value as an argument: ${inline.split("=")[0] ?? ""}=… would land in shell history and the process list; nothing was written`, { hint: stdinHint });
  }

  const address = addressFlag(invocation.values);

  if (address !== undefined) {
    await setAddress(invocation, named, address);

    return;
  }

  if (named.length > 0 && !invocation.interactive) {
    throw new AzineError("INVALID_ARGUMENTS", "azine env set asks for the keys named only at a terminal; off one it reads KEY=VALUE lines on stdin; nothing was written", { hint: stdinHint });
  }

  if (named.length === 0 && invocation.interactive) {
    throw new AzineError("INVALID_ARGUMENTS", tookPositional(invocation.command, invocation.values) ?? "Name the keys to set: azine env set KEY asks for each value at a terminal; nothing was written", { hint: stdinHint });
  }

  const place = envPlaceOf(invocation.values);

  if (place.kind !== "all" && scopeFlag(invocation.values) !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", "--scope gives keys with no scopes yet every scope they apply to, and a scope flag writes one; nothing was written", { hint: "run azine env set with --scope, or with one of --prod, --preview [branch] and --development" });
  }

  const project = await projectAt(invocation, "env set", place);

  refuseScopeFlag(invocation, project);
  refuseAddressScope(project, named, place);
  // Before a value is asked: a key named with other scopes than --scope's.
  refuseRecordedScopes(invocation, project, named);

  const set = named.length > 0 ? await askValues(invocation, named) : parseEnvLines(await invocation.io.stdin());

  if (set.length === 0) throw new AzineError("INVALID_ARGUMENTS", "No KEY=VALUE lines on stdin; nothing was written", { hint: stdinHint });

  refuseRecordedScopes(invocation, project, set.map((key) => key.name));
  refuseAddressScope(project, set.map((key) => key.name), place);

  if (place.kind === "branch" && !invocation.interactive && set.some((key) => key.name === place.branch)) throw branchIsAKey(place.branch, "key");

  await applyScoped(invocation, project, "env set", { set, remove: [] }, place);
}

/**
 * `azine env set KEY --address-of <app>`: the key holds the App's address,
 * on production's App and on each running Preview, whose own App of that
 * name it is; azine.json records which App, and every deploy keeps it so.
 */
async function setAddress(invocation: Invocation, keys: readonly string[], address: AppAddress): Promise<void> {
  const place = envPlaceOf(invocation.values);
  const project = await linkedProject(invocation, "env set");

  refuseAddressSet(project, keys, address, place, invocation.values);

  const set = Object.fromEntries(keys.map((key) => [key, address]));
  const recorded = recordedScopes({ ...project, app: project.app === undefined ? undefined : { ...project.app, addresses: { ...project.app.addresses, ...set } } });

  const outcome = await onApp(invocation, project, "env set", async (arm, target, deps, by) => {
    const edit = { set: keys.map((name) => ({ name, value: "", plain: true as const })), remove: [] };
    const previews = reachesPreviews(edit, place, recorded) ? await runningPreviews(arm, project.link, target.app) : [];
    const { production, addressIn } = await workedOut(project, set, previews);
    const values = production.map(({ name, address: value }) => ({ name, value, plain: true as const }));
    const holder = await holderIdOf(arm, project.link);
    const applying = applyScopedEdit(arm, deps, invocation.cloud, { production: target, holder, projectId: project.link.projectId, previews, scopes: recorded, addressIn }, { set: values, remove: [] }, place, by);

    return { target, applied: await whileWorkingIf(invocation, applyingText(target), applying) };
  });

  const saved = await recordScopes(project, new Map(keys.map((key) => [key, recorded[key]])), { set, ended: [] });

  await printScoped(invocation, project, { ...outcome, notices: [addressSetNotice(keys, address), ...saved] }, place);
}

/** The keys an edit names. */
function editedNames(edit: EnvEdit): string[] {
  return [...edit.set.map((key) => key.name), ...edit.remove];
}

/**
 * The addresses a change with no scope flag ends, and the notice: a value
 * given to such a key goes to production and Previews as any key's of
 * these scopes; without the env holder, which keeps the Previews' value,
 * to Production alone, with the notice saying so.
 */
async function endingAddresses(arm: ArmClient, project: EnvProject, edit: EnvEdit, place: EnvPlace): Promise<{ change: AddressChange; scopes: KeyScopes; notices: EnvNotice[] }> {
  const ended = place.kind === "all" ? editedNames(edit).filter((name) => isAddress(project, name)) : [];

  if (ended.length === 0) return { change: noAddressChange, scopes: {}, notices: [] };

  const change = { set: {}, ended };
  const notice = addressEndedNotice(project, ended);
  const state = await holderState(arm, await holderIdOf(arm, project.link));

  if (state !== "missing") return { change, scopes: Object.fromEntries(ended.map((name) => [name, [...scopesOf(recordedScopes(project), name)]])), notices: [notice] };

  const set = ended.filter((name) => edit.set.some((key) => key.name === name));

  return { change, scopes: sameScopes(ended, ["production"]), notices: [notice, ...(set.length === 0 || !keyScopesFor(project.app ?? {}).includes("preview") ? [] : [noHolderNotice(set, ["preview"])])] };
}

/** Each key's value, asked at the terminal and typed hidden. */
async function askValues(invocation: Invocation, keys: string[]): Promise<EnvValue[]> {
  const values: EnvValue[] = [];

  for (const name of keys) {
    const value = await ask<string>(invocation.io, (finish) => <Type label={name} secret hint="typed hidden · enter sets it · ctrl+c cancels" finish={finish} />);

    values.push({ name, value });
  }

  return values;
}

/** `azine env rm KEY…`: deletes the keys named, a key azine didn't write too. */
export async function envRm(invocation: Invocation): Promise<void> {
  const place = envPlaceOf(invocation.values);
  const project = await projectAt(invocation, "env rm", place);

  refuseAddressScope(project, invocation.positionals, place);

  await applyScoped(invocation, project, "env rm", { set: [], remove: invocation.positionals }, place);
}

/**
 * `azine env push` at a terminal: the env files ticked (unless
 * `--env-file` names them), then a checklist of their differences from
 * Azure, nothing ticked, written in one change. Each flag answers its own
 * part (askedPushRows): `--keys`/`--all` the rows they select, but a
 * conflict no conflict flag settles; `--prune-env` the `−` rows; the
 * checklist asks the rest. Off a terminal, the flags say everything.
 */
export async function envPush(invocation: Invocation): Promise<void> {
  if (!invocation.interactive) {
    await pushNamed(invocation);

    return;
  }

  const { io } = invocation;
  const flags = pushFlagsOf(invocation);
  const paths = stringValues(invocation.values, "env-file");
  const project = await linkedProject(invocation, "env push");

  refuseScopeFlag(invocation, project);

  const cancelled = new Cancelled("Cancelled.", "Nothing was written.");
  const named = paths.length > 0 ? await readNamedEnvFiles(io.cwd, paths, "azine env push") : null;
  // The App's own files, wherever the command runs.
  const found = named === null ? await appEnvFiles(io.cwd, project.root, appPath(project), project.app?.envFiles ?? []) : null;

  if (found !== null && found.length === 0) {
    throw new AzineError("INVALID_ARGUMENTS", "No env file here to push: azine env push offers .env, .env.production, .env.local and .env.production.local; nothing was written", {
      hint: "run azine env push --env-file <path> with the env file's path, relative to this folder",
    });
  }

  const ticked = found === null ? (named ?? []) : await askPushFiles(invocation, found, storeOf(project), cancelled);

  if (ticked.length === 0) {
    io.stdout(inMargin("No env file ticked; nothing was written.\n"));

    return;
  }

  refuseNamedAddress(project, flags.keys, "push");

  // A key that stands for another App's address is every deploy's to set: neither the file's value nor Azure's is compared.
  const keys = withoutAddresses(project, pushedKeys(project, ticked));
  const files = keys.map(({ name, value }) => ({ name, value }));

  const outcome = await onApp(invocation, project, "env push", async (arm, target, deps, by) => {
    const azure = comparedEnv(project, await whileWorking(io, `Reading ${target.name}'s env in Azure…`, readDeployedEnv(arm, target)));
    // A key azine.json keeps off Production isn't production's to differ.
    const diff = await envDiff(azure, files.filter((key) => isOnProduction(recordedScopes(project), key.name)));

    if (diff.add.length + diff.change.length + diff.conflicts.length + diff.remove.length === 0) return { target, applied: null };

    const asked = askedPushRows(diff, flags);
    const rows = pushRows(diff, keys, azure, io.clock.now()).filter((row) => asked.includes(row.key));
    // The scope columns inside the checklist: an added key's cells tick, every other key's scopes show dim. Without the env holder an
    // added key can go to Production alone, so the checklist has no columns and the key is said to go there once pushed.
    const given = scopeFlag(invocation.values) ?? null;
    const grid = diff.add.length > 0 && given === null ? await gridColumns(arm, project) : { columns: askedColumns(project), noHolder: [], why: "missing" as const };
    const scopes = grid.noHolder.length > 0 ? { columns: [], recorded: recordedScopes(project), added: diff.add, given: ["production" as const] } : { columns: grid.columns, recorded: recordedScopes(project), added: diff.add, given };
    const chosen = rows.length === 0 ? { ticked: [], scopes: {}, leftOut: [] } : await askPushKeys(invocation, rows, cancelled, scopes);

    // A key added by --keys or --all isn't in the checklist: the scope grid asks it alone. Kept on purpose:
    // no other screen asks these keys where they apply, and a person at a terminal is asked rather than defaulted.
    const leftOut = [...chosen.leftOut];

    const ask = async (added: string[]): Promise<NewKeyScopes> => {
      const alone = await askNewKeys(io, added.filter((name) => chosen.scopes[name] === undefined), grid, { confirm: "push" }, cancelled);

      leftOut.push(...alone.leftOut);

      return { ...alone, scopes: { ...chosen.scopes, ...alone.scopes } };
    };

    const pushed = await pushScoped(invocation, project, { arm, target, deps, by, azure }, files, tickedPushChoices(diff, flags, asked, chosen.ticked), ask);

    if (pushed === null) return { target, applied: "nothing ticked" as const, leftOut };

    return { target, applied: pushed };
  });

  if (outcome.applied === null) io.stdout(inMargin("✓ Your files match Azure; nothing was sent.\n"));
  else if (outcome.applied === "nothing ticked" && outcome.leftOut.length > 0) printLeftOut(io, outcome.leftOut);
  else if (outcome.applied === "nothing ticked") io.stdout(inMargin("Nothing ticked; nothing was written.\n"));
  else io.stdout(inMargin(describePush(outcome.applied, outcome.target.name)));
}

/** What a push wrote: production's App's change (null when the push changed nothing there), the values put on the env holder, the notice of keys gone to Production alone, and what saving the keys' scopes has to say. */
type ScopedPush = { applied: EnvApplied | null; held: HeldWrite[]; notice: ReturnType<typeof scopeDefaultNotice> | null; saved: LinkNotice[] };

/** Where a push reads and writes: the ARM client, production's App, its deps, who writes, and the App's env as read. */
type PushAt = { arm: ArmClient; target: DeployedApp; deps: ArmDeps; by: EnvWriter; azure: AzureEnv };

/**
 * A push with each key's scopes: a key azine.json records
 * off Production stays off production's App; a new key gets its scopes
 * from `--scope`, else `ask` (a terminal's grid; one it gives none is
 * left out: neither written nor recorded), else those azine.json records
 * for it, else Production alone with the notice, and azine.json records
 * them; a key selected with other scopes than `--scope`'s, or named and
 * kept off Production, is refused before anything is written; the values a key has for
 * Preview or Development go on the env holder, which must be there:
 * NOT_DEPLOYED before anything is written when it isn't. A Function App's
 * keys take scopes too, a job's all but Preview. Null when nothing changes anywhere.
 */
async function pushScoped(invocation: Invocation, project: EnvProject, at: PushAt, files: EnvValue[], choices: EnvPushChoices, ask: ((added: string[]) => Promise<NewKeyScopes>) | null): Promise<ScopedPush | null> {
  const { arm, target, deps, by, azure } = at;
  const written = { at: new Date(deps.clock.now()).toISOString(), by };
  const recorded = recordedScopes(project);
  const onProduction = (name: string) => isOnProduction(recorded, name);
  // A key named with --keys that azine.json keeps off Production is left out, as the files' other such keys.
  const narrowed = (keys: EnvPushChoices["keys"], off: readonly string[]) => (keys === "all" && off.length === 0 ? keys : (keys === "all" ? files.map((key) => key.name) : keys).filter((name) => onProduction(name) && !off.includes(name)));
  const flag = scopeFlag(invocation.values);
  const selected = files.flatMap(({ name }) => (choices.keys === "all" || choices.keys.includes(name) ? [name] : []));
  const appName = scopedApp(project).name;

  // Named by --keys, or by --all with --scope: it would be left out without a word.
  if (choices.keys !== "all" || flag !== undefined) refuseOffProduction(appName, selected, recorded);

  const first = await pushDiff(azure, files.filter((key) => onProduction(key.name)), { ...choices, keys: narrowed(choices.keys, []) }, written);
  const added = first.summary.add;

  if (flag !== undefined) {
    // --all takes the differences; a key named counts unchanged too, as --scope asks for it where it may have no value.
    const taken = choices.keys === "all" ? [...added, ...first.summary.change] : selected;

    refuseOtherScopes(appName, "push", taken.filter((name) => recorded[name] !== undefined || !added.includes(name)), recorded, flag);
  }

  const answered = added.length === 0 || flag !== undefined || ask === null ? null : await ask(added);
  const scopes: KeyScopes = added.length === 0 ? {} : flag !== undefined ? sameScopes(added, flag) : answered !== null ? answered.scopes : Object.fromEntries(added.map((name) => [name, [...scopesOf(recorded, name)]]));
  const defaulted = flag === undefined && ask === null ? added.filter((name) => recorded[name] === undefined) : [];
  const notice = defaulted.length > 0 ? scopeDefaultNotice(defaulted, "no-terminal", keyScopesFor(project.app ?? {})) : (answered?.notice ?? null);
  // A key left out has no scopes here, so it is off Production too, and none of its values goes on the env holder.
  const off = added.filter((name) => !(scopes[name] ?? []).includes("production"));
  const push = off.length === 0 ? first : await pushDiff(azure, files.filter((key) => onProduction(key.name)), { ...choices, keys: narrowed(choices.keys, off) }, written);
  const values = (names: readonly string[]) => files.filter((key) => names.includes(key.name));
  // New keys by the scopes just chosen; changed ones by those azine.json records.
  const asked = [...heldWrites(target.app, values(added), scopes), ...heldWrites(target.app, values(push.summary.change), recorded)];
  const holder = asked.length === 0 ? null : await holderOf(arm, project.link);
  // A held value changed in Azure since azine wrote it is ENV_CONFLICT, as on the App.
  const held = holder === null ? [] : await heldPushWrites(holder.held, asked, choices);

  if (push.change === null && held.length === 0) return null;

  const applied = push.change === null ? null : await whileWorkingIf(invocation, applyingText(target), writeEnvChange(arm, deps, invocation.cloud, target, azure, push.change));

  if (holder !== null && held.length > 0) await writeHolder(arm, holder.id, { set: held }, written, null);

  const saved = added.length === 0 ? [] : await recordScopes(project, new Map(Object.entries(scopes)));

  return { applied, held, notice, saved };
}

/** The App's env as a push compares it with the files: without the keys that stand for another App's address, which its change leaves as they are. */
function comparedEnv(project: EnvProject, azure: AzureEnv): AzureEnv {
  return { ...azure, keys: withoutAddresses(project, azure.keys) };
}

/** Each key's scopes azine.json records for the App (`apps[].env`). */
function recordedScopes(project: EnvProject): KeyScopes {
  return withAddressScopes(project, project.app?.env ?? {});
}

/** The env holder's ID in the Link's Preview group. */
async function holderIdOf(arm: ArmClient, link: Link): Promise<string> {
  const group = await linkedPreviewGroup(arm, link);

  return envHolderId(arm, namingOf(link), { subscription: group.subscription, previewGroup: group.name });
}

/** The env holder's ID and values, once its GET finds it; NOT_DEPLOYED when it or the Preview group isn't there, nothing written (env commands never make them). */
async function holderOf(arm: ArmClient, link: Link): Promise<{ id: string; held: HeldValue[] }> {
  const id = await holderIdOf(arm, link);
  const held = await readHolder(arm, id, link.projectId);

  if (held === null) throw holderMissing(id);

  return { id, held };
}

/** azine.json with the App's keys' scopes recorded anew (`apps[].env`), and the addresses that began or ended (`apps[].addresses`); what the write has to say. */
async function recordScopes(project: EnvProject, scopes: ScopesChange, addresses: AddressChange = noAddressChange): Promise<LinkNotice[]> {
  const app = project.app;

  if (app === undefined || (scopes.size === 0 && Object.keys(addresses.set).length + addresses.ended.length === 0)) return [];

  const env = (current: KeyScopes | undefined): KeyScopes | undefined => {
    const next: KeyScopes = { ...current };

    for (const [name, entry] of scopes) {
      if (entry === undefined) delete next[name];
      else next[name] = [...entry];
    }

    return Object.keys(next).length === 0 ? undefined : next;
  };

  const apps = project.link.apps.map((entry) => (entry.name === app.name ? withFields(entry, { env: env(entry.env), addresses: changedAddresses(entry.addresses, addresses) }) : entry));

  const { notices } = await writeLink(project.root, { ...project.link, apps }, project.host);

  return notices;
}

/** The App as a scope refusal names it. */
function scopedApp(project: EnvProject): Parameters<typeof refuseMissingScope>[0] {
  return { ...project.app, name: plain(project.app?.name ?? project.link.name) };
}

/** `env pull --preview [branch]` of a job's keys: refused before anything is read; a pull's own flags in the hint. */
function refusePullScope(project: EnvProject, scope: PullScope): void {
  const place: EnvPlace = scope.scope === "branch" ? { kind: "branch", branch: scope.branch } : { kind: scope.scope };

  refuseMissingScope(scopedApp(project), place, { done: "nothing was written", hint: "run the same command without --preview for the Development values, or with --prod" });
}

/** `--scope` naming a scope the App's keys don't take: `env set` and `env push` refuse it before anything is written. */
function refuseScopeFlag(invocation: Invocation, project: EnvProject): void {
  const flag = scopeFlag(invocation.values);

  if (flag !== undefined) refuseMissingScopes(scopedApp(project), flag);
}

/** `env set --scope` for keys azine.json records with other scopes (refuseOtherScopes). */
function refuseRecordedScopes(invocation: Invocation, project: EnvProject, names: readonly string[]): void {
  const flag = scopeFlag(invocation.values);
  const recorded = recordedScopes(project);

  if (flag !== undefined) refuseOtherScopes(scopedApp(project).name, "set", names.filter((name) => recorded[name] !== undefined), recorded, flag);
}

/**
 * The keys set at one scope that production's App has and azine.json
 * doesn't name, a key made in the portal: Production's, so that recording
 * the scope just written keeps Production beside it.
 */
async function standingScopes(arm: ArmClient, target: DeployedApp, names: readonly string[], recorded: KeyScopes): Promise<KeyScopes> {
  const unrecorded = names.filter((name) => recorded[name] === undefined);

  if (unrecorded.length === 0) return {};

  const deployed = await readDeployedNames(arm, target);

  return sameScopes(unrecorded.filter((name) => deployed.includes(name)), ["production"]);
}

/** `stage` in an env command's `--json`: production for production's App, the branch's Preview for one branch, null for the all-Previews and Development values, which no one Stage has. */
async function stageJson(link: Link, place: EnvPlace): Promise<Stage | null> {
  if (place.kind === "all" || place.kind === "production") return productionStage;

  return place.kind === "branch" ? previewStage(link.projectId, place.branch) : null;
}

/** `scope` in an env command's `--json`: every scope a key has (`all`), or the one flag named; a branch is `preview`, its `stage` naming it. */
function scopeJson(place: EnvPlace): "all" | EnvScope {
  return place.kind === "all" ? "all" : place.kind === "branch" ? "preview" : place.kind;
}

/** The App's running Previews, as env writes them. */
async function runningPreviews(arm: ArmClient, link: Link, app: string): Promise<RunningPreview[]> {
  const found = await previewResources(arm, { projectId: link.projectId, groupId: (await linkedPreviewGroup(arm, link)).id }, app);

  return found.map((resource) => ({ stage: resource.stage, target: { target: resource.target, id: resource.id, name: nameOf(resource.id), app, projectId: link.projectId } }));
}

/** Whether a branch has values of its own on the holder or a Preview (of any App) in the Preview group: what a branch named with `--preview <branch>` needs. */
async function branchKnown(arm: ArmClient, link: Link, held: readonly HeldValue[], branch: string): Promise<boolean> {
  if (held.some((value) => value.place.scope === "branch" && value.place.branch === branch)) return true;

  const previews = await previewResources(arm, { projectId: link.projectId, groupId: (await linkedPreviewGroup(arm, link)).id }, null);

  return previews.some((resource) => resource.stage.branch === branch);
}

/**
 * NOT_DEPLOYED for `--preview <branch>` naming a branch with neither a
 * Preview (of any App) nor values of its own on the holder: a mistyped
 * branch fails. `env set` doesn't ask: it may give a
 * branch its value before its Preview exists.
 */
async function refuseUnknownBranch(arm: ArmClient, link: Link, held: readonly HeldValue[], branch: string): Promise<void> {
  if (await branchKnown(arm, link, held, branch)) return;

  throw new AzineError("NOT_DEPLOYED", `${plain(branch)} has no Preview and no env values of its own; nothing was read or written`, {
    hint: "run azine preview ls for the branches with a Preview, or azine env set KEY --preview <branch> to give a branch its own value",
    details: { branch },
  });
}

/**
 * INVALID_ARGUMENTS `branch-is-a-key`: off a
 * terminal, `env set --preview <word>` took as its branch a word that is a
 * key on stdin, or a branch with neither a Preview nor values of its own.
 * At a terminal the refusal of a value taken as a flag's (`tookPositional`) names the slip, and a branch may get
 * its value before its first Preview.
 */
function branchIsAKey(branch: string, why: "key" | "no-preview"): AzineError {
  const word = plain(branch);
  const everyPreview = "pipe it to azine env set --preview with no branch after it";
  const details = { reason: "branch-is-a-key", branch };

  return why === "key"
    ? new AzineError("INVALID_ARGUMENTS", `--preview took ${word} as its branch, and ${word} is a key on stdin; nothing was written`, { hint: `to set ${word} on every Preview, ${everyPreview}; at a terminal, azine env set ${word} --preview`, details })
    : new AzineError("INVALID_ARGUMENTS", `--preview took ${word} as its branch, and ${word} has no Preview; nothing was written`, {
        hint: `run azine preview ls for the branches with a Preview; to set a key on every Preview, ${everyPreview}; at a terminal, azine env set KEY --preview ${word} gives a branch its value before its first deploy`,
        details,
      });
}

/** What a scoped `env set` or `env rm` did, and its notices: keys gone to Production alone, an address begun or ended. */
type ScopedOutcome = { target: DeployedApp; applied: ScopedApplied; notices: EnvNotice[] };

/**
 * `env set` and `env rm` on the App's keys (a Container App's secrets, a
 * Function App's app settings), by scope: with no scope
 * flag every place each key applies, else the one scope. A key `env set` gives with no scopes yet gets them as an upload
 * does: `--scope`'s for every key azine.json has none for; at a terminal
 * the grid for those production's App doesn't have either, a key left with
 * no scope there left out; else
 * Production alone, with the notice naming the keys the write added.
 * azine.json records the scopes once written.
 */
async function applyScoped(invocation: Invocation, project: EnvProject, command: "env set" | "env rm", wanted: EnvEdit, place: EnvPlace): Promise<void> {
  const { io } = invocation;
  const recorded = recordedScopes(project);
  const unrecorded = command === "env set" && place.kind === "all" ? wanted.set.map((key) => key.name).filter((name) => recorded[name] === undefined) : [];
  const flag = scopeFlag(invocation.values);
  const cancelled = new Cancelled("Cancelled.", "Nothing was written.");

  const outcome = await onApp(invocation, project, command, async (arm, target, deps, by) => {
    const holder = await holderIdOf(arm, project.link);

    // env rm needs a branch azine knows; off a terminal env set does too, so a key taken as the branch writes nothing.
    if (place.kind === "branch" && (command === "env rm" || !invocation.interactive)) {
      const held = await readHolder(arm, holder, project.link.projectId);

      if (held === null) throw holderMissing(holder);

      if (command === "env rm") await refuseUnknownBranch(arm, project.link, held, place.branch);
      else if (!(await branchKnown(arm, project.link, held, place.branch))) throw branchIsAKey(place.branch, "no-preview");
    }

    // At a terminal the grid asks for the keys new to production's App too, its columns read with them (Production alone without the
    // env holder); off one they go to Production alone, so nothing is read first.
    const asking = unrecorded.length > 0 && flag === undefined && invocation.interactive;
    const unread: [string[], GridColumns | null] = [[], null];
    const [onProduction, grid] = asking ? await whileWorking(io, `Reading ${target.name}'s env in Azure…`, Promise.all([readDeployedEnv(arm, target).then((env) => env.keys.map((key) => key.name)), gridColumns(arm, project)])) : unread;
    const fresh = unrecorded.filter((name) => !onProduction.includes(name));
    const asked = grid !== null && fresh.length > 0 ? await askNewKeys(io, fresh, grid, { confirm: "set", app: project.app?.name }, cancelled) : null;
    const edit = editWithout(wanted, asked?.leftOut ?? []);

    if (asked !== null && edit.set.length + edit.remove.length === 0) return { leftOut: asked.leftOut };

    // Preview's or Development's value alone, by a scope flag or a --scope without prod: what production's App has already is Production's too.
    const offProduction = place.kind === "preview" || place.kind === "development" || (flag !== undefined && !flag.includes("production"));
    const standing = offProduction ? await standingScopes(arm, target, edit.set.map((key) => key.name), recorded) : {};

    if (flag !== undefined) refuseOtherScopes(scopedApp(project).name, "set", Object.keys(standing), standing, flag);

    const ending = await endingAddresses(arm, project, edit, place);
    const chosen: KeyScopes = { ...(flag !== undefined ? sameScopes(unrecorded, flag) : asked?.scopes), ...ending.scopes };
    const scopes: KeyScopes = { ...recorded, ...standing, ...chosen };
    const previews = reachesPreviews(edit, place, scopes) ? await runningPreviews(arm, project.link, target.app) : [];
    const { addressIn } = await workedOut(project, project.app?.addresses, previews);
    const applying = applyScopedEdit(arm, deps, invocation.cloud, { production: target, holder, projectId: project.link.projectId, previews, scopes, addressIn }, edit, place, by);
    const applied = await whileWorkingIf(invocation, applyingText(target), applying);
    // Off a terminal with no --scope: the keys the write added anywhere went to Production alone.
    const defaulted = flag === undefined && !invocation.interactive ? unrecorded.filter((name) => applied.keys.add.includes(name)) : [];

    const notice = defaulted.length === 0 ? (asked?.notice ?? null) : scopeDefaultNotice(defaulted, "no-terminal", keyScopesFor(project.app ?? {}));

    return { target, applied, notices: [...(notice === null ? [] : [notice]), ...ending.notices], addresses: ending.change, after: scopesAfter(edit, place, scopes, { ...chosen, ...sameScopes(defaulted, ["production"]) }) };
  });

  if ("leftOut" in outcome) {
    printLeftOut(io, outcome.leftOut);

    return;
  }

  const saved = await recordScopes(project, outcome.after, outcome.addresses);

  await printScoped(invocation, project, { ...outcome, notices: [...outcome.notices, ...saved] }, place);
}

/** What a scoped `env set` or `env rm` prints with `--json`: the App, its Stage and scope, the keys by name, production's App's change, the env holder's keys by scope when there are any, each running Preview changed, and the notices. */
type ScopedJson = ReturnType<typeof appJson> & EnvChangeSummary & {
  stage: Stage | null;
  scope: "all" | EnvScope;
  applied: EnvApplied["applied"];
  revision: string | null;
  held?: HeldByScope;
  heldRemoved?: HeldByScope;
  previews: (ReturnType<typeof appJson> & EnvApplied & { stage: PreviewStage })[];
  notices: EnvNotice[];
};

/** Prints what a scoped change did, as `--json` or as a person reads it. */
async function printScoped(invocation: Invocation, project: EnvProject, { target, applied, notices: said }: ScopedOutcome, place: EnvPlace): Promise<void> {
  const { io } = invocation;
  const production = applied.production ?? nothingApplied;
  const written = applied.keys;
  const notices: EnvNotice[] = [...said, ...shellNameNotices([...written.add, ...written.change]), ...buildNotices];

  if (invocation.json) {
    const output: ScopedJson = { ...appJson(target), stage: await stageJson(project.link, place), scope: scopeJson(place), ...written, applied: production.applied, revision: production.revision, previews: [], notices: [] };
    const heldSet = heldByScope(applied.held.set);
    const heldRemoved = heldByScope(applied.held.remove);

    // held and heldRemoved: the keys set and taken off on the env holder, by scope, there only when there are any (as env push's held).
    if (heldSet !== null) output.held = heldSet;

    if (heldRemoved !== null) output.heldRemoved = heldRemoved;

    output.previews = applied.previews.map((entry) => ({ stage: entry.stage, ...appJson(entry.target), ...entry.applied }));
    output.notices = notices;
    // env rm prints the same type; env edit, which also ends here, has no --json.
    printJson(io, "env set", output);

    return;
  }

  const noticeLines = notices.flatMap((entry) => (entry.kind === "build-env-next-deploy" ? [] : [`  ! ${plain(entry.message)}`]));
  const onlyProduction = applied.held.set.length + applied.held.remove.length + applied.previews.length === 0 && place.kind !== "branch";

  if (onlyProduction) {
    io.stdout(inMargin(`${[describeApplied(production, target.name), ...noticeLines, `  ${buildNotice}`].join("\n")}\n`));

    return;
  }

  io.stdout(inMargin(`${[...describeScoped(applied, target.name, place), ...noticeLines, `  ${buildNotice}`].join("\n")}\n`));
}

/** A scoped change as a person reads it: where it went, each key, then the revisions restarted or made. */
function describeScoped(applied: ScopedApplied, app: string, place: EnvPlace): string[] {
  const { keys } = applied;
  const lines = [...keys.add.map((name) => `+ ${plain(name)}`), ...keys.change.map((name) => `~ ${plain(name)}`), ...keys.remove.map((name) => `- ${plain(name)}`)];
  const touched = [...applied.held.set, ...applied.held.remove];
  const productionWritten = applied.production !== null && applied.production.applied !== "nothing";

  const where =
    place.kind === "branch"
      ? `${plain(place.branch)}'s own Preview value`
      : [productionWritten ? "Production" : null, applied.previews.length > 0 || touched.some((value) => value.place.scope === "preview") ? "Preview" : null, touched.some((value) => value.place.scope === "development") ? "Development" : null]
          .filter((entry) => entry !== null)
          .join(", ");

  const applies = [...(productionWritten && applied.production !== null ? [applied.production] : []), ...applied.previews.map((entry) => entry.applied)];
  const revisions = (how: EnvApplied["applied"]) => applies.flatMap((entry) => (entry.applied === how && entry.revision !== null ? [plain(entry.revision)] : []));
  const restarted = revisions("restart");
  const made = revisions("revision");
  const noPreview = place.kind === "branch" && applied.previews.length === 0 && keys.remove.length === 0 ? [`  ${plain(place.branch)} has no Preview yet; its first deploy gets this value`] : [];

  return [
    `✓ ${plural(lines.length, "key")} changed in ${plain(app)}${where === "" ? "" : ` · ${where}`}`,
    ...lines.map((line) => `    ${line}`),
    ...(restarted.length === 0 ? [] : [`  Restarted  ${restarted.join(" · ")}`]),
    ...(made.length === 0 ? [] : [`  New revision  ${made.join(" · ")}`]),
    ...noPreview,
  ];
}

/** `work`, under the working line at a terminal. */
function whileWorkingIf<T>(invocation: Invocation, text: string, work: Promise<T>): Promise<T> {
  return invocation.interactive ? whileWorking(invocation.io, text, work) : work;
}

/** What a push did, as a person reads it: production's change, then the env holder's values, then the notices. */
function describePush(pushed: ScopedPush, app: string): string {
  const heldNames = [...new Set(pushed.held.map((value) => value.name))];
  const heldLines = heldNames.length === 0 ? [] : [`✓ ${plural(heldNames.length, "key")} on the env holder · ${heldScopesText(pushed.held)}`, ...heldNames.map((name) => `    ${plain(name)}`)];
  const notice = [...(pushed.notice === null ? [] : [pushed.notice]), ...pushed.saved].map(({ message }) => `  ! ${plain(message)}`);

  if (pushed.applied === null) return `${[...heldLines, ...notice].join("\n")}\n`;

  return `${describeWrite(pushed.applied, app)}${[...heldLines, ...notice].map((line) => `${line}\n`).join("")}`;
}

/** The scopes held values went to, as the columns name them. */
function heldScopesText(held: readonly HeldWrite[]): string {
  const scopes = new Set(held.map((value) => value.place.scope));

  return [scopes.has("preview") ? "Preview" : null, scopes.has("development") ? "Development" : null].filter((entry) => entry !== null).join(", ");
}

/**
 * `azine env push --env-file <path>… --keys A,B | --all`: the named keys'
 * differences from Azure (every one with `--all`), written in one change;
 * a selected key changed or created in Azure since azine wrote it is
 * ENV_CONFLICT unless `--env-keep-remote` or `--env-overwrite` covers it,
 * and `--prune-env` deletes keys azine wrote that the files lack. The
 * flags and files are checked before anything else: one missing is refused.
 */
async function pushNamed(invocation: Invocation): Promise<void> {
  const paths = stringValues(invocation.values, "env-file");

  if (paths.length === 0) {
    throw new AzineError("INVALID_ARGUMENTS", "azine env push needs the env files to push: name each with --env-file; nothing was written", {
      hint: "run azine env push --env-file .env.production, repeating --env-file for several files, a later one winning",
    });
  }

  const choices = pushChoicesOf(invocation);
  const read = await readNamedEnvFiles(invocation.io.cwd, paths, "azine env push");
  // Which App, so its files are read as its Target keeps env: a Function App's PORT is a key.
  const project = await linkedProject(invocation, "env push");

  refuseScopeFlag(invocation, project);

  refuseNamedAddress(project, choices.keys, "push");

  const files = withoutAddresses(project, pushedKeys(project, read)).map(({ name, value }) => ({ name, value }));
  const { target, pushed } = await onApp(invocation, project, "env push", async (arm, found, deps, by) => ({ target: found, pushed: await pushScoped(invocation, project, { arm, target: found, deps, by, azure: comparedEnv(project, await readDeployedEnv(arm, found)) }, files, choices, null) }));
  const applied = pushed?.applied ?? nothingApplied;
  const held = pushed?.held ?? [];
  const notice = pushed?.notice ?? null;

  if (invocation.json) {
    // held: the keys put on the env holder, by scope, there only when there are any.
    const heldJson = held.length === 0 ? {} : { held: { preview: held.flatMap((value) => (value.place.scope === "preview" ? [value.name] : [])), development: held.flatMap((value) => (value.place.scope === "development" ? [value.name] : [])) } };

    const notices: EnvNotice[] = [...(notice === null ? [] : [notice]), ...(pushed?.saved ?? []), ...appliedNotices(applied)];

    printJson(invocation.io, "env push", { ...appJson(target), stage: productionStage, ...applied, ...heldJson, notices });

    return;
  }

  invocation.io.stdout(inMargin(pushed === null ? describeWrite(applied, target.name) : describePush(pushed, target.name)));
}

/** A push that changed nothing on production's App. */
const nothingApplied: EnvApplied = { add: [], change: [], remove: [], applied: "nothing", revision: null };

/** What a write did and its notices, as a person reads them after it. */
function describeWrite(applied: EnvApplied, app: string): string {
  const notShell = shellNameNotices([...applied.add, ...applied.change]).map((notice) => `  ! ${plain(notice.message)}`);

  return `${[describeApplied(applied, app), ...notShell, `  ${buildNotice}`].join("\n")}\n`;
}

/** What an applied change did: where, then each key changed on a line of its own. */
function describeApplied(applied: EnvApplied, app: string): string {
  const keys = [
    ...applied.add.map((name) => `+ ${plain(name)}`),
    ...applied.change.map((name) => `~ ${plain(name)}`),
    ...applied.remove.map((name) => `- ${plain(name)}`),
  ];

  if (applied.applied === "nothing") return "✓ Nothing to change: every key already has that value.";

  // A Function App has no revision: Azure restarts it for the change.
  const how = applied.applied === "restart" ? (applied.revision === null ? "restarted" : `restarted ${plain(applied.revision)}`) : `new revision ${plain(applied.revision ?? "")}`;

  return [`✓ ${plural(keys.length, "key")} changed in ${plain(app)} · ${how}`, ...keys.map((key) => `    ${key}`)].join("\n");
}

/** The file a pull writes, named from `cwd`: the one `--env-file` names, else the App's own by its framework (`.env.local` or `.env`), wherever the command runs. */
function pulledInto(cwd: string, flags: PullFlags, project: EnvProject): string {
  return flags.file ?? appPulledEnvFile(cwd, project.root, appPath(project), project.app?.framework);
}

/** The scope a pull writes, as a person reads it: `Development`, `Production`, `Preview`, or `<branch>'s Preview`. */
function pullScopeWords(scope: PullScope): string {
  return scope.scope === "branch" ? `${scope.branch}'s Preview` : scopeNames[scope.scope];
}

/**
 * What a pull reads: production's App's values with
 * `--prod`, else the env holder's for the scope. A holder that isn't there
 * is NOT_DEPLOYED, as is a branch with neither a Preview nor values of its
 * own, so a mistyped branch pulls nothing.
 */
async function readPullSource(invocation: Invocation, project: EnvProject, scope: PullScope): Promise<{ target: DeployedApp; source: PullSource }> {
  return withApp(invocation, project, async (arm, target) => {
    if (scope.scope === "production") {
      const source = await whileWorkingIf(invocation, `Reading ${target.name}'s env in Azure…`, readDeployedValues(arm, target));

      return { target, source: { ...source, keys: withoutAddresses(project, source.keys) } };
    }

    const id = await holderIdOf(arm, project.link);
    const held = await whileWorkingIf(invocation, `Reading the ${pullScopeWords(scope)} values in Azure…`, readHolder(arm, id, project.link.projectId));
    const holder = nameOf(id);

    if (held === null) {
      throw new AzineError("NOT_DEPLOYED", `The env holder ${holder} isn't there, so there are no ${pullScopeWords(scope)} values to pull; nothing was written`, {
        hint: "pull production's values with --prod, or deploy a Preview first (azine deploy --preview)",
        details: { resource: id },
      });
    }

    if (scope.scope === "branch" && !(await branchKnown(arm, project.link, held, scope.branch))) {
      throw new AzineError("NOT_DEPLOYED", `${scope.branch} has no Preview and no values of its own on the env holder; nothing was written`, {
        hint: "check the branch's name with azine preview ls, or pull every Preview's values with --preview alone",
        details: { branch: scope.branch },
      });
    }

    // An address is no value for a file; a Development value, or a branch's own over the address, is.
    const branchs = scope.scope === "branch" ? previewValues(held, target.app, scope.branch).own : [];
    const values = pulledValues(held, target.app, scope).filter((value) => scope.scope === "development" || branchs.includes(value.name) || !isAddress(project, value.name));

    return { target, source: { store: targetNamed(target.target).env.store, keys: values.map((value) => ({ ...value, secret: null })) } };
  });
}

/** Why a pull can't make the file `path` typed for it: something is there already, or its folder isn't. Null when it can. */
async function newFileProblem(cwd: string, path: string): Promise<string | null> {
  const there = await stat(resolve(cwd, path)).catch(() => null);

  if (there !== null) return there.isDirectory() ? `${plain(path)} is a folder; name a file` : `${plain(path)} exists too; name a file that doesn't`;

  const folder = await stat(dirname(resolve(cwd, path))).catch(() => null);

  return folder?.isDirectory() === true ? null : `There is no folder ${plain(dirname(path))}; name a file in one that is there`;
}

/** ENV_FILE_NOT_IGNORED for `file`: a value pulled would be one `git add` away from a commit. */
function notIgnored(file: string, scope: PullScope): AzineError {
  return new AzineError("ENV_FILE_NOT_IGNORED", `git doesn't ignore ${file}, so the ${pullScopeWords(scope)} values pulled into it could be committed; nothing was written`, {
    hint: `add ${file} to .gitignore, then run azine env pull again`,
    details: { file },
  });
}

/** Writes a pull's text to `file`; a new file is readable by its owner only, as it holds secret values. */
async function writePulled(folder: string, file: string, text: string): Promise<void> {
  await writeFile(resolve(folder, file), text, { mode: 0o600 });
}

/** What a skipped key's reason means, for a person. */
const skippedReasons = { "key-vault-reference": "a Key Vault reference azine can't read", "not-writable": "no env file line reads its value back unchanged" } as const;

/** A pull's lines for a person: the file written, each key written into it on a line of its own, and each key skipped. */
function describePulled(file: string, pulled: EnvPullDiff): string[] {
  const keys = [...pulled.add.map((name) => `+ ${plain(name)}`), ...pulled.change.map((name) => `~ ${plain(name)}`)];
  const first = keys.length === 0 ? [`✓ Nothing to pull: ${plain(file)} has Azure's values; nothing was written.`] : [`✓ ${plural(keys.length, "key")} written to ${plain(file)}`, ...keys.map((key) => `    ${key}`)];

  return [...first, ...pulled.skipped.map((entry) => `  skipped ${plain(entry.name)}: ${skippedReasons[entry.reason]}`)];
}

/**
 * `azine env pull`: the values of the keys chosen, Development's unless
 * `--prod` or `--preview [branch]` names another scope,
 * written into the App's `.env.local` or `.env` (by its framework) or
 * the file `--env-file` names. At a terminal: for a
 * file that exists, update it or save to a new one (unless `--update`),
 * then the checklist of the keys the file chosen lacks or has otherwise
 * (unless `--keys` or `--all` chose), and for a file git doesn't
 * ignore, add it to `.gitignore` or cancel. Takes no lock: it writes nothing to Azure.
 */
export async function envPull(invocation: Invocation): Promise<void> {
  if (!invocation.interactive) {
    await pullNamed(invocation);

    return;
  }

  const { io } = invocation;
  const flags = pullFlagsOf(invocation);
  const { project, pullFile, local } = await pullTarget(invocation, flags);
  const cancelled = new Cancelled("Cancelled.", "Nothing was written.");

  const { source: azure } = await readPullSource(invocation, project, flags.scope);

  // A key --keys names that the App lacks is refused, even with nothing to pull.
  if (flags.keys !== null) checkPullKeys(azure, flags.keys);

  const diff = envPullDiff(azure, local);
  const selected = (name: string) => flags.keys === null || flags.keys === "all" || flags.keys.includes(name);

  if (![...diff.add, ...diff.change].some(selected)) {
    io.stdout(inMargin(`${describePulled(pullFile, { add: [], change: [], skipped: diff.skipped.filter((entry) => selected(entry.name)) }).join("\n")}\n`));

    return;
  }

  // Where before what: the checklist compares with the file written into, a new one lacking every key.
  const update = local === null || flags.update ? "update" : await askExistingFile(invocation, pullFile, flags.keys === null, cancelled);
  const file = update === "update" ? pullFile : await askNewFile(invocation, (path) => newFileProblem(io.cwd, path), cancelled);
  const into = update === "update" ? local : null;
  const intoValues = into === null ? [] : parseEnvFiles([into]).keys;
  const chosen = flags.keys ?? (await askPullKeys(invocation, pullScopeWords(flags.scope), file, pullRows(envPullDiff(azure, into), intoValues, azure), cancelled));

  if (chosen.length === 0) {
    io.stdout(inMargin("Nothing ticked; nothing was written.\n"));

    return;
  }

  const pulled = pullDiff(azure, into, chosen);
  const ignored = await gitIgnores(io.cwd, file, io.env);

  if (ignored === false) {
    await confirm(io, `git doesn't ignore ${plain(file)}. Add it to .gitignore?`, cancelled);
    await addToGitignore(io.cwd, file);

    if ((await gitIgnores(io.cwd, file, io.env)) === false) throw notIgnored(file, flags.scope);
  }

  await writePulled(io.cwd, file, pulled.text);
  io.stdout(inMargin(`${[...describePulled(file, pulled), ...(ignored === false ? [`  added ${plain(file)} to .gitignore`] : [])].join("\n")}\n`));
}

/**
 * `azine env pull --keys A,B | --all [--prod | --preview [branch]] [--env-file <path>] [--update]`:
 * refused before Azure is read when the file exists without `--update`
 * (ENV_FILE_EXISTS) or git doesn't ignore it (ENV_FILE_NOT_IGNORED). The
 * JSON names keys, never a value.
 */
async function pullNamed(invocation: Invocation): Promise<void> {
  const { io } = invocation;
  const flags = pullFlagsOf(invocation);
  const keys = pullKeysOf(flags);
  const { project, pullFile, local } = await pullTarget(invocation, flags);

  if (local !== null && !flags.update) {
    throw new AzineError("ENV_FILE_EXISTS", `${pullFile} exists; nothing was written`, {
      hint: `run azine env pull again with --update to replace only the keys pulled in ${pullFile}, or with --env-file naming a file that doesn't exist`,
      details: { file: pullFile },
    });
  }

  if ((await gitIgnores(io.cwd, pullFile, io.env)) === false) throw notIgnored(pullFile, flags.scope);

  const { target, source: azure } = await readPullSource(invocation, project, flags.scope);
  const pulled = pullDiff(azure, local, keys);
  const written = [...pulled.add, ...pulled.change].toSorted();

  if (written.length > 0) await writePulled(io.cwd, pullFile, pulled.text);

  if (invocation.json) {
    printJson(io, "env pull", { ...appJson(target), file: pullFile, written, skipped: pulled.skipped });

    return;
  }

  io.stdout(inMargin(`${describePulled(pullFile, pulled).join("\n")}\n`));
}
