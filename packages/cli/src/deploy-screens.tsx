import {
  ArmClient,
  AzineError,
  apiVersions,
  appNameProblem,
  appNameRule, proposedNameChoice,
  containerApp,
  madeForProject,
  defaultTarget,
  sharesKind,
  targetNamed,
  targetOfKind,
  functionsSubnetName,
  grantWaitEvent,
} from "@azine/engine";
import { Box, Text, useInput } from "ink";
import { useEffect, useState } from "react";
import { z } from "zod";

import { appRowLabel, appShortLabel, missingCommands, defaultStartShown, frameworkLabel, genericNotice, routeName, routeTo } from "./build/route.ts";
import { listAllChoices } from "./choices.ts";
import { armDeps } from "./deps.ts";
import { wrap } from "./help.ts";
import { inUseOf } from "./login/logins.ts";
import { registrationReason } from "./deploy-state.ts";
import { approvalLabel, approvalWords } from "./sign-in-approval.ts";
import { grantedOn, jobWhen, newRegistryName, planLabel, planLabelWidth, pullDetail, pullRole, withoutRoles } from "./tui/kinds.ts";
import { CiSectionLines, ciSectionHasRows } from "./ci-init-screens.tsx";
import { shownPath } from "./tui/fit.ts";
import { ask, Cancelled, columnsNow, Dim, FitRow, Hints, holdAboveQuestion, Key, Line, lineCount, printLines, Styled, useCancel, useColumns, whileWorking, WholeRow } from "./tui/look.tsx";
import { addressReason, retagWords, signInKeysReason, tagsCreated, driftConflictReason, driftTakenReason, environmentForJobs, forcedResetReason, isLoginGrant, plain, plural, nameOf } from "@azine/engine";
import { keptRow, replacedRow, resetRow, takenRow } from "./deploy-drift.ts";
import { planReason } from "./drift-words.ts";
import { AnswerLine, answerLabelWidth, askOrBack, askQuestions, chooseOrBack, confirm, confirmOrBack, wentBackLine } from "./tui/questions.tsx";
import { AppsPicker, packageCommandQuestions, startingSchedule } from "./apps-question.tsx";
import { buildQuestion, recipeQuestion } from "./build-question.tsx";
import { accountQuestion, environmentQuestion, firstRegionQuestion, fromFlag, groupQuestion, privateRegistryQuestion, rangeQuestion, regionQuestion, registryQuestion, subscriptionQuestion, vnetQuestion } from "./azure-questions.tsx";

import type { BuildDecision, ChosenBuild } from "./build/choice.ts";
import type { BuildRecipe, FunctionsRecipe, RailpackCommands } from "./build/detect.ts";
import type { AppRoute, CommandField } from "./build/route.ts";
import type { DockerLookup } from "./build/docker.ts";
import type { Invocation } from "./cli.ts";
import type { BuildChoice, DeployNotice } from "./deploy-state.ts";
import type { Listed, Login, LoginSourceName } from "./login/logins.ts";
import type { MachineState } from "./machine-state.ts";
import type { Turn } from "./tui/question-groups.ts";
import type { NameCheck, Question, Settled, Trail, WentBack } from "./tui/questions.tsx";
import type { Finish, WentBackOver } from "./tui/look.tsx";
import type { AppChange, AppsKept, AppsPicked, JobChange, PickedRow } from "./apps-question.tsx";
import type { Access, AppWorkspace, ChoiceName, CreatedTags, Drift, EnvFileText, EnvSummary, FoundLibrary, KeyScopes, Plan, PlanItem, RegistrationItem, ShownIn, Stage, Tags, TargetName, Naming } from "@azine/engine";
import type { ReactNode } from "react";
import type { GivenRegistration } from "./deploy-logins.tsx";
import type { AddressAnswers } from "./deploy-addresses.tsx";
import type { EnvValueAnswers } from "./deploy-env-values.tsx";
import type { TagAnswers } from "./deploy-tags.tsx";
import type { CiAnswers } from "./ci-init.ts";
import type { CiSection } from "./ci-init-screens.tsx";
import type { LogEntry } from "./deploy-log.ts";

// What a person sees of a deploy before it runs: the Detected
// summary, the first deploy's questions, the Plan and its confirmation;
// on a later deploy, the linked line and a one-line Detected. The first
// deploy's Azure questions are azure-questions.tsx's; their order is
// askFirstDeploy's list, here.

/**
 * What the deploy found to build with: this machine's Docker, and where the image is built (a build in Azure needs no Docker); null while the build question is still to be answered.
 * `route`: what the folder is and where it goes, as the App and Hosted on lines say it.
 * `path`: the App's folder from the Project's root (`.` when absent: the folder azine runs in).
 */
export type DetectedBuild = { app: string; docker: DockerLookup; location: BuildChoice["location"] | null; recipe: BuildRecipe; route: AppRoute; path?: string; libraries?: FoundLibrary[] };

/** A line for each library a first deploy skipped, under Detected. */
function skippedLines(libraries: FoundLibrary[] | undefined) {
  return (libraries ?? []).map(({ path, language }) => (
    <Line key={path} mark="skipped">
      <Dim>{"skipped".padEnd(11)}</Dim>
      {`${path === "." ? "/" : path}  `}
      <Dim>{language === "dotnet" ? ".NET library" : "library: no start script"}</Dim>
    </Line>
  ));
}

/** The version of the Docker found working on this machine; null for none. */
export function dockerVersion(lookup: DockerLookup): string | null {
  return lookup.state === "working" ? lookup.docker.version : null;
}

/** The `$` a build in Azure carries wherever it is named: green, as the ✓ marks; no price. */
function Billed() {
  return <Styled hue="green">$</Styled>;
}

/** A first deploy left before anything was confirmed. */
export function nothingCreated(): Cancelled {
  return new Cancelled("Aborted.", "Nothing was created.");
}

export const sources: Record<LoginSourceName, string> = {
  "service-principal": "service principal",
  "managed-identity": "managed identity",
  "github-actions": "GitHub Actions",
  az: "az",
  azd: "azd",
  browser: "azine's own sign-in",
};

/** A line of the Plan or a heading: two spaces in, no mark. */
function Row({ children }: { children: ReactNode }) {
  // A row too long for the terminal goes on two columns in, never at its left edge.
  return (
    <Box paddingLeft={2}>
      <Text>{children}</Text>
    </Box>
  );
}

/**
 * A Plan's row, two spaces in: cut with `…` to the
 * terminal's width; with `lead`, the columns its mark and label take, its
 * last column dropped on a terminal narrower than 50 columns. Off a
 * terminal, as `Row` lays it out.
 */
function PlanRow({ lead, children }: { lead?: number; children: ReactNode }) {
  const columns = useColumns();

  if (columns === undefined) return <Row>{children}</Row>;

  return (
    <FitRow lead={lead === undefined ? undefined : 2 + lead}>
      {"  "}
      {children}
    </FitRow>
  );
}

/** `✓ Logins 3 on this machine · this Project hasn't picked one yet`: the Account question comes after the Detected summary. `seeing`: only those that see `--subscription`'s are counted. */
export function printLoginsLine(invocation: Invocation, count: number, seeing: boolean): void {
  printLines(
    invocation.io,
    <Line mark="ok">
      <Dim>{"Logins".padEnd(answerLabelWidth)}</Dim>
      {`${count} on this machine ${seeing ? "see the subscription " : ""}`}
      <Dim>· this Project hasn't picked one yet</Dim>
    </Line>,
  );
}

/** What a Function App's build on Azure installs from: npm's lockfile, or `package.json` alone, naming another package manager's lockfile it doesn't use. */
function functionsBuildSource(recipe: FunctionsRecipe): string {
  if (recipe.lockfile !== null) return `from ${recipe.lockfile}`;

  return recipe.otherLockfile === null ? "from package.json, no lockfile" : `from package.json, ${recipe.otherLockfile} not used`;
}

/**
 * The lockfile question: a Hono App with
 * another package manager's lockfile, on its first deploy at a terminal,
 * goes to Azure Functions built with npm, or to Container Apps where
 * Railpack uses that lockfile.
 */
export async function askLockfileTarget(invocation: Invocation, app: string, lockfile: string, { leave, before }: Turn<TargetName>): Promise<TargetName> {
  const options = lockfileOptions(lockfile).map(({ key, ...option }) => ({ value: key, ...option }));

  return chooseOrBack<TargetName>(
    invocation.io,
    {
      title: lockfileTitle(app, lockfile),
      options,
      start: Math.max(0, options.findIndex((option) => option.value === before)),
      answered: (value) => lockfileLine(app, lockfile, value),
    },
    nothingCreated(),
    leave,
  );
}

/** The lockfile question's title: `<app> has <lockfile>. Where should it run?`. */
function lockfileTitle(app: string, lockfile: string): string {
  return `${plain(app)} has ${lockfile}. Where should it run?`;
}

/** The lockfile question's answers: Functions built with npm, or Container Apps built by Railpack with the lockfile. */
function lockfileOptions(lockfile: string): { key: TargetName; label: string; detail: string }[] {
  return [
    { key: "functions", label: targetNamed("functions").label, detail: `built on Azure with npm · versions from package.json, ${lockfile} not used` },
    { key: "container-apps", label: targetNamed("container-apps").label, detail: `built by Railpack with ${lockfile}` },
  ];
}

/** The line the lockfile question's answer leaves: `✓ Hosted on   api: Azure Functions · npm, bun.lock not used`, its label in the answers' column. */
function lockfileLine(app: string, lockfile: string, target: TargetName) {
  return (
    <Line mark="ok">
      <Dim>{"Hosted on".padEnd(answerLabelWidth)}</Dim>
      {`${plain(app)}: `}
      {`${targetNamed(target).label} · ${targetNamed(target).runsImage ? `Railpack with ${lockfile}` : `npm, ${lockfile} not used`}`}
    </Line>
  );
}

/**
 * The Stage question: a plain deploy at a terminal on a branch other than git's
 * default one, Preview first so ⏎ alone never replaces production.
 */
export async function askStage(invocation: Invocation, branch: string, previewGroup: string, { leave, before }: Turn<"preview" | "production">): Promise<"preview" | "production"> {
  return chooseOrBack<"preview" | "production">(
    invocation.io,
    {
      title: `Deploy ${plain(branch)} as a Preview, or to production?`,
      options: [
        { value: "preview", label: "Preview", detail: `its own Apps in ${plain(previewGroup)}; production stays as it is` },
        { value: "production", label: "Production", detail: "replaces what users see" },
      ],
      start: before === "production" ? 1 : 0,
      answered: (value) => stageLine(value === "preview" ? `Preview of ${plain(branch)}` : "production"),
    },
    nothingCreated(),
    leave,
  );
}

/** The line a plain deploy on git's default branch starts with: `✓ Stage  production  main is the default branch · --preview deploys a Preview of it`. */
export function printDefaultBranchStage(invocation: Invocation, branch: string): void {
  printLines(invocation.io, stageLine("production", `${plain(branch)} is the default branch · --preview deploys a Preview of it`));
}

/** `✓ Stage  <stage>`, its label in the answers' column, with a dim note after it. */
function stageLine(stage: string, note?: string) {
  return (
    <Line mark="ok">
      <Dim>{"Stage".padEnd(answerLabelWidth)}</Dim>
      {stage}
      {note === undefined ? "" : <Dim>{`  ${note}`}</Dim>}
    </Line>
  );
}

/** One App of a first deploy as its questions route it: its folder from the root, its detected name and Route, and the lockfile the lockfile question asks about (null for none). */
export type AppTarget = { path: string; name: string; route: AppRoute; lockfile: string | null };

/** The Route a "Change…" answer gives an App: to the Target its Hosted on row picked, else as detected. */
function routeOfChange(route: AppRoute, change: AppChange | undefined): AppRoute {
  return change?.target === undefined ? route : routeTo(route, change.target);
}

/** Where the App in folder `path` goes by a first deploy's answers so far: its Hosted on pick, else its lockfile answer; undefined when neither sends it anywhere, so detection's Target stands. */
export function answeredTarget(answers: ProjectAnswers | null, path: string): TargetName | undefined {
  return answers?.changes?.[path]?.target ?? answers?.targets?.[path];
}

