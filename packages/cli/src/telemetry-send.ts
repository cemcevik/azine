import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { agentNames, ciNames, eventPath, maxDurationMs, telemetryEvent, telemetryOrigin } from "@azine/telemetry-event";

import { eventFlagsOf } from "./commands.ts";
import { envFlag, isSet, launchedByOf } from "./env-flags.ts";
import { writeAtomically } from "./files.ts";
import { inCiMode } from "./login/github-actions.ts";
import { azineVersion } from "./version.ts";

import type { CommandDefinition } from "./command-definition.ts";
import type { Io } from "./cli.ts";
import type { FactFields } from "./telemetry-facts.ts";
import type { ErrorCode } from "@azine/engine";
import type { AgentName, Caller, CiName, TelemetryEvent } from "@azine/telemetry-event";

// The command event: what a command
// that ran with telemetry on sends once it ends, who ran it (`caller`), and
// the one POST that sends it. Whether telemetry is on is decided in
// telemetry.tsx; nothing here decides it.

/** The longest a command waits on its event's POST, which is never retried. */
export const sendLimitMs = 1000;

/** The file in azine's folder holding the last event this machine sent, as sent (`telemetry status --show`). */
const lastEventFile = "telemetry-event.json";

/**
 * The agents found by a variable of their own, in the order they're
 * checked, each with where its variable was seen.
 */
const agentVariables: { agent: AgentName; set: (env: Io["env"]) => boolean }[] = [
  // Set to 1 in every command Claude Code runs (observed in a Claude Code session, 2026-12-06); @vercel/detect-agent 1.2.7 reads it too (dist/index.js, read 2026-12-06).
  { agent: "claude-code", set: (env) => isSet(env.CLAUDECODE) },
  // @vercel/detect-agent 1.2.7 reads CODEX_SANDBOX, CODEX_CI and CODEX_THREAD_ID (dist/index.js, read 2026-12-06); azine takes any CODEX_ variable.
  { agent: "codex", set: (env) => Object.entries(env).some(([key, value]) => key.startsWith("CODEX_") && isSet(value)) },
  // @vercel/detect-agent 1.2.7: Cursor's CLI agent (dist/index.js, read 2026-12-06).
  { agent: "cursor", set: (env) => isSet(env.CURSOR_AGENT) },
  // @vercel/detect-agent 1.2.7: Gemini CLI's commands (dist/index.js, read 2026-12-06).
  { agent: "gemini", set: (env) => isSet(env.GEMINI_CLI) },
];

/**
 * The CI services by the variable each sets, as ci-info 4.5.0 lists them
 * (vendors.json, read 2026-12-06); GitHub Actions is checked before them.
 */
const ciVariables: Record<CiName, (env: Io["env"]) => boolean> = {
  "azure-pipelines": (env) => isSet(env.TF_BUILD),
  bitbucket: (env) => isSet(env.BITBUCKET_COMMIT),
  bitrise: (env) => isSet(env.BITRISE_IO),
  buildkite: (env) => isSet(env.BUILDKITE),
  circleci: (env) => isSet(env.CIRCLECI),
  cirrus: (env) => isSet(env.CIRRUS_CI),
  "cloudflare-pages": (env) => isSet(env.CF_PAGES),
  "cloudflare-workers": (env) => isSet(env.WORKERS_CI),
  codebuild: (env) => isSet(env.CODEBUILD_BUILD_ARN),
  codefresh: (env) => isSet(env.CF_BUILD_ID),
  drone: (env) => isSet(env.DRONE),
  "gitea-actions": (env) => isSet(env.GITEA_ACTIONS),
  gitlab: (env) => isSet(env.GITLAB_CI),
  "google-cloud-build": (env) => isSet(env.BUILDER_OUTPUT),
  harness: (env) => isSet(env.HARNESS_BUILD_ID),
  jenkins: (env) => isSet(env.JENKINS_URL) && isSet(env.BUILD_ID),
  netlify: (env) => isSet(env.NETLIFY),
  render: (env) => isSet(env.RENDER),
  semaphore: (env) => isSet(env.SEMAPHORE),
  teamcity: (env) => isSet(env.TEAMCITY_VERSION),
  travis: (env) => isSet(env.TRAVIS),
  vercel: (env) => isSet(env.VERCEL) || isSet(env.NOW_BUILDER),
  woodpecker: (env) => env.CI === "woodpecker",
};

/** `AI_AGENT`'s agent: its value's first part (Claude Code sets `claude-code_<version>_agent`, observed 2026-12-06) when the list has it, else `unknown`. */
function aiAgentOf(value: string): Caller {
  const name = value.trim().toLowerCase().split("_")[0] ?? "";
  const known = agentNames.find((agent) => agent === name);

  return known === undefined ? "agent:unknown" : `agent:${known}`;
}

