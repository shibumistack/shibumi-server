# Back up and recover Shibumi apps

Run as the deployment user on Linux with Git, rootless Podman and Python 3.11+ with SQLite. Use a private local filesystem. **These directories contain plaintext secrets.** Never put them in a checkout, public share or web root.

## Take a snapshot

```sh
umask 077
shis backup --dry-run
shis backup "$HOME/shis-snapshot"
shis backup verify "$HOME/shis-snapshot"
```

The destination must not exist. A failed capture does not replace an earlier snapshot. Schedule outside deployment windows. Stop writers during capture if multiple files must agree. Each SQLite database has its own online snapshot, not a transaction across apps. Verification checks the file list, SHA-256 digests, symlinks and SQLite integrity. A manifest is not a signature: only restore from trusted storage.

- `apps/<id>/source` contains the working checkout including untracked content except `.git` and `node_modules`. `app.json` identifies the repository, checkout HEAD, service, ports and volume names. Local changes may differ from the running image. Keep private dependency access and any custom build inputs separately.
- `apps/<id>/volumes` contains named volumes discovered from Compose labels, container mounts and unlabelled project-prefixed names. SQLite files are recognized by header, not extension. Other data is copied as files. Do not rely on raw copies of running database servers. Use native dumps for those. Bind mounts on detected containers and volume symlinks stop capture. Compare the preview against your Compose projects; external services and detached unlabelled volumes with custom names need separate backups.
- `server` contains the deployment user's Shibumi configuration, secrets and environment files. `caddy` contains `/etc/caddy` if present. No OS, container images, SSH keys, Git history, external DNS settings or off-host data are collected. Preserve DNS access, repository credentials and recovery passwords independently.

## Store incremental snapshots on a NAS

Use a new private directory on the server. Create a snapshot there each night, then publish it as `current` only after successful verification. Keep the previous snapshot until publication succeeds. Use a dedicated NAS SSH key with a forced read-only command in the deployment user's `authorized_keys`, replacing the path and public key:

```text
restrict,command="/usr/bin/rrsync -ro /home/deploy/snapshots/current" ssh-ed25519 YOUR_NAS_PUBLIC_KEY
```

Install rsync on both machines and Restic on the NAS. Pin the server SSH host key after comparing its fingerprint out of band. On the NAS set up an SSH alias `shis-source` using that key and `StrictHostKeyChecking yes`. In a private directory on the NAS:

```sh
umask 077
export RESTIC_REPOSITORY="$PWD/repo" RESTIC_PASSWORD_FILE="$PWD/password"
openssl rand -hex 32 > "$RESTIC_PASSWORD_FILE"
restic init
```

Run initialization only once. Store a copy of the password in an independent password manager. Schedule this pull *after* capture, with the same environment, working directory and a lock to prevent overlapping runs:

```sh
set -eu
umask 077
mkdir -p mirror
rsync -rlpt --safe-links --checksum --delete-delay shis-source:./ mirror/
shis backup verify mirror
restic backup --tag shis mirror
restic snapshots --latest 1
```

Use a dedicated mirror: `--delete-delay` removes old files there. Check the manifest creation time to detect stale exports. For a NAS without Shibumi, copy `src/backup.py` from a trusted release and run `python3 -I backup.py verify mirror`. Protect or remove the plaintext mirror after backup; restoring the preceding snapshot to seed it before the next pull avoids retransmitting unchanged files. Monitor both jobs and last successful snapshot time.

## Store incremental snapshots on S3 instead

Use a dedicated private bucket or prefix, restricted credentials and a separate Restic password. Supply `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` through a protected credential store. For an S3-compatible service substitute its endpoint and region. On the machine holding the completed snapshot:

```sh
export RESTIC_REPOSITORY=s3:s3.amazonaws.com/example-bucket/shis
export RESTIC_PASSWORD_FILE="$HOME/.config/restic/shis-password"
restic init  # once, after creating the password file and saving a separate copy
restic backup --tag shis "$HOME/shis-snapshot"
restic snapshots --latest 1
```

Restic encrypts and deduplicates directly from files. Don't create a new encrypted tarball first. A server with bucket deletion rights can erase history: prefer a NAS pull or independent storage protection. Test restores before enabling deletion. Preview retention with `restic forget --tag shis --keep-daily 30 --keep-weekly 12 --keep-monthly 12 --dry-run`. Remove `--dry-run` and add `--prune` only after reviewing the selection.

## Rehearse a restore

Use the same repository and password settings. Choose a trusted snapshot ID from `restic snapshots`. Restore into a new private directory, not into live data.

```sh
umask 077
work=$(mktemp -d)
restic restore SNAPSHOT_ID --target "$work" --verify
find "$work" -name manifest.json
shis restore "$work/mirror" --to "$work/rehearsal"
```

Replace `mirror` with the directory containing the manifest. `shis restore` verifies and stages the files only. It never replaces a running app or starts containers. For a single app, use only its `apps/<id>` directory and corresponding server settings. Check the application against isolated volumes and a different loopback port before cutover.

## Recover on a fresh Linux host

1. Install Git, rootless Podman, Compose, Bun and Caddy. Recreate the deployment user. Restore the directory above. Without Shibumi, Restic still restores regular files; check SQLite copies with `sqlite3 -readonly FILE 'PRAGMA integrity_check;'`.
2. Inspect `server/config.json` and each `app.json`. Adjust absolute paths for the new host. Copy the protected server files into `~/.config/shibumi-server` and keep permissions private. Do not overwrite another installation. Install Shibumi and run `shis init` for managed operation.
3. For each app, copy `source/` into a fresh checkout directory. To resume Git deployments, clone the recorded repository at `checkoutCommit` and reconcile local files. Without Git, use the saved source and Compose directly. Check build dependencies, environment files and image references; prebuilt-only services need a separate image build or registry.
4. Before startup, create each named volume with `podman volume create NAME`. Locate it with `podman volume inspect NAME --format '{{.Mountpoint}}'`. Copy the corresponding saved directory contents into the empty volume using `podman unshare`. Restore UID, GID and modes from `manifest.json` under `permissions` in that namespace. Do not copy stale SQLite WAL or journal files from another machine.
5. Rebuild and start the app with its recorded Compose project, service and environment. Verify health and a known record or upload. Review Caddy paths and domains, restore the necessary configuration, run `sudo -u caddy caddy validate --config /etc/caddy/Caddyfile`, then reload. Switch DNS and re-enable webhooks only after verification. Remove temporary plaintext copies when finished.
