import { plain } from "@azine/engine";

import { Line, printLines } from "./tui/look.tsx";

import type { Invocation } from "./cli.ts";
import type { LinkNotice } from "./link-notices.ts";

/** Notices as the `!` lines a person reads, one each. */
export function noticeLines(notices: readonly { kind: string; message: string }[]) {
  return notices.map((notice) => (
    <Line key={notice.kind} mark="notice">
      {plain(notice.message)}
    </Line>
  ));
}

/** Prints each notice as a `!` line at the end of a command's own output; nothing with `--json`, which has them in it. */
export function printLinkNotices(invocation: Pick<Invocation, "io" | "json">, notices: readonly LinkNotice[]): void {
  if (invocation.json) return;

  for (const line of noticeLines(notices)) printLines(invocation.io, line);
}
