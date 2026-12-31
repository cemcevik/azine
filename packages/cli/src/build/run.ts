import { childEnv, startedAs } from "../command.ts";

export type CommandResult = { exitCode: number; stdout: string; stderr: string };

/** Runs a local command (docker, git, railpack) to completion; null when it isn't installed. */
export async function runCommand(command: string[], options: { cwd?: string; env: Record<string, string | undefined> }): Promise<CommandResult | null> {
  const started = startedAs(command, options.env);

  if (started === null) return null;

  const child = Bun.spawn(started.cmd, { cwd: options.cwd ?? process.cwd(), env: childEnv(options.env), stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, windowsVerbatimArguments: started.windowsVerbatimArguments });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);

  return { exitCode, stdout, stderr };
}

/** The first line of a command's error output that says something. */
export function firstLine(text: string): string {
  return text.split("\n").find((line) => line.trim() !== "")?.trim() ?? "";
}
