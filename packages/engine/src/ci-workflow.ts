import { AzineError } from "./errors.ts";
import { isGuid } from "./names.ts";

// The workflow `ci init` writes: a pure function of the Project's `ci`
// settings and the CI identities' IDs, so `ci init` and `ci update` write the
// same file.

/** Where the workflow lives, from the repository's root. */
export const ciWorkflowPath = ".github/workflows/azine.yml";

/** An exact azine version, as the workflow pins it: semver, a prerelease allowed. */
const exactVersion = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** A `version:` line: its value, quoted or not, then an optional comment. */
const versionLine = /^[ \t]*version:[ \t]*(?:"([^"]*)"|'([^']*)'|([^\s#]*))[ \t]*(?:#.*)?$/m;

/**
 * The azine version a workflow pins, from its first `version:` line (the
 * one `ciWorkflow` writes): null without
 * one, or when its value isn't a semver version.
 */
export function pinnedAzineVersion(workflow: string): string | null {
  const line = versionLine.exec(workflow);
  const value = line === null ? null : (line[1] ?? line[2] ?? line[3] ?? null);

  return value !== null && exactVersion.test(value) ? value : null;
}

/**
 * The workflow with its first `version:` line pinning azine `version`
 * instead (the bump edits that line alone),
 * its quotes and comment kept; as it is without one.
 */
export function withPinnedVersion(workflow: string, version: string): string {
  return workflow.replace(versionLine, (line, doubled?: string, single?: string, bare?: string) => {
    const value = doubled ?? single ?? bare ?? "";
    const at = line.indexOf(":") + 1;

    return value === "" ? line : line.slice(0, at) + line.slice(at).replace(value, version);
  });
}

/** The runner label `ci init` writes when `--runner` names none. */
export const defaultRunner = "ubuntu-latest";

/**
 * Every action the workflow uses, pinned to a commit, with its release tag
 * in a comment after it so a reader (and Dependabot, which updates the two
 * together) sees the version: actions/checkout v7.0.1, its tag's commit as
 * GitHub's API answered on 2026-11-28
 * (`GET /repos/actions/checkout/git/ref/tags/v7.0.1`); azine's action at its
 * own release tag.
 */
export const workflowActions = {
  checkout: { uses: "actions/checkout", sha: "3d3c42e5aac5ba805825da76410c181273ba90b1", tag: "v7.0.1" },
  azine: { uses: "cemcevik/azine-action", sha: "404c7fd339ab3e334a98c7b6b5940250a71c7df5", tag: "v1.0.3" },
} as const;

/**
 * The GitHub secrets a Template's workflow reads its deployment from, in
 * the order they are saved. Each ID is a secret of its own: GitHub hides a
 * secret's whole value in a log, not a field read out of one (observed
 * 2026-12-31).
 */
export const ciSecretNames = {
  tenantId: "AZINE_TENANT_ID",
  production: "AZINE_CLIENT_ID",
  preview: "AZINE_PREVIEW_CLIENT_ID",
  localFile: "AZINE_LOCAL_FILE",
} as const;

export type CiSecretName = (typeof ciSecretNames)[keyof typeof ciSecretNames];

/** What the workflow is written from. */
export type CiWorkflowInput = {
  /** azine's version, pinned exactly. */
  version: string;
  /** The repository's default branch: a push to it deploys production. */
  defaultBranch: string;
  /** The repository's numeric GitHub ID: the jobs run in it alone. */
  repositoryId: number;
  /** `ci.runner`: one runner label. */
  runner: string;
  /** The Project's folder from the repository's root, `""` at the root: azine runs there. */
  folder: string;
} & CiWorkflowDeployment;

/** Where the workflow deploys: the IDs in the file, or for a Template the names of the GitHub secrets that hold them (`ciSecretNames`), so the file says nothing of the deployment. */
type CiWorkflowDeployment =
  | {
      secrets?: false;
      /** The Entra tenant the CI identities are in. */
      tenantId: string;
      /** Production's CI identity. */
      production: { clientId: string };
      /** The Previews' CI identity; null when pull requests get no Preview (`previews: off`). */
      previews: { clientId: string } | null;
    }
  | { secrets: true; previews: boolean };

