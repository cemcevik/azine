import { AzineError, ciWorkflowPath, errorCodes, explainNetworkError, formatNewerDetails, newerSentence, plain, shownValues, signInAgainHint, tagRefusalSchema } from "@azine/engine";
import { z } from "zod";

import { ciIsNewer } from "./ci-version.ts";
import { commands, commonErrors } from "./commands.ts";
import { agentSignInHint, loginCommandSignInHint, loginErrors, loginGoneHint, savedSecretGoneHint } from "./commands/shared.ts";
import { homeRelative } from "./deploy-log.ts";
import { errorLogsRows, logsBlock } from "./logs-block.ts";
import { hintOf } from "./next-step.ts";
import { productionWayRound } from "./next-step-deploy.ts";
import { hued, inMargin } from "./tui/look.tsx";
import { updateHint } from "./update-hint.ts";
import { azineVersion } from "./version.ts";

import type { Io } from "./cli.ts";
import type { CommandDefinition } from "./command-definition.ts";
import type { LogsRow } from "./logs-block.ts";
import type { ErrorCode, ErrorDetails, TagRefusal } from "@azine/engine";

/** What `--json` prints on stdout when a command fails. */
export type ErrorEnvelope = {
  error: {
    code: ErrorCode;
    message: string;
    hint: string;
    retryable: boolean;
    userActionRequired?: true;
    details?: ErrorDetails;
  };
};

/** Exit status: 2 for a mistyped command line, 1 for every other failure. */
export function exitCodeFor(code: ErrorCode): number {
  return code === "INVALID_ARGUMENTS" ? 2 : 1;
}

/**
 * Any failure as an AzineError: anything else thrown is a bug in azine and
 * becomes INTERNAL_ERROR, its message kept but never its stack. A
 * NETWORK_UNREACHABLE is explained from its cause and `env`: an untrusted
 * certificate, the proxy it went through.
 */
export function toAzineError(cause: unknown, env: Record<string, string | undefined>): AzineError {
  if (cause instanceof AzineError) return explainNetworkError(cause, env);

  return new AzineError("INTERNAL_ERROR", cause instanceof Error ? cause.message : String(cause), { cause });
}

/**
 * The envelope for an error raised while running `command` (absent when the
 * command line didn't name one). The hint is the error's own, else the one
 * the command declares for the code.
 */
export function envelopeFor(error: AzineError, command: CommandDefinition | undefined): ErrorEnvelope {
  const declared: Partial<Record<ErrorCode, string>> = { ...command?.errors, ...commonErrors };
  const hint = hintOf(error) ?? declared[error.code] ?? commonErrors.INTERNAL_ERROR;
  const entry: { retryable: boolean; userActionRequired?: true } = errorCodes[error.code];

  const envelope: ErrorEnvelope = { error: { code: error.code, message: error.message, hint, retryable: error.retryable } };

  if (entry.userActionRequired !== undefined) envelope.error.userActionRequired = entry.userActionRequired;

  if (error.details !== undefined) envelope.error.details = error.details;

  return envelope;
}

/** The AUTH_REQUIRED hints that say to sign in, as a person at a terminal reads them. */
function saysToSignIn(hint: string): boolean {
  const fixed: string[] = [loginErrors.AUTH_REQUIRED, loginCommandSignInHint, savedSecretGoneHint, signInAgainHint];

  return fixed.includes(hint) || Object.keys(commands).some((name) => hint === loginGoneHint(name));
}

/**
 * The envelope as azine gives it off a terminal (no TTY, or `--json`),
 * where an agent reads it: an AUTH_REQUIRED hint that says to sign in
 * becomes the one telling it that `azine login` opens the browser for the
 * person; on a terminal the hints
 * stay as they are. Anything else as it is.
 */
export function offTerminal(envelope: ErrorEnvelope): ErrorEnvelope {
  const { error } = envelope;

  return error.code === "AUTH_REQUIRED" && saysToSignIn(error.hint) ? { error: { ...error, hint: agentSignInHint } } : envelope;
}

/** The details of an error from a deploy that had started: its ID and log. */
const deployDetails = z.object({ deployId: z.string(), log: z.string() });

