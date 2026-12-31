import { mkdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { AzineError, appName, ciSecretNames, deployedApp, groupIdAt, isTemplate, linkFileName, linkFilesOf, localFileName, localFilePlace, localFileProject, namingOf, notJson, parseJson, readLinkFiles, recordedAzineIn, telemetryOffIn, templateTextOf, withLocalApps, withoutSavedCopy } from "@azine/engine";
import { z } from "zod";

import { runsInCi } from "./env-flags.ts";
import { inMainCheckout } from "./git.ts";
import { addToGitignore, excludeHere, gitIgnores, gitignoreNames, isTracked } from "./gitignore.ts";
import { inCiMode } from "./ci-mode.ts";
import { writeAtomically } from "./files.ts";
import { keepLocalFile, keepsAnother, keepsProject, keptLocalFiles, keptOfOthers, setOthersAside, wasIn } from "./kept-local-files.ts";
import { LostLocalFile } from "./lost-local-file.ts";
import { azureDetailsRemoved, ciFileOutdated, localFileChanged, localFileTracked } from "./link-notices.ts";

import type { ArmClient, DeployedApp, Formats, Json, JsonObject, Link, LinkRead, LinkTexts, RecordedAzine, TelemetrySink, TemplateSettings } from "@azine/engine";
import type { KeptLocalFile, KeptLocalFiles } from "./kept-local-files.ts";
import type { LinkNotice } from "./link-notices.ts";
import type { Lost } from "./lost-local-file.ts";

// The Link on disk: azine.json, and azine.local.json beside it for a
// Template. The engine reads and writes their text; the CLI finds the files
// and keeps them. Every command reads and writes the Link here, so none
// knows which file holds a field of it.

/** The Project's azine.json in its root folder. */
const linkFile = (folder: string) => join(folder, linkFileName);

/** Where the Project's local file is, a Template's: beside azine.json. */
const localFile = (folder: string) => join(folder, localFileName);

/** The files at a Project's root that say how azine deploys it: no build reads them, so its source tree's hash leaves them out. */
export function projectFiles(root: string): string[] {
  return [linkFile(root), localFile(root)];
}

/** A file's text, or null when it isn't there. */
async function textIn(path: string): Promise<string | null> {
  const file = Bun.file(path);

  return (await file.exists()) ? file.text() : null;
}

/** What finding a Project's local file needs of where azine runs. */
type LocalFileHost = Pick<LinkHost, "env" | "configFolder">;

/** The main checkout's folder and its local file's text, for a folder in a git worktree that has no local file of its own; null for any other folder, and in CI, which reads its own checkout alone. */
async function mainCheckoutFor(folder: string, env: LinkHost["env"]): Promise<{ folder: string; text: string | null } | null> {
  if (runsInCi(env) || (await Bun.file(localFile(folder)).exists())) return null;

  const main = await inMainCheckout(folder, env);

  return main === null ? null : { folder: main, text: await textIn(localFile(main)) };
}

/**
 * The folder whose local file is the Project's: `folder` itself, or in a
 * git worktree without one, the main checkout's, as git never puts an
 * ignored file in a worktree. There or not, that is where it is written.
 *
 * A worktree that had a Project of its own, as azine's kept copy says, has
 * lost its file: the main checkout's is of another Project, so it stands in
 * for it only once a person says so (`restoreLocalFile`).
 */
async function localFolderOf(folder: string, { env, configFolder }: LocalFileHost): Promise<string> {
  const main = await mainCheckoutFor(folder, env);

  if (main === null) return folder;

  return main.text !== null && (await keepsAnother(configFolder, folder, localFileProject(main.text))) ? folder : main.folder;
}

/** The folder where the local file of the Project `projectId` is written: as `localFolderOf`, and never the main checkout's where that one's file is of another Project, or this Project's was here. */
async function localFolderFor(projectId: string, folder: string, { env, configFolder }: LocalFileHost): Promise<string> {
  const main = await mainCheckoutFor(folder, env);

  if (main === null) return folder;

  const isMains = main.text === null ? !(await keepsProject(configFolder, folder, projectId)) : localFileProject(main.text) === projectId;

  return isMains ? main.folder : folder;
}

/**
 * The local file's text: in CI the GitHub secret the workflow hands azine,
 * and nothing else, so a file in the checkout is never read there. Null
 * where there is none; a secret that isn't set reads as an empty string
 * (https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets).
 */
async function localTextIn(folder: string, host: LocalFileHost): Promise<string | null> {
  return inCiMode(host.env) ? secretText(host.env) : textIn(localFile(await localFolderOf(folder, host)));
}

/** The local file's text in the GitHub secret; null for one that isn't set. */
function secretText(env: LinkHost["env"]): string | null {
  const secret = env[ciSecretNames.localFile] ?? "";

  if (secret.trim() === "") return null;

  const fault = notJson(secret);

  if (fault !== null) throw new AzineError("INVALID_ARGUMENTS", `The GitHub secret ${ciSecretNames.localFile} doesn't hold an ${localFileName} azine can read: ${fault}`, { hint: `${savedAgain}. Then run the job again` });

  // The secret is the file on one line (`secretTextOf`): laid out as the file again, so a write of the same Link differs in nothing.
  return `${JSON.stringify(JSON.parse(secret), null, 2)}\n`;
}

/** How the GitHub secret of the local file is put right. */
const savedAgain = `run azine ci update on a computer that has ${localFileName}. It saves the secret again`;

/** The texts of the Project's files in `folder`; null when it has no azine.json. */
async function linkTextsIn(folder: string, host: LocalFileHost): Promise<LinkTexts | null> {
  const committed = await textIn(linkFile(folder));

  // Only a Template has a local file.
  return committed === null ? null : { committed, local: isTemplate(parseJson(committed)) ? await localTextIn(folder, host) : null };
}

/** What reading and writing a Project's Link needs of where azine runs: the formats it knows, its environment and folder, the time, and the sink the format read goes to. */
export type LinkHost = { formats: Formats; env: Record<string, string | undefined>; configFolder: string; clock: { now(): number }; telemetry?: TelemetrySink };

/** What a read does when a Template's local file is gone and azine kept a copy of it: stop with `LostLocalFile`, or `pass` over it, for a command that says itself what then happens. */
export type LostFile = { lost: "stop" | "pass" };

/**
 * The folder's Project as its files hold it, or null when it has no
 * azine.json; upgraded to the newest of `host.formats` as the engine reads
 * it. In CI a Template without its local file is LOCAL_FILE_MISSING for
 * every command, so no run there ever makes a second Project, whatever its
 * flags. Elsewhere one whose local file is gone while azine kept a copy of
 * it is a `LostLocalFile`, before any command takes the folder for one that
 * was never deployed.
 */
async function readProjectFiles(folder: string, host: LinkHost, { lost }: LostFile = { lost: "stop" }): Promise<LinkRead | null> {
  const texts = await linkTextsIn(folder, host);
  const read = texts === null ? null : readLinkFiles(texts, host.formats, host.telemetry);

  if (read !== null && read.link === null && inCiMode(host.env)) throw secretMissing();

  if (read !== null && read.link === null && lost === "stop") {
    const gone = await lostIn(folder, read.template?.name ?? "", host);

    if (gone.kept.length + gone.unread.length > 0) throw new LostLocalFile(gone);
  }

  return read;
}

/** What is known of the local file that `folder`, whose azine.json is of `project`, hasn't got: nothing kept where it never had one. */
export async function lostIn(folder: string, project: string, host: LocalFileHost): Promise<Lost> {
  const main = await mainCheckoutFor(folder, host.env);

  // Without a file in the main checkout, what was kept of that one is as good an answer.
  if (main === null || main.text === null) return { root: folder, project, ...(await keptOf(folder, host)), main: null };

  const place = localFilePlace(main.text);
  const own = await keptOfOthers(host.configFolder, folder, place?.projectId ?? null);

  if (place === null) return { root: folder, project, ...own, main: null };

  const known = (await keptLocalFiles(host.configFolder, [main.folder])).kept.find((entry) => entry.project.projectId === place.projectId);
  const savedAt = known?.savedAt ?? new Date((await stat(localFile(main.folder))).mtimeMs).toISOString();

  return { root: folder, project, ...own, main: { folder: main.folder, name: known?.name ?? project, savedAt, text: main.text, project: place } };
}

/** The copies azine kept of the local file of `folder`, or of the main checkout's where the folder is in a worktree; none in CI. */
export async function keptOf(folder: string, { env, configFolder }: Pick<LinkHost, "env" | "configFolder">): Promise<KeptLocalFiles> {
  if (runsInCi(env)) return { kept: [], unread: [] };

  const main = await inMainCheckout(folder, env);

  return keptLocalFiles(configFolder, main === null ? [folder] : [folder, main]);
}

/** Whether azine keeps a local file for this folder, or for the main checkout of its worktree: a Project other than one about to be made. */
export async function hadAnother(folder: string, host: Pick<LinkHost, "env" | "configFolder">): Promise<boolean> {
  const { kept, unread } = await keptOf(folder, host);

  return kept.length + unread.length > 0;
}

/**
 * Makes `kept` the Project of `root`, which has no local file: puts the
 * file back where it was, and tells git to ignore it there. A file that is
 * there is never replaced. The main checkout's file chosen in a git worktree
 * is that worktree's too from then on: what azine kept of a Project of its
 * own is set aside.
 */
export async function restoreLocalFile(root: string, kept: KeptLocalFile, host: LinkHost): Promise<void> {
  if (await Bun.file(localFile(root)).exists()) return;

  if (!(await Bun.file(localFile(kept.folder)).exists())) {
    if (await needsIgnoring(root, host.env)) await addToGitignore(root, localFileName);

    await writeLocalFile(root, kept.folder, kept, host);
  }

  if (!(await wasIn(root, kept))) await setOthersAside(host.configFolder, root, kept.project.projectId);
}

/** Writes the local file in `folder`, which is not `root` for a worktree's: git ignores it there without a change to that checkout's own files. */
async function writeLocalFile(root: string, folder: string, { name, text }: { name: string; text: string }, host: LinkHost): Promise<void> {
  if (relative(root, folder) !== "") {
    // On another branch the main checkout may not have the Project's folder.
    await mkdir(folder, { recursive: true });
    await excludeHere(folder, localFileName, host.env);
  }

  await writeAtomically(localFile(folder), text);
  await keep(folder, { name, text }, host);
}

/** Keeps a copy of the local file on this machine. One that can't be kept stops nothing: the file itself is written, and says all there is to know. */
async function keep(folder: string, file: { name: string; text: string }, { env, configFolder, clock }: LinkHost): Promise<void> {
  if (!runsInCi(env)) await keepLocalFile(configFolder, folder, { ...file, now: clock.now() }).catch(() => null);
}

/**
 * The Template a CI run in `folder` is of, for what its log may show: its
 * local file as JSON and its Link, each null where it can't be read. Null
 * for any other run. Without an azine.json that reads, the secret says that
 * it is a Template's.
 */
export async function templateInCi(folder: string, host: Pick<LinkHost, "env" | "formats">): Promise<{ local: Json; link: Link | null } | null> {
  if (!inCiMode(host.env)) return null;

  const root = await linkFolderOf(folder);
  const committed = root === null ? null : await textIn(linkFile(root));
  const shared = committed === null ? null : parseJson(committed);
  const secret = host.env[ciSecretNames.localFile] ?? "";
  const local = parseJson(secret);

  if (shared === null ? secret.trim() === "" : !isTemplate(shared)) return null;

  if (committed === null || local === null) return { local, link: null };

  try {
    return { local, link: readLinkFiles({ committed, local: secret }, host.formats).link };
  } catch {
    // The command itself says what is wrong with the files.
    return { local, link: null };
  }
}

/** LOCAL_FILE_MISSING for a CI run of a Template whose GitHub secret is gone or empty. */
function secretMissing(): AzineError {
  return new AzineError("LOCAL_FILE_MISSING", `This run can't tell where the Project is deployed: the GitHub secret ${ciSecretNames.localFile} is missing or empty; nothing was changed`, {
    hint: `${savedAgain}. Then run the job again`,
    details: { file: localFileName, restorable: false },
  });
}

/**
 * For a Template whose local file isn't there: LOCAL_FILE_MISSING in a CI
 * service other than GitHub Actions, where the Project is deployed and only
 * the file is missing, so no run makes a second one; NOT_LINKED elsewhere, as nobody
 * has deployed it from this folder.
 */
export function notDeployedHere(env: LinkHost["env"]): AzineError {
  if (runsInCi(env)) {
    return new AzineError("LOCAL_FILE_MISSING", `This Project's azine.json is a Template's, which doesn't say where it is deployed, and this CI run has no ${localFileName}; nothing was changed`, {
      hint: `put ${localFileName} beside azine.json before azine runs, from a secret of your CI service. If this isn't a CI run, unset CI and run the command again`,
      details: { file: localFileName, restorable: false },
    });
  }

  return new AzineError("NOT_LINKED", `This folder hasn't been deployed yet: its azine.json is a Template's, which doesn't say where it is deployed, and there is no ${localFileName} beside it`, {
    hint: `run azine deploy to set up a new Project in your Azure. To work on one that is deployed already, ask a teammate for ${localFileName} and put it beside azine.json`,
  });
}

/** The Project around `folder` as its files hold it, a Template that isn't deployed from here too, and the folder they are in; null outside a Project. */
export async function findProjectFiles(folder: string, host: LinkHost, lost?: LostFile): Promise<{ read: LinkRead; root: string } | null> {
  const root = await linkFolderOf(folder);
  const read = root === null ? null : await readProjectFiles(root, host, lost);

  return root === null || read === null ? null : { read, root };
}

/** The azine that the Project around `folder` names in azine.json (`recordedAzineIn`); null for none, and for a file that can't be read. */
export async function recordedAzineOf(folder: string): Promise<RecordedAzine | null> {
  const root = await linkFolderOf(folder);
  const committed = root === null ? null : await textIn(linkFile(root)).catch(() => null);

  return committed === null ? null : recordedAzineIn(committed);
}

/** The folder the Project's local file is in, or would be written to: another than `folder` in a worktree. */
export async function localFileAt(folder: string, host: LocalFileHost): Promise<string> {
  return localFile(await localFolderOf(folder, host));
}

/** The Project ID in the folder's local file, which a Project that isn't a Template doesn't read; null without one. */
export async function localFileProjectIn(folder: string, host: LocalFileHost): Promise<string | null> {
  const text = await textIn(await localFileAt(folder, host));

  return text === null ? null : localFileProject(text);
}

/** The folder's Link, or null when it has no azine.json; NOT_LINKED for a Template that isn't deployed from here, as its local file isn't there. */
export async function readLink(folder: string, host: LinkHost): Promise<Link | null> {
  const read = await readProjectFiles(folder, host);

  if (read === null) return null;

  if (read.link === null) throw notDeployedHere(host.env);

  return read.link;
}

/** The folder's Link, or null when it isn't deployed from here: it has no azine.json, or a Template's without its local file. For a command that also works before a deploy. */
export async function readLinkIfDeployed(folder: string, host: LinkHost): Promise<Link | null> {
  return (await readProjectFiles(folder, host, { lost: "pass" }))?.link ?? null;
}

/**
 * The Link that holds the folder: the nearest azine.json in it or a
 * folder above it (it sits at the repo's root),
 * and the folder it is in, the Project's root. Null when none is.
 */
export async function findLink(folder: string, host: LinkHost): Promise<{ link: Link; root: string } | null> {
  const root = await linkFolderOf(folder);
  const found = root === null ? null : await readLink(root, host);

  return root === null || found === null ? null : { link: found, root };
}

/** The Project's root around `folder`: the nearest folder, it or one above it, that holds an azine.json; null when none does. */
async function linkFolderOf(folder: string): Promise<string | null> {
  for (let at = folder; ; at = dirname(at)) {
    if (await Bun.file(linkFile(at)).exists()) return at;

    if (dirname(at) === at) return null;
  }
}

/**
 * Whether the Project around `folder` turned telemetry off: the file that
 * says so (azine.json, a Template's local file) has `"telemetry": false`,
 * whatever else it holds. A CI run whose secret is missing counts as off:
 * the Project may have turned it off there. For a local file that is gone,
 * the copy azine kept of it says.
 */
export async function projectTelemetryOff(folder: string, { env, configFolder }: Pick<LinkHost, "env" | "configFolder">): Promise<boolean> {
  const root = await linkFolderOf(folder);
  const texts = root === null ? null : await linkTextsIn(root, { env, configFolder }).catch(() => null);

  if (root === null || texts === null) return false;

  if (texts.local !== null || inCiMode(env) || !isTemplate(parseJson(texts.committed))) return telemetryOffIn(texts, inCiMode(env));

  return (await keptOf(root, { env, configFolder })).kept.some(({ text }) => telemetryOffIn({ ...texts, local: text }));
}

/** The text of another Project's azine.json, `file` as a person named it from `cwd`; INVALID_ARGUMENTS for one that can't be read, saying why. */
export async function namedLinkText(cwd: string, file: string): Promise<string> {
  return Bun.file(resolve(cwd, file)).text().catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EISDIR") throw new AzineError("INVALID_ARGUMENTS", `${file} is a folder, not an azine.json`, { hint: `run azine defaults import ${file.replace(/[/\\]+$/, "")}/azine.json` });

    throw new AzineError("INVALID_ARGUMENTS", error.code === "ENOENT" ? `There is no file ${file}` : `azine can't read ${file}: ${error.message}`, { hint: "give the path of another Project's azine.json, from this folder" });
  });
}

