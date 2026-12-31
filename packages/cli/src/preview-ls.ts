import { printJson } from "./json-print.ts";
import { ArmClient, AzineError, linkedPreviewGroup, localTime, projectOf, readPreviews } from "@azine/engine";
import { addressWords } from "./app-address.ts";
import { plain, plural } from "@azine/engine";

import { armDeps } from "./deps.ts";
import { findLink } from "./link.ts";
import { loginForSubscription } from "./login/project.ts";
import { ago } from "./tui/time.ts";

import type { PreviewApp, PreviewRow } from "@azine/engine";
import type { Invocation, Io } from "./cli.ts";

// `azine preview` and `azine preview ls`: the
// Project's Previews as Azure has them, read from the Preview group alone.

/** What `preview ls --json` prints: the Project, its Preview group, and each Preview with its Apps (none: an empty list). */
type PreviewLsOutput = { projectId: string; resourceGroup: string; previews: PreviewRow[] };

/** `azine preview ls`: one line per Preview App, the branch on its first App's line. */
export async function previewLs(invocation: Invocation): Promise<void> {
  const { io } = invocation;
  const found = await findLink(io.cwd, io);

  if (found === null) throw new AzineError("NOT_LINKED", "No azine.json in this folder: azine preview ls lists the Previews of the Project a folder is linked to");

  const { link } = found;
  const login = await loginForSubscription(invocation, projectOf(link), link.stages.production.subscription);
  const arm = new ArmClient(armDeps(invocation, login.credential), invocation.cloud);
  const group = await linkedPreviewGroup(arm, link);
  const resourceGroup = group.name;
  const previews = await readPreviews(arm, { projectId: link.projectId, groupId: group.id }, link.apps.map((app) => app.name));

  if (invocation.json) {
    const output: PreviewLsOutput = { projectId: link.projectId, resourceGroup, previews };

    printJson(io, "preview ls", output);

    return;
  }

  const count = previews.length === 0 ? "no Previews" : plural(previews.length, "Preview");
  const header = `${plain(link.name)} · ${count} · resource group ${plain(resourceGroup)}`;
  const now = io.clock.now();

  const cells = previews.flatMap((row) => row.apps.map((app, index) => [index === 0 ? plain(row.stage.branch) : "", plain(app.name), plain(addressWords(app, "no URL")), deployedWords(app, now, io)]));
  const widths = [0, 1, 2].map((column) => Math.max(...cells.map((cell) => cell[column]?.length ?? 0)) + 3);
  const lines = cells.map((cell) => cell.map((part, column) => part.padEnd(widths[column] ?? 0)).join("").trimEnd());
  // With none, how to make one.
  const body = previews.length === 0 ? ["No Preview yet · azine deploy --preview on a branch makes one"] : lines;

  io.stdout(`${[header, "", ...body].map((line) => (line === "" ? "" : `  ${line}`)).join("\n")}\n`);
}

/** When an App's latest revision was made: `deployed 12 min ago` within a day, else its day and time where the person is (`deployed Tue 24 Nov 16:40 CET`). */
export function deployedWords(app: PreviewApp, now: number, io: Pick<Io, "clock">): string {
  if (app.lastDeploy === null) return "";

  const at = Date.parse(app.lastDeploy.at);

  return now - at < 86_400_000 ? `deployed ${ago(app.lastDeploy.at, now)}` : `deployed ${localTime(new Date(at), { now, timeZone: io.clock.timeZone })}`;
}