/** Whether an App the deploy takes goes to Container Apps by the answers so far (every App found until the Apps question ticks some). */
export function someContainerApp(start: Pick<FirstDeployStart, "routes" | "functionsOnly">, answers: ProjectAnswers): boolean {
  if (start.routes === undefined) return start.functionsOnly !== true;

  return start.routes.some((app) => (answers.ticked === undefined || answers.ticked.includes(app.path)) && targetNamed(answeredTarget(answers, app.path) ?? app.route.target).runsImage);
}

/** Whether an App the deploy takes goes to Azure Functions by the answers so far (every App found until the Apps question ticks some): its regions are then those Flex Consumption runs in too. */
export function someFunctionApp(start: FirstDeployStart, answers: FirstDeployAnswers): boolean {
  if (start.routes === undefined) return start.functionsOnly === true;

  return start.routes.some((app) => (answers.ticked === undefined || answers.ticked.includes(app.path)) && !sharesKind(targetNamed(answeredTarget(answers, app.path) ?? app.route.target), "environment"));
}

/**
 * A question only a Container App needs (the Environment, registry,
 * network and build location): asked when an App goes to
 * Container Apps by the answers so far, else passed with no line, its
 * answers set by `skipped`.
 */
function forContainerApps(start: FirstDeployStart, question: Question<FirstDeployAnswers>, skipped: (answers: FirstDeployAnswers) => FirstDeployAnswers = (answers) => answers): Question<FirstDeployAnswers> {
  return { ...question, ask: (answers) => (someContainerApp(start, answers) ? question.ask(answers) : Promise.resolve({ auto: { answers: skipped(answers), line: null } })) };
}

/**
 * The lockfile question in the first deploy's flow: asked for an App the deploy takes whose Hosted on row picked
 * nothing, as a choice whose esc goes back to the question before it.
 */
export function lockfileQuestion<T extends ProjectAnswers>(app: AppTarget & { lockfile: string }): Question<T> {
  return {
    id: `lockfile-${app.path}`,
    reading: "",
    ask(answers) {
      const change = answers.changes?.[app.path];

      if ((answers.ticked !== undefined && !answers.ticked.includes(app.path)) || change?.target !== undefined) return Promise.resolve({ auto: { answers, line: null } });

      const name = change?.name ?? app.name;

      const settle = (target: TargetName): Settled<T> => ({ answers: { ...answers, targets: { ...answers.targets, [app.path]: target } }, line: lockfileLine(name, app.lockfile, target) });

      return Promise.resolve({ choose: { title: lockfileTitle(name, app.lockfile), options: lockfileOptions(app.lockfile).map((option) => ({ ...option, answer: () => settle(option.key) })) } });
    },
  };
}

/** A line of the Detected block's build rows: its dim label, the value, a dim note, and whatever follows. */
function detectedRow(label: string, value: string, note: string, after?: ReactNode) {
  return (
    <Line mark="ok">
      <Dim>{label.padEnd(11)}</Dim>
      {`${value} `}
      <Dim>{`· ${note}`}</Dim>
      {after}
    </Line>
  );
}

function buildLines(detected: DetectedBuild) {
  const { recipe, docker } = detected;

  // A Function App: built on Azure, run by Flex on its Node version; no Docker line, as none is used.
  // A Hono or Express App's Runs line says azine adds its entry file.
  if (recipe.method === "azure") {
    const entry = recipe.functionsEntry;
    const added = entry?.compile === undefined ? "azine adds a small entry file for Functions" : `azine bundles ${entry.compile} and adds a small entry file for Functions`;
    const runs = detectedRow("Runs", `Node ${recipe.node}`, entry === null ? "Flex Consumption" : `Flex Consumption · ${added}`);

    // A workspace's package: built by Railpack with its workspace for linux/amd64 on this machine's Docker, and uploaded prebuilt.
    if (recipe.prebuilt !== null) return [detectedRow("Build", "Railpack", `built with its ${recipe.prebuilt.manager} workspace, prebuilt with its dependencies`), runs, dockerLine(docker, detected.location)];

    return [detectedRow("Build", "on Azure", `${functionsBuildSource(recipe)}, no Docker needed`), runs];
  }

  return [
    // A Railpack App built in Azure gets its recipe there; said once the location is known.
    detectedRow(
      "Build",
      recipe.method === "dockerfile" ? "Dockerfile" : "Railpack",
      recipe.method === "dockerfile" ? "the one in this folder, used as is" : detected.location === "remote" ? "no Dockerfile, none needed · recipe made in Azure" : "no Dockerfile, none needed",
    ),
    // A Hono App azine serves with its own entry says so, as on Functions.
    detectedRow("Runs", `port ${recipe.port}`, recipe.method === "dockerfile" && recipe.port !== 8080 ? "from EXPOSE in the Dockerfile" : recipe.method === "railpack" && recipe.serverConfig !== null ? "azine adds a small server entry for Container Apps" : "azine sets PORT for the app to listen on"),
    dockerLine(docker, detected.location),
  ];
}

/** The Docker line: what this machine has before the build question is answered, then where the image builds. */
function dockerLine(docker: DockerLookup, location: BuildChoice["location"] | null) {
  // Where it builds: this machine's Docker, or Azure, saying what Docker this machine has.
  const version = dockerVersion(docker);

  const found = version !== null ? `${version} with BuildKit` : docker.state === "missing" ? "not on this machine" : "not running";

  // Before the build question is answered, what was found and nothing of where it builds.
  if (location === null) {
    return (
      <Line mark="ok">
        <Dim>{"Docker".padEnd(11)}</Dim>
        {docker.state === "no-buildx" ? "installed, no buildx" : found}
      </Line>
    );
  }

  return location === "local" ? detectedRow("Docker", `${version ?? ""} with BuildKit`, "builds on this machine") : detectedRow("Docker", found, "builds in Azure ", <Billed />);
}

/**
 * The Detected summary before a first deploy of several Apps (the Apps
 * question's rows stand in for a block per App): the lines the Apps share,
 * once; each App's framework and port are its row of the Apps question that
 * follows. The build and Hosted on lines only when every App goes to Container
 * Apps; else each App's row of the Apps question shows its Target.
 */
export function printDetectedApps(invocation: Invocation, detected: Pick<DetectedBuild, "docker" | "location" | "libraries">, containerApps: boolean, listed: readonly string[] = []): void {
  printLines(
    invocation.io,
    <Box flexDirection="column">
      <Line> </Line>
      <Row>
        <Styled bold>Detected</Styled>
        <Dim>{"  in ./"}</Dim>
      </Row>
      {/* A copy's, which no question lists. */}
      {listed.length > 0 && (
        <Line mark="ok">
          <Dim>{"Apps".padEnd(11)}</Dim>
          {`${plain(listed.join(", "))}  `}
          <Dim>from azine.json</Dim>
        </Line>
      )}
      {containerApps && dockerLine(detected.docker, detected.location)}
      {containerApps && (
        <Line mark="step">
          <Dim>{"Hosted on".padEnd(11)}</Dim>
          {targetNamed(defaultTarget).label}
        </Line>
      )}
      {...skippedLines(detected.libraries)}
      <Line> </Line>
    </Box>,
  );
}

/** The Detected summary before a first deploy's questions: the App, how it is built, the Docker it builds on, where it runs. */
export function printDetected(invocation: Invocation, detected: DetectedBuild): void {
  printDetectedWith(invocation, detected, buildLines(detected));
}

/** The same where nothing is built: the App, and where it runs. */
export function printDetectedAlone(invocation: Invocation, detected: DetectedApp): void {
  printDetectedWith(invocation, detected, []);
}

type DetectedApp = Pick<DetectedBuild, "app" | "path" | "route" | "libraries">;

function printDetectedWith(invocation: Invocation, detected: DetectedApp, build: ReactNode[]): void {
  const notice = genericNotice(detected.route);

  printLines(
    invocation.io,
    <Box flexDirection="column">
      <Line> </Line>
      <Row>
        <Styled bold>Detected</Styled>
        <Dim>{"  in ./"}</Dim>
      </Row>
      {/* The App, its path from the Project's root (`/` here: one App, in the folder azine runs in) and what it is. */}
      <Line mark="ok">
        <Dim>{"App".padEnd(11)}</Dim>
        {`${plain(detected.app)}  `}
        <Dim>{`${shownPath(detected.path ?? ".")} · ${frameworkLabel(detected.route)}`}</Dim>
      </Line>
      {...build}
      {/* The Route line: where the App goes, and why. */}
      <Line mark="step">
        <Dim>{"Hosted on".padEnd(11)}</Dim>
        {`${targetNamed(detected.route.target).label} `}
        <Dim>{`· ${detected.route.framework.reason}`}</Dim>
        {/* The Target it could go to instead (`or --target container-apps`, `or --target functions`). */}
        {detected.route.alternatives.length === 0 ? null : <Dim>{`   or ${detected.route.alternatives.map((target) => `--target ${target}`).join(" or ")}`}</Dim>}
      </Line>
      {notice === null ? null : (
        <Line mark="notice">
          <Dim>{"Framework".padEnd(11)}</Dim>
          {notice.message}
        </Line>
      )}
      {...skippedLines(detected.libraries)}
      <Line> </Line>
    </Box>,
  );
}

const locationEntry = z.object({ name: z.string(), displayName: z.string() });

/** The display names of the subscription's regions, by ARM name (`westeurope` → `West Europe`). */
export async function regionNames(arm: ArmClient, subscription: string): Promise<Map<string, string>> {
  const locations = await arm.list(`/subscriptions/${subscription}/locations`, apiVersions.location, locationEntry);

  return new Map(locations.map((entry) => [entry.name, entry.displayName]));
}

/** A subscription's name, or its ID when the login can't list it. */
async function subscriptionName(arm: ArmClient, subscription: string): Promise<string> {
  const listed = await listAllChoices(arm, "subscription", {}).catch(() => []);

  return listed.find((entry) => entry.id.toLowerCase() === subscription.toLowerCase())?.name ?? subscription;
}

/**
 * A later deploy's first line, in place of questions: `linked azine.json ·
 * <subscription> · <group> · <region>`; the one-line Detected follows once
 * the build is known (`printLinkedApp`), after the saved-Route question when asked.
 */
export async function printLinked(invocation: Invocation, namesOf: Promise<LinkedNames>, stage: { resourceGroup: string; region: string }): Promise<void> {
  const [name, regions] = await whileWorking(invocation.io, "Reading the linked subscription…", namesOf);

  printLines(
    invocation.io,
    <Line mark="ok">
      <Dim>{"Linked".padEnd(answerLabelWidth)}</Dim>
      {"azine.json "}
      <Dim>{plain(`· ${name} · ${stage.resourceGroup} · ${regions.get(stage.region) ?? stage.region}`)}</Dim>
    </Line>,
  );
}

/** What the saved-Route question shows: the App, its saved Route and detection's, the commands each deploys with, and the folder's env files. */
type RouteDisagreement = {
  app: string;
  saved: AppRoute;
  detected: AppRoute;
  /** The commands the saved Route deploys with, and those Switch deploys with (the flags', else Railpack's own). */
  commands: { saved: RailpackCommands; switched: RailpackCommands };
  /** The folder's env files, from the Project's root (`/.env`). */
  envFiles: string[];
};

/** `✓ Framework  Express  kept as saved in azine.json · now looks like Dockerfile`, or `switched from Express`: the saved-Route question once answered, and `--redetect` at a terminal. */
function FrameworkLine({ shown, note }: { shown: AppRoute; note: string }) {
  return (
    <Line mark="ok">
      <Dim>{"Framework".padEnd(answerLabelWidth)}</Dim>
      {`${routeName(shown)}  `}
      <Dim>{note}</Dim>
    </Line>
  );
}

const keptNote = (disagreement: RouteDisagreement) => `kept as saved in azine.json · now looks like ${routeName(disagreement.detected)}`;
const switchedNote = (from: AppRoute) => `switched from ${routeName(from)}`;