/**
 * The envelope as a person reads it on stderr, with what came from Azure
 * stripped of control characters; a deploy that had started names its log.
 * Its ✗ is red for a person at a terminal, and the
 * whole block sits two columns in, the margin result lines use, its hint at
 * column 4.
 */
export function describeEnvelope(envelope: ErrorEnvelope, io: Pick<Io, "env" | "tty">): string {
  return inMargin(described(envelope, io.env).replace(/^✗/, hued(io, "red", "✗")));
}

function described(envelope: ErrorEnvelope, env: Record<string, string | undefined>): string {
  const { code, message, hint, details } = envelope.error;
  const started = deployDetails.safeParse(details);
  const log = logLines(started.success ? homeRelative(started.data.log, env) : null, errorLogsRows(details));
  const notLoaded = code === "FUNCTIONS_NOT_LOADED" ? functionsNotLoaded(message, details) : null;

  if (notLoaded !== null) return `${notLoaded}${log}`;

  const newer = code === "FORMAT_NEWER" ? formatNewerLines(details, env) : null;

  if (newer !== null) return newer;

  const request = code === "APP_REGISTRATION_NOT_OWNER" ? notOwnerRequest(message, details) : null;

  if (request !== null) return `${request}${log}`;

  // Role assignments the login can't make: who to ask, then one line per entry, the code under them; no arrow.
  if (code === "PERMISSION_DENIED" && neededDetails.safeParse(details).success) return `✗ ${message.split("\n").map(plain).join("\n")}\n(${code})\n${log}`;

  const shown = forPerson(hint, envelope.error);

  // A production deploy's PREVIEW_GROUP_MISSING: its way round on a line of its own, under the arrow's.
  if (code === "PREVIEW_GROUP_MISSING" && shown.endsWith(productionWayRound)) {
    const wayRound = productionWayRound.slice("; o".length);

    return `✗ ${plain(message)} (${code})\n  → ${asSentence(plain(shown.slice(0, -productionWayRound.length)))}\n    O${asSentence(wayRound)}\n${log}`;
  }

  return `✗ ${plain(message)} (${code})\n  → ${asSentence(plain(shown))}\n${log}`;
}

/**
 * The lines under the error: where to read the App's logs (REVISION_UNHEALTHY,
 * FUNCTIONS_NOT_LOADED) as one block with the
 * deploy's own log last, else that log alone.
 */
function logLines(log: string | null, logs: LogsRow[]): string {
  if (logs.length === 0) return log === null ? "" : `  Log  ${log}\n`;

  return logsBlock(log === null ? logs : [...logs, { label: "Log", text: log }]);
}

/** AZURE_OPERATION_FAILED's hint for agents, which names the envelope's fields (commands.ts). */
const agentBusyHint = /[Ii]f retryable is true, Azure was busy, so run the same command again later\. Otherwise, fix what Azure's message \(details\.azureCode\) names, then run the same command again/;

/** What TAG_REQUIRED's hints tell an agent, deploy's own and the other commands', before what comes after the deploy (commands/). */
const agentTagHint = /^ask your user for a value for each tag in details\.tags\. .*? Then run azine deploy again with the flag of each tag|^run azine deploy with the flag of each tag in details\.tags \(.*?\)/;

/** A refused tag's flags as a person types them: `--tag environment=<prod or dev>`, with the values the rule allows where they are few. */
function tagFlagToType({ flag, allowed = [] }: TagRefusal["tags"][number]): string {
  const values = allowed.length < 2 ? allowed.join("") : `${allowed.slice(0, -1).join(", ")} or ${allowed.at(-1) ?? ""}`;

  return allowed.length === 0 || allowed.length > shownValues ? flag : flag.replace("<value>", () => (allowed.length === 1 ? values : `<${values}>`));
}

/**
 * The hint as a person reads it: the agents' AZURE_OPERATION_FAILED hint
 * names `retryable` and `details.azureCode`, and TAG_REQUIRED's
 * `details.tags`, so a person gets what it means for this error instead.
 */
