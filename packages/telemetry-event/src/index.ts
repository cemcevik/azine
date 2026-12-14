// The telemetry event: the one
// message a command sends, as one strict zod schema the CLI builds it with
// and the telemetry Worker parses it with. Every field is a boolean, a
// bounded number or a value from a fixed list; no field takes free text,
// so nothing a person typed, named or keeps secret fits in one. The lists
// come from azine's own sources (`lists.ts`, generated and checked by
// `bun run check`); the callers are fixed here.

import { z } from "zod";

import { choiceKeys, commandFlags, commandNames, countedKinds, errorCodes, frameworkSlugs, phases, regions, targetNames } from "./lists.ts";

export { choiceKeys, commandFlags, commandNames, countedKinds, errorCodes, frameworkSlugs, phases, regions, targetNames };

/** The telemetry Worker's origin, its Custom Domain: built into every binary, so it never moves. The CLI posts events there and the maintainer's report reads it. */
export const telemetryOrigin = "https://t.azine.dev";

/** Where the CLI posts an event, on the endpoint's host: the Worker's one write route. */
export const eventPath = "/v1/events";

/**
 * The agents `caller` names (`agent:<name>`): the CLI's table of their
 * variables (`claude-code`, `codex`, `cursor`, `gemini`), and the values
 * `AI_AGENT` is known to hold, as @vercel/detect-agent 1.2.7 lists them
 * (`KNOWN_AGENTS` and `github-copilot-cli`, dist/index.js, read
 * 2026-12-06) with Claude Code's own (`claude-code_<version>_agent`,
 * observed in a Claude Code session on 2026-12-06).
 */
export const agentNames = [
  "claude-code",
  "codex",
  "cursor",
  "gemini",
  "antigravity",
  "augment-cli",
  "claude",
  "cowork",
  "cursor-cli",
  "devin",
  "eve",
  "fx",
  "github-copilot",
  "github-copilot-cli",
  "opencode",
  "replit",
  "v0",
] as const;

export type AgentName = (typeof agentNames)[number];

/** The CI services `caller` names (`ci:<name>`) by a variable of their own; GitHub Actions is a caller of its own. */
export const ciNames = [
  "azure-pipelines",
  "bitbucket",
  "bitrise",
  "buildkite",
  "circleci",
  "cirrus",
  "cloudflare-pages",
  "cloudflare-workers",
  "codebuild",
  "codefresh",
  "drone",
  "gitea-actions",
  "gitlab",
  "google-cloud-build",
  "harness",
  "jenkins",
  "netlify",
  "render",
  "semaphore",
  "teamcity",
  "travis",
  "vercel",
  "woodpecker",
] as const;

export type CiName = (typeof ciNames)[number];

/** Who ran a command: a person at a terminal, an agent, GitHub Actions, another CI, or none of them. */
export const callers = [
  "terminal",
  ...agentNames.map((name) => `agent:${name}` as const),
  "agent:unknown",
  "github-actions",
  ...ciNames.map((name) => `ci:${name}` as const),
  "ci:unknown",
  "unknown",
] as const;

export type Caller = (typeof callers)[number];

/** The event's `launchedBy` values, how azine was started: `npx` or `npm` (the npm package's Launcher sets `AZINE_LAUNCHED_BY`), azine-action's `action`, else the binary itself. */
export const launchedByValues = ["npx", "npm", "action", "binary"] as const;

export type LaunchedBy = (typeof launchedByValues)[number];

/** A region on the engine's list, any other as `other`, so a name never travels as typed. */
export type Region = (typeof regions)[number] | "other";

/** A region name as azine has it (`westeurope`, or ARM's display name `West Europe`) as the event sends it: from the list, else `other`. */
export function regionOf(name: string): Region {
  const key = name.toLowerCase().replaceAll(" ", "");

  return regions.find((region) => region === key) ?? "other";
}

/** The longest duration sent, a week; a longer command (`logs --follow` left open) sends this. */
export const maxDurationMs = 7 * 24 * 60 * 60 * 1000;

/** azine's version: digits and dots, and a dev release's `-dev.<n>`; never free text. */
const version = z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-dev\.\d{1,6})?$/);

const flagNames = [...new Set(Object.values(commandFlags).flat())];

/** The codes a command's event carries; INTERNAL_ERROR sends an event of its own. */
const commandErrorCodes = errorCodes.filter((code) => code !== "INTERNAL_ERROR");

/** Every command's fields, as an object the deploy fields extend. */
export const commandEventFields = {
  command: z.enum(commandNames),
  /** The names of the flags given, in the command's help order; never a value. */
  flags: z.array(z.enum(flagNames)).max(flagNames.length),
  /** The error code the command ended with; none when it succeeded. */
  errorCode: z.enum(commandErrorCodes).optional(),
  durationMs: z.int().min(0).max(maxDurationMs),
  version,
  os: z.enum(["linux", "darwin", "win32"]),
  cpu: z.enum(["x64", "arm64"]),
  caller: z.enum(callers),
  launchedBy: z.enum(launchedByValues),
};

