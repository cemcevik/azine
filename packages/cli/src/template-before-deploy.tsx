import { join } from "node:path";

import { addressScopes, AzineError, checkFirstEnv, defaultTarget, isJob, linkFileName, localAddress, localFileName, plain, targetNamed } from "@azine/engine";
import { Box } from "ink";
import { z } from "zod";

import { genericNotice } from "./build/route.ts";
import { previewsOf } from "./ci-init.ts";
import { appFlagOf } from "./deploy-ask.ts";
import { checkAppNames, librarySkippedNotice } from "./deploy-apps.ts";
import { missingEnv } from "./deploy-answers.ts";
import { accessFlagOf } from "./deploy-logins.tsx";
import { projectNameOf } from "./deploy-read-plan.ts";
import { printDetectedAlone, printDetectedApps } from "./deploy-screens.tsx";
import { projectNameFlag } from "./deploy.ts";
import { runsInCi } from "./env-flags.ts";
import { stringValue, stringValues } from "./flag-values.ts";
import { refuseInternalOnFunctions, roleReader } from "./internal-access.ts";
import { printJson } from "./json-print.ts";
import { notDeployedHere, templateWrite, trackedNotices, writeTemplate } from "./link.ts";
import { noticeLines } from "./link-notices-printed.tsx";
import { previewAccessFlag } from "./preview-access.tsx";
import { refuseOthersFile } from "./public-repo.tsx";
import { appsFound } from "./template-apps.ts";
import { addressedIn, draftApps, draftOf, hasPublicApp, isFirst, keysNotListed, previewsIn, takenUnasked } from "./template-draft.ts";
import { appFolderGone, envKeysNotListed, folderNotListed, localAddressNamed, notDeployedFromHere } from "./template-notices.ts";
import { templateQuestions } from "./template-questions.tsx";
import { nothingWritten } from "./template-write.ts";
import { addressesToAsk } from "./deploy-addresses.tsx";
import { Dim, Fact, Line, printLines, Sentence, Styled } from "./tui/look.tsx";
import { askQuestions } from "./tui/questions.tsx";

import type { Json, LinkRead } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { Draft, TemplateAnswers, TemplateStart } from "./template-draft.ts";
import type { TemplateNotice } from "./template-notices.ts";

// `azine template` in a folder that isn't deployed from here: it writes a
// whole azine.json, so whoever deploys a copy is asked nothing the author
// can answer. It signs in nowhere and sends nothing. The folder may be one
// nobody has deployed, or a clone of a Project that is deployed elsewhere:
// azine can't tell which, and what it does and says holds for both.

/** Writes the azine.json a copy starts from, or brings it up to date with the folder's Apps; `found`, the Project's files, null for none. */
export async function templateBeforeDeploy(invocation: Invocation, found: { read: LinkRead; root: string } | null): Promise<void> {
  const { io, values } = invocation;

  if (found !== null && runsInCi(io.env)) throw notDeployedHere(io.env);

  if (values.undo === true) throw (found?.read.template?.apps.length ?? 0) > 0 ? notDeployedHere(io.env) : nothingToUndo(found !== null);

  const root = found?.root ?? io.cwd;

  await refuseOthersFile(root, null, io);

  const start = await asTemplates(() => startIn(invocation, root, found?.read ?? null));
  const asks = invocation.interactive && values.yes !== true;
  const writeOf = (draft: Draft) => templateWrite(root, draft.settings, io);
  const filesFor = async (draft: Draft) => (await writeOf(draft)).files;
  const roleOf = roleReader();

  if (invocation.interactive) printStart(invocation, start);

  const initial = startingAnswers(start, asks);
  const answers = asks ? await asTemplates(() => askQuestions(io, initial, templateQuestions(invocation, start, { appFlag: appFlagOf(invocation), roleOf, filesFor }), nothingWritten())) : initial;

  if (answers.writes === false) throw nothingWritten();

  const draft = draftOf(start, answers);

  await asTemplates(() => checkDraft(start, draft));

  const { files, text } = await writeOf(draft);
  const notices = asks ? toldAlways(start, draft) : [...toldAlways(start, draft), ...(await toldUnasked(start, draft, answers, roleOf))];
  const said = { files, moved: [...(found?.read.strays ?? [])], envKeys: draft.envKeys };

  if (!invocation.interactive && values.yes !== true) {
    const azineJson = z.json().parse(JSON.parse(text));

    refuseOpenChoices(start, draft, { azineJson, notices });

    if (files.length > 0) {
      throw new AzineError("CONFIRM_REQUIRED", `azine template writes ${files.join(" and ")} for ${plain(draft.settings.name)}, and deploys nothing; it goes ahead only with --yes`, { details: { ...said, azineJson, notices } });
    }
  }

  await writeTemplate(root, draft.settings, io);
  notices.push(...(await trackedNotices(root, io.env)));

  if (invocation.json) {
    printJson(io, "template", { template: true, changed: files.length > 0, ...said, apps: draft.added.map((app) => app.name), notices });

    return;
  }

  printDone(invocation, start, draft, files, notices);
}

