// A build's sub-steps, read from its log as it comes: `upload source`, `queued`, each `RUN` of the
// plan BuildKit reaches, `push image`. BuildKit's `--progress=plain` output
// drives them: `#N <name>` opens vertex N, `#N <seconds> <text>` is its
// output, `#N DONE <time>`, `#N CACHED` and `#N ERROR: …` end it, and a
// vertex that failed gets an excerpt as a `------` block (` > <name>:`, its
// last lines with their time prefixes). A failed build ends with
// `ERROR: failed to solve`; a vertex can fail without failing the build
// (`importing cache manifest …` on a cold cache). Recorded 2026-11-16 from
// docker 27's CLI driving the pinned BuildKit in a container on this
// machine, as the task's build step does, and seen in ACR Tasks' run logs.
// Each change is a
// `build.step` entry in the deploy log, a failure's excerpt a
// `build.excerpt`, so the checklist, `azine status` and the dashboard read
// the steps without a BuildKit parser of their own. The build module
// shares it; only the build in Azure uses it (local builds keep their one
// tail line).
//
// A Railpack App's build in Azure has a `recipe` sub-step too: the task's `prepare` step, from the
// agent's `Executing step ID: prepare` to its `Executing step ID: build`,
// its detail read from the plan `railpack prepare` prints (`Packages`
// rows, `Using npm package manager`, `Detected Node`; seen 2026-11-16 with
// Railpack 0.42.0 on this machine and in the docker CLI image). That plan's
// `Steps` name each step's commands (`▸ install`, `$ npm install`), which
// are the names Railpack's frontend gives BuildKit's vertices
// (`#19 npm install`): such a vertex is a sub-step labelled by its step.
import { tailLines } from "./local.ts";
import { fetchFailure } from "./railpack-tool.ts";
import { prepareMarkers } from "./task.ts";

import type { Logger } from "@azine/engine";

/** A sub-step's state, as the `build.step` entry carries it. */
export type SubState = "waiting" | "running" | "done" | "failed";

/** The sub-steps every build in Azure has, by their `step` field; a `RUN`'s is `run-<vertex>`. */
export const uploadStep = "upload";
export const queuedStep = "queued";
export const recipeStep = "recipe";
const pushStep = "push";

/** How the `prepare` step failed, by the line its script printed (task.ts), with the line people read; `fetch` is Railpack failing to download its own tools (`fetchFailure`). */
export type PrepareFailure = { kind: "download" | "checksum" | "fetch" | "prepare"; line: string };

/** What `railpack prepare` printed, as far as the sub-steps need it. */
type Recipe = { section: string | null; packages: string[]; manager: string | null; detected: string | null; step: string | null; commands: Map<string, string>; error: string | null; printed: string[]; failure: PrepareFailure | null };

/** Lines of a failed step's excerpt shown under it. */
const excerptLines = 10;

/** Lines kept to cut the tail from. */
const keptLines = 200;

const vertexLine = /^#(?<vertex>\d+) (?<rest>.*)$/;

/** A vertex's output line: BuildKit's seconds since the vertex started, then the text. */
const outputLine = /^\d+\.\d+ ?(?<text>.*)$/;

const runName = /^\[[^\]]*\d+\/\d+\] RUN (?<command>.+)$/;

const pushName = /^(exporting to image|exporting cache|pushing )/;

/** The agent starting the task's step (an ACR Tasks run log, `2026/11/14 14:29:07 Executing step ID: build. Timeout(sec): 1500…`). */
const agentStarted = /Executing step ID: /;

/** BuildKit's last word on a failed build: `ERROR: failed to solve: …` (docker 27's buildx), `ERROR: failed to build: failed to solve: …` (newer). */
const failedToSolve = /^ERROR:.*failed to solve/;

/** The text of a log line a person reads as the build's latest output: BuildKit's `#N` and time prefix dropped; null for a line that only opens or ends a vertex. */
export function outputText(line: string): string | null {
  const vertex = vertexLine.exec(line)?.groups;

  if (vertex === undefined) return line.trim() === "" || line === "------" ? null : line;

  const rest = vertex.rest ?? "";

  if (/^(DONE\b|CACHED$|CANCELED\b)/.test(rest)) return null;

  const text = outputLine.exec(rest)?.groups?.text ?? rest;

  return text.trim() === "" ? null : text;
}

