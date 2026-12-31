import { linkFileName, localFileName } from "@azine/engine";
import { z } from "zod";

import { ciCopyGoneNotice, linkNotices, localFileCompletedNotice, localFileKeepNotice } from "./link-notices.ts";
import { visibilityUnknownNotice } from "./public-repo-notices.ts";

import type { UnnamedEnvRead } from "@azine/engine";
import type { FoundCi } from "./template-ci.ts";

/** A local file azine kept: its Project, where its production is, and when and from which folder it was kept. */
export const keptProjectSchema = z.object({ projectId: z.string(), name: z.string(), subscription: z.string(), resourceGroup: z.string(), savedAt: z.string(), folder: z.string() });

/** Every notice `azine template` may give, shaped as a deploy's: `message` is what to tell the user as it is. */
export const templateNotice = z.discriminatedUnion("kind", [
  /** The Project just became a Template: `message` says what to commit too. */
  localFileKeepNotice,
  /** The repository's git history holds the Project's details. */
  z.object({ kind: z.literal("history-has-details"), message: z.string() }),
  /** Fields azine doesn't know that stay in azine.json, by their path. */
  z.object({ kind: z.literal("unknown-fields-kept"), message: z.string(), fields: z.array(z.string()) }),
  /** Env keys this login may not read, so azine.json may lack their names: the Apps, and whether those of Previews and Development are among them. */
  z.object({ kind: z.literal("env-names-unread"), message: z.string(), apps: z.array(z.string()), previews: z.boolean() }),
  /** `--undo` found Apps that azine.json doesn't list: `file` keeps their Azure details, under `otherApps`. */
  z.object({ kind: z.literal("other-apps-kept"), message: z.string(), file: z.string(), apps: z.array(z.string()) }),
  /** `--undo` couldn't look in Azure for Apps that neither file names. */
  z.object({ kind: z.literal("other-apps-unread"), message: z.string() }),
  /** `--undo` leaves the local file, which azine no longer reads. */
  z.object({ kind: z.literal("local-file-left"), message: z.string(), file: z.string() }),
  /** `--undo` with a GitHub repository that GitHub said nothing of. */
  visibilityUnknownNotice,
  /** `--restore` with an older file: Apps it lacks that azine couldn't find for certain in Azure, or couldn't look for. */
  z.object({ kind: z.literal("local-file-lacks"), message: z.string(), apps: z.array(z.string()) }),
  /** `--restore`: the other Projects whose local file azine kept for this folder. */
  z.object({ kind: z.literal("other-files-kept"), message: z.string(), projects: z.array(keptProjectSchema) }),
  /** `--undo` left the GitHub secrets, as a run may still read them: the default branch's workflow does, the commit this checkout is on does, or GitHub didn't say (`unread`). `command` deletes them later. */
  z.object({ kind: z.literal("secrets-left"), message: z.string(), repository: z.string(), secrets: z.array(z.string()), because: z.enum(["default-branch", "commit", "unread"]), command: z.string() }),
  /** The folder isn't deployed from here: its azine.json lists Apps, and it has no local file. */
  z.object({ kind: z.literal("not-deployed-here"), message: z.string(), file: z.string() }),
  /** A folder that looks like an App and isn't in azine.json: `command` puts it there. */
  z.object({ kind: z.literal("app-not-listed"), message: z.string(), path: z.string(), command: z.string() }),
  /** azine.json lists `apps`, and the folder holds nothing azine can deploy. */
  z.object({ kind: z.literal("app-folder-gone"), message: z.string(), path: z.string(), apps: z.array(z.string()) }),
  /** An env key that holds a URL on this computer: `targets` are the Apps it may be. */
  z.object({ kind: z.literal("env-local-address"), message: z.string(), app: z.string(), key: z.string(), targets: z.array(z.string()) }),
  /** Keys of an App's env files that azine.json doesn't have. */
  z.object({ kind: z.literal("env-keys-not-listed"), message: z.string(), app: z.string(), keys: z.array(z.string()) }),
  /** A workspace library, which is no App. */
  z.object({ kind: z.literal("library-skipped"), message: z.string(), path: z.string() }),
  z.object({ kind: z.literal("framework-unknown"), message: z.string() }),
  localFileCompletedNotice,
  ciCopyGoneNotice,
  ...linkNotices,
]);

export type TemplateNotice = z.infer<typeof templateNotice>;

/** Notice `local-file-keep` of the switch. `together`: a push that has only some of the files would fail. */
export function switchedLocalFile(commit: string[], together: boolean): TemplateNotice {
  return { kind: "local-file-keep", message: `Commit ${commit.join(" and ")}${together ? ", all in one commit" : ""}. Keep ${localFileName} somewhere safe too, such as a password manager, and send it to whoever deploys this Project: git doesn't have it.`, file: localFileName };
}

/** Notice `not-deployed-here`, which holds for a Project nobody has deployed and for a clone of one that is. */
export function notDeployedFromHere(): TemplateNotice {
  return { kind: "not-deployed-here", message: `There is no ${localFileName} here, so azine changes ${linkFileName} alone. If the Project is deployed already, that one stays as it is; to work on it, ask a teammate for the file.`, file: localFileName };
}

export function folderNotListed({ name, path }: { name: string; path: string }): TemplateNotice {
  const command = `azine template --app ${name}`;

  return { kind: "app-not-listed", message: `${path === "." ? "The folder" : `${path}/`} looks like an App and isn't in ${linkFileName}, so a copy doesn't get it. ${command} puts it there.`, path, command };
}

