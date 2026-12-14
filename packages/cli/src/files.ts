import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** What a move into place needs of the OS: its platform, the rename, and the wait between tries; tests inject them. */
export type RenameHost = { platform: NodeJS.Platform; rename: (from: string, to: string) => Promise<void>; sleep: (milliseconds: number) => Promise<void> };

const realHost: RenameHost = { platform: process.platform, rename, sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)) };

/** The waits before each further try on Windows: 750 ms in all, under the one-second limit a write may take. */
const renameWaits = [50, 100, 200, 400];

/** The errors Windows gives while another program (an editor, a virus scanner, the search indexer) briefly holds the file. */
const heldCodes = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * Moves `from` over `to`. On Windows, a move over a file another program
 * holds open fails for a moment, so it is tried again after each of
 * `renameWaits`; elsewhere a rename over an open file always works, and
 * fails at once.
 */
export async function renameInPlace(from: string, to: string, host: RenameHost = realHost): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const failed = await host.rename(from, to).then(
      () => null,
      (error: NodeJS.ErrnoException) => error,
    );

    if (failed === null) return;

    const wait = renameWaits[attempt];

    if (host.platform !== "win32" || !heldCodes.has(failed.code ?? "") || wait === undefined) throw failed;

    await host.sleep(wait);
  }
}

/**
 * Writes `text` to `file` beside it first and moves it into place, so a
 * crash never leaves half a file. The file beside it has a name of its
 * own, so two writes at once don't move each other's. With `mode`
 * (owner-only state), a folder it makes is owner-only too; one already
 * there keeps its mode.
 */
export async function writeAtomically(file: string, text: string, mode?: number): Promise<void> {
  const aside = `${file}.${crypto.randomUUID()}.tmp`;

  if (mode === undefined) {
    await writeFile(aside, text);
  } else {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    // A new file, so the mode applies.
    await writeFile(aside, text, { mode, flag: "wx" });
  }

  try {
    await renameInPlace(aside, file);
  } catch (error) {
    // A move that never happened leaves no file beside it.
    await rm(aside, { force: true });

    throw error;
  }
}
