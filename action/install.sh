#!/usr/bin/env bash
# azine-action's one step: downloads azine's binary for the
# runner (Linux X64 or ARM64) from azine's releases at the
# version asked for, gzipped when the release has it, checks it against the
# release's SHA256SUMS, puts it on PATH, and exports four variables to the
# job: AZINE_CLIENT_ID and AZINE_TENANT_ID, the CI identity's for azine's
# GitHub Actions sign-in; AZINE_GITHUB_TOKEN, the pull request comment's
# token; and AZINE_LAUNCHED_BY=action, for azine's telemetry event.
#
# Reads the runner's own variables (RUNNER_OS, RUNNER_ARCH, RUNNER_TEMP,
# GITHUB_API_URL, GITHUB_PATH, GITHUB_ENV) and the action's inputs as
# AZINE_ACTION_*. Needs bash, curl, jq and sha256sum, which GitHub's hosted
# runners have, and gzip for the gzipped binary (without it, the plain one).
# curl goes through HTTPS_PROXY and NO_PROXY itself; NODE_EXTRA_CA_CERTS, the
# extra certificates azine trusts, is trusted on top of the system's store.
#
# A public version (0.1.0 or later, no prerelease) comes from cemcevik/azine,
# read with the github-token input (the run's own token: GitHub's limit for a
# request with no token is 60 an hour for the runner's address, which hosted
# runners share: "Rate limits for the REST API", docs.github.com), and is
# also checked against its attestation:
# `gh attestation verify` must accept the binary as built by azine's release
# workflow (.github/workflows/release.yml) from that version's tag on a
# GitHub-hosted runner, or nothing is installed. gh reads the attestation
# with the same token, through HTTPS_PROXY, trusting the same certificates as
# curl. A dev release (before 0.1.0, or with a prerelease part) comes from
# the private cemcevik/azine-dev, read with
# the releases-token input, which only azine's own test repositories set; it
# is released unsigned and checked against SHA256SUMS alone.
#
# Hosts: azine's releases are looked up on GITHUB_API_URL, the runner's own
# GitHub API, and a public version's attestation is checked on github.com
# (GH_HOST below). The two are the same host only on a github.com runner,
# so that is what azine-action supports: on GitHub Enterprise Server or
# GHE.com, GITHUB_API_URL names that host, which doesn't hold azine's
# releases.
set -euo pipefail

public_repo="cemcevik/azine"
dev_repo="cemcevik/azine-dev"
api="${GITHUB_API_URL:-https://api.github.com}"

# The workflow that builds and attests a public version, and the oldest gh whose check of it is sound: 2.97.0 fixed
# --signer-workflow's unescaped regex and 2.102.0 its prefix match and --source-ref's case (gh's release notes).
signer_workflow="$public_repo/.github/workflows/release.yml"
gh_minimum="2.102.0"

fail() {
  echo "::error title=azine-action::$1"
  exit 1
}

case "${RUNNER_OS:-}/${RUNNER_ARCH:-}" in
  Linux/X64) asset="azine-linux-x64" ;;
  Linux/ARM64) asset="azine-linux-arm64" ;;
  *) fail "azine has no binary for ${RUNNER_OS:-?}/${RUNNER_ARCH:-?}: azine-action installs it on Linux X64 and Linux ARM64 runners only; run this job on such a runner (runs-on: ubuntu-latest or ubuntu-24.04-arm)" ;;
esac

version="${AZINE_ACTION_VERSION:-}"
version="${version#v}"

[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || fail "version must be azine's version exactly, as 0.10.0: '${AZINE_ACTION_VERSION:-}'"

# An empty ID. azine's workflow holds the IDs themselves, or reads them from GitHub secrets when the repository keeps them
# out of its files; a secret that isn't set reads as an empty string, and GitHub passes no Actions secrets to a run for a
# pull request from a fork or by Dependabot ("Using secrets in GitHub Actions", docs.github.com). The action sees the empty
# input alone, so the message says "if", and the page it links to holds the cases.
empty() {
  fail "$1 empty. If the workflow reads $2, $3 passed to this run. Run azine ci update, or azine ci init in your own copy of a repository. More: https://azine.dev/docs/ci#client-id-or-tenant-id-is-empty"
}
client_secret="AZINE_CLIENT_ID (AZINE_PREVIEW_CLIENT_ID for a Preview)"
case "${AZINE_ACTION_CLIENT_ID:+client}/${AZINE_ACTION_TENANT_ID:+tenant}" in
  /) empty "client-id and tenant-id are" "them from GitHub secrets" "AZINE_TENANT_ID and $client_secret are missing or weren't" ;;
  /tenant) empty "client-id is" "it from a GitHub secret" "$client_secret is missing or wasn't" ;;
  client/) empty "tenant-id is" "it from a GitHub secret" "AZINE_TENANT_ID is missing or wasn't" ;;