/** A command as the review shows it: the one set, else whoever works it out. */
function commandShown(app: AppRoute, field: "startCommand" | "buildCommand", command: string | undefined): string {
  if (app.framework.build.builder === "dockerfile") return "from the Dockerfile";

  return command ?? (field === "startCommand" ? defaultStartShown(app) : "Railpack's default");
}

/** Switch's review: what the new detection gives, beside what is saved; ⏎ switches, esc goes back to the question. */
function SwitchReview({ disagreement, finish }: { disagreement: RouteDisagreement; finish: Finish<"back" | "switch"> }) {
  const { app, saved, detected, commands, envFiles } = disagreement;
  const [answer, setAnswer] = useState<"back" | "switch" | null>(null);

  useCancel(finish.cancel);

  useInput((_input, key) => {
    if (answer !== null) return;

    const picked = key.return ? "switch" : key.escape ? "back" : null;

    if (picked === null) return;

    setAnswer(picked);
    finish.done(picked, picked === "back");
  });

  if (answer !== null) return answer === "switch" ? <FrameworkLine shown={detected} note={switchedNote(saved)} /> : null;

  const was = (before: string | undefined, after: string | undefined) => (before === undefined || before === after ? undefined : `was ${before}`);

  const rows: [string, string, string | undefined][] = [
    ["Framework", routeName(detected), `was ${routeName(saved)}`],
    ["Start command", commandShown(detected, "startCommand", commands.switched.startCommand), was(commands.saved.startCommand, commands.switched.startCommand)],
    ["Build command", commandShown(detected, "buildCommand", commands.switched.buildCommand), was(commands.saved.buildCommand, commands.switched.buildCommand)],
    ["Env files", envFiles.length === 0 ? "none" : envFiles.join(" · "), undefined],
  ];

  const width = Math.max(...rows.map(([, value]) => value.length)) + 2;

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>{`Switch ${plain(app)} to ${routeName(detected)}`}</Styled>
        <Dim>{"  review, then ⏎ to save"}</Dim>
      </Line>
      <Row>
        {"  "}
        <Dim>{"Name".padEnd(15)}</Dim>
        {`${plain(app)}  `}
        <Dim>fixed once deployed</Dim>
      </Row>
      {rows.map(([label, value, note]) => (
        <Row key={label}>
          {"  "}
          <Dim>{label.padEnd(15)}</Dim>
          {note === undefined ? plain(value) : plain(value).padEnd(width)}
          {note === undefined ? "" : <Dim>{plain(note)}</Dim>}
        </Row>
      ))}
      <Hints>{"⏎ switch and save · esc back · ctrl+c cancel"}</Hints>
    </Box>
  );
}

/**
 * The saved-Route question at a terminal: a saved Route detection no longer
 * agrees with is a question, Keep first; Switch shows what changes, for ⏎
 * to switch or esc to go back to the question, as going back to a Switch
 * does to its review. ctrl+c leaves with nothing created.
 */
export async function askSavedRoute(invocation: Invocation, disagreement: RouteDisagreement, { leave, before }: Turn<"keep" | "switch">): Promise<"keep" | "switch"> {
  const review = () => ask<"back" | "switch">(invocation.io, (finish) => <SwitchReview disagreement={disagreement} finish={finish} />).catch((error: Error) => Promise.reject(error instanceof Cancelled ? nothingCreated() : error));

  if (before === "switch" && (await review()) === "switch") return "switch";

  for (let start = before === "switch" ? 1 : 0; ; start = 1) {
    if ((await keepOrSwitch(invocation, disagreement, start, leave)) === "keep") return "keep";

    if ((await review()) === "switch") return "switch";
  }
}

function keepOrSwitch(invocation: Invocation, disagreement: RouteDisagreement, start: number, leave: WentBack | undefined): Promise<"keep" | "switch"> {
  const { app, saved, detected } = disagreement;

  return chooseOrBack<"keep" | "switch">(
    invocation.io,
    {
      title: `${plain(app)} is saved as ${routeName(saved)}, but now looks like ${routeName(detected)}`,
      options: [
        { value: "keep", label: `Keep ${routeName(saved)}`, detail: "as saved in azine.json" },
        { value: "switch", label: `Switch to ${routeName(detected)}`, detail: "review what changes" },
      ],
      start,
      answered: (value) => (value === "keep" ? <FrameworkLine shown={saved} note={keptNote(disagreement)} /> : null),
    },
    nothingCreated(),
    leave,
  );
}

/** `--redetect` at a terminal, when detection names another framework than the one saved: what it switches to. */
export function printRedetected(invocation: Invocation, saved: AppRoute, detected: AppRoute): void {
  printLines(invocation.io, <FrameworkLine shown={detected} note={switchedNote(saved)} />);
}

/** A later deploy's one-line Detected, under the linked line: the App, how it is built and where. */
export function printLinkedApp(invocation: Invocation, detected: DetectedBuild): void {
  const { recipe } = detected;

  // A Function App is built on Azure, with no Docker and nothing billed for a build; a workspace's package with its workspace here.
  if (recipe.method === "azure") {
    // Built with its workspace in Azure: an ACR Tasks run, billed as a Container App's build there is.
    const inAzure = recipe.prebuilt !== null && detected.location === "remote";
    const how = recipe.prebuilt === null ? `${functionsBuildSource(recipe)} · built on Azure` : inAzure ? "built with its workspace · builds in Azure " : `built with its workspace · docker ${dockerVersion(detected.docker) ?? ""}`;

    printLines(
      invocation.io,
      <Line mark="ok">
        <Dim>{"App".padEnd(answerLabelWidth)}</Dim>
        {`${detected.app} `}
        <Dim>{`· ${targetNamed(detected.route.target).label} · ${how}`}</Dim>
        {inAzure ? <Billed /> : null}
      </Line>,
    );

    return;
  }

  const build = recipe.method === "dockerfile" ? "Dockerfile" : "Railpack";

  printLines(
    invocation.io,
    <Box flexDirection="column">
      <Line mark="ok">
        <Dim>{"App".padEnd(answerLabelWidth)}</Dim>
        {`${detected.app} `}
        {detected.location === null ? (
          <Dim>{`· ${build}`}</Dim>
        ) : detected.location === "local" ? (
          <Dim>{`· ${build} · docker ${dockerVersion(detected.docker) ?? ""}`}</Dim>
        ) : (
          <>
            <Dim>{`· ${build} · builds in Azure `}</Dim>
            <Billed />
          </>
        )}
      </Line>
    </Box>,
  );
}

/** What the questions on the project alone build up: those that need nothing of Azure, which `azine template` asks of a folder nobody has deployed too. */
export type ProjectAnswers = AddressAnswers & {
  /** The new Project's name, as the person typed or kept it. */
  project?: string;
  /** The App's name, as the person typed or kept it. */
  app?: string;
  /** The Apps ticked in the Apps question, by path from the root, in their order: a first deploy of several. */
  ticked?: string[];
  /** What "Change…" set in the Apps question, by path: each App's name and commands. */
  changes?: Record<string, AppChange>;
  /** Whether the existing Environment picked is in a VNet; absent for a new one. */
  environmentVnet?: boolean;
  /** Whether the existing registry picked is private; absent for a new one. */
  registryPrivate?: boolean;
  /** The network questions' answers: absent where a flag, the Environment or the registry decided. */
  network?: NetworkAsked;
  /** Each App's answer to the login questions, by what it is asked as (`askedAs`). */
  access?: Record<string, Access>;
  /** The registration given for an App in the flow where the login may not create one, by what it is asked as. */
  registrations?: Record<string, GivenRegistration>;
  /** The lockfile question's answers, by the App's folder from the Project's root. */
  targets?: Record<string, TargetName>;
  /** The commands an Nx or Rush package's questions named, with no Apps question, by the App's folder from the Project's root. */
  packageCommands?: Record<string, RailpackCommands>;
};

/** The answers a first deploy's questions build up. */
export type FirstDeployAnswers = TagAnswers & EnvValueAnswers & ProjectAnswers & {
  login: Login;
  arm: ArmClient;
  /** The subscription, resource group, Environment and registry, as flags name them. */
  choices: Partial<Record<ChoiceName, string>>;
  subscriptionName?: string;
  /** A region picked from the list; absent when an existing group or Environment fixes it. */
  region?: string;
  /** The region the names after it have, wherever it comes from. */
  namesRegion?: string;
  /** The env files ticked for each App of several, by what it is asked as, in its own env question. */
  envFiles?: Record<string, EnvFileText[]>;
  regionNames: Map<string, string>;
  groupExists?: boolean;
  /** The App of the Project each Shared resource picked was made for, for the Plan's reasons. */
  sharedWith: Partial<Record<"resource-group" | "environment" | "registry", string>>;
  /** The subscription's Container Apps, as the Environment question read them: the App resources a Shared registry's Project is named from. */
  apps?: { id: string; tags?: Tags | null | undefined }[];
  /** Where the image is built, as decided or as the build question answered. */
  build?: ChosenBuild;
  /** Each App's key scopes, asked in the flow after its env files, by what it is asked as: absent where the grid wasn't asked there. */
  scopes?: Record<string, KeyScopes>;
  /** The CI questions' answers: absent where they weren't asked, null at a no. */
  ci?: CiAnswers | null;
};

/** What the network questions settled: a private registry, the Environment in a VNet, and the VNet's range as kept or typed. */
export type NetworkAsked = { privateRegistry?: boolean; vnet?: boolean; addressRange?: string; rangeAsked?: boolean };

/** The network flags, which answer the network questions: `--network`, `--subnet` (azine makes no VNet), `--address-range`, `--taken-range`. */
export type NetworkFlags = { flag: "vnet" | "default" | undefined; /** `flag` is what a copy's azine.json asks for, not `--network`'s. */ inherited?: true; /** A copy's deploy: nothing of the network is asked, and what azine.json doesn't say is azine's default. */ copied?: true; subnet: boolean; addressRange: string | undefined; takenRanges: readonly string[] };

/** What the questions on the project alone start from. */
export type ProjectStart = Pick<FirstDeployStart, "project" | "appFlag" | "appsKept" | "routes" | "functionsOnly">;

/** What a first deploy's questions start from. */
export type FirstDeployStart = {
  /** The logins to ask between; one means no Account question. */
  logins: Login[];
  inUse: string | undefined;
  /** Answers already given as flags. */
  choices: Partial<Record<ChoiceName, string>>;
  /** An Environment or registry ID from a flag that can't be used is asked about again: not with --yes, which refuses it. */
  asksAgain: boolean;
  regionFlag: string | undefined;
  /** `--private-registry`: a new registry is Premium with public access off, with a Basic staging registry. */
  privateRegistry: boolean;
  network: NetworkFlags;
  timeZone: { name: string; region: string | undefined };
  /** The new Project's name: the one azine proposes, which its question starts from, or `--project-name`'s. */
  project: { proposed: string; flag: string | undefined; /** It is the name in a Template's azine.json. */ inherited?: boolean };
  /** azine.json names the Apps already, a copy's: neither the Apps question nor the App's is asked. */
  appsListed?: boolean;
  /** The App's name as a flag gives it (`--name`, else `--app`): its question isn't asked. */
  appFlag: { name: string; flag: "name" | "app" | "project-name" } | undefined;
  /** The Apps root detection found, when it found several: the Apps question asks which to deploy in place of the App question. */
  apps?: AppRow[];
  /** What the Apps question was left with, kept while the deploy asks, so going back to it finds it as it was. */
  appsKept?: AppsKept;
  /** The Project's ID: its own App's name isn't taken, and a taken name's hash is of it. */
  projectId: string;
  /** How the Project's resources are named, from the answers so far. */
  naming: (answers: FirstDeployAnswers) => Naming;
  /** The region is asked before the resource group: the convention of its name, or the Environment's, has the region. */
  regionFirst?: boolean;
  /** Where the image is built, or the build question to ask. */
  build: BuildDecision;
  /** Runs Railpack here once the build is placed here (a Railpack App; nothing otherwise). */
  recipeHere: (picked?: AppsPicked) => Promise<void>;
  /** Every App runs on Functions: no Environment, registry, network or build question. */
  functionsOnly?: boolean;
  /** Where the deploy builds when no App goes to Container Apps: on Azure, or here for a workspace's package on Functions; on Azure when absent. */
  functionsBuild?: BuildChoice;
  /** Each App the first deploy found, with its Route as detected and the lockfile it would ask about (another package manager's, on an App going to Functions that could go to Container Apps); the answers so far say which go to Container Apps. */
  routes?: AppTarget[];
  /** The network of the linked Project its first Container App joins: on the default one, no private registry is asked. */
  linkedNetwork?: "vnet" | "default";
  /** The linked Project's Function Apps, which the Environment picker names beside an Environment outside the Project's VNet. */
  functionApps?: string[];
  /** An Nx or Rush package deployed without the Apps question, and the commands it still needs: asked right after Detected. */
  packageCommands?: { path: string; app: string; missing: CommandField[] }[];
};