/** The answers before any question: a later run takes no new folder until it is asked about, and a first one that asks nothing takes what the Apps question would start with. */
function startingAnswers(start: TemplateStart, asks: boolean): TemplateAnswers {
  if (start.found.named.length > 0) return {};

  if (isFirst(start)) return asks ? {} : { ticked: takenUnasked(start.found) };

  return asks ? { ticked: [] } : {};
}

/** What the run starts from, its flags checked. */
async function startIn(invocation: Invocation, root: string, read: LinkRead | null): Promise<TemplateStart> {
  const { values } = invocation;
  const network = stringValue(values, "network");
  const previews = stringValue(values, "previews");
  const template = read?.template ?? null;

  if (network !== undefined && network !== "vnet" && network !== "default") throw new AzineError("INVALID_ARGUMENTS", `--network ${plain(network)} is not a network: it is vnet or default`, { hint: "run azine template again with --network vnet or --network default" });

  const flags = {
    access: accessFlagOf(invocation),
    network,
    previews: previews === undefined ? undefined : previewsOf(previews, undefined, "azine template"),
    previewAccess: previewAccessFlag(invocation, "azine template"),
    projectName: projectNameFlag(invocation, null),
  } as const;

  await checkAppNames({ names: stringValues(values, "app"), all: false, folder: undefined }, null, root);

  const found = await appsFound(invocation, root, template);

  // --access says it of the Apps this run puts into azine.json, or of those --app names.
  if (flags.access !== undefined && found.added.length === 0 && found.named.length === 0) {
    throw new AzineError("INVALID_ARGUMENTS", `--access says who may open the Apps that --app names, and this run adds none to ${linkFileName}`, { hint: `run azine template again with --app <name> beside --access. ${linkFileName} lists ${found.listed.map(({ entry }) => entry.name).join(", ")}` });
  }

  const name = template?.name ?? projectNameOf(root, found.added.map((app) => app.name));
  const start: TemplateStart = { root, template, name, found, flags, skipped: new Map() };

  return { ...start, skipped: skippedIn(stringValues(values, "skip-env"), start) };
}

/** The keys `--skip-env <app>:<KEY>` leaves out. A refusal never says what was given: someone may have put a value there. */
function skippedIn(given: readonly string[], start: TemplateStart): TemplateStart["skipped"] {
  const keysOf = new Map([...draftApps(start, {}).map((app) => [app.name, app.keys.map((key) => key.name)] as const), ...start.found.listed.map((app) => [app.entry.name, keysNotListed(app)] as const)]);
  const skipped = new Map<string, Set<string>>();

  for (const entry of given) {
    const at = entry.indexOf(":");
    const app = at === -1 ? "" : entry.slice(0, at);
    const key = keysOf.get(app)?.find((name) => name === entry.slice(at + 1));

    if (key === undefined) {
      const known = [...keysOf].flatMap(([name, keys]) => keys.map((each) => `${name}:${each}`)).map(plain);

      throw new AzineError("INVALID_ARGUMENTS", `A --skip-env names no key that this run would put into ${linkFileName}. ${known.length === 0 ? "It would put none there" : `The keys: ${known.join(", ")}`}`, { hint: "run azine template again with --skip-env <app>:<KEY>. A value never goes in a flag" });
    }

    skipped.set(app, (skipped.get(app) ?? new Set()).add(key));
  }

  return skipped;
}

