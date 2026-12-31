// `azine template --undo`: the Project's Azure details go back into
// azine.json, its workflow holds its IDs again, and the GitHub secrets go
// once nothing reads them.

import { appsLacking, AzineError, ciPinShort, ciWorkflowPath, linkFileName, localFields, pinnedAzineVersion, plain, projectOf, withoutSavedCopy, withPinnedVersion } from "@azine/engine";
import { Box } from "ink";

import { printWorkflowDiff } from "./ci-init-screens.tsx";
import { readsSecrets } from "./ci-init.ts";
import { checkCiPin } from "./ci-pin.tsx";
import { deleteSecrets } from "./ci-secrets.ts";
import { remoteRepository } from "./git.ts";
import { printJson } from "./json-print.ts";
import { filesToWrite, otherAppsAfter } from "./link.ts";
import { noticeLines } from "./link-notices-printed.tsx";
import { wholeLink } from "./local-details.tsx";
import { loginForSubscription } from "./login/project.ts";
import { visibilityUnknown } from "./public-repo-notices.ts";
import { visibilityOf } from "./public-repo.tsx";
import { foundCi, secretsInUse, workflowDue, workflowsOf, writeWorkflow } from "./template-ci.ts";
import { localFileLeft, otherAppsKept, otherAppsUnread, secretsLeft } from "./template-notices.ts";
import { nothingWritten, refuseRunning, sameLink, writeHeld } from "./template-write.ts";
import { diffText } from "./text-diff.ts";
import { Dim, Fact, Line, printLines, Styled } from "./tui/look.tsx";
import { confirm, confirmNoByDefault } from "./tui/questions.tsx";
import { sentenceList } from "./tui/scope-grid.tsx";
import { azineVersion } from "./version.ts";

import type { Link } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { WholeLink } from "./local-details.tsx";
import type { Visibility } from "./public-repo.tsx";
import type { FoundCi, WorkflowDue } from "./template-ci.ts";
import type { TemplateNotice } from "./template-notices.ts";
import type { Changes, Project } from "./template-write.ts";

/** What an undo puts into azine.json: the Link, and the Apps that neither file names. */
type UndoneLink = Pick<WholeLink, "link" | "others"> & { notices: TemplateNotice[] };

/**
 * The Link with what an older local file lacks, from Azure, before it goes
 * into azine.json as the whole of it: a push of one without an App's
 * details could make that App again. Apps that neither file names too, as
 * nothing reads a teammate's local file any more. LOCAL_FILE_OUTDATED for
 * what Azure doesn't tell. Where Azure can't be asked and the files lack
 * nothing they name, the undo goes on and says what it didn't look for.
 */
async function completedLink(invocation: Invocation, { link, read }: Project): Promise<UndoneLink> {
  if (link.template !== true) return { link, others: [], notices: [] };

  try {
    const login = await loginForSubscription(invocation, projectOf(link), link.stages.production.subscription);

    return await wholeLink(invocation, login, read, link, "azine template --undo");
  } catch (error) {
    if (appsLacking(link).length > 0 || !(error instanceof AzineError) || error.code === "LOCAL_FILE_OUTDATED") throw error;

    return { link, others: [], notices: [otherAppsUnread(error.message)] };
  }
}

