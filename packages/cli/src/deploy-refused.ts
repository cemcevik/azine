// A deploy or a CI setup Azure refused over a tag azine didn't know of: what a person is asked before it goes on from the refused step.

import { ArmClient, goingOn, onlyValue, plain, refusedItem, refusedToSettle, tagOn, tagRefusalSchema, tagStageOf } from "@azine/engine";
import { z } from "zod";

import { armDeps } from "./deps.ts";
import { homeRelative } from "./deploy-log.ts";
import { askTagsAlone, refusalIn, tagsGiven, withAnswers, withOffers } from "./deploy-tags.tsx";
import { readLink, writeLink } from "./link.ts";
import { rememberTags } from "./machine-state.ts";
import { cancelledRun } from "./run-in-driver.ts";
import { newTrail } from "./tui/questions.tsx";

import type { AzineError, InfrastructureChoices, Link, Plan, PlanItem, ProjectTags, Stage, TagValues } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { Login } from "./login/logins.ts";
import type { LinkNotice } from "./link-notices.ts";
import type { Cancelled } from "./tui/look.tsx";

/** What a deploy runs with that a refusal's answer changes: the Plan, the choices with the Project's tags, and what the runs before this one made, by ID. */
export type Going = { plan: Plan; choices: InfrastructureChoices; made: string[] };

/** What a deploy goes on with after a refused tag's answer, and what saving the answer has to say. */
export type GoesOn = { going: Going; toCommit: string[]; notices: LinkNotice[] };

/** What a refused write was sent from: the Project's resources on the `stage`, and its tags. */
export type RefusedFrom = { items: readonly PlanItem[]; stage: Stage["kind"]; tags: ProjectTags | undefined; subscription: string };

/** What a deploy's refused write was sent from. */
const fromDeploy = ({ plan, choices }: Going): RefusedFrom => ({ items: plan.items, stage: plan.stage.kind, tags: choices.tags, subscription: choices.subscription });

/** Azure's refusals over tags in one run at a terminal: a value Azure refuses too is asked again, as often as it takes. */
export class RefusedTags {
  readonly #invocation: Invocation;
  readonly #login: Login;
  /** The tags settled so far, each with the resource it was refused on: refused there again, one is always asked. */
  readonly #settled = new Set<string>();
  /** The Project's tags before the first refusal: a value from there is azine.json's, any other was typed just now. */
  #before: { tags: ProjectTags | undefined } | null = null;

  constructor(invocation: Invocation, login: Login) {
    this.#invocation = invocation;
    this.#login = login;
  }

  /** Whether the deploy can go on after `error`. */
  settles(error: AzineError, going: Going): boolean {
    return this.asks(error, fromDeploy(going));
  }

  /** Whether a person can be asked about `error`: a refusal over tags alone, of a resource of this Project's, that another value can settle. */
  asks(error: AzineError, from: RefusedFrom): boolean {
    const refusal = refusalIn(error);
    const item = refusal === null ? undefined : refusedItem(from, refusal.resource);

    if (!this.#invocation.interactive || refusal === null || item === undefined) return false;

    const stage = tagStageOf(item, from.stage);

    // The one value Azure says it allows was sent and refused all the same: no answer is left to give.
    return !refusal.tags.some((tag) => this.#settledBefore(refusal.resource, tag.name) && onlyValue(tag) !== undefined && onlyValue(tag) === tagOn(from.tags ?? {}, tag.name, stage));
  }

  #settledBefore(resource: string, tag: string): boolean {
    return this.#settled.has(keyOf(resource, tag));
  }

  /**
   * Asks for the refused tags' values, saves them in azine.json and on this
   * machine, and returns what the deploy goes on with. `made`: what is made
   * by now. Ctrl+c leaves what was made, as a cancelled deploy does.
   */
  async settle(error: AzineError, going: Going, folder: { root: string; link: Link }, made: ReadonlySet<string>): Promise<GoesOn> {
    const { io } = this.#invocation;
    const { plan, choices } = going;
    const log = z.object({ log: z.string() }).safeParse(error.details).data?.log ?? "";
    const answers = await this.ask(error, fromDeploy(going), cancelledRun("deploy", homeRelative(log, io.env)));
    const tags = withAnswers(choices.tags, answers) ?? {};

    // Read again: the deploy ran for a while, and the file is the person's.
    const link = (await readLink(folder.root, io)) ?? folder.link;

    const { toCommit, notices } = await writeLink(folder.root, withTagsSaved(link, tags), io);
    await rememberTags(io.configFolder, tagsGiven(tags, choices.tags));

    const { resource } = tagRefusalSchema.parse(error.details);
    const refused = refusedItem(plan, resource)?.id ?? resource;

    // A write of the refused resource's tags alone is done again, with the values as they are now.
    return { going: { plan: goingOn(plan, tags, resource, made), choices: { ...choices, tags }, made: [...made].filter((id) => id !== `${refused}#tags`) }, toCommit, notices };
  }

  /** Says what Azure refused, and asks for the tags' values: the answers by name, none where each has a usable value by now. Ctrl+c rejects with `cancelled`. */
  async ask(error: AzineError, from: RefusedFrom, cancelled: Cancelled): Promise<Record<string, TagValues>> {
    const { io, cloud } = this.#invocation;
    const refusal = refusalIn(error);
    const item = refusal === null ? undefined : refusedItem(from, refusal.resource);

    if (refusal === null || item === undefined) throw error;

    const before = from.tags;
    const stage = tagStageOf(item, from.stage);

    this.#before ??= { tags: before };

    // Refused again on this resource: the value it was sent with is the one refused, whatever Azure names.
    const refused = refusal.tags.map((tag) => {
      const sent = this.#settledBefore(refusal.resource, tag.name) ? tagOn(before ?? {}, tag.name, stage) : undefined;

      return sent === undefined ? tag : { ...tag, value: sent };
    });

    for (const tag of refusal.tags) this.#settled.add(keyOf(refusal.resource, tag.name));

    io.stdout(`  ! ${plain(error.message)}\n\n`);

    const missing = refusedToSettle(refused, before ?? {}, stage);
    const arm = new ArmClient(armDeps(this.#invocation, this.#login.credential), cloud);
    const toAsk = await withOffers(io.configFolder, arm, from.subscription, missing);

    return toAsk.length === 0 ? {} : askTagsAlone(this.#invocation, toAsk, this.#before.tags, cancelled, newTrail());
  }
}

const keyOf = (resource: string, tag: string) => `${resource} ${tag}`.toLowerCase();

/** azine.json with the Project's tags: after the Project's name where it had none. */
export function withTagsSaved(link: Link, tags: ProjectTags): Link {
  if (link.tags !== undefined) return { ...link, tags };

  const { formatVersion, projectId, name, ...rest } = link;

  return { formatVersion, projectId, name, tags, ...rest };
}
