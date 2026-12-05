import { randomBytes } from "node:crypto";
import { chmod, cp, lstat, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { appEnvPath } from "./app-env";
import {
  GitCheckoutManager,
  type CheckoutManager,
  type CheckoutMismatch,
  type ConfirmCheckoutReplacement,
} from "./checkout";
import { parseConfig, type AppConfig, type ServerConfig } from "./config";
import { BunCommandRunner, type CommandRunner } from "./deploy";
import {
  renderLauncher,
  renderServiceUnit,
  SystemdUserServiceManager,
  type ServiceManager,
} from "./systemd";

export {
  GitCheckoutManager,
  type CheckoutManager,
  type CheckoutMismatch,
  type ConfirmCheckoutReplacement,
} from "./checkout";
export {
  applyProfileFallback,
  ensurePathIntegration,
  trySymlinkPath,
  type PathIntegrationResult,
} from "./path-integration";
export {
  SystemdUserServiceManager,
  type ServiceManager,
} from "./systemd";

const PACKAGE_FILES = ["src", "docs", "examples", "README.md", "LICENSE", "package.json", "runtime-lock.json"];
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface InstallationPaths {
  configDirectory: string;
  config: string;
  secrets: string;
  dataDirectory: string;
  statusDirectory: string;
  historyDirectory: string;
  logsDirectory: string;
  releasesDirectory: string;
  currentRelease: string;
  binDirectory: string;
  launcher: string;
  shortLauncher: string;
  systemdDirectory: string;
  service: string;
}

export interface InitializeOptions {
  home: string;
  packageRoot: string;
  bunExecutable: string;
}

export interface AddAppOptions {
  home: string;
  domain: string;
  repository: string;
  dryRun?: boolean;
  checkout: string;
  hostPort: number;
  testCommand?: string[];
  ref?: string;
  composeFile?: string;
  composeCommand?: string[];
  service?: string;
  healthPath?: string;
  deploymentMode?: "build" | "prebuilt";
  caddyMode?: "preserve" | "managed";
}

export interface AddAppResult {
  appId: string;
  secretEnvironmentVariable: string;
  config: ServerConfig;
}

export interface RegisteredApp {
  appId: string;
  domain: string;
  repository: string;
  checkout: string;
  hostPort: number;
  healthUrl: string;
  healthIntervalMs: number;
  caddyMode?: "preserve" | "managed";
}

export interface RemoveAppResult {
  app: RegisteredApp;
  remainingApps: number;
  containerWarning?: string;
}

export function installationPaths(home: string): InstallationPaths {
  const configDirectory = join(home, ".config", "shibumi-server");
  const dataDirectory = join(home, ".local", "share", "shibumi-server");
  return {
    configDirectory,
    config: join(configDirectory, "config.json"),
    secrets: join(configDirectory, "secrets.env"),
    dataDirectory,
    statusDirectory: join(dataDirectory, "status"),
    historyDirectory: join(dataDirectory, "history"),
    logsDirectory: join(dataDirectory, "logs"),
    releasesDirectory: join(dataDirectory, "releases"),
    currentRelease: join(dataDirectory, "current"),
    binDirectory: join(home, ".local", "bin"),
    launcher: join(home, ".local", "bin", "shibumi-server"),
    shortLauncher: join(home, ".local", "bin", "shis"),
    systemdDirectory: join(home, ".config", "systemd", "user"),
    service: join(home, ".config", "systemd", "user", "shibumi-server.service"),
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function atomicWrite(path: string, content: string, mode: number): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(temporary, content, { mode });
    await chmod(temporary, mode);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

function initialConfig(): Record<string, unknown> {
  return {
    listen: {
      hostname: "127.0.0.1",
      port: 8787,
      maxBodyBytes: 1_048_576,
    },
    apps: {},
  };
}

export async function initializeInstallation(
  options: InitializeOptions,
  services: ServiceManager = new SystemdUserServiceManager(),
): Promise<{ version: string; paths: InstallationPaths }> {
  const packageRoot = resolve(options.packageRoot);
  const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { version?: unknown };
  if (typeof packageJson.version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(packageJson.version)) {
    throw new Error("package version is missing or unsafe");
  }

  const paths = installationPaths(resolve(options.home));
  const bunExecutable = resolve(options.bunExecutable);
  const unit = renderServiceUnit(paths, bunExecutable);
  await mkdir(paths.configDirectory, { recursive: true, mode: 0o700 });
  await chmod(paths.configDirectory, 0o700);
  await mkdir(paths.releasesDirectory, { recursive: true, mode: 0o700 });
  await mkdir(paths.statusDirectory, { recursive: true, mode: 0o700 });
  await mkdir(paths.historyDirectory, { recursive: true, mode: 0o700 });
  await mkdir(paths.logsDirectory, { recursive: true, mode: 0o700 });
  await mkdir(paths.binDirectory, { recursive: true, mode: 0o700 });
  await mkdir(paths.systemdDirectory, { recursive: true, mode: 0o700 });

  const release = join(paths.releasesDirectory, packageJson.version);
  if (!await exists(release)) {
    const staging = join(paths.releasesDirectory, `.${packageJson.version}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    await mkdir(staging, { mode: 0o700 });
    try {
      for (const entry of PACKAGE_FILES) {
        const source = join(packageRoot, entry);
        if (!await exists(source)) throw new Error(`package is missing ${entry}`);
        await cp(source, join(staging, entry), { recursive: true });
      }
      await rename(join(staging, "runtime-lock.json"), join(staging, "bun.lock"));
      const dependencies = Bun.spawn([
        bunExecutable, "install", "--frozen-lockfile", "--production", "--ignore-scripts",
      ], { cwd: staging, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
      const [exitCode, stderr] = await Promise.all([
        dependencies.exited,
        new Response(dependencies.stderr).text(),
      ]);
      if (exitCode !== 0) throw new Error(stderr.trim() || "cannot install pinned runtime dependencies");
      await rename(staging, release);
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  const nextLink = `${paths.currentRelease}.${process.pid}.next`;
  await rm(nextLink, { force: true });
  await symlink(relative(paths.dataDirectory, release), nextLink);
  await rename(nextLink, paths.currentRelease);

  const launcherSource = renderLauncher(paths.currentRelease, bunExecutable);
  await atomicWrite(paths.launcher, launcherSource, 0o755);
  await atomicWrite(paths.shortLauncher, launcherSource, 0o755);

  if (!await exists(paths.config)) {
    await atomicWrite(paths.config, `${JSON.stringify(initialConfig(), null, 2)}\n`, 0o600);
  } else {
    const config = await rawConfig(paths.config);
    const apps = config.apps;
    let migrated = false;
    if (apps && typeof apps === "object" && !Array.isArray(apps)) {
      for (const app of Object.values(apps)) {
        if (app && typeof app === "object" && !Array.isArray(app) && Number((app as Record<string, unknown>).retainedRollbackImages) > 1) {
          (app as Record<string, unknown>).retainedRollbackImages = 1;
          migrated = true;
        }
      }
    }
    if (migrated) await atomicWrite(paths.config, `${JSON.stringify(config, null, 2)}\n`, 0o600);
    else await chmod(paths.config, 0o600);
  }
  if (!await exists(paths.secrets)) await atomicWrite(paths.secrets, "", 0o600);
  else await chmod(paths.secrets, 0o600);
  await atomicWrite(paths.service, unit, 0o600);
  await services.reload();

  return { version: packageJson.version, paths };
}

export async function uninstallInstallation(
  home: string,
  purge = false,
  services: ServiceManager = new SystemdUserServiceManager(),
): Promise<InstallationPaths> {
  const paths = installationPaths(resolve(home));
  if (await exists(paths.service)) {
    await services.disableAndStop();
    await rm(paths.service, { force: true });
    await services.reloadUnits();
  }
  await rm(paths.launcher, { force: true });
  await rm(paths.shortLauncher, { force: true });
  await rm(paths.dataDirectory, { recursive: true, force: true });
  if (purge) await rm(paths.configDirectory, { recursive: true, force: true });
  return paths;
}

export function appIdForDomain(domain: string): string {
  const normalized = domain.toLowerCase();
  if (!DOMAIN.test(normalized)) throw new Error("domain must be a lowercase public hostname such as example.com");
  const appId = normalized.replaceAll("-", "--").replaceAll(".", "-");
  if (appId.length > 63) throw new Error("domain is too long to use as an app id");
  return appId;
}

function secretName(appId: string): string {
  return `SHIBUMI_SECRET_${appId.replaceAll("-", "_").toUpperCase()}`;
}

async function rawConfig(path: string): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`cannot read config ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("config must be an object");
  return value as Record<string, unknown>;
}

function sameApp(left: AppConfig, right: AppConfig): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export async function addApp(
  options: AddAppOptions,
  services: ServiceManager = new SystemdUserServiceManager(),
  checkouts: CheckoutManager = new GitCheckoutManager(),
): Promise<AddAppResult> {
  const paths = installationPaths(resolve(options.home));
  if (!await exists(paths.currentRelease) || !await exists(paths.service)) {
    throw new Error("shibumi-server is not initialized; run init first");
  }
  if (!Number.isInteger(options.hostPort)) throw new Error("port must be an integer");
  if (!isAbsolute(options.checkout)) throw new Error("checkout must be an absolute path");
  if (options.testCommand?.length === 0) throw new Error("test command must not be empty");
  const healthPath = options.healthPath ?? "/healthz";
  if (!/^\/(?!\/)[^?#\0]*$/.test(healthPath)) {
    throw new Error("health path must be an absolute path without a query or fragment");
  }

  const appId = appIdForDomain(options.domain);
  const secretEnvironmentVariable = secretName(appId);
  const root = await rawConfig(paths.config);
  const apps = root.apps;
  if (!apps || typeof apps !== "object" || Array.isArray(apps)) throw new Error("config.apps must be an object");

  let composeFile = options.composeFile ?? "compose.yaml";
  const candidateWithCompose = (file: string) => ({
    ...root,
    apps: {
      ...(apps as Record<string, unknown>),
      [appId]: {
        domain: options.domain,
        repository: options.repository,
        ref: options.ref ?? "refs/heads/main",
        checkout: options.checkout,
        composeFile: file,
        composeCommand: options.composeCommand ?? ["podman", "compose"],
        composeProject: appId,
        service: options.service ?? "web",
        hostPort: options.hostPort,
        testCommand: options.testCommand,
        healthUrl: `http://127.0.0.1:${options.hostPort}${healthPath}`,
        secretEnvironmentVariable,
        minimumFreeMemoryMb: options.deploymentMode === "prebuilt" ? 512 : 2_048,
        minimumFreeDiskMb: 4_096,
        buildTimeoutMs: 600_000,
        healthAttempts: 20,
        healthIntervalMs: 500,
        releaseRetention: 2,
        deploymentMode: options.deploymentMode ?? "build",
        caddyMode: options.caddyMode,
      },
    },
  });
  let candidate = candidateWithCompose(composeFile);
  let parsed = parseConfig(candidate);
  const existing = (apps as Record<string, unknown>)[appId];
  if (existing !== undefined) {
    const existingConfig = parseConfig(root).apps[appId];
    if (!sameApp(existingConfig, parsed.apps[appId])) throw new Error(`app ${appId} already exists with different settings`);
  }
  if (options.dryRun) return { appId, secretEnvironmentVariable, config: parsed };

  if (existing === undefined) {
    composeFile = await checkouts.prepare(options);
    candidate = candidateWithCompose(composeFile);
    parsed = parseConfig(candidate);
    const secrets = await readFile(paths.secrets, "utf8");
    const existingSecret = new RegExp(`^${secretEnvironmentVariable}=([^\\r\\n]*)$`, "m").exec(secrets)?.[1];
    if (existingSecret !== undefined && !/^[a-f0-9]{64}$/.test(existingSecret)) {
      throw new Error(`${secretEnvironmentVariable} exists but is not a 32-byte hex secret`);
    }
    if (existingSecret === undefined) {
      const secret = randomBytes(32).toString("hex");
      const prefix = secrets.length === 0 || secrets.endsWith("\n") ? secrets : `${secrets}\n`;
      await atomicWrite(paths.secrets, `${prefix}${secretEnvironmentVariable}=${secret}\n`, 0o600);
    }
    await atomicWrite(paths.config, `${JSON.stringify(candidate, null, 2)}\n`, 0o600);
  }

  await services.enableAndRestart();
  return { appId, secretEnvironmentVariable, config: parsed };
}

export async function setDeploymentMode(
  home: string,
  appId: string,
  mode: "build" | "prebuilt",
  services: ServiceManager = new SystemdUserServiceManager(),
): Promise<void> {
  const paths = installationPaths(resolve(home));
  const root = await rawConfig(paths.config);
  const apps = root.apps;
  if (!apps || typeof apps !== "object" || Array.isArray(apps)) throw new Error("config.apps must be an object");
  const app = (apps as Record<string, unknown>)[appId];
  if (!app || typeof app !== "object" || Array.isArray(app)) throw new Error(`unknown app: ${appId}`);
  const candidate = {
    ...root,
    apps: {
      ...apps as Record<string, unknown>,
      [appId]: { ...app as Record<string, unknown>, deploymentMode: mode, minimumFreeMemoryMb: mode === "prebuilt" ? 512 : 2_048 },
    },
  };
  parseConfig(candidate);
  await atomicWrite(paths.config, `${JSON.stringify(candidate, null, 2)}\n`, 0o600);
  await services.enableAndRestart();
}

export async function enablePrebuiltApp(
  home: string,
  appId: string,
  services: ServiceManager = new SystemdUserServiceManager(),
): Promise<void> {
  await setDeploymentMode(home, appId, "prebuilt", services);
}

export async function registeredApps(home: string): Promise<RegisteredApp[]> {
  const paths = installationPaths(resolve(home));
  const root = await rawConfig(paths.config);
  const rawApps = root.apps;
  if (!rawApps || typeof rawApps !== "object" || Array.isArray(rawApps)) throw new Error("config.apps must be an object");
  if (Object.keys(rawApps).length === 0) return [];
  const apps = parseConfig(root).apps;
  return Object.entries(apps).map(([appId, app]) => ({
    appId,
    domain: app.domain ?? appId,
    repository: app.repository,
    checkout: app.checkout,
    hostPort: app.hostPort,
    healthUrl: app.healthUrl,
    healthIntervalMs: app.healthIntervalMs,
    caddyMode: app.caddyMode,
  })).sort((left, right) => left.domain.localeCompare(right.domain));
}

export async function removeApp(
  home: string,
  selector: string,
  services: ServiceManager = new SystemdUserServiceManager(),
  runner: CommandRunner = new BunCommandRunner(),
): Promise<RemoveAppResult> {
  const paths = installationPaths(resolve(home));
  const root = await rawConfig(paths.config);
  const parsed = parseConfig(root);
  const match = Object.entries(parsed.apps).find(([appId, app]) => appId === selector || app.domain === selector);
  if (!match) throw new Error(`unknown app: ${selector}.\n\nNext: run shis list and choose a domain or app ID.`);
  const [appId, app] = match;
  const appRecord: RegisteredApp = {
    appId,
    domain: app.domain ?? appId,
    repository: app.repository,
    checkout: app.checkout,
    hostPort: app.hostPort,
    healthUrl: app.healthUrl,
    healthIntervalMs: app.healthIntervalMs,
    caddyMode: app.caddyMode,
  };

  const nextApps = { ...(root.apps as Record<string, unknown>) };
  delete nextApps[appId];
  const candidate = { ...root, apps: nextApps };
  if (Object.keys(nextApps).length > 0) parseConfig(candidate);

  const secrets = await readFile(paths.secrets, "utf8");
  const nextSecrets = secrets.split(/(?<=\n)/).filter((line) => !line.startsWith(`${app.secretEnvironmentVariable}=`)).join("");
  await atomicWrite(paths.config, `${JSON.stringify(candidate, null, 2)}\n`, 0o600);
  await atomicWrite(paths.secrets, nextSecrets, 0o600);
  await rm(join(paths.statusDirectory, `${appId}.json`), { force: true });
  await rm(join(paths.statusDirectory, "queue", `${appId}.json`), { force: true });
  await rm(join(paths.historyDirectory, `${appId}.jsonl`), { force: true });
  await rm(join(paths.logsDirectory, `${appId}.log`), { force: true });
  // The per-app environment store holds secrets; removal must not leave them
  // on disk after the app is gone.
  await rm(appEnvPath(paths.configDirectory, appId), { force: true });

  let containerWarning: string | undefined;
  const [executable, ...prefix] = app.composeCommand;
  const stopped = await runner.run(executable, [
    ...prefix,
    "--project-name", app.composeProject,
    "--file", resolve(app.checkout, app.composeFile),
    "down",
  ], { capture: true, timeoutMs: 120_000, env: { SHIBUMI_PORT: String(app.hostPort) } });
  if (stopped.exitCode !== 0) containerWarning = stopped.stderr.trim() || `${executable} compose down failed`;

  if (Object.keys(nextApps).length === 0) await services.disableAndStop();
  else await services.enableAndRestart();
  return { app: appRecord, remainingApps: Object.keys(nextApps).length, containerWarning };
}

export async function markCaddyManaged(home: string, appId: string): Promise<void> {
  const paths = installationPaths(resolve(home));
  const root = await rawConfig(paths.config);
  const apps = root.apps;
  if (!apps || typeof apps !== "object" || Array.isArray(apps)) throw new Error("config.apps must be an object");
  const app = (apps as Record<string, unknown>)[appId];
  if (!app || typeof app !== "object" || Array.isArray(app)) throw new Error(`unknown app: ${appId}`);
  const candidate = {
    ...root,
    apps: { ...apps as Record<string, unknown>, [appId]: { ...app as Record<string, unknown>, caddyMode: "managed" } },
  };
  parseConfig(candidate);
  await atomicWrite(paths.config, `${JSON.stringify(candidate, null, 2)}\n`, 0o600);
}

export interface SetRepositoryResult {
  appId: string;
  domain: string;
  checkout: string;
  backup: string;
  repository: string;
  ref: string;
}

const CHECKOUT_ENVIRONMENT_FILES = [".env", ".env.production"];

async function preserveCheckoutEnvironmentFiles(backup: string, checkout: string): Promise<void> {
  for (const filename of CHECKOUT_ENVIRONMENT_FILES) {
    const source = join(backup, filename);
    let sourceStats;
    try {
      sourceStats = await lstat(source);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error(`could not inspect ${source}: ${error instanceof Error ? error.message : String(error)}.\n\nNext: verify the old checkout, then rerun set-repository.`);
    }
    if (!sourceStats.isFile()) {
      throw new Error(`${source} is not a regular file.\n\nNext: replace it with a regular environment file, then rerun set-repository.`);
    }
    const destination = join(checkout, filename);
    const temporary = join(checkout, `.${filename}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      await cp(source, temporary);
      await chmod(temporary, 0o600);
      await rename(temporary, destination);
    } catch (error) {
      throw new Error(`could not preserve ${filename}: ${error instanceof Error ? error.message : String(error)}.\n\nNext: verify that ${checkout} is writable, then rerun set-repository.`);
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
}

export async function setAppRepository(
  home: string,
  selector: string,
  repository: string,
  ref: string | undefined,
  services: ServiceManager = new SystemdUserServiceManager(),
  checkouts: CheckoutManager = new GitCheckoutManager(),
): Promise<SetRepositoryResult> {
  const paths = installationPaths(resolve(home));
  const root = await rawConfig(paths.config);
  const rawApps = root.apps;
  if (!rawApps || typeof rawApps !== "object" || Array.isArray(rawApps)) throw new Error("config.apps must be an object");
  if (Object.keys(rawApps).length === 0) throw new Error(`unknown app: ${selector}.\n\nNext: run shis list and choose a domain or app ID.`);
  const parsed = parseConfig(root);
  const match = Object.entries(parsed.apps).find(([appId, app]) => appId === selector || app.domain === selector);
  if (!match) throw new Error(`unknown app: ${selector}.\n\nNext: run shis list and choose a domain or app ID.`);
  const [appId, app] = match;
  const backup = `${app.checkout}.bak`;
  if (await exists(backup)) {
    throw new Error(`${backup} already exists.\n\nNext: remove or rename ${backup}, then rerun set-repository.`);
  }
  const nextRef = ref ?? app.ref;

  // Validate the new repository/ref against config.apps.*.repository|ref grammar
  // before touching the checkout, so a bad value never leaves the app mid-move.
  const apps = root.apps as Record<string, unknown>;
  const existingApp = apps[appId] as Record<string, unknown>;
  parseConfig({ ...root, apps: { ...apps, [appId]: { ...existingApp, repository, ref: nextRef } } });

  await rename(app.checkout, backup);
  // Re-detects the Compose file for the new repository rather than reusing the
  // old app.composeFile: set-repository exists precisely to swap in an
  // unrelated repo, so assuming its layout matches the old one is unsafe.
  let candidate: { apps: Record<string, unknown> } & Record<string, unknown>;
  try {
    const composeFile = await checkouts.prepare({ repository, ref: nextRef, checkout: app.checkout });
    await preserveCheckoutEnvironmentFiles(backup, app.checkout);
    candidate = {
      ...root,
      apps: { ...apps, [appId]: { ...existingApp, repository, ref: nextRef, composeFile } },
    };
    parseConfig(candidate);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      // The failure may have happened after a real clone already populated
      // app.checkout (e.g. during Compose-file detection); a plain rename
      // back onto that non-empty directory would fail, so clear it first.
      await rm(app.checkout, { recursive: true, force: true });
      await rename(backup, app.checkout);
    } catch (revertError) {
      throw new Error(`${message}\n\nThe original checkout could not be restored from ${backup}: ${revertError instanceof Error ? revertError.message : String(revertError)}.\n\nNext: manually move ${backup} back to ${app.checkout}.`);
    }
    throw error;
  }

  await atomicWrite(paths.config, `${JSON.stringify(candidate, null, 2)}\n`, 0o600);
  await services.enableAndRestart();
  return { appId, domain: app.domain ?? appId, checkout: app.checkout, backup, repository, ref: nextRef };
}
