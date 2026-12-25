# Commands

Reference for the project client (`bun ship*`) and server CLI (`shis`, alias `shibumi-server`).

## Project client

Run from a connected project root:

```text
bun dev                                     Run the app locally on its assigned port (9001 before setup)
bun ship                                    Build, upload, and deploy committed HEAD
bun ship --rebuild                          Ship without Docker layer cache
bun ship -y                                 Accept routine confirmations
bun ship --rollback                         Restore the previous retained image
bun ship:setup                              Register or refresh project config
bun ship:update                             Update scripts/ship.ts to the latest reviewed source
bun ship:status                             Compare server status with local HEAD
bun ship:logs                               Read the latest bounded deployment log
bun ship:logs --runtime [--tail <n>] [-f]   Read or stream live container stdout/stderr
bun ship:webhook [--off]                    Enable or disable GitHub push-to-deploy
bun ship:env set KEY=VALUE ...              Set app environment values (or pipe KEY=VALUE on stdin)
bun ship:env import [file]                  Import a local .env file (default .env.production)
bun ship:env list                           List variable names, never values
bun ship:env rm KEY ...                     Remove variables
```

`bun dev` runs the original development command (`dev:app`) with `PORT` and `SHIBUMI_PORT` set to the registered app port, falling back to the next free port if busy.

## Server CLI

Run `shis` on the Linux host (`shibumi-server` is an alias).

### Setup

```text
shis                              Guided installation
shis setup                        Guided installation
shis init                         Non-interactive install
shis update                       Install latest stable release
shis uninstall [--purge] [--yes]  Remove service (--purge also removes config and secrets)
```

### Backup and recovery

```text
shis backup --dry-run
shis backup <new-directory>
shis backup verify <directory>
shis restore <directory> --to <new-directory>
```

Requires Python 3.11+ with SQLite. The output contains plaintext credentials. Restore stages a verified copy; it does not change running services. See [Backup and recovery](/docs/backups) for NAS, S3 and recovery instructions.

### Apps

```text
shis list
shis add <domain> [--dry-run] [--yes]
shis remove <domain|app-id> [--yes]
shis set-repository <domain|app-id> <repository> [--yes]
```

Non-interactive `shis add`:

```text
shis add <domain> \
  --repository <github:owner/repo|GitHub URL> \
  --checkout <absolute-path> \
  --port <port> \
  [--ref <refs/heads/main>] \
  [--compose-file <path>] \
  [--compose-command <podman|podman-compose>] \
  [--service <name>] \
  [--health-path </healthz>] \
  [--dry-run]
```

- `set-repository`: moves the existing checkout to `<checkout>.bak`, clones the new repository, and re-detects `compose.yaml` without touching Caddy.
- `add`: offers the same move when an existing checkout's Git origin does not match the requested repository.

### Environment

```text
shis env set <app-id>             Set vars from KEY=VALUE lines on stdin
shis env list <app-id> [--json]   List variable names, never values
shis env rm <app-id> <KEY...>     Remove variables
```

Values take effect at the next deploy. See [Environment and secrets](/docs/app-env).

### Deploys

```text
shis status <app-id> [--commit <full-sha>] [--json]
shis history <app-id> [--json]
shis logs <app-id> [--runtime [--follow] [--tail <n>]]
shis rollback <app-id> [--yes]
shis redeploy <app-id> <full-sha>
shis image-load <app-id> <full-sha> <bytes>
shis deployment-mode <app-id> <build|prebuilt>
shis caddy-cutover <app-id>
shis caddy-refresh <app-id>
```

Rollback restores the previous image kept for up to 12 hours without building and checks health.

### Client handoff

```text
shis client-config <app-id> [--server-hostname <host>]
shis webhook-secret <app-id>
```

- `client-config`: prints commit-safe JSON for `shibumi-server.json`.
- `webhook-secret`: prints secret JSON for explicit SSH-to-GitHub handoff.

### Service commands

```text
shis check --config <path>
shis serve --config <path>
```

`serve` is the systemd entrypoint and skips npm update checks.
