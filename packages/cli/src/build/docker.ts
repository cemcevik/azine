import { AzineError } from "@azine/engine";

import { firstLine, runCommand } from "./run.ts";

/** The Docker azine builds on: the daemon's address and version. */
export type Docker = {
  /** The daemon's endpoint as `DOCKER_HOST` takes it (`unix:///var/run/docker.sock`), from the docker CLI's current context. */
  host: string;
  /** The daemon's version, for the Detected summary. */
  version: string;
};

/**
 * What azine finds of this machine's Docker (`Io.findDocker`): no docker
 * CLI; the CLI with no daemon answering (`host` null when its context
 * names no endpoint); the daemon without buildx; or a Docker to build on.
 * `detail` is the first line of docker's own error.
 */
export type DockerLookup =
  | { state: "missing" }
  | { state: "stopped"; host: string | null; detail: string }
  | { state: "no-buildx"; detail: string }
  | { state: "working"; docker: Docker };

/**
 * Looks for the local Docker as the real host does: the docker CLI on
 * `PATH`, its current context's endpoint, a daemon answering there, and
 * buildx.
 */
export async function lookUpDocker(env: Record<string, string | undefined>): Promise<DockerLookup> {
  const context = await runCommand(["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { env });

  if (context === null) return { state: "missing" };

  const host = context.stdout.trim();

  if (context.exitCode !== 0 || host === "") return { state: "stopped", host: null, detail: firstLine(context.stderr) };

  const server = await runCommand(["docker", "version", "--format", "{{.Server.Version}}"], { env: { ...env, DOCKER_HOST: host } });
  const version = server?.stdout.trim() ?? "";

  if (server === null || server.exitCode !== 0 || version === "") return { state: "stopped", host, detail: firstLine(server?.stderr ?? "") };

  const buildx = await runCommand(["docker", "buildx", "version"], { env });

  if (buildx === null || buildx.exitCode !== 0) return { state: "no-buildx", detail: firstLine(buildx?.stderr ?? "") };

  return { state: "working", docker: { host, version } };
}

/** DOCKER_REQUIRED for a Docker that can't build, saying what is missing; a deploy returns it before anything is created. */
function dockerRequired(lookup: Exclude<DockerLookup, { state: "working" }>): AzineError {
  switch (lookup.state) {
    case "missing":
      return new AzineError("DOCKER_REQUIRED", "Docker isn't installed: azine builds the image on this machine's Docker (the docker command wasn't found)");
    case "stopped":
      return new AzineError("DOCKER_REQUIRED", lookup.host === null ? `Docker has no endpoint to build on: ${lookup.detail}` : `No Docker daemon answers at ${lookup.host}: ${lookup.detail}`);
    case "no-buildx":
      return new AzineError("DOCKER_REQUIRED", `docker buildx isn't installed, and azine builds through it: ${lookup.detail}`);
  }
}

/** The Docker a local build runs on; DOCKER_REQUIRED when the lookup found none that can build. */
export function dockerToBuildOn(lookup: DockerLookup): Docker {
  if (lookup.state !== "working") throw dockerRequired(lookup);

  return lookup.docker;
}

/**
 * Checks that the Docker a deploy chose to build on still builds, once the
 * Plan is accepted and before its first write:
 * DOCKER_REQUIRED saying nothing was changed when it stopped,
 * or went, while the Plan was read.
 */
export function dockerStillThere(lookup: DockerLookup): void {
  if (lookup.state === "working") return;

  throw dockerGone("Nothing was changed: since the Plan was made,", lookup);
}

/** DOCKER_REQUIRED for a deploy that settled on this machine's Docker, which can't build now: `lead`, then what is wrong with it, with a hint that offers `--remote`. */
export function dockerGone(lead: string, lookup: Exclude<DockerLookup, { state: "working" }>): AzineError {
  switch (lookup.state) {
    case "missing":
      return new AzineError("DOCKER_REQUIRED", `${lead} Docker isn't installed (the docker command wasn't found)`, { hint: "install or start Docker and deploy again, or use --remote" });
    case "stopped":
      return new AzineError("DOCKER_REQUIRED", lookup.host === null ? `${lead} Docker has no endpoint to build on: ${lookup.detail}` : `${lead} no Docker daemon answers at ${lookup.host}: ${lookup.detail}`, {
        hint: "start Docker and deploy again, or use --remote",
      });
    case "no-buildx":
      return new AzineError("DOCKER_REQUIRED", `${lead} docker buildx isn't installed: ${lookup.detail}`, { hint: "install the buildx plugin and deploy again, or use --remote" });
  }
}
