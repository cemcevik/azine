import { AskedOnce, QuestionsBefore } from "./tui/question-groups.ts";

import type { AppsKept } from "./apps-question.tsx";
import type { RailpackCommands } from "./build/detect.ts";
import type { Io } from "./cli.ts";
import type { InFlow } from "./deploy-show-plan.ts";
import type { withLocalDetails } from "./local-details.tsx";
import type { Login } from "./login/logins.ts";
import type { LaterAppsAnswer, MoveAnswers } from "./later-deploy-screens.tsx";
import type { TargetName } from "@azine/engine";

// What a deploy asks before it works out its Plan: each question on its own,
// with reads of the folder and of Azure between them. Going back to one runs
// the deploy again from its start, with the answers before it standing.

/** One kind of question asked for several Apps or folders, by its name or path. */
class AskedEach<T, A = never> {
  private readonly each = new Map<string, AskedOnce<T, A>>();

  of(name: string): AskedOnce<T, A> {
    const asked = this.each.get(name) ?? new AskedOnce<T, A>();

    this.each.set(name, asked);

    return asked;
  }
}

/** A deploy's questions before its Plan stage, with what outlives going back to one of them. */
export class EarlyQuestions {
  readonly turns: QuestionsBefore;
  readonly stage = new AskedOnce<"preview" | "production">();
  readonly ciPin = new AskedOnce<boolean>();
  readonly apps = new AskedOnce<LaterAppsAnswer>();
  readonly folders = new AskedEach<"add" | "later">();
  readonly packages = new AskedEach<RailpackCommands, RailpackCommands>();
  readonly routes = new AskedEach<"keep" | "switch">();
  readonly moves = new AskedEach<string | null, MoveAnswers>();
  readonly lockfiles = new AskedEach<TargetName>();
  /** The login of each subscription, and an older local file's completion: found once, with what they had to say. */
  readonly logins = new AskedEach<Login>();
  readonly localDetails = new AskedOnce<Awaited<ReturnType<typeof withLocalDetails>>>();
  /** The questions of the Plan stage as last left: asked anew, each starts on what it was answered with. */
  later: InFlow | null = null;
  /** What a first deploy's Apps question was left with. */
  readonly appsKept: AppsKept = { ticked: null, changes: {}, at: 0 };

  /** `before`: whether something asked before the deploy is gone back to by a `WentBack`. */
  constructor(io: Io, before: boolean) {
    this.turns = new QuestionsBefore(io, before);
  }
}

