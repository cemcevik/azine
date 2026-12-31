import { z } from "zod";

import { lowercaseNamePattern, maxAppName, nameRules } from "./names.ts";
import { perStage, valueForBoth, valueForEach } from "./per-stage.ts";

// The naming conventions: how each kind of resource azine makes is named,
// as text with placeholders (`vnet-{name}`). azine's own are here; a person
// sets others on their machine, and a new Project's azine.json keeps those
// that differ, so everyone on it gets the same names. `resource-names.ts`
// works the names out from them.

/** The kinds a convention names, as `azine.json`'s `names` and `azine defaults` call them, in the order they are listed. */
export const namingKinds = [
  "resourceGroup",
  "environment",
  "registry",
  "logAnalytics",
  "vnet",
  "containerApp",
  "job",
  "functionApp",
  "functionPlan",
  "storageAccount",
  "identity",
  "previewIdentity",
  "ciIdentity",
  "envHolder",
  "appRegistration",
  "limitedAppRegistration",
] as const;

export type NamingKind = (typeof namingKinds)[number];

type StageKind = "production" | "preview";

/** What a kind takes, and azine's own conventions for it. */
type KindRules = {
  /** Named after an App (`{name}` is the App's name), else after the Project. */
  ofApp: boolean;
  /** azine's own convention; null where there is no such resource: Previews use production's, or production has none. */
  production: string | null;
  preview: string | null;
  /** What one convention for both gets at its end on Previews: each Preview's own resource takes its branch, one that all Previews share a word. */
  onPreviews: string;
  min: number;
  max: number;
  pattern: RegExp;
  /** The rule as a person reads it. */
  rule: string;
  /** Whether its names take hyphens; without, a value filled in loses its own. */
  hyphens: boolean;
};

const lowercaseRule = `2–${maxAppName} lowercase letters, digits and single hyphens, starting with a letter and ending with a letter or digit`;

/** A Container App's, a job's and the env holder's names: Azure's rule for them, at most the length `azine.json` keeps. */
const appRules = { min: 2, max: maxAppName, pattern: new RegExp(lowercaseNamePattern), rule: lowercaseRule, hyphens: true };

const identityRules = { min: 3, max: 128, pattern: /^[A-Za-z0-9][\w-]*$/, rule: "3–128 letters, digits, hyphens and underscores, starting with a letter or digit", hyphens: true };

// Azure doesn't limit an app registration's characters: a plain set, so the name reads the same in every tool that shows it.
const registrationRules = { min: 1, max: 120, pattern: /^\w[\w .()-]*$/, rule: "up to 120 letters, digits, spaces and - _ . ( ), starting with a letter, digit or underscore", hyphens: true };

const branchEnding = "-{branch}";
const previewEnding = "-preview";
const previewsEnding = "-previews";

