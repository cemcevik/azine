import { ciPinShort, ciVersionOlder, ciWorkflowPath, storeWords, withPinnedVersion } from "@azine/engine";

import { pinnedWorkflow } from "./ci-version.ts";
import { writeAtomically } from "./files.ts";
import { inCiMode } from "./login/github-actions.ts";
import { Cancelled, Line, Styled, printLines } from "./tui/look.tsx";
import { chooseOrBack } from "./tui/questions.tsx";
import { azineVersion } from "./version.ts";

import type { FormatStore } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { AskedOnce, QuestionsBefore } from "./tui/question-groups.ts";
import type { WentBack } from "./tui/questions.tsx";

// The CI-pin check: before a
// command's first write, whether the azine the repository's workflow pins
// reads the newest format of each store the command writes. At a terminal
// one question offers to bump the pin in the same change; off one, or with
// --json, CI_VERSION_OLDER. CI itself, a missing workflow, or one without
// a valid `version:` line: no check. `--yes` doesn't answer it: the bump
// changes CI, which the person didn't ask about. `ci init` and `ci update`
// ask it only when a person keeps a workflow of their own, as otherwise they
// pin CI themselves. The bump
// is written only once the command goes ahead: a deploy's or `destroy
// --app`'s Plan shows it as a row of its CI section, written beside
// azine.json after the yes; a command without a Plan writes it after its
// own write; a no or a cancel leaves the workflow as it was.

/** What the CI-pin check needs of a command: its name as the question says it, the Project's root, and the stores it is about to write, azine.json first. */
export type CiPinWrites = { command: string; root: string; writes: readonly FormatStore[] };

/** A Bump answered at the CI-pin question, not yet written: from the pinned version to this one, `withLink` when the command writes azine.json too. `write` edits the workflow's `version:` line alone. */
export type CiBump = { from: string; to: string; withLink: boolean; write(): Promise<void> };

/** The bump's `✓` line after a command without a Plan: `with azine.json` when the command writes it too. */
function bumpedLine(version: string, withLink: boolean): string {
  return `CI bumped to azine ${version} in ${ciWorkflowPath} — commit it${withLink ? " with azine.json" : ""}.`;
}

/** The bump's row text in a Plan's CI section: `azine 0.1.0 → 0.13.0`. */
export function bumpText(bump: CiBump): string {
  return `azine ${bump.from} → ${bump.to}`;
}

/** The bump row's reason: what the person commits with it. */
export function bumpReason(bump: CiBump): string {
  return bump.withLink ? "commit it with azine.json" : "commit it";
}

/** A command without a Plan, once its own write went ahead: the answered bump written, and its `✓` line. Only ever at a terminal, as off one the check refuses. */
export async function writeBump(invocation: Invocation, bump: CiBump | null): Promise<void> {
  if (bump === null) return;

  await bump.write();
  printBumped(invocation, bump);
}

/** A written bump's `✓` line, for a command that writes it while it works and says so after. */
export function printBumped(invocation: Invocation, bump: CiBump | null): void {
  if (bump !== null) printLines(invocation.io, <Line mark="ok">{bumpedLine(bump.to, bump.withLink)}</Line>);
}

/**
 * The CI-pin check before `at.command`'s first write, and for `deploy`
 * before its own question: nothing when CI runs it, the workflow pins no
 * valid version, or the azine it pins reads all `at.writes`. Else, off a
 * terminal or with --json, CI_VERSION_OLDER; at one, "Bump CI to <this
 * version> in this change", which edits the workflow's `version:` line
 * alone once the command goes ahead (`CiBump`), or "Stop" (esc too),
 * which leaves as a cancel, nothing written (`stopped` says otherwise for
 * a command that wrote to Azure before it asks). `among`: the command's
 * other questions, whose order it is one of: esc goes to the one before it.
 */
export async function checkCiPin(invocation: Invocation, at: CiPinWrites, stopped = new Cancelled("Cancelled.", "Nothing was written."), among?: { turns: QuestionsBefore; ciPin: AskedOnce<boolean> }): Promise<CiBump | null> {
  const { io } = invocation;

  if (inCiMode(io.env) || at.writes.length === 0) return null;

  const pinned = await pinnedWorkflow(at.root, io.env);

  if (pinned === null) return null;

  const ciVersion = pinned.version;

  const short = ciPinShort(io.formats, at.writes, ciVersion);

  if (short === null) return null;

  if (!invocation.interactive) throw ciVersionOlder(short, { ciVersion, workflow: ciWorkflowPath, command: at.command, running: azineVersion });

  const question = `CI deploys with azine ${ciVersion}, which can't read the ${storeWords[short.store]} this ${at.command} writes.`;
  const withLink = at.writes.includes("azine.json");

  const bumps = async (leave: WentBack | undefined) => {
    const bump = await chooseOrBack<boolean>(
      io,
      {
        title: question,
        options: [
          { value: true, label: `Bump CI to ${azineVersion} in this change`, detail: "edits azine.yml's version line" },
          { value: false, label: "Stop" },
        ],
        start: 0,
        escape: { value: false, label: "stop" },
        answered: (answer) =>
          answer ? (
            <Line mark="ok">
              {`${question} `}
              <Styled hue="cyan">Bump</Styled>
            </Line>
          ) : (
            <Line mark="failed">
              {`${question} `}
              <Styled hue="cyan">Stop</Styled>
            </Line>
          ),
      },
      stopped,
      leave,
    );

    if (!bump) throw stopped;

    return bump;
  };

  await (among === undefined ? bumps(undefined) : among.turns.ask(among.ciPin, ({ leave }) => bumps(leave)));

  return { from: ciVersion, to: azineVersion, withLink, write: () => writeAtomically(pinned.file, withPinnedVersion(pinned.text, azineVersion)) };
}
