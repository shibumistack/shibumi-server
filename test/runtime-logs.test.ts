import { describe, expect, test } from "bun:test";
import { parseCliArgs } from "../src/cli-args";
import type { AppConfig } from "../src/config";
import type { CommandOptions, CommandResult, CommandRunner } from "../src/deploy";
import { runtimeContainerLogs } from "../src/runtime-logs";

const app: AppConfig = {
  domain: "example.com",
  repository: "owner/repo",
  ref: "refs/heads/main",
  checkout: "/srv/shibumi/apps/example-com",
  composeFile: "compose.yaml",
  composeCommand: ["podman", "compose"],
  composeProject: "shibumi-example-com",
  service: "app",
  hostPort: 9001,
  healthUrl: "http://127.0.0.1:9001/healthz",
  healthAttempts: 10,
  healthIntervalMs: 500,
  secretEnvironmentVariable: "SHIBUMI_SECRET_EXAMPLE_COM",
  deploymentMode: "prebuilt",
  minimumFreeMemoryMb: 512,
  minimumFreeDiskMb: 4096,
  buildTimeoutMs: 600_000,
  releaseRetention: 2,
};

describe("shis logs --runtime", () => {
  test("parses deploy and runtime log arguments", () => {
    expect(parseCliArgs(["logs", "example-com"])).toEqual({
      name: "logs",
      appId: "example-com",
      runtime: false,
      follow: false,
      tail: 100,
    });
    expect(parseCliArgs(["logs", "example-com", "--runtime", "-f", "--tail", "250"])).toEqual({
      name: "logs",
      appId: "example-com",
      runtime: true,
      follow: true,
      tail: 250,
    });
    expect(() => parseCliArgs(["logs", "example-com", "-f"])).toThrow("--follow and --tail require --runtime");
    expect(() => parseCliArgs(["logs", "example-com", "--runtime", "--tail", "0"])).toThrow("between 1 and 2000");
    expect(() => parseCliArgs(["logs", "example-com", "--runtime", "--tail", "5000"])).toThrow("between 1 and 2000");
  });

  test("resolves the labeled container and runs podman logs", async () => {
    const calls: Array<{ command: string; args: string[]; options?: CommandOptions }> = [];
    const runner: CommandRunner = {
      async run(command, args, options): Promise<CommandResult> {
        calls.push({ command, args, options });
        if (args[0] === "container") return { exitCode: 0, stdout: "abc123def456\n", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    await runtimeContainerLogs(app, { follow: true, tail: 50 }, runner);
    expect(calls.map((c) => [c.command, ...c.args])).toEqual([
      [
        "podman", "container", "list",
        "--filter", "label=io.podman.compose.project=shibumi-example-com",
        "--filter", "label=io.podman.compose.service=app",
        "--format", "{{.ID}}",
      ],
      ["podman", "logs", "--tail", "50", "--follow", "abc123def456"],
    ]);
  });

  test("fails cleanly when no container is running", async () => {
    const runner: CommandRunner = {
      async run(): Promise<CommandResult> {
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    await expect(runtimeContainerLogs(app, {}, runner)).rejects.toThrow("No running container found");
  });
});