// azine's own conventions, with Microsoft's abbreviations (Learn,
// "Abbreviation recommendations for Azure resources", read 2026-12-27). They
// are part of azine.json's format 2: a Project doesn't save them, so
// changing one needs a new format.
//
// Lengths and characters: Learn, "Naming rules and restrictions for Azure
// resources", read 2026-12-27; an App's own resource keeps to `maxAppName`,
// as azine.json does.
export const kindRules: Record<NamingKind, KindRules> = {
  resourceGroup: { ofApp: false, production: "rg-{name}", preview: "rg-{name}-preview", onPreviews: previewEnding, min: 1, max: 90, pattern: new RegExp(nameRules["resource-group"].pattern), rule: nameRules["resource-group"].description, hyphens: true },
  environment: { ofApp: false, production: "cae-{name}", preview: null, onPreviews: "", min: 2, max: 60, pattern: new RegExp(nameRules.environment.pattern), rule: nameRules.environment.description, hyphens: true },
  registry: { ofApp: false, production: "cr{name}", preview: null, onPreviews: "", min: 5, max: 50, pattern: /^[a-z0-9]+$/, rule: "5–50 lowercase letters and digits", hyphens: false },
  logAnalytics: { ofApp: false, production: "log-{name}", preview: null, onPreviews: "", min: 4, max: 63, pattern: /^[A-Za-z0-9][A-Za-z0-9-]*[A-Za-z0-9]$/, rule: "4–63 letters, digits and hyphens, starting and ending with a letter or digit", hyphens: true },
  vnet: { ofApp: false, production: "vnet-{name}", preview: null, onPreviews: "", min: 2, max: 64, pattern: /^[A-Za-z0-9][\w.-]*\w$/, rule: "2–64 letters, digits, hyphens, underscores and periods, starting with a letter or digit and ending with a letter, digit or underscore", hyphens: true },
  containerApp: { ofApp: true, production: "{name}", preview: "{name}-{branch}", onPreviews: branchEnding, ...appRules },
  job: { ofApp: true, production: "caj-{name}", preview: null, onPreviews: "", ...appRules },
  // Lowercase, as its name is also its host's.
  functionApp: { ofApp: true, production: "{name}", preview: "{name}-{branch}", onPreviews: branchEnding, ...appRules, pattern: /^[a-z0-9][a-z0-9-]*[a-z0-9]$/, rule: `2–${maxAppName} lowercase letters, digits and hyphens, starting and ending with a letter or digit` },
  functionPlan: { ofApp: true, production: "asp-{name}", preview: "asp-{name}-{branch}", onPreviews: branchEnding, min: 1, max: 60, pattern: /^[A-Za-z0-9-]+$/, rule: "up to 60 letters, digits and hyphens", hyphens: true },
  storageAccount: { ofApp: true, production: "st{name}", preview: "st{name}{branch}", onPreviews: "{branch}", min: 3, max: 24, pattern: /^[a-z0-9]+$/, rule: "3–24 lowercase letters and digits", hyphens: false },
  identity: { ofApp: true, production: "id-{name}", preview: "id-{name}-{branch}", onPreviews: branchEnding, ...identityRules },
  previewIdentity: { ofApp: false, production: null, preview: "id-{name}-preview", onPreviews: "", ...identityRules },
  ciIdentity: { ofApp: false, production: "id-{name}-ci", preview: "id-{name}-ci-preview", onPreviews: previewEnding, ...identityRules },
  envHolder: { ofApp: false, production: null, preview: "azine-env-{name}", onPreviews: "", ...appRules },
  appRegistration: { ofApp: false, production: "azine-{name}", preview: "azine-{name}-previews", onPreviews: previewsEnding, ...registrationRules },
  limitedAppRegistration: { ofApp: true, production: "azine-{project}-{name}", preview: "azine-{project}-{name}-previews", onPreviews: previewsEnding, ...registrationRules },
};

/** Whether a kind has a name for production and another for Previews, so its convention can be one for each. */
export function namedForEach(kind: NamingKind): boolean {
  return kindRules[kind].production !== null && kindRules[kind].preview !== null;
}

const sharedWithProduction = { cell: "shared with production", reason: "Previews share production's" };

/** Why a kind has a name on one Stage alone: in a table's cell for the other Stage, and as a reason within a sentence. */
export const oneStageOnly: Partial<Record<NamingKind, { cell: string; reason: string }>> = {
  environment: sharedWithProduction,
  registry: sharedWithProduction,
  logAnalytics: sharedWithProduction,
  vnet: sharedWithProduction,
  job: { cell: "no jobs in Previews", reason: "there are no jobs in Previews" },
  previewIdentity: { cell: "Previews only", reason: "it is for Previews only" },
  // It keeps the values of Previews and of local development; production's stay on its Apps.
  envHolder: { cell: "none in production", reason: "there is none in production" },
};

/** Whether each Preview has one of its own of this kind, so its convention needs `{branch}`. */
function ofEachPreview(kind: NamingKind): boolean {
  return kindRules[kind].onPreviews.includes("{branch}");
}

/** One kind's convention: a text for production and Previews, or one for each. */
const convention = perStage(z.string().min(1));

export type NamingConvention = z.infer<typeof convention>;

/** Conventions by kind; a kind that isn't there has azine's own. */
export type NamingConventions = Partial<Record<NamingKind, NamingConvention>>;

const byKind = z.partialRecord(z.enum(namingKinds), convention);

/** Conventions as this machine keeps them: each entry checked alone, so one azine can't use leaves the others read. */
export const machineConventionsSchema = byKind.superRefine((given, context) => {
  for (const [kind, problem] of eachProblem(given)) context.addIssue({ code: "custom", path: [kind], message: unusable(problem) });
});