/**
 * The check of a name typed for a new App, against the group's Container
 * Apps when `read` (else none is read): its problem by the App name rule,
 * then `other`'s (another App of this deploy going by it), then a
 * Container App in the group by that name that isn't this Project's own.
 */
async function groupNameCheck(start: FirstDeployStart, answers: FirstDeployAnswers, read: boolean): Promise<(name: string, other: string | null) => NameCheck> {
  const subscription = answers.choices.subscription ?? "";
  const group = answers.choices["resource-group"] ?? "";
  const apps = read ? await answers.arm.list(`/subscriptions/${subscription}/resourceGroups/${group}/providers/Microsoft.App/containerApps`, apiVersions.containerApp, containerApp) : [];
  const own = (tags: Tags | null | undefined) => madeForProject(tags ?? {}, start.projectId);

  return (name, other) => {
    const found = apps.find((app) => app.name.toLowerCase() === name);
    const problem = appNameProblem(name) ?? other ?? (found !== undefined && !own(found.tags) ? `a Container App in ${group} already has this name` : null);

    return problem === null ? { ok: true, message: found === undefined ? `✓ free in ${group}` : "✓ this Project's, from its last deploy" } : { ok: false, message: problem };
  };
}

/** The check of a name where nothing in Azure is read: the App name rule, then another App's of this Project (`other`). */
function checkedApart(name: string, other: string | null): NameCheck {
  return other === null ? checkedName(name, fitsRules) : { ok: false, message: other };
}

/** The waiting line while the group's Container Apps are read, for a typed name to be checked against. */
const groupAppsReading = "Reading the group's Container Apps…";

/** Why a Project's or an App's name can't be used, or `said` when it can. */
function checkedName(name: string, said: string): NameCheck {
  const problem = appNameProblem(name);

  return problem === null ? { ok: true, message: `✓ ${said}` } : { ok: false, message: problem };
}

const fitsRules = "fits Azure's rules";

/** The names a new Project's shared resources get from its own. */
async function resourceNames(start: FirstDeployStart, answers: FirstDeployAnswers, project: string): Promise<string> {
  const kinds = someContainerApp(start, answers) ? (["resource-group", "environment", "registry"] as const) : (["resource-group"] as const);
  const choices = await Promise.all(kinds.map((kind) => proposedNameChoice(start.naming({ ...answers, project }), kind)));

  // None yet where each has the region, which is asked next.
  return choices.flatMap((choice) => (choice === null ? [] : [choice.name])).join(" · ") || fitsRules;
}

/** `✓ Project  shop  as detected`: the new Project's name, and where it is from. */
export function projectLine(name: string, note: string): ReactNode {
  return <AnswerLine label="Project" value={name} note={note} />;
}

/** Where the name azine proposes for a new Project is from: a Template's azine.json (`inherited`), or the folder. */
export const proposedFrom = (inherited: boolean) => (inherited ? "from azine.json" : "as detected");

/**
 * The new Project's name, starting from the one azine proposes: what it
 * shares among its Apps is named after it, and the check says how as it is
 * typed (`namesOf`; null where no resource is about to be made). It keeps
 * to the App name's rule, as the App's starts from it.
 */
export function projectQuestion<T extends ProjectAnswers>(start: ProjectStart, namesOf: ((answers: T, project: string) => Promise<string>) | null): Question<T> {
  return {
    id: "project",
    reading: "",
    ask(answers) {
      const { proposed, flag } = start.project;
      const settle = (name: string, note: string): Settled<T> => ({ answers: { ...answers, project: name }, line: projectLine(name, note) });

      if (flag !== undefined) return Promise.resolve({ auto: settle(flag, fromFlag("project-name")) });

      return Promise.resolve({
        name: {
          title: "Project name",
          subtitle: "what azine names its resources after",
          rule: appNameRule,
          lowercase: true,
          initial: proposed,
          replaceOnType: true,
          enter: "use",
          check: async (name) => checkedName(name, (await namesOf?.(answers, name)) ?? fitsRules),
          answer: (name) => settle(name, name === proposed ? proposedFrom(start.project.inherited === true) : start.project.inherited === true ? `azine.json says ${proposed}` : `detected ${proposed}`),
        },
      });
    },
  };
}

/**
 * The one App's name, starting from the Project's: the Container App's or
 * Function App's name, and the start of its URL. No Azure is read yet: a
 * name taken in the group gets a hash in the Plan.
 */
export function appQuestion<T extends ProjectAnswers>(start: ProjectStart): Question<T> {
  return {
    id: "app",
    reading: "",
    ask(answers) {
      const settle = (name: string, note?: string): Settled<T> => ({ answers: { ...answers, app: name }, line: <AnswerLine label="App" value={name} note={note} /> });

      if (start.appFlag !== undefined) return Promise.resolve({ auto: settle(start.appFlag.name, fromFlag(start.appFlag.flag)) });

      return Promise.resolve({
        name: {
          title: "App name",
          subtitle: `the ${someContainerApp(start, answers) ? "Container" : "Function"} App's name, and the start of its URL`,
          rule: appNameRule,
          lowercase: true,
          initial: answers.project ?? start.project.proposed,
          replaceOnType: true,
          enter: "use",
          check: (name) => Promise.resolve(checkedName(name, fitsRules)),
          answer: (name) => settle(name),
        },
      });
    },
  };
}

/** One App of several in the Apps question: its name, its folder from the root, its Route, the port it listens on, and the commands Railpack starts and builds it with (the flags', on a first deploy). */
export type AppRow = {
  name: string;
  path: string;
  route: AppRoute;
  port: number;
  commands: RailpackCommands;
  functionsBuild: string | null;
  web: boolean;
  workspace: AppWorkspace | null;
  /** The commands azine writes for a workspace's package, run from the workspace's root; null for any other App. */
  workspaceCommands: RailpackCommands | null;
  /** An App at its workspace's root, whose build command azine writes, shown read-only. */
  rootBuild: boolean;
};

/** The names other resources have already, which an App's typed name is checked against: what the screen says while they are read, and the check. */
type NamesTaken<T> = { reading: (answers: T) => ReactNode; check: (answers: T) => Promise<(name: string, other: string | null) => NameCheck> };

/** A folder without a sign of a web server, in its Apps row and its Change screen: a JS workspace's package, or one whose Kind was set to web App. */
const notWebServer = "doesn't look like a web server";

/** Any other such folder, offered as a job. */
const looksLikeJobWords = "looks like a job";

/**
 * `? Apps  2 found in this repo`, in place of the App
 * question when root detection finds several: every App ticked to start
 * but one that doesn't look like a web server, and a JS workspace's
 * package listed with ✗, never ticked; space ticks or
 * unticks one, ⏎ goes on with the ticked (at least one), and `c`
 * opens "Change <App>": its name, checked as typed as the
 * App question checks it (Azure's rules, a Container App another Project
 * has in the group) and against the Project's other Apps, and Railpack's
 * commands. Its line names each App ticked with its folder and what it is.
 */
export function appsQuestion<T extends ProjectAnswers>(start: Pick<ProjectStart, "appsKept">, rows: AppRow[], shown: ShownIn, taken: NamesTaken<T> | null): Question<T> {
  const kept: AppsKept = start.appsKept ?? { ticked: null, changes: {}, at: 0 };

  return {
    id: "apps",
    readingFor: (answers) => taken?.reading(answers) ?? "",
    async ask(answers) {
      const pathWidth = Math.max(...rows.map((row) => shownPath(row.path).length)) + 2;
      const checkName = (await taken?.check(answers)) ?? checkedApart;

      const check = (name: string, path: string, names: Record<string, string>): Promise<NameCheck> => {
        const other = Object.entries(names).find(([at, named]) => at !== path && named === name)?.[0];

        return Promise.resolve(checkName(name, other === undefined ? null : `${shownPath(other)} goes by this name`));
      };

      const picked = rows.map((row): PickedRow => {
        // A package of an Nx or Rush workspace needs its two commands named: until both are, its row says so and starts unticked; a folder that doesn't look like a web server starts unticked too.
        const needsCommands = missingCommands(row.workspace, row.route, {}).length > 0;

        const unnamed = (commands: RailpackCommands) => {
          const missing = row.workspace === null ? [] : missingCommands(row.workspace, row.route, commands);
          const needs = missing.length === 2 ? "build and start commands" : missing[0] === "buildCommand" ? "a build command" : "a start command";

          return row.workspace === null || missing.length === 0 ? null : `${row.workspace.manager} workspace package · needs ${needs}`;
        };

        // A package says so before what it is: `pnpm workspace package · Express · port 3000`.
        const workspace = row.workspace === null ? null : `${row.workspace.manager} workspace package`;
        // On Functions it is built with its workspace and listens on no port of its own: `pnpm workspace package · Azure Functions · built with its workspace`.
        const onFunctions = (route: AppRoute) => workspace !== null && !targetNamed(route.target).runsImage;
        const what = (route: AppRoute) => (workspace === null ? appRowLabel(route) : onFunctions(route) ? `${workspace} · ${targetNamed(route.target).label} · built with its workspace` : `${workspace} · ${appShortLabel(route)}`);
        // A folder that doesn't look like a web server, and is no workspace's package (an internal package is a library), looks like a job.
        const looksLikeJob = !row.web && row.workspace === null;
        const webAbout = (commands: RailpackCommands) => unnamed(commands) ?? (row.web ? `${shownPath(row.path)} · ${what(row.route)}` : notWebServer);
        // Untouched, a job reads as detected; once its schedule or trigger is chosen, as what it is: `job · 0 2 * * *`.
        const jobAbout = (job: JobChange) => (looksLikeJob && job.runs === "schedule" && job.schedule === null ? looksLikeJobWords : `job · ${jobWhen(job.runs === "azure" ? {} : { schedule: job.schedule ?? startingSchedule })}`);

        return {
          path: row.path,
          name: row.name,
          // A package's path as the Apps question writes it, without the trailing slash, as WORKSPACE_APP_UNSUPPORTED names it.
          detail: (route, job, commands) =>
            `${(row.workspace === null ? shownPath(row.path) : row.path).padEnd(pathWidth)}${job !== undefined ? jobAbout(job) : (unnamed(commands) ?? (row.web ? (onFunctions(route) ? what(route) : `${what(route)} · port ${row.port}`) : notWebServer))}`,
          // `? Change sync  looks like a job`.
          about: (job, commands) => (job === undefined ? webAbout(commands) : looksLikeJob ? looksLikeJobWords : "job"),
          looksLikeJob,
          jobTarget: row.workspace === null ? (row.route.framework.targets.find((target) => targetNamed(target).runsImage) ?? null) : null,
          dockerfile: row.route.framework.build.builder === "dockerfile",
          route: row.route,
          functionsBuild: row.functionsBuild,
          commands: row.commands,
          workspaceCommands: row.workspaceCommands,
          rootBuild: row.rootBuild,
          start: row.web && unnamed(row.commands) === null ? "ticked" : "unticked",
          needsCommands,
        };
      });

      const settled = (ticked: string[], changes: Record<string, AppChange>): Settled<T> => ({
        answers: { ...answers, ticked, changes },
        // A job says so with when it runs: `sync (sync/, job · 0 2 * * *)`.
        line: (
          <AnswerLine
            label="Apps"
            value={rows
              .flatMap((row) => {
                const change = changes[row.path];
                const what = change?.job === undefined ? appShortLabel(routeOfChange(row.route, change)) : `job · ${jobWhen(change.job.runs === "azure" ? {} : { schedule: change.job.schedule ?? startingSchedule })}`;

                return ticked.includes(row.path) ? [`${change?.name ?? row.name} (${shownPath(row.path)}, ${what})`] : [];
              })
              .join(" · ")}
          />
        ),
      });

      return {
        screen: ({ back, settle }) => <AppsPicker title="Apps" subtitle={`${rows.length} found in this repo`} rows={picked} kept={kept} check={check} shown={shown} back={back} settle={(ticked, changes) => settle(settled(ticked, changes))} />,
      };
    },
  };
}

