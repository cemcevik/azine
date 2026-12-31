import { z } from "zod";

// The pull request comment: one comment per pull request, which every CI
// run for it edits in place. The comment's hidden marker carries each
// App's last state as compact JSON, so a production run and a Preview run
// each render the whole comment again without losing the other's rows.
// Rendering is pure (no `node:*`).

/** The marker's opening, by which the comment is found again among a pull request's comments, whatever its text around it says. */
const prCommentMarker = "<!-- azine:pr-comment";

/** How an App's row stands. */
const prRowStatuses = ["deploying", "ready", "failed", "removed", "unchanged"] as const;

const rowSchema = z.object({
  status: z.enum(prRowStatuses),
  /** The Preview's address, once it has one. */
  url: z.string().nullable(),
  /** The run's log page, for a failed row. */
  log: z.string().nullable(),
  /** When the row last changed, as an ISO time. */
  at: z.string(),
  /** When the App's Preview was last deployed, which an unchanged App's row shows; null before its first. */
  deployed: z.string().nullable(),
});

/** A line the app registration's owner adds for sign-in on the Previews (notice `redirect-uri-needed`). A Template's comment has `line` alone, as anyone may read it. */
const signInSchema = z.object({ registration: z.string().exactOptional(), clientId: z.string().exactOptional(), line: z.string(), command: z.string().exactOptional() });

const productionSchema = z.object({ status: z.enum(["live", "failed"]), url: z.string().nullable(), log: z.string().nullable(), at: z.string() });

/** What the marker carries: the header's branch and commit, each App's row, the sign-in lines, and the Production row after a merge. */
export const prCommentStateSchema = z.object({
  v: z.literal(1),
  branch: z.string(),
  commit: z.string(),
  apps: z.record(z.string(), rowSchema),
  signIn: z.array(signInSchema),
  production: productionSchema.nullable(),
});

export type PrCommentState = z.infer<typeof prCommentStateSchema>;

export type PrRow = z.infer<typeof rowSchema>;

export type PrSignIn = z.infer<typeof signInSchema>;

export type PrProduction = z.infer<typeof productionSchema>;

/** A comment with nothing on it yet. */
export function emptyPrComment(branch: string, commit: string): PrCommentState {
  return { v: 1, branch, commit, apps: {}, signIn: [], production: null };
}

/** Whether a comment's Markdown is azine's: it holds the marker. */
export function isPrComment(body: string): boolean {
  return body.includes(prCommentMarker);
}

/**
 * The state a comment's marker carries; null when the comment has none
 * that azine can read (hand-edited JSON, an older shape), so the next run
 * starts its rows afresh in the same comment.
 */