/** Runs what a first deploy runs too, a refusal's words naming this command in place of the deploy. */
async function asTemplates<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof AzineError)) throw error;

    const said = (text: string) => text.replaceAll("nothing was deployed", "nothing was written").replaceAll("azine deploy", "azine template");

    throw new AzineError(error.code, said(error.message), { ...(error.hint !== undefined && { hint: said(error.hint) }), ...(error.details !== undefined && { details: error.details }) });
  }
}

/** What a copy's first deploy would refuse is refused here: an App for the other Apps alone where they can't reach it, and env keys its Target can't hold. */
async function checkDraft(start: TemplateStart, { settings }: Draft): Promise<void> {
  const { apps } = settings;

  refuseInternalOnFunctions(apps.map((entry) => ({ name: entry.name, target: entry.target ?? defaultTarget })), new Map(apps.map((entry) => [entry.name, entry.access ?? "public"])));

  for (const entry of apps) await checkFirstEnv(Object.keys(entry.env ?? {}).map((name) => ({ name, value: "", file: linkFileName })), targetNamed(entry.target ?? defaultTarget).env.store);
}

/** CHOICE_REQUIRED naming every choice still open, for a caller that can't be asked. */
function refuseOpenChoices(start: TemplateStart, draft: Draft, shown: { azineJson: Json; notices: TemplateNotice[] }): void {
  const { found, flags } = start;
  const first = isFirst(start);
  const isServed = draft.added.some((app) => !isJob(app.entry));
  const keys = draft.added.filter((app) => app.keys.length > 0);
  const previews = previewsIn(start, {});

  const missing = [
    ...(first && found.added.length > 1 && found.named.length === 0 ? [{ choice: "app", flags: ["--app <name>"], dependsOn: [], options: found.added.map((app) => app.name) }] : []),
    ...(flags.access === undefined && isServed ? [{ choice: "access", flags: ["--access <access>"], dependsOn: [], options: ["public", "tenant", "people", "internal"] }] : []),
    ...(flags.network === undefined && first ? [{ choice: "network", flags: ["--network <network>"], dependsOn: [], options: ["default", "vnet"] }] : []),
    ...(previews === undefined && first ? [{ choice: "previews", flags: ["--previews <mode>"], dependsOn: [], options: ["pull-request", "off"] }] : []),
    ...(first && previews !== "off" && flags.previewAccess === undefined && hasPublicApp(draft.settings.apps) ? [{ choice: "preview-access", flags: ["--preview-access <access>"], dependsOn: previews === undefined ? ["previews"] : [], options: ["public", "tenant", "people"] }] : []),
    ...(keys.length > 0 && found.envChoice === null && start.skipped.size === 0 ? [{ ...missingEnv, flags: [...missingEnv.flags, "--skip-env <app>:<KEY>"], options: keys.flatMap((app) => app.keys.map((key) => `${app.name}:${key.name}`)) }] : []),
  ];

  if (missing.length === 0) return;

  throw new AzineError("CHOICE_REQUIRED", `azine template needs ${missing.map((entry) => entry.flags[0]).join(", ")}`, {
    hint: "ask your user about each choice in details.missing, then run azine template again with their flags. --yes writes details.azineJson as it is",
    details: { missing, ...shown },
  });
}

/** What a run says however it was answered. */
function toldAlways(start: TemplateStart, draft: Draft): TemplateNotice[] {
  const { found } = start;
  const unknown = draft.added.flatMap(({ route }) => genericNotice(route) ?? []);

  return [
    ...(isFirst(start) ? [] : [notDeployedFromHere()]),
    ...found.libraries.map((library) => librarySkippedNotice(library)).flatMap((notice) => (notice.kind === "library-skipped" ? [notice] : [])),
    ...unknown.slice(0, 1),
  ];
}

