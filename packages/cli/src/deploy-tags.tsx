// The tags the organisation's rules require, in a deploy: the --tag and --preview-tag flags, the questions for the values still missing with the values they offer, and what an agent gets instead.

import { AzineError, hasValueEach, onlyValue, parseTags, plural, rebuilt, refusedItem, refusedToSettle, tagFlag, tagOn, tagRefusalSchema, tagsToSettle, tagStageOf, tagValueProblem, tagValuesInUse, withTag } from "@azine/engine";
import { tagChoice } from "./deploy-answers.ts";
import { stringValues } from "./flag-values.ts";
import { readState } from "./machine-state.ts";
import { AnswerLine, answerLabelWidth, askQuestions } from "./tui/questions.tsx";

import type { ArmClient, Plan, ProjectTags, RequiredTags, Stage, TagRefusal, TagToSettle, TagValues, ValueInUse } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { DeployNotice } from "./deploy-state.ts";
import type { Cancelled } from "./tui/look.tsx";
import type { NamePrompt, PickRow, Prompt, Question, Settled, Trail, WentBack } from "./tui/questions.tsx";
import type { ReactNode } from "react";

/** A tag a person is asked for, with what the question offers: the values remembered on this machine, and those in use in the subscription, the most used first. */
export type TagToAsk = TagToSettle & { remembered: TagValues; inUse: readonly ValueInUse[] };

/** What a person's answers hold of the tags: those to ask, once the Plan is read, and the values given so far, by name. */
export type TagAnswers = { tagsToAsk?: TagToAsk[]; tags?: Record<string, TagValues> };

/** The Project's tags once the flags are on them, and what to tell of it. */
type DeployTags = { tags: ProjectTags | undefined; notices: DeployNotice[] };

const stageName = { production: "production", preview: "Previews" } as const;

/**
 * The Project's tags for this deploy: azine.json's with the flags',
 * `--tag` for production and Previews, `--preview-tag` for Previews;
 * undefined for none. A notice for each value `--tag` replaces on the Stage
 * this deploy isn't for, where its person may not expect it.
 * INVALID_ARGUMENTS for a flag Azure or azine wouldn't take.
 */
export function deployTags(invocation: Invocation, saved: ProjectTags | undefined, stage: Stage["kind"]): DeployTags {
  const given = parseTags(stringValues(invocation.values, "tag"));
  const forPreviews = parseTags(stringValues(invocation.values, "preview-tag"), "--preview-tag");

  if (Object.keys(given).length === 0 && Object.keys(forPreviews).length === 0) return { tags: saved, notices: [] };

  const forBoth = Object.entries(given).reduce((tags: ProjectTags, [name, value]) => withTag(tags, name, { production: value, preview: value }), saved ?? {});
  const tags = Object.entries(forPreviews).reduce((all: ProjectTags, [name, value]) => withTag(all, name, { preview: value }), forBoth);

  return { tags, notices: Object.keys(given).flatMap((name) => replacedNotice(name, saved ?? {}, tags, stage)) };
}

/** Notice `tag-replaced`: `--tag` gave the Stage this deploy isn't for another value than azine.json had for it. On production's deploy only where the Previews had their own: one value for both changes for both. */
function replacedNotice(tag: string, saved: ProjectTags, tags: ProjectTags, deployed: Stage["kind"]): DeployNotice[] {
  const stage = deployed === "production" ? "preview" : "production";
  const [from, to] = [tagOn(saved, tag, stage), tagOn(tags, tag, stage)];

  if (from === undefined || to === undefined || from === to || (stage === "preview" && !hasValueEach(saved, tag))) return [];

  const each = stage === "preview" ? { production: to, preview: from } : { production: from, preview: to };

  return [
    {
      kind: "tag-replaced",
      message: `--tag ${tag}=${to} is for ${stageName[stage]} too, where azine.json had ${from}. For a value each: ${tagFlag("--tag", tag, each.production)} ${tagFlag("--preview-tag", tag, each.preview)}`,
      tag,
      stage,
      from,
      to,
    },
  ];
}

/** `tags` with these values, by name; undefined for none at all. */
export function withAnswers(tags: ProjectTags | undefined, answers: Record<string, TagValues> | undefined): ProjectTags | undefined {
  if (answers === undefined) return tags;

  return Object.entries(answers).reduce((all: ProjectTags, [name, values]) => withTag(all, name, values), tags ?? {});
}

