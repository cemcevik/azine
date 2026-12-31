import { parseArgs } from "node:util";

import { AzineError } from "@azine/engine";

import { hiddenNote, hidingHost } from "./ci-hiding.ts";
import { withUpdateHint } from "./ci-version.ts";
import { cloudProfile } from "./cloud.ts";
import { commands, globalFlags, isCommandName, sendsEvent } from "./commands.ts";
import { forgetUnstartedLogs, keepRefusedLogs } from "./deploy-log.ts";
import { driverCommand } from "./deploy-state.ts";
import { drive } from "./driver.ts";
import { asSentence, describeEnvelope, envelopeFor, exitCodeFor, offTerminal, toAzineError } from "./envelope.ts";
import { handlers } from "./handlers.ts";
import { stringValue, tookPositional } from "./flag-values.ts";
import { commandHelp, topHelp } from "./help.ts";
import { checkLoginFlags } from "./login/login.ts";
import { offeringLostFile } from "./restore-local-file.tsx";
import { telemetryRun } from "./telemetry.tsx";
import { factFields } from "./telemetry-facts.ts";
import { eventOf, sendEvent } from "./telemetry-send.ts";
import { Cancelled, printCancelled } from "./tui/look.tsx";
import { azineVersion } from "./version.ts";

import type { DockerLookup } from "./build/docker.ts";
import type { CiHiding } from "./ci-hiding.ts";
import type { CommandDefinition } from "./command-definition.ts";
import type { FlagValues } from "./flag-values.ts";
import type { CommandFact, CommandSink } from "./telemetry-facts.ts";
import type { CloudProfile, Fetch, Formats } from "@azine/engine";

/** One parsed command line, as a handler receives it. */
export type Invocation = {
  command: CommandDefinition;
  positionals: string[];
  values: FlagValues;
  json: boolean;
  /** A person can be asked: a TTY, and no --json. */
  interactive: boolean;
  cloud: CloudProfile;
  io: Io;
  /** A deploy after a no to restoring the folder's lost azine.local.json (`offeringLostFile`): it sets up a new copy, and its first question goes back to that one. */
  declinedRestore?: true;
  /** Something was asked before the questions this is handed to: esc at their first one rejects with a `WentBack`. */
  askedBefore?: true;
};

/**
 * Whether a person sits at a terminal (`Io.tty`): stdin and stdout are
 * both a TTY, and they didn't ask for plain lines. A screen reader user
 * asks with ACCESSIBLE=1, and gets what a command prints with no terminal.
 */
export function personAtTerminal(stdinIsTty: boolean, stdoutIsTty: boolean, env: Record<string, string | undefined>): boolean {
  return stdinIsTty && stdoutIsTty && env.ACCESSIBLE !== "1";
}

/**
 * Everything a command takes from where it runs: `main.ts` passes the process's own, a test its fakes, so the same
 * command line runs in-process on a fake terminal, Azure answered by a
 * fake `fetch`.
 */
export type Io = {
  cwd: string;
  env: Record<string, string | undefined>;
  /** A person at a terminal: stdin and stdout are a TTY, and ACCESSIBLE=1 isn't set. */
  tty: boolean;
  /** The terminal's width, when stdout is one. */
  columns: number | undefined;
  /** The terminal's height, when stdout is one. */
  rows: number | undefined;
  /** All of stdin, read once when a command asks for it (`--client-secret -`). */
  stdin: () => Promise<string>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** The streams a screen draws to and reads keys from; `stdout` and `stderr` above write to the same ones. */
  terminal: Terminal;
  /** Every request azine makes: ARM, Entra's token endpoints, Graph, a registry, the instance metadata service. */
  fetch: Fetch;
  /** The time, its zone, and the waits between polls: Azure's long-running operations, a background driver starting or ending. */
  clock: HostClock;
  /** How azine finds this machine's Docker: missing, stopped, without buildx, or working with its version (`lookUpDocker` on a real machine). */
  findDocker: () => Promise<DockerLookup>;
  /** azine's folder on this machine (`~/.azine`, or `AZINE_CONFIG_DIR`): its machine state, saved logins, deploy logs and state, project locks. */
  configFolder: string;
  /** Runs `task` as azine exits, however it exits: the cursor shown again. */
  atExit: (task: () => void) => void;
  /** This process, and the background drivers it starts and watches. */
  processes: Processes;
  /** Each store's formats this azine reads and writes, with the azine that first wrote each: `releaseFormats`, or a test's with a test-only upgrade step. */
  formats: Formats;
  /** The version the release script built this azine as (`releaseVersion`); null where no release did: from source, a test, a test build's binary. Telemetry's not-public gate reads it. */
  release: string | null;
  /** Where the command's telemetry facts go, the engine's and its own: its event folds them in. A host passes none; `run` sets it. */
  telemetry?: CommandSink;
  /** What hides the Azure details in a Template's CI run (ci-hiding.ts), for text that goes elsewhere than stdout and stderr. A host passes none; `run` sets it. */
  hiding?: CiHiding;
  /** Has `print` print a fault nothing caught, in place of the runtime. Absent where the process isn't azine's own, as in a test. */
  onCrash?: (print: (fault: string) => void) => void;
};

