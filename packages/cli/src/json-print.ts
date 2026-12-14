// Prints a command's `--json` success output: only a value of the type its
// zod type in json-output.ts gives, so what azine prints and the JSON
// Schemas it promises can't drift
// apart. Types only from json-output.ts: the CLI never loads the schemas.

import type { Io } from "./cli.ts";
import type { JsonCommand, JsonOutput } from "./json-output.ts";

/** Prints `value` as `command --json`'s one line on stdout. */
export function printJson<Name extends JsonCommand>(io: Pick<Io, "stdout">, command: Name, value: JsonOutput<Name>): void {
  io.stdout(`${JSON.stringify(value)}\n`);
}
