import { cancel, confirm, intro, isCancel, log, note, outro, spinner } from "@clack/prompts";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { loadConfig } from "./config";
import { BunCommandRunner, DeploymentError, defaultDeployDependencies, deploy, rollbackToPreviousImage } from "./deploy";
import { DeploymentHistoryStore } from "./history";
import { DeploymentLogStore } from "./deployment-log";
import { DeploymentStatusStore } from "./status";
import { checkDomainDns, detectPublicAddresses } from "./domain";
import { APP_RETRY_BUDGET_MS, detectCaddySite } from "./caddy";
import { applyCaddyWithSudo, authorizeCaddySudo } from "./caddy-sudo";
import {
  automaticPort,
  checkAppHealth,
  defaultCheckout,
  resolveComposeCommand,
  setupRequirementIssues,
} from "./host-probe";
import {
  addApp,
  appIdForDomain,
  GitCheckoutManager,
  initializeInstallation,
  installationPaths,
  markCaddyManaged,
  registeredApps,
  removeApp,
  setAppRepository,
  SystemdUserServiceManager,
  type AddAppOptions,
  type CheckoutManager,
  type ServiceManager,
} from "./install";
import {
  confirmCheckoutReplacement,
  formatReadySummary,
  mergeSetupAnswers,
  promptForApp,
  promptForCaddy,
  registrationOutcome,
  resolvePathIntegration,
  withSpinnerPause,
  type InteractiveUi,
  type SetupAnswers,
} from "./setup-prompts";
import { brand, SHIP_INSTALL_COMMAND } from "./terminal-ui";

export {
  checkAppHealth,
  defaultCheckout,
  findCommand,
  nextAvailablePort,
  resolveComposeCommand,
  setupRequirementIssues,
} from "./host-probe";

export {
  confirmCheckoutReplacement,
  confirmUninstall,
  formatReadySummary,
  mergeSetupAnswers,
  promptForApp,
  registrationOutcome,
  resolvePathIntegration,
  withSpinnerPause,
  type InteractiveUi,
  type SetupAnswers,
} from "./setup-prompts";

function cancelled(value: unknown): value is symbol {
  return isCancel(value);
}

function stopSetup(): undefined {
  cancel("Setup cancelled.");
  return undefined;
}

const defaultUi: InteractiveUi = { intro, outro, cancel, confirm, spinner, log };

export async function runInteractiveSetup(options: {
  home: string;
  packageRoot: string;
  bunExecutable: string;
}): Promise<void> {
  intro(brand());
  const issues = await setupRequirementIssues();
  if (issues.length > 0) {
    cancel(`Setup needs attention:\n${issues.map((issue) => `  • ${issue}`).join("\n")}\n\nInstall or configure these requirements, then run setup again.`);
    return;
  }

  const accepted = await confirm({
    message: "Install shibumi-server on this server?",
    initialValue: true,
  });
  if (cancelled(accepted) || !accepted) return stopSetup();

  const progress = spinner();
  progress.start("Installing the pinned service");
  let installation;
  try {
    installation = await initializeInstallation({
      home: options.home,
      packageRoot: resolve(options.packageRoot),
      bunExecutable: options.bunExecutable,
    });
    progress.stop(`Installed shibumi-server ${installation.version}`);
  } catch (error) {
    progress.error("Installation failed");
    throw error;
  }

  const pathIntegration = await resolvePathIntegration(options.home, installation.paths, () => confirm({
    message: "Symlink shis into /usr/local/bin so non-interactive SSH sessions find it? sudo will ask for your password directly.",
    initialValue: true,
  }));

  outro([
    `Launcher: ${installation.paths.shortLauncher}`,
    `PATH: ${pathIntegration.detail}`,
    "The service starts after its first app is added.",
    "From your local project root:",
    SHIP_INSTALL_COMMAND,
  ].join("\n"));
}

export async function runListApps(home: string): Promise<void> {
  intro(brand());
  const apps = await registeredApps(home);
  if (apps.length === 0) {
    outro(`No apps registered. From your local project root, run:\n${SHIP_INSTALL_COMMAND}`);
    return;
  }
  const results = await Promise.all(apps.map(async (app) => ({
    app,
    health: await checkAppHealth(app.healthUrl, Math.min(app.healthIntervalMs * 2, 5_000)),
  })));
  for (const { app, health } of results) {
    const summary = [
      `${app.domain}  (${app.appId})`,
      `Health      ${health.detail}`,
      `Repository  github:${app.repository}`,
      `Upstream    127.0.0.1:${app.hostPort}`,
      `Checkout    ${app.checkout}`,
      `Caddy       ${app.caddyMode ?? "unmanaged"}`,
    ].join("\n");
    health.healthy ? log.success(summary) : log.error(summary);
  }
  outro(`${apps.length} app${apps.length === 1 ? "" : "s"} registered`);
}

