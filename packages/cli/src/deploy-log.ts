import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

import { AzineError, isGuid } from "@azine/engine";
import { z } from "zod";

import type { HostClock, Invocation, Io } from "./cli.ts";
import type { Json, LogFields, Logger, LogLevel } from "@azine/engine";

/** One line of a deploy's log: the engine's flat fields, or the CLI's own JSON (the checklist's steps, the result). */
export type LogEntry = { time: string; level: LogLevel; event: string; [field: string]: Json };

const logEntry = z.object({ time: z.string(), level: z.enum(["debug", "info", "warn", "error"]), event: z.string() }).catchall(z.json());

/** The folder of every deploy's log. */
export function logsFolder(config: string): string {
  return join(config, "logs");
}

/** Whether `text` is a deploy ID, a UUID: anything else would name a path outside the logs folder. */
export function isDeployId(text: string): boolean {
  return isGuid(text);
}

/** The refusal of a deployId argument that isn't one. */
export function notADeployId(given: string): AzineError {
  return new AzineError("INVALID_ARGUMENTS", `${given} isn't a deployId, which is a UUID`, { hint: "run azine status in the Project's folder for its deploys on this machine" });
}

/** A deploy log's file name after its deployId. */
export const logExtension = ".jsonl";

/** Where a deploy's log is. */
export function logFileOf(config: string, deployId: string): string {
  return join(logsFolder(config), `${deployId}${logExtension}`);
}

/**
 * The deploy a file named after it is for, `<deployId><extension>`: its
 * log (`logExtension`), its scratch folder (`.scratch`); null for any
 * other name.
 */
export function deployIdOfFile(name: string, extension: string): string | null {
  const id = name.endsWith(extension) ? name.slice(0, -extension.length) : "";

  return isDeployId(id) ? id : null;
}

/** The entries of a log's text; a line cut short or not azine's is skipped. */
export function parseLog(text: string): LogEntry[] {
  return text.split("\n").flatMap((line) => {
    if (line.trim() === "") return [];

    try {
      const parsed = logEntry.safeParse(JSON.parse(line));

      return parsed.success ? [parsed.data] : [];
    } catch {
      return [];
    }
  });
}

/**
 * Who follows a log's entries as they are logged (`DeployLog`, `LogFeed`):
 * each entry built once as its listeners get it, its fields then its time,
 * level and event, and handed to each.
 */
class Followers {
  readonly #listeners = new Set<(entry: LogEntry) => void>();
  readonly #clock: Pick<HostClock, "now">;

  constructor(clock: Pick<HostClock, "now">) {
    this.#clock = clock;
  }

  /** Calls `listener` with each entry logged from now on; returns a function that stops it. */
  subscribe(listener: (entry: LogEntry) => void): () => void {
    this.#listeners.add(listener);

    return () => this.#listeners.delete(listener);
  }

