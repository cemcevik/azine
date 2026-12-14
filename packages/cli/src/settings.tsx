import { printJson } from "./json-print.ts";
import { AzineError, productionStage, projectOf, stagePlace } from "@azine/engine";

import { Box, Text } from "ink";

import { commandHelp } from "./help.ts";
import { commands } from "./commands.ts";
import { readLink } from "./link.ts";
import { buildLocationLabels } from "./build/choice.ts";
import { knownRefusal, tasksRefusalWhy } from "./build/no-tasks.ts";
import { noTasksOf, rememberBuild, rememberedBuild } from "./machine-state.ts";
import { Dim, printLines, Styled } from "./tui/look.tsx";

import type { DockerLookup } from "./build/docker.ts";
import type { TasksRefusal } from "./build/no-tasks.ts";
import type { Invocation } from "./cli.ts";
import type { BuildLocation } from "./machine-state.ts";

// The settings family: choices that hold
// for this machine only, kept in its machine.json, never in azine.json.
// `settings build` changes or shows where this machine builds the linked
// Project's App, the choice the build question remembers.

/** What `azine settings build --json` prints: the Project's name, its App, and where this machine builds it (null: not chosen yet). */
type SettingsBuildOutput = { project: string; app: string; build: BuildLocation | null };

/** `azine settings`: its help; with --json, which can't print help, INVALID_ARGUMENTS naming the subcommand. */
export async function settings(invocation: Invocation): Promise<void> {
  if (invocation.json) {
    throw new AzineError("INVALID_ARGUMENTS", "azine settings needs a subcommand: build", { hint: "run azine settings build --json" });
  }

  invocation.io.stdout(commandHelp(commands.settings));
}

/** `azine settings build [local|remote]`: sets the remembered choice for good, or shows it. */
export async function settingsBuild(invocation: Invocation): Promise<void> {
  const { io } = invocation;
  const link = await readLink(io.cwd, io);

  if (link === null) throw new AzineError("NOT_LINKED", "No azine.json in this folder: azine settings build works on the App of the Project a folder is linked to");

  const key = projectOf(link) ?? { projectId: link.projectId, app: "" };
  const [given] = invocation.positionals;
  // The positional's choices are checked before the handler runs.
  const location = given === "local" || given === "remote" ? given : undefined;

  if (location !== undefined) await rememberBuild(io.configFolder, key, location);

  const build = location ?? (await rememberedBuild(io.configFolder, key)) ?? null;

  if (invocation.json) {
    const output: SettingsBuildOutput = { project: link.name, app: key.app, build };

    printJson(io, "settings build", output);

    return;
  }

  // Only a choice that needs this machine's Docker, or none at all, depends on it.
  const docker = build === "remote" || (build === "local" && location === undefined) ? null : await io.findDocker();
  // What this machine knows of the subscription's ACR Tasks, without reading Azure.
  const tasks = knownRefusal(await noTasksOf(io.configFolder, stagePlace(link, productionStage).subscription));

  printLines(io, <SettingsBuildLines app={key.app} build={build} set={location !== undefined} docker={docker} tasks={tasks} />);
}

/**
 * The settled lines: where the App builds (from now on, when just set),
 * then a dim hint or a warning: for local without a working Docker, for
 * remote on a subscription known to run no ACR Tasks. Where building in
 * Azure is greyed out, the hint toward it says why instead.
 */
function SettingsBuildLines({ app, build, set, docker, tasks }: { app: string; build: BuildLocation | null; set: boolean; docker: DockerLookup | null; tasks: TasksRefusal | null }) {
  const head = `${app} on this machine: `;

  if (build === null) {
    const hint =
      docker?.state === "missing"
        ? "  azine deploy builds in Azure, as this machine has no Docker"
        : tasks === null
          ? "  azine deploy asks where to build, or run azine settings build local|remote"
          : `  azine deploy asks where to build, with ${buildLocationLabels.remote.answer} greyed out: ${tasksRefusalWhy(tasks)}`;

    return (
      <Box flexDirection="column">
        <Text>{`${head}not chosen yet`}</Text>
        <Text>
          <Dim>{hint}</Dim>
        </Text>
      </Box>
    );
  }

  const tasksWarning = build === "remote" && tasks !== null ? `  ${tasksRefusalWhy(tasks)}; ${tasks.seen === "offer" ? "azine deploy asks where to build while this subscription is on it" : "azine deploy asks where to build, or run azine deploy --remote to try again"}` : null;

  if (set) {
    const dockerWarned = build === "local" && docker !== null ? dockerWarning(docker) : null;
    const warning = dockerWarned === null ? tasksWarning : `  ${dockerWarned}; azine deploy asks where to build until it is`;

    return (
      <Box flexDirection="column">
        <Text>{`${head}builds ${buildLocationLabels[build].inLine} from now on`}</Text>
        {warning === null ? null : (
          <Text>
            <Styled hue="yellow">{warning}</Styled>
          </Text>
        )}
      </Box>
    );
  }

  const toRemote = tasks === null ? "  run azine settings build remote to build in Azure" : `  building in Azure is greyed out: ${tasksRefusalWhy(tasks)}`;

  return (
    <Box flexDirection="column">
      <Text>{`${head}builds ${buildLocationLabels[build].inLine}`}</Text>
      {tasksWarning === null ? (
        <Text>
          <Dim>{build === "local" ? toRemote : "  run azine settings build local to build on this machine"}</Dim>
        </Text>
      ) : (
        <Text>
          <Styled hue="yellow">{tasksWarning}</Styled>
        </Text>
      )}
    </Box>
  );
}

/** Why this machine's Docker can't build what was just set to build on it; null when it can. */
function dockerWarning(docker: DockerLookup): string | null {
  switch (docker.state) {
    case "working":
      return null;
    case "missing":
      return "Docker isn't installed here";
    case "stopped":
      return "Docker isn't running here";
    case "no-buildx":
      return "Docker has no buildx here";
  }
}