/** A runner label as `--runner` takes it: one GitHub runner label, which the workflow holds as it is. */
const runnerLabel = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** Why `label` can't be the workflow's runner, or null when it can. */
export function runnerLabelProblem(label: string): string | null {
  return runnerLabel.test(label) ? null : "one runner label: letters, digits, '-', '_' and '.', starting with a letter or digit";
}

/** A value the YAML holds as it is: only these characters go in unquoted. */
const plainScalar = /^[A-Za-z0-9._/-]+$/;

/** A branch for `on.push.branches`: GitHub reads it as a pattern, so its pattern characters are escaped (GitHub's "Filter pattern cheat sheet"). */
function branchPattern(branch: string): string {
  if (plainScalar.test(branch)) return branch;

  return JSON.stringify(branch.replaceAll(/[*?+[\]!\\]/g, (character) => `\\${character}`));
}

/** The Project's folder as `working-directory` takes it; a folder with other characters is quoted. */
function folderValue(folder: string): string {
  return plainScalar.test(folder) ? folder : JSON.stringify(folder);
}

function checked(input: CiWorkflowInput): void {
  const ids = input.secrets === true ? [] : [input.tenantId, input.production.clientId, ...(input.previews === null ? [] : [input.previews.clientId])];

  const wrong = [
    ...ids.filter((id) => !isGuid(id)),
    ...(exactVersion.test(input.version) ? [] : [input.version]),
    ...(Number.isSafeInteger(input.repositoryId) && input.repositoryId > 0 ? [] : [String(input.repositoryId)]),
    ...(runnerLabelProblem(input.runner) === null ? [] : [input.runner]),
  ];

  if (wrong.length > 0) throw new AzineError("INTERNAL_ERROR", `azine's workflow can't hold ${wrong.join(", ")}`);
}

/** What the jobs' steps name of the deployment: the IDs the action signs in with, the Previews' null without any, and the variables azine itself needs. */
type Deployment = { tenantId: string; production: string; preview: string | null; variables: string[] };

function deploymentOf(input: CiWorkflowInput): Deployment {
  if (input.secrets !== true) return { tenantId: input.tenantId, production: input.production.clientId, preview: input.previews?.clientId ?? null, variables: [] };

  const secret = (name: CiSecretName) => `\${{ secrets.${name} }}`;
  const { tenantId, production, preview, localFile } = ciSecretNames;

  return { tenantId: secret(tenantId), production: secret(production), preview: input.previews ? secret(preview) : null, variables: [`          ${localFile}: ${secret(localFile)}`] };
}

/**
 * The workflow: production on a push to the default branch; with
 * Previews, a Preview for each pull request opened, synchronized or
 * reopened and its removal once closed, forks and Dependabot skipped
 * quietly (no OIDC token for them). In a copy of the repository every job
 * is skipped, as GitHub runs a copied workflow too: a repository made from
 * a template starts with a push
 * (https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows).
 * Production queues; a pull request's
 * newer run cancels its older one. The run's token may read the code and
 * ask for an OIDC token; the jobs that run azine may also write the pull
 * request's comment; nothing else.
 *
 * "View deployment" comes from a job of its own after the Preview's:
 * a job naming an environment signs in with an `environment:` subject,
 * which the Previews' trust rule (`pull_request`) doesn't match, so the
 * job that signs in names none.
 */
