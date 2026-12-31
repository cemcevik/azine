import { printJson } from "./json-print.ts";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";

import { appNameProblem, appNameRule, appObject, appResourceId, AzineError, defaultTarget, entryInOrder, findApps, groupIdAt, isJob, namingOf, plain, targetNamed, targetOf } from "@azine/engine";
import { Box, Text } from "ink";

import { folderFiles } from "./build/detect.ts";
import { appShortLabel, routeDetected } from "./build/route.ts";
import { checkCiPin, writeBump } from "./ci-pin.tsx";
import { libraryRefused } from "./deploy-apps.ts";
import { shownPath } from "./tui/fit.ts";
import { readNamedEnvFiles } from "./env-files.ts";
import { stringValue, stringValues } from "./flag-values.ts";
import { findLink, projectPathOf, writeLink } from "./link.ts";
import { printLinkNotices } from "./link-notices-printed.tsx";
import { Cancelled, Dim, Styled, printLines } from "./tui/look.tsx";
import { AnswerLine, askQuestions } from "./tui/questions.tsx";

import type { Invocation } from "./cli.ts";
import type { Question } from "./tui/questions.tsx";
import type { AppEntry, Detection, Link } from "@azine/engine";
import type { ReactNode } from "react";

// `azine app add`: a standalone
// web App written into azine.json from a folder another App may already
// use, and nothing else; its first `azine deploy --app <name>` creates it
// like any first deploy, built on its own (`image-sources.ts`), uploading
// the env files `--env-file` named (recorded in `envFiles`), else offering
// the folder's. From the App already in the
// folder it takes how it is built and where it runs, never its access,
// sizing or env.

/**
 * `app add --json`: `job add --json`'s shape,
 * the App object and its Target, then the entry's other fields as written.
 */
async function appJson(link: Link, entry: AppEntry) {
  const stage = link.stages.production;
  const target = targetOf(entry);
  const { name, containerApp: _containerApp, target: _target, ...fields } = entry;

  return { app: appObject(name, await appResourceId(namingOf({ ...link, apps: [entry] }), { name, target: target.name }, groupIdAt(stage)), "web"), target: target.name, ...fields };
}

/** `azine app add --path <folder> --name <name> [--env-file <path>]…`: checks each, writes the App into azine.json, and says to deploy it. */
export async function appAdd(invocation: Invocation): Promise<void> {
  const { io, values } = invocation;
  const found = await findLink(io.cwd, io);

  if (found === null) {
    throw new AzineError("NOT_LINKED", "No azine.json in this folder or above it: azine app add adds an App to a Project azine has deployed", {
      hint: "run azine deploy to deploy the Project first, then azine app add from its folder",
    });
  }

  const { link, root } = found;
  const given = stringValue(values, "path");

  // Never asked, at a terminal or not.
  if (given === undefined) {
    throw new AzineError("INVALID_ARGUMENTS", "azine app add needs --path, the folder the App is built from", {
      hint: "run azine app add again with --path <folder>, the folder of the App to copy",
    });
  }

  const flagName = stringValue(values, "name");

  if (flagName !== undefined) checkName(flagName, link);

  const folder = await appFolder(root, resolve(io.cwd, given), given);
  const envFiles = await recordedEnvFiles(io.cwd, root, stringValues(values, "env-file"));
  const original = webAppOf(link, folder.path);
  const { detected, saved } = routeDetected(folder.detection, original);
  const route = saved ?? detected;

  if (flagName === undefined && !invocation.interactive) {
    throw new AzineError("INVALID_ARGUMENTS", "azine app add needs --name, the new App's name", {
      hint: `run azine app add again with --name <name>, ${appNameRule}`,
    });
  }

  const name = flagName ?? (await askName(invocation, link, folder.path, route.target));
  const entry = entryOf(name, folder.path, original, detected.target, envFiles);

  const bump = await checkCiPin(invocation, { command: "app add", root, writes: ["azine.json"] });

  const { notices } = await writeLink(root, { ...link, apps: [...link.apps, entry] }, io);
  // The answered bump goes with azine.json, once it is written.
  await writeBump(invocation, bump);

  if (invocation.json) {
    printJson(io, "app add", { ...(await appJson(link, entry)), ...(notices.length > 0 && { notices }) });

    return;
  }

  printLines(io, added(name, folder.path, appShortLabel(route), envFiles));
  printLinkNotices(invocation, notices);
}

/**
 * What `app add` prints, unindented like env push's
 * result: the App and where it comes from, the env files its first deploy
 * uploads (none named: left out, that deploy offers the folder's), and the
 * next command.
 */
function added(name: string, path: string, framework: string, envFiles: string[]): ReactNode {
  const row = (label: string, value: string) => (
    <Text>
      {"  "}
      <Dim>{label.padEnd(6)}</Dim>
      {value}
    </Text>
  );

  return (
    <Box flexDirection="column">
      <Text>
        <Styled hue="green">✓</Styled>
        {` Added ${plain(name)} to azine.json  `}
        <Dim>{`${shownPath(path)} · ${plain(framework)} · its own build and env`}</Dim>
      </Text>
      {envFiles.length === 0 ? null : row("env", `${envFiles.map(plain).join(" · ")} ${envFiles.length === 1 ? "uploads" : "upload"} on its first deploy`)}
      {row("Next", `azine deploy --app ${plain(name)}`)}
    </Box>
  );
}