function forPerson(hint: string, { code, details, retryable }: ErrorEnvelope["error"]): string {
  const refused = code === "TAG_REQUIRED" ? tagRefusalSchema.safeParse(details) : null;

  if (refused?.success === true) return hint.replace(agentTagHint, `run azine deploy ${refused.data.tags.map(tagFlagToType).join(" ")}`);

  if (!agentBusyHint.test(hint)) return hint;

  // An HTTP 5xx is a fault on the other side, not a busy one: "busy" would hide it from the person.
  const failed = z.object({ status: z.number().min(500) }).safeParse(details).success;
  const again = failed ? "Azure failed to answer, which isn't your App's fault. Run the same command again in a few minutes" : "Azure was busy, so run the same command again in a few minutes";
  const forThisError = retryable ? again : "fix what Azure's message names, then run the same command again";

  // After an earlier sentence (job run's "resume the Job … . If retryable …"), the replacement starts a sentence.
  return hint.replace(agentBusyHint, (_match, offset: number) => (offset === 0 ? forThisError : `${forThisError.charAt(0).toUpperCase()}${forThisError.slice(1)}`));
}

/** PERMISSION_DENIED's details with a role assignment among what is missing (packages/engine/src/rights.ts, `needed[]`). */
const neededDetails = z.object({ needed: z.array(z.object({}).loose()).refine((entries) => entries.some((entry) => "role" in entry)) });

/** FUNCTIONS_NOT_LOADED's details: the App that loaded none. */
const notLoadedDetails = z.object({ app: z.string() });

/**
 * FUNCTIONS_NOT_LOADED as a person reads it: the App,
 * what Azure did, and what serves now, the last sentence the engine's
 * message ends with (a first deploy's, or one that replaced a version).
 * Null for a message without it.
 */
function functionsNotLoaded(message: string, details: ErrorDetails | undefined): string | null {
  const app = notLoadedDetails.safeParse(details).data?.app;
  const now = /(Nothing was serving before;.*|The new version is replacing the previous one:.*)$/.exec(message)?.[1];

  if (app === undefined || now === undefined) return null;

  return `✗ ${plain(app)} loaded no functions  FUNCTIONS_NOT_LOADED\n  The code uploaded and built, but Azure lists no functions: it may crash on start.\n  Run it locally with func start to see why. ${now}\n`;
}

/**
 * FORMAT_NEWER as a person reads it:
 * what is newer and what this azine reads, the azine CI deploys with when
 * the workflow pins one newer than this, and what to update to, for the way
 * azine was started, as `--json`'s hint says it; no code, no arrow. Null
 * without its details.
 */
function formatNewerLines(details: ErrorDetails | undefined, env: Record<string, string | undefined>): string | null {
  const parsed = formatNewerDetails.safeParse(details);

  if (!parsed.success) return null;

  const { ciVersion } = parsed.data;
  // CI's azine is named only when it is newer than this one, the one to update to.
  const newer = ciVersion !== undefined && ciIsNewer(ciVersion) ? plain(ciVersion) : null;
  const ci = newer === null ? "" : `  CI deploys this Project with azine ${newer} (${ciWorkflowPath}, version).\n`;
  const first = plain(`${newerSentence(parsed.data, `this azine ${azineVersion}`)}.`);

  return `✗ ${first}\n${ci}  ${asSentence(updateHint(newer, env))}\n`;
}

/** APP_REGISTRATION_NOT_OWNER's details: the request, as its fields. */
const notOwnerDetails = z.object({ message: z.string() });

/**
 * APP_REGISTRATION_NOT_OWNER as a person reads it: the
 * request's fields under the error, no prose, so they are copied as they
 * are. Null without them.
 */
function notOwnerRequest(message: string, details: ErrorDetails | undefined): string | null {
  const fields = notOwnerDetails.safeParse(details).data?.message;

  if (fields === undefined) return null;

  return `✗ ${plain(message)}  APP_REGISTRATION_NOT_OWNER\n${fields.split("\n").map((line) => `  ${plain(line)}\n`).join("")}`;
}

/** A hint as a sentence on its own line: capitalised, unless it starts with a command (`azine …`), and ending in a period. */
export function asSentence(hint: string): string {
  const command = /^(azine|az|azd)\b/.test(hint);
  const capitalised = command ? hint : hint.charAt(0).toUpperCase() + hint.slice(1);

  return /[.!?)]$/.test(capitalised) ? capitalised : `${capitalised}.`;
}
