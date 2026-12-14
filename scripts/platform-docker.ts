// A stand-in `docker` for Platform tests (scripts/platform-tests.ts compiles it
// into a program of its own): it answers the three probes azine's local
// build makes before it runs Railpack (packages/cli/src/build/docker.ts:
// the context's endpoint, the server's version, buildx's version), so a
// runner without a Linux Docker reaches Railpack. Anything else fails.

const [first = "", second = ""] = process.argv.slice(2);

const answers = new Map([
  ["context inspect", "unix:///var/run/docker.sock"],
  ["version --format", "27.0.0"],
  ["buildx version", "v0.19.0 (Platform tests' stand-in)"],
]);

const answer = answers.get(`${first} ${second}`);

if (answer === undefined) {
  console.error(`Platform tests' stand-in docker doesn't run: docker ${process.argv.slice(2).join(" ")}`);
  process.exit(1);
}

console.log(answer);