/**
 * At a terminal, the name `--name` left out: from the
 * folder and the Apps that use it, with the line deploy's name question has
 * for the App's Target.
 */
async function askName(invocation: Invocation, link: Link, path: string, target: AppEntry["target"]): Promise<string> {
  const users = link.apps.filter((app) => app.path === path && app.from === undefined).map((app) => app.name);
  const usedBy = users.length === 0 ? "" : `, which ${users.length === 1 ? `${users[0] ?? ""} uses` : `${users.slice(0, -1).join(", ")} and ${users.at(-1) ?? ""} use`} too`;

  const question: Question<{ name: string }> = {
    id: "name",
    reading: "",
    ask: (answers) =>
      Promise.resolve({
        name: {
          title: "Name for the new App",
          subtitle: `from ${shownPath(path)}${usedBy}`,
          rule: targetNamed(target ?? defaultTarget).runsImage ? "the Container App's name, and the start of its URL" : "the start of the Function App's name and its URL",
          lowercase: true,
          enter: "add",
          check: (typed) => {
            const problem = appNameProblem(typed) ?? (link.apps.some((app) => app.name === typed) ? "azine.json already has an App by this name" : null);

            return Promise.resolve(problem === null ? { ok: true, message: "✓ free in azine.json" } : { ok: false, message: problem });
          },
          answer: (typed) => ({ answers: { ...answers, name: typed }, line: <AnswerLine label="Name" value={typed} /> }),
        },
      }),
  };

  return (await askQuestions(invocation.io, { name: "" }, [question], new Cancelled("Aborted.", "azine.json was left as it was."))).name;
}

/** INVALID_ARGUMENTS for a name that isn't one, or one azine.json already has: Apps and jobs share one set of names. */
function checkName(name: string, link: Link): void {
  if (appNameProblem(name) !== null) {
    throw new AzineError("INVALID_ARGUMENTS", `${plain(name)} is not a valid App name: ${appNameRule}`, {
      hint: `run azine app add again with --name of ${appNameRule}`,
    });
  }

  const taken = link.apps.find((app) => app.name === name);

  if (taken !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `azine.json already has ${isJob(taken) ? "a job" : "an App"} named ${name}; two Apps never share a name`, {
      hint: "run azine app add again with another --name",
    });
  }
}

/**
 * The folder `--path` names, from the Project's root, with the Target
 * detection gives it; INVALID_ARGUMENTS for one outside the Project, not a
 * folder, a library, or one detection finds no App in.
 */
async function appFolder(root: string, folder: string, given: string): Promise<{ path: string; detection: Detection }> {
  const path = projectPathOf(root, folder);

  if (path === null) {
    throw new AzineError("INVALID_ARGUMENTS", `--path ${plain(given)} is outside the Project, whose azine.json is in ${plain(root)}`, {
      hint: "run azine app add again with --path naming a folder in the Project",
    });
  }

  if ((await stat(folder).catch(() => null))?.isDirectory() !== true) {
    throw new AzineError("INVALID_ARGUMENTS", `--path ${plain(given)} isn't a folder`, {
      hint: "run azine app add again with --path naming the folder the App is built from",
    });
  }

  // As a deploy finds the Project's Apps: a library is none.
  const { apps, libraries } = await findApps(folderFiles(root));
  const library = libraries.find((entry) => entry.path === path);

  if (library !== undefined) throw libraryRefused(library);

  const app = apps.find((entry) => entry.path === path);

  if (app === undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `azine finds no App in ${plain(given)}: no Dockerfile, host.json or framework it knows`, {
      hint: "run azine app add again with --path naming a folder azine deploy would deploy",
    });
  }

  return { path, detection: app.detection };
}

/** The env files `--env-file` names, from here, as azine.json records them, from the Project's root; INVALID_ARGUMENTS for one azine can't read or outside the Project. */
async function recordedEnvFiles(cwd: string, root: string, paths: string[]): Promise<string[]> {
  await readNamedEnvFiles(cwd, paths, "azine app add");

  return paths.map((given) => {
    const path = projectPathOf(root, resolve(cwd, given));

    if (path === null) {
      throw new AzineError("INVALID_ARGUMENTS", `--env-file ${plain(given)} is outside the Project, whose azine.json is in ${plain(root)}`, {
        hint: "run azine app add again with --env-file naming a file in the Project",
      });
    }

    return path;
  });
}

/** The web App already built from `path`, whose Route a copy takes. */
function webAppOf(link: Link, path: string): AppEntry | undefined {
  return link.apps.find((app) => app.path === path && !isJob(app) && app.from === undefined && app.movedTo === undefined);
}

/**
 * The new App's entry: from the web App already in the folder, its Target,
 * framework and commands; else the Target
 * detection gives the folder, as `app set` adds one.
 */
function entryOf(name: string, path: string, original: AppEntry | undefined, detected: AppEntry["target"], envFiles: string[]): AppEntry {
  const route = original === undefined ? { target: detected } : { target: original.target, framework: original.framework, buildCommand: original.buildCommand, startCommand: original.startCommand };

  return entryInOrder({ name, path, ...route, ...(envFiles.length > 0 && { envFiles }) });
}
