import { AzineError, registryName } from "@azine/engine";

import { buildLocationLabels, cantBuildHere, tasksIn } from "./build/choice.ts";
import { cantBuildInAzure, tasksRefusalAt } from "./build/no-tasks.ts";
import { dockerVersion, nothingCreated } from "./deploy-screens.tsx";
import { Dim, Line } from "./tui/look.tsx";
import { answerLabelWidth, askQuestions } from "./tui/questions.tsx";

import type { BuildChoice } from "./deploy-state.ts";
import type { DockerLookup } from "./build/docker.ts";
import type { TasksRefusal } from "./build/no-tasks.ts";
import type { Invocation } from "./cli.ts";
import type { FirstDeployAnswers, FirstDeployStart } from "./deploy-screens.tsx";
import type { Question, Settled, Trail, WentBack } from "./tui/questions.tsx";

// Where the container image is built: "Build the image" among a first deploy's questions, or on its
// own when nothing else is asked, and its `✓` line. Then, for a build on
// this machine, Railpack's plan made here before Azure is read.

const buildLabel = "Build the image";

/**
 * The build question's `✓` line:
 * `on this machine  Docker 27.5.1 with BuildKit`, `in Azure  ACR Tasks in
 * <registry>`, or what this machine remembered. No `$` once answered, as
 * the VNet question's line drops its cost.
 */
function BuildLine({ location, detail }: { location: BuildChoice["location"]; detail: { remembered: true } | { docker: string; registry: string } }) {
  const note = "remembered" in detail ? "remembered on this machine" : location === "local" ? detail.docker : tasksIn(detail.registry);

  return (
    <Line mark="ok">
      <Dim>{buildLabel.padEnd(answerLabelWidth)}</Dim>
      {buildLocationLabels[location].inLine}
      <Dim>{`  ${note}`}</Dim>
    </Line>
  );
}

/**
 * The build question's two answers: this machine's Docker, greyed out with
 * why when it can't build, and Azure, its `$` in the cost column as the
 * VNet question's, greyed out with why and no `$`
 * where the subscription is known to run no ACR Tasks. Both greyed: the cursor on the first.
 */
function buildOptions(docker: DockerLookup, registry: string, tasks: TasksRefusal | null) {
  const refused = cantBuildHere(docker);
  const local = { key: "local" as const, label: buildLocationLabels.local.answer, detail: `Docker ${dockerVersion(docker) ?? ""} with BuildKit`, ...(refused !== null && { refused }) };
  const azure = { key: "remote" as const, label: buildLocationLabels.remote.answer, detail: tasksIn(registry) };
  const remote = tasks === null ? { ...azure, cost: "$" } : { ...azure, refused: cantBuildInAzure(tasks) };

  return { options: [local, remote], start: refused === null || tasks !== null ? ("local" as const) : ("remote" as const), docker: local.detail };
}

/** The build question's answer, where it is asked on its own. */
export type BuildAnswer = { location?: BuildChoice["location"] };

const buildTitle = { title: buildLabel, subtitle: "where the container image is built" };

/**
 * "Build the image", after the App's
 * name and before the env files: `On this machine` highlighted when Docker
 * works, else greyed out with why and `In Azure` highlighted. A location
 * already decided asks nothing: a remembered one leaves its line, a flag's
 * or a machine without Docker's none (Detected says it).
 */
export function buildQuestion(invocation: Invocation, start: FirstDeployStart): Question<FirstDeployAnswers> {
  return {
    id: "build",
    reading: "Reading where the image can be built…",
    async ask(answers) {
      const { build } = start;

      if ("decided" in build) {
        const line = build.decided.reason === "remembered" ? <BuildLine location={build.decided.location} detail={{ remembered: true }} /> : null;

        return { auto: { answers: { ...answers, build: { choice: build.decided, remember: false } }, line } };
      }

      const registry = registryName(answers.choices.registry ?? "");
      const subscription = answers.choices.subscription;
      // `In Azure` greyed out where the subscription is known to run no ACR Tasks.
      const tasks = subscription === undefined ? null : await tasksRefusalAt(invocation.io.configFolder, answers.arm, subscription);
      const offered = buildOptions(build.ask.docker, registry, tasks);

      const settle = (location: BuildChoice["location"]): Settled<FirstDeployAnswers> => ({
        answers: { ...answers, build: { choice: { location, reason: "asked" }, remember: build.ask.remember } },
        line: <BuildLine location={location} detail={{ docker: offered.docker, registry }} />,
      });

      return { choose: { ...buildTitle, start: offered.start, options: offered.options.map((option) => ({ ...option, answer: () => settle(option.key) })) } };
    },
  };
}

/**
 * Not a question: once the build is placed on this machine, Railpack makes
 * a Railpack App's plan here, under Detected's line, so DETECT_NONE comes
 * before Azure is read. Nothing for a
 * build in Azure, which makes its plan there.
 */
export function recipeQuestion(start: FirstDeployStart): Question<FirstDeployAnswers> {
  return {
    id: "recipe",
    reading: "Working out how to build this folder…",
    async ask(answers) {
      if (answers.build?.choice.location === "local") await start.recipeHere(answers);

      return { auto: { answers, line: null } };
    },
  };
}

/**
 * The build question on its own, when no other question is asked: a
 * linked Project's first deploy from this machine, or flags that answer
 * every other question. ctrl+c leaves with nothing created.
 */
export async function askBuildAlone(invocation: Invocation, docker: DockerLookup, registry: string, tasks: TasksRefusal | null, trail: Trail<BuildAnswer>, leave: WentBack | undefined): Promise<BuildChoice["location"]> {
  const offered = buildOptions(docker, registry, tasks);

  const question: Question<BuildAnswer> = {
    id: "build",
    reading: "",
    ask: () => Promise.resolve({ choose: { ...buildTitle, start: offered.start, options: offered.options.map((option) => ({ ...option, answer: () => ({ answers: { location: option.key }, line: <BuildLine location={option.key} detail={{ docker: offered.docker, registry }} /> }) })) } }),
  };

  const { location } = await askQuestions<BuildAnswer>(invocation.io, {}, [question], nothingCreated(), trail, leave);

  if (location === undefined) throw new AzineError("INTERNAL_ERROR", "The build question was left without an answer");

  return location;
}
