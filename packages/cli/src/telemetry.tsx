import { join } from "node:path";

import { AzineError, linkFileName } from "@azine/engine";
import { isPublicVersion } from "@azine/engine";
import { Box, Text } from "ink";
import { z } from "zod";

import { commandHelp } from "./help.ts";
import { commands } from "./commands.ts";
import { envFlag } from "./env-flags.ts";
import { readState, updateState } from "./machine-state.ts";
import { printJson } from "./json-print.ts";
import { parseJson } from "./login/token.ts";
import { linkFolderOf } from "./link.ts";
import { lastEventSent } from "./telemetry-send.ts";
import { Dim, printLines } from "./tui/look.tsx";

import type { Invocation, Io } from "./cli.ts";
import type { MachineState } from "./machine-state.ts";
import type { Json } from "@azine/engine";

// Telemetry's settings: whether this
// run of azine would send its usage event, which setting decided it, the
// machine's own setting (`azine telemetry off|on`), and the notice a
// machine sees once before its first event. Nothing is sent from here.

/** The step that decided whether telemetry is on, as `azine telemetry status --json` names it. */
export type DecidedBy = "version" | "DO_NOT_TRACK" | "AZINE_TELEMETRY" | "machine" | "azine.json" | "default";

/** Whether this run sends its event, and which step decided it. */
export type TelemetryOutcome = { enabled: boolean; decidedBy: DecidedBy };

/** `azine telemetry status --json`: the outcome; with `--show`, the last event this machine sent too, or null. */
export type TelemetryStatus = TelemetryOutcome & { lastEvent?: Json };

/** What deciding reads of where azine runs. */
type Where = Pick<Io, "cwd" | "env" | "configFolder" | "release">;

/**
 * Whether this azine is a public release: one the release script built
 * whose version the shared rule counts as public (0.1.0 or later, no
 * prerelease). A dev release's `-dev.<n>` is a test build,
 * as is one built from source; either sends nothing unless
 * `AZINE_TELEMETRY=1` opens it.
 */
function isPublicRelease(release: string | null): boolean {
  return release !== null && isPublicVersion(release);
}

/** An azine.json that turns telemetry off, whatever else it holds. */
const projectOff = z.looseObject({ telemetry: z.literal(false) });

/**
 * Whether the Project around `folder` turned telemetry off: the nearest
 * azine.json says `"telemetry": false`. Read as plain JSON, so a file this
 * azine can't otherwise read (a newer format) still counts.
 */
async function projectSaysOff(folder: string): Promise<boolean> {
  const root = await linkFolderOf(folder);

  return root !== null && projectOff.safeParse(await Bun.file(join(root, linkFileName)).json().catch(() => null)).success;
}

/**
 * Whether telemetry is on here, first match winning: a build that isn't a
 * public release is off unless `AZINE_TELEMETRY=1`; `DO_NOT_TRACK`;
 * `AZINE_TELEMETRY=0`; the machine's setting; the Project's azine.json
 * `"telemetry": false`; else on. `AZINE_TELEMETRY=1` only opens the first
 * step: any later off still wins.
 */
export async function telemetryOutcome(where: Where): Promise<TelemetryOutcome> {
  const opened = where.env.AZINE_TELEMETRY?.trim() === "1";
  const isPublic = isPublicRelease(where.release);
  const off = (decidedBy: DecidedBy): TelemetryOutcome => ({ enabled: false, decidedBy });

  if (!isPublic && !opened) return off("version");

  // DO_NOT_TRACK set to anything but a no asks for off, so an off is never missed for its spelling.
  if (envFlag(where.env.DO_NOT_TRACK) === true) return off("DO_NOT_TRACK");

  if (envFlag(where.env.AZINE_TELEMETRY) === false) return off("AZINE_TELEMETRY");

  if (await machineTelemetryOff(where.configFolder)) return off("machine");

  if (await projectSaysOff(where.cwd)) return off("azine.json");

  return { enabled: true, decidedBy: isPublic ? "default" : "AZINE_TELEMETRY" };
}

/** Whether this machine's own setting is off (`azine telemetry off`): a Project azine makes on it gets `"telemetry": false` in its new azine.json. */
export async function machineTelemetryOff(configFolder: string): Promise<boolean> {
  return (await readState(configFolder)).telemetry === false;
}

/** The notice: one line, on stderr. */
export const telemetryNotice = "azine sends anonymous usage data (commands, error codes, timings), stripped of personal and secret data, to help improve it. Turn it off with azine telemetry off. Details: azine.dev/telemetry";

/**
 * Whether this command sends its event, decided as it starts: false when
 * telemetry is off here. The notice, once per machine, comes before the
 * first event: shown on stderr when the machine state has no flag that it
 * was, then flagged. Never shown when off, never on stdout. A failure
 * reading the setting sends nothing; one writing the flag still shows the
 * notice, and raises nothing.
 */
