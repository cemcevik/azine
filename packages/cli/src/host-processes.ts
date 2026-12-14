import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import { windowsProgram } from "./command.ts";
import { driverCommand } from "./deploy-state.ts";

import type { Processes, Running } from "./cli.ts";

/**
 * Whether `script` (a process's `argv[1]`) is the script compiled into the
 * azine binary rather than one Bun runs from a file: Bun's embedded file
 * system is `/$bunfs/` on Linux and macOS and `B:\~BUN\` on Windows
 * (Bun's docs, "Single-file executable": `import.meta.path` and
 * `process.argv` in a compiled program; checked on windows-2025).
 */
export function isEmbeddedScript(script: string): boolean {
  return script.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(script);
}

/** This binary as a command line: the compiled azine alone, or Bun and this script when run from source. */
export function selfCommand(argv: string[], execPath: string): [string, ...string[]] {
  const script = argv[1];

  return script === undefined || isEmbeddedScript(script) ? [execPath] : [execPath, script];
}

/** The program a `tasklist /FO CSV /NH` line names (its first field), or null for any other line (`INFO: No tasks…`, in the system's language). */
export function tasklistImage(output: string): string | null {
  const line = output.split(/\r?\n/).find((candidate) => candidate.startsWith('"'));

  return line === undefined ? null : (/^"([^"]*)"/.exec(line)?.[1] ?? null);
}

/**
 * What a live process runs on Windows, which has no /proc: `tasklist`
 * names its program but not its arguments (Microsoft Learn, "tasklist",
 * read 2026-12-06). A process running azine's own program is `unknown`; one
 * running another program took the ID of azine's, which is gone (null).
 * No answer from tasklist is `unknown`.
 */
async function runningOnWindows(pid: number, ownImage: string): Promise<Running | null> {
  try {
    const child = Bun.spawn([windowsProgram(process.env, "tasklist.exe"), "/FI", `PID eq ${String(pid)}`, "/FO", "CSV", "/NH"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
    const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);

    if (exitCode !== 0) return "unknown";

    const image = tasklistImage(output);

    if (image === null) return null;

    return image.toLowerCase() === ownImage.toLowerCase() ? "unknown" : null;
  } catch {
    return "unknown";
  }
}

/**
 * This process, and the drivers it starts as processes of their own.
 * Windows differs: a driver is started hidden (no console window), what a
 * process runs comes from tasklist, and a cancel is a file the driver
 * polls, since a signal there ends a process outright.
 */
export function hostProcesses(platform: NodeJS.Platform = process.platform): Processes {
  return {
    pid: process.pid,
    cancelsBySignal: platform !== "win32",
    startDriver: (input, deployId) => {
      const [command, ...args] = selfCommand(process.argv, process.execPath);
      // Its own session (detached), so a closed terminal's hangup doesn't reach it; nothing of this process's terminal is kept.
      const child = spawn(command, [...args, driverCommand, deployId], { cwd: process.cwd(), env: process.env, detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });

      child.stdin?.end(input);
      child.unref();

      if (child.pid === undefined) throw new Error("azine couldn't start the deploy's background process");

      return child.pid;
    },
    running: async (pid) => {
      try {
        process.kill(pid, 0);
      } catch {
        return null;
      }

      if (platform === "win32") return runningOnWindows(pid, basename(process.execPath));

      const cmdline = await readFile(`/proc/${String(pid)}/cmdline`, "utf8").catch(() => null);

      // Only Linux has /proc: there a process without an entry is gone; elsewhere what it runs can't be told.
      if (cmdline === null) return platform === "linux" ? null : "unknown";

      // A process that has exited but isn't reaped yet (a zombie) has an empty command line.
      return cmdline === "" ? [] : cmdline.split("\0");
    },
    signal: (pid, name) => {
      try {
        process.kill(pid, name);
      } catch {
        // Gone already.
      }
    },
    onCancel: (cancel) => {
      const ignore = () => undefined;

      process.on("SIGTERM", cancel);
      process.on("SIGINT", cancel);
      process.on("SIGHUP", ignore);

      return () => {
        process.off("SIGTERM", cancel);
        process.off("SIGINT", cancel);
        process.off("SIGHUP", ignore);
      };
    },
  };
}
