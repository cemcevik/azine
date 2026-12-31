import { printJson } from "./json-print.ts";
import { appResourceName, ArmClient, AzineError, destroyChangesAzure, goneImagePreviews, graphClient, linkedPreviewGroup, namingOf, plain, planPreviewLogins, plural, previewLeftovers, previewNames, previewRegistry, previewRepositories, projectOf, pushedRecently, readPreviews, recentPushMinutes, takeOffLeftovers } from "@azine/engine";

import { previewRemovalLogins } from "./preview-access.tsx";
import { DeployLog } from "./deploy-log.ts";
import { inProgress, lastStopped, redirectUriKept, runningDeploy } from "./deploy-state.ts";
import { RegistryClient } from "./build/registry.ts";
import { commands } from "./commands.ts";
import { armDeps } from "./deps.ts";
import { originBranches } from "./git.ts";
import { readLink } from "./link.ts";
import { loginForSubscription } from "./login/project.ts";
import { envCommandInProgress, envCommandRunning } from "./project-lock.ts";
import { deployedWords } from "./preview-ls.ts";
import { callbackLabel, planRemoval, printRemovalFinish, registrationWords, removalFinishText, runRemoval } from "./preview-rm.tsx";
import { printContinuing } from "./run-in-driver.ts";
import { tick } from "./tui/checklist.tsx";
import { Cancelled, Dim, Line, Styled, printLines } from "./tui/look.tsx";
import { duration } from "./tui/time.ts";

import type { Invocation, Io } from "./cli.ts";
import type { DeployNotice, DestroyResult } from "./deploy-state.ts";
import type { Login } from "./login/logins.ts";
import type { DestroyPlan, Leftovers, Link, PreviewApp, PreviewRow, PreviewStage, RegistrationNaming } from "@azine/engine";

// `azine preview prune`: the Previews whose branch is gone from `origin`, as
// `git ls-remote --heads origin` lists its branches, offered as a
// checklist with every row ticked, or all removed with --yes. Each ticked
// Preview goes as `preview rm --branch` removes it, one after another.

/**
 * What `preview prune --json` prints: each removal's result, as `preview rm
 * --json` gives it, and the Previews kept because their branch is on
 * origin; `redirectUris`, the callbacks of gone Previews it took off, and
 * with nothing to prune notice `redirect-uri-kept` for each one the
 * registration refused; `images`, those of gone
 * Previews it deleted, and notice `preview-images-unreachable` on a private
 * registry; notice `prune-skipped-recent` naming the
 * repositories of gone Previews it kept, pushed in the last 30 minutes.
 */
type PruneOutput = { removed: DestroyResult[]; kept: PreviewStage[]; redirectUris?: { uri: string; registration: string }[]; images?: GoneWiped[]; notices?: DeployNotice[] };

/** A gone Preview's images the prune deleted: its name, the registry, the repositories and how many images went. */
type GoneWiped = { preview: string; registry: string; repositories: string[]; deleted: number };

/** A gone Preview's images the prune kept, one of them pushed in the last 30 minutes: its name and its repositories. */
type GoneRecent = { preview: string; repositories: string[] };

/** What the prune did with gone Previews' images: those it deleted, those it kept as just pushed, and a private registry's name, whose images it can't reach. */
type GoneImagesOff = { wiped: GoneWiped[]; recent: GoneRecent[]; unreachable: string | null };

/** A gone Preview's callback the prune took off, or kept because the registration refused it: `registration` its name, `words` as the screens say it. */
type UriLine = { uri: string; registration: string; words: string; removed: boolean };

/** The hint when there is no remote named `origin`. */
const noOriginHint = "run azine preview rm --branch <name> to remove one Preview by name. azine preview prune compares the Previews with the branches on origin";