type Vertex = { step: string | null; label: string; name: string; output: string[]; ended: boolean; failed: boolean };

/** The `recipe` detail: the packages at their major version and the package manager, `node 24 · npm`; else Railpack's detected language. */
function recipeDetail(recipe: Recipe): string {
  const parts = [...recipe.packages, ...(recipe.manager === null ? [] : [recipe.manager])];

  return parts.length > 0 ? parts.join(" · ") : (recipe.detected?.toLowerCase() ?? "");
}

/** Reads one line of `railpack prepare`'s printed plan (leading space and the agent's ANSI codes gone) into `recipe`. */
function readRecipe(recipe: Recipe, text: string): void {
  const line = text.trim();

  if (/^(Packages|Steps|Deploy)$/.test(line)) {
    recipe.section = line;

    return;
  }

  const marker = (prefix: string) => (line.startsWith(prefix) ? line.slice(prefix.length).trim() : null);
  const download = marker(prepareMarkers.downloadFailed);
  const checksum = marker(prepareMarkers.checksumMismatch);

  if (download !== null) recipe.failure = { kind: "download", line: download };
  else if (checksum !== null) recipe.failure = { kind: "checksum", line: checksum };
  else if (line.startsWith(prepareMarkers.prepareFailed)) {
    const unfetched = fetchFailure(recipe.printed.join("\n"));

    recipe.failure = unfetched === null ? { kind: "prepare", line: recipe.error ?? "Railpack could not make a plan" } : { kind: "fetch", line: unfetched };
  }

  recipe.printed.push(line);

  const error = /^✖ (?<error>.+)$/.exec(line)?.groups?.error;

  if (error !== undefined) recipe.error ??= error;

  const manager = /^\S+ Using (?<manager>\S+) package manager/.exec(line)?.groups?.manager;

  if (manager !== undefined) recipe.manager = manager;

  const detected = /^\S+ Detected (?<language>\S+)$/.exec(line)?.groups?.language;

  if (detected !== undefined) recipe.detected ??= detected;

  if (recipe.section === "Packages") {
    const row = /^(?<name>\S+)\s+│\s+(?<version>\S+)/.exec(line)?.groups;

    if (row?.name !== undefined && row.version !== undefined) recipe.packages.push(`${row.name} ${row.version.split(".")[0] ?? row.version}`);
  }

  if (recipe.section === "Steps") {
    const step = /^▸ (?<step>.+)$/.exec(line)?.groups?.step;
    const command = /^\$ (?<command>.+)$/.exec(line)?.groups?.command;

    if (step !== undefined) recipe.step = step;
    else if (command !== undefined && recipe.step !== null) recipe.commands.set(command, recipe.step);
  }
}

/** An excerpt block: the vertex it names, its lines, and the line number it starts at. */
type Block = { name: string; lines: string[]; start: number };

/** A build's sub-steps from its log lines, each change logged as `build.step`. */
export class BuildSteps {
  readonly #logger: Logger;
  readonly #vertices = new Map<string, Vertex>();
  readonly #states = new Map<string, { label: string; detail: string; state: SubState }>();
  /** The log's last lines, and how many came before them. */
  readonly #lines: string[] = [];
  #dropped = 0;
  readonly #blocks: Block[] = [];
  /** The block being read: null outside one. */
  #block: Block | null = null;
  #tail: string[] | null = null;
  #excerptSent = false;
  /** What `railpack prepare` printed in the run; null for a Dockerfile build. */
  #recipe: Recipe | null = null;

  constructor(logger: Logger) {
    this.#logger = logger;
  }

  /** Logs a sub-step's state, label and detail. */
  set(step: string, label: string, detail: string, state: SubState, extra: { cached?: boolean } = {}): void {
    this.#states.set(step, { label, detail, state });
    this.#logger.log("info", "build.step", { step, label, detail, state, cached: extra.cached === true });
  }

