import { plain, redirectRoleName } from "@azine/engine";

import { Cancelled } from "./tui/look.tsx";
import { AnswerLine, choose } from "./tui/questions.tsx";

import type { SignIn, SignInRead } from "@azine/engine";
import type { Io } from "./cli.ts";
import type { Option } from "./tui/choose.tsx";
import type { ReactNode } from "react";

// "Sign-in on Previews", a choice: asked by `ci init` at a terminal for a Project whose Apps use
// a login, when neither `--sign-in` nor azine.json says how Previews sign
// in. The third answer only for a login that can make the grant, naming it.

const title = "Sign-in on Previews";

const labels: Record<SignIn, string> = {
  wildcard: "Add the wildcard line once",
  production: "Production only",
  "per-preview": "Let CI add each Preview's URI",
};

/** The answer as its `✓` row says it, short enough for the history's value column. */
const answeredAs: Record<SignIn, string> = {
  wildcard: "wildcard line",
  production: "production only",
  "per-preview": "CI adds each Preview's URI",
};

/** The question's `✓` row, its label in the history's label column like every other answer. */
function SignInLine({ mode }: { mode: SignIn }) {
  return <AnswerLine label="Preview sign-in" value={answeredAs[mode]} />;
}

/** "web uses a login", "web, admin use a login". */
function usesLogin(apps: string[]): string {
  return `${apps.map((app) => plain(app)).join(", ")} ${apps.length === 1 ? "uses" : "use"} a login`;
}

/**
 * The three answers: the wildcard line (the default), production only, and
 * CI adding each Preview's URI, which names the grant: the P1 role, or
 * OwnedBy and owner with what OwnedBy lets it do besides.
 */
function signInOptions(read: SignInRead, line: string | null, identity: string, withProduction = true): Option<SignIn>[] {
  const registrations = read.registrations.map((entry) => plain(entry.name)).join(", ");
  const wildcard: Option<SignIn> = { value: "wildcard", label: labels.wildcard, detail: line ?? "the Environment's wildcard callback", more: [{ text: `any App on this Environment can receive sign-ins for ${registrations}` }] };
  const production: Option<SignIn> = { value: "production", label: labels.production, detail: "Previews get no redirect URI; you handle their sign-in" };

  const kept = withProduction ? [wildcard, production] : [wildcard];

  if (!read.offer) return kept;

  const grant =
    read.path === "p1-role"
      ? [{ text: `  Entra role "${redirectRoleName}" (redirect URIs only) on ${registrations}` }]
      : [
          { text: `  Graph Application.ReadWrite.OwnedBy, and owner of ${registrations}` },
          { text: "⚠ it can then also read every app registration in the tenant,", hue: "yellow" as const },
          { text: `  create new ones, and add secrets to ${registrations}.`, hue: "yellow" as const },
          { text: "  Anyone who can open a pull request can use this.", hue: "yellow" as const },
        ];

  return [...kept, { value: "per-preview", label: labels["per-preview"], detail: `gives ${plain(identity)}:`, more: grant }];
}

/** The question as it is put: its title, subtitle, answers, and the `✓` line of an answer (a first deploy puts it in its question flow). */
export function signInChoices(read: SignInRead, line: string | null, identity: string, apps: string[], withProduction = true) {
  return { title, subtitle: `(${usesLogin(apps)})`, options: signInOptions(read, line, identity, withProduction), answered: (mode: SignIn): ReactNode => <SignInLine mode={mode} /> };
}

/** Asks how Previews sign in; ctrl+c leaves with nothing changed. */
export async function askSignIn(io: Io, read: SignInRead, line: string | null, identity: string, apps: string[], withProduction = true): Promise<SignIn> {
  const { options, answered, ...put } = signInChoices(read, line, identity, apps, withProduction);

  return choose<SignIn>(io, { ...put, options, start: 0, answered }, new Cancelled("Aborted.", "Nothing was changed."));
}