/** `azine preview prune`: removes the Previews whose branch is gone from origin, those ticked or, with --yes, all. */
export async function previewPrune(invocation: Invocation): Promise<void> {
  const { io } = invocation;
  const link = await readLink(io.cwd, io);

  if (link === null) throw new AzineError("NOT_LINKED", "No azine.json in this folder: azine preview prune removes Previews of the Project a folder is linked to");

  // git first: a folder with no origin is refused before any read of Azure.
  const remote = await originBranches(io.cwd, io.env);

  if ("reason" in remote) {
    if (remote.reason === "no-origin") throw new AzineError("INVALID_ARGUMENTS", "this folder's git repository has no remote named origin, so azine can't tell which branches are gone", { hint: noOriginHint });

    throw new AzineError("NETWORK_UNREACHABLE", `git ls-remote --heads origin failed${remote.message === "" ? "" : `: ${remote.message}`}`, {
      hint: "check that git fetch origin works in this folder, then run azine preview prune again; nothing was deleted",
    });
  }

  // One deploy or destroy of a Project at a time on this machine.
  const running = await runningDeploy(io, link.projectId);

  if (running !== null) throw inProgress(running, "destroy");

  const holder = await envCommandRunning(io, link.projectId);

  if (holder !== null) throw envCommandInProgress(holder, "preview prune", link.name);

  const login = await loginForSubscription(invocation, projectOf(link), link.stages.production.subscription);
  const arm = new ArmClient(armDeps(invocation, login.credential), invocation.cloud);
  const group = await linkedPreviewGroup(arm, link);
  const previews = await readPreviews(arm, { projectId: link.projectId, groupId: group.id }, link.apps.map((app) => app.name));

  const onOrigin = new Set(remote.branches);
  const gone = previews.filter((row) => !onOrigin.has(row.stage.branch));
  const kept = previews.filter((row) => onOrigin.has(row.stage.branch));

  // Redirect URIs whose Preview is gone: the first removal takes them off, a removal having kept them before.
  const naming = namingOf(link);
  const leftovers = previewLeftovers(previews, await Promise.all(link.apps.map((entry) => appResourceName(naming, entry))), await previewNames(naming));

  if (gone.length === 0) {
    // Nothing to prune still takes off gone Previews' images and callbacks, with no question: azine's own, of Previews that are gone.
    const images = await goneImagesOff(invocation, link, login, arm, previews);
    const uris = await takeOffKept(invocation, link, login, leftovers);

    if (invocation.json) {
      const output: PruneOutput = { removed: [], kept: kept.map((row) => row.stage), ...goneFields(uris, images, true) };

      printJson(io, "preview prune", output);
    } else if (invocation.interactive) printRemovalFinish(io, ["No Preview to prune", ": every Preview's branch is on origin"], pruneFacts([], [], [], uris, images));
    else io.stdout(removalFinishText("No Preview to prune: every Preview's branch is on origin", pruneFacts([], [], [], uris, images)));

    return;
  }

  const ticked = await chosen(invocation, gone, remote.branches.length);
  const left = gone.filter((row) => !ticked.includes(row));

  // Gone Previews' images before any removal: a registry that refuses ends the prune with nothing removed.
  const images = await goneImagesOff(invocation, link, login, arm, previews);

  const continues = await lastStopped(io, link.projectId, "destroy");

  printContinuing(invocation, "destroy", continues);

  const startedAt = io.clock.now();
  const removed: DestroyResult[] = [];
  const uris: UriLine[] = [];

  for (const [index, row] of ticked.entries()) {
    const log = new DeployLog(invocation);
    const { plan } = await planRemoval(invocation, link, row.stage, login, log, index === 0 ? leftovers : undefined);

    // Gone since it was listed (another machine removed it): nothing to run.
    if (!destroyChangesAzure(plan)) continue;

    const before = removed.length;

    await runRemoval(invocation, {
      projectId: link.projectId,
      plan,
      log,
      login,
      // Where the last destroy stopped is carried on by the first removal alone.
      continues: index === 0 ? continues : null,
      finishAtTerminal: (result) => removed.push(result),
      finishOffTerminal: (result) => {
        removed.push(result);
      },
    });

    // A person detached from the removal: it goes on in the background, and the next would be refused while it runs.
    if (removed.length === before) return;

    uris.push(...removalUris(plan, removed.at(-1), naming));
  }

  if (invocation.json) {
    const output: PruneOutput = { removed, kept: kept.map((row) => row.stage), ...goneFields(uris, images, false) };

    printJson(io, "preview prune", output);

    return;
  }

  const finish = pruneFacts(removed, kept, left, uris, images);

  if (invocation.interactive) printRemovalFinish(io, [`Removed ${plural(removed.length, "Preview")}`, ` in ${duration(io.clock.now() - startedAt)}`], finish);
  else io.stdout(removalFinishText(`Removed ${plural(removed.length, "Preview")}`, finish));
}