/** What a write of the Link changed: whether azine.json, and a Template's local file, holds something else than before; `toCommit`, the files git takes that it changed, by name; and what a person is told of it. */
export type LinkWrite = { committed: boolean; local: boolean; toCommit: string[]; notices: LinkNotice[] };

/** Whether two texts of a file differ, line endings aside: git may check it out with CRLF. */
function differs(before: string | null, after: string): boolean {
  const lf = (text: string) => text.replaceAll("\r\n", "\n");

  return before === null || lf(before) !== lf(after);
}

/** A write of the Link worked out and not made: both files' texts, what changes, the Azure details it takes out of a Template's azine.json, and whether `.gitignore` needs the local file's line. */
type LinkWriteDue = { texts: LinkTexts; committed: boolean; local: boolean; newLocal: boolean; localFolder: string; strays: string[]; ignores: boolean };

/** Apps of the Project that neither of its files names (`appsNamedNowhere`), each as the local file holds it: a write keeps them there. */
export type LocalApps = readonly JsonObject[];

/** What a write of the Link takes beside it. `others`: Apps for the local file beside the Link's own; `apart`: the Project is this folder's alone, so in a worktree its local file is there and not in the main checkout. */
type WriteOptions = { others?: LocalApps; apart?: boolean };

async function writeDue(folder: string, value: Link, host: LinkHost, { others = [], apart = false }: WriteOptions = {}): Promise<LinkWriteDue> {
  const committed = await textIn(linkFile(folder));
  // A Template that stops being one takes from its local file what azine.json has no App for (`linkFilesOf`).
  const isUndone = value.template !== true && committed !== null && isTemplate(parseJson(committed));
  const localFolder = apart ? folder : await localFolderFor(value.projectId, folder, host);
  const local = value.template !== true && !isUndone ? null : inCiMode(host.env) ? secretText(host.env) : await textIn(localFile(localFolder));
  const written = linkFilesOf(value, { committed, local: isUndone && local !== null ? withLocalApps(local, others) : local }, host.formats);
  const texts = { ...written, local: written.local === null ? null : withLocalApps(written.local, others) };

  const strays = value.template === true && committed !== null ? readLinkFiles({ committed, local }, host.formats).strays : [];

  return { texts, committed: differs(committed, texts.committed), local: texts.local !== null && differs(local, texts.local), newLocal: local === null, localFolder, strays, ignores: texts.local !== null && !inCiMode(host.env) && (await needsIgnoring(folder, host.env)) };
}