esac

for input in CLIENT_ID TENANT_ID; do
  value="AZINE_ACTION_${input}"
  [[ "${!value:-}" =~ ^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$ ]] || fail "$(tr 'A-Z_' 'a-z-' <<<"$input") must be a GUID, as azine ci init writes it: '${!value:-}'"
done

for tool in curl jq sha256sum; do
  command -v "$tool" >/dev/null || fail "this runner has no $tool, which the action downloads and checks azine with"
done

# A public version: 0.1.0 or later and no prerelease. Its attestation's needs are checked before any download.
# The engine's isPublicVersion (packages/engine/src/public-version.ts) written again in bash, as the action has no
# engine to call: a change to one goes to the other. Build metadata (`+…`), which the engine's rule sets aside, never
# gets here: the version check above refuses it.
public=false
if [[ "$version" =~ ^([0-9]+)\.([0-9]+)\.[0-9]+$ ]] && (( 10#${BASH_REMATCH[1]} > 0 || 10#${BASH_REMATCH[2]} >= 1 )); then
  public=true
fi

if [[ "$public" == true ]]; then
  command -v gh >/dev/null || fail "this runner has no gh, which checks azine $version's attestation: install GitHub CLI $gh_minimum or later, or run this job on a GitHub-hosted runner"
  found=$(gh --version 2>/dev/null | sed -n 's/^gh version \([0-9][0-9.]*\).*/\1/p' | head -n 1)
  # sort -V puts the older first: the minimum must not come after what's found.
  if [[ -z "$found" || "$(printf '%s\n%s\n' "$gh_minimum" "$found" | sort -V | head -n 1)" != "$gh_minimum" ]]; then
    fail "this runner's gh is ${found:-unknown}, which can't check azine $version's attestation safely: install GitHub CLI $gh_minimum or later"
  fi
  [[ -n "${AZINE_ACTION_GITHUB_TOKEN:-}" ]] || fail "github-token is empty: the action reads azine $version's release and attestation with it (the run's own token by default)"
  repo="$public_repo"
  token_input="github-token"
  unreadable=""
  auth="Authorization: Bearer ${AZINE_ACTION_GITHUB_TOKEN}"
else
  [[ -n "${AZINE_ACTION_RELEASES_TOKEN:-}" ]] || fail "releases-token is empty: azine $version is a dev release, which only $dev_repo's private releases hold; use a public version (0.1.0 or later), or set releases-token to a token that can read $dev_repo"
  repo="$dev_repo"
  token_input="releases-token"
  # A private repository answers 404 to a token that can't read it ("Troubleshooting the REST API", 404 for an existing resource).
  unreadable=", or releases-token can't read it"
  auth="Authorization: Bearer ${AZINE_ACTION_RELEASES_TOKEN}"
fi

work="${RUNNER_TEMP:?}/azine"
rm -rf "$work"
mkdir -p "$work/bin"

# curl's options for every request: with NODE_EXTRA_CA_CERTS set (a proxy that inspects TLS, a company CA), one bundle of the
# system's store and that file, since --cacert replaces the store rather than adding to it (curl's manual, --cacert).
tls=()
if [[ -n "${NODE_EXTRA_CA_CERTS:-}" ]]; then
  [[ -r "$NODE_EXTRA_CA_CERTS" ]] || fail "NODE_EXTRA_CA_CERTS names $NODE_EXTRA_CA_CERTS, which this runner can't read"
  # The store curl trusts by default: the one curl or OpenSSL is pointed at, else the bundle of Debian/Ubuntu, Fedora/RHEL or Alpine.
  store=""
  for candidate in "${CURL_CA_BUNDLE:-}" "${SSL_CERT_FILE:-}" /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem; do
    if [[ -n "$candidate" && -r "$candidate" ]]; then
      store="$candidate"
      break
    fi
  done
  [[ -n "$store" ]] || echo "::warning title=azine-action::this runner has no system certificate store azine-action knows of: the download trusts NODE_EXTRA_CA_CERTS alone"
  { if [[ -n "$store" ]]; then cat "$store"; echo; fi; cat "$NODE_EXTRA_CA_CERTS"; } >"$work/ca-bundle.pem"
  tls=(--cacert "$work/ca-bundle.pem")
fi

status=$(curl "${tls[@]}" --silent --show-error --location --output "$work/release.json" --write-out '%{http_code}' \
  --header "$auth" --header "Accept: application/vnd.github+json" "$api/repos/$repo/releases/tags/v$version") || fail "couldn't reach $api to find azine $version"

case "$status" in
  200) ;;
  404) fail "azine $version has no release on $repo$unreadable" ;;
  401 | 403) fail "$token_input was refused reading azine's releases on $repo (HTTP $status)" ;;
  *) fail "reading azine $version's release on $repo answered HTTP $status" ;;