/** `azine.json`'s `names`: conventions azine can use, each and together. */
export const namingConventionsSchema = byKind.superRefine((given, context) => {
  const problem = conventionsProblem(given);

  if (problem !== null) context.addIssue({ code: "custom", path: [problem.kind], message: unusable(problem.problem) });
});

const unusable = (problem: string) => `isn't a naming convention azine can use: ${problem}`;

/** The placeholders of a production convention; a Preview's takes `{branch}` too. */
const placeholders = ["name", "project", "region", "hash"] as const;

/** What the placeholders stand for. `branch`: a Preview's slug and hash. */
export type NameValues = { name: string; project: string; region: string; hash: string; branch?: string };

/** The convention that holds for a kind on a Stage: the one given, else azine's own; null where the kind has no name there. */
export function conventionFor(given: NamingConventions | undefined, kind: NamingKind, stage: StageKind): string | null {
  const rules = kindRules[kind];
  const own = rules[stage];
  const set = given?.[kind];

  if (own === null || set === undefined) return own;

  const both = valueForBoth(set);

  if (both === undefined) return valueForEach(set, stage) ?? own;

  // One for both: a Preview's own resource adds its branch, what the Previews share its word, so neither has production's name.
  return stage === "preview" && rules.production !== null ? `${both}${rules.onPreviews}` : both;
}

/** `value` as a kind takes it: lowercase letters and digits, and hyphens where the kind takes them. */
export function kept(value: string, hyphens: boolean): string {
  return value.toLowerCase().replaceAll(hyphens ? /[^a-z0-9-]/g : /[^a-z0-9]/g, "");
}

/** `text` cut to `length`, without a hyphen left at its end. */
export function cut(text: string, length: number): string {
  return text.slice(0, length).replace(/-+$/, "");
}

/** A convention with its placeholders filled in; a value left empty takes one of the hyphens beside it along. */
export function filled(text: string, values: NameValues): string {
  const all: Record<string, string | undefined> = values;
  const name = text.replaceAll(/\{([a-z]+)\}/g, (whole, key: string) => all[key] ?? whole);

  return text.includes("--") ? name : name.replaceAll(/-{2,}/g, "-");
}

/** Whether a convention has a placeholder. */
export function holds(text: string | null, placeholder: "hash" | "region" | "name" | "project" | "branch"): boolean {
  return text?.includes(`{${placeholder}}`) === true;
}

/** The least of each value kept when a name is too long, in the order they are cut: the App's or Project's name first. */
const cutOrder = [["name", 4], ["project", 2], ["region", 2], ["name", 2]] as const;

/** `values` with `over` characters fewer once filled into `text`: the name cut first, then the Project's, then the region. */
export function shortened(text: string, values: NameValues, over: number): NameValues {
  const shorter = { ...values };
  let left = over;

  for (const [key, least] of cutOrder) {
    if (left <= 0 || !holds(text, key)) continue;

    const before = shorter[key];

    shorter[key] = cut(before, Math.max(least, before.length - left));
    left -= before.length - shorter[key].length;
  }

  return shorter;
}

/** How many characters of its own a name cut short gets: a hash, and the hyphen before it. */
const cutMark = (kind: NamingKind, stage: StageKind) => (stage === "preview" && ofEachPreview(kind) ? 4 : 8) + (kindRules[kind].hyphens ? 1 : 0);

/** Values a convention is tried with. A hash and a branch may start with a digit. */
const tried: NameValues = { name: "shop", project: "shop", region: "westeurope", hash: "1a2b3c4d" };
const triedBranch = "1-fix-9f8e";

/** Whether `{name}` in a kind's convention is the App's name, not the Project's. */
export function namedAfterApp(kind: NamingKind): boolean {
  return kindRules[kind].ofApp;
}

/** The placeholders a kind's convention takes on a Stage, without their braces. */
export function placeholdersOf(kind: NamingKind, stage: StageKind): readonly string[] {
  // A registration's name needn't be unique, so it has no hash.
  const registration = kindRules[kind].pattern === registrationRules.pattern;

  return [...placeholders.filter((name) => name !== "hash" || !registration), ...(stage === "preview" && ofEachPreview(kind) ? ["branch"] : [])];
}

