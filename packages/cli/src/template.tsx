import { ArmClient, AzineError, copyAtRisk, copyIsGone, ciWorkflowPath, linkFileName, localFields, localFileName, ciSecretNames, plain, projectOf, unknownCommitted, unnamedEnv, withNamedEnv } from "@azine/engine";
import { Box } from "ink";

import { runCommand } from "./build/run.ts";
import { printWorkflowDiff } from "./ci-init-screens.tsx";
import { copyTimeIn, withSavedCopy } from "./ci-init.ts";
import { checkCiPin } from "./ci-pin.tsx";
import { checkSecretFits, checkStillThere, replaceSecretsFlag, riskSaid, savedCopy, saveSecrets } from "./ci-secrets.ts";
import { noticeLines } from "./link-notices-printed.tsx";
import { ciCopyGone } from "./link-notices.ts";
import { armDeps } from "./deps.ts";
import { printJson } from "./json-print.ts";
import { filesToWrite, findProjectFiles, trackedNotices } from "./link.ts";
import { loginForSubscription } from "./login/project.ts";
import { refuseOthersFile } from "./public-repo.tsx";
import { templateBeforeDeploy } from "./template-before-deploy.tsx";
import { restoreTemplate } from "./restore-local-file.tsx";
import { foundCi, githubDue, writeWorkflow } from "./template-ci.ts";
import { envNamesUnread, historyHasDetails, switchedLocalFile, unknownFieldsKept } from "./template-notices.ts";
import { undo } from "./template-undo.tsx";
import { nothingWritten, refuseRunning, sameLink, writeHeld } from "./template-write.ts";
import { diffText } from "./text-diff.ts";
import { Cancelled, Dim, Fact, Line, printLines, Sentence, Styled, whileWorking } from "./tui/look.tsx";
import { confirm, confirmNoByDefault } from "./tui/questions.tsx";

import type { CopyAtRisk, Link, UnnamedEnv, UnnamedEnvRead } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { LinkNotice } from "./link-notices.ts";
import type { Login } from "./login/logins.ts";
import type { FoundCi, WorkflowDue } from "./template-ci.ts";
import type { TemplateNotice } from "./template-notices.ts";
import type { Changes, Project } from "./template-write.ts";

/**
 * `azine template`: the Project's details in Azure move from azine.json to
 * azine.local.json, which git ignores, so the repository can be published;
 * on a Template, what is missing of that is repaired. `--undo` puts the
 * details back into azine.json. Nothing changes in Azure.
 */
export async function template(invocation: Invocation): Promise<void> {
  const { io, values } = invocation;

  const choice = beforeDeployFlags.find((flag) => values[flag] !== undefined);
  const beside = values.restore === true ? "--restore" : values.undo === true ? "--undo" : null;

  if (choice !== undefined && beside !== null) throw new AzineError("INVALID_ARGUMENTS", `--${choice} says what a copy starts from, and doesn't go with ${beside}; nothing was changed`, { hint: `run azine template ${beside} without --${choice}` });

  if (values.restore === true) {
    await restoreTemplate(invocation);

    return;
  }

  if (values["project-id"] !== undefined) throw new AzineError("INVALID_ARGUMENTS", "--project-id goes with --restore", { hint: "run azine template --restore --project-id <id>, or azine template without it" });

  const found = await findProjectFiles(io.cwd, io);

  const link = found?.read.link ?? null;

  if (found === null || link === null) {
    await templateBeforeDeploy(invocation, found);

    return;
  }

  const { read, root } = found;

  if (choice !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `--${choice} says what a copy starts from before the Project is deployed, and ${plain(link.name)} is deployed from this folder; nothing was changed`, {
      hint: `run azine template without --${choice}: ${linkFileName} keeps what ${plain(link.name)} has. To change it, use azine deploy, azine app set or azine access`,
    });
  }

  const project = { link, read, root };

  await (values.undo === true ? undo(invocation, project) : make(invocation, project));
}

/** The flags that answer what only a folder that isn't deployed from here is asked. */
const beforeDeployFlags = ["app", "access", "network", "previews", "preview-access", "env-file", "no-env", "skip-env", "project-name", "target", "build-command", "start-command"] as const;