/**
 * The local file of `value`, a Template, as its GitHub secret holds it: on
 * one line. A runner hides each line of a secret on its own
 * (https://github.com/actions/runner, src/Runner.Worker/Worker.cs), so the
 * file as it is would turn every `{` of a log into `***`. The save the file
 * goes with stays out: the secret can't name its own.
 */
export async function secretTextOf(folder: string, value: Link, host: LinkHost, others: LocalApps = []): Promise<string> {
  const { texts } = await writeDue(folder, withoutSavedCopy(value), host, { others });

  return JSON.stringify(JSON.parse(texts.local ?? "null"));
}

/** The files `writeLink` would change for `value`, by name; none when they hold it already. */
export async function filesToWrite(folder: string, value: Link, host: LinkHost, others: LocalApps = []): Promise<string[]> {
  const due = await writeDue(folder, value, host, { others });

  return [...(due.committed ? [linkFileName] : []), ...(due.local ? [localFileName] : []), ...(due.ignores ? [".gitignore"] : [])];
}

/** Of the files a write of the Link changes, those a person commits. */
function filesToCommit({ committed, ignores }: Pick<LinkWriteDue, "committed" | "ignores">): string[] {
  return [...(committed ? [linkFileName] : []), ...(ignores ? [".gitignore"] : [])];
}

