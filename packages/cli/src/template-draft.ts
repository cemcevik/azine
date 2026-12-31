// What `azine template` is about to write into azine.json: what the file
// holds, with the Apps found and the answers given put into it. No Azure
// detail and no env value is ever part of it.

import { addressScopes, askedScopesFor, isJob, linkFileName, newestOf, releaseFormats, targetNamed, targetOf } from "@azine/engine";

import { missingCommands, routeTo, workspaceTargetRefusal } from "./build/route.ts";
import { answeredAddresses } from "./deploy-addresses.tsx";
import { newEntry } from "./deploy-apply.ts";
import { answeredApp } from "./deploy-read-plan.ts";
import { answeredTarget } from "./deploy-screens.tsx";
import { envKeysIn } from "./template-apps.ts";
import { azineVersion } from "./version.ts";

import type { Access, AppEntry, EnvKey, KeyScopes, PreviewAccess, TemplateSettings, UnnamedEnv } from "@azine/engine";
import type { AppRoute } from "./build/route.ts";
import type { CiPreviews } from "./ci-init-screens.tsx";
import type { ProjectAnswers } from "./deploy-screens.tsx";
import type { FoundApps, ListedApp, NewApp } from "./template-apps.ts";

/** What the flags say of the choices; undefined for one not given. */
export type TemplateFlags = { access: Access | undefined; network: "vnet" | "default" | undefined; previews: CiPreviews | undefined; previewAccess: PreviewAccess | undefined; projectName: string | undefined };

/** What the draft starts from: the folder's Project as azine.json has it (null for none), the name it goes by, and what was found. */
export type TemplateStart = { root: string; template: TemplateSettings | null; name: string; found: FoundApps; flags: TemplateFlags; /** The keys `--skip-env` leaves out, by App. */ skipped: ReadonlyMap<string, ReadonlySet<string>> };

/** The answers so far. A key list absent for an App: nobody was asked, so it is every key of a new App, and none of a listed one. */
export type TemplateAnswers = ProjectAnswers & {
  previews?: CiPreviews;
  previewAccess?: PreviewAccess;
  /** The env keys a copy fills in, by the App's name before any question renames it, as its access and addresses are. */
  envKeys?: Record<string, string[]>;
  /** The keys azine.json gets of an App it lists, by the App's name. */
  newKeys?: Record<string, string[]>;
  /** The folders whose Apps go out of azine.json, as they hold none any more. */
  takenOut?: string[];
  /** The answer to the last question. */
  writes?: boolean;
};

/** An App as the answers have it so far. */
export type DraftApp = { app: NewApp; name: string; path: string; route: AppRoute; entry: AppEntry; keys: EnvKey[] };

/** What a run writes: azine.json's settings, the Apps put into it and taken out, and the env keys named in it by this run. */
export type Draft = { settings: TemplateSettings; added: DraftApp[]; takenOut: string[]; envKeys: UnnamedEnv[] };

/** Whether azine.json lists no App yet, so every choice of the Project is still open. */
export const isFirst = (start: TemplateStart) => (start.template?.apps.length ?? 0) === 0;

/** The new Apps the answers take, as they go by now: every one found until a question says otherwise. */
export function draftApps(start: TemplateStart, answers: TemplateAnswers): DraftApp[] {
  const { added } = start.found;
  const isTaken = (app: NewApp) => answers.ticked === undefined || answers.ticked.includes(app.path);

  return added.filter(isTaken).map((app) => {
    const { path, routed } = app;
    const { name, commands, job } = answeredApp({ name: app.name, path, commands: routed.commands }, answers, added.length > 1 || !isFirst(start));
    const target = answeredTarget(answers, path) ?? routed.route.target;
    const isMoved = target !== routed.route.target;
    const refused = isMoved ? workspaceTargetRefusal({ name, path }, app.inWorkspace, target) : null;

    if (refused !== null) throw refused;

    const route = isMoved ? routeTo(routed.route, target) : routed.route;
    const runs = targetNamed(target).runsImage ? (commands ?? (isMoved ? {} : routed.commands)) : {};
    const entry = newEntry({ linked: undefined, detected: { app: name, path, route }, routed: { commands: runs }, ...(job !== undefined && { job }) });
    const access = isJob(entry) ? "public" : (answers.access?.[app.name] ?? start.flags.access ?? "public");

    return { app, name, path, route, entry: { ...entry, ...(access !== "public" && { access }) }, keys: envKeysIn(app.envFiles, target) };
  });
}

/** The folders a first run takes where nobody is asked and no `--app` names them: those the Apps question starts with ticked, or all where it ticks none. */
export function takenUnasked({ added }: FoundApps): string[] {
  const ticked = added.filter((app) => app.web && missingCommands(app.workspace, app.routed.route, app.routed.commands).length === 0);

  return (ticked.length === 0 ? added : ticked).map((app) => app.path);
}

/** Whether pull requests get Previews, by the answers and else azine.json; undefined where neither says. */
export const previewsIn = (start: TemplateStart, answers: TemplateAnswers): CiPreviews | undefined => answers.previews ?? start.flags.previews ?? start.template?.ci?.previews;

