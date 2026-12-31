// Railpack 0.42.0's .NET plan copies the project's files before `dotnet
// restore` by pattern (`*.csproj`, `nuget.config*`, `global.json*`) and
// names the pattern as the destination too
// (https://github.com/railwayapp/railpack/blob/v0.42.0/core/providers/dotnet/dotnet.go).
// BuildKit expands a pattern in the source alone, so the project file lands
// as one named `*.csproj`: restore then writes a NuGet package's build
// settings under that name, where `dotnet publish` doesn't look, and reads
// no `nuget.config`. azine sends those copies to the step's folder instead,
// where each file keeps its name.

import { readdir } from "node:fs/promises";

import { z } from "zod";

/** The destinations Railpack's .NET plan names by pattern. */
const patterns = ["nuget.config*", "*.csproj", "global.json*"];

/** The step's own folder: the slash at the end makes BuildKit copy into it. */
const stepFolder = "./";

/** A step of Railpack's plan, as far as its copies need reading; the rest is kept as Railpack wrote it. */
export const planSteps = z.array(z.looseObject({ commands: z.array(z.looseObject({ dest: z.string().optional() })).nullish() })).nullish();

/** Sends the steps' copies by pattern to the step's folder. */
export function keepDotnetFileNames(steps: z.infer<typeof planSteps>): void {
  for (const command of (steps ?? []).flatMap((step) => step.commands ?? [])) {
    if (command.dest !== undefined && patterns.includes(command.dest)) command.dest = stepFolder;
  }
}

/** Whether the folder holds a `.csproj`, from which Railpack makes a .NET plan. */
export async function holdsDotnetProject(folder: string): Promise<boolean> {
  return (await readdir(folder)).some((name) => name.endsWith(".csproj"));
}

/** `keepDotnetFileNames` as a sed script (POSIX, busybox's as GNU's), on the JSON as Railpack writes it (`"dest": "*.csproj"`, one a line). */
export function dotnetCopiesSed(): string {
  return patterns.map((pattern) => `s|"dest": "${pattern.replaceAll(/[.*]/g, String.raw`\$&`)}"|"dest": "${stepFolder}"|`).join("\n");
}