/** The Apps in `otherApps` of azine.json once `value` is written over the folder's files, by name. */
export async function otherAppsAfter(folder: string, value: Link, host: LinkHost, others: LocalApps = []): Promise<string[]> {
  const { texts } = await writeDue(folder, value, host, { others });

  return (readLinkFiles(texts, host.formats).link?.otherApps ?? []).map((app) => app.name);
}

/**
 * Writes the Link over the folder's files at the newest of
 * `host.formats`, keeping what this azine doesn't know in them
 * (`linkFilesOf`): azine.json, and for a Template the local file, which
 * git is told to ignore first. A file that would only say the same again is
 * left as it is, and the source tree with it. azine.json is last: until it
 * says `template`, the local file beside it isn't read.
 *
 * Each local file written is kept on this machine too (`keepLocalFile`). In
 * a worktree it is the main checkout's (`localFolderFor`).
 *
 * In CI no local file is written: what the run found that the secret lacks
 * is said instead. `secretSaved`: the caller has just saved this Link's as
 * the GitHub secret, so CI needs nothing more. `others` go into the local
 * file beside the Link's own Apps, or into azine.json's `otherApps` where
 * the write undoes a Template.
 */
export async function writeLink(folder: string, value: Link, host: LinkHost, { secretSaved = false, ...options }: { secretSaved?: boolean } & WriteOptions = {}): Promise<LinkWrite> {
  const { texts, committed, local, newLocal, localFolder, strays, ignores } = await writeDue(folder, value, host, options);
  const notices: LinkNotice[] = [];
  const inCi = inCiMode(host.env);

  if (ignores) await addToGitignore(folder, localFileName);

  if (texts.local !== null && local && !inCi) await writeLocalFile(folder, localFolder, { name: value.name, text: texts.local }, host);
  // One that a teammate sent or a person edited was never written here.
  else if (texts.local !== null) await keep(localFolder, { name: value.name, text: texts.local }, host);

  if (committed) await writeAtomically(linkFile(folder), texts.committed);

  // A local file that is new is nobody else's yet: the command that made the Project says what to do with it.
  if (local && !newLocal) notices.push(inCi ? ciFileOutdated() : localFileChanged(value.ci !== undefined && !secretSaved));

  if (strays.length > 0) notices.push(azureDetailsRemoved(strays, inCi));

  if (texts.local !== null) notices.push(...(await trackedNotices(localFolder, host.env)));

  return { committed, local, toCommit: filesToCommit({ committed, ignores }), notices };
}