/** The tags whose values this deploy was given, by a flag or an answer: those azine.json didn't have as they are now. */
export function tagsGiven(tags: ProjectTags | undefined, saved: ProjectTags | undefined): ProjectTags {
  const isNew = (name: string) => (["production", "preview"] as const).some((stage) => tagOn(tags ?? {}, name, stage) !== tagOn(saved ?? {}, name, stage));

  return Object.fromEntries(Object.entries(tags ?? {}).filter(([name]) => isNew(name)));
}

/** What to ask a person of the tags the rules require, each with the values to offer. */
export function tagsToAsk(config: string, arm: ArmClient, subscription: string, required: RequiredTags, tags: ProjectTags | undefined): Promise<TagToAsk[]> {
  return withOffers(config, arm, subscription, tagsToSettle(required, tags ?? {}));
}

/** These tags with the values to offer for each; the subscription's tags are read only when there is a value to choose. */
export async function withOffers(config: string, arm: ArmClient, subscription: string, missing: readonly TagToSettle[]): Promise<TagToAsk[]> {
  if (missing.length === 0) return [];

  const remembered = (await readState(config)).tags ?? {};
  const inUse = missing.some((tag) => onlyOf(tag) === undefined) ? await tagValuesInUse(arm, subscription) : null;

  return missing.map((tag) => {
    const [production, preview] = [tagOn(remembered, tag.name, "production"), tagOn(remembered, tag.name, "preview")];

    return { ...tag, remembered: { ...(production !== undefined && { production }), ...(preview !== undefined && { preview }) }, inUse: inUse?.get(tag.name.toLowerCase()) ?? [] };
  });
}

/** The value nobody needs to choose: the only one the rule allows, where the Project has none it refuses. */
function onlyOf(tag: TagToSettle): string | undefined {
  return tag.value === undefined ? onlyValue(tag) : undefined;
}

/** `value` where the tag needs it: on both Stages, or on the one that lacks it. */
function valuesOf(on: TagToSettle["on"], value: string): TagValues {
  return on === "both" ? { production: value, preview: value } : { [on]: value };
}

/** What a deploy off a terminal goes on with: the Project's tags, with the values nobody needs to choose; CHOICE_REQUIRED naming every other missing tag at once. */
export function tagsWithoutAsking(required: RequiredTags, tags: ProjectTags | undefined): ProjectTags | undefined {
  const settled = tagsToSettle(required, tags ?? {}).reduce((all: ProjectTags | undefined, tag) => {
    const only = onlyOf(tag);

    return only === undefined ? all : withTag(all ?? {}, tag.name, valuesOf(tag.on, only));
  }, tags);

  const missing = tagsToSettle(required, settled ?? {});

  if (missing.length > 0) throw tagsNeeded(missing, settled ?? {});

  return settled;
}

/** The flags that settle a missing tag. `--tag` is for both Stages, so production's value alone comes with the one the Previews have. */
export function flagsFor(tag: Pick<TagToSettle, "name" | "on">, tags: ProjectTags): string {
  if (tag.on === "preview") return tagFlag("--preview-tag", tag.name, "<value>");

  const onPreviews = tag.on === "production" ? tagOn(tags, tag.name, "preview") : undefined;

  return [tagFlag("--tag", tag.name, "<value>"), ...(onPreviews === undefined ? [] : [tagFlag("--preview-tag", tag.name, onPreviews)])].join(" ");
}

/** The refusal in TAG_REQUIRED's details; null for another error. */
export function refusalIn(error: AzineError): TagRefusal | null {
  return error.code === "TAG_REQUIRED" ? (tagRefusalSchema.safeParse(error.details).data ?? null) : null;
}

/** TAG_REQUIRED with the flags that settle its tags on this deploy's Stage, any value the other Stage has kept; another error as it is. */
export function withTagFlags(error: AzineError, plan: Plan, tags: ProjectTags | undefined): AzineError {
  const refusal = refusalIn(error);

  if (refusal === null) return error;

  const item = refusedItem(plan, refusal.resource);
  const stage = item === undefined ? plan.stage.kind : tagStageOf(item, plan.stage.kind);

  const flagged = refusal.tags.map((tag) => {
    const [settle] = refusedToSettle([tag], tags ?? {}, stage);

    return settle === undefined ? tag : { ...tag, flag: flagsFor(settle, tags ?? {}) };
  });

  return rebuilt(error, error.code, error.message, { details: { ...error.details, tags: flagged }, retryable: error.retryable, cause: error });
}

