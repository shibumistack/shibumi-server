# Server operations

## List apps

```sh
shis list
```

Shows domain, app ID, repository, loopback upstream, checkout, Caddy ownership, and current health result for every app.

## Latest status

```sh
shis status example-com
```

Machine-readable status:

```sh
shis status example-com --commit <full-sha> --json
```

Status is the latest snapshot for one app. [History](/docs/history-rollback) keeps the latest 100 durable records.

## App environment

```sh
printf 'RESEND_API_KEY=re_xxx\n' | shis env set example-com
shis env list example-com
```

Per-app values injected at deploy. Values arrive on stdin and are stored in a mode-`0600` file; `list` prints names only. Details in [Environment and secrets](/docs/app-env).

## Update

```sh
shis update
```

User-run commands check npm with a short timeout and suggest an update when a newer stable release exists. Registry failures do not block the command. Update installs the reported version, keeps config and secrets, moves the local release link, and reloads the service.

## Remove an app

```sh
shis remove example.com
```

Removes Shibumi config, webhook secret, deployment status, history, managed Caddy route, and app containers. Keeps checkout, volumes, images, and GitHub webhook, and the outro states exactly what stayed. `--yes` skips confirmation; sudo still asks separately. Re-registering the same domain under a different repository reuses that checkout, so delete it first if you mean to start clean; use [`shis set-repository`](#repoint-an-apps-repository) when you don't.

## Repoint an app's repository

```sh
shis set-repository example.com github:owner/new-repository
```

Moves the app's existing checkout to `<checkout>.bak`, clones the new repository in its place, and updates the registration, all without touching Caddy or re-registering the app. Confirms first; `--yes` skips the prompt. Refuses only when `<checkout>.bak` already exists, since that's the one case Shibumi won't overwrite silently.

The Compose file path is re-detected in the new repository rather than carried over from the old one, the same way `shis add` detects it for a fresh checkout. This is deliberate: `set-repository` exists to swap in an unrelated repository, so assuming its layout matches the old one isn't safe. If detection fails partway (for example, the new repository has no Compose file where expected), Shibumi restores the original checkout from `<checkout>.bak` and leaves the registration untouched.

`shis add` offers the same move when it finds an existing checkout whose Git origin doesn't match the repository you're adding.

## Uninstall

```sh
shis uninstall
```

Asks for confirmation, then removes the service, launchers, and installed releases. Config, secrets, checkouts, containers, Caddy routes, and GitHub settings stay. Automation can pass `--yes`.

```sh
shis uninstall --purge
```

Purge asks a stronger confirmation and also removes config and webhook secrets. Automation must pass `--purge --yes` explicitly.

## Container alerts

A deployment can pass its checks and fail later. To see alerts, run this as the deploy user:

```sh
journalctl --user -u shibumi-server --since today --grep 'shis monitor'
```

By default, `shis serve` checks each registered app's Compose service about every 30 seconds. It reports one incident per app:

- `restart-loop`: four or more automatic restarts in ten minutes. Podman can show zero when systemd restarts a container, so the receiver also reads `NRestarts` for `app@<container>.service` and `container-<container>.service`.
- `unhealthy`: Podman reports `unhealthy` for two minutes, even if the container never restarts.
- `recovered`: the app has run healthy for two minutes with no restarts left in the ten-minute window. A stopped or missing container doesn't count as recovered.

A replacement starts a fresh count. Manual starts and counter resets don't add restarts. The receiver saves state in `status/.monitor.json` (mode `0600`). Monitoring never stops or restarts apps. It can't report a host outage or a stopped receiver. Without a Podman health check, only restart detection applies.

## Monitor all rootless containers

To include containers outside Shibumi, add `"monitorAllContainers": true` at the top level of `~/.config/shibumi-server/config.json`, alongside `listen` and `apps`. Keep existing registrations. If you have no apps, the config can be as small as:

```json
{"listen": {}, "apps": {}, "monitorAllContainers": true}
```

Wait for deployments to finish. Run these commands as the user who owns the containers:

```sh
systemctl --user enable shibumi-server
systemctl --user restart shibumi-server
journalctl --user -u shibumi-server -n 10
```

With no registered apps, the service monitors containers without opening an HTTP listener. Removing the last app leaves monitoring active. If you have no apps and want to stop monitoring, run `systemctl --user disable --now shibumi-server` and remove the setting.

This covers only containers that `podman ps -a` shows for the current user. Registered apps keep their app IDs. Other alerts use `container:<name>` and include that name in webhook notifications. Shibumi doesn't register, deploy or restart those containers.

## Send alerts to a webhook

By default, alerts stay in the journal. To receive them elsewhere:

1. Add `SHIS_ALERT_WEBHOOK=https://example.com/alerts` to `~/.config/shibumi-server/secrets.env`. Replace the example with your HTTPS endpoint.
2. Wait for deployments to finish. Run `systemctl --user restart shibumi-server` to load the setting. This restarts the receiver, not your apps.
3. Check `systemctl --user is-active shibumi-server`. It should print `active`.

The receiver batches events in a JSON POST. Return a 2xx status directly. The receiver won't follow redirects and retries failed deliveries after five minutes while the event is current.

```json
{"host":"example","events":[{"app":"example-com","event":"restart-loop"}]}
```

## Service logs

```sh
journalctl --user -u shibumi-server -f
```

Logs include deployment stages and results. They do not include raw webhook payloads or secrets.
