// A lost azine.local.json, brought back from the copy azine kept on this
// machine: offered at a terminal by every command that needs the file, and
// put back by `azine template --restore`.

import { dirname } from "node:path";

import { appsLacking, AzineError, localFileName, plain, projectOf } from "@azine/engine";
import { Box } from "ink";

import { homeRelative } from "./deploy-log.ts";
import { stringValue } from "./flag-values.ts";
import { printJson } from "./json-print.ts";
import { findProjectFiles, keptOf, localFileAt, lostIn, notDeployedHere, readLink, restoreLocalFile, writeLink } from "./link.ts";
import { noticeLines } from "./link-notices-printed.tsx";
import { withLocalDetails } from "./local-details.tsx";
import { loginForSubscription } from "./login/project.ts";
import { isSameName, keptProject, LostLocalFile, placeOf } from "./lost-local-file.ts";
import { localFileLacks, otherFilesKept } from "./template-notices.ts";
import { Cancelled, Dim, Fact, goBackToLine, Line, printLines, Styled } from "./tui/look.tsx";
import { choose, confirmNoByDefault, WentBack } from "./tui/questions.tsx";
import { keepStanding, standingLines } from "./tui/standing.ts";
import { ago } from "./tui/time.ts";

import type { Link } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { KeptLocalFile } from "./kept-local-files.ts";
import type { Lost } from "./lost-local-file.ts";
import type { TemplateNotice } from "./template-notices.ts";

const leftAsItWas = () => new Cancelled("Cancelled.", "Nothing was written.");

/**
 * Runs a command, and at a terminal offers the copy azine kept when the
 * Project's local file is gone: yes puts it back and runs the command on it.
 * No to a deploy goes on as a new copy, and esc at that deploy's first
 * question comes back here; any other command has no Project to work on
 * then. The file is read before a command does anything, so running it
 * again repeats nothing.
 */
export async function offeringLostFile(invocation: Invocation, run: (invocation: Invocation) => Promise<number | void>): Promise<number | void> {
  try {
    return await run(invocation);
  } catch (error) {
    if (!(error instanceof LostLocalFile) || error.lost.kept.length === 0 || !invocation.interactive) throw error;

    return afterOffer(invocation, error.lost, run);
  }
}

async function afterOffer(invocation: Invocation, lost: Lost, run: (invocation: Invocation) => Promise<number | void>): Promise<number | void> {
  const { io } = invocation;
  const deploys = invocation.command.name === "deploy";

  keepStanding(io);

  const above = standingLines(io);

  for (let declined = false; ; declined = true) {
    const picked = await askWhich(invocation, lost, { deploys, declined });

    if (picked !== null) {
      await restoreLocalFile(lost.root, picked, io);

      return run(invocation);
    }

    if (!deploys) throw notRestored();

    try {
      return await run({ ...invocation, declinedRestore: true });
    } catch (error) {
      if (!(error instanceof WentBack)) throw error;

      goBackToLine(io, above);
    }
  }
}

/** NOT_LINKED after a no: the folder goes on without its file, which only a deploy can. */
function notRestored(): AzineError {
  return new AzineError("NOT_LINKED", `Without ${localFileName}, azine doesn't know where this Project is deployed`, {
    hint: "run azine template --restore to bring the file back, or azine deploy to set up a new copy in your own Azure",
  });
}

/** Which kept file to bring back; null for none. One of another name than azine.json's isn't the answer ⏎ takes. */
async function askWhich({ io }: Invocation, { kept, project, main }: Lost, { deploys, declined }: { deploys: boolean; declined: boolean }): Promise<KeptLocalFile | null> {
  const isOne = kept.length === 1 && main === null;
  const none = { value: null, label: isOne ? "No" : "None of them", detail: deploys ? "set up a new copy in your own Azure" : "stop here, and leave it as it is" };
  const sameName = kept.findIndex((entry) => isSameName(entry, project));

  const options = [...kept, ...(main === null ? [] : [main])].map((entry) => ({
    value: entry,
    label: isOne ? "Yes" : plain(entry.name),
    detail: `${isOne ? `${plain(entry.name)} · ` : ""}group ${plain(entry.project.resourceGroup)} · subscription ${plain(entry.project.subscription)}`,
    more: [
      { text: `${entry === main ? "the main checkout's Project" : `kept ${ago(entry.savedAt, io.clock.now())}`}${entry.project.apps.length === 0 ? "" : ` · ${entry.project.apps.map(plain).join(", ")}`}` },
      ...(isSameName(entry, project) ? [] : [{ text: `azine.json is of ${plain(project)}: another repository may have been in this folder`, hue: "yellow" as const }]),
    ],
  }));

  const title = main !== null ? `${localFileName} of this git worktree is gone. Which Project do you want here?` : `${localFileName} is gone. Restore ${isOne ? "the copy" : "which of the copies"} azine kept?`;

  return choose<KeptLocalFile | null>(
    io,
    {
      title,
      options: [...options, none],
      start: declined || sameName === -1 ? options.length : sameName,
      answered: (answer) => (
        <Line mark={answer === null ? "failed" : "ok"}>
          {`${title} `}
          <Styled hue="cyan">{answer === null ? (deploys ? "no, a new copy" : "no") : isOne ? "yes" : `${plain(answer.name)}${answer === main ? ", the main checkout's Project" : ""}`}</Styled>
        </Line>
      ),
    },
    leftAsItWas(),
  );
}

