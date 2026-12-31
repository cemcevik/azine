// Compiles azine into one binary: bun build.ts <outfile> [<target> <version>].
// The release script (release.ts) passes one of the eight release targets
// (targets.ts: linux-x64, linux-arm64-musl, win32-arm64, …) and the version
// the release is named after (a run's prerelease is <version>-dev.<n>), built
// in as `azineVersion`. The target `native` builds for this machine with a
// version, named as the release the runner installs.
//
// Ink imports react-devtools-core only when DEV=true and the package is
// installed; the bundler follows that import regardless, so it gets an
// empty module here instead of a binary that fails to start.
//
// React picks its development or production build by NODE_ENV as it is
// bundled, and the development one prints its warnings on the person's
// screen: every binary gets the production one.
import { join } from "node:path";

import { releaseTarget, releaseTargets } from "./targets.ts";

const outfile = process.argv[2] ?? join(import.meta.dir, "dist", "azine");
const [target, version] = process.argv.slice(3);

const release = target === undefined || target === "native" ? undefined : releaseTarget(target);

if (target !== undefined && target !== "native" && release === undefined) throw new Error(`build.ts builds for ${releaseTargets.map((each) => each.name).join(", ")} or native (this machine), not ${target}`);

const result = await Bun.build({
  entrypoints: [join(import.meta.dir, "src", "main.ts")],
  compile: release === undefined ? { outfile } : { outfile, target: release.bun },
  define: { "process.env.NODE_ENV": JSON.stringify("production"), ...(version !== undefined && { "globalThis.AZINE_RELEASE_VERSION": JSON.stringify(version) }) },
  minify: true,
  plugins: [
    {
      name: "no-react-devtools",
      setup(build) {
        build.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: "react-devtools-core", namespace: "no-react-devtools" }));
        build.onLoad({ filter: /.*/, namespace: "no-react-devtools" }, () => ({ contents: "export default {};", loader: "js" }));
      },
    },
  ],
});

for (const log of result.logs) console.error(log);

process.exitCode = result.success ? 0 : 1;
