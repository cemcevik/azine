// The questions of `azine template` in a folder that isn't deployed from
// here: a first deploy's own on the project alone, then the env keys a copy
// fills in, and last what is written with its yes. Nothing signs in and
// nothing is sent, so what a deploy reads in Azure or Entra ID for them is
// left out: the tenant has no name, and no login is refused anything.

import { defaultTarget, isJob, linkFileName, localFileName, plain, sharesKind, targetNamed, targetOf } from "@azine/engine";
import { Box } from "ink";
import { join } from "node:path";

import { packageCommandQuestions } from "./apps-question.tsx";
import { fromFlag, vnetQuestion } from "./azure-questions.tsx";
import { functionsBuildOf } from "./build/detect.ts";
import { atWorkspaceRoot, missingCommands } from "./build/route.ts";
import { previewsLine, previewsOptions, previewsQuestion } from "./ci-init-screens.tsx";
import { addressesToAsk, addressQuestions, addressReading } from "./deploy-addresses.tsx";
import { loginQuestions } from "./deploy-logins.tsx";
import { appQuestion, appsQuestion, lockfileQuestion, projectQuestion } from "./deploy-screens.tsx";
import { callersOf } from "./internal-access.ts";
import { newFolderQuestion } from "./later-deploy-screens.tsx";
import { previewAccessLine, previewAccessOptions, previewAccessTitle } from "./preview-access.tsx";
import { addressedIn, draftApps, draftOf, hasPublicApp, isFirst, keysNotListed, previewsIn } from "./template-draft.ts";
import { detailsExample } from "./public-repo-notices.ts";
import { shownPath } from "./tui/fit.ts";
import { Dim, Fact, Sentence } from "./tui/look.tsx";
import { AnswerLine, chooseInFlow, skip } from "./tui/questions.tsx";

import type { AppEntry } from "@azine/engine";
import type { ReactNode } from "react";
import type { AppRow, ProjectStart } from "./deploy-screens.tsx";
import type { RoleReader } from "./internal-access.ts";
import type { Invocation } from "./cli.ts";
import type { NewApp } from "./template-apps.ts";
import type { Draft, TemplateAnswers, TemplateStart } from "./template-draft.ts";
import type { Question } from "./tui/questions.tsx";

type Asked = Question<TemplateAnswers>;

/** What the questions need beside what was found: the name a flag gives the one App, each App's role, and the files a draft would change. */
type Asking = { appFlag: ProjectStart["appFlag"]; roleOf: RoleReader; filesFor: (draft: Draft) => Promise<string[]> };

/** The questions still to ask, by the answers so far. */
export function templateQuestions(invocation: Invocation, start: TemplateStart, asking: Asking): (answers: TemplateAnswers) => Asked[] {
  const first = isFirst(start);

  return (answers) => [
    ...(first ? firstQuestions(invocation, start, asking) : laterQuestions(start, answers)),
    ...accessQuestions(start, answers, asking.roleOf),
    ...(first ? [previewsAsked(start), previewAccessAsked(start)] : []),
    ...start.found.added.flatMap((app) => envQuestions(start, answers, app, asking.roleOf)),
    ...start.found.listed.map((app) => newKeysQuestion(start, app)),
    ...writeQuestions(start, asking.filesFor),
  ];
}

/** Which Apps there are, what they are called, and the network: the first deploy's questions, in its order. */
function firstQuestions(invocation: Invocation, start: TemplateStart, { appFlag }: Asking): Asked[] {
  const { added } = start.found;
  const routes = added.map(({ path, name, routed, lockfile }) => ({ path, name, route: routed.route, lockfile }));
  const from: ProjectStart = { project: { proposed: start.name, flag: start.flags.projectName, inherited: start.template !== null }, appFlag, appsKept: { ticked: null, changes: {}, at: 0 }, routes };
  const lockfiles = added.flatMap((app) => lockfileAsked(app));
  const project = projectQuestion<TemplateAnswers>(from, null);
  const network = vnetQuestion<TemplateAnswers>({ network: { flag: start.flags.network, subnet: false, addressRange: undefined, takenRanges: [] }, routes }, "Put the Environment in a VNet?");

  if (added.length === 1) return [...added.flatMap(commandsAsked), ...lockfiles, project, appQuestion<TemplateAnswers>(from), { ...network, reading: "" }];

  const apps = appsQuestion<TemplateAnswers>(from, added.map(rowOf), { now: invocation.io.clock.now(), timeZone: invocation.io.clock.timeZone }, null);

  return [project, apps, ...lockfiles, { ...network, reading: "" }];
}

