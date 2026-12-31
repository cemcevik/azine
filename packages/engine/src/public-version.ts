// What counts as a public release: one rule for every gate that asks it.
// The CLI's release script (`--publish`), telemetry's
// default and the Worker's released-user count all read it, so a build one
// of them treats as a test build no other counts as a real user's. It lives in
// the engine, which each of them can import. azine-action's install.sh writes
// the rule again in bash, as the action has no engine to call: a change here
// goes there too.

/**
 * A version's parts: `major.minor.patch`, then a prerelease (`-dev.3`,
 * `-rc.1`) if any; build metadata (`+…`) aside. Both rules below read it,
 * so they never disagree on what a version is.
 */
const versionParts = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Whether `version` is a public release: 0.1.0, the first public version, or
 * later, and no prerelease. A prerelease (`-dev.<n>`, `-rc.<n>`) of any version
 * is a test build; so is anything that isn't a version.
 */
export function isPublicVersion(version: string): boolean {
  const parts = versionParts.exec(version);

  if (parts === null || parts[4] !== undefined) return false;

  const [major, minor] = [Number(parts[1]), Number(parts[2])];

  return major > 0 || minor >= 1;
}

/** Whether `version` is a prerelease (`-dev.<n>`, `-rc.<n>`): a `-` part after its numbers, before any build metadata. */
export function isPrerelease(version: string): boolean {
  return versionParts.exec(version)?.[4] !== undefined;
}
