// A Template whose azine.local.json is gone from its folder while azine has
// a copy of it: what a command says that nobody can answer. At a terminal
// azine offers the copy instead (restore-local-file.tsx).

import { AzineError, localFileName } from "@azine/engine";

import type { KeptLocalFile, KeptLocalFiles } from "./kept-local-files.ts";

/**
 * What is known of a lost local file: the Project's root folder, its name in
 * azine.json there, and what azine kept for the folder. `main`: the folder
 * is in a git worktree that had a Project of its own, and this is the
 * other one, which the main checkout deploys; null anywhere else.
 */
export type Lost = KeptLocalFiles & { root: string; project: string; main: KeptLocalFile | null };

/** A new copy instead of the Project the folder deployed. */
const newCopyCommand = "azine deploy --new-copy";

/** `gallery, in the group rg-gallery of subscription 0000…`: the Project a kept file names. */
export function placeOf({ name, project }: KeptLocalFile): string {
  return `${name}, in the group ${project.resourceGroup} of subscription ${project.subscription}`;
}

/** Whether a kept file is of the Project that azine.json is about now. Another repository may have been in the folder before, so one with another name is never taken without a yes. */
export function isSameName({ name }: KeptLocalFile, project: string): boolean {
  return name === project;
}

/** A kept file as `details.projects` lists it. */
export function keptProject({ name, project, savedAt, folder }: KeptLocalFile) {
  return { projectId: project.projectId, name, subscription: project.subscription, resourceGroup: project.resourceGroup, savedAt, folder };
}

/** LOCAL_FILE_MISSING with what azine kept, `lost`, for the offer at a terminal. */
export class LostLocalFile extends AzineError {
  readonly lost: Lost;

  constructor(lost: Lost) {
    const main = lost.main === null ? "" : ` The main checkout deploys another Project: ${placeOf(lost.main)}.`;

    super("LOCAL_FILE_MISSING", `This ${lost.main === null ? "folder" : "git worktree"}'s ${localFileName}, which says where the Project is deployed, is gone. ${keptText(lost)}.${main} Nothing was changed`, {
      hint: hintFor(lost),
      details: { file: localFileName, restorable: lost.kept.length > 0, projects: lost.kept.map(keptProject), ...(lost.unread.length > 0 && { unread: lost.unread }), ...(lost.main !== null && { mainCheckout: keptProject(lost.main) }) },
    });
    this.lost = lost;
  }
}

function keptText({ kept, unread, project }: Lost): string {
  const [only, ...others] = kept;

  if (only === undefined) return `azine kept a copy of it and can't read it: ${unread.join(", ")}`;

  if (others.length > 0) return `azine kept a copy of it for each of ${kept.length} Projects: ${kept.map(placeOf).join("; ")}`;

  return `azine kept a copy of it: ${placeOf(only)}${isSameName(only, project) ? "" : `. This folder's azine.json is of ${project}, so the copy may be from another repository that was here`}`;
}

function hintFor({ kept, project, main }: Lost): string {
  const [only, ...others] = kept;
  const original = main === null ? "" : `If your user wants the main checkout's Project here instead, run azine template --restore --project-id ${main.project.projectId}. `;
  const instead = `${original}To set up a new copy in your own Azure instead, run ${newCopyCommand}`;

  if (only === undefined) return `make the files in details.unread readable, or ask a teammate for ${localFileName}. ${instead}`;

  if (others.length > 0) return `ask your user which Project in details.projects this folder deploys. Then run azine template --restore --project-id <projectId>. ${instead}`;

  if (!isSameName(only, project)) return `ask your user whether this folder deploys ${only.name}. If it does, run azine template --restore --yes. ${instead}`;

  return `run azine template --restore to bring the file back, then the same command again. ${instead}`;
}