/** How a deploy signed in to Azure. */
export const loginKinds = ["az", "azd", "browser", "device-code", "service-principal", "managed-identity", "github-oidc"] as const;

export type LoginKind = (typeof loginKinds)[number];

/** The most Apps, frameworks or resources of a kind an event counts; more is sent as this. */
export const maxCount = 1000;

/** The highest format mark (azine.json's `version`, the tags' `g=`) sent; a higher one is sent as this. */
export const maxFormatMark = 1000;

/** The longest phase sent, in seconds: a week. */
export const maxPhaseSeconds = maxDurationMs / 1000;

const count = z.int().min(0).max(maxCount);

const formatMark = z.int().min(1).max(maxFormatMark);

/** How many of each kind; a kind with none may be absent. */
const counts = z.partialRecord(z.enum(countedKinds), count);

/** What a deploy adds: what was deployed and how. */
export const deployEventFields = {
  /** The Project's first deploy: it had no `azine.json` yet. */
  firstDeploy: z.boolean().optional(),
  stage: z.enum(["production", "preview"]).optional(),
  appCount: z.int().min(1).max(maxCount).optional(),
  /** The deployed Apps' adapter slugs, each once. */
  frameworks: z.array(z.enum(frameworkSlugs)).max(frameworkSlugs.length).optional(),
  /** The deployed Apps' Targets, each once. */
  targets: z.array(z.enum(targetNames)).max(targetNames.length).optional(),
  /** Where the images were built: here, or in Azure (ACR Tasks). */
  build: z.enum(["local", "azure"]).optional(),
  /** The Plan puts the Apps on a private network (a virtual network or a private endpoint). */
  privateNetwork: z.boolean().optional(),
  region: z.enum([...regions, "other"]).optional(),
  loginKind: z.enum(loginKinds).optional(),
  /** Each phase's time in whole seconds, summed over the Apps; sent when the CLI saw the deploy end. */
  phaseSeconds: z.record(z.enum(phases), z.int().min(0).max(maxPhaseSeconds)).optional(),
};

/** What other commands add. */
export const factEventFields = {
  /** The choices a `CHOICE_REQUIRED` named, each once. */
  missedChoice: z.array(z.enum(choiceKeys)).min(1).max(choiceKeys.length).optional(),
  /** The highest azine.json format (`version`) the command read. */
  azineJsonVersion: formatMark.optional(),
  /** The highest tag shape generation (`g=`) the command read. */
  tagGeneration: formatMark.optional(),
  /** How many of each kind the command's Plan made. */
  created: counts.optional(),
  /** How many of each kind the command's Plan removed. */
  removed: counts.optional(),
};

/** Every field a command's event may hold, before the checks across them. */
const sentFields = z.strictObject({ ...commandEventFields, ...deployEventFields, ...factEventFields });

/** The commands whose events may count resources made and removed. */
const countingCommands: readonly (typeof commandNames)[number][] = ["deploy", "destroy", "preview rm", "preview prune"];


/** The lists whose values are each sent once: the summary counts every copy. */
const onceEach = ["flags", "frameworks", "targets", "missedChoice"] as const;

/** A flag the command doesn't take, or a value listed twice, fails the event; so does a field the command never sends. */
function checkEvent(event: z.infer<typeof sentFields>, context: z.RefinementCtx): void {
  const taken: readonly string[] = commandFlags[event.command];

  for (const [index, flag] of event.flags.entries()) if (!taken.includes(flag)) context.addIssue({ code: "custom", path: ["flags", index], message: `azine ${event.command} takes no --${flag}` });

  for (const field of onceEach) {
    const values: readonly string[] = event[field] ?? [];

    for (const [index, value] of values.entries()) if (values.indexOf(value) !== index) context.addIssue({ code: "custom", path: [field, index], message: `${field === "flags" ? `--${value}` : value} is listed twice` });
  }

  const misplaced = (field: string, message: string) => context.addIssue({ code: "custom", path: [field], message });

  if (event.command !== "deploy") for (const [field, value] of Object.entries(event)) if (field in deployEventFields && value !== undefined) misplaced(field, `only deploy sends ${field}`);

  if (event.missedChoice !== undefined && event.errorCode !== "CHOICE_REQUIRED") misplaced("missedChoice", "missedChoice comes only with CHOICE_REQUIRED");

  if (!countingCommands.includes(event.command)) for (const field of ["created", "removed"] as const) if (event[field] !== undefined) misplaced(field, `azine ${event.command} counts no resources`);
}

/** A command's event: strict, so an unknown field fails it. */
export const commandEvent = sentFields.superRefine(checkEvent);

/** An internal error sends its code and the version, nothing else. */
const internalErrorEvent = z.strictObject({ errorCode: z.literal("INTERNAL_ERROR"), version });

/** The event, either kind. The Worker parses every POST with it and stores nothing it fails. */
export const telemetryEvent = z.union([internalErrorEvent, commandEvent]);

export type CommandEvent = z.infer<typeof commandEvent>;

export type TelemetryEvent = z.infer<typeof telemetryEvent>;