/** Each folder whose Apps are gone, then each that azine.json doesn't list, one question each. */
function laterQuestions(start: TemplateStart, answers: TemplateAnswers): Asked[] {
  const { added, gone } = start.found;

  const goneAsked = gone.map(({ path, names }): Asked => ({
    id: `gone:${path}`,
    reading: "",
    ask: (now) =>
      Promise.resolve(
        chooseInFlow<TemplateAnswers, "keep" | "out">(
          {
            title: `${plain(shownPath(path))} has no App any more. Take ${names.map(plain).join(" and ")} out of ${linkFileName}?`,
            options: [
              { value: "keep", label: "No", detail: "a copy can't be deployed until its code is back" },
              { value: "out", label: "Yes", detail: "with its settings and env keys" },
            ],
            answered: (value) => <AnswerLine label="Gone" value={`${names.join(", ")} ${value === "out" ? "taken out" : "kept"}`} />,
          },
          (value) => (value === "out" ? { ...now, takenOut: [...(now.takenOut ?? []), path] } : now),
        ),
      ),
  }));

  // One that --app named is taken already.
  const isNamed = start.found.named.length > 0;

  const addedAsked = added.flatMap((app): Asked[] => {
    const { title, options, answered } = newFolderQuestion({ name: app.name, path: app.path, route: app.routed.route }, `put it into ${linkFileName}`);
    const question: Asked = { id: `folder:${app.path}`, reading: "", ask: (now) => Promise.resolve(chooseInFlow({ title, options, answered }, (value) => (value === "add" ? { ...now, ticked: [...(now.ticked ?? []), app.path] } : { ...now }))) };
    const isIn = isNamed || answers.ticked?.includes(app.path) === true;

    return [...(isNamed ? [] : [question]), ...(isIn ? [...commandsAsked(app), ...lockfileAsked(app)] : [])];
  });

  return [...goneAsked, ...addedAsked];
}

const lockfileAsked = (app: NewApp): Asked[] => (app.lockfile === null ? [] : [lockfileQuestion<TemplateAnswers>({ path: app.path, name: app.name, route: app.routed.route, lockfile: app.lockfile })]);

/** The commands an Nx or Rush package still needs. */
const commandsAsked = (app: NewApp): Asked[] =>
  packageCommandQuestions<TemplateAnswers>(app.name, missingCommands(app.workspace, app.routed.route, app.routed.commands), (answers, field, command) => ({ ...answers, packageCommands: { ...answers.packageCommands, [app.path]: { ...answers.packageCommands?.[app.path], [field]: command } } }));

const rowOf = ({ name, path, routed, recipe, web, workspace, inWorkspace }: NewApp): AppRow => ({
  name,
  path,
  route: routed.route,
  port: recipe.port,
  commands: routed.commands,
  functionsBuild: inWorkspace?.functionsCommand ?? functionsBuildOf(recipe),
  web,
  workspace,
  workspaceCommands: inWorkspace?.commands ?? null,
  rootBuild: atWorkspaceRoot(inWorkspace),
});

/** Whether an App serves in the Project's Environment, where its other Apps reach it by its name. */
const servesInside = (entry: AppEntry) => !isJob(entry) && sharesKind(targetOf(entry), "environment");

/** Who may open each new App. */
function accessQuestions(start: TemplateStart, answers: TemplateAnswers, roleOf: RoleReader): Asked[] {
  const drafted = draftApps(start, answers);

  const apps = start.found.added.map(({ path, name }) => {
    const own = drafted.find(({ app }) => app.name === name);

    return {
      askedAs: name,
      name: () => own?.name ?? name,
      asked: () => own !== undefined && start.flags.access === undefined && !isJob(own.entry),
      others: () => {
        if (own === undefined || !servesInside(own.entry)) return Promise.resolve(null);

        const others = addressedIn(start, answers).filter((entry) => entry.name !== own.name && servesInside(entry));

        return callersOf({ folder: join(start.root, path), address: `http://${own.name}` }, others.map((entry) => ({ name: entry.name, folder: join(start.root, entry.path) })), roleOf);
      },
    };
  });

  const isOne = start.found.added.length === 1 && isFirst(start);

  return loginQuestions<TemplateAnswers>(apps, () => Promise.resolve(null), !isOne, () => Promise.resolve(null)).map(({ id, ask }) => ({ id, ask, reading: "" }));
}