/** What `writeTemplate` would write: the files it changes, by name, and azine.json's text. */
export async function templateWrite(folder: string, value: TemplateSettings, host: LinkHost): Promise<{ files: string[]; text: string }> {
  const before = await textIn(linkFile(folder));
  const text = templateTextOf(value, before, host.formats);

  return { files: [...(differs(before, text) ? [linkFileName] : []), ...((await needsIgnoring(folder, host.env)) ? [".gitignore"] : [])], text };
}

/** Writes the azine.json of a Template that isn't deployed from `folder`, once git ignores the local file its first deploy there will write. */
export async function writeTemplate(folder: string, value: TemplateSettings, host: LinkHost): Promise<void> {
  const { files, text } = await templateWrite(folder, value, host);

  if (files.includes(".gitignore")) await addToGitignore(folder, localFileName);

  if (files.includes(linkFileName)) await writeAtomically(linkFile(folder), text);
}

/** The notice that git tracks the folder's local file; none when it doesn't. */
export async function trackedNotices(folder: string, env: LinkHost["env"]): Promise<LinkNotice[]> {
  return (await isTracked(folder, localFileName, env)) ? [localFileTracked()] : [];
}

/**
 * Whether the folder's `.gitignore` needs a line for the local file: not
 * when a rule ignores it already, or when the line is there and git can't
 * say so, as it tracks the file or there is no repository.
 */