export async function undo(invocation: Invocation, project: Project): Promise<void> {
  const { io } = invocation;
  const { root } = project;
  const isTemplate = project.link.template === true;

  await refuseRunning(invocation, project.link);

  const found = await foundCi(invocation, project, "azine template --undo");
  const { link: withDetails, others, notices: completed } = await completedLink(invocation, project);
  // Which save of CI's copy the local file went with says nothing in an azine.json that holds everything.
  const link = withoutSavedCopy(withDetails);
  const { template: _template, ...whole } = link;
  const { existing = null, file = "" } = found?.workflow ?? {};
  let workflow: WorkflowDue | null = null;

  if (found !== null && existing !== null && readsSecrets(existing)) {
    const login = await loginForSubscription(invocation, projectOf(link), link.stages.production.subscription);
    const { withIds, withSecrets } = await workflowsOf(invocation, login, link, found, "azine template --undo");

    workflow = workflowDue(file, existing, withIds, withSecrets);
  }

  // Last, and only once no push can need them: until then the workflow on GitHub reads them.
  const inUse = found === null || found.saved.length === 0 ? null : await secretsInUse(invocation, root, found);
  const deleted = found === null || inUse !== null ? [] : found.saved;
  const linkFiles = isTemplate ? await filesToWrite(root, whole, io, others) : [];
  const otherApps = isTemplate ? await otherAppsAfter(root, whole, io, others) : [];
  const files = [...linkFiles, ...(workflow === null ? [] : [ciWorkflowPath])];
  const changes: Changes = { files, moved: isTemplate ? [...localFields(link), ...otherApps.map((app) => `otherApps.${app}`)] : [], envKeys: [], ...(deleted.length > 0 && { secretsDeleted: deleted }) };
  const left = found === null || inUse === null ? [] : [secretsLeft(found, inUse.by)];

  if (files.length + deleted.length === 0) {
    if (invocation.json) printJson(io, "template", { template: false, changed: false, ...changes, notices: left });
    else {
      printLines(
        io,
        <Box flexDirection="column">
          <Line mark="ok">{`${plain(link.name)} isn't a Template${left.length === 0 ? " · nothing to undo" : ""}`}</Line>
          {noticeLines(left)}
        </Box>,
      );
    }

    return;
  }

  // Only what goes back into azine.json can tell anyone anything.
  const seen: Visibility = isTemplate ? await visibilityBeforeUndo(invocation, root, found) : { kind: "none" };
  const bump = workflow !== null || !isTemplate ? null : await checkCiPin(invocation, { command: "template", root, writes: ["azine.json"] });

  if (invocation.values.yes !== true) await confirmUndo(invocation, link, { changes, workflow, seen });

  if (isTemplate) {
    const undone = (now: Link) => {
      const { template: _now, ...rest } = sameLink(now, project.link) ? link : withoutSavedCopy(now);

      return rest;
    };

    await writeHeld(invocation, project, undone, bump, {
      others,
      // A pin that can't read this azine.json goes first; the rest of that workflow goes on reading the secrets.
      async before(next) {
        const pinned = workflow?.existing == null ? null : pinnedAzineVersion(workflow.existing);

        if (workflow?.existing != null && pinned !== null && ciPinShort(io.formats, ["azine.json"], pinned) !== null) await writeWorkflow({ file, text: withPinnedVersion(workflow.existing, azineVersion) });

        return next;
      },
    });
  }

  // The workflow that holds the IDs after the azine.json that says where: it would fail on a Template's.
  if (workflow !== null) await writeWorkflow(workflow);

  if (found !== null && deleted.length > 0) await deleteSecrets(invocation, found, deleted);

  // Asked about at a terminal already.
  const saidNothing = seen.kind === "unknown" && (invocation.values.yes === true || !invocation.interactive) ? [visibilityUnknown(seen.name)] : [];
  const notices: TemplateNotice[] = [...completed, ...(otherApps.length > 0 ? [otherAppsKept(otherApps)] : []), ...(isTemplate ? [localFileLeft()] : []), ...left, ...saidNothing];

  if (invocation.json) {
    printJson(io, "template", { template: false, changed: true, ...changes, notices });

    return;
  }

  printLines(
    io,
    <Box flexDirection="column">
      <Line mark="ok">
        <Styled bold>{isTemplate ? `${linkFileName} says again where ${plain(link.name)} is deployed` : files.length > 0 ? `Wrote ${ciWorkflowPath} with its IDs` : `${plain(link.name)} isn't a Template any more on GitHub either`}</Styled>
      </Line>
      {files.length === 0 ? null : (
        <Fact label="Commit" width={9} whole>
          {workflow === null ? `${linkFileName}, so a clone is enough to deploy ${plain(link.name)}` : files.join(" and ")}
          {files.length > 1 ? <Dim> · in one commit, so each push finds both</Dim> : null}
        </Fact>
      )}
      {deleted.length === 0 ? null : (
        <Fact label="Deleted" width={9} whole>
          {deleted.join(", ")}
          <Dim> · GitHub secrets nothing reads any more</Dim>
        </Fact>
      )}
      {noticeLines(notices)}
    </Box>,
  );
}