/** Whether pull requests get Previews: what a copy's CI, set up by whoever deploys it, takes from azine.json. */
function previewsAsked({ flags }: TemplateStart): Asked {
  return {
    id: "previews",
    reading: "",
    ask: (answers) =>
      Promise.resolve(
        flags.previews !== undefined
          ? { auto: { answers: { ...answers, previews: flags.previews }, line: previewsLine(flags.previews, fromFlag("previews")) } }
          : chooseInFlow({ title: previewsQuestion, subtitle: "once a copy has GitHub Actions", options: previewsOptions(null), start: "pull-request", answered: (value) => previewsLine(value) }, (value) => ({ ...answers, previews: value })),
      ),
  };
}

function previewAccessAsked(start: TemplateStart): Asked {
  return {
    id: "preview-access",
    reading: "",
    ask(answers) {
      if (previewsIn(start, answers) !== "pull-request" || !hasPublicApp(addressedIn(start, answers))) return Promise.resolve(skip(answers));

      if (start.flags.previewAccess !== undefined) return Promise.resolve({ auto: { answers, line: previewAccessLine(start.flags.previewAccess, null, fromFlag("preview-access")) } });

      return Promise.resolve(chooseInFlow({ title: previewAccessTitle, options: previewAccessOptions(null, null), start: "public", answered: (value) => previewAccessLine(value, null) }, (value) => ({ ...answers, previewAccess: value })));
    },
  };
}

/** An App's keys that hold a URL on this computer, one question each on whose address it is; then the checklist of those a copy fills in. */
function envQuestions(start: TemplateStart, answers: TemplateAnswers, app: NewApp, roleOf: RoleReader): Asked[] {
  const { name: askedAs } = app;
  const own = draftApps(start, answers).find((entry) => entry.app.name === askedAs);

  if (own === undefined || own.keys.length === 0) return [];

  const skipped = start.skipped.get(own.name);
  const keys = own.keys.filter((key) => skipped?.has(key.name) !== true);

  const reading = addressReading<TemplateAnswers>(askedAs, "", (now) => {
    const all = addressedIn(start, now);

    return addressesToAsk(keys, own.entry, all, ".", (name) => {
      const at = all.find((entry) => entry.name === name);

      return at === undefined ? Promise.resolve(null) : roleOf(join(start.root, at.path));
    });
  });

  const names: Asked = {
    id: `env:${askedAs}`,
    reading: "",
    ask(now) {
      const asked = keys.filter((key) => (now.addresses?.[askedAs]?.[key.name] ?? null) === null);

      if (asked.length === 0) return Promise.resolve(skip(now));

      return Promise.resolve({
        tick: {
          title: `Env keys a copy of ${plain(own.name)} needs`,
          subtitle: "names only; untick what it can do without",
          rows: asked.map((key) => ({ key: key.name, label: plain(key.name), detail: plain(key.file) })),
          ticked: asked.map((key) => key.name),
          confirm: "continue",
          keeps: true,
          answer: (ticked) => ({ answers: { ...now, envKeys: { ...now.envKeys, [askedAs]: ticked } }, line: <AnswerLine label="Env keys" value={`${own.name}: ${ticked.length === 0 ? "none" : ticked.join(", ")}`} /> }),
        },
      });
    },
  };

  return [reading, ...addressQuestions<TemplateAnswers>({ app: own.name, askedAs, several: draftApps(start, answers).length > 1, isHidden: true }, answers.addressesToAsk?.[askedAs] ?? [], ""), names];
}

/** The keys of a listed App's env files that azine.json doesn't have, none ticked: one may have been left out on purpose. */
function newKeysQuestion(start: TemplateStart, app: TemplateStart["found"]["listed"][number]): Asked {
  const { name } = app.entry;

  return {
    id: `new-keys:${name}`,
    reading: "",
    ask(answers) {
      const keys = keysNotListed(app).filter((key) => start.skipped.get(name)?.has(key) !== true);

      if (keys.length === 0 || start.found.gone.some((gone) => gone.names.includes(name))) return Promise.resolve(skip(answers));

      return Promise.resolve({
        tick: {
          title: `${linkFileName} doesn't have these env keys of ${plain(name)}`,
          subtitle: "tick those a copy needs; names only",
          rows: keys.map((key) => ({ key, label: plain(key) })),
          ticked: start.found.envChoice?.kind === "named" ? keys : [],
          confirm: "continue",
          keeps: true,
          answer: (ticked) => ({ answers: { ...answers, newKeys: { ...answers.newKeys, [name]: ticked } }, line: <AnswerLine label="Env keys" value={`${name}: ${ticked.length === 0 ? "none added" : `${ticked.join(", ")} added`}`} /> }),
        },
      });
    },
  };
}