/** The Project as a Template, its unnamed env keys named. */
const templateOf = (link: Link, envKeys: readonly UnnamedEnv[]): Link => ({ ...withNamedEnv(link, envKeys), template: true });

async function make(invocation: Invocation, project: Project): Promise<void> {
  const { io } = invocation;
  const { link, read, root } = project;
  const isNew = link.template !== true;

  if (isNew) await refuseOthersFile(root, link.projectId, io);

  await refuseRunning(invocation, link);

  const found = await foundCi(invocation, project, "azine template");
  // At the switch CI's copy, where there is one, is replaced with what azine.json holds; on a Template one that is there stays.
  const passed = found === null || !isNew ? null : await passedRisk(invocation, link, found);
  const login = await loginForSubscription(invocation, projectOf(link), link.stages.production.subscription);
  const onGitHub = found === null ? null : await githubDue(invocation, login, project, found);
  const { value, others } = onGitHub ?? { value: link, others: [] };
  const env = await envInAzure(invocation, login, value);
  const secrets = onGitHub?.secrets ?? [];
  const savesCopy = secrets.some((secret) => secret.name === ciSecretNames.localFile);
  // The local file changes with each save of CI's copy: it keeps which one it goes with.
  const linkFiles = await filesToWrite(root, savesCopy ? withSavedCopy(templateOf(value, env.apps), { at: "", sha256: "" }) : templateOf(value, env.apps), io, others);
  const workflow = onGitHub?.workflow ?? null;
  const files = [...linkFiles, ...(workflow === null ? [] : [ciWorkflowPath])];
  const gone = savesCopy && found !== null && copyIsGone(link, found.repository.id, found.held) ? [ciCopyGone()] : [];
  const changes: Changes = { files, moved: isNew ? localFields(link) : [...read.strays], envKeys: env.apps, ...(secrets.length > 0 && { secrets: secrets.map((secret) => secret.name) }) };
  const unread = [...gone, ...(onGitHub?.notices ?? []), ...(env.unread.length > 0 || env.holderUnread ? [envNamesUnread(env)] : [])];
  const kept = isNew ? unknownCommitted(link) : [];

  if (files.length + secrets.length === 0) {
    await finish(invocation, project, { changes, isNew }, await trackedNotices(root, io.env), unread);

    return;
  }

  // As near as this run will write it; saving checks it again.
  if (onGitHub !== null && found !== null) for (const secret of await onGitHub.secretsOf(templateOf(value, env.apps))) await checkSecretFits(found, secret, isNew ? "a Project this large can't be a Template while GitHub Actions deploys it. Its azine.json goes on working as it is" : undefined);

  if (invocation.interactive) printChanges(invocation, link, changes, { isNew, repository: found === null ? null : `${found.repository.owner}/${found.repository.name}`, workflow, gone: gone[0]?.message ?? null });

  // A workflow this run writes pins this azine, and is there before the azine.json it has to read.
  const bump = workflow !== null || !linkFiles.includes(linkFileName) ? null : await checkCiPin(invocation, { command: "template", root, writes: ["azine.json"] });

  if (invocation.values.yes !== true) {
    if (!invocation.interactive) {
      throw new AzineError("CONFIRM_REQUIRED", `azine template ${isNew ? `moves where ${plain(link.name)} is deployed from azine.json to ${localFileName}` : `repairs ${[...files, ...secrets.map((secret) => `the GitHub secret ${secret.name}`)].join(", ")}`}; it goes ahead only with --yes`, {
        details: { ...changes, ...(workflow?.diff != null && { diff: diffText(workflow.diff) }), ...(gone.length > 0 && { notices: gone }) },
      });
    }

    await confirm(io, isNew ? `Make ${plain(link.name)} a Template?` : "Repair it?", nothingWritten());
  }

  const written = await writeHeld(invocation, project, (now) => templateOf(sameLink(now, link) ? value : now, env.apps), bump, {
    others,
    secretSaved: savesCopy,
    // The secrets first, then the workflow that reads them: it deploys with the old azine.json too, where the old workflow would fail on a Template's.
    async before(next) {
      let saved = next;

      if (onGitHub !== null && found !== null && secrets.length > 0) {
        const due = await onGitHub.secretsOf(next);
        const copy = due.find((secret) => secret.name === ciSecretNames.localFile);

        if (copy !== undefined) await checkStillThere(invocation, found, link, { passed, command: "azine template", from: isNew ? linkFileName : localFileName });

        await saveSecrets(invocation, found, due);

        if (copy !== undefined) saved = withSavedCopy(next, await savedCopy(invocation, found, copy.value, copyTimeIn(found.held)));
      }

      if (workflow !== null) await writeWorkflow(workflow);

      return saved;
    },
  });

  await finish(invocation, project, { changes, isNew }, written.notices, [...unread, ...(kept.length > 0 ? [unknownFieldsKept(kept)] : [])]);
}