/**
 * The host's clock: the engine's (`now`, and a wait a cancel can end at
 * once, since a timer left running would keep the process alive for it),
 * and the zone a person's times are in.
 */
export type HostClock = {
  /** Milliseconds since the epoch. */
  now(): number;
  sleep(milliseconds: number, signal?: AbortSignal): Promise<void>;
  /** The IANA time zone of the person azine runs for (`Europe/Berlin`): the process's in the binary. */
  timeZone: string;
};

/** The terminal's streams, as Ink takes them: stdout with its columns and rows, stdin in raw mode. */
export type Terminal = {
  /** `getWindowSize` asks the console its size now, where stdout is a TTY (Node's `tty.WriteStream`). */
  stdout: NodeJS.WritableStream & { columns?: number | undefined; rows?: number | undefined; getWindowSize?: () => [number, number] };
  stdin: NodeJS.ReadableStream;
  stderr: NodeJS.WritableStream;
};

/**
 * What a process runs, as `Processes.running` tells it: its command line's
 * arguments (none for one that has exited but isn't reaped yet), or
 * `unknown` where this machine can't tell.
 */
export type Running = string[] | "unknown";

/** This process and the others azine starts and watches: a deploy's background driver, another command holding a Project. */
export type Processes = {
  /** This process's ID, as a driver's state file or a Project's hold records it. */
  pid: number;
  /**
   * Whether a signal cancels a driver (`onCancel` hears SIGTERM): on Linux
   * and macOS. On Windows a signal ends a process outright, so a cancel is
   * a file the driver polls (`cancelRequestOf`) and a signal only kills.
   */
  cancelsBySignal: boolean;
  /**
   * Starts this binary's hidden driver command for `deployId` detached in
   * `cwd` (its own session, no terminal, stdout and stderr nowhere), writes
   * `input` to its stdin pipe and closes it; returns its process ID. The
   * driver outlives this process. Its command line names the deploy, so a
   * process that took its ID later is never taken for it.
   */
  startDriver: (input: string, deployId: string) => number;
  /** What process `pid` runs; null when no such process runs. */
  running: (pid: number) => Promise<Running | null>;
  /** Sends `pid` a signal; a process already gone is no error. */
  signal: (pid: number, name: "SIGTERM" | "SIGKILL") => void;
  /** Calls `cancel` when this process is asked to stop (SIGTERM, SIGINT) and keeps it running when its terminal closes (SIGHUP); returns what undoes that. */
  onCancel: (cancel: () => void) => () => void;
  /** Ends this process when it is asked to stop (SIGTERM, SIGINT), once `say` has said what is left to say; returns what undoes that. */
  onStop: (say: () => void) => () => void;
};

/** What a host hands `run`: the `Io`, with its config folder as `configFolder` decided it, which may be the reason there is none. */
export type Host = Omit<Io, "configFolder"> & { configFolder: string | AzineError };

