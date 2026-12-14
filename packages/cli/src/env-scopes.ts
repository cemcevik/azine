// Env scopes as people give them: `--scope`, the scope flags, and the
// notice of keys gone to Production alone. The scope rules themselves are
// the engine's (`env-scoped.ts`), so the dashboard applies the same ones.

import { AzineError, envScopes, scopeNames, scopeWords } from "@azine/engine";

import { stringValue } from "./flag-values.ts";

import type { EnvPlace, EnvScope } from "@azine/engine";
import type { FlagValues } from "./flag-values.ts";

/** Each scope by the word `--scope` takes for it (the engine's `scopeWords`): `prod` is production. */
const scopesByWord = new Map<string, EnvScope>(envScopes.map((scope) => [scopeWords[scope], scope]));

/** `--scope`'s scopes in the columns' order, or undefined when it isn't given; another value is INVALID_ARGUMENTS. */
export function scopeFlag(values: FlagValues): EnvScope[] | undefined {
  const given = stringValue(values, "scope");

  if (given === undefined) return undefined;

  const words = given.split(",").map((word) => word.trim()).filter((word) => word !== "");
  const unknown = words.find((word) => !scopesByWord.has(word));

  if (unknown !== undefined || words.length === 0) {
    throw new AzineError("INVALID_ARGUMENTS", `--scope ${given} names ${unknown === undefined ? "no scope" : `the scope ${unknown}`}, and the scopes are prod, preview and development`, { hint: "run the same command again with --scope set to a comma list of prod, preview and development" });
  }

  const chosen = new Set(words.map((word) => scopesByWord.get(word)));

  return envScopes.filter((scope) => chosen.has(scope));
}

/** `--preview [branch]` as the place it names: every Preview for the flag alone, a branch's own for a branch, trimmed; undefined without the flag. */
export function previewPlaceOf(values: FlagValues): Extract<EnvPlace, { kind: "preview" | "branch" }> | undefined {
  const preview = stringValue(values, "preview")?.trim();

  if (preview === undefined) return undefined;

  return preview === "" ? { kind: "preview" } : { kind: "branch", branch: preview };
}

/**
 * The scope an env command acts on: `--prod`, `--preview`
 * (all Previews), `--preview <branch>` (that branch's own value) or
 * `--development`; none of them, every place a key applies. Two at once is
 * INVALID_ARGUMENTS.
 */
export function envPlaceOf(values: FlagValues): EnvPlace {
  const preview = previewPlaceOf(values);
  const given = [values.prod === true ? "--prod" : null, preview === undefined ? null : "--preview", values.development === true ? "--development" : null].filter((flag) => flag !== null);

  if (given.length > 1) {
    throw new AzineError("INVALID_ARGUMENTS", `${given.join(" and ")} name different scopes, and an env command acts on one; nothing was read or written`, { hint: "run the same command once per scope, with one of --prod, --preview [branch] and --development, or with none for every scope the key has" });
  }

  if (values.prod === true) return { kind: "production" };

  if (values.development === true) return { kind: "development" };

  return preview ?? { kind: "all" };
}

/** Notice `env-scope-default`: its message and the keys it names. */
export type ScopeDefaultNotice = { kind: "env-scope-default"; message: string; keys: { name: string }[] };

/** The notice of keys gone to Production alone, as no terminal could ask (notice `env-scope-default`): `--scope` as the App's keys take it, a job's `prod,development`. */
export function scopeDefaultNotice(keys: readonly string[], why: "no-terminal" | "yes" = "no-terminal", columns: readonly EnvScope[] = envScopes): ScopeDefaultNotice {
  const words = columns.map((scope) => scopeWords[scope]);

  return {
    kind: "env-scope-default",
    message: `${keys.length === 1 ? "1 key applies" : `${keys.length} keys apply`} to Production only: ${why === "yes" ? "--yes asks nothing" : "no terminal to ask"}. --scope ${words.join(",")} sets where they apply.`,
    keys: keys.map((name) => ({ name })),
  };
}

/**
 * The notice of keys gone to Production alone at a terminal because the
 * env holder is out of reach (notice `env-scope-default`): not there, as
 * env commands never make it, or not readable by this login (`denied`), so
 * the grid had nothing else to offer. `held` are the scopes left out,
 * Preview while Previews are on and Development.
 */
export function noHolderNotice(keys: readonly string[], held: readonly EnvScope[], why: "missing" | "denied" = "missing"): ScopeDefaultNotice {
  const names = held.map((scope) => scopeNames[scope]).join(" and ");
  const reason = why === "denied" ? `${names} values go on the env holder, which this login can't read.` : `${names} values need the env holder, which isn't there yet. azine deploy --preview makes it.`;

  return {
    kind: "env-scope-default",
    message: `${keys.length === 1 ? "1 key applies" : `${keys.length} keys apply`} to Production only: ${reason}`,
    keys: keys.map((name) => ({ name })),
  };
}