/**
 * The Previews to remove: with --yes every one whose branch is gone; at a
 * terminal the checklist, every row ticked; without one and without
 * --yes, CONFIRM_REQUIRED naming them.
 */
async function chosen(invocation: Invocation, gone: PreviewRow[], branches: number): Promise<PreviewRow[]> {
  const { io } = invocation;

  if (invocation.values.yes === true) return gone;

  if (!invocation.interactive) {
    throw new AzineError("CONFIRM_REQUIRED", `azine preview prune deletes ${plural(gone.length, "Preview")} whose branch is gone from origin; it goes ahead only with --yes`, {
      hint: commands["preview prune"].errors.CONFIRM_REQUIRED,
      details: { previews: gone.map((row) => row.stage) },
    });
  }

  printLines(
    io,
    <Line mark="ok">
      <Styled bold>Branches on origin</Styled>
      {`  ${branches}`}
      <Dim> · from git ls-remote</Dim>
    </Line>,
  );

  const appsWidth = Math.max(...gone.map((row) => appNames(row).length)) + 3;
  const now = io.clock.now();

  const keys = await tick(
    io,
    {
      title: "Remove these Previews?",
      subtitle: "their branch is gone from origin",
      // The apps' column a space further from the branches.
      rows: gone.map((row) => ({ key: row.stage.name, label: row.stage.branch, detail: ` ${appNames(row).padEnd(appsWidth)}${lastDeployed(row, now, io)}` })),
      ticked: gone.map((row) => row.stage.name),
      confirm: "remove",
      escape: "cancel",
      needsOne: true,
    },
    (names) => (
      <Line mark="ok">
        <Styled bold>Removing</Styled>
        {`  ${gone.flatMap((row) => (names.includes(row.stage.name) ? [plain(row.stage.branch)] : [])).join(", ")}`}
      </Line>
    ),
    new Cancelled("Aborted.", "Nothing was deleted."),
  );

  return gone.filter((row) => keys.includes(row.stage.name));
}

/** A Preview's Apps: `web, api`. */
function appNames(row: PreviewRow): string {
  return row.apps.map((app) => plain(app.name)).join(", ");
}

/** When the Preview was last deployed, its latest App's, as `preview ls` says it (`deployed Mon 23 Nov 10:12 CET`); nothing when Azure doesn't say. */
function lastDeployed(row: PreviewRow, now: number, io: Pick<Io, "clock">): string {
  const at = (app: PreviewApp) => (app.lastDeploy === null ? Number.NEGATIVE_INFINITY : Date.parse(app.lastDeploy.at));
  const latest = row.apps.toSorted((a, b) => at(b) - at(a))[0];

  return latest === undefined ? "" : deployedWords(latest, now, io);
}

/**
 * The finish's lines after its title, each with its own word: one Kept group (the Previews kept and why,
 * each removal's own kept rows, the callbacks a registration refused, a
 * private registry's images), then the Removed group (the gone Previews'
 * callbacks, then their images), then the removals' images.
 */
