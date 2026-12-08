# Add an app from the server

Use this path for server-side setup or automation. For normal app setup, start from the [local project](/docs/ship). Ship runs this registration over SSH and configures deployment afterward.

## Before you start

The repository needs a Compose file and a service with a loopback health endpoint. Point the domain at the server, directly or through Cloudflare. For a proxied Cloudflare record, use **Full (strict)** SSL/TLS mode so Cloudflare verifies Caddy's origin certificate.

## Preview without changing the server

```sh
shis add example.com --dry-run
```

Dry run follows the normal setup path: DNS and Caddy checks, prompts, port selection, and checkout validation. It does not write config or secrets, run sudo, or change Caddy or systemd.

## Register the app

```sh
shis add example.com
```

Setup asks for the repository and checkout. It picks the first free port above `9000` and shows the Caddy change before applying it. It can clone public repositories.

For a private repository, give the deployment user non-interactive read access. GitHub CLI can set up HTTPS credentials:

```sh
gh auth login
gh auth setup-git
git ls-remote https://github.com/owner/private-repo.git
```

Run those commands as the same user that runs `shibumi-server`. A read-only SSH deploy key also works. Registration will fail until `git ls-remote` works without a prompt.

If Caddy already serves the domain, Shibumi leaves that upstream in place. It adds only the webhook route. You choose when to switch traffic after the first healthy deploy.

If the checkout path already exists but its Git origin points at a different repository, `add` offers to move it to `<checkout>.bak` and clone the requested repository fresh, instead of failing outright. `--yes` accepts that automatically; the offer is refused only when `<checkout>.bak` already exists. To repoint an already-registered app the same way without going through `add` again, use [`shis set-repository`](/docs/operations#repoint-an-apps-repository).

## Automation

```sh
shis add example.com \
  --repository github:owner/repository \
  --checkout /home/deploy/shibumi/example-com \
  --port 9100
```

A GitHub tree URL selects its branch:

```sh
shis add staging.example.com \
  --repository https://github.com/owner/repository/tree/shibumi \
  --checkout /home/deploy/shibumi/staging-example-com \
  --port 9101
```

The equivalent explicit option is `--repository github:owner/repository --ref refs/heads/shibumi`. Domain and branch names do not have to match. Each domain accepts webhooks only for its configured branch.

You can also set the Compose file, Compose command, service, and health path.

shibumi-server is a deploy server, not a CI runner: webhook-triggered `build` deploys only build and ship. If you want tests gating a deploy beyond what `bun ship` already does, either set up CI (for example GitHub Actions) or run `RUN bun test` in the Dockerfile's `build` stage (where `devDependencies` are available and production volumes are not mounted). `bun ship` (`prebuilt` mode) runs `bun run test` and `bun run check` locally before uploading the image.

## Running setup again

Running the same registration again keeps the checkout, webhook secret, and Caddy config, then restarts the service. Conflicting settings fail instead of overwriting the app.