export async function runRemoveApp(home: string, selector: string, yes = false): Promise<void> {
  intro(brand());
  const app = (await registeredApps(home)).find((item) => item.appId === selector || item.domain === selector);
  if (!app) throw new Error(`unknown app: ${selector}.\n\nNext: run shis list and choose a domain or app ID.`);
  log.info([
    `Domain      ${app.domain}`,
    `App ID      ${app.appId}`,
    `Repository  github:${app.repository}`,
    `Upstream    127.0.0.1:${app.hostPort}`,
    "",
    "Removes Shibumi config, webhook secret, deployment status, Caddy route, and app containers.",
    "Preserves checkout, volumes, images, and GitHub webhook.",
  ].join("\n"));
  if (!yes) {
    const accepted = await confirm({ message: `Remove ${app.domain} from this server?`, initialValue: false });
    if (cancelled(accepted) || !accepted) {
      cancel("Removal cancelled.");
      return;
    }
  }

  if (app.caddyMode) {
    log.info("Caddy will validate and reload after removing Shibumi-managed configuration. sudo reads your password directly.");
    try {
      await applyCaddyWithSudo({ version: 1, action: "remove", appId: app.appId, domain: app.domain });
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n\nNext: fix Caddy validation, then rerun shis remove ${app.appId}.`);
    }
  }

  let result;
  try {
    result = await removeApp(home, app.appId);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n\nNext: rerun shis remove ${app.appId}; Caddy removal is idempotent.`);
  }
  log.success(`${app.domain} removed from shibumi-server`);
  log.info(`Caddy       ${app.caddyMode ? "Shibumi route removed" : "unchanged (unmanaged)"}\nGitHub      webhook preserved`);
  if (result.containerWarning) {
    log.warn(`App container could not be stopped: ${result.containerWarning}\nNext: stop its Compose project manually from ${app.checkout}.`);
  }
  outro([
    `Kept: checkout ${app.checkout}, volumes, images`,
    "Re-adding under a different repo? shis add and shis set-repository move the old checkout to .bak automatically now.",
    result.remainingApps === 0
      ? (result.monitoringOnly ? "No apps remain. Container monitoring continues." : "No apps remain. shibumi-server service stopped.")
      : `${result.remainingApps} app${result.remainingApps === 1 ? "" : "s"} remain. shibumi-server restarted.`,
  ].join("\n"));
}