esac

# Each asset's API URL: asked for as application/octet-stream, it answers with the file (through a redirect to GitHub's storage, which curl follows without the token).
download() {
  local url
  url=$(asset_url "$1")
  [[ -n "$url" ]] || fail "azine $version's release has no $1"
  curl "${tls[@]}" --silent --show-error --fail --location --output "$work/$1" \
    --header "$auth" --header "Accept: application/octet-stream" "$url" || fail "couldn't download $1 of azine $version"
}

# An asset's API URL, empty when the release has no such asset.
asset_url() {
  jq -r --arg name "$1" '.assets[] | select(.name == $name) | .url' "$work/release.json"
}

# The gzipped binary, about half the size, when the release has it; an older release has only the plain one.
# Either way the unpacked binary is what SHA256SUMS is checked against.
if [[ -n "$(asset_url "$asset.gz")" ]] && command -v gzip >/dev/null; then
  download "$asset.gz"
  gzip --decompress --stdout "$work/$asset.gz" >"$work/$asset" || fail "couldn't unpack $asset.gz of azine $version: not installed"
  rm -f "$work/$asset.gz"
else
  download "$asset"
fi
download SHA256SUMS

grep -E "^[0-9a-f]{64}  ${asset}\$" "$work/SHA256SUMS" >"$work/expected" || fail "azine $version's SHA256SUMS lists no $asset"
(cd "$work" && sha256sum --check --status expected) || fail "the downloaded $asset doesn't match azine $version's SHA256SUMS: not installed"

# A public version's binary must carry the release workflow's attestation for this version's tag, built on a
# GitHub-hosted runner. GH_HOST pins github.com, whatever the runner's gh is set up for; with NODE_EXTRA_CA_CERTS
# set, gh (Go, which reads SSL_CERT_FILE on Linux) trusts the bundle curl does. gh prints nothing off a terminal
# when it accepts, and a blank line and an `Error:` line on stderr when it refuses (gh 2.102.0, observed 2026-12-13).
if [[ "$public" == true ]]; then
  attest_env=(GH_TOKEN="$AZINE_ACTION_GITHUB_TOKEN" GH_HOST=github.com)
  if [[ ${#tls[@]} -gt 0 ]]; then attest_env+=(SSL_CERT_FILE="$work/ca-bundle.pem"); fi
  if ! env "${attest_env[@]}" gh attestation verify "$work/$asset" --repo "$public_repo" --signer-workflow "$signer_workflow" \
    --source-ref "refs/tags/v$version" --deny-self-hosted-runners >"$work/attestation.log" 2>&1; then
    cat "$work/attestation.log"
    reason=$(sed -n 's/^Error: //p' "$work/attestation.log" | head -n 1)
    [[ -n "$reason" ]] || reason=$(grep -v '^[[:space:]]*$' "$work/attestation.log" | tail -n 1 || true)
    fail "azine $version's $asset has no valid attestation from $public_repo's release workflow at v$version: not installed (gh: ${reason:-no output})"
  fi
  echo "azine $version's $asset is attested by $public_repo's release workflow at v$version"
fi

mv "$work/$asset" "$work/bin/azine"
chmod +x "$work/bin/azine"

echo "$work/bin" >>"${GITHUB_PATH:?}"
{
  echo "AZINE_CLIENT_ID=${AZINE_ACTION_CLIENT_ID}"
  echo "AZINE_TENANT_ID=${AZINE_ACTION_TENANT_ID}"
  # The pull request comment's token. Not GITHUB_TOKEN: GITHUB_ENV can't set GITHUB_* names ("Workflow commands", setting an environment variable).
  echo "AZINE_GITHUB_TOKEN=${AZINE_ACTION_GITHUB_TOKEN:-}"
  # How azine was started, for its telemetry event's launchedBy.
  echo "AZINE_LAUNCHED_BY=action"
} >>"${GITHUB_ENV:?}"

echo "azine $version installed for ${RUNNER_OS}/${RUNNER_ARCH}, checked against SHA256SUMS"
