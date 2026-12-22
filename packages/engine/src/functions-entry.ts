// The entry file azine adds to a Function App's upload for an App written
// for a framework rather than for Azure Functions, one kind per Framework
// adapter: what the entry imports, and the files it adds.

import { expressFunctionFiles } from "./express-entry.ts";
import { honoFunctionFiles } from "./hono-entry.ts";

import type { AddedFile } from "./entry-files.ts";
import type { ExpressEntry } from "./express-entry.ts";
import type { HonoEntry } from "./hono-entry.ts";

/** The entry azine adds for Functions, by the framework it serves: a Hono App's exported app, or the file that starts an Express App. */
export type FunctionsEntry = ({ kind: "hono" } & HonoEntry) | ({ kind: "express" } & ExpressEntry);

/** The files azine adds to the upload of an App with `entry`: the entry file, `host.json` and its `package.json` naming the entry. */
export function functionsEntryFiles(packageJson: string, entry: FunctionsEntry): AddedFile[] {
  return entry.kind === "hono" ? honoFunctionFiles(packageJson, entry) : expressFunctionFiles(packageJson, entry);
}
