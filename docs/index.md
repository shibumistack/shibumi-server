# shibumi-server docs

Deploy container images to a Linux VPS or homelab with rootless Podman, Caddy, and systemd.

## How-to guides

1. [Install shibumi-server](/docs/install) on your Linux host.
2. [Connect a project](/docs/ship) from its local Git root and deploy with `bun ship`.
3. [Add an app from the server](/docs/add-app) for server-side setup or automation.
4. [Environment and secrets](/docs/app-env) for per-app values with `bun ship:env` and `shis env`.
5. [History and rollback](/docs/history-rollback) to inspect past deploys and restore the previous image.
6. [Server operations](/docs/operations) for listing, updating, repointing, removing, and uninstalling.
7. [Backup and recovery](/docs/backups) for private snapshots, NAS and S3 storage, and restoring an app.

## Explanation

- [Deployments](/docs/deployments): client and server pipelines, failure recovery, and resource floors.
- [Security model](/docs/security): trust boundaries, secret storage, and narrow Caddy privileges.
- [Architecture](/docs/architecture): request validation, deterministic checkouts, image cleanup, and resource guards.
- [Prebuilt deployment pilots](/docs/prebuilt-benchmark): August 2026 measurements comparing server builds and prebuilt deploys.

## Reference

- [Command reference](/docs/commands)
- [Project README](/index.md)