  /** The entry logged now, as a listener gets it. */
  entryOf(level: LogLevel, event: string, fields: Record<string, Json>) {
    return { ...fields, time: new Date(this.#clock.now()).toISOString(), level, event } satisfies LogEntry;
  }

  /** Hands `entry` to every listener. */
  tell(entry: LogEntry): void {
    for (const listener of this.#listeners) listener(entry);
  }
}

/** The logs of this process not yet started: a command azine refuses for want of rights keeps theirs (`keepRefusedLogs`). */
const unstarted = new Set<DeployLog>();

/** How a refused command's log is named: `refused-<uuid>.jsonl`, no deploy's, so `azine status` and a Project's pruning never read it. */
const refusedPrefix = "refused-";

/** How many refused commands' logs a machine keeps, the latest. */
export const refusedLogsKept = 20;

/**
 * Writes the entries of each log of this process that never started (its
 * command refused before its deploy began: the Plan's rights check) to a
 * log file of its own, `refused-<uuid>.jsonl`, so what the login was found
 * to hold and to lack is kept; then deletes all but the latest
 * `refusedLogsKept` such logs.
 */
export function keepRefusedLogs(): void {
  const kept = [...unstarted].filter((log) => log.file === null && log.entries > 0);

  unstarted.clear();

  for (const log of kept) log.keepRefused();

  const config = kept[0]?.config;

  if (config === undefined) return;

  const folder = logsFolder(config);
  const refused = readdirSync(folder).filter((name) => name.startsWith(refusedPrefix) && name.endsWith(logExtension));
  const newestFirst = refused.map((name) => ({ name, at: statSync(join(folder, name)).mtimeMs })).toSorted((a, b) => b.at - a.at);

  for (const { name } of newestFirst.slice(refusedLogsKept)) rmSync(join(folder, name), { force: true });
}

/** Forgets this process's logs not yet started: its command ended without a refusal. */
export function forgetUnstartedLogs(): void {
  unstarted.clear();
}

/**
 * A deploy's own log, `~/.azine/logs/<deployId>.jsonl`: one JSON
 * entry per line, appended as it happens, so a deploy cut short still
 * leaves what it did. Entries from before the deploy has its ID (the
 * questions' and the Plan's requests) are kept and written first. With
 * `--debug` every entry is also written to stderr as it is logged. The
 * deploy and its background driver both append to it.
 */
export class DeployLog {
  readonly #config: string;
  readonly #mirror: ((line: string) => void) | null;
  readonly #followers: Followers;
  #pending: string[] | null = [];
  #file: string | null = null;

  readonly logger: Logger = {
    log: (level, event, fields: LogFields = {}) => this.record(level, event, fields),
  };

  constructor(invocation: Invocation) {
    this.#config = invocation.io.configFolder;
    this.#mirror = invocation.values.debug === true ? (line) => invocation.io.stderr(line) : null;
    this.#followers = new Followers(invocation.io.clock);
    unstarted.add(this);
  }

  /** How many entries are waiting for the log file to start. */
  get entries(): number {
    return this.#pending?.length ?? 0;
  }

  /** Starts (or, in the driver, joins) the log file for the deploy; returns its path. */
  start(deployId: string): string {
    return this.#open(logFileOf(this.#config, deployId));
  }

  /** Writes what was logged to a refused command's own log file (`keepRefusedLogs`). */
  keepRefused(): string {
    return this.#open(join(logsFolder(this.#config), `${refusedPrefix}${crypto.randomUUID()}${logExtension}`));
  }

  /** The machine's azine folder the log goes in. */
  get config(): string {
    return this.#config;
  }

  #open(file: string): string {
    mkdirSync(logsFolder(this.#config), { recursive: true, mode: 0o700 });
    appendFileSync(file, (this.#pending ?? []).join(""), { mode: 0o600 });
    this.#pending = null;
    this.#file = file;
    unstarted.delete(this);

    return file;
  }

  /** The log file, once the deploy has started. */
  get file(): string | null {
    return this.#file;
  }

  /** Calls `listener` with each entry logged from now on; returns a function that stops it. */
  subscribe(listener: (entry: LogEntry) => void): () => void {
    return this.#followers.subscribe(listener);
  }

  /** Logs an entry whose fields are any JSON. */
  record(level: LogLevel, event: string, fields: Record<string, Json> = {}): void {
    const entry = this.#followers.entryOf(level, event, fields);
    // The time, level and event first, as a person reads a line.
    const line = `${JSON.stringify({ time: entry.time, level, event, ...fields })}\n`;

    if (this.#file === null) this.#pending?.push(line);
    else appendFileSync(this.#file, line);

    this.#mirror?.(line);
    this.#followers.tell(entry);
  }
}

/**
 * The engine's entries of a command that keeps no log file (ci init),
 * handed to `base` (the stderr of --debug) and to whoever subscribes, so
 * its screen can follow them: the wait for a grant.
 */
export class LogFeed {
  readonly #followers: Followers;

  readonly logger: Logger;

  constructor(base: Logger, clock: Pick<HostClock, "now">) {
    const followers = new Followers(clock);

    this.#followers = followers;
    this.logger = {
      log: (level, event, fields: LogFields = {}) => {
        base.log(level, event, fields);
        followers.tell(followers.entryOf(level, event, fields));
      },
    };
  }

  /** Calls `listener` with each entry logged from now on; returns a function that stops it. */
  subscribe(listener: (entry: LogEntry) => void): () => void {
    return this.#followers.subscribe(listener);
  }
}

/**
 * Follows a log file from byte `from` on, as another process appends to
 * it: each complete line is parsed and handed to the listeners, every
 * `intervalMs`, until `stop()`. The IDs and names in it are hidden from then
 * on in a Template's CI run (`io.hiding`).
 */
export class LogTail {
  readonly #file: string;
  readonly #listeners = new Set<(entry: LogEntry) => void>();
  readonly #mirror: ((line: string) => void) | null;
  readonly #hiding: Io["hiding"];
  readonly entries: LogEntry[] = [];
  readonly #stopped = new AbortController();

  /** Aborted once the tail stops: whoever watches through it stops too. */
  get stopped(): AbortSignal {
    return this.#stopped.signal;
  }

  #offset: number;
  #rest = "";
  #timer: ReturnType<typeof setInterval> | null = null;
  #reading: Promise<void> = Promise.resolve();

  constructor(file: string, io: Pick<Io, "hiding">, options: { from?: number; intervalMs?: number; mirror?: ((line: string) => void) | null } = {}) {
    this.#file = file;
    this.#hiding = io.hiding;
    this.#offset = options.from ?? 0;
    this.#mirror = options.mirror ?? null;
    this.#timer = setInterval(() => void this.read(), options.intervalMs ?? 100);
  }

  /** Calls `listener` with every entry read so far, then with each one read from now on. */
  subscribe(listener: (entry: LogEntry) => void): () => void {
    for (const entry of this.entries) listener(entry);

    this.#listeners.add(listener);

    return () => this.#listeners.delete(listener);
  }

  /** Reads what was appended since the last read; reads run one at a time. */
  read(): Promise<void> {
    this.#reading = this.#reading.then(() => this.#readOnce());

    return this.#reading;
  }

  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);

    this.#timer = null;
    this.#stopped.abort();
  }

  async #readOnce(): Promise<void> {
    const handle = await open(this.#file, "r").catch(() => null);

    if (handle === null) return;

    try {
      const { size } = await handle.stat();

      if (size <= this.#offset) return;

      const buffer = Buffer.alloc(size - this.#offset);

      await handle.read(buffer, 0, buffer.length, this.#offset);
      this.#offset = size;

      const text = this.#rest + buffer.toString("utf8");
      const lines = text.split("\n");

      this.#rest = lines.pop() ?? "";

      for (const line of lines) {
        this.#mirror?.(`${line}\n`);

        for (const entry of parseLog(line)) {
          // The driver learns names in Azure that this process never asked for.
          this.#hiding?.learn(entry);
          this.entries.push(entry);

          for (const listener of this.#listeners) listener(entry);
        }
      }
    } finally {
      await handle.close();
    }
  }
}

/**
 * A path under the home folder as a person reads it: `~/…`. On Windows the
 * home is `HOME` or else `USERPROFILE` (what `os.homedir()` reads), matched
 * without regard to case and either separator, and the rest keeps its `\`.
 */
export function homeRelative(path: string, env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    const home = (env.HOME ?? env.USERPROFILE ?? "").replace(/[\\/]+$/, "");
    const next = path[home.length];

    return home !== "" && path.slice(0, home.length).toLowerCase() === home.toLowerCase() && (next === "\\" || next === "/") ? `~${path.slice(home.length)}` : path;
  }

  const home = env.HOME ?? "";

  return home !== "" && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
