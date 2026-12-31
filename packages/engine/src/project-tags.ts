import { z } from "zod";

import { AzineError } from "./errors.ts";
import { eachStage, valueForBoth, valueForEach } from "./per-stage.ts";
import { branchTag, failedReason, packedOf, packedTag, projectTag } from "./plan.ts";

import type { Plan, PlanItem, Tags } from "./plan.ts";
import type { Stage } from "./stage.ts";

// The tags a person sets on everything azine makes for a Project, as
// azine.json's `tags` holds them: one value for production and Previews, or
// one for each. They are the person's, never what azine finds its resources
// by. Tag names compare without regard to case, values with it (Learn, "Use
// tags to organize your Azure resources", read 2026-12-27).


/** A tag's value: one for production and Previews, or one for each. */
const tagSetting = z.union([z.string(), eachStage]);

/** A Project's own tags, by name. */
export const projectTagsSchema = z.record(z.string(), tagSetting);

export type ProjectTags = z.infer<typeof projectTagsSchema>;

/** A tag's value on each Stage; one left out has none, or keeps what it had. */
export type TagValues = { production?: string; preview?: string };

/** The tags azine finds its resources by: nobody else sets them. */
const azineTags = new Set<string>([projectTag, packedTag, branchTag]);

/** Whether azine sets the tag `name` itself. */
export function isAzineTag(name: string): boolean {
  return azineTags.has(name.toLowerCase());
}

/** Azure's limits on a tag (Learn, "Use tags to organize your Azure resources", "Limitations", read 2026-12-27); a name is held to a storage account's 128 characters, as a Function App brings one. */
const maxTagName = 128;
const maxTagValue = 256;

/** Why `name` can't be a tag's name, or null when it can. */
function tagNameProblem(name: string): string | null {
  if (name === "") return "a tag needs a name";

  if (isAzineTag(name)) return `azine sets the tag ${name} itself`;

  if (name.length > maxTagName) return `a tag's name has at most ${String(maxTagName)} characters`;

  return /[<>%&\\?/]/.test(name) ? String.raw`a tag's name can't have < > % & \ ? /` : null;
}

/** Why `value` can't be a tag's value, or null when it can. */
export function tagValueProblem(value: string): string | null {
  if (value.trim() === "") return "a tag needs a value";

  return value.length > maxTagValue ? `a tag's value has at most ${String(maxTagValue)} characters` : null;
}

/** The tags `flag` gave as `<name>=<value>`, by name; INVALID_ARGUMENTS for one Azure or azine wouldn't take, or a name given twice. */
export function parseTags(given: readonly string[], flag: "--tag" | "--preview-tag" = "--tag"): Tags {
  const tags: Tags = {};

  const refuse = (text: string, why: string) => new AzineError("INVALID_ARGUMENTS", `${flag} ${text}: ${why}`, { hint: `give each tag as ${flag} <name>=<value>, for example ${flag} ${flag === "--tag" ? "costcenter=4711" : "environment=dev"}` });

  for (const text of given) {
    const at = text.indexOf("=");

    if (at === -1) throw refuse(text, "there is no = between the name and the value");

    const name = text.slice(0, at).trim();
    const value = text.slice(at + 1).trim();
    const problem = tagNameProblem(name) ?? tagValueProblem(value) ?? (settingName(tags, name) === undefined ? null : `the tag ${name} is given twice`);

    if (problem !== null) throw refuse(text, problem);

    tags[name] = value;
  }

  return tags;
}

/** The name `tags` spells `name` with, whatever the case; undefined when they don't hold it. */
function settingName(tags: Readonly<ProjectTags>, name: string): string | undefined {
  return Object.keys(tags).find((key) => key.toLowerCase() === name.toLowerCase());
}

/** Whether the Project's tags have `name` as one value for each Stage, rather than one for both. */
export function hasValueEach(tags: ProjectTags, name: string): boolean {
  const key = settingName(tags, name);

  return key !== undefined && eachStage.safeParse(tags[key]).success;
}

