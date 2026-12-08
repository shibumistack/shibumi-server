# Environment and secrets

Each app has a server-side environment store injected into the container at deploy. Values never enter Git, the image, or `shibumi-server.json`.

## Set values from the project

```sh
bun ship:env set APP_ORIGIN=https://example.com ADMIN_EMAILS=you@example.com
bun ship:env set < .env.production
bun ship:env import .env.production
bun ship:env list
bun ship:env rm OLD_KEY
```

- `set` accepts `KEY=VALUE` arguments, or reads `KEY=VALUE` lines from stdin when no arguments are passed (keeping secrets out of shell history).
- `import` sends entries from a local `.env` file without committing it.
- `list` prints variable names only; values are never displayed after they are set.

Deploy to apply changes:

```sh
bun ship
```

## Set values on the server

```sh
printf 'RESEND_API_KEY=re_xxx\n' | shis env set example-com
shis env list example-com
shis env rm example-com OLD_KEY
```

`shis env set` reads `KEY=VALUE` lines from stdin (capped at 1 MiB) so values stay out of shell history and the process list.

## Storage and injection

Values are stored in `~/.config/shibumi-server/env/<app-id>.env` (mode `0600` in a mode-`0700` directory) using atomic temp-file writes.

At deploy, the server merges the store into the Compose override as literal environment values. The same injection runs on rollback and automatic failure recovery, so restored containers keep their config.

## Rules

- Keys must match `[A-Z_][A-Z0-9_]*`.
- Values cannot contain newlines.
- `SHIBUMI_COMMIT` and `SHIBUMI_DEPLOYED_AT` are reserved and rejected by `env set`.
- `list` prints names, never values.

## Scope

Store runtime app configuration and secrets here (origins, admin allowlists, API keys). Keep Compose-level settings such as ports and volumes in committed `compose.yaml`. Webhook secrets live in their own store; see [Security model](/docs/security).
