import { readFile, statfs } from "node:fs/promises";
import { freemem, homedir } from "node:os";
import { join } from "node:path";
import { appEnvPath, readAppEnv } from "./app-env";
import { APP_RETRY_BUDGET_MS } from "./caddy";
import { composePath, type AppConfig } from "./config";

export interface CommandOptions {
  cwd?: string;
  env?: Record<string, string>;
  capture?: boolean;
  timeoutMs?: number;
  stdin?: "ignore" | "inherit";
  input?: string;
  onOutput?(line: string): void | Promise<void>;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface CommandRunner {
  run(command: string, args: string[], options?: CommandOptions): Promise<CommandResult>;
}

export interface DeploymentLogger {
  info(message: string, details?: Record<string, unknown>): void;
  warn?(message: string, details?: Record<string, unknown>): void;
  error(message: string, details?: Record<string, unknown>): void;
}

export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ResourceAvailability {
  memoryBytes: number;
  diskBytes: number;
}

export interface ResourceInspector {
  available(checkout: string): Promise<ResourceAvailability>;
}

export interface DeployDependencies {
  runner: CommandRunner;
  resources: ResourceInspector;
  fetch: Fetcher;
  sleep(milliseconds: number): Promise<void>;
  logger: DeploymentLogger;
  onStage?(stage: string): void | Promise<void>;
  onOutput?(stage: string, line: string): void | Promise<void>;
}

export interface DeployMetadata {
  commit: string;
  deployedAt: string;
}

export class DeploymentError extends Error {
  constructor(
    readonly stage: string,
    message: string,
  ) {
    super(message);
    this.name = "DeploymentError";
  }
}

export function retryBudgetSummary(action: string, readinessMs: number, budgetMs = APP_RETRY_BUDGET_MS): string {
  if (!action || !Number.isInteger(readinessMs) || readinessMs < 0 || !Number.isInteger(budgetMs) || budgetMs < 1) {
    throw new Error("invalid retry budget measurement");
  }
  const difference = Math.abs(budgetMs - readinessMs);
  return `${action} in ${readinessMs}ms; Caddy retry budget ${budgetMs}ms; ${readinessMs <= budgetMs ? `headroom ${difference}ms` : `exceeded by ${difference}ms`}`;
}

function cleanEnvironment(extra: Record<string, string>): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) environment[key] = value;
  }
  delete environment.SHIS_ALERT_WEBHOOK;
  return { ...environment, ...extra };
}

export class BunCommandRunner implements CommandRunner {
  async run(command: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
    const capture = options.capture ?? false;
    const pipe = capture || options.onOutput !== undefined;
    let timedOut = false;
    const subprocess = Bun.spawn([command, ...args], {
      cwd: options.cwd,
      env: cleanEnvironment(options.env ?? {}),
      stdin: options.input === undefined ? options.stdin ?? "ignore" : "pipe",
      stdout: pipe ? "pipe" : "inherit",
      stderr: pipe ? "pipe" : "inherit",
      detached: process.platform !== "win32",
    });
    if (options.input !== undefined) {
      subprocess.stdin!.write(options.input);
      subprocess.stdin!.end();
    }
    const timer = options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          try {
            if (process.platform === "win32") subprocess.kill("SIGKILL");
            else process.kill(-subprocess.pid, "SIGKILL");
          } catch {
            subprocess.kill("SIGKILL");
          }
        }, options.timeoutMs);

    const consume = async (stream: ReadableStream<Uint8Array>, target: NodeJS.WriteStream): Promise<string> => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let value = "";
      let pending = "";
      while (true) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        const text = decoder.decode(chunk, { stream: true });
        if (capture) value += text;
        else target.write(text);
        pending += text;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) await options.onOutput?.(line);
      }
      pending += decoder.decode();
      if (pending.trim()) await options.onOutput?.(pending);
      return value;
    };

    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        subprocess.exited,
        pipe ? consume(subprocess.stdout!, process.stdout) : Promise.resolve(""),
        pipe ? consume(subprocess.stderr!, process.stderr) : Promise.resolve(""),
      ]);
      return { exitCode, stdout, stderr, timedOut };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

export class HostResourceInspector implements ResourceInspector {
  async available(checkout: string): Promise<ResourceAvailability> {
    const [memoryBytes, filesystem] = await Promise.all([
      availableMemoryBytes(),
      statfs(checkout),
    ]);
    return {
      memoryBytes,
      diskBytes: filesystem.bavail * filesystem.bsize,
    };
  }
}

async function availableMemoryBytes(): Promise<number> {
  if (process.platform === "linux") {
    const memoryInfo = await readFile("/proc/meminfo", "utf8");
    const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(memoryInfo);
    if (!available) throw new Error("cannot determine available memory from /proc/meminfo");
    return Number(available[1]) * 1024;
  }
  return freemem();
}

export async function runChecked(
  dependencies: DeployDependencies,
  stage: string,
  command: string,
  args: string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  await dependencies.onStage?.(stage);
  dependencies.logger.info("deployment stage started", { stage });
  const stream = stage === "build" && dependencies.onOutput
    ? { ...options, onOutput: (line: string) => dependencies.onOutput?.(stage, line) }
    : options;
  const result = await dependencies.runner.run(command, args, stream);
  if (result.timedOut) {
    throw new DeploymentError(stage, `${stage} timed out after ${options.timeoutMs}ms`);
  }
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim();
    throw new DeploymentError(stage, detail ? `${stage} failed: ${detail}` : `${stage} failed with exit code ${result.exitCode}`);
  }
  return result;
}