/** What is written, and the yes to it; neither where nothing changes. */
function writeQuestions(start: TemplateStart, filesFor: Asking["filesFor"]): Asked[] {
  return [
    {
      id: "writes",
      reading: "",
      async ask(answers) {
        const draft = draftOf(start, answers);
        const files = await filesFor(draft);

        return { auto: { answers, line: files.length === 0 ? null : <WhatIsWritten start={start} draft={draft} files={files} /> } };
      },
    },
    {
      id: "write",
      reading: "",
      async ask(answers) {
        const files = await filesFor(draftOf(start, answers));

        return files.length === 0 ? skip(answers) : { yesNo: { question: `Write ${files.join(" and ")}?`, byDefault: true, answer: (yes) => ({ answers: { ...answers, writes: yes }, line: null }) } };
      },
    },
  ];
}

const accessWords = { public: "anyone with the URL", tenant: "anyone in the tenant", people: "only people added", internal: "only my other apps" } as const;

/** An App's folder, where it runs when not on Container Apps, and who may open it; a job's folder and when it runs. */
function appWords(entry: AppEntry): string {
  const target = entry.target ?? defaultTarget;
  const what = isJob(entry) ? ["job", entry.schedule ?? "trigger set in Azure"] : [...(target === defaultTarget ? [] : [targetNamed(target).label]), accessWords[entry.access ?? "public"]];

  return [shownPath(entry.path), ...what].map(plain).join(" · ");
}

/** What the run is about to write, for a person's yes: the Project whole the first time, later what changes. */
export function WhatIsWritten({ start, draft, files }: { start: TemplateStart; draft: Draft; files: string[] }) {
  const { settings, added, takenOut, envKeys } = draft;
  const first = isFirst(start);
  const names = added.map((app) => app.name);
  const apps = first ? settings.apps : settings.apps.filter((entry) => names.includes(entry.name));
  const width = Math.max(11, ...[...apps, ...envKeys.map(({ app }) => ({ name: app }))].map((entry) => entry.name.length + 2));

  const fact = (label: string, value: string, note?: string): ReactNode => (
    <Fact label={plain(label)} width={width} whole>
      {value}
      {note === undefined ? null : <Dim>{` · ${note}`}</Dim>}
    </Fact>
  );

  const isAddress = (name: string, key: string) => settings.apps.find((entry) => entry.name === name)?.addresses?.[key] !== undefined;
  const keysOf = (name: string) => envKeys.filter(({ app }) => app === name).flatMap(({ env }) => Object.keys(env).filter((key) => !isAddress(name, key)));
  const addressesOf = (entry: AppEntry) => Object.entries(entry.addresses ?? {}).map(([key, address]) => `${key} is ${address.app}'s address`);

  return (
    <Box flexDirection="column" marginY={1}>
      <Sentence>{first ? `${linkFileName} will say what a copy of this repo starts from:` : `${linkFileName} changes:`}</Sentence>
      {first ? fact("Project", plain(settings.name)) : null}
      {apps.map((entry) => (
        <Box key={entry.name} flexDirection="column">
          {fact(entry.name, appWords(entry))}
          {[...(keysOf(entry.name).length === 0 ? [] : [`needs ${keysOf(entry.name).join(", ")}`]), ...addressesOf(entry)].map((line) => (
            <Box key={line}>{fact("", plain(line))}</Box>
          ))}
        </Box>
      ))}
      {envKeys.flatMap(({ app, env }) => (apps.some((entry) => entry.name === app) ? [] : [<Box key={app}>{fact(app, `needs ${Object.keys(env).map(plain).join(", ")} too`)}</Box>]))}
      {takenOut.length === 0 ? null : fact("Takes out", takenOut.map(plain).join(", "))}
      {first ? fact("Network", settings.stages?.production?.network === "vnet" ? "a VNet of its own" : "Azure's default network") : null}
      {first && settings.ci?.previews !== undefined ? fact("Previews", settings.ci.previews === "off" ? "off" : "each pull request") : null}
      {files.includes(".gitignore") ? fact("Ignores", localFileName, `in .gitignore: a deploy writes its Azure details there, ${detailsExample}`) : null}
    </Box>
  );
}
