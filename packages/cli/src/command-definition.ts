// What a command is: its flags, positionals, access and error codes. The
// command groups (commands/*.ts) and the table (commands.ts) both import it,
// so a group doesn't import the table it is part of.

import type { ErrorCode } from "@azine/engine";

export type Flag = {
  name: string;
  /** Placeholder for the flag's value, such as `<id>`; absent for a boolean flag. */
  value?: string;
  description: string;
  /** Parsed but not shown in help: a name reserved for a later release. */
  hidden?: true;
  /** A login flag that only means something with --service-principal. */
  servicePrincipalOnly?: true;
  /**
   * Its value is optional. `true`: given only as `--name=<value>`, `--name`
   * alone reads as an empty value. `"spaced"`: also as `--name <value>`;
 * `--name` last or before another flag reads as an empty value
 * (`env pull --preview [branch]`).
   */
  optionalValue?: true | "spaced";
  /** Taken more than once, each value kept in order. */
  multiple?: true;
};

export type Positional = {
  name: string;
  description: string;
  required: boolean;
  choices?: readonly string[];
  /** Takes every argument from here on: the last positional only. */
  variadic?: true;
};

/**
 * What a command can change, in Azure or on this machine (a file, a setting,
 * azine.json), for agents deciding whether to ask their user first. A group
 * with subcommands takes the most any of them does, so an agent reading the
 * group's help sees the worst it can do.
 */
export type Access = "read-only" | "writes" | "destructive";

/**
 * A part of a command's help past its lead, under a heading of its own (a
 * description of one paragraph had grown to 900 words). Each
 * entry of `body` is a paragraph, or a list item when it starts with "- ".
 */
export type Section = { heading: string; body: readonly string[] };

/** A notice the command can print, by its `notices[]` kind in the --json output, and when. */
export type Notice = { kind: string; when: string };

export type CommandDefinition = {
  /** As typed: `deploy`, or a subcommand with its command's name first, `env list`. */
  name: string;
  /** A command's subcommands, by the word after the command's name; each a command of its own (`env list`), with its own access and help. */
  subcommands?: readonly string[];
  summary: string;
  /** What the command does, in a few sentences: the lead of its help. */
  description: string;
  /** The rest of what the command does, one section a topic. */
  details?: readonly Section[];
  /** The notices it can print, by kind. */
  notices?: readonly Notice[];
  positionals: readonly Positional[];
  flags: readonly Flag[];
  examples: readonly string[];
  access: Access;
  /**
   * How the command uses Azure Resource Manager, and so which of the ARM
   * client's codes it can return: `reads` (GET, DELETE) all but the
   * write-only ones; `writes` (PUT too) every one.
   */
  arm: "none" | "reads" | "writes";
  /** Every code the command can return, each with the hint that names the next command. */
  errors: Partial<Record<ErrorCode, string>>;
};
