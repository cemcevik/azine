import { homedir } from "node:os";

import { releaseFormats } from "@azine/engine";

import { lookUpDocker } from "./build/docker.ts";
import { personAtTerminal, run } from "./cli.ts";
import { hostProcesses } from "./host-processes.ts";
import { configFolder } from "./machine-state.ts";
import { releaseVersion } from "./version.ts";

/** Waits `milliseconds`, or until `signal` aborts, its timer then cleared so it keeps nothing alive. */
function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();

    const stopped = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stopped);
      resolve();
    }, milliseconds);

    signal?.addEventListener("abort", stopped, { once: true });
  });
}

process.exitCode = await run(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  tty: personAtTerminal(process.stdin.isTTY, process.stdout.isTTY, process.env),
  columns: process.stdout.isTTY ? process.stdout.columns : undefined,
  rows: process.stdout.isTTY ? process.stdout.rows : undefined,
  stdin: () => Bun.stdin.text(),
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  terminal: { stdout: process.stdout, stdin: process.stdin, stderr: process.stderr },
  fetch: (request) => fetch(request),
  clock: { now: () => Date.now(), sleep, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
  findDocker: () => lookUpDocker(process.env),
  configFolder: configFolder(process.env, { home: homedir(), platform: process.platform }),
  onCrash: (print) => {
    const ended = (fault: string) => {
      print(fault);
      process.exit(1);
    };

    process.on("uncaughtException", (fault) => ended(Bun.inspect(fault)));
    process.on("unhandledRejection", (fault) => ended(Bun.inspect(fault)));
  },
  atExit: (task) => process.on("exit", task),
  formats: releaseFormats,
  processes: hostProcesses(),
  release: releaseVersion,
});