/** CHOICE_REQUIRED for tags a deploy lacks, or `command`, which takes no tag flags: a deploy saves them for it. */
export function tagsNeeded(missing: TagToSettle[], tags: ProjectTags, command?: "azine ci init" | "azine ci update"): AzineError {
  const allowed = missing.flatMap((tag) => (tag.allowed === undefined ? [] : [`${tag.name} is one of ${tag.allowed.join(", ")}`]));
  const flags = missing.map((tag) => flagsFor(tag, tags));
  const again = command === undefined ? "run azine deploy again with a value for each tag" : `run azine deploy ${flags.join(" ")}, then ${command} again`;
  const needs = command === undefined ? `azine deploy needs ${flags.join(", ")}` : `${command} needs a value for ${missing.map((tag) => tag.name).join(", ")}`;

  return new AzineError("CHOICE_REQUIRED", `${needs}: your organisation requires ${missing.length === 1 ? "this tag" : "these tags"}`, {
    ...((allowed.length > 0 || command !== undefined) && { hint: [again, ...allowed].join("; ") }),
    details: {
      missing: missing.map((tag) => ({ choice: tagChoice, name: tag.name, flag: flagsFor(tag, tags), ...(tag.allowed !== undefined && { allowed: tag.allowed }), ...(tag.value !== undefined && { value: tag.value }), dependsOn: [] })),
    },
  });
}

/** `✓ Tag costcenter  4711`. */
function tagLine(name: string, value: string, note?: string): ReactNode {
  const label = `Tag ${name}`;

  // A long name keeps two spaces before its value.
  return <AnswerLine label={label.length > answerLabelWidth - 2 ? `${label}  ` : label} value={value} note={note} />;
}

/** A value a question offers, and why it stands where it does. */
type OfferedValue = { value: string; remembered: boolean; resources: number };

/** The values a question offers: the one remembered, then those in use, then the rule's others; only allowed ones where the rule limits them, and never the one just refused. `taken`: production's, left out of the Previews' question. */
function offered(tag: TagToAsk, allowed: readonly string[] | undefined, stage: "production" | "preview", taken?: string): OfferedValue[] {
  const remembered = tag.remembered[stage];
  const values = new Set([...(remembered === undefined ? [] : [remembered]), ...tag.inUse.map((used) => used.value), ...(allowed ?? [])]);

  return [...values].flatMap((value) =>
    value === taken || value === tag.value || allowed?.includes(value) === false ? [] : [{ value, remembered: value === remembered, resources: tag.inUse.find((used) => used.value === value)?.resources ?? 0 }],
  );
}

/** The question for a value: a list of those to offer, with a row for another one unless the rule limits them; a text where there is none to offer. */
function valuePrompt<T>(title: string, subtitle: string, values: OfferedValue[], limited: boolean, settle: (value: string) => Settled<T>): Prompt<T> {
  const name: NamePrompt<T> = {
    title,
    subtitle,
    enter: "continue",
    keepMessageLine: true,
    check: (value) => {
      const problem = tagValueProblem(value);

      return Promise.resolve({ ok: problem === null, message: problem ?? "" });
    },
    answer: (value) => settle(value.trim()),
  };

  if (values.length === 0) return { name };

  const rows = values.map(({ value, remembered, resources }): PickRow<T> => ({
    key: `=${value}`,
    label: value,
    ...(resources > 0 && { count: `on ${plural(resources, "resource")}` }),
    ...(remembered && { tag: "last used", tagHue: "green" as const }),
    choose: () => settle(value),
  }));

  return { pick: { title, subtitle, rows: limited ? rows : [...rows, { key: "+new", label: "+ Another value", other: true, choose: () => ({ name }) }] } };
}

/**
 * The questions for one tag, in the flow: its value, a list or a text; then,
 * where production and Previews both lack one, whether it is one for both or
 * one for each, and at one for each the Previews'. The one value a rule
 * allows is taken with its line. `saved`: azine.json's tags, to say whether a
 * refused value is from there.
 */