/**
 * A first deploy's questions at a terminal, one at a time: account (with
 * several logins), the Project's name, its one App's, subscription, resource
 * group, Environment, region, registry, the network (a private registry, a VNet anyway, the
 * VNet's range), where the image is built. A flag answers its question; a question with one possible
 * answer is shown as its `✓` line. ctrl+c leaves with nothing created.
 */
export async function askFirstDeploy(invocation: Invocation, start: FirstDeployStart, last: (answers: FirstDeployAnswers) => Question<FirstDeployAnswers>[], trail: Trail<FirstDeployAnswers>, leave: WentBack | undefined): Promise<FirstDeployAnswers> {
  const [first] = start.logins;

  if (first === undefined) throw new AzineError("INTERNAL_ERROR", "A first deploy's questions need a login");

  const initial: FirstDeployAnswers = { login: first, arm: new ArmClient(armDeps(invocation, first.credential), invocation.cloud), choices: { ...start.choices }, regionNames: new Map(), sharedWith: {} };

  // Where each App goes is known from the Apps question and the lockfile question on: with one App, the lockfile question comes right after Detected; with several, the Apps question right after the resource group, each lockfile question after it.
  // A Project of Function Apps alone: no Environment or registry, built on Azure; it still gets the network question.
  const lockfiles = (start.routes ?? []).flatMap((app) => (app.lockfile === null ? [] : [lockfileQuestion<FirstDeployAnswers>({ ...app, lockfile: app.lockfile })]));
  const ifContainerApps = (question: Question<FirstDeployAnswers>) => forContainerApps(start, question);
  // No Container App: built on Azure, nothing asked.
  const onAzure = (answers: FirstDeployAnswers): FirstDeployAnswers => ({ ...answers, build: { choice: start.functionsBuild ?? { location: "remote", reason: "target" }, remember: false } });

  // An Nx or Rush package's commands, right after Detected.
  const commands = (start.packageCommands ?? []).flatMap((app) =>
    packageCommandQuestions<FirstDeployAnswers>(app.app, app.missing, (answers, field, command) => ({ ...answers, packageCommands: { ...answers.packageCommands, [app.path]: { ...answers.packageCommands?.[app.path], [field]: command } } })),
  );

  // Any App can be sent to Container Apps from the Apps question, so an existing group's Container Apps are read.
  const inGroup: NamesTaken<FirstDeployAnswers> = {
    reading: (answers) => (someContainerApp(start, answers) || answers.groupExists === true ? groupAppsReading : ""),
    check: (answers) => groupNameCheck(start, answers, answers.groupExists === true),
  };

  const questions = [
    ...commands,
    ...(start.apps === undefined ? lockfiles : []),
    accountQuestion(invocation, start),
    // The names first: what comes after is named from them. Several Apps keep the names azine detected.
    projectQuestion<FirstDeployAnswers>(start, (answers, project) => resourceNames(start, answers, project)),
    ...(start.apps === undefined && start.appsListed !== true ? [appQuestion<FirstDeployAnswers>(start)] : []),
    subscriptionQuestion(invocation, start),
    ...(start.regionFirst === true ? [firstRegionQuestion(invocation, start)] : []),
    groupQuestion(start),
    ...(start.apps === undefined ? [] : [appsQuestion<FirstDeployAnswers>(start, start.apps, { now: invocation.io.clock.now(), timeZone: invocation.io.clock.timeZone }, inGroup), ...lockfiles]),
    ifContainerApps(environmentQuestion(start)),
    regionQuestion(invocation, start),
    ...[registryQuestion(start), privateRegistryQuestion(start)].map(ifContainerApps),
    // Asked with Function Apps alone too, as the Project's network question.
    vnetQuestion<FirstDeployAnswers>(start),
    rangeQuestion(start),
    forContainerApps(start, buildQuestion(invocation, start), onAzure),
    ifContainerApps(recipeQuestion(start)),
  ];

  return askQuestions(invocation.io, initial, (answers) => [...questions, ...last(answers)], nothingCreated(), trail, leave);
}

/**
 * A later deploy that brings a Functions-only Project its first Container
 * App: the first deploy's Environment
 * and Registry questions in the Project's linked group, then the private
 * registry's, which a Project on Azure's default network answers no (only
 * a VNet reaches one). The network stays the Project's: nothing asks it.
 * The build question comes after, on its own.
 */
export async function askContainerAppsShared(invocation: Invocation, start: FirstDeployStart, trail: Trail<FirstDeployAnswers>, leave: WentBack | undefined): Promise<FirstDeployAnswers> {
  const [login] = start.logins;

  if (login === undefined) throw new AzineError("INTERNAL_ERROR", "The Environment's questions need a login");

  const initial: FirstDeployAnswers = { login, arm: new ArmClient(armDeps(invocation, login.credential), invocation.cloud), choices: { ...start.choices }, regionNames: new Map(), sharedWith: {}, groupExists: true };

  return askQuestions(invocation.io, initial, [environmentQuestion(start), registryQuestion(start), privateRegistryQuestion(start)], nothingCreated(), trail, leave);
}

/** The logins a first deploy can ask between (those azine can sign in with now), and the one in use. */
export type LoginChoice = { logins: Login[]; inUse: string | undefined };

/** The logins a first deploy can ask between: those azine can sign in with now. */
export function usableLogins(listed: Listed[], state: MachineState): LoginChoice {
  return { logins: listed.flatMap((entry) => (entry.login === null ? [] : [entry.login])), inUse: inUseOf(listed, state) };
}

/** The build tools' row: `3 images copied into <registry>`, or `copying 3 images into <registry>` while it runs. */
export function buildToolsDetail(item: Pick<PlanItem, "tools" | "into">, state: "copied" | "copying"): string {
  const count = item.tools?.length ?? 0;
  const images = plural(count, "image");

  return state === "copied" ? `${images} copied into ${item.into ?? ""}` : `copying ${images} into ${item.into ?? ""}`;
}

/** A Function App's own resource as its Plan row names it: the storage account's keyless use, the plan's tier, the Function App's Node version, and for a workspace's package that it goes up prebuilt; null for any other item. */
function functionsRowName(item: PlanItem, nodes: Record<string, string> | undefined, prebuilt: string[] | undefined): string | null {
  switch (item.kind) {
    case "storage-account":
      return `${item.name}  no keys · for ${item.app ?? ""}'s code`;
    case "functions-plan":
      return `${item.name}  Flex Consumption`;
    case "function-app": {
      const node = item.app === undefined ? undefined : nodes?.[item.app];

      const built = item.app !== undefined && prebuilt?.includes(item.app) === true ? " · prebuilt with its dependencies" : "";

      return node === undefined ? item.name : `${item.name}  Node ${node}${built}`;
    }

    default:
      return null;
  }
}

/**
 * Why a Plan makes the Project's registry when no App of it runs an image:
 * `to build api-fn (a workspace package)`, naming each workspace Function
 * App built in Azure; null when an App runs an image
 * from it, or none builds there.
 */
function registryBuildReason(plan: Plan): string | null {
  const apps = plan.registryBuilds ?? [];

  if (apps.length === 0 || plan.items.some((entry) => targetOfKind(entry.kind)?.runsImage === true)) return null;

  return `to build ${apps.map((app) => plain(app)).join(", ")} (${apps.length === 1 ? "a workspace package" : "workspace packages"})`;
}

/** Why a Plan makes the Environment when only jobs run in it: `for the job seed`; null otherwise. */
function environmentJobReason(plan: Plan): string | null {
  const jobs = environmentForJobs(plan).map((job) => plain(job));

  if (jobs.length === 0) return null;

  return jobs.length === 1 ? `for the job ${jobs.join("")}` : `for the jobs ${jobs.join(", ")}`;
}

/**
 * A Preview Plan's row: production's
 * Environment and registry as `production's`, the Preview group and
 * identity as every Preview's (a Function App Preview's own identity is
 * shown as any Plan's), the role it pulls with on its row, a new
 * Container App as scaling to zero. Null for a row shown as any Plan's.
 */
function previewRow(plan: Plan, item: PlanItem, at: { label: string; port: number; nameWidth: number }): ReactNode {
  const registryName = plan.items.find((entry) => entry.kind === "registry")?.name ?? "";
  const newPull = plan.items.find((entry) => entry.kind === "pull-grant" && entry.action === "create");
  const mark = item.action === "create" ? <Styled hue="green">{"+ "}</Styled> : item.action === "keep" ? <Dim>{"= "}</Dim> : null;

  const why =
    item.kind === "environment" || item.kind === "registry"
      ? "production's"
      : item.kind === "resource-group" && item.action !== "delete" && item.ownership === "owned"
        ? item.action === "create"
          ? "for every Preview"
          : "every Preview's"
        : item.kind === "identity" && item.action !== "delete" && item.app === undefined
          ? `every Preview's${newPull === undefined ? "" : ` · ${pullRole(newPull) || "AcrPull"} on ${registryName}`}`
          : (item.kind === "env-holder" || item.kind === "holder-environment") && item.action !== "delete"
            ? (item.kind === "env-holder" ? holderWhy : holderEnvironmentWhy)
            : null;

  // The role a new identity pulls with, and where, is never cut: the row goes on under its column.
  if (why !== null && mark !== null && item.kind === "identity" && newPull !== undefined) {
    return (
      <WholeRow
        head={
          <>
            {"  "}
            {mark}
            {at.label}
            {item.name.padEnd(at.nameWidth)}
          </>
        }
        lead={4 + at.label.length + at.nameWidth}
        under={4}
      >
        {item.action === "keep" ? <Dim>{why}</Dim> : why}
      </WholeRow>
    );
  }

  if (why !== null && mark !== null) {
    return (
      <PlanRow lead={2 + at.label.length}>
        {mark}
        {at.label}
        {item.name.padEnd(at.nameWidth)}
        {item.action === "keep" ? <Dim>{why}</Dim> : why}
      </PlanRow>
    );
  }

  if (item.kind === "container-app" && item.action === "create") {
    const held = item.env?.held === undefined ? null : heldLine(item.env.add.length, item.env.held.own.length, plan.stage);

    return (
      <>
        <PlanRow lead={2 + at.label.length}>
          {mark}
          {at.label}
          {`${item.name} · port ${String(at.port)} · scales to zero`}
        </PlanRow>
        {held === null ? null : (
          <PlanRow lead={2 + at.label.length}>
            {"  "}
            {" ".repeat(at.label.length)}
            {held}
          </PlanRow>
        )}
      </>
    );
  }

  return null;
}

/** The env holder's row says what it is and holds. */
const holderWhy = "Container Apps job, never run · holds Preview and Development env";

/** The holder Environment's row: in a Project whose Apps all run on Functions, the env holder's own. */
const holderEnvironmentWhy = "Consumption only · runs the env holder alone";

/** A new Preview's env line: how many Preview keys it gets from the holder, and how many are its branch's own. */
function heldLine(keys: number, own: number, stage: Plan["stage"]): string {
  const branch = stage.kind === "preview" ? stage.branch : "";

  return `env · ${String(keys)} Preview ${keys === 1 ? "key" : "keys"}${own > 0 ? `, ${String(own)} of them ${branch}'s own` : ""}`;
}

