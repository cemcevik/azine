import type { Io } from "../cli.ts";

/** Terminals, by `TERM_PROGRAM`, that show OSC 8 links. */
const linkingPrograms = new Set(["iTerm.app", "WezTerm", "vscode", "ghostty", "Hyper", "Tabby", "rio"]);

/** Terminals, by `TERM`, that show OSC 8 links. */
const linkingTerms = new Set(["xterm-kitty", "xterm-ghostty", "wezterm", "foot", "foot-extra", "contour", "alacritty"]);

/**
 * Whether the terminal shows OSC 8 links. `FORCE_HYPERLINK` decides when
 * set (`0` or `false`: no); otherwise only a terminal known to show them
 * does. Elsewhere a link is printed as `name: url`.
 */
export function showsLinks(io: Io): boolean {
  const forced = io.env.FORCE_HYPERLINK;

  if (forced !== undefined && forced !== "") return forced !== "0" && forced.toLowerCase() !== "false";

  if (!io.tty || (io.env.CI ?? "") !== "") return false;

  if (linkingPrograms.has(io.env.TERM_PROGRAM ?? "") || linkingTerms.has(io.env.TERM ?? "")) return true;

  return (io.env.WT_SESSION ?? "") !== "" || (io.env.KONSOLE_VERSION ?? "") !== "" || Number(io.env.VTE_VERSION ?? "0") >= 5000;
}

/** `text` as an OSC 8 link to `url`. */
export function hyperlink(text: string, url: string): string {
  return `\u001B]8;;${url}\u0007${text}\u001B]8;;\u0007`;
}