/** Whether the switch may replace the copy of the local file that CI has already, from an earlier switch: null without one; asked, on no, unless a flag says so. LOCAL_FILE_OUTDATED where nobody can be asked. */
async function passedRisk(invocation: Invocation, link: Link, found: FoundCi): Promise<CopyAtRisk | null> {
  const risk = copyAtRisk(link, found.repository.id, found.held);

  if (risk === null || invocation.values[replaceSecretsFlag] === true) return risk;

  const { said, question, declined, refusal } = riskSaid(risk, { command: "azine template", project: link.name, repository: found.repository, from: linkFileName });

  if (!invocation.interactive) throw refusal;

  printLines(invocation.io, <Line mark="notice">{said}</Line>);
  await confirmNoByDefault(invocation.io, question, new Cancelled("Cancelled.", declined));

  return risk;
}

/** The env keys in Azure that azine.json doesn't name. */
async function envInAzure(invocation: Invocation, login: Login, link: Link): Promise<UnnamedEnvRead> {
  const read = unnamedEnv(new ArmClient(armDeps(invocation, login.credential), invocation.cloud), link);

  return invocation.interactive ? whileWorking(invocation.io, "Reading the names of the env keys in Azure", read) : read;
}

/** What a person reads before the question: what leaves azine.json, and the names that go into it. */
function printChanges(invocation: Invocation, link: Link, { files, moved, envKeys, secrets = [] }: Changes, { isNew, repository, workflow, gone }: { isNew: boolean; repository: string | null; workflow: WorkflowDue | null; gone: string | null }): void {
  const what = isNew ? `A Template's repository doesn't say where it is deployed, so you can publish it. Nothing changes in Azure, and ${plain(link.name)} deploys from here as before.` : `${plain(link.name)} is a Template already. This needs a repair:`;
  const ignores = files.includes(".gitignore");

  printLines(
    invocation.io,
    <Box flexDirection="column">
      <Sentence>{what}</Sentence>
      {moved.length === 0 ? null : (
        <Fact label={isNew ? "Moves" : "Takes out"} width={11} whole>
          {movedText(link, moved)}
          <Dim>{isNew ? ` · from ${linkFileName} to ${localFileName}` : ` · from ${linkFileName}; ${localFileName} has this Project's own`}</Dim>
        </Fact>
      )}
      {envKeys.length === 0 ? null : (
        <Fact label="Names" width={11} whole>
          {envKeys.map((entry) => `${plain(entry.app)}: ${Object.keys(entry.env).map(plain).join(", ")}`).join(" · ")}
          <Dim>{` · env keys only Azure has, named in ${linkFileName} without their values`}</Dim>
        </Fact>
      )}
      {ignores ? (
        <Fact label="Ignores" width={11} whole>
          {localFileName}
          <Dim> · in .gitignore</Dim>
        </Fact>
      ) : null}
      {secrets.length === 0 ? null : (
        <Fact label="Saves" width={11} whole>
          {secrets.join(", ")}
          <Dim>{` · GitHub secrets of ${plain(repository ?? "")}, before any file changes`}</Dim>
        </Fact>
      )}
      {workflow === null ? null : (
        <Fact label="Writes" width={11} whole>
          {ciWorkflowPath}
          <Dim> · it reads the secrets and holds no Azure ID</Dim>
        </Fact>
      )}
      {gone === null ? null : <Line mark="notice">{gone}</Line>}
    </Box>,
  );

  if (workflow?.diff != null) printWorkflowDiff(invocation.io, ciWorkflowPath, workflow.diff);
}