/** Why a text can't be the kind's convention on a Stage, or null: what a person who types one is told. */
function stageProblem(kind: NamingKind, stage: StageKind, text: string): string | null {
  const { ofApp, max, pattern, rule, hyphens } = kindRules[kind];
  const branched = stage === "preview" && ofEachPreview(kind);
  const registration = pattern === registrationRules.pattern;
  const known = placeholdersOf(kind, stage);
  const used = [...text.matchAll(/\{([^{}]*)\}/g)].map((match) => match[1] ?? "");
  const listed = known.map((name) => `{${name}}`).join(", ");

  if (text.trim() === "") return `it needs a text, such as ${kindRules[kind][stage] ?? "{name}"}`;

  if (text.includes("$")) return "placeholders have no $: write {name}";

  if (used.includes("branch") && !branched) return stage === "production" ? "{branch} is for Previews: it goes in a convention of their own" : "{branch} doesn't belong here, as all Previews share this one";

  const unknown = used.find((name) => !known.includes(name));

  if (unknown !== undefined) return `{${unknown}} isn't a placeholder here: use ${listed}`;

  const twice = used.find((name, index) => used.indexOf(name) !== index);

  if (twice !== undefined) return `{${twice}} can be there once only`;

  if (branched && !used.includes("branch")) return "it needs {branch}, so that two Previews never get the same name";

  if (ofApp && !registration && !used.includes("name") && !used.includes("hash")) return "it needs {name} or {hash}, so that two Apps never get the same name";

  if (ofApp && registration && !used.includes("name")) return "it needs {name}, so that each App's can be told apart";

  if (!["name", "project", "hash"].some((name) => used.includes(name))) return `it needs {name}${registration ? "" : " or {hash}"}, so that two Projects never get the same name`;

  const example = filled(text, { ...tried, branch: hyphens ? triedBranch : kept(triedBranch, false) });

  // One too short gets the hash at its end, so only the characters are looked at here.
  if (!pattern.test(example)) return `${example} isn't a name Azure takes: ${rule}`;

  const least = filled(text, { name: "ab", project: "ab", region: "ab", hash: tried.hash, branch: "9f8e" }).length + (registration || used.includes("hash") ? 0 : cutMark(kind, stage));

  return least > max ? `it leaves no room for the name: at most ${max} characters, and a long name also gets a hash` : null;
}

/** Why one kind can't have this convention, or null. */
export function conventionProblem(kind: NamingKind, given: NamingConvention): string | null {
  const both = valueForBoth(given);

  const only = oneStageOnly[kind];

  if (both === undefined && only !== undefined) return `it is one text, as ${only.reason}`;

  for (const stage of ["production", "preview"] as const) {
    const text = conventionFor({ [kind]: given }, kind, stage);
    const problem = text === null ? null : stageProblem(kind, stage, text);

    if (problem !== null) return stage === "preview" && both !== undefined && namedForEach(kind) ? `as ${text ?? ""} on Previews, ${problem}` : problem;
  }

  return null;
}

function eachProblem(given: NamingConventions): [NamingKind, string][] {
  return namingKinds.flatMap((kind): [NamingKind, string][] => {
    const set = given[kind];
    const problem = set === undefined ? null : conventionProblem(kind, set);

    return problem === null ? [] : [[kind, problem]];
  });
}

/** The names that must differ whatever the Project, as two resources of one type have them: the two groups, and the Project's identities. */
const apart: readonly (readonly [NamingKind, StageKind])[][] = [
  [["resourceGroup", "production"], ["resourceGroup", "preview"]],
  [["ciIdentity", "production"], ["ciIdentity", "preview"], ["previewIdentity", "preview"]],
];

/** The first problem of conventions that hold together, with the kind it is in; null when azine can use them all. `called`: how the problem names a kind, by its key unless said. */
export function conventionsProblem(given: NamingConventions, called: (kind: NamingKind) => string = (kind) => kind): { kind: NamingKind; problem: string } | null {
  const [first] = eachProblem(given);

  if (first !== undefined) return { kind: first[0], problem: first[1] };

  const words = (kind: NamingKind, stage: StageKind) => (namedForEach(kind) ? `${called(kind)} for ${stage === "production" ? "production" : "Previews"}` : called(kind));

  for (const names of apart) {
    const seen = new Map<string, readonly [NamingKind, StageKind]>();

    for (const [kind, stage] of names) {
      const name = filled(conventionFor(given, kind, stage) ?? "", tried).toLowerCase();
      const other = seen.get(name);

      if (other !== undefined) {
        // The one that was set, where the other is azine's own.
        const [at] = given[kind] === undefined ? other : [kind];

        return { kind: at, problem: `${words(...other)} and ${words(kind, stage)} would have the same name, ${name}` };
      }

      seen.set(name, [kind, stage]);
    }
  }

  return null;
}