/** What the Plan shows about one item: its mark, name and why. */
function planRow(plan: Plan, item: PlanItem, context: { port: number; ports?: Record<string, number> | undefined; nodes?: Record<string, string> | undefined; prebuilt?: string[] | undefined; sharedWith: FirstDeployAnswers["sharedWith"]; nameWidth: number; envLine: boolean }): ReactNode {
  const identity = plan.items.find((entry) => entry.kind === "identity" && entry.app === item.app)?.name ?? "";
  const port = (item.app === undefined ? undefined : context.ports?.[item.app]) ?? context.port;
  const registryName = plan.items.find((entry) => entry.kind === "registry")?.name ?? "";
  const environmentName = plan.items.find((entry) => entry.kind === "environment")?.name ?? "";
  const label = planLabel(item).padEnd(planLabelWidth);
  const preview = plan.stage.kind === "preview" ? previewRow(plan, item, { label, port, nameWidth: context.nameWidth }) : null;

  if (preview !== null) return withDriftRows(plan, item, label, preview);

  // A Shared resource is kept as it is: the Project's use of it is its own role assignment there.
  if (item.ownership === "shared" || item.ownership === "borrowed") {
    const reason =
      item.ownership === "shared"
        ? `shared with ${item.sharedWith ?? (item.kind === "resource-group" || item.kind === "environment" || item.kind === "registry" ? context.sharedWith[item.kind] : undefined) ?? "another Project"}`
        : "borrowed";

    return (
      <PlanRow lead={2 + label.length}>
        <Dim>{"= "}</Dim>
        {label}
        {item.name.padEnd(context.nameWidth)}
        <Dim>{reason}</Dim>
      </PlanRow>
    );
  }

  // A production deploy's Preview group and env holder, for keys ticked for Preview or Development.
  const forPreviews = item.kind === "preview-group" ? (item.action === "create" ? "for every Preview" : "every Preview's") : item.kind === "env-holder" ? holderWhy : item.kind === "holder-environment" ? holderEnvironmentWhy : null;

  if (forPreviews !== null) {
    const mark = item.action === "create" ? <Styled hue="green">{"+ "}</Styled> : item.action === "update" ? <Styled hue="yellow">{"~ "}</Styled> : <Dim>{"= "}</Dim>;

    return (
      <PlanRow lead={2 + label.length}>
        {mark}
        {label}
        {item.name.padEnd(context.nameWidth)}
        {item.action === "keep" ? <Dim>{forPreviews}</Dim> : forPreviews}
      </PlanRow>
    );
  }

  const newRegistry = newRegistryName(item);

  const shownName =
    item.kind === "provider"
      ? `${item.name} · one-time`
      : newRegistry !== null
        ? newRegistry
        : item.kind === "pull-grant"
          ? pullDetail(item, identity, registryName)
          : isLoginGrant(item.kind)
            ? `${item.name} for your login on ${grantedOn(item.id)}`
          : item.kind === "reader"
            ? `access to ${environmentName} for ${identity}`
            : item.kind === "build-tools"
              ? buildToolsDetail(item, "copied")
              : item.kind === "container-app"
              ? `${item.name} · ${planReason(item) ?? `port ${port}`}${item.internal === true && item.ingress === undefined ? " · only your other apps" : ""}${item.action === "create" && item.signInKeys === "set" ? ` · ${signInKeysReason}` : ""}`
              : item.kind === "job" && item.job !== undefined
              ? `${item.name} · ${jobWhen(item.job)}`
              : item.kind === "subnet" && item.name === functionsSubnetName && item.addressRange !== undefined
                ? `${item.name}  ${item.addressRange} · for Function Apps`
                : (item.kind === "virtual-network" || item.kind === "subnet") && item.addressRange !== undefined
                ? `${item.name} ${item.addressRange}`
                : functionsRowName(item, context.nodes, context.prebuilt) ?? item.name;

  // Why the Project's own resource changes (`failed`: sent again); a Container App's already says it.
  const changed = item.reason === undefined || item.kind === "container-app" ? shownName : `${shownName} · ${planReason(item) ?? item.reason}`;
  // A new registry no image-running App needs is there for a workspace Function App's build in Azure, and says so.
  const builds = item.kind === "registry" && item.action === "create" ? registryBuildReason(plan) : null;
  // A new Environment only jobs run in says so, as a Functions-only Project's first job brings it.
  const forJobs = item.kind === "environment" && item.action === "create" ? environmentJobReason(plan) : null;
  const name = builds !== null ? `${changed} · ${builds}` : forJobs !== null ? `${changed}  ${forJobs}` : changed;

  const mark = { create: { symbol: "+ ", hue: "green" }, update: { symbol: "~ ", hue: "yellow" }, delete: { symbol: "- ", hue: "red" }, keep: { symbol: "= ", hue: undefined } } as const;
  const shown = mark[item.action];

  const row = (
    <PlanRow lead={2 + label.length}>
      {shown.hue === undefined ? <Dim>{shown.symbol}</Dim> : <Styled hue={shown.hue}>{shown.symbol}</Styled>}
      {label}
      {name}
      {item.action === "keep" ? <Dim>{"  already made for this Project"}</Dim> : ""}
    </PlanRow>
  );

  const addresses = addressRows(item);
  // An App whose only keys are other Apps' addresses uploads none, and those rows say what it gets.
  const uploads = item.env !== undefined && context.envLine && !(item.env.add.length === 0 && addresses.length > 0 && item.env.fromApp === undefined && item.env.notice === undefined);

  const withEnv =
    !uploads && addresses.length === 0 ? (
      row
    ) : (
      <Box flexDirection="column">
        {row}
        {uploads && item.env !== undefined ? <EnvRows env={item.env} /> : null}
        {addresses.map((text) => (
          <WholeRow key={text} head={null} lead={4 + planLabelWidth} under={4}>
            <Dim>{text}</Dim>
          </WholeRow>
        ))}
      </Box>
    );

  return withDriftRows(plan, item, label, withEnv);
}

/**
 * `row` with a row of its own for each value taken from Azure, kept as
 * Azure has it (CI, a Preview), replaced by azine.json's in a conflict,
 * or a forced setting reset; an item written for nothing else, or not
 * written at all (a value kept, nothing else changed), shows those rows
 * alone.
 */
function withDriftRows(plan: Plan, item: PlanItem, label: string, row: ReactNode): ReactNode {
  const words = (entry: Drift): string | null => {
    if (entry.action === "taken") return takenRow(entry);

    if (entry.action === "kept") return keptRow(entry, plan.stage);

    if (entry.action === "replaced") return replacedRow(entry);

    return entry.action === "reset" ? resetRow(entry) : null;
  };

  const rows = (item.drift ?? []).flatMap((entry) => {
    const shown = words(entry);

    return shown === null ? [] : [{ field: entry.field, words: shown }];
  });

  if (rows.length === 0) return row;

  const inRows = item.reason === driftTakenReason || item.reason === driftConflictReason || item.reason === forcedResetReason;
  const tags = inRows ? retagWords(item) : undefined;
  const all = [...rows, ...(tags === undefined ? [] : [{ field: "tags", words: tags }])];

  return (
    <Box flexDirection="column">
      {inRows || item.action === "keep" ? null : row}
      {all.map((entry) => (
        <PlanRow key={entry.field} lead={2 + label.length}>
          <Styled hue="yellow">{"~ "}</Styled>
          {label}
          {`${item.name} · ${entry.words}`}
        </PlanRow>
      ))}
    </Box>
  );
}

/**
 * A login's row: `+ Entra registration  azine-shop  login for web`,
 * `~ … + login for admin` when a deploy adds an App's login to one that
 * exists, `− login for web` when one goes public; one brought says
 * `yours`, `not read` where Graph refuses the login its read.
 */
function RegistrationRow({ row }: { row: RegistrationItem }) {
  const mark = { create: { symbol: "+ ", hue: "green" }, update: { symbol: "~ ", hue: "yellow" }, keep: { symbol: "= ", hue: undefined }, delete: { symbol: "- ", hue: "red" } } as const;
  const shown = mark[row.action];
  const reason = registrationReason(row);
  const columns = useColumns();

  // At a terminal, cut to its width as the Plan's other rows.
  if (columns !== undefined) {
    return (
      <PlanRow lead={2 + planLabelWidth}>
        {shown.hue === undefined ? <Dim>{shown.symbol}</Dim> : <Styled hue={shown.hue}>{shown.symbol}</Styled>}
        {registrationLabel.padEnd(planLabelWidth)}
        {`${plain(row.name)}  `}
        {row.madeByAzine ? reason : `${row.unread === true ? "not read" : "yours"}  ${reason}`}
      </PlanRow>
    );
  }

  // The reason wraps under itself: it is the part that grows (who owns the registration).
  return (
    <Box paddingLeft={2}>
      <Box flexShrink={0}>
        <Text>
          {shown.hue === undefined ? <Dim>{shown.symbol}</Dim> : <Styled hue={shown.hue}>{shown.symbol}</Styled>}
          {registrationLabel.padEnd(planLabelWidth)}
          {`${plain(row.name)}  `}
        </Text>
      </Box>
      <Text>{row.madeByAzine ? reason : `${row.unread === true ? "not read" : "yours"}  ${reason}`}</Text>
    </Box>
  );
}

/**
 * The approval people still need to sign in to an App, under its
 * registration's row: `+` when the deploy gives it, `!` when an
 * administrator has to. It goes on under its column, never cut: whom it
 * covers and that only the people added get in are what a yes agrees to.
 */
function ApprovalRow({ row: { approval, ...row }, previews }: { row: RegistrationItem; previews: boolean }) {
  if (approval === undefined) return null;

  const head = (
    <>
      {"  "}
      {approval.action === "grant" ? <Styled hue="green">{"+ "}</Styled> : <Styled hue="yellow">{"! "}</Styled>}
      {approvalLabel.padEnd(planLabelWidth)}
    </>
  );

  return (
    <WholeRow head={head} lead={4 + planLabelWidth} under={4}>
      {approvalWords(approval, { ...row, previews })}
    </WholeRow>
  );
}

/** What the Plans call an app registration. */
export const registrationLabel = "Entra registration";

/** The keys the deploy sets to another App's address, under the App's Plan row: `DOTNET_ACTIONS_URL is api's address`; none where the row's reason says it. */
function addressRows(item: PlanItem): string[] {
  if (item.reason !== undefined && item.reason === addressReason(item.addresses)) return [];

  return (item.addresses ?? []).flatMap((entry) => (entry.action === "add" || entry.action === "change" ? [`${plain(entry.name)} is ${plain(entry.app)}'s address`] : []));
}

/** The Container App's env under its Plan row: `env · 3 keys from .env, .env.production`, names and counts only, and a key left out. */
function EnvRows({ env }: { env: EnvSummary }) {
  const lead = 4 + planLabelWidth;
  const count = env.add.length;
  const given = env.given?.length ?? 0;

  // The env files' names are never cut: the line goes on under its column, or under the label below 50 columns.
  return (
    <Box flexDirection="column">
      <WholeRow head={null} lead={lead} under={4}>
        <Dim>{env.fromApp !== undefined ? `env from ${plain(env.fromApp)}` : count === 0 ? "env · none uploaded" : `env · ${[...(count === given ? [] : [`${plural(count - given, "key")} from ${env.files.join(", ")}`]), ...(given === 0 ? [] : [`${plural(given, "key")} given here`])].join(" · ")}`}</Dim>
      </WholeRow>
      {env.notice === undefined ? null : (
        <WholeRow head={null} lead={lead} under={4}>
          <Styled hue="yellow">{`! ${plain(env.notice)}`}</Styled>
        </WholeRow>
      )}
    </Box>
  );
}

/** What the Plan's header and reasons need beyond the Plan, the deploy's notices (shown under its rows; `railpack`: the App is built with Railpack, whose build the env notice names too), and whether a first deploy's env line shows (not for a folder with no env files). */
/** `ports`: each App's port by name, in a Plan of several Apps. */
type PlanContext = { first: boolean; subscriptionName: string; regionName: string; port: number; ports?: Record<string, number>; nodes?: Record<string, string>; prebuilt?: string[]; sharedWith: FirstDeployAnswers["sharedWith"]; notices: DeployNotice[]; railpack: boolean; envLine: boolean; /** CI's section: what GitHub Actions sets up once a first deploy is done. */ ci?: CiSection };

