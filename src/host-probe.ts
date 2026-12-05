import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { BunCommandRunner, type CommandRunner } from "./deploy";
import { appIdForDomain, installationPaths } from "./install";

type WhichCommand = (command: string) => string | null;
type HealthFetcher = (url: string, init: RequestInit) => Promise<Response>;

export function findCommand(
  command: string,
  home = homedir(),
  which: WhichCommand = (name) => Bun.which(name),
): string | null {
  const resolved = which(command);
  if (resolved) return resolved;
  const local = join(home, ".local", "bin", command);
  return existsSync(local) ? local : null;
}

async function composeAvailable(command: string[], runner: CommandRunner): Promise<boolean> {
  const [executable, ...prefix] = command;
  const result = await runner.run(executable, [...prefix, "version"], { capture: true, timeoutMs: 10_000 });
  return !result.timedOut && result.exitCode === 0;
}

export async function resolveComposeCommand(
  preferred?: string[],
  which: WhichCommand = findCommand,
  runner: CommandRunner = new BunCommandRunner(),
): Promise<string[]> {
  if (preferred) {
    if (!await composeAvailable(preferred, runner)) {
      throw new Error(`${preferred.join(" ")} is not available.\n\nNext: install that Compose frontend and verify ${preferred.join(" ")} version.`);
    }
    if (preferred.length === 1 && preferred[0] === "podman-compose") return [which("podman-compose") ?? preferred[0]];
    return preferred;
  }
  if (await composeAvailable(["podman", "compose"], runner)) return ["podman", "compose"];
  const standalone = which("podman-compose");
  if (standalone && await composeAvailable([standalone], runner)) return [standalone];
  throw new Error("Podman Compose is not available.\n\nNext: install podman-compose with your Linux package manager, then run podman-compose version.");
}

export async function setupRequirementIssues(
  which: WhichCommand = findCommand,
  runner: CommandRunner = new BunCommandRunner(),
): Promise<string[]> {
  const requirements = [
    { command: "git", label: "Git" },
    { command: "podman", label: "Podman" },
    { command: "caddy", label: "Caddy" },
    { command: "systemctl", label: "systemd" },
  ];
  const available = new Set(requirements.filter(({ command }) => which(command)).map(({ command }) => command));
  const issues = requirements
    .filter(({ command }) => !available.has(command))
    .map(({ label }) => `${label} is not installed`);

  if (available.has("podman")) {
    const result = await runner.run("podman", ["info", "--format", "{{.Host.Security.Rootless}}"], {
      capture: true,
      timeoutMs: 10_000,
    });
    if (result.timedOut || result.exitCode !== 0 || result.stdout.trim() !== "true") {
      issues.push("Podman is not configured for the current user (rootless mode)");
    } else {
      try {
        await resolveComposeCommand(undefined, which, runner);
      } catch {
        issues.push("Podman Compose is not installed or usable (install podman-compose, then run podman-compose version)");
      }
    }
  }

  if (available.has("systemctl")) {
    const result = await runner.run("systemctl", ["--user", "show-environment"], {
      capture: true,
      timeoutMs: 10_000,
    });
    if (result.timedOut || result.exitCode !== 0) {
      issues.push("a systemd user session is not available");
    }
  }

  return issues;
}

export function defaultCheckout(domain: string, home: string): string {
  return join(home, "shibumi", appIdForDomain(domain));
}

function portAvailable(port: number): Promise<boolean> {
  return new Promise((resolveAvailability) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolveAvailability(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolveAvailability(true)));
  });
}

export async function nextAvailablePort(
  used: ReadonlySet<number>,
  available: (port: number) => Promise<boolean> = portAvailable,
  first = 9_001,
): Promise<number> {
  for (let port = first; port <= 65_535; port += 1) {
    if (!used.has(port) && await available(port)) return port;
  }
  throw new Error(`no available port found from ${first} to 65535`);
}

export async function automaticPort(home: string, domain?: string): Promise<number> {
  const paths = installationPaths(home);
  let value: unknown;
  try {
    value = JSON.parse(await readFile(paths.config, "utf8"));
  } catch (error) {
    throw new Error(`cannot read config ${paths.config}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const root = value && typeof value === "object" && !Array.isArray(value)
    ? value as { apps?: unknown; listen?: unknown }
    : undefined;
  const apps = root?.apps;
  if (!apps || typeof apps !== "object" || Array.isArray(apps)) throw new Error("config.apps must be an object");
  if (domain) {
    const existing = (apps as Record<string, unknown>)[appIdForDomain(domain)];
    if (existing && typeof existing === "object" && !Array.isArray(existing)) {
      const port = (existing as { hostPort?: unknown }).hostPort;
      if (Number.isInteger(port)) return port as number;
    }
  }
  const used = new Set(
    Object.values(apps)
      .map((app) => app && typeof app === "object" && !Array.isArray(app) ? (app as { hostPort?: unknown }).hostPort : undefined)
      .filter((port): port is number => Number.isInteger(port)),
  );
  if (root.listen && typeof root.listen === "object" && !Array.isArray(root.listen)) {
    const listenerPort = (root.listen as { port?: unknown }).port;
    if (Number.isInteger(listenerPort)) used.add(listenerPort as number);
  }
  return nextAvailablePort(used);
}

export async function checkAppHealth(
  healthUrl: string,
  timeoutMs: number,
  fetcher: HealthFetcher = fetch,
): Promise<{ healthy: boolean; detail: string }> {
  try {
    const response = await fetcher(healthUrl, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok
      ? { healthy: true, detail: `healthy (HTTP ${response.status})` }
      : { healthy: false, detail: `unhealthy (HTTP ${response.status})` };
  } catch {
    return { healthy: false, detail: "unreachable" };
  }
}
