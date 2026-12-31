// How azine finds and starts the other programs it runs (git, docker, az,
// azd, gh, a browser) on each OS.
//
// Linux and macOS: `Bun.which` on the environment's `PATH`, and the command
// started by its name.
//
// Windows differs in three ways:
// - The variable is usually spelt `Path`. Windows looks names up without
//   regard to case, but a copied environment (`{ ...process.env }`) is a
//   plain object, so `env.PATH` misses it.
// - A command is a file with one of `PATHEXT`'s extensions: `git.exe`, or
//   `az.cmd` (Azure CLI's launcher is a batch file).
// - A batch file runs only through cmd.exe. azine starts it as
//   `cmd.exe /d /s /c ""<file>" "<arg>" …"` with the arguments passed
//   verbatim, so cmd sees each one quoted and nothing is quoted twice.
//
// Sources: Microsoft Learn, "cmd" (the /d, /s and /c switches and how /s
// strips the outer quotes) and "Environment variables" (names are not case
// sensitive; PATHEXT's default `.COM;.EXE;.BAT;.CMD`); read 2026-12-06.
import { statSync } from "node:fs";
import { extname, join } from "node:path";

import { ciSecretNames } from "@azine/engine";

/** An environment as azine passes it to the programs it starts. */
export type Env = Record<string, string | undefined>;

/** A variable of `env` by name; on Windows whatever its case (`Path`, `PATH`), as Windows itself reads it. */
export function envValue(env: Env, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "win32") return env[name];

  const wanted = name.toUpperCase();
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === wanted);

  return key === undefined ? undefined : env[key];
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Windows' lookup: each `Path` folder in turn, the name as given when it has one of `PATHEXT`'s extensions, else with each of them. */
function findOnWindows(name: string, env: Env): string | null {
  const extensions = (envValue(env, "PATHEXT", "win32") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((extension) => extension !== "");
  const named = extensions.some((extension) => extension.toLowerCase() === extname(name).toLowerCase());
  const candidates = named ? [name] : extensions.map((extension) => `${name}${extension.toLowerCase()}`);
  const folders = /[\\/]/.test(name) ? [""] : (envValue(env, "PATH", "win32") ?? "").split(";").filter((folder) => folder !== "");

  for (const folder of folders) {
    for (const candidate of candidates) {
      const path = folder === "" ? candidate : join(folder, candidate);

      if (isFile(path)) return path;
    }
  }

  return null;
}

/** Where `name` is installed, on the environment's `PATH`; null when it isn't. */
export function findCommand(name: string, env: Env, platform: NodeJS.Platform = process.platform): string | null {
  return platform === "win32" ? findOnWindows(name, env) : Bun.which(name, { PATH: env.PATH ?? "" });
}

/** What `Bun.spawn` is given to run a command: its arguments, and whether Windows should pass them as they are. */
export type Started = { cmd: string[]; windowsVerbatimArguments: boolean };

// cmd.exe expands `%name%` and ends a quoted argument at `"` whatever escapes it; a line break ends the command.
const unsafeForCmd = /["%\r\n]/;

/** One argument as cmd.exe reads it from a quoted line. */
function quotedForCmd(argument: string): string {
  if (unsafeForCmd.test(argument)) throw new Error(`azine can't pass ${JSON.stringify(argument)} to a batch file: cmd.exe would change it`);

  return `"${argument}"`;
}

/**
 * How to start `command` (its program by name, then its arguments) with
 * `env`; null when the program isn't installed. On Linux and macOS it is
 * started as it is; on Windows by its full path, a batch file through
 * cmd.exe.
 */
export function startedAs(command: string[], env: Env, platform: NodeJS.Platform = process.platform): Started | null {
  const [name = "", ...args] = command;
  const found = findCommand(name, env, platform);

  if (found === null) return null;

  if (platform !== "win32") return { cmd: command, windowsVerbatimArguments: false };

  if (!/\.(?:bat|cmd)$/i.test(found)) return { cmd: [found, ...args], windowsVerbatimArguments: false };

  const line = [found, ...args].map(quotedForCmd).join(" ");

  return { cmd: [windowsProgram(env, "cmd.exe"), "/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}

/** One of Windows' own programs (cmd.exe, taskkill.exe, tasklist.exe, rundll32.exe) by its full path, so no `Path` is needed to find it. */
export function windowsProgram(env: Env, program: string): string {
  if (program === "cmd.exe") {
    const comspec = envValue(env, "ComSpec", "win32");

    if (comspec !== undefined && comspec !== "") return comspec;
  }

  return join(envValue(env, "SystemRoot", "win32") ?? "C:\\Windows", "System32", program);
}

/**
 * The environment a program azine starts gets: azine's own, without the
 * GitHub secret that holds a Template's local file. No other program needs
 * it, and one that prints its environment would show it.
 */
export function childEnv(env: Env): Env {
  return Object.fromEntries(Object.entries(env).filter(([name]) => name !== ciSecretNames.localFile));
}

/** A process started by `spawnTree`, and how to end it with every process it started. */
export type Tree<In extends Bun.Spawn.Writable, Out extends Bun.Spawn.Readable, Err extends Bun.Spawn.Readable> = { child: Bun.Subprocess<In, Out, Err>; stop: () => void };

/**
 * Starts `started` so that `stop` ends it with every process it starts:
 * on Linux and macOS as a process group of its own (`detached`), which
 * `stopTree` ends whole; on Windows with no console of its own
 * (`windowsHide`), its tree ended by taskkill. Throws as `Bun.spawn` does.
 */
export function spawnTree<const In extends Bun.Spawn.Writable, const Out extends Bun.Spawn.Readable, const Err extends Bun.Spawn.Readable>(
  started: Started,
  options: Omit<Bun.Spawn.SpawnOptions<In, Out, Err>, "detached" | "windowsHide" | "windowsVerbatimArguments">,
): Tree<In, Out, Err> {
  const child = Bun.spawn(started.cmd, { ...options, env: childEnv(options.env ?? process.env), detached: process.platform !== "win32", windowsHide: true, windowsVerbatimArguments: started.windowsVerbatimArguments });

  return { child, stop: () => stopTree(child.pid, options.env ?? process.env) };
}

/**
 * Ends process `pid` and every process it started: on Linux and macOS its
 * process group (`spawnTree` starts it as a group of its own), on
 * Windows its tree with `taskkill /T /F` (Microsoft Learn, "taskkill",
 * read 2026-12-06). A process already gone is no error.
 */
export function stopTree(pid: number, env: Env, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Gone already.
    }

    return;
  }

  try {
    Bun.spawn([windowsProgram(env, "taskkill.exe"), "/T", "/F", "/PID", String(pid)], { env: childEnv(env), stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
  } catch {
    // No taskkill: nothing more azine can do.
  }
}