/**
 * `azine template --restore`: puts back the local file azine kept for the
 * folder. The file says itself which Project it is of, so Azure is asked
 * nothing for that; only what an older one lacks of azine.json's Apps is
 * looked for there, once the file is back.
 */
export async function restoreTemplate(invocation: Invocation): Promise<void> {
  const { io, values } = invocation;

  if (values.undo === true) throw new AzineError("INVALID_ARGUMENTS", "--restore and --undo don't go together", { hint: "run azine template --restore first, then azine template --undo" });

  const found = await findProjectFiles(io.cwd, io, { lost: "pass" });

  if (found === null) throw new AzineError("NOT_LINKED", "No azine.json in this folder or above it: azine template --restore works on a Template that azine deployed from this folder");

  const { read, root } = found;
  const wanted = stringValue(values, "project-id");

  if (read.link !== null) {
    // A git worktree that uses the main checkout's file can go back to a Project of its own.
    const own = wanted === undefined || wanted === read.link.projectId || !(await usesMainCheckout(root, io)) ? [] : (await lostIn(root, read.link.name, io)).kept;

    if (!own.some((entry) => entry.project.projectId === wanted)) {
      await nothingToRestore(invocation, root, read.link, wanted);

      return;
    }
  }

  const lost = await lostIn(root, read.link?.name ?? read.template?.name ?? "", io);
  const { kept, unread, main } = lost;

  if (kept.length + unread.length === 0) throw notDeployedHere(io.env);

  if (kept.length === 0 && (main === null || wanted !== main.project.projectId)) throw new LostLocalFile(lost);

  const picked = await pick(invocation, lost, wanted);

  await restoreLocalFile(root, picked, io);

  const link = await readLink(root, io);

  if (link === null) throw new AzineError("INTERNAL_ERROR", `${localFileName} was put back and can't be read`);

  // The main checkout has its file: nothing was written.
  if (picked === main) {
    await nothingToRestore(invocation, root, link, wanted);

    return;
  }

  const lacks = await completed(invocation, root, link);
  const others = kept.filter((entry) => entry !== picked);
  const notices = [...lacks, ...(others.length > 0 ? [otherFilesKept(others.map(keptProject), !(await usesMainCheckout(root, io)))] : [])];

  if (invocation.json) {
    printJson(io, "template", { template: true, changed: true, files: [localFileName], moved: [], envKeys: [], restored: keptProject(picked), notices });

    return;
  }

  printLines(
    io,
    <Box flexDirection="column">
      <Line mark="ok">
        <Styled bold>{`Restored ${localFileName}`}</Styled>
      </Line>
      <Fact label="Project" width={9} whole>
        {plain(picked.name)}
        <Dim>{` · group ${plain(picked.project.resourceGroup)} · subscription ${plain(picked.project.subscription)}`}</Dim>
      </Fact>
      <Fact label="File" width={9} whole>
        {homeRelative(await localFileAt(root, io), io.env)}
      </Fact>
      {noticeLines(notices)}
    </Box>,
  );
}

/** Whether the folder has no local file and reads the main checkout's. */
async function usesMainCheckout(root: string, io: Invocation["io"]): Promise<boolean> {
  return dirname(await localFileAt(root, io)) !== root;
}