  /** The run started on an agent: `queued` is done. */
  started(): void {
    if (this.#states.get(queuedStep)?.state === "running") this.set(queuedStep, "queued", "", "done");
  }

  /** The build stopped on a failure: every sub-step still running failed with it. */
  abandon(): void {
    for (const [step, { label, detail, state }] of this.#states) if (state === "running") this.set(step, label, detail, "failed");
  }

  /** One line of the log, ANSI codes gone, as it was written to the deploy log. */
  line(text: string): void {
    this.#lines.push(text);

    if (this.#lines.length > keptLines) {
      this.#lines.shift();
      this.#dropped += 1;
    }

    if (agentStarted.test(text)) this.started();

    const executing = /Executing step ID: (?<step>\S+?)\./.exec(text)?.groups?.step;

    // A Railpack App's `prepare` step makes the recipe; the `build` step starting ends it.
    if (executing === "prepare") {
      this.#recipe = { section: null, packages: [], manager: null, detected: null, step: null, commands: new Map(), error: null, printed: [], failure: null };
      this.set(recipeStep, "recipe", "", "running");

      return;
    }

    if (executing !== undefined && this.#states.get(recipeStep)?.state === "running") this.set(recipeStep, "recipe", this.#recipe === null ? "" : recipeDetail(this.#recipe), "done");

    if (this.#recipe !== null && this.#states.get(recipeStep)?.state === "running") {
      readRecipe(this.#recipe, text);

      return;
    }

    if (this.#readBlock(text)) return;

    if (failedToSolve.test(text)) {
      this.#failedToSolve();

      return;
    }

    const parsed = vertexLine.exec(text)?.groups;

    if (parsed === undefined) return;

    const id = parsed.vertex ?? "";
    const rest = parsed.rest ?? "";
    const known = this.#vertices.get(id);

    if (known === undefined) {
      this.#open(id, rest);

      return;
    }

    if (rest === "CACHED") this.#end(known, "done", true);
    else if (/^DONE\b/.test(rest)) this.#end(known, "done", false);
    else if (/^ERROR\b/.test(rest)) this.#end(known, "failed", false);
    else if (rest !== known.name && outputText(text) !== null) {
      known.output.push(outputLine.exec(rest)?.groups?.text ?? rest);

      if (known.output.length > excerptLines) known.output.shift();
    }
  }

  /** The run ended: on a success every step still open is done; on a failure without BuildKit's last word, the failed `RUN`'s own lines are its excerpt. */
  finish(succeeded: boolean): void {
    if (succeeded) {
      for (const vertex of this.#vertices.values()) if (!vertex.ended && vertex.step !== null && vertex.step !== pushStep) this.#end(vertex, "done", false);

      if (this.#states.get(pushStep)?.state === "running") this.set(pushStep, "push image", "", "done");

      return;
    }

    // The run stopped in `prepare`: the recipe failed, the line its script or Railpack printed under it.
    if (this.#states.get(recipeStep)?.state === "running") {
      const recipe = this.#recipe;

      this.set(recipeStep, "recipe", recipe === null ? "" : recipeDetail(recipe), "failed");

      const line = recipe?.failure?.line ?? recipe?.error ?? null;

      if (line !== null && !this.#excerptSent) {
        this.#excerptSent = true;
        this.#logger.log("info", "build.excerpt", { step: recipeStep, lines: line });
      }

      return;
    }

    const failed = [...this.#vertices.values()].findLast((vertex) => vertex.failed && vertex.step !== null);

    if (failed !== undefined) this.#sendExcerpt(failed, failed.output);
  }

  /** `BUILD_FAILED`'s log tail: up to 20 lines ending at BuildKit's `ERROR: failed to solve`, from the failed step's excerpt block where there is one; without that line, the log's last 20. */
  tail(): string[] {
    return this.#tail ?? this.#lines.slice(-tailLines);
  }

  /** BuildKit's own error line, if it gave one. */
  reason(): string | undefined {
    return this.#tail?.at(-1);
  }

  /** How the `prepare` step failed, when its script said (task.ts); null otherwise. */
  prepareFailure(): PrepareFailure | null {
    return this.#recipe?.failure ?? null;
  }

  #open(id: string, name: string): void {
    const run = runName.exec(name)?.groups?.command;

    // A Railpack plan step's command, as the recipe listed it: labelled by its step.
    const planStep = this.#recipe?.commands.get(name);

    if (run !== undefined || planStep !== undefined) {
      const step = `run-${id}`;
      const label = planStep ?? "RUN";

      this.#vertices.set(id, { step, label, name, output: [], ended: false, failed: false });
      this.set(step, label, run ?? name, "running");

      return;
    }

    if (pushName.test(name)) {
      this.#vertices.set(id, { step: pushStep, label: "push image", name, output: [], ended: false, failed: false });

      if (this.#states.get(pushStep)?.state !== "running") this.set(pushStep, "push image", "", "running");

      return;
    }

    this.#vertices.set(id, { step: null, label: "", name, output: [], ended: false, failed: false });
  }

  #end(vertex: Vertex, state: "done" | "failed", cached: boolean): void {
    if (vertex.ended) return;

    vertex.ended = true;
    vertex.failed = state === "failed";

    // The push, the cache export with it, stays running until the build ends; a vertex that isn't a step (a cold cache's import) can fail without failing the build.
    if (vertex.step === null || vertex.step === pushStep) return;

    this.set(vertex.step, vertex.label, runName.exec(vertex.name)?.groups?.command ?? vertex.name, state, { cached });
  }

  /**
   * BuildKit's `ERROR: failed to solve`: the tail is cut, and the step
   * that failed gets its excerpt. That is the last failed vertex whose
   * block came; one that isn't a `RUN` (a `COPY` of a missing file, a base
   * image not found) gets a failed row of its own, named as BuildKit names
   * it.
   */
  #failedToSolve(): void {
    if (this.#tail !== null) return;

    const named = (block: Block) => [...this.#vertices.values()].find((vertex) => vertex.name === block.name);
    const block = this.#blocks.findLast((found) => named(found)?.failed === true) ?? this.#blocks.at(-1);
    const vertex = block === undefined ? undefined : named(block);
    const end = this.#dropped + this.#lines.length - 1;
    const start = Math.max(block === undefined ? 0 : block.start, end - tailLines + 1, this.#dropped);

    this.#tail = this.#lines.slice(start - this.#dropped);

    if (vertex === undefined || block === undefined) return;

    if (vertex.step === null || vertex.step === pushStep) {
      const [instruction, ...detail] = vertex.name.replace(/^\[[^\]]*\] /, "").split(" ");
      const step = vertex.step ?? `vertex-${[...this.#vertices.entries()].find(([, found]) => found === vertex)?.[0] ?? ""}`;

      vertex.step = step;
      vertex.label = step === pushStep ? "push image" : (instruction ?? vertex.name);
      this.set(step, step === pushStep ? "push image" : (instruction ?? vertex.name), step === pushStep ? "" : detail.join(" "), "failed");
    }

    this.#sendExcerpt(vertex, block.lines);
  }

  /** Reads an excerpt block (`------`, ` > name:`, lines, `------`); true for a line of one. */
  #readBlock(text: string): boolean {
    if (this.#block !== null) {
      if (text === "------") {
        this.#blocks.push(this.#block);
        this.#block = null;

        return true;
      }

      this.#block.lines.push(outputLine.exec(text)?.groups?.text ?? text);

      return true;
    }

    const opened = /^ > (?<name>.*):$/.exec(text)?.groups?.name;

    if (opened !== undefined && this.#lines.at(-2) === "------") {
      this.#block = { name: opened, lines: [], start: this.#dropped + this.#lines.length - 2 };

      return true;
    }

    return false;
  }

  /** Sends a failed step's excerpt once, its last 10 lines. */
  #sendExcerpt(vertex: Vertex, lines: string[]): void {
    if (this.#excerptSent || vertex.step === null) return;

    const shown = lines.slice(-excerptLines);

    this.#excerptSent = true;

    if (shown.length > 0) this.#logger.log("info", "build.excerpt", { step: vertex.step, lines: shown.join("\n") });
  }
}