/** The question before an undo, or CONFIRM_REQUIRED where nobody can be asked: no by default where the details may become public, or a secret goes. None for a private Project whose files alone change. */
async function confirmUndo(invocation: Invocation, link: Link, { changes, workflow, seen }: { changes: Changes; workflow: WorkflowDue | null; seen: Visibility }): Promise<void> {
  const { io } = invocation;
  const { secretsDeleted = [] } = changes;
  const isTemplate = link.template === true;
  const warned = seen.kind === "public" ? `${seen.name} is public on GitHub: anyone can read ${linkFileName} once you push it, and git history keeps it` : seen.kind === "unknown" ? `GitHub didn't say whether ${seen.name} is public. If it is, anyone can read ${linkFileName} once you push it, and git history keeps it` : null;

  if (!invocation.interactive) {
    const does = [...(isTemplate ? [`puts where ${plain(link.name)} is deployed back into ${linkFileName}`] : []), ...(workflow === null ? [] : [`writes ${ciWorkflowPath} with its IDs`]), ...(secretsDeleted.length === 0 ? [] : [`deletes the GitHub secrets ${secretsDeleted.join(", ")}`])];

    throw new AzineError("CONFIRM_REQUIRED", `azine template --undo ${sentenceList(does)}${warned === null ? "" : `. ${warned}`}; it goes ahead only with --yes`, {
      hint: seen.kind === "public" ? "tell your user that the repository is public, so everyone can read the Project's Azure details after a push. Run azine template --undo again with --yes after they confirm" : seen.kind === "unknown" ? "ask your user whether the repository is public: everyone could then read the Project's Azure details after a push. Run azine template --undo again with --yes after they confirm" : isTemplate ? "tell your user that azine.json will hold the Project's Azure details again. Run azine template --undo again with --yes after they confirm" : "tell your user what changes. Run azine template --undo again with --yes after they confirm",
      details: { ...changes, public: seen.kind === "public", ...(workflow?.diff != null && { diff: diffText(workflow.diff) }) },
    });
  }

  if (warned === null && workflow === null && secretsDeleted.length === 0) return;

  printLines(
    io,
    <Box flexDirection="column">
      {warned === null ? null : <Line mark="notice">{warned}</Line>}
      {workflow === null ? null : (
        <Fact label="Writes" width={11} whole>
          {ciWorkflowPath}
          <Dim> · with its IDs, no secrets</Dim>
        </Fact>
      )}
      {secretsDeleted.length === 0 ? null : (
        <Fact label="Deletes" width={11} whole>
          {secretsDeleted.join(", ")}
          <Dim> · GitHub secrets nothing reads any more</Dim>
        </Fact>
      )}
    </Box>,
  );

  if (workflow?.diff != null) printWorkflowDiff(io, ciWorkflowPath, workflow.diff);

  const question = isTemplate ? `Put the details back into ${linkFileName}?` : secretsDeleted.length > 0 ? "Delete the secrets?" : `Write ${ciWorkflowPath}?`;

  await (warned !== null || secretsDeleted.length > 0 ? confirmNoByDefault : confirm)(io, question, nothingWritten());
}

/** `visibilityOf` the folder's repository; the one CI deploys from was read already. */
async function visibilityBeforeUndo(invocation: Invocation, root: string, found: FoundCi | null): Promise<Visibility> {
  const remote = found === null ? null : await remoteRepository(root, invocation.io.env);

  if (found === null || remote === null || !("owner" in remote)) return visibilityOf(invocation, root);

  const { repository } = found;
  const name = `${remote.owner}/${remote.name}`;

  if (name.toLowerCase() !== `${repository.owner}/${repository.name}`.toLowerCase()) return visibilityOf(invocation, root);

  return repository.private ? { kind: "private" } : { kind: "public", name };
}