export async function runRollback(home: string, appId: string, yes = false): Promise<void> {
  const paths = installationPaths(home);
  const config = await loadConfig(paths.config);
  const app = config.apps[appId];
  if (!app) throw new Error(`unknown app: ${appId}.\n\nNext: run shis list and choose an app ID.`);
  intro(brand());
  if (!yes) {
    const accepted = await confirm({ message: `Restore the previous retained image for ${app.domain ?? appId}?` });
    if (isCancel(accepted) || !accepted) {
      cancel("Rollback cancelled.");
      return;
    }
  }
  const runner = new BunCommandRunner();
  const stopped = await runner.run("systemctl", ["--user", "stop", "shibumi-server.service"], { capture: true, timeoutMs: 120_000 });
  if (stopped.exitCode !== 0) throw new Error(`${stopped.stderr.trim() || "cannot stop shibumi-server"}\n\nNext: inspect systemctl --user status shibumi-server, then retry rollback.`);
  const startedAt = Date.now();
  const history = new DeploymentHistoryStore(paths.historyDirectory);
  const logs = new DeploymentLogStore(paths.logsDirectory);
  const status = new DeploymentStatusStore(paths.statusDirectory);
  const appendLog = async (stage: string, value: string) => {
    try {
      await logs.append(appId, stage, value);
    } catch (error) {
      log.error(`deployment log could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  let targetCommit: string | undefined;
  try {
    const dependencies = defaultDeployDependencies();
    dependencies.onStage = async (stage) => {
      if (targetCommit) {
        await appendLog(stage, "Started");
        await status.write({ appId, commit: targetCommit, state: "running", stage, url: app.domain ? `https://${app.domain}` : undefined });
      }
    };
    try {
      const fullCommit = await rollbackToPreviousImage(appId, app, dependencies, async (commit) => {
        targetCommit = commit;
        try {
          await logs.start(appId, commit);
        } catch (error) {
          log.error(`deployment log could not be started: ${error instanceof Error ? error.message : String(error)}`);
        }
        await appendLog("accepted", "Rollback accepted");
        await history.append({ appId, commit, kind: "rollback", state: "accepted" });
        await status.write({ appId, commit, state: "accepted", stage: "accepted", url: app.domain ? `https://${app.domain}` : undefined });
      });
      await status.write({ appId, commit: fullCommit, state: "succeeded", stage: "shipped", url: app.domain ? `https://${app.domain}` : undefined });
      await appendLog("shipped", `Rollback succeeded in ${Date.now() - startedAt}ms`);
      await history.append({ appId, commit: fullCommit, kind: "rollback", state: "succeeded", durationMs: Date.now() - startedAt });
      outro(`${app.domain ?? appId} restored to ${fullCommit.slice(0, 12)}`);
    } catch (error) {
      const stage = error instanceof DeploymentError ? error.stage : "unknown";
      if (targetCommit) {
        await appendLog(stage, error instanceof Error ? error.message : String(error));
        await status.write({ appId, commit: targetCommit, state: "failed", stage, message: `${stage} failed`, url: app.domain ? `https://${app.domain}` : undefined });
        await history.append({ appId, commit: targetCommit, kind: "rollback", state: "failed", stage, durationMs: Date.now() - startedAt });
      }
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n\nNext: inspect shis history ${appId} and systemctl --user status shibumi-server.`);
    }
  } finally {
    const started = await runner.run("systemctl", ["--user", "start", "shibumi-server.service"], { capture: true, timeoutMs: 30_000 });
    if (started.exitCode !== 0) log.error(`shibumi-server could not restart: ${started.stderr.trim()}\nNext: run systemctl --user start shibumi-server.`);
  }
}

export async function runCaddyCutover(home: string, appId: string): Promise<void> {
  intro(brand());
  const paths = installationPaths(home);
  const config = await loadConfig(paths.config);
  const app = config.apps[appId];
  if (!app) throw new Error(`unknown app: ${appId}`);
  if (!app.domain) throw new Error(`app ${appId} has no domain`);
  if (app.caddyMode !== "preserve") {
    outro(`${app.domain} already uses its Shibumi upstream.`);
    return;
  }
  const accepted = await confirm({
    message: `Switch ${app.domain} to healthy upstream 127.0.0.1:${app.hostPort}? sudo will validate and reload Caddy.`,
    initialValue: true,
  });
  if (cancelled(accepted) || !accepted) return stopSetup();
  await authorizeCaddySudo();
  await applyCaddyWithSudo({
    version: 1,
    action: "apply",
    mode: "cutover",
    site: {
      domain: app.domain,
      appId,
      appPort: app.hostPort,
      webhookPort: config.listen.port,
    },
  });
  await markCaddyManaged(home, appId);
  outro(`Caddy now routes ${app.domain} to 127.0.0.1:${app.hostPort}.`);
}

export async function runCaddyRefresh(home: string, appId: string): Promise<void> {
  intro(brand());
  const config = await loadConfig(installationPaths(home).config);
  const app = config.apps[appId];
  if (!app) throw new Error(`unknown app: ${appId}\n\nNext: run shis list and retry with a registered app ID.`);
  if (!app.domain) throw new Error(`app ${appId} has no domain\n\nNext: register its domain before refreshing Caddy.`);
  if (app.caddyMode === "preserve") throw new Error(`Caddy cutover is still pending for ${app.domain}.\n\nNext: run shis caddy-cutover ${appId}.`);
  if (app.caddyMode !== "managed") throw new Error(`Caddy is not managed for ${app.domain}.\n\nNext: update its reverse_proxy manually or register it with managed Caddy.`);
  const accepted = await confirm({
    message: `Refresh managed Caddy route for ${app.domain}? sudo will validate and reload Caddy.`,
    initialValue: true,
  });
  if (cancelled(accepted) || !accepted) return stopSetup();
  await applyCaddyWithSudo({
    version: 1,
    action: "apply",
    mode: "refresh",
    site: {
      domain: app.domain,
      appId,
      appPort: app.hostPort,
      webhookPort: config.listen.port,
    },
  });
  outro(`Caddy retries ${app.domain} upstream for ${APP_RETRY_BUDGET_MS / 1_000} seconds during container replacement.`);
}

export async function runInteractiveAdd(options: { home: string; yes?: boolean } & Partial<SetupAnswers>): Promise<void> {
  intro(brand());
  const { home, yes = false, ...provided } = options;
  let existing: Partial<SetupAnswers> = {};
  let existingCaddyMode: AddAppOptions["caddyMode"];
  if (provided.domain) {
    try {
      const app = (await loadConfig(installationPaths(home).config)).apps[appIdForDomain(provided.domain)];
      if (app) {
        existing = {
          domain: provided.domain,
          repository: app.repository,
          checkout: app.checkout,
          hostPort: app.hostPort,
          ref: app.ref,
          composeFile: app.composeFile,
          composeCommand: app.composeCommand,
          service: app.service,
          healthPath: new URL(app.healthUrl).pathname,
        };
        existingCaddyMode = app.caddyMode;
      }
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("apps must contain at least one app")) throw error;
    }
  }
  const initial = mergeSetupAnswers(existing, provided);
  initial.composeCommand = await resolveComposeCommand(initial.composeCommand);
  if (initial.domain) {
    const progress = spinner();
    progress.start(`Checking DNS for ${initial.domain}`);
    const publicAddresses = await detectPublicAddresses();
    const dns = await checkDomainDns(initial.domain, publicAddresses);
    if (dns.state === "unknown") {
      progress.error("DNS lookup could not be confirmed");
      cancel([
        `Resolver checks for ${initial.domain} failed after three attempts. No changes were made.`,
        ...dns.errors.map((error) => `  ${error}`),
        `Check from this server: dig A ${initial.domain} && dig AAAA ${initial.domain}`,
        "Rerun this command after DNS resolution recovers.",
      ].join("\n"));
      return;
    }
    if (dns.state === "missing") {
      progress.error("DNS is not configured");
      const cloudflare = dns.nameservers.some((server) => server.endsWith(".cloudflare.com"));
      cancel([
        `Add DNS for ${initial.domain}, then rerun this command.`,
        ...(publicAddresses.length > 0
          ? publicAddresses.map((address) => `${address.includes(":") ? "AAAA" : "A"}  ${initial.domain}  ${address}`)
          : ["Public server address could not be detected; add the VPS address manually."]),
        ...(cloudflare ? ["Cloudflare dashboard: https://dash.cloudflare.com/"] : []),
      ].join("\n"));
      return;
    }
    progress.stop(dns.state === "ready" ? "DNS points to this server" : `DNS detected (${dns.state})`);
    if (dns.state === "elsewhere" && !yes) {
      const migrate = await confirm({
        message: `${initial.domain} resolves elsewhere. Prepare a staged migration to this server?`,
        initialValue: false,
      });
      if (cancelled(migrate) || !migrate) return stopSetup();
    }
  }
  const hostPort = initial.hostPort ?? await automaticPort(home, initial.domain);
  if (yes && (!initial.domain || !initial.repository)) throw new Error("add --yes requires domain and --repository");
  const answers = await promptForApp({
    ...initial,
    hostPort,
    checkout: initial.checkout ?? (yes && initial.domain ? defaultCheckout(initial.domain, home) : undefined),
  }, home);
  if (!answers) return;
  if (!answers.healthPath) {
    try {
      const compose = await readFile(join(answers.checkout, answers.composeFile ?? "compose.yaml"), "utf8");
      answers.healthPath = /https?:\/\/(?:127\.0\.0\.1|localhost):\d+(\/[^\s"'\\]*)/.exec(compose)?.[1] ?? "/healthz";
      log.info(`Health path ${answers.healthPath} (${answers.healthPath === "/healthz" ? "default" : "detected from Compose"})`);
    } catch {
      answers.healthPath = "/healthz";
      log.info("Health path /healthz (default)");
    }
  }
  const caddy = existingCaddyMode ? undefined : await promptForCaddy(answers, yes);
  if (!existingCaddyMode && !caddy) return;
  if (caddy?.site.aliases?.length) {
    const expected = await detectPublicAddresses();
    const activeAliases: string[] = [];
    for (const alias of caddy.site.aliases) {
      const status = await checkDomainDns(alias, expected);
      if (status.state === "ready" || status.state === "cloudflare") activeAliases.push(alias);
      else if (status.state === "unknown") log.warn(`Skipping alias ${alias}: DNS lookup could not be confirmed`);
      else log.warn(`Skipping alias ${alias}: DNS is not ready`);
    }
    caddy.site.aliases = activeAliases;
  }
  if (!answers.dryRun && caddy) await authorizeCaddySudo();

  const action = answers.dryRun ? "preview" : "add";
  const progress = spinner();
  const pause = withSpinnerPause(
    progress,
    () => `${answers.dryRun ? "Previewing" : "Adding"} ${answers.domain}`,
    (mismatch) => confirmCheckoutReplacement(mismatch, yes),
  );
  const checkouts = new GitCheckoutManager(new BunCommandRunner(), pause.confirm);
  pause.start();
  let app;
  try {
    app = await addApp({
      home,
      ...answers,
      caddyMode: existingCaddyMode ?? (caddy?.mode === "preserve" ? "preserve" : "managed"),
    }, undefined, checkouts);
    progress.stop(`${answers.dryRun ? "Previewed" : existingCaddyMode ? "Already configured" : "Added"} ${answers.domain}`);
  } catch (error) {
    if (pause.active()) progress.error(`Failed to ${action} ${answers.domain}`);
    else log.error(`Failed to ${action} ${answers.domain}`);
    throw error;
  }

  if (!answers.dryRun && caddy) await applyCaddyWithSudo(caddy);

  if (answers.dryRun) {
    outro([
      `App ID: ${app.appId}`,
      `Checkout: ${answers.checkout}`,
      `Webhook URL: https://${answers.domain}/hooks/github/${app.appId}`,
      `Webhook secret variable: ${app.secretEnvironmentVariable}`,
      `Caddy upstream: 127.0.0.1:${answers.hostPort}`,
      `Caddy mode: ${existingCaddyMode ?? caddy?.mode}`,
      "Preview complete. No changes made. Sudo was not used.",
    ].join("\n"));
    return;
  }

  log.success(`${answers.domain} is ready`);
  log.info(formatReadySummary({
    domain: answers.domain,
    appId: app.appId,
    hostPort: answers.hostPort,
    caddy: existingCaddyMode
      ? "already configured"
      : caddy?.mode === "preserve" ? "existing upstream preserved" : "configured and reloaded",
  }));
  outro(registrationOutcome());
}

