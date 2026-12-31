import { AzineError, conventionProblem, conventionRows, conventionsInLink, conventionsProblem, namingKinds, oneStageOnly, plain, plural, withConvention, withConventions, withStageConvention, withTag } from "@azine/engine";
import { Box, Text } from "ink";

import { commands } from "./commands.ts";
import { editDefaults, exampleLine, labelWidth, conventionLines } from "./defaults-screen.tsx";
import { stringValue } from "./flag-values.ts";
import { printJson } from "./json-print.ts";
import { namedLinkText } from "./link.ts";
import { changeConventions, forgetTag, readState, rememberTags } from "./machine-state.ts";
import { namingLabels } from "./tui/kinds.ts";
import { Cancelled, Dim, FitRow, Line, printLines, Styled } from "./tui/look.tsx";
import { choose } from "./tui/questions.tsx";

import type { ConventionRow, NamingConventions, NamingKind } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { DefaultsChange, DefaultsHere } from "./defaults-screen.tsx";
import type { Choosing } from "./tui/choose.tsx";

// `azine defaults`: this machine's naming conventions, which a new Project
// starts with. They stay in machine.json; a first deploy copies them to
// azine.json, azine's own for the other kinds, and reads that from then on.

/** What each `defaults` command prints with --json: `defaults` every kind, `set`, `reset` and `import` the ones they changed. */
type DefaultsOutput = { names: ConventionRow[] };

const hint = "run azine defaults to see each kind's convention and an example";

/** The kind a positional names: its choices are checked before the handler runs. */
function kindOf(given: string | undefined): NamingKind | undefined {
  return namingKinds.find((kind) => kind === given);
}

/** Refuses conventions that can't hold together, naming the kind and the rule. */
function checked(names: NamingConventions): NamingConventions {
  const found = conventionsProblem(names);

  if (found !== null) throw new AzineError("INVALID_ARGUMENTS", `azine can't use this naming convention for ${found.kind}: ${found.problem}`, { hint });

  return names;
}

/** What this machine's conventions and remembered tag values are now. */
async function defaultsHere(config: string): Promise<DefaultsHere> {
  const { names = {}, tags = {} } = await readState(config);

  return { names, tags };
}

/** Saves a change made on the screen, and gives what this machine has then. */
async function saveChange(config: string, change: DefaultsChange): Promise<DefaultsHere> {
  if ("tag" in change) await (change.values === null ? forgetTag(config, change.tag) : rememberTags(config, withTag({}, change.tag, change.values)));
  else await changeConventions(config, (names) => ("every" in change ? {} : checked(withStageConvention(names, change.kind, change.stage, change.text))));

  return defaultsHere(config);
}

/** `azine defaults`: at a terminal the screen that edits them; off one, or with --json, every kind with its conventions here. */
export async function defaults(invocation: Invocation): Promise<void> {
  const { io } = invocation;

  if (invocation.interactive) {
    await editDefaults(io, await defaultsHere(io.configFolder), (change) => saveChange(io.configFolder, change));

    return;
  }

  const names = conventionRows((await readState(io.configFolder)).names ?? {});

  if (invocation.json) {
    const output: DefaultsOutput = { names };

    printJson(io, "defaults", output);

    return;
  }

  printLines(io, <DefaultsList rows={names} />);
}

/** `azine defaults set <kind> <convention> [--preview <convention>]`. */
export async function defaultsSet(invocation: Invocation): Promise<void> {
  const kind = kindOf(invocation.positionals[0]);
  const production = invocation.positionals[1];
  const preview = stringValue(invocation.values, "preview");

  // Both are required: the command line is refused without them.
  if (kind === undefined || production === undefined) throw new AzineError("INVALID_ARGUMENTS", "azine defaults set needs a kind and a convention", { hint });

  const only = oneStageOnly[kind];

  if (preview !== undefined && only !== undefined) throw new AzineError("INVALID_ARGUMENTS", `${kind} has one convention, as ${only.reason}: leave out --preview`, { hint });

  const set = preview === undefined ? production : { production, preview };
  const problem = conventionProblem(kind, set);

  if (problem !== null) throw new AzineError("INVALID_ARGUMENTS", `azine can't use this naming convention for ${kind}: ${problem}`, { hint });

  await changed(invocation, "defaults set", [kind], (names) => withConvention(names, kind, set));
}