/** A Project whose files say where it is deployed: nothing is written, and a file that is there is never replaced. */
async function nothingToRestore({ io, json }: Invocation, root: string, link: Link, wanted: string | undefined): Promise<void> {
  const isTemplate = link.template === true;
  const { kept } = await keptOf(root, io);
  const usesMain = isTemplate && (await usesMainCheckout(root, io));

  if (wanted !== undefined && wanted !== link.projectId) {
    throw new AzineError("INVALID_ARGUMENTS", `This folder is of the Project ${link.projectId}, and azine doesn't write over its files; nothing was changed`, {
      hint: isTemplate ? `move ${localFileName} out of the folder, then run azine template --restore --project-id ${wanted} again` : "run azine template first: --restore works on a Template",
    });
  }

  const others = isTemplate ? kept.filter((entry) => entry.project.projectId !== link.projectId) : [];
  const notices = others.length === 0 ? [] : [otherFilesKept(others.map(keptProject), !usesMain)];

  if (json) {
    printJson(io, "template", { template: isTemplate, changed: false, files: [], moved: [], envKeys: [], notices });

    return;
  }

  printLines(
    io,
    <Box flexDirection="column">
      <Line mark="ok">{usesMain ? `This git worktree uses the main checkout's ${localFileName}, of ${plain(link.name)} · nothing to restore` : isTemplate ? `${localFileName} of ${plain(link.name)} is here · nothing to restore` : `${plain(link.name)} isn't a Template · nothing to restore`}</Line>
      {noticeLines(notices)}
    </Box>,
  );
}

/** The kept file to bring back: the one `--project-id` names, the only one, or the one a person picks. */
async function pick(invocation: Invocation, lost: Lost, wanted: string | undefined): Promise<KeptLocalFile> {
  const { io, values, interactive } = invocation;
  const { kept, project, main } = lost;
  const named = [...kept, ...(main === null ? [] : [main])].find((entry) => entry.project.projectId === wanted);

  if (named !== undefined) return named;

  if (wanted !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `azine kept no ${localFileName} of the Project ${wanted} for this folder. It kept those of ${kept.map((entry) => `${entry.project.projectId} (${placeOf(entry)})`).join("; ")}`, { hint: "run azine template --restore again with one of these as --project-id" });
  }

  const [only, ...others] = kept;

  if (only !== undefined && others.length === 0) {
    if (isSameName(only, project) || values.yes === true) return only;

    if (!interactive) throw new AzineError("CONFIRM_REQUIRED", `The copy azine kept is of ${placeOf(only)}, and this folder's azine.json is of ${project}; azine restores it only with --yes`, { hint: `ask your user whether this folder deploys ${only.name}. If it does, run azine template --restore --yes`, details: { projects: [keptProject(only)] } });

    printLines(io, <Line mark="notice">{`The copy azine kept is of ${plain(placeOf(only))}. This folder's azine.json is of ${plain(project)}.`}</Line>);
    await confirmNoByDefault(io, "Restore it?", leftAsItWas());

    return only;
  }

  if (!interactive) {
    throw new AzineError("CHOICE_REQUIRED", `azine kept the ${localFileName} of ${kept.length} Projects for this folder: ${kept.map(placeOf).join("; ")}`, {
      hint: "ask your user which Project in details.projects this folder deploys. Then run azine template --restore --project-id <projectId>",
      details: { missing: [{ choice: "project-id", flags: ["--project-id <id>"], dependsOn: [] }], projects: kept.map(keptProject) },
    });
  }

  const picked = await askWhich(invocation, lost, { deploys: false, declined: false });

  if (picked === null) throw leftAsItWas();

  return picked;
}

/**
 * What an older file lacks of azine.json's Apps, from Azure. The file is
 * back whatever Azure says: no login, no right to read or no answer is said
 * as a notice, never taken for an App that isn't there.
 */
async function completed(invocation: Invocation, root: string, link: Link): Promise<TemplateNotice[]> {
  const lacking = appsLacking(link);

  if (lacking.length === 0) return [];

  try {
    const login = await loginForSubscription(invocation, projectOf(link), link.stages.production.subscription);
    const found = await withLocalDetails(invocation, login, link);
    const { notices } = await writeLink(root, found.link, invocation.io);

    return [...found.notices, ...notices, ...(found.unsure.length > 0 ? [localFileLacks(found.unsure.map((app) => app.app), found.unsure.map((app) => `${app.app}: ${app.why}`).join("; "))] : [])];
  } catch (error) {
    if (!(error instanceof AzineError)) throw error;

    return [localFileLacks(lacking, error.message)];
  }
}
