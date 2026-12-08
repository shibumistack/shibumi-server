# Connect a project

This guide shows how to add Ship to a local Git repository, connect it to `shibumi-server`, and deploy with `bun ship`.

Ship adds two tracked files to the project: `scripts/ship.ts` runs deployments, and `shibumi-server.json` stores commit-safe app settings.

## Local build requirements

Images build on your computer, not on the VPS. Ensure Docker CLI, Docker Compose, and Buildx are connected to a running container engine (Kiri, Colima, OrbStack, or Podman on macOS; Docker Engine on Linux; WSL2 on Windows). On macOS with Kiri:

```sh
kiri setup --use
kiri start
docker info
docker compose version
docker buildx version
```

`docker info` must print both `Client` and `Server` sections.

## 1. Add Ship to the project

From the local Git root:

```sh
curl -fsSL https://shibumistack.dev/install/ship.sh | sh
```

The installer refuses to run outside a Git root and never overwrites local edits to `scripts/ship.ts`. It moves any existing `dev` script to `dev:app` so `bun dev` runs on the assigned app port (default `9001` before setup, with automatic fallback if busy).

If the repository has no tracked Compose file, setup asks whether you are shipping a Bun server app or a static site (Astro, Vite, Eleventy, Next.js static export, or plain HTML) and generates `Dockerfile`, `compose.yaml`, and `.dockerignore` without touching existing files. Review, commit, and push them, then resume with `bun ship:setup`. (For static sites, `bun create shibumi .` can also auto-detect the build directory.)

## 2. Run setup

```sh
bun ship:setup
```

Setup asks for your SSH target (`user@server` or SSH alias) and app domain, shows a plan, and runs all steps on one **Run setup?** confirmation. Pass `--server user@server` to skip the target prompt, or `--interactive` to confirm each step separately.

SSH targets stay in `~/.config/shibumi/config.json` (or `$XDG_CONFIG_HOME/shibumi/config.json`) with mode `0600` and are never committed. `shibumi-server.json` stores only public routing metadata (app ID, repository, branch, trigger, service, port, health path, and server hostname).

Setup ends with **Ship now?**: press Enter to run the first deploy immediately, or decline to ship later.

## 3. Deploy

```sh
bun ship
```

Ship checks Docker, Git state, and project checks before deploying:

- In an interactive terminal, uncommitted changes (skipping `.env*` files) can be staged and committed in place. Non-interactive and `--yes` runs stop on a dirty tree.
- Builds committed `HEAD` via `git archive` for the server's Linux platform, labels the image with app ID, repository, commit SHA, Git tree hash, and platform, and uploads it over SSH before pushing Git.
- Pass `bun ship --rebuild` for `--no-cache`, or `bun ship -y` in agent/CI sessions (checks and clean-tree rules still run).
- Git submodules are not supported because `git archive` cannot verify their nested tree hash.

## Optional: enable push-to-deploy

By default, deploys run when you run `bun ship` (no GitHub webhook required). To deploy on every push to your configured branch instead:

```sh
bun ship:webhook        # install webhook and switch to server builds on push
bun ship:webhook --off  # remove webhook and return to bun ship
```

The webhook secret travels from the server to GitHub CLI in memory only.

## Configure app environment

```sh
bun ship:env set APP_ORIGIN=https://example.com
bun ship:env set < .env.prod
bun ship
```

Runtime values and secrets live on the server and take effect on the next deploy. See [Environment and secrets](/docs/app-env).

## Inspect logs and status

```sh
bun ship:status
bun ship:logs
bun ship:logs --runtime --tail 100
bun ship:logs --runtime -f
```

`bun ship:logs` prints the latest deployment log. Pass `--runtime` for live container stdout/stderr (`--tail` accepts 1–2000, default 100; `-f` / `--follow` streams).

## Change setup or update Ship

- Rerun `bun ship:setup` to refresh project config while keeping your current deploy trigger.
- Override the SSH target for one repo with `git config --local shibumi.server user@server`.
- Before each deploy, Ship compares its latest pointer against the immutable reviewed source named in `scripts/ship.ts` and offers to update (saving after a successful deploy without overwriting local edits). Run `bun ship:update` to update manually.