function pruneFacts(removed: DestroyResult[], kept: PreviewRow[], left: PreviewRow[], uris: UriLine[], gone: GoneImagesOff): [string, string][] {
  const uri = (entry: UriLine) => `redirect URI of ${plain(callbackLabel(entry.uri))} on ${plain(entry.words)}`;

  const keptLines = [
    ...kept.map((row) => `preview ${plain(row.stage.branch)} · its branch is on origin`),
    ...left.map((row) => `preview ${plain(row.stage.branch)} · not ticked`),
    ...removed.flatMap((result) => result.kept.map((entry) => `${plain(entry.name)} · ${plain(entry.reason)}`)),
    ...uris.flatMap((entry) => (entry.removed ? [] : [`${uri(entry)} · this login may not change it`])),
    ...gone.recent.map((entry) => `images of ${plain(entry.preview)} · pushed in the last ${String(recentPushMinutes)} minutes`),
    ...(gone.unreachable === null ? [] : [`images on ${plain(gone.unreachable)} · only a purge inside its network reaches them`]),
  ];

  const removedLines = [...uris.flatMap((entry) => (entry.removed ? [`${uri(entry)} · its Preview is gone`] : [])), ...gone.wiped.map((entry) => `images of ${plain(entry.preview)} · its Preview is gone`)];

  return [...keptLines.map((text): [string, string] => ["Kept", text]), ...removedLines.map((text): [string, string] => ["Removed", text]), ...images(removed)];
}

/**
 * Deletes the images of gone Previews: the repositories
 * under `azine/<projectId>/preview/<name>/` in production's registry whose
 * name no Preview in the Preview group has, as when its Apps were deleted
 * outside azine. A Preview with a repository updated in the last 30
 * minutes keeps them all: a Preview deploy on another machine pushes its
 * images before its App exists. One with no tagged image
 * left (wiped before) is passed over unread. A registry only its network
 * reaches is left alone and named. A refused delete throws the registry's error.
 */
async function goneImagesOff(invocation: Invocation, link: Link, login: Login, arm: ArmClient, previews: PreviewRow[]): Promise<GoneImagesOff> {
  const production = link.stages.production;
  const registry = await previewRegistry(arm, { subscription: production.subscription, productionGroup: production.resourceGroup, registry: production.registry });

  if (registry === null || registry.loginServer === null) return { wiped: [], recent: [], unreachable: null };

  if (registry.private) return { wiped: [], recent: [], unreachable: registry.name };

  const client = new RegistryClient(registry.loginServer, invocation.cloud, login.credential, invocation.io.fetch, "destroy");
  const listed = await client.listUnder(previewRepositories(link.projectId));
  const gone = goneImagePreviews(link.projectId, listed, previews.map((row) => row.stage.name));
  const wiped: GoneWiped[] = [];
  const recent: GoneRecent[] = [];

  for (const entry of gone) {
    // A repository wiped before stays listed with no tags: nothing to delete, and its time says nothing of a deploy.
    if (!(await client.taggedUnder(entry.prefix))) continue;

    const repositories = listed.filter((repository) => repository.startsWith(entry.prefix));
    const updated: (string | null)[] = [];

    for (const repository of repositories) updated.push(await client.lastUpdated(repository));

    if (pushedRecently(updated, invocation.io.clock.now())) {
      recent.push({ preview: entry.preview, repositories });

      continue;
    }

    const done = await client.deleteUnder(entry.prefix);

    // A repository left with no tagged image (wiped before) is still listed: nothing went, nothing to say.
    if (done.deleted > 0) wiped.push({ preview: entry.preview, registry: registry.name, ...done });
  }

  return { wiped, recent, unreachable: null };
}

/**
 * The gone Previews' callbacks off the registrations, with nothing to
 * prune: planned as a removal plans them, then taken off
 * by Graph alone, no ARM write and no question.
 */
