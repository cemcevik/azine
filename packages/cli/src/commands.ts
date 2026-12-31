import { isErrorCode } from "@azine/engine";

import type { ArmErrorCode, ArmWriteOnlyCode, ErrorCode } from "@azine/engine";
import type { CommandDefinition, Flag } from "./command-definition.ts";

import { accessCommands } from "./commands/access.ts";
import { appCommands, jobCommands, settingsCommands } from "./commands/apps.ts";
import { defaultsCommands } from "./commands/defaults.ts";
import { choicesCommands, deployCommands } from "./commands/deploy.ts";
import { ciCommands } from "./commands/ci.ts";
import { destroyCommands } from "./commands/destroy.ts";
import { envCommands } from "./commands/env.ts";
import { loginCommands } from "./commands/login.ts";
import { previewCommands } from "./commands/preview.ts";
import { skillCommands } from "./commands/skill.ts";
import { telemetryCommands } from "./commands/telemetry.ts";
import { templateCommands } from "./commands/template.ts";

/** Flags every command takes. */
export const globalFlags: readonly Flag[] = [
  { name: "json", description: "Print one JSON object on stdout and never prompt" },
  { name: "yes", description: "Answer yes to every confirmation" },
  { name: "cloud", value: "<name>", description: "azure (default), or floci for floci-az at $AZINE_FLOCI_URL" },
  { name: "debug", description: "Mirror the deploy's log to stderr as it is written" },
  { name: "help", description: "Show this help" },
];

/** Codes any command can return, with their hints. */
export const commonErrors = {
  INVALID_ARGUMENTS: "run azine <command> --help to see the commands and flags that azine takes",
  INTERNAL_ERROR: "report this bug in azine. Give the command that you ran and what azine printed",
} as const satisfies Partial<Record<ErrorCode, string>>;

/**
 * Codes the npm launcher (packages/cli/npm/azine.js) raises before the
 * binary runs, whatever the command: listed with azine's own so docs and
 * agents see one list, with the hints the launcher prints word for word
 * (the platforms and the package are in its messages). Not in a command's --help: a binary
 * that prints its help is installed and running.
 */
export const launcherErrors = {
  PLATFORM_UNSUPPORTED: "run azine on one of the platforms the message names. See https://github.com/cemcevik/azine/releases",
  BINARY_MISSING: "reinstall azine with its optional dependencies. --omit=optional and --no-optional skip the package that holds azine for this machine",
} as const satisfies Partial<Record<ErrorCode, string>>;

/**
 * Every command, in the order help lists them: each group's entries are in
 * its own file under commands/, and a command added there is in the table.
 */
export const commands = {
  ...loginCommands,
  ...deployCommands,
  ...destroyCommands,
  ...choicesCommands,
  ...envCommands,
  ...accessCommands,
  ...jobCommands,
  ...appCommands,
  ...previewCommands,
  ...ciCommands,
  ...templateCommands,
  ...settingsCommands,
  ...defaultsCommands,
  ...telemetryCommands,
  ...skillCommands,
} as const satisfies Record<string, CommandDefinition>;


export type CommandName = keyof typeof commands;

// Every code azine can return is declared on a command that can return it:
// adding a code to the engine without declaring it fails to compile here.
type DeclaredCode = { [Name in CommandName]: keyof (typeof commands)[Name]["errors"] }[CommandName] | keyof typeof commonErrors | keyof typeof launcherErrors;

type UndeclaredCode = Exclude<ErrorCode, DeclaredCode>;

export const everyCodeDeclared: [UndeclaredCode] extends [never] ? true : UndeclaredCode = true;

// The ARM client's codes a command can return, by how it uses ARM.
type ArmCodesFor<Use> = Use extends "writes" ? ArmErrorCode : Use extends "reads" ? Exclude<ArmErrorCode, ArmWriteOnlyCode> : never;

// A command declares every ARM code it can return: one left out fails to
// compile here, naming the command and the code.
type UndeclaredArmCode = {
  [Name in CommandName]: `${Name}: ${Exclude<ArmCodesFor<(typeof commands)[Name]["arm"]>, keyof (typeof commands)[Name]["errors"]>}`;
}[CommandName];

export const everyArmCodeDeclared: [UndeclaredArmCode] extends [never] ? true : UndeclaredArmCode = true;

export function isCommandName(name: string): name is CommandName {
  return Object.hasOwn(commands, name);
}

/** A group's subcommands as definitions, in its order: `env` → `env list`, `env push`, …; none for a command without any. */
export function subcommandsOf(command: CommandDefinition): CommandDefinition[] {
  return (command.subcommands ?? []).flatMap((word) => {
    const name = `${command.name} ${word}`;

    return isCommandName(name) ? [commands[name]] : [];
  });
}

/** The flags --help and the docs show: all but the hidden ones. */
export function shownFlags(flags: readonly Flag[]): Flag[] {
  return flags.filter((flag) => flag.hidden !== true);
}

/** A command's error codes and their hints, as its --help lists them: its own, then those of every command. */
export function declaredErrors(command: CommandDefinition): [ErrorCode, string][] {
  return Object.entries({ ...command.errors, ...commonErrors }).flatMap(([code, hint]): [ErrorCode, string][] => (isErrorCode(code) ? [[code, hint]] : []));
}

/** Whether a command sends telemetry's event: every one but the `telemetry` commands, which are about it and never show its notice. */
export function sendsEvent(name: string): boolean {
  return name.split(" ")[0] !== "telemetry";
}

/** The flag names a command's event may carry, in its help's order: its own, then the global ones but --help, which sends nothing. */
export function eventFlagsOf(command: CommandDefinition): string[] {
  return [...command.flags, ...globalFlags].flatMap((flag) => (flag.name === "help" ? [] : [flag.name]));
}