export function appFolderGone({ path, names }: { path: string; names: string[] }): TemplateNotice {
  const [has, entry] = names.length === 1 ? ["has", "its entry"] : ["have", "their entries"];

  return { kind: "app-folder-gone", message: `${names.join(", ")} ${has} no App at ${path} any more, so a copy can't be deployed. If that is right, take ${entry} out of ${linkFileName}.`, path, apps: names };
}

/** Notice `env-local-address`, with what to write in azine.json. The value isn't said. */
export function localAddressNamed(app: string, scopes: readonly string[], { key, file, path, targets }: { key: string; file: string; path?: string; targets: string[] }): TemplateNotice {
  const [target = ""] = targets;
  const address = JSON.stringify({ [key]: { app: target, ...(path !== undefined && { path }) } });

  return { kind: "env-local-address", message: `${key} in ${file} is a URL on this computer, so ${linkFileName} asks each copy for its value. If it is ${targets.length === 1 ? target : `one of your apps (${targets.join(", ")})`}, change ${app} in ${linkFileName}: set ${key} in "env" to ${JSON.stringify(scopes)}, and add "addresses": ${address}.`, app, key, targets: [...targets] };
}

export function envKeysNotListed(app: string, keys: string[]): TemplateNotice {
  return { kind: "env-keys-not-listed", message: `The env files of ${app} have ${keys.join(", ")}, and ${linkFileName} doesn't. If a copy needs ${keys.length === 1 ? "it" : "them"}, run azine template again with --env-file.`, app, keys };
}

export function historyHasDetails(): TemplateNotice {
  return { kind: "history-has-details", message: "The repository's git history still has this Project's Azure details. To publish the code safely, start a new repository without that history." };
}

export function unknownFieldsKept(fields: string[]): TemplateNotice {
  return { kind: "unknown-fields-kept", message: `azine doesn't know ${fields.join(", ")} and left ${fields.length === 1 ? "it" : "them"} in ${linkFileName}: check that ${fields.length === 1 ? "it says" : "they say"} nothing you want to keep out of git.`, fields };
}

export function envNamesUnread({ unread, holderUnread }: UnnamedEnvRead): TemplateNotice {
  const whose = [...(unread.length === 0 ? [] : [`of ${unread.join(", ")}`]), ...(holderUnread ? ["of Previews and Development"] : [])].join(" and ");

  return { kind: "env-names-unread", message: `This login can't read the env keys ${whose} in Azure, so ${linkFileName} may lack the names of some. Run azine template again with a login that can.`, apps: [...unread], previews: holderUnread };
}

export function otherAppsKept(apps: string[]): TemplateNotice {
  const [is, runs, its, comes] = apps.length === 1 ? ["is", "it runs", "its entry", "comes"] : ["are", "they run", "their entries", "come"];

  return { kind: "other-apps-kept", message: `${apps.join(", ")} ${is} in Azure and not in this checkout's apps, so ${linkFileName} keeps where ${runs} under otherApps. Once ${its} ${comes} by a merge, azine deploys ${apps.length === 1 ? "it" : "them"} as before.`, file: linkFileName, apps };
}

export function otherAppsUnread(why: string): TemplateNotice {
  const ends = /[.!?]$/.test(why) ? "" : ".";

  return { kind: "other-apps-unread", message: `azine couldn't look in Azure for Apps that this checkout doesn't have: ${why}${ends} If a teammate deployed one, keep that teammate's ${localFileName} until the App is in ${linkFileName}.` };
}

export function localFileLeft(): TemplateNotice {
  return { kind: "local-file-left", message: `${localFileName} is still here, and azine no longer reads it. Delete it when nobody needs it.`, file: localFileName };
}

export function localFileLacks(apps: string[], why: string): TemplateNotice {
  return { kind: "local-file-lacks", message: `${localFileName} says nothing of ${apps.join(", ")}, and azine couldn't settle it from Azure (${why}). The next azine deploy looks again. A teammate's newer file has it too.`, apps };
}

type OtherFiles = Extract<TemplateNotice, { kind: "other-files-kept" }>["projects"];

/** Notice `other-files-kept`; `isHere`: the folder has a local file of its own, which must go first. */
export function otherFilesKept(projects: OtherFiles, isHere: boolean): TemplateNotice {
  const named = projects.map(({ name, resourceGroup, projectId }) => `${name} in ${resourceGroup} (${projectId})`).join(", ");

  return { kind: "other-files-kept", message: `azine also kept the ${localFileName} of ${named} for this folder. To go back to it, ${isHere ? `move ${localFileName} out of the folder and ` : ""}run azine template --restore --project-id <id>.`, projects };
}

export function secretsLeft({ repository, saved }: Pick<FoundCi, "repository" | "saved">, because: "default-branch" | "commit" | "unread"): TemplateNotice {
  const command = "azine template --undo";
  const name = `${repository.owner}/${repository.name}`;

  const why = {
    "default-branch": `the workflow on ${repository.defaultBranch} still reads them. Once the new one is on ${repository.defaultBranch}, run ${command} again, which deletes them.`,
    commit: `the workflow in your last commit still reads them. Commit and push the new one, then run ${command} again, which deletes them.`,
    unread: `GitHub didn't let this login read the workflow on ${repository.defaultBranch}, which may still need them. Run ${command} again with a login that can read the code, which deletes them.`,
  }[because];

  return { kind: "secrets-left", message: `The GitHub secrets of ${name} stay for now: ${why}`, repository: name, secrets: [...saved], because, command };
}