function questionsFor<T extends TagAnswers>(tag: TagToAsk, saved: ProjectTags | undefined, reading: ReactNode): Question<T>[] {
  const { name, value: refused, on } = tag;
  const given = (answers: T): TagValues => answers.tags?.[name] ?? {};
  const settle = (answers: T, values: TagValues, line: ReactNode): Settled<T> => ({ answers: { ...answers, tags: { ...answers.tags, [name]: values } }, line });
  const skipped = (answers: T): Prompt<T> => ({ auto: { answers, line: null } });
  const inFile = refused !== undefined && tagOn(saved ?? {}, name, on === "preview" ? "preview" : "production") === refused;
  const note = on === "both" ? undefined : `on ${stageName[on]}`;
  const why = refused === undefined ? "required by your organisation" : inFile ? `azine.json has "${refused}", which your organisation doesn't allow` : `your organisation doesn't allow "${refused}"`;

  const first: Question<T> = {
    id: `tag:${name}`,
    reading,
    ask(answers) {
      const only = onlyOf(tag);

      if (only !== undefined) return Promise.resolve({ auto: settle(answers, valuesOf(on, only), tagLine(name, only, "the only value your organisation allows")) });

      const values = offered(tag, tag.allowed, on === "preview" ? "preview" : "production");

      return Promise.resolve(valuePrompt(`Value for the tag ${name}${note === undefined ? "" : ` ${note}`}`, why, values, tag.allowed !== undefined, (value) => settle(answers, valuesOf(on, value), tagLine(name, value, note))));
    },
  };

  if (on !== "both") return [first];

  /** Whether the rules leave the Previews another value than production's. */
  const hasOther = (production: string) => tag.onPreviews?.some((value) => value !== production) ?? true;

  const oneOrEach: Question<T> = {
    id: `tag:${name}:one-or-each`,
    reading,
    ask(answers) {
      const { production = "" } = given(answers);

      // The one value a rule allows is no choice; one the rules refuse on Previews can't be for both.
      if (onlyOf(tag) !== undefined || !hasOther(production) || tag.onPreviews?.includes(production) === false) return Promise.resolve(skipped(answers));

      const { remembered } = tag;
      const wereEach = remembered.production === production && remembered.preview !== undefined && remembered.preview !== production;

      return Promise.resolve({
        choose: {
          title: `The tag ${name} on Previews`,
          options: [
            { key: "both", label: "One for both", detail: `${production} on production and Previews`, answer: () => settle(answers, valuesOf("both", production), null) },
            { key: "each", label: "One for each", detail: "another value for Previews", answer: () => settle(answers, { production }, null) },
          ],
          ...(wereEach && { start: "each" }),
        },
      });
    },
  };

  const onPreviews: Question<T> = {
    id: `tag:${name}:previews`,
    reading,
    ask(answers) {
      const { production = "", preview } = given(answers);
      const refusedThere = tag.onPreviews?.includes(production) === false;

      if (preview !== undefined && !refusedThere) return Promise.resolve(skipped(answers));

      const values = offered(tag, tag.onPreviews, "preview", production);

      return Promise.resolve(
        valuePrompt(`Value for the tag ${name} on Previews`, refusedThere ? `your organisation doesn't allow "${production}" there` : `production has ${production}`, values, tag.onPreviews !== undefined, (value) => settle(answers, { production, preview: value }, tagLine(name, value, "on Previews"))),
      );
    },
  };

  return [first, oneOrEach, onPreviews];
}

/** Every missing tag's questions, in the flow. */
export function tagQuestions<T extends TagAnswers>(tags: readonly TagToAsk[], saved: ProjectTags | undefined, reading: ReactNode): Question<T>[] {
  return tags.flatMap((tag) => questionsFor<T>(tag, saved, reading));
}

/** The tag questions on their own; `leave` is what esc at the first of them rejects with. Returns the values by name. */
export async function askTagsAlone(invocation: Invocation, toAsk: readonly TagToAsk[], saved: ProjectTags | undefined, cancelled: Cancelled, trail: Trail<TagAnswers>, leave?: WentBack): Promise<Record<string, TagValues>> {
  const { tags } = await askQuestions<TagAnswers>(invocation.io, {}, tagQuestions(toAsk, saved, ""), cancelled, trail, leave);

  return tags ?? {};
}
