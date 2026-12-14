import { lstat, mkdir, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join, posix, relative, win32 } from "node:path";

import { AzineError } from "@azine/engine";
import { Box } from "ink";
import { z } from "zod";

import { commandHelp } from "./help.ts";
import { commands } from "./commands.ts";
import { stringValues } from "./flag-values.ts";
import { repositoryRoot } from "./git.ts";
import { homeOf } from "./machine-state.ts";
import { printJson } from "./json-print.ts";
import { embeddedSkill } from "./skill.ts";
import { tick } from "./tui/checklist.tsx";
import { Cancelled, Dim, Key, Line, printLines } from "./tui/look.tsx";
import { AnswerLine, choose } from "./tui/questions.tsx";
import { azineVersion } from "./version.ts";

import type { Invocation, Io } from "./cli.ts";

// `azine skill install` (the install method as `npx skills add` asks it):
// the skill this
// binary carries (skill.ts) written under `.agents` and `.claude`, in this
// project or the home folder. With both targets, `.claude/skills/azine` is
// a symlink to `.agents/skills/azine` unless a copy is asked for or the
// system refuses the link. Nothing but each target's `skills/azine` is
// touched: no git, no `.gitignore`, no look around the home folder.

/** A folder agents read skills from: `.agents` (Codex, Cursor, Copilot, Gemini…) or `.claude` (Claude Code). */
export type SkillTarget = "agents" | "claude";

/** This project (the git repository's root, else the current folder), or the home folder. */
export type SkillScope = "project" | "global";

/** How a target's `skills/azine` was written: the skill's files, or a symlink to the other target's. */
export type SkillMethod = "symlink" | "copy";

/** One target's skill folder as `--json` lists it: `path` is the folder's absolute path, printed only. */
export type SkillWritten = { target: SkillTarget; scope: SkillScope; path: string; method: SkillMethod };

const targets: readonly SkillTarget[] = ["agents", "claude"];

/** The folder a target is, under the project or the home folder. */
const targetFolder: Record<SkillTarget, string> = { agents: ".agents", claude: ".claude" };

/** A target's skill folder, from the project or the home folder. */
function skillPath(target: SkillTarget): string {
  return join(targetFolder[target], "skills", "azine");
}

/** What the install writes: where, into which targets, and how the second one is written when there are two. */
export type SkillInstall = { base: string; scope: SkillScope; targets: SkillTarget[]; method: SkillMethod };

/** What one target got: its entry, whether it replaced a folder or link already there, and whether a symlink asked for was refused. */
export type SkillOutcome = SkillWritten & { replaced: boolean; refused: boolean };

/** Makes a directory symlink at `path` pointing at `target` (relative to the link's folder): `fs.symlink`, or a test's that refuses. */
export type MakeLink = (target: string, path: string) => Promise<void>;

const makeSymlink: MakeLink = (target, path) => symlink(target, path, "dir");

/**
 * Removes whatever stands at `path`: a folder whole, a file, or a link
 * itself, never what it points at (`rm` and `unlink` don't follow one).
 * Whether anything stood there.
 */
async function clear(path: string): Promise<boolean> {
  const found = await lstat(path).catch(() => null);

  if (found === null) return false;

  if (found.isSymbolicLink()) await unlink(path);
  else await rm(path, { recursive: true, force: true });

  return true;
}