async function takeOffKept(invocation: Invocation, link: Link, login: Login, leftovers: Leftovers): Promise<UriLine[]> {
  const deps = armDeps(invocation, login.credential);
  const graph = graphClient(deps, invocation.cloud);
  const side = previewRemovalLogins(link);
  const found = await planPreviewLogins(graph, { projectId: link.projectId, brought: side.brought, signIn: link.ci?.signIn }, side.apps, [], leftovers);
  const taken = found.rows.length === 0 ? { removed: [], kept: [] } : await takeOffLeftovers(graph, deps, found.rows);
  const words = (name: string) => registrationWords(name, found.rows.find((row) => row.name === name)?.madeByAzine ?? false, namingOf(link));

  return [...taken.removed.map((entry) => ({ ...entry, words: words(entry.registration), removed: true })), ...[...found.kept, ...taken.kept].map((entry) => ({ ...entry, words: words(entry.registration), removed: false }))];
}

/** A removal's gone-Preview callbacks (its `gone`): taken off, or kept when its result names them in notice `redirect-uri-kept`. */
function removalUris(plan: DestroyPlan, result: DestroyResult | undefined, project: RegistrationNaming): UriLine[] {
  const refused = new Set((result?.notices ?? []).flatMap((notice) => (notice.kind === "redirect-uri-kept" ? [notice.uri] : [])));

  return (plan.registrations ?? []).flatMap((row) => (row.gone ?? []).map((uri) => ({ uri, registration: row.name, words: registrationWords(row.name, row.madeByAzine, project), removed: !refused.has(uri) })));
}

/**
 * `--json`'s fields for what was gone: the callbacks taken off, the gone
 * Previews' images deleted, and as notices, with `uriNotices` (nothing
 * pruned, no removal result to carry them) the callbacks kept, and a
 * private registry's images left.
 */
function goneFields(uris: UriLine[], gone: GoneImagesOff, uriNotices: boolean): Pick<PruneOutput, "redirectUris" | "images" | "notices"> {
  const taken = uris.flatMap((line) => (line.removed ? [{ uri: line.uri, registration: line.registration }] : []));
  const kept = uriNotices ? uris.flatMap((line) => (line.removed ? [] : [redirectUriKept({ uri: line.uri, registration: line.registration })])) : [];

  const unreachable: DeployNotice[] =
    gone.unreachable === null ? [] : [{ kind: "preview-images-unreachable", message: `Kept images on ${gone.unreachable}: only a purge inside its network reaches them.`, registry: gone.unreachable }];

  const repositories = gone.recent.flatMap((entry) => entry.repositories);

  const recent: DeployNotice[] =
    repositories.length === 0
      ? []
      : [{ kind: "prune-skipped-recent", message: `Kept images pushed in the last ${String(recentPushMinutes)} minutes: a Preview deploy elsewhere may be using them. A later azine preview prune deletes them.`, repositories }];

  const notices = [...kept, ...recent, ...unreachable];

  return { ...(taken.length > 0 && { redirectUris: taken }), ...(gone.wiped.length > 0 && { images: gone.wiped }), ...(notices.length > 0 && { notices }) };
}

/** The images' lines: those deleted in a public registry and those purged from a private one, summed over the removals, one line per registry. */
function images(removed: DestroyResult[]): [string, string][] {
  const deleted = new Map<string, number>();
  const purged = new Map<string, number>();

  for (const result of removed) {
    if (result.images !== null && result.images.deleted > 0) deleted.set(result.images.registry, (deleted.get(result.images.registry) ?? 0) + result.images.deleted);

    if (result.purge?.status === "succeeded") purged.set(result.purge.registry, (purged.get(result.purge.registry) ?? 0) + result.purge.repositories.length);
  }

  return [
    ...[...deleted].map(([registry, count]): [string, string] => ["Images", `${count} deleted in ${plain(registry)}`]),
    ...[...purged].map(([registry, count]): [string, string] => ["Images", `${count} purged from ${plain(registry)}`]),
  ];
}