/** `costcenter=4711 · environment=prod (Previews: dev)`: the tags on what the Plan creates, with the Previews' value where what it creates for them has another; empty for none. */
function createdTagsText({ stage, previews }: CreatedTags): string {
  // Nothing made for the one side: the other's values are on everything created.
  const [own, forPreviews] = [stage ?? previews ?? {}, previews ?? stage ?? {}];

  return [...new Set([...Object.keys(own), ...Object.keys(forPreviews)])]
    .map((name) => {
      const [value, other] = [own[name], forPreviews[name]];

      if (value === undefined) return `${name}=${other ?? ""} (Previews only)`;

      return value === other ? `${name}=${value}` : `${name}=${value} (${other === undefined ? "not on Previews" : `Previews: ${other}`})`;
    })
    .join(" · ");
}

/**
 * The Plan as a person reads it: `+` created for the Project, `=` kept
 * with its reason (borrowed, shared), `~` changed. A later deploy shows
 * only what changes. Returns how many lines it took.
 */
export function printPlan(invocation: Invocation, given: Plan, context: PlanContext): number {
  invocation.io.hiding?.learnPlan(given);

  // Names come from Azure (an existing group, registry or Environment): never a control character on the screen.
  const plan: Plan = { ...given, items: given.items.map((item) => ({ ...item, name: plain(item.name) })) };
  // A kept VNet new subnets go into stays on the Plan, so they read as going into it.
  const newSubnets = plan.items.some((item) => item.kind === "subnet" && item.action === "create");
  const { stage } = plan;

  // A Preview's Plan always names production's Environment and registry it runs in, a Preview group someone else made (borrowed), and what it makes or changes besides.
  // An App whose value changed in Azure is kept as Azure has it with nothing written still has its row.
  const drifted = (item: PlanItem) => (item.drift ?? []).length > 0;

  const changed = plan.items.filter((item) =>
    stage.kind === "preview"
      ? item.kind === "environment" || item.kind === "registry" || item.action !== "keep" || drifted(item) || (item.kind === "resource-group" && item.ownership !== "owned")
      : context.first
        ? !(item.kind === "provider" && item.action === "keep")
        : item.action !== "keep" || drifted(item) || (newSubnets && item.kind === "virtual-network"),
  );

  // A Preview's Plan names production's Environment and registry first, then what the Preview makes.
  const productions = (item: PlanItem) => (stage.kind === "preview" && (item.kind === "environment" || item.kind === "registry") ? 0 : 1);
  const shown = withoutRoles(changed).toSorted((one, other) => productions(one) - productions(other));
  const logins = (plan.registrations ?? []).filter((row) => context.first || row.action !== "keep" || row.approval !== undefined);
  const newEnvironment = plan.items.some((item) => item.kind === "environment" && item.action === "create");
  const tags = createdTagsText(tagsCreated(plan.items));
  const nameWidth = Math.max(0, ...shown.map((item) => item.name.length + (item.kind === "registry" && item.action === "create" ? 8 : 0))) + 2;

  return holdAboveQuestion(
    invocation.io,
    <Box flexDirection="column">
      <Line> </Line>
      <PlanRow>
        <Styled bold>Plan</Styled>
        <Dim>{context.first ? `  first deploy of ${plan.apps?.join(", ") ?? plan.app} → ` : `  ${plan.apps?.join(", ") ?? plan.app} → `}</Dim>
        <Styled hue="blue" bold>
          {stage.kind === "preview" ? `Preview of ${plain(stage.branch)}` : "production"}
        </Styled>
        {context.first || stage.kind === "preview" ? <Dim>{`  · ${context.subscriptionName} · ${context.regionName}`}</Dim> : ""}
      </PlanRow>
      {changed.length === 0 && logins.length === 0 ? (
        <PlanRow>
          {/* Where CI's section has rows, they may change Azure: the line names the App alone. */}
          <Dim>{context.ci !== undefined && ciSectionHasRows(withoutDeployRows(context.ci, plan)) ? "= the app doesn't change" : "= nothing in Azure changes"}</Dim>
        </PlanRow>
      ) : null}
      {shown.map((item) => (
        <Box key={item.id}>{planRow(plan, item, { ...context, nameWidth })}</Box>
      ))}
      {logins.map((row) => (
        <Box key={row.id} flexDirection="column">
          {context.first || row.action !== "keep" ? <RegistrationRow row={row} /> : null}
          <ApprovalRow row={row} previews={plan.stage.kind === "preview"} />
        </Box>
      ))}
      {tags === "" ? null : (
        <Row>
          <Dim>Tags on everything created: </Dim>
          {plain(tags)}
        </Row>
      )}
      {context.notices.map((notice, index) => (
        <NoticeRow key={`${notice.kind}-${String(index)}`} notice={notice} railpack={context.railpack} columns={columnsNow(invocation.io) ?? 120} />
      ))}
      {context.ci === undefined ? null : <CiSectionLines section={withoutDeployRows(context.ci, plan)} width={planLabelWidth} />}
      {context.first && newEnvironment ? (
        <Box flexDirection="column">
          <Line> </Line>
          <Row>
            <Dim>The image builds while the Environment is created. Later deploys skip the Environment.</Dim>
          </Row>
        </Box>
      ) : null}
      {context.first ? (
        <Row>
          <Dim>To change how azine names resources in new Projects, run azine defaults.</Dim>
        </Row>
      ) : null}
      <Line> </Line>
    </Box>,
  );
}

/** CI's section without the rows the deploy's own name: the Preview group the deploy finds or makes for its env holder. */
function withoutDeployRows(section: CiSection, plan: Plan): CiSection {
  const previewGroup = plan.items.some((item) => item.kind === "preview-group");

  return { ...section, items: section.items.filter((item) => !(previewGroup && item.kind === "preview-group")) };
}

/**
 * `Deploy to production? (Y/n)`, asked only when the Plan creates or
 * deletes. No goes back with `back`, given the lines the question left; without
 * it (nothing to go back to) no cancels with "Nothing was created.", as
 * ctrl+c always does.
 */
export async function confirmDeploy(invocation: Invocation, stage: Stage, gone: readonly string[], back: ((lines: number) => WentBackOver) | null): Promise<"deploy" | WentBackOver> {
  const question = stage.kind === "preview" ? `Deploy the Preview of ${plain(stage.branch)}?` : productionQuestion(gone);

  if (back === null) {
    await confirm(invocation.io, question, nothingCreated());

    return "deploy";
  }

  if (await confirmOrBack(invocation.io, question, nothingCreated())) return "deploy";

  return back(lineCount(invocation.io, wentBackLine(question)));
}

/**
 * The production deploy's question; with Apps gone from Azure it names
 * them first: `api is gone from Azure. Make
 * it again and deploy to production?`, `api and seed are gone from Azure.
 * Make them again and deploy to production?`.
 */
export function productionQuestion(gone: readonly string[]): string {
  if (gone.length === 0) return "Deploy to production?";

  return `${goneFromAzure(gone)}. Make ${gone.length === 1 ? "it" : "them"} again and deploy to production?`;
}

/** `api is gone from Azure`, `api, seed and web are gone from Azure`. */
export function goneFromAzure(gone: readonly string[]): string {
  const names = gone.map(plain);
  const listed = names.length === 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;

  return `${listed} ${names.length === 1 ? "is" : "are"} gone from Azure`;
}

/** A Plan that creates and deletes nothing goes ahead without a question, and says so; a Preview's that only makes again an App gone from Azure says that instead. */
export function printNoQuestion(invocation: Invocation, recreated = false): void {
  printLines(invocation.io, <Row>{<Dim>{recreated ? "Only what was gone from Azure is made again, so no question." : "Nothing to create or delete, so no question."}</Dim>}</Row>);
}

/** A notice about env keys, which names them. */
type EnvNotice = Extract<DeployNotice, { kind: "env-missing" | "env-not-shell-name" }>;

/**
 * The keys a notice names, as many as fit in `width` characters, the rest
 * counted: `SENTRY_DSN (.env) · STRIPE_KEY (.env.example) · 3 more`.
 */
function fittedKeys(keys: EnvNotice["keys"], width: number): string {
  return fitted(
    keys.map((key) => ("file" in key ? `${plain(key.name)} (${key.file})` : plain(key.name))),
    width,
  );
}

/** Names joined with ` · `, as many as fit in `width` characters, the rest counted: `a · b · 3 more`. */
function fitted(named: string[], width: number): string {
  for (let shown = named.length; shown > 1; shown -= 1) {
    const text = [...named.slice(0, shown), ...(shown < named.length ? [`${named.length - shown} more`] : [])].join(" · ");

    if (text.length <= width) return text;
  }

  return [named[0] ?? "", ...(named.length > 1 ? [`${named.length - 1} more`] : [])].join(" · ");
}

/**
 * What the Plan says of each notice under its rows: a row under the
 * `label` of what it is about, a row of its `own` in `NoticeRow`, or
 * nothing (`elsewhere`): another line of the deploy says it, only `--json`
 * has it, or no Plan gives it. Every kind is here, so a new one can't go
 * unsaid, or under another one's label, unseen.
 */
const underPlan: Record<DeployNotice["kind"], { label: string } | "own" | "elsewhere"> = {
  "address-changed-in-azure": { label: "Env" },
  "address-not-deployed": { label: "Env" },
  "address-range-overlap": "own",
  "app-not-listed": { label: "App" },
  // Unchanged Apps are their Plan rows, each kept.
  "apps-unchanged": "elsewhere",
  "azure-details-removed": "elsewhere",
  "ci-offer": "elsewhere",
  "ci-update-needed": "elsewhere",
  "ci-workflow-left": "elsewhere",
  "copy-network": { label: "Network" },
  "drift-ci": "elsewhere",
  "drift-taken": "elsewhere",
  "endpoint-approval": { label: "Approval" },
  "env-local-address": { label: "Env" },
  "env-missing": "own",
  // Said at the deploy's end, with the command that sets them.
  "env-no-value": "elsewhere",
  "env-not-shell-name": "own",
  "env-scope-default": "own",
  "environment-name-taken": { label: "Environment" },
  "environment-outside-vnet": { label: "Network" },
  "framework-disagrees": { label: "Framework" },
  // Said under Detected.
  "framework-unknown": "elsewhere",
  "image-tag-moved": "elsewhere",
  "jobs-not-in-preview": "own",
  // Said under Detected.
  "library-skipped": "elsewhere",
  "local-build-ignored": "elsewhere",
  "local-file-changed": "elsewhere",
  "local-file-completed": "elsewhere",
  "local-file-keep": "elsewhere",
  "local-file-tracked": "elsewhere",
  // Said on the Build line and the Building row.
  "lockfile-not-used": "elsewhere",
  "network-default": "elsewhere",
  "networks-unseen": { label: "Network" },
  "new-copy": "elsewhere",
  "pr-comment-failed": "elsewhere",
  "preview-default": "elsewhere",
  "preview-group-saved": "own",
  "preview-images-unreachable": "elsewhere",
  "preview-keys-missing": { label: "Env" },
  "preview-people": { label: "Previews" },
  "prune-skipped-recent": "elsewhere",
  "redirect-uri-kept": "elsewhere",
  "redirect-uri-needed": "elsewhere",
  "repository-public": { label: "GitHub" },
  "sign-in-approval-needed": "elsewhere",
  "sign-in-grant-refused": "elsewhere",
  "sign-in-keys-refused": "elsewhere",
  "staging-image-kept": "elsewhere",
  "tag-replaced": { label: "Tags" },
  "tags-not-set": { label: "Tags" },
  // Above the deploy, before what it asks.
  "azine-version": "elsewhere",
  "timers-off": "elsewhere",
  "visibility-unknown": { label: "GitHub" },
};

/**
 * A deploy's notice under the Plan's rows, in its columns:
 * `! env  in your files, not in Azure: SENTRY_DSN (.env) · STRIPE_KEY (.env.example) · add them with azine env push`,
 * the command on a line of its own when even one key leaves it no room;
 * or keys that aren't shell names with why on a line of its own (naming
 * the build for a Railpack App). Key names only, as many as the
 * terminal's width holds.
 */