/** Each part of azine.json that says where a Project is deployed, in words, by its first key. */
const partNames = new Map([
  ["projectId", "the Project ID"],
  ["namingScheme", "the resource names"],
  ["names", "the resource names"],
  ["tags", "the tags"],
  ["appRegistration", "the app registrations"],
  ["madeAppRegistration", "the app registrations"],
  ["stages", "the subscription and what it holds"],
  ["otherApps", "the Azure names of Apps this checkout doesn't have"],
  ["ci", "the CI setup"],
  ["telemetry", "the telemetry setting"],
]);

/** The fields at `moved` in words: the Project's parts, then the Apps whose Azure names or registrations are among them. */
function movedText(link: Link, moved: readonly string[]): string {
  const keys = moved.map((path) => path.split(".")[0] ?? "");
  const parts = [...new Set(keys.flatMap((key) => partNames.get(key) ?? []))];
  const apps = link.apps.filter((app) => moved.some((path) => path === `apps.${app.name}` || path.startsWith(`apps.${app.name}.`))).map((app) => plain(app.name));

  return [...parts, ...(apps.length === 0 ? [] : [`the Azure names of ${apps.join(", ")}`])].join(", ");
}

/** What a run found and did. */
type Done = { changes: Changes; isNew: boolean };

/** What the run says at its end: what to commit and keep, and what still shows where the Project is deployed. */
async function finish(invocation: Invocation, { link, root }: Project, { changes, isNew }: Done, written: readonly LinkNotice[], said: readonly TemplateNotice[]): Promise<void> {
  const { io } = invocation;
  const inHistory = await detailsInHistory(root, link.projectId, io.env);
  const toCommit = changes.files.filter((file) => file !== localFileName);
  const changed = changes.files.length + (changes.secrets ?? []).length > 0;
  const withWorkflow = toCommit.includes(ciWorkflowPath) && toCommit.length > 1;
  // What was taken out of azine.json is in `moved` already, and the switch says to send the local file.
  const notices: TemplateNotice[] = [...(isNew ? [switchedLocalFile(toCommit, withWorkflow)] : []), ...written.filter((notice) => notice.kind !== "azure-details-removed" && !(isNew && notice.kind === "local-file-changed")), ...said, ...(inHistory ? [historyHasDetails()] : [])];

  if (invocation.json) {
    printJson(io, "template", { template: true, changed, ...changes, notices });

    return;
  }

  const title = isNew ? `${plain(link.name)} is a Template now` : !changed ? `${plain(link.name)} is a Template · nothing to repair` : `Repaired ${[...changes.files, ...(changes.secrets ?? [])].join(", ")}`;

  printLines(
    io,
    <Box flexDirection="column">
      <Line mark="ok">
        <Styled bold>{title}</Styled>
      </Line>
      {toCommit.length === 0 ? null : (
        <Fact label="Commit" width={9} whole>
          {toCommit.join(", ")}
          {withWorkflow ? <Dim> · in one commit, so each push finds them all</Dim> : null}
        </Fact>
      )}
      {isNew ? (
        <>
          <Fact label="Keep" width={9} whole>
            {`${localFileName} somewhere safe too, such as a password manager`}
            <Dim> · git doesn't have it</Dim>
          </Fact>
          <Fact label="Send" width={9} whole>
            {`${localFileName} to whoever deploys ${plain(link.name)}`}
            <Dim> · it holds no secret values</Dim>
          </Fact>
        </>
      ) : null}
      {noticeLines(notices.filter((notice) => notice.kind !== "local-file-keep"))}
    </Box>,
  );
}

/** Whether a commit of the repository, on any branch, holds this Project's details: its Project ID in an azine.json or a local file. False outside git, and for commits a shallow clone lacks. */
async function detailsInHistory(root: string, projectId: string, env: Record<string, string | undefined>): Promise<boolean> {
  // No format of its own, as `%H`: where git is a batch file on Windows, cmd.exe would change a `%`.
  const found = await runCommand(["git", "log", "--all", "-1", "--pretty=oneline", `-S${projectId}`, "--", `:(top,glob)**/${linkFileName}`, `:(top,glob)**/${localFileName}`], { cwd: root, env });

  return found?.exitCode === 0 && found.stdout.trim() !== "";
}