/** Writes the skill's files into `folder`, which `clear` emptied. */
async function writeSkill(folder: string, files: Map<string, string>): Promise<void> {
  for (const [name, text] of files) {
    const file = join(folder, ...name.split("/"));

    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
}

/**
 * Writes the skill into each target under `install.base`, replacing an
 * azine skill folder (or a link in its place) whole. With both targets and
 * `symlink`, the first holds the files and the second links to it by a
 * relative path, so a committed repo's link works in every clone; a link
 * the system refuses (Windows without the right) is written as a copy.
 */
export async function installSkill(install: SkillInstall, files: Map<string, string>, link: MakeLink = makeSymlink): Promise<SkillOutcome[]> {
  const outcomes: SkillOutcome[] = [];
  const [first] = install.targets;

  for (const target of install.targets) {
    const path = join(install.base, skillPath(target));
    const replaced = await clear(path);
    const entry = { target, scope: install.scope, path, replaced };

    await mkdir(dirname(path), { recursive: true });

    if (install.method === "symlink" && first !== undefined && target !== first) {
      const linked = await link(relative(dirname(path), join(install.base, skillPath(first))), path).then(
        () => true,
        () => false,
      );

      if (linked) {
        outcomes.push({ ...entry, method: "symlink", refused: false });

        continue;
      }

      await clear(path);
      await writeSkill(path, files);
      outcomes.push({ ...entry, method: "copy", refused: true });

      continue;
    }

    await writeSkill(path, files);
    outcomes.push({ ...entry, method: "copy", refused: false });
  }

  return outcomes;
}

/**
 * What `azine skill install` says about a project whose skills `npx skills`
 * installs (vercel-labs/skills, docs/commands.md, read 2026-12-13: project
 * installs are recorded in `skills-lock.json`, and a skill whose files no
 * longer match the lock's hash is "modified": `skills check` exits 1 and a
 * frozen-lockfile `skills install` skips it and exits 1).
 */
export type SkillNotice = { kind: "skills-lock-has-azine" | "skills-lock-without-azine"; message: string };

const lockHasAzine: SkillNotice = {
  kind: "skills-lock-has-azine",
  message: "npx skills manages this project's azine skill, so azine left it as it is. To update it, run npx skills update azine",
};

const lockWithoutAzine: SkillNotice = {
  kind: "skills-lock-without-azine",
  message: "This project installs its other skills with npx skills. To install the azine skill the same way, run npx skills add cemcevik/azine",
};

/** The part of `skills-lock.json` read here: each skill's key, and the name it was renamed to, if any. */
const skillsLockFile = z.object({ skills: z.record(z.string(), z.looseObject({ skillName: z.string().optional() })) });

/** The skills the project's `skills-lock.json` names, or null when it has none (or one azine can't read, which it leaves alone). */
async function lockedSkills(project: string): Promise<Set<string> | null> {
  const text = await readFile(join(project, "skills-lock.json"), "utf8").catch(() => null);

  if (text === null) return null;

  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  const lock = skillsLockFile.safeParse(parsed);

  if (!lock.success) return null;

  return new Set(Object.entries(lock.data.skills).flatMap(([key, entry]) => [key, ...(entry.skillName === undefined ? [] : [entry.skillName])]));
}

/** Whether an azine skill (a folder or a link) stands in any target under `base`. */
async function hasSkill(base: string): Promise<boolean> {
  const found = await Promise.all(targets.map((target) => lstat(join(base, skillPath(target))).then(() => true, () => false)));

  return found.includes(true);
}

/**
 * Off a terminal, without `--global`: where the skill already is, so an
 * agent's update keeps the place the person chose.
 * The project when it has one or neither has one; else the home folder.
 */
async function whereTheSkillIs(project: string, home: string): Promise<SkillScope> {
  if (await hasSkill(project)) return "project";

  return (await hasSkill(home)) ? "global" : "project";
}

/** A notice as a person reads it: what azine found, then the `npx skills` command to run, highlighted. */
function NoticeLines({ notice }: { notice: SkillNotice }) {
  const [found, todo = ""] = notice.message.split(/(?<=\.) (?=To )/u);
  const [action, command] = todo.split(/(?<=, run )/u);

  return (
    <Box flexDirection="column">
      <Line mark="notice">{found}</Line>
      {command === undefined ? null : (
        <Line>
          {action}
          <Key>{command}</Key>
        </Line>
      )}
    </Box>
  );
}

/**
 * A folder as the system names it, links and Windows' short names
 * (`RUNNER~1`) resolved, so the home folder and git's root (which git gives
 * resolved, and `/`-separated on Windows) compare; as given when it can't be read.
 */
async function resolved(folder: string): Promise<string> {
  return realpath(folder).catch(() => folder);
}

/** The path module `platform` names its paths with. */
function pathsOf(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

/** Whether `inside`, a `relative` result, leaves its base: `..` first, or another drive on Windows. */
function leaves(inside: string, platform: NodeJS.Platform): boolean {
  const paths = pathsOf(platform);

  return inside === ".." || inside.startsWith(`..${paths.sep}`) || paths.isAbsolute(inside);
}

/** `/` for Windows' `\`: the lines a person reads print paths `/`-separated on every system. */
function forwardSlashed(path: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? path.replaceAll("\\", "/") : path;
}

/** A path as a person reads it, `/`-separated on every system: under the home folder as `~/…`, else whole. */
export function homeShown(path: string, home: string, platform: NodeJS.Platform = process.platform): string {
  const inHome = pathsOf(platform).relative(home, path);

  if (inHome === "") return "~";

  return forwardSlashed(leaves(inHome, platform) ? path : `~/${inHome}`, platform);
}

/** A folder in the project as a person reads it, from the project's root and `/`-separated on every system: `.agents/skills/azine`. */
export function projectShown(path: string, project: string, platform: NodeJS.Platform = process.platform): string {
  const inside = pathsOf(platform).relative(project, path);

  return forwardSlashed(leaves(inside, platform) ? path : inside, platform);
}

/** The targets `--agent` names, in table order; none: both. An unknown one is INVALID_ARGUMENTS. */
function targetsFromFlags(invocation: Invocation): SkillTarget[] | null {
  const given = stringValues(invocation.values, "agent");

  if (given.length === 0) return null;

  const unknown = given.find((name) => !targets.some((target) => target === name));

  if (unknown !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `--agent must be agents or claude, got ${unknown}`, {
      hint: "run azine skill install --agent agents, --agent claude, or neither for both",
      details: { flag: "agent", value: unknown },
    });
  }

  return targets.filter((target) => given.includes(target));
}

function nothingWritten(): Cancelled {
  return new Cancelled("Aborted.", "Nothing was written.");
}

/** At a terminal: the targets, both ticked; one at least. */
async function askTargets(io: Io): Promise<SkillTarget[]> {
  const ticked = await tick(
    io,
    {
      title: "Install the azine skill for which agents?",
      subtitle: "space unticks one you don't use",
      rows: [
        { key: "agents", label: ".agents", detail: "Codex, Cursor, Copilot, Gemini and others" },
        { key: "claude", label: ".claude", detail: "Claude Code" },
      ],
      ticked: [...targets],
      confirm: "next",
      escape: null,
      needsOne: true,
    },
    (chosen) => <AnswerLine label="Agents" value={targets.flatMap((target) => (chosen.includes(target) ? [targetFolder[target]] : [])).join(", ")} />,
    nothingWritten(),
  );

  return targets.filter((target) => ticked.includes(target));
}

/** At a terminal: this project (highlighted) or global. */
async function askScope(io: Io, project: string, home: string): Promise<SkillScope> {
  return choose<SkillScope>(
    io,
    {
      title: "Install it where?",
      options: [
        { value: "project", label: "This project", detail: `${homeShown(project, home)}: teammates who clone it get the skill` },
        { value: "global", label: "Globally", detail: "your home folder: every project on this machine" },
      ],
      answered: (scope) => <AnswerLine label="Where" value={scope === "project" ? "this project" : "globally"} note={scope === "project" ? homeShown(project, home) : "~"} />,
    },
    nothingWritten(),
  );
}

/** At a terminal, with both targets: `.claude` linked to `.agents` (highlighted) or a copy of its own. */
async function askMethod(io: Io): Promise<SkillMethod> {
  return choose<SkillMethod>(
    io,
    {
      title: "Link .claude's skill to .agents', or copy it?",
      options: [
        { value: "symlink", label: "Symlink (recommended)", detail: "one copy in .agents, which .claude links to" },
        { value: "copy", label: "Copy", detail: "a copy in each" },
      ],
      answered: (method) => <AnswerLine label="Method" value={method} />,
    },
    nothingWritten(),
  );
}

/** The lines a person reads once the skill is written: each target's folder, written, replaced or linked, and a link refused. */
function WrittenLines({ outcomes, shown }: { outcomes: SkillOutcome[]; shown: (path: string) => string }) {
  return (
    <Box flexDirection="column">
      {outcomes.map((outcome) => {
        const path = shown(outcome.path);
        const linkedTo = outcomes.find((other) => other.method === "copy" && !other.refused && other.target !== outcome.target);

        if (outcome.method === "symlink") {
          return (
            <Line key={outcome.target} mark="ok">
              {`Linked ${path} to ${linkedTo === undefined ? "the other target" : shown(linkedTo.path)}`}
            </Line>
          );
        }

        return (
          <Box key={outcome.target} flexDirection="column">
            {outcome.refused ? <Line mark="notice">{`This system refused a symlink at ${path}, so it is a copy`}</Line> : null}
            <Line mark="ok">
              {`${outcome.replaced ? "Replaced" : "Wrote"} ${path}`}
              <Dim>{`  the azine ${azineVersion} skill`}</Dim>
            </Line>
          </Box>
        );
      })}
    </Box>
  );
}

/** `azine skill`: its help; with --json, which can't print help, INVALID_ARGUMENTS naming the subcommand. */
export async function skill(invocation: Invocation): Promise<void> {
  if (invocation.json) throw new AzineError("INVALID_ARGUMENTS", "azine skill needs a subcommand: install", { hint: "run azine skill install --json" });

  invocation.io.stdout(commandHelp(commands.skill));
}

/**
 * `azine skill install`: the targets, the scope and, with both targets,
 * the method, each from its flag, else asked at a terminal, else both
 * targets in this project, linked. `--json`: `{ written, version }`.
 */
export async function skillInstall(invocation: Invocation): Promise<void> {
  const { io, values, interactive } = invocation;
  const flagged = targetsFromFlags(invocation);
  const home = await resolved(homeOf(io.env));
  const project = await resolved((await repositoryRoot(io.cwd, io.env)) ?? io.cwd);
  const locked = values.global === true ? null : await lockedSkills(project);

  // A skill `npx skills` installs stays its: rewriting it would make it "modified" there.
  if (locked?.has("azine") === true) {
    if (invocation.json) printJson(io, "skill install", { written: [], version: azineVersion, notices: [lockHasAzine] });
    else printLines(io, <NoticeLines notice={lockHasAzine} />);

    return;
  }

  const chosen = flagged ?? (interactive ? await askTargets(io) : [...targets]);
  const scope: SkillScope = values.global === true ? "global" : interactive ? await askScope(io, project, home) : await whereTheSkillIs(project, home);
  const method: SkillMethod = chosen.length < 2 || values.copy === true ? "copy" : interactive ? await askMethod(io) : "symlink";
  const base = scope === "global" ? home : project;
  const outcomes = await installSkill({ base, scope, targets: chosen, method }, embeddedSkill());
  const notices = locked !== null && scope === "project" ? [lockWithoutAzine] : [];

  if (invocation.json) {
    const written = outcomes.map(({ target, scope: where, path, method: how }) => ({ target, scope: where, path, method: how }));

    printJson(io, "skill install", notices.length === 0 ? { written, version: azineVersion } : { written, version: azineVersion, notices });

    return;
  }

  // In this project, a target's folder from the project's root; globally, from ~.
  printLines(
    io,
    <Box flexDirection="column">
      <WrittenLines outcomes={outcomes} shown={(path) => (scope === "project" ? projectShown(path, project) : homeShown(path, home))} />
      {notices.map((notice) => (
        <NoticeLines key={notice.kind} notice={notice} />
      ))}
    </Box>,
  );
}