/** The value a Project's tags give `name` on the Stage; undefined for none. */
export function tagOn(tags: ProjectTags, name: string, stage: Stage["kind"]): string | undefined {
  const key = settingName(tags, name);
  const setting = key === undefined ? undefined : tags[key];

  return setting === undefined ? undefined : (valueForBoth(setting) ?? valueForEach(setting, stage));
}

/** Every tag a Project's resources on the Stage are made with. */
export function tagsOn(tags: ProjectTags, stage: Stage["kind"]): Tags {
  return Object.fromEntries(
    Object.keys(tags).flatMap((name) => {
      const value = tagOn(tags, name, stage);

      return value === undefined ? [] : [[name, value]];
    }),
  );
}

/** The Project's tags with `name` set to `values`, a Stage without one there keeping its own: one value where both have the same, else one for each. */
export function withTag(tags: ProjectTags, name: string, values: TagValues): ProjectTags {
  const key = settingName(tags, name) ?? name;
  const production = values.production ?? tagOn(tags, name, "production");
  const preview = values.preview ?? tagOn(tags, name, "preview");

  if (production !== undefined && production === preview) return { ...tags, [key]: production };

  return { ...tags, [key]: { ...(production !== undefined && { production }), ...(preview !== undefined && { preview }) } };
}

/** The kinds a production deploy makes for the Previews, which take the Previews' values. */
const previewKinds = new Set<string>(["preview-group", "holder-environment", "env-holder"]);

/** `tags` with the Project's own on the Stage, each once whatever its case. */
export function withProjectTags(tags: Tags, own: ProjectTags | undefined, stage: Stage["kind"]): Tags {
  if (own === undefined) return tags;

  const added = tagsOn(own, stage);

  return { ...Object.fromEntries(Object.entries(tags).filter(([name]) => settingName(added, name) === undefined)), ...added };
}

/** Whether the Plan makes this item anew, with tags. */
function makesTagged(item: PlanItem): item is PlanItem & { tags: Tags } {
  return item.action === "create" && item.tags !== undefined;
}

/**
 * The Stage whose values an item takes: a new one's by its kind, one that is
 * there by its packed tag. Null for one that is there and the deploy leaves
 * alone: someone else's, and production's own on a Preview deploy.
 */
export function valuesFrom(item: PlanItem, stage: Stage["kind"]): Stage["kind"] | null {
  if (item.action === "create") return previewKinds.has(item.kind) ? "preview" : stage;

  if (item.has === undefined || item.action === "delete") return null;

  const made = (packedOf(item.has) ?? "").split(";").includes("s=preview") ? "preview" : "production";

  return stage === "preview" && made === "production" ? null : made;
}

/** The tags of `own` that `has` lacks or has another value for, each under the name `has` spells it with. */
export function tagChanges(has: Tags, own: Tags): Tags {
  return Object.fromEntries(Object.entries(own).flatMap(([name, value]) => (tagOn(has, name, "production") === value ? [] : [[settingName(has, name) ?? name, value]])));
}

/** The reason of an item changed for its tags alone. */
export const ownTagsReason = "tags";

/** An item without its tags write: kept, where that was all there was to change. */
export function withoutRetag(item: PlanItem): PlanItem {
  if (item.retag === undefined) return item;

  const { retag: _retag, ...rest } = item;

  if (item.reason !== ownTagsReason) return rest;

  const { reason: _reason, ...kept } = rest;

  return { ...kept, action: "keep", symbol: "=" };
}

/** One of the Project's resources that is there, with a tags write for each of its own tags it lacks or has another value for. */
function retagged(before: PlanItem, own: Tags): PlanItem {
  const item = withoutRetag(before);
  const retag = tagChanges(item.has ?? {}, own);
  // An item sent whole for another reason carries them too.
  const sent = item.tags === undefined ? item : { ...item, tags: { ...item.tags, ...Object.fromEntries(Object.entries(own).map(([name, value]) => [settingName(item.tags ?? {}, name) ?? name, value])) } };

  if (Object.keys(retag).length === 0) return sent;

  return sent.action === "keep" ? { ...sent, action: "update", symbol: "~", reason: ownTagsReason, retag } : { ...sent, retag };
}