export async function composeAvailable(command: string[], runner: CommandRunner): Promise<boolean> {
  const [executable, ...prefix] = command;
  const result = await runner.run(executable, [...prefix, "version"], { capture: true, timeoutMs: 10_000 });
  if (result.timedOut || result.exitCode !== 0) return false;
  const version = /podman-compose version\s+v?(\d+\.\d+\.\d+)/i.exec(`${result.stdout}\n${result.stderr}`)?.[1];
  if (version && Bun.semver.order(version, "1.5.0") < 0) {
    throw new DeploymentError("config", `podman-compose ${version} can turn CMD health checks into shell commands. Next: install podman-compose >=1.5.0 and verify the configured composeCommand, including absolute paths.`);
  }
  return true;
}

export async function verifyCompose(app: AppConfig, runner: CommandRunner) {
  if (!await composeAvailable(app.composeCommand, runner)) {
    throw new DeploymentError("config", "Compose version check failed. Next: verify the configured composeCommand version.");
  }
}

// Read only the fields we need, never container environments or command lines.
export async function containers(runner: CommandRunner) {
  const result = await runner.run("podman", ["ps", "--all", "--format",
    '{{.ID}}|{{.Names}}|{{.Restarts}}|{{.State}}|{{.ListContainer.Status}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}',
  ], { capture: true, timeoutMs: 10_000 });
  if (result.exitCode || result.timedOut) throw new Error("Podman snapshot failed");
  return result.stdout.trim().split("\n").filter(Boolean).map(line => {
    const [id, name, count, state, health, project, service] = line.split("|");
    return { id, name, restarts: Number(count), running: state === "running", health, project, service };
  });
}

export async function waitForHealth(app: AppConfig, dependencies: DeployDependencies): Promise<void> {
  let detail = "";
  let checked: string | undefined;
  for (let attempt = 1; attempt <= app.healthAttempts; attempt += 1) {
    try {
      const response = await dependencies.fetch(app.healthUrl, {
        redirect: "error",
        signal: AbortSignal.timeout(Math.min(app.healthIntervalMs * 2, 5_000)),
      });
      if (response.ok) {
        const container = (await containers(dependencies.runner)).find(c => c.running && c.project === app.composeProject && c.service === app.service);
        if (!container) {
          detail = "; no running container matched the Compose project and service";
        } else {
          if (!container.health || container.health === "healthy") return;
          detail = "; HTTP passed but the Podman health check failed. Next: inspect the container health command and Compose provider.";
          // The first scheduled check may be a minute away. Run it once, not
          // on every HTTP retry (which would consume the failure budget).
          if (container.health === "starting" && checked !== container.id) {
            checked = container.id;
            const check = await dependencies.runner.run("podman", ["healthcheck", "run", container.id], { capture: true, timeoutMs: 5_000 });
            if (!check.timedOut && check.exitCode === 0) return;
          }
        }
      }
    } catch {
      // The app may still be starting. Retry until the configured deadline.
    }
    if (attempt < app.healthAttempts) await dependencies.sleep(app.healthIntervalMs);
  }
  throw new DeploymentError("health", `health check did not pass after ${app.healthAttempts} attempts${detail}`);
}

export function composeOverride(service: string, image?: string, metadata?: DeployMetadata, appEnv: Record<string, string> = {}): string {
  const envEntries: Array<[string, string]> = [];
  if (metadata) {
    envEntries.push(["SHIBUMI_COMMIT", metadata.commit], ["SHIBUMI_DEPLOYED_AT", metadata.deployedAt]);
  }
  // App-managed env (shis env set) overrides nothing Shibumi owns: the two
  // SHIBUMI_* keys are reserved and win over any stored value of the same name.
  for (const [key, value] of Object.entries(appEnv)) {
    if (key !== "SHIBUMI_COMMIT" && key !== "SHIBUMI_DEPLOYED_AT") envEntries.push([key, value]);
  }
  const environment =
    envEntries.length > 0
      ? `    environment:\n${envEntries.map(([key, value]) => `      ${key}: ${JSON.stringify(value)}`).join("\n")}`
      : undefined;
  const properties = [image && `    image: ${JSON.stringify(image)}`, environment].filter(Boolean).join("\n");
  return `services:\n  ${JSON.stringify(service)}:\n${properties}\n`;
}

export function composeInvocation(
  appId: string,
  app: AppConfig,
  image?: string,
  metadata?: DeployMetadata,
  appEnv: Record<string, string> = {},
): {
  executable: string;
  compose: string[];
  options: CommandOptions;
} {
  const [executable, ...prefix] = app.composeCommand;
  const compose = [...prefix, "--project-name", app.composeProject, "--file", composePath(app)];
  const options: CommandOptions = { env: { SHIBUMI_PORT: String(app.hostPort) } };
  if (image || metadata || Object.keys(appEnv).length > 0) {
    compose.push("--file", "-");
    options.input = composeOverride(app.service, image, metadata, appEnv);
  }
  return { executable, compose, options };
}

// Reads the per-app env store from the server config directory. Runs on the
// server as the app user, so homedir() is correct.
export function loadAppEnv(appId: string): Record<string, string> {
  return readAppEnv(appEnvPath(join(homedir(), ".config", "shibumi-server"), appId));
}

export function defaultDeployDependencies(logger: DeploymentLogger = console): DeployDependencies {
  return {
    runner: new BunCommandRunner(),
    resources: new HostResourceInspector(),
    fetch,
    sleep: (milliseconds) => Bun.sleep(milliseconds),
    logger,
  };
}