/** Runs one command line; returns the exit status. Every failure ends as an error envelope. */
export async function run(argv: string[], given: Host): Promise<number> {
  const [name, ...rest] = argv;
  const folder = given.configFolder;

  // A deploy's background driver: not a command anyone types, so not in help.
  // Its parent checked the config folder before starting it.
  if (name === driverCommand && rest.length === 1 && rest[0] !== undefined) return folder instanceof AzineError ? 1 : drive({ ...given, configFolder: folder }, rest[0]).catch(() => 1);

  // First of all, so that nothing is printed before it.
  const host = await hidingHost(argv, given);
  const startedAt = host.clock.now();
  const found = commandOf(name, rest);
  const { command } = found;
  const args = spellOptionalValues(command, found.args);
  const flags = flagsGiven(command, command === undefined ? argv : args);
  const json = flags.has("json");
  // Set once telemetry decided this command sends its event as it ends.
  let sending: { io: Io; command: CommandDefinition } | null = null;
  // The facts the command's run emits, folded into its event as it ends.
  const facts: CommandFact[] = [];

  /** Ends the command with `exitCode`, sending its event first when telemetry is on: `error` null for a success. */
  const end = async (exitCode: number, error: AzineError | null): Promise<number> => {
    if (sending === null) return exitCode;

    const event = eventOf({ command: sending.command, flags, errorCode: error?.code ?? null, startedAt, fields: factFields(facts, error) }, sending.io);

    if (event !== null) await sendEvent(sending.io, event);

    return exitCode;
  };

  try {
    if (name === undefined || name === "--help") {
      host.stdout(topHelp());

      return 0;
    }

    // azine's version: a flag, not a command, so an agent can compare it with the skill's.
    if (argv.includes("--version") && argv.every((arg) => arg === "--version" || arg === "--json")) {
      host.stdout(json ? `${JSON.stringify({ version: azineVersion })}\n` : `azine ${azineVersion}\n`);

      return 0;
    }

    if (command === undefined) {
      throw new AzineError("INVALID_ARGUMENTS", `unknown command ${name}`, {
        hint: "run azine --help for the commands azine takes",
      });
    }

    if (flags.has("help")) {
      host.stdout(commandHelp(command));

      return 0;
    }

    // An unusable AZINE_CONFIG_DIR stops the command before it reads anything.
    if (folder instanceof AzineError) throw folder;

    const io: Io = { ...host, configFolder: folder, telemetry: (fact) => facts.push(fact) };

    // Decided before parsing, so a usage error sends its event too; the notice comes before a machine's first one. The telemetry commands are about it, and send none.
    if (sendsEvent(command.name)) {
      if (await telemetryRun(io)) sending = { io, command };
    }

    const invocation = parse(command, args, io);

    // Every command that calls Azure takes the login flags.
    if (command.arm !== "none") checkLoginFlags(invocation);

    if (!isCommandName(command.name)) throw new AzineError("INTERNAL_ERROR", `azine has no handler for ${command.name}`);

    const exitCode = await offeringLostFile(invocation, handlers[command.name]);

    forgetUnstartedLogs();

    return await end(exitCode ?? 0, null);
  } catch (cause) {
    // ctrl+c on a question, which only a command past the config folder check asks: the person left, which is no failure to report.
    if (cause instanceof Cancelled && !(folder instanceof AzineError)) {
      forgetUnstartedLogs();
      printCancelled({ ...host, configFolder: folder }, cause);

      return 130;
    }

    // A newer azine's store names the azine CI deploys with and how to update this one.
    const error = await withUpdateHint(toAzineError(cause, host.env), host.cwd, host.env);

    // A command refused for want of rights keeps its log: which rights the login held and which it lacked.
    if (error.code === "PERMISSION_DENIED" || error.code === "REMOTE_BUILD_FORBIDDEN") keepRefusedLogs();
    else forgetUnstartedLogs();

    const described = envelopeFor(error, command);
    // Off a terminal an agent reads the envelope; a person at one doesn't.
    const envelope = host.tty && !json ? described : offTerminal(described);

    if (json) {
      // Hidden here once already, to know whether the hint has to say so.
      host.hiding?.text(JSON.stringify(envelope));

      if (host.hiding?.hid === true) envelope.error.hint = `${asSentence(envelope.error.hint)} ${hiddenNote}`;

      host.stdout(`${JSON.stringify(envelope)}\n`);
    } else {
      host.stderr(describeEnvelope(envelope, host));

      if (host.hiding?.hid === true) host.stderr(`  ${hiddenNote}\n`);
    }

    return end(exitCodeFor(error.code), error);
  }
}

/** A command line split into the command it names (none for an unknown one) and the arguments after it. */
type CommandLine = { command: CommandDefinition | undefined; args: string[] };

/** The command a line names, a subcommand (`env list`) when the word after the command names one, and the arguments after it. */
function commandOf(name: string | undefined, rest: string[]): CommandLine {
  // A subcommand is reached through its command's name only, never typed as one word.
  if (name === undefined || name.includes(" ") || !isCommandName(name)) return { command: undefined, args: rest };

  const top: CommandDefinition = commands[name];
  const [word, ...after] = rest;
  const sub = `${name} ${word ?? ""}`;

  if (word !== undefined && top.subcommands?.includes(word) === true && isCommandName(sub)) return { command: commands[sub], args: after };

  return { command: top, args: rest };
}

/**
 * `--name` alone, for a flag whose value is optional (`--env-overwrite`,
 * `--env-overwrite=KEY`), as `--name=`, so parseArgs never takes the next
 * argument for its value; one whose value may follow it spaced
 * (`--preview fix-login`) only when nothing but another flag follows it.
 * Nothing after `--` is a flag.
 */