/**
 * Who ran a command, first match winning: a person at
 * a terminal (stdin and stdout a TTY; first, since some agents set `CI`);
 * an agent, by `AI_AGENT` then each agent's own variable; GitHub Actions;
 * another CI by its variable, any other setting `CI`; else `unknown`.
 */
export function callerOf(env: Io["env"], atTerminal: boolean): Caller {
  if (atTerminal) return "terminal";

  if (isSet(env.AI_AGENT)) return aiAgentOf(env.AI_AGENT);

  const agent = agentVariables.find((entry) => entry.set(env));

  if (agent !== undefined) return `agent:${agent.agent}`;

  if (inCiMode(env)) return "github-actions";

  const ci = ciNames.find((name) => ciVariables[name](env));

  if (ci !== undefined) return `ci:${ci}`;

  return envFlag(env.CI) === true ? "ci:unknown" : "unknown";
}

/** Whether stdin and stdout are a terminal: a person there, or one who asked for plain lines with ACCESSIBLE=1 (stdout still a TTY, so its width is known). */
function atTerminal(io: Io): boolean {
  return io.tty || (io.env.ACCESSIBLE === "1" && io.columns !== undefined);
}

/** How a command ended, as its event tells it. */
export type Ended = {
  command: CommandDefinition;
  /** The names of the flags on its command line, known or not: those it doesn't take are dropped. */
  flags: ReadonlySet<string>;
  /** The code it failed with; null when it succeeded. */
  errorCode: ErrorCode | null;
  /** When it started, on `io.clock`. */
  startedAt: number;
  /** The fields its facts add (telemetry-facts.ts). */
  fields?: FactFields;
};

/**
 * The event for a command that ended, checked against the strict schema;
 * null when it fails it (a platform off the list, a version the schema
 * doesn't take), so nothing is sent. An internal error sends its code and
 * the version alone, checked alike.
 */
export function eventOf(ended: Ended, io: Io, version: string = azineVersion): TelemetryEvent | null {
  const parsed = telemetryEvent.safeParse(ended.errorCode === "INTERNAL_ERROR" ? { errorCode: "INTERNAL_ERROR", version } : commandEventOf(ended, io, version));

  return parsed.success ? parsed.data : null;
}

/** A command's event as built, before the schema checks it. */
function commandEventOf(ended: Ended, io: Io, version: string) {
  const duration = Math.round(io.clock.now() - ended.startedAt);

  return {
    command: ended.command.name,
    flags: eventFlagsOf(ended.command).filter((name) => ended.flags.has(name)),
    ...(ended.errorCode !== null && { errorCode: ended.errorCode }),
    durationMs: Math.min(Math.max(duration, 0), maxDurationMs),
    version,
    os: process.platform,
    cpu: process.arch,
    caller: callerOf(io.env, atTerminal(io)),
    launchedBy: launchedByOf(io.env),
    ...ended.fields,
  };
}

/** The URL events are posted to: on `AZINE_TELEMETRY_URL`'s host when set (it only redirects, never turns telemetry on), else azine's endpoint; null for one that isn't a URL. */
function eventUrl(env: Io["env"]): URL | null {
  try {
    return new URL(eventPath, isSet(env.AZINE_TELEMETRY_URL) ? env.AZINE_TELEMETRY_URL.trim() : telemetryOrigin);
  } catch {
    return null;
  }
}

/**
 * Sends `event` once: kept as the machine's last event, exactly as sent,
 * then one POST, waited on for `sendLimitMs` at most and never retried. A
 * failure, a refusal or a timeout is silent: the command's output and
 * exit code are as they would be without it.
 */
export async function sendEvent(io: Io, event: TelemetryEvent): Promise<void> {
  const url = eventUrl(io.env);

  if (url === null) return;

  const body = JSON.stringify(event);

  await writeAtomically(join(io.configFolder, lastEventFile), body, 0o600).catch(() => undefined);

  const controller = new AbortController();
  const limit = Promise.withResolvers<void>();

  const timer = setTimeout(() => {
    controller.abort();
    limit.resolve();
  }, sendLimitMs);

  try {
    const request = new Request(url.href, { method: "POST", headers: { "content-type": "application/json" }, body, signal: controller.signal });
    // Caught here too: an answer that fails after the limit is past still fails nothing.
    const sent = io.fetch(request).then((response) => response.body?.cancel()).catch(() => undefined);

    await Promise.race([sent, limit.promise]);
  } catch {
    // Telemetry never fails a command.
  } finally {
    clearTimeout(timer);
  }
}

/** The last event this machine sent, exactly as sent; null when it has sent none (or its file can't be read). */
export async function lastEventSent(configFolder: string): Promise<string | null> {
  return readFile(join(configFolder, lastEventFile), "utf8").catch(() => null);
}
