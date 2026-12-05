import type { AppConfig } from "./config";
import { BunCommandRunner, type CommandRunner } from "./deploy";

export interface RuntimeLogOptions {
  follow?: boolean;
  tail?: number;
}

export async function runtimeContainerLogs(
  app: AppConfig,
  options: RuntimeLogOptions = {},
  runner: CommandRunner = new BunCommandRunner(),
): Promise<void> {
  const tail = options.tail ?? 100;
  const listed = await runner.run("podman", [
    "container", "list",
    "--filter", `label=io.podman.compose.project=${app.composeProject}`,
    "--filter", `label=io.podman.compose.service=${app.service}`,
    "--format", "{{.ID}}",
  ], { capture: true, timeoutMs: 15_000 });
  const containerId = listed.exitCode === 0 ? listed.stdout.trim().split(/\s+/)[0] : undefined;
  if (!containerId) {
    throw new Error(`No running container found for ${app.domain}.\n\nNext: check shis list or deploy the app first.`);
  }
  const args = ["logs", "--tail", String(tail)];
  if (options.follow) args.push("--follow");
  args.push(containerId);
  const result = await runner.run("podman", args, { capture: false });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || `podman logs failed with exit code ${result.exitCode}`);
  }
}
