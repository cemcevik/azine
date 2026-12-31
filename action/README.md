# azine deploy

Installs [azine](https://azine.dev) in a GitHub Actions job, so the job can deploy your app to Azure with `azine deploy`.

You don't write this step by hand: `npx azine ci init` sets up the CI identity on Azure and writes the workflow, with this action pinned to a commit, its version in a comment, and azine to a version.

```yaml
- uses: cemcevik/azine-action@<commit> # <the action's version>
  with:
    version: "<azine version>"
    client-id: <the CI identity's client ID>
    tenant-id: <its Microsoft Entra tenant>
```

## What it does

1. Downloads the azine binary for the runner (Linux X64 or ARM64) from azine's GitHub release.
2. Checks it against the release's `SHA256SUMS` and its GitHub artifact attestation, and stops if either check fails.
3. Passes the CI identity's client ID and tenant to azine. azine signs in to Azure with the job's GitHub OpenID Connect token, so you store no client secret.

## Runners

GitHub-hosted runners on github.com, and self-hosted runners with GitHub CLI 2.102.0 or later and access to GitHub's attestation hosts (see [Runners the action supports](https://azine.dev/docs/delivery#runners-the-action-supports)). GitHub Enterprise Server and GHE.com aren't supported. Behind a proxy, the action uses `HTTPS_PROXY` and trusts `NODE_EXTRA_CA_CERTS`.

## Inputs

| Input | Required | What it is |
|---|---|---|
| `version` | yes | azine's version, exactly. `ci init` writes the one it ran with. |
| `client-id` | yes | The client ID of the CI identity the job signs in as. |
| `tenant-id` | yes | That identity's Microsoft Entra tenant. |
| `github-token` | no | The token the action reads azine's release and attestation with, and azine writes the pull request comment with. Defaults to the run's own, which needs `pull-requests: write`. |

## When an ID is empty

The job stops and installs nothing if `client-id` or `tenant-id` is empty. A workflow that keeps your Azure details out of the repository reads them from GitHub secrets: `AZINE_TENANT_ID`, and `AZINE_CLIENT_ID` or, for previews, `AZINE_PREVIEW_CLIENT_ID`. See [`client-id` or `tenant-id` is empty](https://azine.dev/docs/ci#client-id-or-tenant-id-is-empty) for what to do.

## Learn more

- [CI and previews](https://azine.dev/docs/ci)
- [How azine is delivered and checked](https://azine.dev/docs/delivery)
- [Report a security issue](https://github.com/cemcevik/azine/security)

Apache-2.0. azine is not affiliated with Microsoft.
