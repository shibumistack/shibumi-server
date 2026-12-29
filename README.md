# shibumi-server

Deploy container images to a Linux VPS or homelab with rootless Podman, Caddy, and systemd. Requires a Linux host with Bun 1.4+, Git, rootless Podman, Caddy, and a systemd user session, plus a GitHub repository.

> Experimental. Version `0.16.2`; verify new releases against a disposable app before updating a production server.

The CLI command is `shis` (`shibumi-server` is a compatible alias). Full documentation: <https://server.shibumistack.dev/docs> (Markdown sources in [`docs/`](docs/)).

## How it works

```text
local build -> SSH image upload -> Git push -> SSH deploy request -> verify -> rootless Podman -> health check
```

By default, `bun ship` runs local checks, builds the image with Docker on your machine, uploads it over SSH, pushes Git, and asks the server over SSH to deploy that commit. Before replacing the running container, the server verifies the repository, app, commit SHA, Git tree hash, image tag, platform, and available memory and disk. Only after checks pass does it swap the container and check both loopback HTTP and any Podman health check. The receiver continues to watch registered services for restart loops and persistent unhealthy status. [Configure alerts](docs/operations.md#container-alerts) or [monitor all containers owned by the deploy user](docs/operations.md#monitor-all-rootless-containers).

- **Optional modes:** enable GitHub push-to-deploy with `bun ship:webhook`, or server-side builds with `deploymentMode: "build"`.
- **Runtime env:** every started container receives `SHIBUMI_COMMIT` and `SHIBUMI_DEPLOYED_AT`.
- **Cutover and rollback:** Caddy retries the upstream for 20 seconds during replacement (slow startups can still drop requests). One previous image is retained for up to 12 hours; rollback swaps the container image without touching persistent volumes or databases.
- **Resource floors:** default 512 MiB free RAM for prebuilt deploys, 2 GiB for server builds, 4 GiB free disk, and a 10-minute server-build timeout (`minimumFreeMemoryMb`, `minimumFreeDiskMb`, `buildTimeoutMs` per app). systemd caps the receiver at 1.5 GiB RAM, 256 MiB swap, 2 CPUs, and 512 tasks. See [resource guards](docs/architecture.md#resource-guards).

## Install

### From a local project (recommended)

Run from your local Git repository root:

```bash
curl -fsSL https://shibumistack.dev/install/ship.sh | sh
```

Ship connects over SSH, installs or upgrades `shibumi-server` as needed, enables prebuilt deploys, and registers the app. Local builds require Docker CLI, Compose, Buildx, and a running container engine (Kiri, Colima, OrbStack, or Podman on macOS; Docker Engine on Linux). On macOS with Kiri:

```bash
kiri setup --use
kiri start
docker info
docker compose version
docker buildx version
```

### Directly on the Linux server

Log in as the deploy user (not root) and run:

```bash
curl -fsSL https://server.shibumistack.dev/install | bash
```

The bootstrap installs Bun if missing, verifies host prerequisites, stages the pinned release under `~/.local/share/shibumi-server/releases/0.16.2`, writes mode-`0600` config and secrets, installs the systemd user service, and places `shis` in `~/.local/bin` (plus a symlink in `/usr/local/bin` so non-interactive SSH sessions find it).

For unattended setup:

```bash
bunx --bun shibumi-server@0.16.2 init
shis add example.com \
  --repository github:owner/repository \
  --checkout /srv/shibumi/apps/example-com \
  --port 9100 \
  --deployment-mode prebuilt
```

Pass `--compose-command podman-compose` on hosts using standalone Compose.

## Manage apps and deploys

### Register, list, repoint, and remove

```bash
shis add example.com [--dry-run]
shis list
shis set-repository example.com github:owner/new-repository [--yes]
shis remove example.com [--yes]
```

- `add`: checks DNS and Caddy, picks the first free loopback port above `9000`, creates a 32-byte webhook secret, and updates Caddy through a narrow `sudo` helper. `--dry-run` previews without writing files or calling `sudo`.
- `set-repository`: moves the old checkout to `<checkout>.bak`, clones the new repo, and re-detects `compose.yaml` without touching Caddy (restores `.bak` on failure; refuses if `.bak` already exists).
- `remove`: deletes config, webhook secret, status, managed Caddy route, env store, and app containers while keeping the checkout, volumes, images, and GitHub webhook. Removing the last app stops the service.

### Environment variables and secrets

```bash
printf 'RESEND_API_KEY=re_xxx\n' | shis env set example-com
shis env list example-com
shis env rm example-com OLD_KEY
```

Values arrive via stdin and live in one mode-`0600` file per app; `list` prints names only. Projects manage the same store remotely with `bun ship:env`. See [Environment and secrets](https://server.shibumistack.dev/docs/app-env).

### Inspect, log, redeploy, and roll back

```bash
shis status example-com [--commit <full-sha>] [--json]
shis history example-com [--json]
shis logs example-com
shis logs example-com --runtime [--tail <n>] [-f]
shis redeploy example-com <full-sha>
shis deployment-mode example-com prebuilt
shis rollback example-com [--yes]
shis client-config example-com --server-hostname server.example.com
```

`logs` prints the latest deployment log (mode `0600`, bounded to 256 KiB); `--runtime` reads live container stdout/stderr. `rollback` restores the previous retained image without rebuilding and reverts back if health checks fail.

### Update and uninstall

```bash
shis update
shis uninstall          # removes service, launchers, and releases; keeps config and apps
shis uninstall --purge  # also removes config and webhook secrets (--purge --yes in scripts)
```

Run `shis --help` for full option syntax.

## Push-to-deploy webhooks

Default `bun ship` deploys do not require a webhook. If you opt into push-to-deploy (`bun ship:webhook`), configure one webhook per app:

- URL: `https://example.com/hooks/github/<app-id>`
- Content type: `application/json`
- Event: `push`
- SSL verification: enabled
- Secret: unique random value (`openssl rand -hex 32`)

The receiver validates headers before reading the body, verifies `X-Hub-Signature-256`, repository, branch, and commit SHA, deduplicates deliveries in a 24-hour cache, and queues at most one pending commit per app (latest wins). Keep the listener on loopback and rate-limit the public path in Caddy, your firewall, or Cloudflare.

## Run from source and develop

Requires Bun 1.5.0 or newer (`bun check` uses Bun's native checker). Copy [`examples/config.example.json`](examples/config.example.json) to a machine-local `config.json`.

```bash
bun install --frozen-lockfile
bun src/cli.ts check --config ./config.json
bun src/cli.ts serve --config ./config.json
```

Test and release checks:

```bash
bun test
bun check
bun run pack:check
```

Opt-in Podman integration test (disposable fixtures):

```bash
SHIBUMI_INTEGRATION=1 SHIBUMI_COMPOSE_COMMAND=podman-compose bun test test/integration.test.ts
```

## License

MIT
