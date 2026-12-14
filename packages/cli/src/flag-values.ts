import type { CommandDefinition } from "./command-definition.ts";

/** A command line's flags as node:util's parseArgs gives them: a string, a boolean, every value of a repeatable flag, or absent. */
export type FlagValues = Record<string, string | boolean | (string | boolean)[] | undefined>;

/** A flag that takes a value; booleans never land under its name, as parseArgs knows its type. */
export function stringValue(values: FlagValues, name: string): string | undefined {
  const value = values[name];

  return Array.isArray(value) || value === true || value === false ? undefined : value;
}

/** Every value of a repeatable flag, in the order given; none when absent. */
export function stringValues(values: FlagValues, name: string): string[] {
  const value = values[name];

  return (Array.isArray(value) ? value : [value]).flatMap((entry) => (entry === undefined || entry === true || entry === false ? [] : [entry]));
}

/**
 * For a command line that names none of the command's positionals, when a
 * flag whose value may follow it spaced (`--preview [branch]`) took a word:
 * that it took it, and the line that works, as INVALID_ARGUMENTS says it
 * (`env set --preview KEY` once read KEY as the branch). azine
 * never guesses the word was meant as a positional. Undefined otherwise.
 */
export function tookPositional(command: CommandDefinition, values: FlagValues): string | undefined {
  const [positional] = command.positionals;

  const [first] = command.flags.flatMap((flag) => {
    const word = flag.optionalValue === "spaced" ? stringValue(values, flag.name) : undefined;

    return word === undefined || word === "" ? [] : [{ flag, word }];
  });

  if (positional === undefined || first === undefined) return undefined;

  const what = (first.flag.value ?? "<value>").replace(/^<|>$/g, "");

  return `--${first.flag.name} took ${first.word} as its ${what}; name the ${positional.name} before it: azine ${command.name} ${first.word} --${first.flag.name}`;
}
