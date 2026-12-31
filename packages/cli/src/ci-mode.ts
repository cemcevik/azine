/** Whether azine runs on a GitHub Actions runner: CI mode. */
export function inCiMode(env: Record<string, string | undefined>): boolean {
  return env.GITHUB_ACTIONS === "true";
}