async function needsIgnoring(folder: string, env: LinkHost["env"]): Promise<boolean> {
  return (await gitIgnores(folder, localFileName, env)) !== true && !(await gitignoreNames(folder, localFileName));
}

const packageName = z.object({ name: z.string().min(1) });

/** The App's name: its package.json `name`, else the folder's name, as a valid Container App name. */
export async function appNameOf(folder: string): Promise<string> {
  const parsed = packageName.safeParse(await Bun.file(join(folder, "package.json")).json().catch(() => null));

  return appName(parsed.success ? parsed.data.name : basename(folder));
}

/**
 * A path from the Project's root as azine.json keeps it: `/`-separated,
 * `.` for the root; null for one outside the Project. A folder whose name
 * starts with `..` (`..cache`) is inside it.
 */
export function projectPathOf(root: string, at: string): string | null {
  const from = relative(root, at);

  if (from === ".." || from.startsWith(`..${sep}`) || isAbsolute(from)) return null;

  return from === "" ? "." : from.split(sep).join("/");
}

/** An App of azine.json as env commands, app set, job run and ci init reach its resource in production's group. */
export function deployedAppOf(arm: ArmClient, link: Link, app: Parameters<typeof deployedApp>[2]): Promise<DeployedApp> {
  return deployedApp(arm, namingOf(link), app, groupIdAt(link.stages.production));
}
