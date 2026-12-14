import { errorCodes } from "@azine/engine";

import { commands, declaredErrors, globalFlags, shownFlags, subcommandsOf } from "./commands.ts";

import type { Access, CommandDefinition, Flag } from "./command-definition.ts";

const accessLines: Record<Access, string> = {
  "read-only": "Read-only: changes nothing, in Azure or on this machine.",
  writes: "Writes: creates or changes resources in Azure or files on this machine, or stops a deploy that does.",
  destructive: "Destructive: deletes resources from Azure.",
};

/**
 * What a command may change, in Azure or on this machine. A
 * group whose subcommands differ says so for each (`azine telemetry`: status
 * only reads, on and off write azine's folder), rather than the group's own line.
 * The group's own `access` is the most any of them has.
 */
export function accessLine(command: CommandDefinition): string {
  const subcommands = subcommandsOf(command);

  const kinds = [...new Set(subcommands.map((subcommand) => subcommand.access))];

  if (kinds.length < 2) return accessLines[kinds[0] ?? command.access];

  return kinds
    .map((kind) => `${accessLines[kind].split(":")[0]}: ${subcommands.filter((subcommand) => subcommand.access === kind).map((subcommand) => `azine ${subcommand.name}`).join(", ")}.`)
    .join(" ");
}

/** Two columns, the first padded to its widest entry. */
function table(rows: [string, string][]): string[] {
  const width = Math.max(...rows.map(([left]) => left.length)) + 2;

  return rows.map(([left, right]) => `  ${left.padEnd(width)}${right}`);
}

/** A flag as typed, its value's placeholder after it: `--app <name>`, `--env-overwrite[=<keys>]`, `--preview [<branch>]`. */
export function flagSpelling(flag: Flag): string {
  return `--${flag.name}${flag.value === undefined ? "" : flag.optionalValue === true ? `[=${flag.value}]` : flag.optionalValue === "spaced" ? ` [${flag.value}]` : ` ${flag.value}`}`;
}

function flagRows(flags: readonly Flag[]): [string, string][] {
  return shownFlags(flags).map((flag): [string, string] => [flagSpelling(flag), flag.description]);
}

/** `azine --help`: the commands and the flags they all take. */
export function topHelp(): string {
  const lines = [
    "azine: deploy a folder to Azure",
    "",
    "Usage: azine <command> [options]",
    "",
    "Commands:",
    ...table(Object.values(commands).map((command) => [command.name, command.summary])),
    "",
    "Options for every command:",
    ...table(flagRows(globalFlags)),
    "",
    "Run azine <command> --help for a command's flags, examples and error codes.",
    'Run azine --version for azine\'s version (with --json: {"version": "…"}).',
  ];

  return terminalText(lines);
}

/** `azine <command> --help`, generated from the command's definition. */
export function commandHelp(command: CommandDefinition): string {

  const subcommands = subcommandsOf(command).map((sub): [string, string] => [sub.name.slice(command.name.length + 1), sub.summary]);

  const errors = declaredErrors(command).map(([code, hint]): [string, string] => [code, `${errorCodes[code].retryable ? "retryable · " : ""}${hint}`]);

  const lines = [
    usageLine(command),
    "",
    command.summary,
    "",
    ...wrap(command.description, 78),
    "",
    ...(command.details ?? []).flatMap((section) => [`${section.heading}:`, ...sectionLines(section.body), ""]),
    ...(subcommands.length === 0 ? [] : ["Subcommands:", ...table(subcommands), `Run azine ${command.name} <subcommand> --help for each one's flags, examples and error codes.`, ""]),
    ...(command.positionals.length === 0
      ? []
      : [
          "Arguments:",
          ...table(
            command.positionals.map((positional) => [
              positional.name,
              positional.choices === undefined
                ? positional.description
                : `${positional.description}: ${positional.choices.join(", ")}`,
            ]),
          ),
          "",
        ]),
    "Options:",
    ...table([...flagRows(command.flags), ...flagRows(globalFlags)]),
    "",
    accessLine(command),
    "",
    "Examples:",
    ...command.examples.map((example) => `  ${example}`),
    "",
    ...(command.notices === undefined ? [] : ["Notices (with --json, each in notices[] by its kind):", ...table(command.notices.map((notice) => [notice.kind, notice.when])), ""]),
    'Errors (with --json, stdout is {"error": {code, message, hint, retryable}}):',
    ...table(errors),
  ];

  return terminalText(lines);
}

/** A section's paragraphs and list items, indented under its heading: a blank line between paragraphs, none between list items. */
function sectionLines(body: readonly string[]): string[] {
  return body.flatMap((entry, index) => {
    const item = entry.startsWith("- ");
    const gap = index > 0 && !(item && body[index - 1]?.startsWith("- ") === true) ? [""] : [];

    if (!item) return [...gap, ...wrap(entry, 76).map((line) => `  ${line}`)];

    return [...gap, ...wrap(entry.slice(2), 74).map((line, at) => `${at === 0 ? "  - " : "    "}${line}`)];
  });
}

/** The command's usage line: `azine env rm <keys...> [options]`. */
export function usageLine(command: CommandDefinition): string {
  const usage = command.positionals.map((positional) => {
    const name = positional.variadic === true ? `${positional.name}...` : positional.name;

    return positional.required ? `<${name}>` : `[${name}]`;
  });

  return `azine ${[command.name, ...usage, "[options]"].join(" ")}`;
}

/**
 * Breaks a paragraph into lines of at most `width` characters, as a
 * terminal shows them: without the backticks that mark code.
 */
export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";

  for (const word of text.replaceAll("`", "").split(" ")) {
    if (line !== "" && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }

  return [...lines, line];
}

/**
 * Help's lines as a terminal shows them: the definitions mark code with
 * backticks for the reference pages, which a terminal
 * shows as plain text.
 */
function terminalText(lines: readonly string[]): string {
  return `${lines.join("\n").replaceAll("`", "")}\n`;
}