/** `azine defaults reset [<kind>]`: one kind, or every kind, back to azine's own. */
export async function defaultsReset(invocation: Invocation): Promise<void> {
  const kind = kindOf(invocation.positionals[0]);

  await changed(invocation, "defaults reset", kind === undefined ? namingKinds : [kind], (names) => (kind === undefined ? {} : withConvention(names, kind, undefined)));
}

/** One kind an import names otherwise than this machine did. */
type Imported = { before: ConventionRow; after: ConventionRow };

/** The kinds that `after` names otherwise than `before`, on either Stage. */
function changedKinds(before: NamingConventions, after: NamingConventions): Imported[] {
  const rows = conventionRows(after);

  return conventionRows(before).flatMap((row, index) => {
    const now = rows[index];

    return now === undefined || (now.production?.convention === row.production?.convention && now.preview?.convention === row.preview?.convention) ? [] : [{ before: row, after: now }];
  });
}

/** What an import gives this machine where the person keeps their conventions for the kinds the file doesn't name. */
type Kept = {
  names: NamingConventions;
  /** The kinds that keep one of the person's own. */
  kinds: NamingKind[];
  /** Why a convention of the person's own can't stay beside the file's: it goes back to azine's. */
  problems: string[];
};

/** `theirs`, the file's conventions, with this machine's `own` for the kinds it doesn't name. */
function keepingOwn(own: NamingConventions, theirs: NamingConventions): Kept {
  const kept: Kept = { names: withConventions(theirs), kinds: [], problems: [] };

  for (const kind of namingKinds) {
    if (own[kind] === undefined || theirs[kind] !== undefined) continue;

    const names = withConvention(kept.names, kind, own[kind]);
    const found = conventionsProblem(names, (each) => namingLabels[each]);

    if (found === null) {
      kept.names = names;
      kept.kinds.push(kind);
    } else kept.problems.push(`${namingLabels[kind]} can't keep your convention: ${found.problem}`);
  }

  return kept;
}

/** Asks what becomes of the conventions the person set that the file doesn't name: whether they go back to azine's own. */
function backToAzines(file: string, own: NamingConventions, kinds: readonly NamingKind[]): Choosing<boolean> {
  const theirs = conventionRows(own).filter((row) => kinds.includes(row.kind));
  const names = theirs.map((row) => namingLabels[row.kind]).join(", ");

  return {
    title: `You set ${plural(kinds.length, "convention")} that ${plain(file)} doesn't name. Go back to azine's ${kinds.length === 1 ? "default" : "defaults"}?`,
    about: (
      <Box flexDirection="column">
        {changeLines(theirs.map((before) => ({ before, after: conventionRows({}).find((row) => row.kind === before.kind) ?? before }))).map((line) => (
          <FitRow key={line.key}>
            {"      "}
            {line.name.padEnd(labelWidth)}
            <Dim>{line.text}</Dim>
          </FitRow>
        ))}
      </Box>
    ),
    options: [
      { value: false, label: "No", detail: "keep yours" },
      { value: true, label: "Yes", detail: "azine's defaults from now on" },
    ],
    answered: (back) => (
      <Line mark="ok">
        <Dim>{`Not in ${plain(file)}  `}</Dim>
        {names}
        <Dim>{back ? "  back to azine's defaults" : "  kept"}</Dim>
      </Line>
    ),
  };
}

/**
 * `azine defaults import <file>`: the naming conventions of another
 * Project's azine.json in place of this machine's. One the person set for
 * a kind the file doesn't name goes back to azine's own, so a new Project
 * is named as that one is; at a terminal the person is asked, and may keep
 * it. Nothing else of the file is taken.
 */
