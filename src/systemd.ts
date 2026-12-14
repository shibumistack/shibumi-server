import { isAbsolute, join } from "node:path";
import { BunCommandRunner, type CommandRunner } from "./deploy";

export interface ServiceManager {
  reload(): Promise<void>;
  reloadUnits(): Promise<void>;
  enableAndRestart(): Promise<void>;
  disableAndStop(): Promise<void>;
}

export class SystemdUserServiceManager implements ServiceManager {
  constructor(private readonly runner: CommandRunner = new BunCommandRunner()) {}

  async reload(): Promise<void> {
    await this.reloadUnits();
    await this.run(["--user", "try-restart", "shibumi-server.service"]);
  }

  async reloadUnits(): Promise<void> {
    await this.run(["--user", "daemon-reload"]);
  }

  async enableAndRestart(): Promise<void> {
    await this.run(["--user", "enable", "shibumi-server.service"]);
    await this.run(["--user", "restart", "shibumi-server.service"]);
  }

  async disableAndStop(): Promise<void> {
    await this.run(["--user", "disable", "--now", "shibumi-server.service"]);
  }

  private async run(args: string[]): Promise<void> {
    const result = await this.runner.run("systemctl", args, { capture: true, timeoutMs: 30_000 });
    if (result.timedOut) throw new Error(`systemctl ${args.slice(1).join(" ")} timed out`);
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || `systemctl ${args.slice(1).join(" ")} failed`);
    }
  }
}

function systemdPath(value: string): string {
  if (!isAbsolute(value) || /[\s'"\\%]/.test(value)) {
    throw new Error(`path is unsafe for a systemd unit: ${value}`);
  }
  return value;
}

function systemdQuote(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function renderLauncher(currentRelease: string, bunExecutable: string): string {
  return `#!/bin/sh\nexec ${shellQuote(bunExecutable)} ${shellQuote(join(currentRelease, "src", "cli.ts"))} "$@"\n`;
}

export function renderServiceUnit(
  paths: { currentRelease: string; secrets: string; config: string },
  bunExecutable: string,
): string {
  const workingDirectory = systemdPath(paths.currentRelease);
  const environmentFile = systemdPath(paths.secrets);
  systemdPath(bunExecutable);
  systemdPath(join(paths.currentRelease, "src", "cli.ts"));
  systemdPath(paths.config);
  // Do not set PrivateTmp=true: isolating /tmp breaks rootless podman's pause
  // process / user-namespace join ("cannot re-exec process to join the existing user namespace").
  return `[Unit]\nDescription=Shibumi webhook deploy service\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nWorkingDirectory=${workingDirectory}\nEnvironmentFile=${environmentFile}\nExecStart=${systemdQuote(bunExecutable)} ${systemdQuote(join(paths.currentRelease, "src", "cli.ts"))} serve --config ${systemdQuote(paths.config)}\nRestart=on-failure\nRestartSec=5\nKillMode=process\nTimeoutStopSec=30\nMemoryHigh=1280M\nMemoryMax=1536M\nMemorySwapMax=256M\nCPUQuota=200%\nTasksMax=512\nOOMPolicy=stop\nNoNewPrivileges=true\n\n[Install]\nWantedBy=default.target\n`;
}