export async function runSetRepository(
  home: string,
  selector: string,
  repository: string,
  ref: string | undefined,
  yes = false,
  services: ServiceManager = new SystemdUserServiceManager(),
  checkouts: CheckoutManager = new GitCheckoutManager(),
  ui: InteractiveUi = defaultUi,
): Promise<void> {
  ui.intro(brand());
  const app = (await registeredApps(home)).find((item) => item.appId === selector || item.domain === selector);
  if (!app) throw new Error(`unknown app: ${selector}.\n\nNext: run shis list and choose a domain or app ID.`);
  const backup = `${app.checkout}.bak`;
  // Check before asking: there's no point confirming a move that's going to
  // be refused anyway.
  if (existsSync(backup)) {
    throw new Error(`${backup} already exists.\n\nNext: remove or rename ${backup}, then rerun set-repository.`);
  }
  ui.log.info([
    `App         ${app.domain} (${app.appId})`,
    `Repository  github:${app.repository} -> github:${repository}`,
    `Checkout    ${app.checkout} moves to ${backup}; fresh clone from github:${repository} (Compose file is re-detected)`,
    "Environment  existing .env and .env.production files are retained",
  ].join("\n"));
  if (!yes) {
    const accepted = await ui.confirm({
      message: `Repoint ${app.appId}? Old checkout moves to .bak, fresh clone.`,
      initialValue: false,
    });
    if (cancelled(accepted) || !accepted) {
      ui.cancel("set-repository cancelled.");
      return;
    }
  }

  const progress = ui.spinner();
  progress.start(`Cloning github:${repository}`);
  let result;
  try {
    result = await setAppRepository(home, app.appId, repository, ref, services, checkouts);
    progress.stop(`Repository updated for ${app.domain}`);
  } catch (error) {
    progress.error(`Could not repoint ${app.domain}`);
    throw error;
  }
  ui.outro(`Repository updated. Next deploy ships from github:${result.repository}.`);
}