function NoticeRow({ notice, railpack, columns }: { notice: DeployNotice; railpack: boolean; columns: number }) {
  if (notice.kind === "env-not-shell-name") return <NotShellNamesRow keys={notice.keys} railpack={railpack} columns={columns} />;

  if (notice.kind === "address-range-overlap") return <OverlapRow range={notice.range} overlaps={notice.overlaps} columns={columns} />;

  // Keys an agent's deploy uploaded went to Production alone: one line, under no label.
  if (notice.kind === "env-scope-default") {
    // Wrapped under its own first word, as a sentence too long for the terminal goes on.
    return (
      <Box>
        <Text>
          {"  "}
          <Styled hue="yellow">{"! "}</Styled>
        </Text>
        <Box flexShrink={1}>
          <Text>{plain(notice.message)}</Text>
        </Box>
      </Box>
    );
  }

  // A Preview's jobs left out, or the Preview group's name saved for later: a plain line under its rows, as nothing is wrong.
  if (notice.kind === "jobs-not-in-preview" || notice.kind === "preview-group-saved") {
    return (
      <Row>
        <Dim>{notice.message}</Dim>
      </Row>
    );
  }

  if (notice.kind !== "env-missing") {
    const said = underPlan[notice.kind];

    return said === "own" || said === "elsewhere" ? null : <LabelledNoticeRow label={said.label} message={notice.message} />;
  }

  const [indent, mark, label, gap, hint] = ["  ", "! ", "Env".padEnd(planLabelWidth), " · ", "add them with "];
  // Of several Apps, whose keys they are, and the command for that App.
  const app = notice.app === undefined ? null : plain(notice.app);
  const lead = `in your files, not in Azure${app === null ? "" : ` for ${app}`}: `;
  const pushCommand = `azine env push${app === null ? "" : ` --app ${app}`}`;
  // One column spare, so the line never reaches the terminal's last column and wraps.
  const room = columns - [indent, mark, label, lead].join("").length - 1;
  const tail = [gap, hint, pushCommand].join("").length;
  const inline = fittedKeys(notice.keys, room - tail);
  const fits = inline.length + tail <= room;

  const command = (
    <>
      {hint}
      <Key>{pushCommand}</Key>
    </>
  );

  const head = (
    <>
      {indent}
      <Styled hue="yellow">{mark}</Styled>
      {label}
      {lead}
    </>
  );

  if (fits) {
    return (
      <Text>
        {head}
        {`${inline}${gap}`}
        {command}
      </Text>
    );
  }

  return (
    <Box flexDirection="column">
      <Text>
        {head}
        {fittedKeys(notice.keys, room)}
      </Text>
      <Text>
        {" ".repeat([indent, mark, label].join("").length)}
        {command}
      </Text>
    </Box>
  );
}

/**
 * `! env  not shell names: MY.KEY · OTHER-KEY`, and under it that an app
 * started through `sh` won't see them: uploaded all the same. For a
 * Railpack App, a build run through `sh` (`npm run build`) too. The why
 * wraps under itself on a narrow terminal.
 */
function NotShellNamesRow({ keys, railpack, columns }: { keys: EnvNotice["keys"]; railpack: boolean; columns: number }) {
  const missedBy = railpack ? "builds and apps run through sh (npm run build, npm start, a shell-form CMD)" : "apps started through sh (npm start, a shell-form CMD)";
  const [indent, mark, label, lead] = ["  ", "! ", "Env".padEnd(planLabelWidth), "not shell names: "];
  const under = [indent, mark, label].join("").length;
  // One column spare, so the line never reaches the terminal's last column and wraps.
  const room = columns - under - lead.length - 1;

  return (
    <Box flexDirection="column">
      <Text>
        {indent}
        <Styled hue="yellow">{mark}</Styled>
        {label}
        {`${lead}${fittedKeys(keys, room)}`}
      </Text>
      {wrap(`${missedBy} won't see ${keys.length === 1 ? "it" : "them"}`, Math.max(20, columns - under - 1)).map((line) => (
        <Text key={line}>
          {" ".repeat(under)}
          <Dim>{line}</Dim>
        </Text>
      ))}
    </Box>
  );
}

/** The region's display name and the subscription's name for the Plan's header. */
export async function planNames(arm: ArmClient, subscription: string, region: string, known: { subscriptionName?: string | undefined; regionNames: Map<string, string> }): Promise<{ subscriptionName: string; regionName: string }> {
  const regions = known.regionNames.has(region) ? known.regionNames : await regionNames(arm, subscription).catch(() => new Map<string, string>());

  return { subscriptionName: known.subscriptionName ?? (await subscriptionName(arm, subscription)), regionName: regions.get(region) ?? region };
}

/** What a person does about the Project's deploy already running: watch it, or cancel it and deploy. */
type RunningAnswer = "watch" | "cancel";

/** The deploy (or destroy) already running, as the question names it. */
type Running = { operation: "deploy" | "destroy"; app: string; step: string; started: string };

function RunningQuestion({ running, finish, back }: { running: Running; finish: Finish<RunningAnswer>; back: (() => void) | undefined }) {
  const [answer, setAnswer] = useState<RunningAnswer | null>(null);
  const question = `A ${running.operation} of ${plain(running.app)} is already running on this machine.`;

  useCancel(finish.cancel);

  useInput((input, key) => {
    if (answer !== null) return;

    if (key.escape) back?.();

    const picked = input === "a" ? "watch" : input === "c" ? "cancel" : null;

    if (picked === null) return;

    setAnswer(picked);
    finish.done(picked);
  });

  if (answer !== null) {
    return (
      <Line mark="ok">
        {`${question} `}
        <Styled hue="cyan">{answer === "watch" ? "watch" : "cancel and deploy"}</Styled>
      </Line>
    );
  }

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        {`${question} `}
        <Dim>{`${running.step} · started ${running.started}`}</Dim>
      </Line>
      <Text>
        {"      "}
        <Styled hue="blue" bold>
          [a]
        </Styled>
        {` watch the running ${running.operation} · `}
        <Styled hue="red" bold>
          [c]
        </Styled>
        {" cancel it and deploy again"}
        {back === undefined ? "" : <Dim>{"   esc back"}</Dim>}
      </Text>
    </Box>
  );
}

/** A second deploy at a terminal while the Project's deploy runs on this machine: watch it, or cancel it and deploy again. */
export async function askAboutRunning(invocation: Invocation, running: Running, leave: WentBack | undefined): Promise<RunningAnswer> {
  return askOrBack<RunningAnswer>(invocation.io, (finish, back) => <RunningQuestion running={running} finish={finish} back={back} />, nothingCreated(), leave);
}

/** A deploy cancelled from outside its watch (`azine cancel`, a second deploy's c): where it stopped, that what it made is kept, and its log. */
export function printCancelledDeploy(io: Invocation["io"], cancelled: { operation: "deploy" | "destroy"; step: string; log: string; next: string }): void {
  printLines(
    io,
    <Box flexDirection="column">
      <Line mark="ok">
        {`${cancelled.operation === "destroy" ? "Destroy" : "Deploy"} cancelled at ${cancelled.step}. `}
        <Dim>{cancelled.next}</Dim>
      </Line>
      <Text>
        <Dim>{"    Log  "}</Dim>
        {cancelled.log}
      </Text>
    </Box>,
  );
}

/** `! Network  couldn't see VNets outside shop: …`, `! Approval  the private endpoint to … needs approval from its owner …`: a network notice under the Plan's rows, as the engine words it. */
function LabelledNoticeRow({ label, message }: { label: string; message: string }) {
  // A notice is never cut: it goes on under its own column.
  return (
    <WholeRow
      head={
        <>
          {"  "}
          <Styled hue="yellow">{"! "}</Styled>
          {label.padEnd(planLabelWidth)}
        </>
      }
      lead={4 + planLabelWidth}
      under={4}
    >
      {plain(message)}
    </WholeRow>
  );
}

/**
 * `! Network  address range 10.40.0.0/15 overlaps other (10.40.0.0/24) · hub-peer (10.41.0.0/24) · 2 more`:
 * as many of the networks it overlaps as fit the line, the rest counted, as the env rows do with keys.
 */
function OverlapRow({ range, overlaps, columns }: { range: string; overlaps: { source: string; prefix: string }[]; columns: number }) {
  const lead = `address range ${range} overlaps `;
  // One column spare, so the line never reaches the terminal's last column and wraps.
  const room = columns - ["  ", "! ", "Network".padEnd(planLabelWidth), lead].join("").length - 1;
  const named = overlaps.map((entry) => `${plain(entry.source === "declared" ? "a range declared taken" : nameOf(entry.source))} (${entry.prefix})`);

  return (
    <Text>
      {"  "}
      <Styled hue="yellow">{"! "}</Styled>
      {"Network".padEnd(planLabelWidth)}
      {`${lead}${fitted(named, room)}`}
    </Text>
  );
}

/** The line while the rights check waits for a role Azure hasn't applied yet. */
export function grantWaitLine(group: string): string {
  return `Waiting for Azure to apply the role you were given at ${group}…`;
}

/** The turning line of a read for a Plan (`planReading`): deploy's and ci init's. */
export const readingPlanLine = "Reading Azure for the Plan…";

/**
 * What a log entry says of a wait for a grant, read by the engine's own
 * schema (`grantWaitEvent`): the group the rights check starts waiting at
 * (`rights.waiting`), null once the grant applied (`rights.applied`),
 * undefined for any other entry.
 */
export function grantWaitOf(entry: LogEntry): string | null | undefined {
  const said = grantWaitEvent.safeParse(entry).data;

  if (said === undefined) return undefined;

  return said.event === "rights.waiting" ? said.group : null;
}

/** What a screen follows the engine's log through: a deploy's log, the driver's log tail, or a command's `LogFeed`. */
type LogSource = { subscribe: (listener: (entry: LogEntry) => void) => () => void };

/** What the screen says while it reads Azure for the Plan: `readingPlanLine`, or the waiting line while the rights check waits for a grant (`rights.waiting` until `rights.applied`). */
function PlanReading({ log }: { log: LogSource }) {
  const [group, setGroup] = useState<string | null>(null);

  useEffect(
    () =>
      log.subscribe((entry) => {
        const said = grantWaitOf(entry);

        if (said !== undefined) setGroup(said);
      }),
    [log],
  );

  return <>{group === null ? readingPlanLine : grantWaitLine(group)}</>;
}

/** `readingPlanLine` as the turning line of a read for the Plan shows it, the waiting line in its place while a grant is waited for. */
export function planReading(log: LogSource): ReactNode {
  return <PlanReading log={log} />;
}

/**
 * Off a terminal and without --json, the waiting line printed once for
 * each grant the rights check starts waiting for, as `log` hands its
 * entries on (not again for the same wait's reads); nothing at a
 * terminal, whose screen shows the wait, or with --json. Returns a
 * function that stops it.
 */
export function printGrantWaits(invocation: Invocation, log: LogSource): () => void {
  if (invocation.interactive || invocation.json) return () => undefined;

  return log.subscribe((entry) => {
    const at = grantWaitOf(entry);

    if (at !== undefined && at !== null) printLines(invocation.io, <Line mark="step">{grantWaitLine(at)}</Line>);
  });
}

/**
 * Waits on `work`, a read for the Plan: at a terminal under its turning
 * line (`planReading`); without one and without --json, the waiting line
 * printed once when the rights check starts waiting for a grant; with
 * --json, nothing besides the envelope.
 */
export async function whileReadingPlan<T>(invocation: Invocation, log: LogSource, work: Promise<T>): Promise<T> {
  if (invocation.interactive) return whileWorking(invocation.io, planReading(log), work);

  const stop = printGrantWaits(invocation, log);

  try {
    return await work;
  } finally {
    stop();
  }
}

/** The linked subscription's name, and its regions' names by region. */
type LinkedNames = [string, Map<string, string>];

export function linkedNames(arm: ArmClient, subscription: string): Promise<LinkedNames> {
  return Promise.all([subscriptionName(arm, subscription), regionNames(arm, subscription).catch(() => new Map<string, string>())]);
}
