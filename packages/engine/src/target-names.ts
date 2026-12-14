// The Targets' names, apart from the Target interface (target.ts): the
// schemas that read a Target's name are made as their module loads, and
// target.ts loads each Target's module, which reaches theirs (the Functions
// Target plans through infrastructure.ts). Nothing here imports anything.

/** The Targets azine knows, by the name `azine.json` and `route()` (detect.ts) give them: the one list every schema reading a Target's name takes. */
export const targetNames = ["container-apps", "functions"] as const;

export type TargetName = (typeof targetNames)[number];