export async function defaultsImport(invocation: Invocation): Promise<void> {
  const { io } = invocation;
  const [file] = invocation.positionals;

  // Required: the command line is refused without it.
  if (file === undefined) throw new AzineError("INVALID_ARGUMENTS", "azine defaults import needs a file", { hint });

  const theirs = conventionsInLink(await namedLinkText(io.cwd, file), file, io.formats);
  const own = (await readState(io.configFolder)).names ?? {};
  const nothing = Object.keys(theirs).length === 0;
  const alone = withConventions(theirs);
  const imported = nothing ? [] : changedKinds(own, alone);
  const output: DefaultsOutput = { names: imported.map(({ after }) => after) };

  if (imported.length > 0) {
    let names = alone;

    if (invocation.interactive && invocation.values.yes !== true) {
      const kept = keepingOwn(own, theirs);
      const changes = changedKinds(own, kept.names);

      if (changes.length > 0) printLines(io, <ImportedLines file={file} imported={changes} problems={kept.problems} />);

      if (kept.kinds.length > 0 && !(await choose(io, backToAzines(file, own, kept.kinds), new Cancelled("Cancelled.", "Nothing was changed.")))) ({ names } = kept);
    } else if (invocation.interactive) {
      printLines(io, <ImportedLines file={file} imported={imported} problems={[]} />);
    } else if (invocation.values.yes !== true) {
      const replaces = imported.filter(({ before }) => before.changed).map(({ before }) => before.kind);

      throw new AzineError("CONFIRM_REQUIRED", `azine defaults import changes ${plural(imported.length, "naming convention")} on this machine; it goes ahead only with --yes`, { hint: commands["defaults import"].errors.CONFIRM_REQUIRED, details: { ...output, replaces } });
    }

    await changeConventions(io.configFolder, () => names);
  }

  if (invocation.json) {
    printJson(io, "defaults import", output);

    return;
  }

  printLines(
    io,
    <Box flexDirection="column">
      <Line mark="ok">
        {nothing
          ? `${plain(file)} has no naming conventions of its own: nothing to import`
          : imported.length === 0
            ? `This machine already has the naming conventions of ${plain(file)}`
            : `This machine has the naming conventions of ${plain(file)} from now on`}
      </Line>
      <Line>
        <Dim>{nothing && Object.keys(own).length > 0 ? "This machine keeps its conventions. To go back to azine's defaults, run azine defaults reset." : keptLine}</Dim>
      </Line>
    </Box>,
  );
}

/** Saves a change of conventions, then prints the kinds it was about as they are now. */
async function changed(invocation: Invocation, command: "defaults set" | "defaults reset", kinds: readonly NamingKind[], change: (names: NamingConventions) => NamingConventions): Promise<void> {
  const { io } = invocation;

  await changeConventions(io.configFolder, (names) => checked(change(names)));

  const names = conventionRows((await readState(io.configFolder)).names ?? {}).filter((row) => kinds.includes(row.kind));

  if (invocation.json) {
    const output: DefaultsOutput = { names };

    printJson(io, command, output);

    return;
  }

  printLines(io, <ChangedLines rows={names} reset={command === "defaults reset"} />);
}

const keptLine = "New Projects take these names. Projects already deployed keep theirs.";

/** The column of the kinds' keys, which `set` and `reset` take. */
const keyWidth = Math.max(...namingKinds.map((kind) => kind.length)) + 2;