export async function telemetryRun(io: Where & Pick<Io, "stderr">): Promise<boolean> {
  let state: MachineState;

  try {
    if (!(await telemetryOutcome(io)).enabled) return false;

    state = await readState(io.configFolder);
  } catch {
    // Telemetry never fails a command.
    return false;
  }

  if (state.telemetryNotice === true) return true;

  io.stderr(`${telemetryNotice}\n`);

  await updateState(io.configFolder, (changed) => {
    changed.telemetryNotice = true;
  }).catch(() => undefined);

  return true;
}

/** Why telemetry is off, by the step that turned it off, in the words printed after "Telemetry is off: ". */
const offBecause: Record<Exclude<DecidedBy, "default">, string> = {
  version: "this azine isn't a public release",
  DO_NOT_TRACK: "DO_NOT_TRACK is set",
  AZINE_TELEMETRY: "AZINE_TELEMETRY=0 is set",
  machine: "turned off on this machine",
  "azine.json": 'this Project\'s azine.json says "telemetry": false',
};

/** How to change what decided, as the dim line under the status says it; null where azine has nothing to say. */
function changeHint(outcome: TelemetryOutcome): string | null {
  if (outcome.enabled) return "  azine telemetry off turns it off on this machine";

  if (outcome.decidedBy === "version") return "  AZINE_TELEMETRY=1 turns it on";

  return outcome.decidedBy === "machine" ? "  azine telemetry on turns it back on" : null;
}

/** The status line, and a dim hint under it saying how to change it. */
function StatusLines({ outcome }: { outcome: TelemetryOutcome }) {
  const { decidedBy } = outcome;
  const hint = changeHint(outcome);
  const line = decidedBy === "default" ? "Telemetry is on by default" : outcome.enabled ? "Telemetry is on: AZINE_TELEMETRY=1 is set" : `Telemetry is off: ${offBecause[decidedBy]}`;

  return (
    <Box flexDirection="column">
      <Text>{line}</Text>
      {hint === null ? null : (
        <Text>
          <Dim>{hint}</Dim>
        </Text>
      )}
    </Box>
  );
}

/** `azine telemetry`: its help; with --json, which can't print help, INVALID_ARGUMENTS naming the subcommands. */
export async function telemetry(invocation: Invocation): Promise<void> {
  if (invocation.json) throw new AzineError("INVALID_ARGUMENTS", "azine telemetry needs a subcommand: status, off or on", { hint: "run azine telemetry status --json" });

  invocation.io.stdout(commandHelp(commands.telemetry));
}

/**
 * `azine telemetry status`: on or off, and the step that decided it;
 * `--json`: `{ enabled, decidedBy }`. `--show` adds the last event this
 * machine sent, exactly as sent (`--json`: `lastEvent`, the event or null).
 */
export async function telemetryStatus(invocation: Invocation): Promise<void> {
  const { io } = invocation;
  const outcome = await telemetryOutcome(io);
  const show = invocation.values.show === true;
  const last = show ? await lastEventSent(io.configFolder) : null;

  if (invocation.json) {
    printJson(io, "telemetry status", show ? { ...outcome, lastEvent: last === null ? null : parseJson(last) } : outcome);

    return;
  }

  printLines(io, <StatusLines outcome={outcome} />);

  if (!show) return;

  // The event's bytes as they left, never drawn as a screen.
  io.stdout(last === null ? "No event sent from this machine yet\n" : `Last event sent from this machine:\n${last}\n`);
}

/** `azine telemetry off|on`: saves the machine's setting, keeping what else its state holds; `--json`: `{ enabled }`, whether telemetry is on here now. */
async function setMachine(invocation: Invocation, on: boolean): Promise<void> {
  const { io } = invocation;

  await updateState(io.configFolder, (state) => {
    state.telemetry = on;
  });

  const outcome = await telemetryOutcome(io);

  if (invocation.json) {
    printJson(io, on ? "telemetry on" : "telemetry off", { enabled: outcome.enabled });

    return;
  }

  // On for this machine, while another setting keeps it off here: that one is named.
  const still = on && outcome.decidedBy !== "default" && !outcome.enabled ? `  it stays off here: ${offBecause[outcome.decidedBy]}` : null;

  printLines(
    io,
    <Box flexDirection="column">
      <Text>{on ? "Telemetry is on for this machine" : "Telemetry is off for this machine: azine sends nothing from it"}</Text>
      {still === null ? null : (
        <Text>
          <Dim>{still}</Dim>
        </Text>
      )}
    </Box>,
  );
}

/** `azine telemetry off`. */
export async function telemetryOff(invocation: Invocation): Promise<void> {
  await setMachine(invocation, false);
}

/** `azine telemetry on`. */
export async function telemetryOn(invocation: Invocation): Promise<void> {
  await setMachine(invocation, true);
}
