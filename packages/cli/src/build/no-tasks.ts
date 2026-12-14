import { readSubscriptionOffer, tasksRefusingOffer } from "@azine/engine";

import { noTasksOf, rememberNoTasks } from "../machine-state.ts";

import type { NoTasks } from "../machine-state.ts";
import type { ArmClient } from "@azine/engine";

// Where a person chooses where the image is built, `In Azure` is greyed
// out when azine knows the subscription runs no ACR Tasks: its offer is
// one that runs none (the engine's list), or Azure
// refused a run there before, which this machine remembers by the
// subscription and the offer it was on then, so an upgraded offer forgets
// it. A build in Azure that runs there forgets it too. Azure offers no
// check before a run (observed 2026-11-18).

/** Why the subscription runs no ACR Tasks: its offer, by name, or a refusal seen before. */
export type TasksRefusal = { seen: "offer"; offer: string } | { seen: "refused" };

/** What a remembered entry says without reading Azure (`azine settings build`); null when it says nothing. */
export function knownRefusal(entry: NoTasks | undefined): TasksRefusal | null {
  if (entry === undefined) return null;

  if (entry.seen === "refused") return { seen: "refused" };

  const offer = tasksRefusingOffer(entry.quotaId);

  return offer === null ? null : { seen: "offer", offer };
}

/** Why, as a sentence's start: `Azure for Students runs no ACR Tasks`, `Azure refused ACR Tasks on this subscription`. */
export function tasksRefusalWhy(refusal: TasksRefusal): string {
  return refusal.seen === "offer" ? `${refusal.offer} runs no ACR Tasks` : "Azure refused ACR Tasks on this subscription";
}

/** The greyed `In Azure` row's reason in the build question. */
export function cantBuildInAzure(refusal: TasksRefusal): string {
  return `${tasksRefusalWhy(refusal)} · ${refusal.seen === "offer" ? "use a pay-as-you-go subscription to build in Azure" : "run azine deploy --remote to try again"}`;
}

/**
 * Whether the subscription runs ACR Tasks, as far as azine knows: its
 * offer read now, squared with what this machine remembers. A refusing
 * offer is remembered; a refusal remembered under another offer than the
 * one read now is forgotten. When the offer can't be read, what this
 * machine remembers stands.
 */
export async function tasksRefusalAt(config: string, arm: ArmClient, subscription: string): Promise<TasksRefusal | null> {
  // Only what greys an answer out: a read that fails says nothing here, and the Plan's own reads report it.
  const [found, remembered] = await Promise.all([readSubscriptionOffer(arm, subscription).catch(() => null), noTasksOf(config, subscription)]);

  if (found === null) return knownRefusal(remembered);

  const quotaId = found.subscriptionPolicies?.quotaId ?? null;
  const offer = tasksRefusingOffer(quotaId);

  if (offer !== null) {
    if (remembered?.seen !== "offer" || remembered.quotaId !== quotaId) await rememberNoTasks(config, subscription, { quotaId, seen: "offer" });

    return { seen: "offer", offer };
  }

  if (remembered === undefined) return null;

  // The offer it was learned under has changed (or no longer refuses): forgotten.
  if (remembered.seen === "offer" || (remembered.quotaId !== null && remembered.quotaId !== quotaId)) {
    await rememberNoTasks(config, subscription, null);

    return null;
  }

  // A refusal whose offer couldn't be read then takes the offer read now.
  if (remembered.quotaId === null && quotaId !== null) await rememberNoTasks(config, subscription, { quotaId, seen: "refused" });

  return { seen: "refused" };
}

/** What a build in Azure learned of the subscription: a run Azure refused (`TasksOperationsNotAllowed`) is remembered with the offer it is on, one that ran forgets any refusal. */
export async function noteTasksAnswer(config: string, arm: ArmClient, subscription: string, answer: "ran" | "refused"): Promise<void> {
  if (answer === "ran") {
    if ((await noTasksOf(config, subscription)) !== undefined) await rememberNoTasks(config, subscription, null);

    return;
  }

  // The refusal is remembered whether or not the offer can be read; a later read gives it its offer.
  const found = await readSubscriptionOffer(arm, subscription).catch(() => null);

  await rememberNoTasks(config, subscription, { quotaId: found?.subscriptionPolicies?.quotaId ?? null, seen: "refused" });
}
