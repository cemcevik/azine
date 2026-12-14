// The `azine` skill: `SKILL.md` from its template
// (packages/cli/skill/SKILL.md) with the azine version filled in, and
// `references/`, selected user docs pages copied in. One builder makes both
// copies: the one this binary embeds, at its own version, and the repo's
// copy under skills/azine/ for `npx skills add`, at the repo's version
// (`bun run docs` writes it; `bun run docs --check` fails when it is stale).
//
// The binary embeds the pages from that committed copy, skills/azine/references/,
// not from content/docs/: the public tree carries skills/ and no content/, and
// must build on its own. `bun run docs` regenerates the references from
// content/docs/ and `docs --check` keeps them equal, so the embedded pages are
// the docs pages with their links rewritten, as buildSkill makes them.

import ci from "../../../skills/azine/references/ci.md" with { type: "text" };
import concepts from "../../../skills/azine/references/concepts.md" with { type: "text" };
import env from "../../../skills/azine/references/env.md" with { type: "text" };
import errors from "../../../skills/azine/references/errors.md" with { type: "text" };
import previews from "../../../skills/azine/references/previews.md" with { type: "text" };
import telemetry from "../../../skills/azine/references/telemetry.md" with { type: "text" };
import template from "../skill/SKILL.md" with { type: "text" };
import { azineVersion } from "./version.ts";

/** The skill's folder in the repo, from its root: what `npx skills add` reads. */
export const skillFolder = "skills/azine";

/** The template's path from the repo's root. */
const skillTemplate = "packages/cli/skill/SKILL.md";

/** The docs pages the skill carries in `references/` (the concepts, the error codes, Previews, env, CI; and telemetry, for a person who asks what azine sends or to turn it off), by their path from the repo's root, and each one's name there. */
export const skillReferences = [
  { source: "content/docs/concepts.md", name: "concepts.md" },
  { source: "content/docs/reference/errors.md", name: "errors.md" },
  { source: "content/docs/previews.md", name: "previews.md" },
  { source: "content/docs/env.md", name: "env.md" },
  { source: "content/docs/ci.md", name: "ci.md" },
  { source: "content/docs/telemetry.md", name: "telemetry.md" },
] as const;

/** The references as this binary carries them, by their name in `references/`. */
const embeddedReferences: Record<(typeof skillReferences)[number]["name"], string> = {
  "concepts.md": concepts,
  "errors.md": errors,
  "previews.md": previews,
  "env.md": env,
  "ci.md": ci,
  "telemetry.md": telemetry,
};

function folderOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/") + 1);
}

/** `a/b/../c.md` → `a/c.md`. */
function normalised(path: string): string {
  const parts: string[] = [];

  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }

  return parts.join("/");
}

/**
 * A page's text as it reads in `references/`: a link to another page the
 * skill carries points at its name there; a link to a page it doesn't
 * carry keeps only its text, so no link leads nowhere.
 */
function asReference(source: string, text: string): string {
  return text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/gu, (link, label: string, target: string) => {
    if (/^[a-z]+:|^#/u.test(target)) return link;

    const [path = "", anchor] = target.split("#");
    const carried = skillReferences.find((page) => page.source === normalised(folderOf(source) + path));

    if (carried === undefined) return label;

    return `[${label}](${carried.name}${anchor === undefined ? "" : `#${anchor}`})`;
  });
}

/** A page's one-line `description` from its front matter. */
function descriptionOf(source: string, text: string): string {
  const description = /^---\n[\s\S]*?^description: (.+)$[\s\S]*?^---$/mu.exec(text)?.[1];

  if (description === undefined) throw new Error(`${source} has no description in its front matter`);

  // The generator writes it as a quoted YAML string, which reads as JSON's.
  return description.startsWith('"') ? String(JSON.parse(description)) : description;
}

/**
 * The skill's files at `version`, by their path in the skill's folder
 * (`SKILL.md`, `references/<name>`); `read` gives a file's text by its
 * path from the repo's root.
 */
export function buildSkill(version: string, read: (path: string) => string): Map<string, string> {
  const references = skillReferences.map((page) => {
    const text = read(page.source);

    return { name: page.name, description: descriptionOf(page.source, text), text: asReference(page.source, text) };
  });

  return skillFiles(version, read(skillTemplate), references);
}

/** The skill this binary carries, at its own version: what `azine skill install` writes. Its pages are the committed `references/`, so their descriptions are read from those copies' front matter, which the link rewrite leaves alone. */
export function embeddedSkill(): Map<string, string> {
  const references = skillReferences.map((page) => {
    const text = embeddedReferences[page.name];

    return { name: page.name, description: descriptionOf(`${skillFolder}/references/${page.name}`, text), text };
  });

  return skillFiles(azineVersion, template, references);
}

/** `SKILL.md` from `template` at `version`, listing `references`, and each reference under its name. */
function skillFiles(version: string, template: string, references: readonly { name: string; description: string; text: string }[]): Map<string, string> {
  const list = references.map((page) => `- \`references/${page.name}\`: ${page.description}`).join("\n");
  const skill = template.replaceAll("{{version}}", version).replace("{{references}}", list);

  return new Map([["SKILL.md", skill], ...references.map((page): [string, string] => [`references/${page.name}`, page.text])]);
}