/** `given` with a kind's convention set (undefined: azine's own again), in the kinds' order. One that names nothing otherwise than azine's own is left out. */
export function withConvention(given: NamingConventions, kind: NamingKind, set: NamingConvention | undefined): NamingConventions {
  return withConventions({ ...given, [kind]: set });
}

/** A kind's two conventions as one: a text for both where the Previews' is what that gives them, else one for each. */
function together(kind: NamingKind, production: string, preview: string): NamingConvention {
  return preview === `${production}${kindRules[kind].onPreviews}` ? production : { production, preview };
}

/** Whether a kind's Previews are named by production's convention with its ending added, so they change with it; false for a kind without one for each. */
export function previewsFollow(given: NamingConventions, kind: NamingKind): boolean {
  const [production, preview] = [conventionFor(given, kind, "production"), conventionFor(given, kind, "preview")];

  return production !== null && preview !== null && together(kind, production, preview) === production;
}

/**
 * `given` with a kind's convention on one Stage set to `text`; undefined:
 * azine's own again on production, production's on Previews. Previews that
 * follow production's go on doing so; a convention of their own stays.
 */
export function withStageConvention(given: NamingConventions, kind: NamingKind, stage: StageKind, text: string | undefined): NamingConventions {
  const [production, preview] = [conventionFor(given, kind, "production"), conventionFor(given, kind, "preview")];

  if (production === null || preview === null) return withConvention(given, kind, text);

  if (stage === "preview") return withConvention(given, kind, text === undefined ? production : together(kind, production, text));

  const set = text ?? kindRules[kind].production ?? "";

  return withConvention(given, kind, previewsFollow(given, kind) ? set : together(kind, set, preview));
}

/** Every kind's convention, azine's own among them, in the kinds' order: what a new Project's `azine.json` saves, so the file says by itself how the Project is named. */
export function everyConvention(given: NamingConventions): NamingConventions {
  return Object.fromEntries(
    namingKinds.map((kind) => {
      const [production, preview] = [conventionFor(given, kind, "production"), conventionFor(given, kind, "preview")];

      return [kind, production === null || preview === null ? (production ?? preview ?? "") : together(kind, production, preview)];
    }),
  );
}

/** `given` in the kinds' order, without those that name nothing otherwise than azine's own. */
export function withConventions(given: NamingConventions): NamingConventions {
  return Object.fromEntries(namingKinds.flatMap((kind) => (differs(given, kind) ? [[kind, given[kind]]] : [])));
}

/** Whether a kind is named otherwise than by azine's own conventions. */
function differs(given: NamingConventions, kind: NamingKind): boolean {
  return (["production", "preview"] as const).some((stage) => conventionFor(given, kind, stage) !== kindRules[kind][stage]);
}

/** A kind's convention on a Stage, and a name it gives. */
export type ConventionSaid = { convention: string; example: string };

/** One kind as `azine defaults` lists it: its conventions (null where it has no name of its own), and whether they differ from azine's own. */
export type ConventionRow = { kind: NamingKind; production: ConventionSaid | null; preview: ConventionSaid | null; changed: boolean };

/** What the examples are made for. */
export const exampleOf = { project: "shop", app: "web", region: "westeurope", branch: "fix-cart" } as const;

/** How `given` names each kind, azine's own conventions among them, with an example of each. */
export function conventionRows(given: NamingConventions): ConventionRow[] {
  return namingKinds.map((kind) => {
    const { ofApp, hyphens } = kindRules[kind];

    const said = (stage: StageKind): ConventionSaid | null => {
      const text = conventionFor(given, kind, stage);

      if (text === null) return null;

      return { convention: text, example: filled(text, { name: ofApp ? exampleOf.app : exampleOf.project, project: exampleOf.project, region: exampleOf.region, hash: "3fa91c02", branch: kept(`${exampleOf.branch}-1a2b`, hyphens) }) };
    };

    return { kind, production: said("production"), preview: said("preview"), changed: differs(given, kind) };
  });
}
