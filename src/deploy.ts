import type { AppConfig } from "./config";
import { inspectPrebuiltImageMetadata, runtimeImage } from "./prebuilt";
import {
  restoreRelease,
  retainRollbackImage,
  runningRelease,
} from "./rollback";
import {
  composeInvocation,
  DeploymentError,
  loadAppEnv,
  retryBudgetSummary,
  runChecked,
  waitForHealth,
  type DeployDependencies,
  type DeployMetadata,
  type ResourceAvailability,
} from "./runtime";

export {
  BunCommandRunner,
  composeOverride,
  defaultDeployDependencies,
  DeploymentError,
  HostResourceInspector,
  retryBudgetSummary,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
  type DeployDependencies,
  type DeploymentLogger,
  type DeployMetadata,
  type Fetcher,
  type ResourceAvailability,
  type ResourceInspector,
} from "./runtime";

export {
  ROLLBACK_RETENTION_MS,
  rollbackToPreviousImage,
  scheduleRollbackImageExpiry,
} from "./rollback";

const MEBIBYTE = 1024 * 1024;

async function checkResources(app: AppConfig, dependencies: DeployDependencies): Promise<void> {
  let available: ResourceAvailability;
  try {
    available = await dependencies.resources.available(app.checkout);
  } catch (error) {
    throw new DeploymentError(
      "preflight",
      `resource preflight failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const memoryMb = Math.floor(available.memoryBytes / MEBIBYTE);
  if (memoryMb < app.minimumFreeMemoryMb) {
    throw new DeploymentError(
      "preflight",
      `resource preflight failed: ${memoryMb} MiB memory available; ${app.minimumFreeMemoryMb} MiB required`,
    );
  }
  const diskMb = Math.floor(available.diskBytes / MEBIBYTE);
  if (diskMb < app.minimumFreeDiskMb) {
    throw new DeploymentError(
      "preflight",
      `resource preflight failed: ${diskMb} MiB disk available; ${app.minimumFreeDiskMb} MiB required`,
    );
  }
}

export async function deploy(
  appId: string,
  app: AppConfig,
  commit: string,
  dependencies: DeployDependencies,
): Promise<void> {
  const startedAt = Date.now();
  const appEnv = loadAppEnv(appId);
  let metadata: DeployMetadata = { commit, deployedAt: new Date(startedAt).toISOString() };
  await dependencies.onStage?.("preflight");
  await checkResources(app, dependencies);
  const git = (args: string[], stage: string, capture = false) =>
    runChecked(dependencies, stage, "git", ["-C", app.checkout, ...args], { capture });

  const status = await git(["status", "--porcelain"], "checkout", true);
  if (status.stdout.trim()) throw new DeploymentError("checkout", "deployment checkout has local changes");

  await git(["fetch", "--prune", "origin", app.ref], "fetch");
  const fetched = await git(["rev-parse", "FETCH_HEAD"], "verify", true);
  if (fetched.stdout.trim().toLowerCase() !== commit) {
    throw new DeploymentError("verify", "fetched branch no longer matches the webhook commit");
  }
  await git(["reset", "--hard", commit], "checkout");

  let invocation = composeInvocation(appId, app, undefined, metadata, appEnv);
  let sourceTree: string | undefined;
  if (app.deploymentMode === "prebuilt") {
    const tree = await git(["rev-parse", `${commit}^{tree}`], "verify", true);
    sourceTree = tree.stdout.trim().toLowerCase();
    if (!/^[a-f0-9]{40}$/.test(sourceTree)) throw new DeploymentError("verify", "commit source tree cannot be resolved");
    await dependencies.onStage?.("image");
    let uploaded: Awaited<ReturnType<typeof inspectPrebuiltImageMetadata>>;
    try {
      uploaded = await inspectPrebuiltImageMetadata(dependencies.runner, appId, commit, app.repository, sourceTree);
    } catch (error) {
      throw new DeploymentError("image", `${error instanceof Error ? error.message : String(error)}. Upload it with bun ship, then retry.`);
    }
    metadata = { ...metadata, commit: uploaded.revision };
    invocation = composeInvocation(appId, app, uploaded.image, metadata, appEnv);
  }

  let { executable: composeExecutable, compose, options } = invocation;
  await runChecked(dependencies, "config", composeExecutable, [...compose, "config", "--quiet"], options);
  if (app.deploymentMode === "build") {
    await runChecked(
      dependencies,
      "build",
      composeExecutable,
      [...compose, "build"],
      { ...options, timeoutMs: app.buildTimeoutMs },
    );
  }
  if (app.testCommand) {
    await runChecked(
      dependencies,
      "test",
      composeExecutable,
      [...compose, "run", "--rm", app.service, ...app.testCommand],
      options,
    );
  }

  const previous = await runningRelease(app, composeExecutable, compose, options, dependencies);
  if (app.deploymentMode === "prebuilt") {
    const uploaded = await inspectPrebuiltImageMetadata(dependencies.runner, appId, commit, app.repository, sourceTree);
    const runtime = runtimeImage(appId);
    metadata = { ...metadata, commit: uploaded.revision };
    await runChecked(dependencies, "image", "podman", ["image", "tag", uploaded.image, runtime], { capture: true });
    invocation = composeInvocation(appId, app, runtime, metadata, appEnv);
    ({ executable: composeExecutable, compose, options } = invocation);
  }
  const replacementStartedAt = Date.now();
  try {
    // Two steps so sibling services (a database, an IRC server) survive deploys. podman-compose does not
    // diff config: a plain `up` recreates every existing container, so the first pass is --no-recreate
    // (create what is missing, touch nothing that runs). The second forces the app container alone;
    // --no-deps keeps --force-recreate from reaching its dependencies.
    const noBuild = app.deploymentMode === "prebuilt" ? ["--no-build"] : [];
    await runChecked(dependencies, "start", composeExecutable, [...compose, "up", "-d", ...noBuild, "--no-recreate", "--remove-orphans"], options);
    await runChecked(dependencies, "start", composeExecutable, [...compose, "up", "-d", ...noBuild, "--force-recreate", "--no-deps", app.service], options);
    await dependencies.onStage?.("health");
    await waitForHealth(app, dependencies);
    await dependencies.onOutput?.("health", retryBudgetSummary("Replacement healthy", Date.now() - replacementStartedAt));
  } catch (error) {
    await restoreRelease(app, previous, composeExecutable, compose, options, appEnv, dependencies);
    if (previous) await dependencies.onOutput?.("restore", retryBudgetSummary("Previous release restored", Date.now() - replacementStartedAt));
    throw error;
  }
  await retainRollbackImage(appId, app, previous, commit, startedAt, app.deploymentMode === "prebuilt", dependencies);

  dependencies.logger.info("deployment succeeded", {
    app: appId,
    commit,
    durationMs: Date.now() - startedAt,
  });
}