/**
 * The Plan's items with the Project's own tags: each one it creates that
 * takes tags is made with them, and each of the Project's that is there gets
 * those it lacks or has another value for (`retag`). Safe to repeat, with
 * other values too.
 */
export function tagItems(items: readonly PlanItem[], own: ProjectTags | undefined, stage: Stage["kind"]): PlanItem[] {
  return items.map((item) => {
    const from = valuesFrom(item, stage);

    if (from === null || own === undefined) return item;

    return makesTagged(item) ? { ...item, tags: withProjectTags(item.tags, own, from) } : item.has === undefined ? item : retagged(item, tagsOn(own, from));
  });
}

/** The Stage whose values an item is made or changed with. */
export function tagStageOf(item: PlanItem, stage: Stage["kind"]): Stage["kind"] {
  return valuesFrom(item, stage) ?? stage;
}

/** The Plan's own item a refused write was for: the resource itself, or the one it is part of; undefined for one that isn't this Project's to tag. */
export function refusedItem(plan: { items: readonly PlanItem[] }, resource: string): PlanItem | undefined {
  const at = resource.toLowerCase();
  const isGroup = (id: string) => !id.includes("/providers/");

  return plan.items.find((item) => {
    const id = item.id.toLowerCase();

    // A resource isn't part of its group here: the group's tags don't settle it.
    return item.ownership === "owned" && item.tags !== undefined && (at === id || (!isGroup(id) && at.startsWith(`${id}/`)));
  });
}

/**
 * The Plan a deploy goes on with once the tags of a refused resource have
 * values: what it made already stays as it is (`made`, by ID), the rest is
 * made with the Project's tags as they are now. What was there before the
 * deploy stays as the accepted Plan had it, but for the refused resource.
 */
export function goingOn(plan: Plan, own: ProjectTags, refused: string, made: ReadonlySet<string>): Plan {
  const wanted = refusedItem(plan, refused);
  const sentAgain = (item: PlanItem) => !made.has(item.id) && (item === wanted || item.action === "create" || item.reason === failedReason);

  return { ...plan, items: plan.items.flatMap((item) => (sentAgain(item) ? tagItems([item], own, plan.stage.kind) : [item])) };
}

/** What a Plan row says of a tags write: `tag costcenter=4711`, a value corrected as `environment qa → prod`; undefined for none. */
export function retagWords(item: Pick<PlanItem, "has" | "retag">): string | undefined {
  const words = Object.entries(item.retag ?? {}).map(([name, value]) => {
    const was = item.has?.[name];

    return was === undefined ? `${name}=${value}` : `${name} ${was} → ${value}`;
  });

  return words.length === 0 ? undefined : `${words.length === 1 ? "tag" : "tags"} ${words.join(", ")}`;
}

/** The tags the Plan writes on an item that aren't azine's own: those one is created with, or a tags write's; undefined for none. */
export function ownTagsOf(item: PlanItem): Tags | undefined {
  if (item.retag !== undefined) return item.retag;

  if (!makesTagged(item)) return undefined;

  const own = Object.entries(item.tags).filter(([name]) => !isAzineTag(name));

  return own.length === 0 ? undefined : Object.fromEntries(own);
}

/** The tags on what a Plan creates for its Stage, and on what a production deploy creates for the Previews; null for a side it creates nothing with tags for. */
export type CreatedTags = { stage: Tags | null; previews: Tags | null };

/** The Project's own tags on what the Plan creates. */
export function tagsCreated(items: readonly PlanItem[]): CreatedTags {
  const made = items.filter((item) => makesTagged(item));

  const shared = (side: readonly PlanItem[]): Tags | null => {
    const [first] = side;

    return first === undefined ? null : (ownTagsOf(first) ?? {});
  };

  return { stage: shared(made.filter((item) => !previewKinds.has(item.kind))), previews: shared(made.filter((item) => previewKinds.has(item.kind))) };
}