/** Who may open the Previews of an App that is public in production is a question of its own: only where one is. */
export const hasPublicApp = (apps: readonly AppEntry[]) => apps.some((app) => !isJob(app) && (app.access ?? "public") === "public");

/** The keys of a listed App's env files that azine.json doesn't have. None for a job that runs another App's image: the files are that App's. */
export function keysNotListed({ entry, envFiles }: ListedApp): string[] {
  if (entry.from !== undefined) return [];

  return envKeysIn(envFiles, targetOf(entry).name).flatMap((key) => (entry.env?.[key.name] === undefined && entry.addresses?.[key.name] === undefined ? [key.name] : []));
}

/** What is written by the answers so far. */
export function draftOf(start: TemplateStart, answers: TemplateAnswers): Draft {
  const { template, found, flags } = start;
  const first = isFirst(start);
  const previews = previewsIn(start, answers);
  const added = draftApps(start, answers);

  // The scopes a deploy's grid starts with: all the App's keys can take, Preview only while pull requests get one.
  const scoped = (app: AppEntry, keys: readonly string[]): KeyScopes => Object.fromEntries(keys.map((key) => [key, [...askedScopesFor(app, previews === "pull-request")]]));

  const takenOut = found.gone.filter((gone) => answers.takenOut?.includes(gone.path) === true).flatMap((gone) => gone.names);

  const listed = found.listed.flatMap((app): { entry: AppEntry; named: KeyScopes }[] => {
    const { entry } = app;

    if (takenOut.includes(entry.name)) return [];

    // A key that stood for the address of an App taken out is asked of a copy like any other.
    const addresses = Object.entries(entry.addresses ?? {});
    const lost = addresses.flatMap(([key, address]) => (takenOut.includes(address.app) ? [key] : []));
    const isAsked = found.envChoice?.kind === "named" ? keysNotListed(app).filter((key) => start.skipped.get(entry.name)?.has(key) !== true) : [];
    const named = scoped(entry, [...lost, ...(answers.newKeys?.[entry.name] ?? isAsked)]);
    const { addresses: _addresses, access: _access, ...rest } = entry;
    const left = addresses.filter(([key]) => !lost.includes(key));
    const access = flags.access !== undefined && found.named.includes(entry.name) ? flags.access : entry.access;

    return [{ entry: { ...rest, ...(Object.keys(named).length > 0 && { env: { ...named, ...entry.env } }), ...(left.length > 0 && { addresses: Object.fromEntries(left) }), ...(access !== undefined && access !== "public" && { access }) }, named }];
  });

  const fresh = added.map(({ app, name, entry, keys }) => {
    const addresses = answeredAddresses(answers.addresses?.[app.name]);
    const taken = answers.envKeys?.[app.name] ?? keys.map((key) => key.name).filter((key) => start.skipped.get(name)?.has(key) !== true);
    // As a deploy writes them: a key that stands for an App's address is in env too, never in Development.
    const named = { ...scoped(entry, taken.filter((key) => addresses[key] === undefined)), ...addressScopes(entry, Object.keys(addresses)) };

    return { entry: { ...entry, ...(Object.keys(named).length > 0 && { env: named }), ...(Object.keys(addresses).length > 0 && { addresses }) }, named };
  });

  const apps = [...listed, ...fresh].map(({ entry }) => entry);
  const network = answers.network?.vnet === undefined ? (flags.network ?? (first ? "default" : undefined)) : answers.network.vnet ? "vnet" : "default";
  const previewAccess = answers.previewAccess ?? flags.previewAccess;
  const { stages, ci, ...kept } = template ?? { formatVersion: newestOf(releaseFormats, linkFileName), template: true as const, azineVersion, name: start.name, apps: [] };
  const { previewAccess: _previewAccess, ...choices } = ci ?? {};
  const isOff = previews === "off";

  const ciNext = { ...(isOff ? choices : ci), ...(previews !== undefined && { previews }), ...(previewAccess !== undefined && !isOff && previews !== undefined && { previewAccess }) };

  return {
    settings: {
      ...kept,
      name: answers.project ?? flags.projectName ?? start.name,
      apps,
      ...((stages !== undefined || network !== undefined) && { stages: { ...stages, ...(network !== undefined && { production: { ...stages?.production, network } }) } }),
      ...(Object.keys(ciNext).length > 0 && { ci: ciNext }),
    },
    added,
    takenOut,
    envKeys: [...listed, ...fresh].flatMap(({ entry, named }) => (Object.keys(named).length === 0 ? [] : [{ app: entry.name, env: named }])),
  };
}

/** The Apps a key may stand for the address of, as the answers have them so far: those azine.json lists, and the new ones. */
export function addressedIn(start: TemplateStart, answers: TemplateAnswers): AppEntry[] {
  return [...start.found.listed.map(({ entry }) => entry), ...draftApps(start, answers).map(({ entry }) => entry)];
}
