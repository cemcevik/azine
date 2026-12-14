import { dockerGone, dockerToBuildOn } from "./docker.ts";

import type { DockerLookup } from "./docker.ts";
import type { BuildChoice } from "../deploy-state.ts";
import type { BuildLocation } from "../machine-state.ts";

// Where a deploy builds its image: a flag decides one deploy; else a choice remembered on this machine,
// when the machine can do it; else no Docker CLI builds in Azure; else a
// person is asked and an agent gets local when Docker works, Azure when not.
// azine never switches location silently: a remembered local choice that
// can't run is asked again at a terminal and refused to an agent.

/** Where the deploy builds, decided, or the build question to put to the person at the terminal. */
export type BuildDecision =
  | { decided: BuildChoice }
  | {
      /** The question, with this machine's Docker for its first answer. */
      ask: {
        docker: DockerLookup;
        /** Whether the answer is remembered once the Plan is confirmed: not when a remembered local choice is asked again because it can't run. */
        remember: boolean;
      };
    };

/** Where the deploy builds once decided or answered, and whether the answer is remembered when the Plan is confirmed. */
export type ChosenBuild = { choice: BuildChoice; remember: boolean };

/** What the location is decided from. */
export type BuildInputs = {
  /** `--local` or `--remote`, null for neither. */
  flag: BuildLocation | null;
  docker: DockerLookup;
  /** This machine's choice for the Project's App; undefined when never answered here. */
  remembered: BuildLocation | undefined;
  /** A person at a terminal, who can be asked. */
  person: boolean;
  /** Whether azine knows the subscription runs no ACR Tasks; read only for a person whose remembered choice is Azure. */
  tasksRefused: boolean;
};

/** Decides where the deploy builds, or that the person is asked; DOCKER_REQUIRED when the deploy must build here and can't. */
export function decideBuild({ flag, docker, remembered, person, tasksRefused }: BuildInputs): BuildDecision {
  if (flag === "local") dockerToBuildOn(docker);

  if (flag !== null) return { decided: { location: flag, reason: "flag" } };

  // A remembered build in Azure on a subscription known to run no Tasks is asked again at a terminal, `In Azure` greyed out; it stays remembered.
  if (remembered === "remote") return person && tasksRefused ? { ask: { docker, remember: false } } : { decided: { location: "remote", reason: "remembered" } };

  if (remembered === "local") {
    if (docker.state === "working") return { decided: { location: "local", reason: "remembered" } };

    if (person) return { ask: { docker, remember: false } };

    // An agent's deploy whose remembered choice is this machine, while its Docker can't build.
    throw dockerGone("This Project builds on this machine's Docker (chosen on this machine), and", docker);
  }

  if (docker.state === "missing") return { decided: { location: "remote", reason: "docker-missing" } };

  if (person) return { ask: { docker, remember: true } };

  return { decided: docker.state === "working" ? { location: "local", reason: "docker-running" } : { location: "remote", reason: "docker-stopped" } };
}

/**
 * Each build location as people read it: the build question's answer
 * (`On this machine`, `In Azure`), and within a line, as its `✓` line,
 * Detected and `azine settings build` say it (`on this machine`, `in Azure`).
 */
export const buildLocationLabels: Record<BuildLocation, { answer: string; inLine: string }> = {
  local: { answer: "On this machine", inLine: "on this machine" },
  remote: { answer: "In Azure", inLine: "in Azure" },
};

/** What a build in Azure runs on, as the build question and its `✓` line name it. */
export function tasksIn(registry: string): string {
  return `ACR Tasks in ${registry}`;
}

/** Why this machine can't build here, as the build question greys `On this machine` out; null when it can. */
export function cantBuildHere(docker: DockerLookup): string | null {
  switch (docker.state) {
    case "working":
      return null;
    case "missing":
      return "Docker isn't installed · install it and run azine deploy again";
    case "stopped":
      return "Docker isn't running · start it and run azine deploy again";
    case "no-buildx":
      return "Docker has no buildx · install the buildx plugin and run azine deploy again";
  }
}