export function ciWorkflow(input: CiWorkflowInput): string {
  checked(input);

  const { checkout, azine } = workflowActions;
  const runner = input.runner;
  const { tenantId, production: productionId, preview: previewId, variables } = deploymentOf(input);

  const steps = (clientId: string) => [
    `      - uses: ${checkout.uses}@${checkout.sha} # ${checkout.tag}`,
    "        with:",
    "          persist-credentials: false",
    `      - uses: ${azine.uses}@${azine.sha} # ${azine.tag}`,
    "        with:",
    `          version: "${input.version}"`,
    `          client-id: ${clientId}`,
    `          tenant-id: ${tenantId}`,
  ];

  // The repository's ID stays through a rename and is never another's. The context has it as a string
  // (https://docs.github.com/en/actions/reference/workflows-and-actions/contexts), and a skipped job leaves the run a success (observed 2026-12-31).
  const here = `github.repository_id == '${String(input.repositoryId)}'`;
  const pullRequest = "github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]'";
  // azine runs in the Project's folder; the "View deployment" job has no checkout, so the jobs that run azine name it each.
  const defaults = input.folder === "" ? [] : ["    defaults:", "      run:", `        working-directory: ${folderValue(input.folder)}`];
  const prConcurrency = ["    concurrency:", "      group: azine-pr-${{ github.event.pull_request.number }}", "      cancel-in-progress: true"];
  // A job's permissions replace the workflow's, so the jobs writing the pull request's comment name all three.
  const commenting = ["    permissions:", "      contents: read", "      id-token: write", "      pull-requests: write"];
  // The branch reaches the shell as a variable: GitHub expands ${{ }} into the line before the shell reads it, so a branch named $(…) would run.
  const branchVariable = "          BRANCH: ${{ github.head_ref }}";

  const header = [
    "# azine deploys this Project from here: production on a push to",
    `# ${input.defaultBranch}${previewId === null ? "." : ", a Preview for each pull request, removed once it closes."}`,
    "# Written by azine ci init; run it again to write it anew.",
    "# Its jobs run only in this repository: a copy gets its own with azine ci init.",
    "name: azine",
    "",
    "on:",
    "  push:",
    `    branches: [${branchPattern(input.defaultBranch)}]`,
    ...(previewId === null ? [] : ["  pull_request:", "    types: [opened, synchronize, reopened, closed]"]),
    "",
    "permissions:",
    "  contents: read",
    "  id-token: write",
    "",
    "jobs:",
  ];

  const production = [
    "  production:",
    `    if: ${here} && github.event_name == 'push'`,
    `    runs-on: ${runner}`,
    ...commenting,
    "    concurrency:",
    "      group: azine-production",
    "      cancel-in-progress: false",
    ...defaults,
    "    steps:",
    ...steps(productionId),
    // The variables of a step reach that step alone, so nothing else of the job sees the local file.
    ...(variables.length === 0 ? ["      - run: azine deploy --prod --confirm-prod --all --yes"] : ["      - env:", ...variables, "        run: azine deploy --prod --confirm-prod --all --yes"]),
  ];

  const previews =
    previewId === null
      ? []
      : [
          "",
          "  preview:",
          `    if: ${here} && github.event_name == 'pull_request' && github.event.action != 'closed' && ${pullRequest}`,
          `    runs-on: ${runner}`,
          ...commenting,
          ...prConcurrency,
          ...defaults,
          "    outputs:",
          "      url: ${{ steps.deploy.outputs.url }}",
          "    steps:",
          ...steps(previewId),
          "      - id: deploy",
          "        env:",
          ...variables,
          branchVariable,
          '        run: azine deploy --preview --branch "$BRANCH" --all --yes',
          "",
          "  preview-url:",
          // Skipped with the Preview's job too: a condition that names no status function also needs the jobs before it to succeed
          // (https://docs.github.com/en/actions/reference/workflows-and-actions/expressions, "Status check functions").
          "    needs: preview",
          `    if: ${here}`,
          `    runs-on: ${runner}`,
          "    permissions: {}",
          "    environment:",
          "      name: preview",
          "      url: ${{ needs.preview.outputs.url }}",
          "    steps:",
          "      - env:",
          "          URL: ${{ needs.preview.outputs.url }}",
          '        run: echo "Preview at $URL"',
          "",
          "  preview-remove:",
          `    if: ${here} && github.event_name == 'pull_request' && github.event.action == 'closed' && ${pullRequest}`,
          `    runs-on: ${runner}`,
          ...commenting,
          ...prConcurrency,
          ...defaults,
          "    steps:",
          ...steps(previewId),
          "      - env:",
          ...variables,
          branchVariable,
          '        run: azine preview rm --branch "$BRANCH" --yes',
        ];

  return `${[...header, ...production, ...previews].join("\n")}\n`;
}
