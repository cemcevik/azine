<p align="center">
  <a href="https://azine.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/readme/banner-dark.svg">
      <img alt="azine: Deploy your app to Azure with one command." src=".github/readme/banner-light.svg" width="100%">
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/azine"><img alt="npm version" src="https://img.shields.io/npm/v/azine?style=flat&colorA=06163a&colorB=0078d4"></a>
  <a href="https://www.npmjs.com/package/azine"><img alt="npm downloads" src="https://img.shields.io/npm/dm/azine?style=flat&colorA=06163a&colorB=0078d4"></a>
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-0078d4?style=flat&colorA=06163a&colorB=0078d4"></a>
</p>

<p align="center">
  <a href="https://azine.dev/docs">Docs</a> ·
  <a href="https://azine.dev">Website</a> ·
  <a href="https://github.com/cemcevik/azine/issues">Issues</a>
</p>

## Quick start

Open a terminal in your app’s folder and run:

```sh
npx azine deploy
```

azine works out what your app needs on Azure and sets it all up: the build, the hosting, the URL. No Dockerfile, no Bicep, no portal. When it’s done, you get the link to your live app.

<p align="center">
  <img alt="A first azine deploy: azine detects a Next.js app, shows the plan of the Azure resources it will create, and after a yes prints the app's URL" src=".github/readme/deploy.svg">
</p>

## Why azine

**Your app as it is.** Next.js, Vite, Express, Hono, Azure Functions, or anything with a Dockerfile. azine finds the framework and the port, and picks Container Apps or Azure Functions to run it on. [Deploying](https://azine.dev/docs/deploying)

**Automatic previews for every pull request.** Each pull request gets its own live link, posted as a comment, and updated with every push. Closing the pull request removes it. [Previews](https://azine.dev/docs/previews)

```sh
npx azine ci init
```

**Your .env, kept safe.** On the first deploy, azine offers to store your `.env` as secrets. Change them later with one command. [Environment variables](https://azine.dev/docs/env)

```sh
npx azine env push
```

**Several apps, one project.** Your web app and your API side by side, calling each other inside Azure. [Several apps](https://azine.dev/docs/several-apps)

```sh
npx azine app add
```

**Ready for your company’s Azure.** No new account: azine signs in the way you already do. It works inside one resource group and can run in your own subnet next to your private services. [Permissions](https://azine.dev/docs/permissions)

**Your coding agent can ship, too.** The azine skill teaches your agent to deploy, and it can’t touch production without asking you first. [For agents](https://azine.dev/docs/for-agents)

```sh
npx azine skill install
```

How azine compares with [azd](https://azine.dev/compare/azd) and with [az containerapp up](https://azine.dev/compare/az-containerapp-up).

## Contributing

azine is open source under the [Apache License 2.0](LICENSE). You can help by:

- [Reporting a bug or suggesting a feature](https://github.com/cemcevik/azine/issues)
- Opening a pull request

## Security

Please report a vulnerability privately, not in a public issue. [SECURITY.md](SECURITY.md) tells you how. [Security](https://azine.dev/docs/security) describes the rights azine needs, the rights it gives, and where it stores sign-ins and secrets.

## License

[Apache License 2.0](LICENSE). azine is not affiliated with Microsoft.