function spellOptionalValues(command: CommandDefinition | undefined, args: string[]): string[] {
  const optional = new Map<string, true | "spaced">((command?.flags ?? []).flatMap((flag) => (flag.optionalValue === undefined ? [] : [[`--${flag.name}`, flag.optionalValue] as const])));
  const end = args.indexOf("--");

  return args.map((arg, index) => {
    const how = optional.get(arg);
    const next = args[index + 1];

    if ((end !== -1 && index > end) || how === undefined) return arg;

    return how === "spaced" && next !== undefined && !next.startsWith("-") ? arg : `${arg}=`;
  });
}

type Options = Record<string, { type: "boolean" | "string"; multiple?: boolean }>;

/** The flags `command` takes (only the global ones without a command), as parseArgs options. */
function optionsOf(command: CommandDefinition | undefined): Options {
  return Object.fromEntries(
    [...(command?.flags ?? []), ...globalFlags].map((flag) => [
      flag.name,
      { type: flag.value === undefined ? ("boolean" as const) : ("string" as const), ...(flag.multiple === true && { multiple: true }) },
    ]),
  );
}

/**
 * The names of the flags on a command line, read leniently so a mistyped
 * line still knows whether it asked for --json or --help. A flag's value
 * and anything after `--` are not flags.
 */
function flagsGiven(command: CommandDefinition | undefined, args: string[]): Set<string> {
  const { tokens } = parseArgs({ args, options: optionsOf(command), allowPositionals: true, strict: false, tokens: true });

  return new Set(tokens.flatMap((token) => (token.kind === "option" ? [token.name] : [])));
}

function parse(command: CommandDefinition, args: string[], io: Io): Invocation {
  const options = optionsOf(command);
  const parsed = parseCommandLine(command, args, options);
  const [first] = parsed.positionals;

  if (first !== undefined && command.subcommands !== undefined && command.positionals.length === 0) {
    throw new AzineError("INVALID_ARGUMENTS", `azine ${command.name} has no subcommand ${first}; it has ${command.subcommands.join(", ")}`, {
      hint: `run azine ${command.name} --help`,
    });
  }

  const required = command.positionals.filter((positional) => positional.required);

  if (parsed.positionals.length < required.length) {
    const took = parsed.positionals.length === 0 ? tookPositional(command, parsed.values) : undefined;

    throw new AzineError("INVALID_ARGUMENTS", took ?? `azine ${command.name} needs <${required.map((positional) => positional.name).join("> <")}>`, {
      hint: `run azine ${command.name} --help`,
    });
  }

  if (command.positionals.at(-1)?.variadic !== true && parsed.positionals.length > command.positionals.length) {
    throw new AzineError("INVALID_ARGUMENTS", `azine ${command.name} takes ${command.positionals.length} argument(s), got ${parsed.positionals.length}`, {
      hint: `run azine ${command.name} --help`,
    });
  }

  command.positionals.forEach((positional, index) => {
    const value = parsed.positionals[index];

    if (value !== undefined && positional.choices !== undefined && !positional.choices.includes(value)) {
      throw new AzineError("INVALID_ARGUMENTS", `${positional.name} must be one of ${positional.choices.join(", ")}, got ${value}`, {
        hint: `run azine ${command.name} --help`,
      });
    }
  });

  return {
    command,
    positionals: parsed.positionals,
    values: parsed.values,
    json: parsed.values.json === true,
    interactive: io.tty && parsed.values.json !== true,
    cloud: cloudProfile(stringValue(parsed.values, "cloud"), io.env),
    io,
  };
}

type ParsedCommandLine = { values: FlagValues; positionals: string[] };

/** node:util's parseArgs, its usage errors as INVALID_ARGUMENTS. */
function parseCommandLine(
  command: CommandDefinition,
  args: string[],
  options: Options,
): ParsedCommandLine {
  const hint = `run azine ${command.name} --help for the flags it takes`;

  const unknown = parseArgs({ args, options, allowPositionals: true, strict: false, tokens: true }).tokens.find(
    (token) => token.kind === "option" && !Object.hasOwn(options, token.name),
  );

  if (unknown?.kind === "option") {
    throw new AzineError("INVALID_ARGUMENTS", `azine ${command.name} has no option ${unknown.rawName}`, { hint });
  }

  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (cause) {
    // parseArgs adds lines of advice about `--flag=-value` that only confuse here.
    const message = (cause instanceof Error ? cause.message : String(cause)).split("\n")[0] ?? "";

    throw new AzineError("INVALID_ARGUMENTS", message, { hint, cause });
  }
}