export function prCommentState(body: string): PrCommentState | null {
  const start = body.indexOf(prCommentMarker);

  if (start === -1) return null;

  const end = body.indexOf("-->", start);
  const json = body.slice(start + prCommentMarker.length, end === -1 ? undefined : end).trim();

  try {
    const parsed = prCommentStateSchema.safeParse(JSON.parse(json));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** What one run changes on the comment. */
export type PrCommentChange =
  /** A Preview run: the header's branch and commit, the rows of the Apps it deployed or is deploying, and the sign-in lines its deploy named. */
  | { kind: "preview"; branch: string; commit: string; rows: Record<string, PrRow>; signIn: PrSignIn[] }
  /** A `closed` run's `preview rm`: every App removed (or the removal failed). */
  | { kind: "removed"; at: string; failed: { log: string | null } | null }
  /** The production run after the merge. */
  | { kind: "production"; production: PrProduction };

/**
 * The comment's state once `change` is on it. A Preview run replaces the
 * rows of its own Apps and keeps the others' (another App's earlier row,
 * the Production row); an unchanged App keeps the time it was last
 * deployed. Sign-in lines stay until the Preview is removed: a later deploy
 * names a line only when it first sets up an App's login, and
 * the CI identity can't read whether the owner has added it since.
 */
export function withPrChange(state: PrCommentState, change: PrCommentChange): PrCommentState {
  if (change.kind === "production") return { ...state, production: change.production };

  if (change.kind === "removed") {
    const apps = Object.fromEntries(
      Object.entries(state.apps).map(([name, row]): [string, PrRow] => [name, change.failed === null ? { status: "removed", url: null, log: null, at: change.at, deployed: null } : { ...row, status: "failed", log: change.failed.log, at: change.at }]),
    );

    return { ...state, apps, signIn: change.failed === null ? [] : state.signIn };
  }

  const apps = { ...state.apps };

  for (const [name, row] of Object.entries(change.rows)) {
    // A Preview being deployed, or left unchanged, still serves what its last deploy left: its address and that deploy's time stay.
    const before = state.apps[name]?.status === "removed" ? undefined : state.apps[name];
    const kept = row.status === "deploying" || row.status === "unchanged";

    apps[name] = { ...row, url: row.url ?? (kept ? (before?.url ?? null) : null), deployed: row.status === "ready" ? row.at : (row.deployed ?? before?.deployed ?? null) };
  }

  const signIn = [...state.signIn];

  for (const line of change.signIn) if (!signIn.some((held) => held.clientId === line.clientId && held.line === line.line)) signIn.push(line);

  return { ...state, branch: change.branch, commit: change.commit, apps, signIn };
}

/** The state with each sign-in line alone: without the registration's name and client ID, and the command, which has the ID in it. */
export function withoutSignInIds(state: PrCommentState): PrCommentState {
  return { ...state, signIn: [...new Set(state.signIn.map(({ line }) => line))].map((line) => ({ line })) };
}

/** The marker's JSON with `<` and `>` escaped (`<`, `>`), so nothing in it closes the HTML comment. */
function markerOf(state: PrCommentState): string {
  return `${prCommentMarker} ${JSON.stringify(state).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")} -->`;
}

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A time as the Updated (UTC) column shows it: `28 Nov 16:31`. */
function prCommentTime(iso: string): string {
  const at = new Date(iso);

  if (Number.isNaN(at.getTime())) return "";

  const two = (value: number) => String(value).padStart(2, "0");

  return `${at.getUTCDate()} ${months[at.getUTCMonth()] ?? ""} ${two(at.getUTCHours())}:${two(at.getUTCMinutes())}`;
}

/** Text inside a table cell or inline code: a pipe or backtick can't end it early, nor a newline the row. */
function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("`", "'").replaceAll(/\s+/g, " ");
}

function statusCell(row: PrRow): string {
  switch (row.status) {
    case "deploying":
      return "🔄 Deploying";
    case "ready":
      return "✅ Ready";
    case "failed":
      return row.log === null ? "❌ Failed" : `❌ Failed ([log](${row.log}))`;
    case "removed":
      return "🗑️ Removed";
    case "unchanged":
      return "⏭️ Unchanged";
  }
}

function table(rows: [string, PrRow][]): string[] {
  return [
    "| App | Status | Preview | Updated (UTC) |",
    "| :-- | :-- | :-- | :-- |",
    ...rows.map(([name, row]) => `| ${cell(name)} | ${statusCell(row)} | ${row.url === null || row.status === "removed" ? "" : `[Visit Preview](${row.url})`} | ${prCommentTime(row.status === "unchanged" ? (row.deployed ?? row.at) : row.at)} |`),
  ];
}

/**
 * The comment's Markdown: the marker,
 * the header with the branch and short commit, a table of the Apps this
 * pull request's runs deployed, the unchanged ones under a collapsed
 * `<details>`, each sign-in line the registration's owner adds, and after a
 * merge the Production row.
 */
export function renderPrComment(state: PrCommentState): string {
  const rows = Object.entries(state.apps);
  const shown = rows.filter(([, row]) => row.status !== "unchanged");
  const unchanged = rows.filter(([, row]) => row.status === "unchanged");
  const parts: string[][] = [[markerOf(state), `**azine Previews** · branch \`${cell(state.branch)}\` · commit \`${cell(state.commit.slice(0, 7))}\``]];

  if (shown.length > 0) parts.push(table(shown));

  if (unchanged.length > 0) parts.push([`<details><summary>${unchanged.length} unchanged App${unchanged.length === 1 ? "" : "s"}</summary>`, "", ...table(unchanged), "</details>"]);

  for (const { registration, clientId, line, command } of state.signIn) {
    if (registration === undefined || clientId === undefined || command === undefined) {
      parts.push(["⚠️ Sign-in on this Preview needs one line on its app registration:", "", "```text", line, "```", "", "The same deploy on a computer shows the registration, and the command its owner can run."]);

      continue;
    }

    parts.push([
      `⚠️ Sign-in on this Preview needs one line on the app registration ${cell(registration)} (client \`${cell(clientId)}\`):`,
      "",
      "```text",
      line,
      "```",
      "",
      `Its owner can run: \`${cell(command)}\``,
    ]);
  }

  const { production } = state;

  if (production !== null) {
    const status = production.status === "live" ? `✅ live${production.url === null ? "" : ` at ${production.url}`}` : `❌ Failed${production.log === null ? "" : ` ([log](${production.log}))`}`;

    parts.push([`**Production** ${status} · ${prCommentTime(production.at)}`]);
  }

  return `${parts.map((part) => part.join("\n")).join("\n\n")}\n`;
}