function DefaultsList({ rows }: { rows: readonly ConventionRow[] }) {
  const wide = Math.max(...rows.flatMap((row) => conventionLines(row).map(({ said }) => said.convention.length))) + 2;
  const yours = rows.filter((row) => row.changed).length;

  return (
    <Box flexDirection="column">
      <Text>{`  Naming conventions on this machine · ${yours === 0 ? "none changed" : `${yours} changed, marked •`}`}</Text>
      <Text> </Text>
      <Line>
        <Dim>{`${"Resource".padEnd(labelWidth)}${"Kind".padEnd(keyWidth)}${"Convention".padEnd(wide)}Example`}</Dim>
      </Line>
      {rows.flatMap((row) =>
        conventionLines(row).map((line) => (
          <FitRow key={`${row.kind}-${line.label ?? ""}`}>
            {"  "}
            {row.changed && line.label === null ? <Styled hue="cyan">{"• "}</Styled> : "  "}
            {line.label === null ? namingLabels[row.kind].padEnd(labelWidth) : <Dim>{`  ${line.label}`.padEnd(labelWidth)}</Dim>}
            <Dim>{(line.label === null ? row.kind : "").padEnd(keyWidth)}</Dim>
            {line.said.convention.padEnd(wide)}
            <Dim>{line.said.example}</Dim>
          </FitRow>
        )),
      )}
      <Text> </Text>
      {[exampleLine, keptLine, "Change one: azine defaults set <kind> <convention> [--preview <convention>]"].map((text) => (
        <Line key={text}>
          <Dim>{text}</Dim>
        </Line>
      ))}
    </Box>
  );
}

/** A line for each convention that changes, as it was and as it is then: `first` on a kind's first. */
function changeLines(imported: readonly Imported[]) {
  return imported.flatMap(({ before, after }) => {
    const was = conventionLines(before);

    const changed = conventionLines(after).flatMap(({ label, said }, index) => {
      const old = was[index]?.said.convention ?? "";

      return old === said.convention ? [] : [{ label, text: `${old} → ${said.convention}`, example: said.example }];
    });

    // A kind whose Previews' convention alone changes has its name on that line.
    return changed.map(({ label, ...line }, index) => ({ ...line, key: `${after.kind}-${label ?? ""}`, own: index === 0 && before.changed, name: label === null ? namingLabels[after.kind] : index === 0 ? `${namingLabels[after.kind]}, ${label}` : `  ${label}` }));
  });
}

/** What an import changes, the conventions of the person's own marked. */
function ImportedLines({ file, imported, problems }: { file: string; imported: readonly Imported[]; problems: readonly string[] }) {
  const lines = changeLines(imported);

  const wide = Math.max(...lines.map((line) => line.text.length)) + 2;
  const own = lines.filter((line) => line.own).length;
  const names = Math.max(labelWidth, ...lines.map((line) => line.name.length + 2));

  return (
    <Box flexDirection="column">
      <Text>{`  Naming conventions in ${plain(file)} · ${plural(imported.length, "change")} on this machine${own === 0 ? "" : ". • marks what you set"}`}</Text>
      <Text> </Text>
      {lines.map((line) => (
        <FitRow key={line.key}>
          {"  "}
          {line.own ? <Styled hue="cyan">{"• "}</Styled> : "  "}
          {line.name.padEnd(names)}
          {line.text.padEnd(wide)}
          <Dim>{line.example}</Dim>
        </FitRow>
      ))}
      <Text> </Text>
      {problems.map((problem) => (
        <Line key={problem} mark="notice">
          {problem}
        </Line>
      ))}
    </Box>
  );
}

function ChangedLines({ rows, reset }: { rows: readonly ConventionRow[]; reset: boolean }) {
  const [row] = rows;

  if (row === undefined || rows.length > 1) {
    return (
      <Box flexDirection="column">
        <Line mark="ok">Every naming convention is back to azine's default</Line>
        <Line>
          <Dim>{keptLine}</Dim>
        </Line>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Line mark="ok">{reset || !row.changed ? `${namingLabels[row.kind]} is back to azine's default` : `${namingLabels[row.kind]} has this naming convention from now on`}</Line>
      {conventionLines(row).map(({ label, said }) => (
        <Line key={label ?? ""}>
          {label === null ? "" : `${label}: `}
          {said.convention}
          <Dim>{`  such as ${said.example}`}</Dim>
        </Line>
      ))}
      <Line>
        <Dim>{keptLine}</Dim>
      </Line>
    </Box>
  );
}