/** What nobody was asked, each with how to settle it. */
async function toldUnasked(start: TemplateStart, draft: Draft, answers: TemplateAnswers, roleOf: ReturnType<typeof roleReader>): Promise<TemplateNotice[]> {
  const { found, root } = start;
  const all = addressedIn(start, answers);
  const roleOfApp = (name: string) => roleOf(join(root, all.find((entry) => entry.name === name)?.path ?? "."));

  const local = await Promise.all(
    draft.added.map(async ({ name, entry, keys }) => {
      const written = draft.settings.apps.find((app) => app.name === name)?.env ?? {};
      const asked = await addressesToAsk(keys.filter((key) => written[key.name] !== undefined && localAddress(key.value) !== null), entry, all, ".", roleOfApp);

      return asked.map((key) => localAddressNamed(name, addressScopes(entry, [key.key])[key.key] ?? [], key));
    }),
  );

  return [
    ...found.gone.map((gone) => appFolderGone(gone)),
    ...[...found.left, ...found.added.filter((app) => answers.ticked?.includes(app.path) === false)].map((folder) => folderNotListed(folder)),
    ...local.flat(),
    ...found.listed.flatMap((app) => {
      const written = draft.settings.apps.find((entry) => entry.name === app.entry.name)?.env ?? {};
      const keys = keysNotListed(app).filter((key) => written[key] === undefined && start.skipped.get(app.entry.name)?.has(key) !== true);

      return keys.length === 0 || found.envChoice !== null ? [] : [envKeysNotListed(app.entry.name, keys)];
    }),
  ];
}

/** What stands above the questions: what the command is about to do, and what it found. */
function printStart(invocation: Invocation, start: TemplateStart): void {
  const { added, libraries } = start.found;
  const [only] = added;

  if (!isFirst(start)) {
    printLines(invocation.io, <Sentence>{notDeployedFromHere().message}</Sentence>);

    return;
  }

  printLines(invocation.io, <Sentence>{`This writes ${linkFileName}, which a copy of this repo is deployed from. Nothing is deployed, and no login is needed.`}</Sentence>);

  if (added.length === 1 && only !== undefined) printDetectedAlone(invocation, { app: only.name, path: only.path, route: only.routed.route, libraries });
  else if (libraries.length > 0) printDetectedApps(invocation, { docker: { state: "missing" }, location: null, libraries }, false);
  else printLines(invocation.io, <Line> </Line>);
}

function printDone(invocation: Invocation, start: TemplateStart, draft: Draft, files: string[], notices: TemplateNotice[]): void {
  const name = plain(draft.settings.name);
  const first = isFirst(start);
  // Said above the questions.
  const shown = notices.filter((notice) => notice.kind !== "not-deployed-here" && notice.kind !== "library-skipped" && !(first && draft.settings.apps.length === 1 && notice.kind === "framework-unknown"));

  printLines(
    invocation.io,
    <Box flexDirection="column">
      <Line mark="ok">
        <Styled bold>{files.length === 0 ? `${name} is a Template · nothing to change` : first ? `${name} is a Template now` : `Wrote ${files.join(", ")}`}</Styled>
      </Line>
      {files.length === 0 ? null : (
        <>
          <Fact label="Commit" width={9} whole>
            {files.join(", ")}
          </Fact>
          <Fact label="Edit" width={9} whole>
            {linkFileName}
            <Dim> · to set cpu, memory, minReplicas or maxReplicas of an App, which otherwise gets azine's defaults</Dim>
          </Fact>
          <Fact label="Deploy" width={9} whole>
            azine deploy
            <Dim>{` · in a clone, or here: it asks for the env values, and writes where it is deployed to ${localFileName}`}</Dim>
          </Fact>
        </>
      )}
      {noticeLines(shown)}
    </Box>,
  );
}

function nothingToUndo(isMarked: boolean): AzineError {
  if (!isMarked) return new AzineError("NOT_LINKED", "No azine.json in this folder or above it: azine template --undo works on a Project azine has deployed");

  return new AzineError("NOT_LINKED", `This Project isn't deployed yet, so there are no Azure details to put back into ${linkFileName}; nothing was changed`, { hint: `delete ${linkFileName}, which only marks the folder as a Template. azine deploy then sets up a Project whose details are in ${linkFileName}` });
}
