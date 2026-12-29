import type { AppConfig } from "./config";
import { runtimeImage, uploadedImage } from "./prebuilt";
import {
  composeInvocation,
  composeOverride,
  DeploymentError,
  loadAppEnv,
  retryBudgetSummary,
  runChecked,
  verifyCompose,
  waitForHealth,
  type CommandOptions,
  type CommandResult,
  type DeployDependencies,
  type DeployMetadata,
} from "./runtime";

export const ROLLBACK_RETENTION_MS = 12 * 60 * 60 * 1_000;

export interface RunningRelease {
  imageId: string;
  imageName: string;
  metadata?: DeployMetadata;
}

async function expireRollbackImage(
  image: string,
  dependencies: DeployDependencies,
): Promise<void> {
  try {
    const exists = await dependencies.runner.run("podman", ["image", "exists", image], { capture: true });
    if (exists.exitCode !== 0) return;
    const removed = await dependencies.runner.run("podman", ["image", "rm", image], { capture: true });
    if (removed.exitCode !== 0) throw new Error(removed.stderr.trim() || `podman exited with code ${removed.exitCode}`);
    await dependencies.runner.run("podman", ["image", "prune", "--force"], { capture: true, timeoutMs: 60_000 });
  } catch (error) {
    const details = { image, error: error instanceof Error ? error.message : String(error) };
    if (dependencies.logger.warn) dependencies.logger.warn("rollback image expiry warning", details);
    else dependencies.logger.error("rollback image expiry warning", details);
  }
}

function armRollbackExpiry(image: string, expiresAt: number, dependencies: DeployDependencies): void {
  const timer = setTimeout(() => void expireRollbackImage(image, dependencies), Math.max(0, expiresAt - Date.now()));
  timer.unref();
}

export async function scheduleRollbackImageExpiry(
  appId: string,
  dependencies: DeployDependencies,
  now = Date.now(),
): Promise<void> {
  const repository = `localhost/shibumi-server/${appId}`;
  try {
    const listed = await dependencies.runner.run("podman", [
      "image", "list", "--filter", `reference=${repository}:rollback-*`, "--format", "{{.Tag}}",
    ], { capture: true });
    if (listed.exitCode !== 0) throw new Error(listed.stderr.trim() || `podman exited with code ${listed.exitCode}`);
    for (const tag of listed.stdout.split(/\r?\n/).filter((value) => /^rollback-\d{13}-[a-f0-9]{12}$/.test(value))) {
      const image = `${repository}:${tag}`;
      const expiresAt = Number(tag.split("-")[1]) + ROLLBACK_RETENTION_MS;
      if (expiresAt <= now) await expireRollbackImage(image, dependencies);
      else armRollbackExpiry(image, expiresAt, dependencies);
    }
  } catch (error) {
    const details = { app: appId, error: error instanceof Error ? error.message : String(error) };
    if (dependencies.logger.warn) dependencies.logger.warn("rollback image expiry warning", details);
    else dependencies.logger.error("rollback image expiry warning", details);
  }
}

export async function retainRollbackImage(
  appId: string,
  app: AppConfig,
  previous: RunningRelease | undefined,
  commit: string,
  retentionTimestamp: number,
  removeCurrentUpload: boolean,
  dependencies: DeployDependencies,
): Promise<void> {
  const repository = `localhost/shibumi-server/${appId}`;
  const uploadRepository = `localhost/shibumi-server/upload/${appId}`;
  const warn = (action: string, error: unknown) => {
    const details = { app: appId, action, error: error instanceof Error ? error.message : String(error) };
    if (dependencies.logger.warn) dependencies.logger.warn("image retention warning", details);
    else dependencies.logger.error("image retention warning", details);
  };
  const bestEffort = async (action: string, args: string[], timeoutMs?: number): Promise<CommandResult | undefined> => {
    try {
      const result = await dependencies.runner.run("podman", args, { capture: true, timeoutMs });
      if (result.exitCode !== 0) {
        warn(action, result.stderr.trim() || `podman exited with code ${result.exitCode}`);
        return undefined;
      }
      return result;
    } catch (error) {
      warn(action, error);
      return undefined;
    }
  };

  const listed = await bestEffort("list app images", [
    "image", "list", "--filter", `reference=${repository}:*`, "--format", "{{.Tag}}",
  ]);
  if (listed) {
    const tags = listed.stdout.split(/\r?\n/).filter(Boolean);
    const legacy = tags
      .filter((value) => /^release-\d{13}-[a-f0-9]{12}$/.test(value))
      .sort((left, right) => Number(right.split("-")[1]) - Number(left.split("-")[1]));
    let previousCommit = previous?.metadata?.commit.slice(0, 12);
    if (previous && !previousCommit) {
      for (const legacyTag of legacy) {
        const inspected = await bestEffort(`inspect ${repository}:${legacyTag}`, [
          "image", "inspect", "--format", "{{.Id}}", `${repository}:${legacyTag}`,
        ]);
        if (inspected?.stdout.trim() === previous.imageId) {
          previousCommit = legacyTag.slice(-12);
          break;
        }
      }
    }

    const rollbackTag = previous && previousCommit && app.releaseRetention > 1
      ? `rollback-${retentionTimestamp}-${previousCommit}`
      : undefined;
    const taggedRollback = rollbackTag && previous
      ? await bestEffort("tag rollback image", ["image", "tag", previous.imageId, `${repository}:${rollbackTag}`])
      : undefined;
    if (taggedRollback && rollbackTag) {
      armRollbackExpiry(`${repository}:${rollbackTag}`, retentionTimestamp + ROLLBACK_RETENTION_MS, dependencies);
    }
    const retainedTag = taggedRollback
      ? rollbackTag
      : previous && app.releaseRetention > 1
        ? tags.filter((value) => /^rollback-\d{13}-[a-f0-9]{12}$/.test(value))
          .sort((left, right) => Number(right.split("-")[1]) - Number(left.split("-")[1]))[0] ?? legacy[0]
        : undefined;

    const staleTags = tags.filter((value) =>
      (/^(?:release|rollback)-\d{13}-[a-f0-9]{12}$/.test(value) && value !== retainedTag)
      || value.startsWith("staging-"));
    const superseded = new Set(staleTags.flatMap((value) => {
      const revision = /([a-f0-9]{12,40})$/.exec(value)?.[1];
      return revision ? [revision.slice(0, 12)] : [];
    }));
    const stale = new Set(staleTags.map((value) => `${repository}:${value}`));
    if (removeCurrentUpload) stale.add(uploadedImage(appId, commit));
    const uploads = await bestEffort("list uploaded images", [
      "image", "list", "--filter", `reference=${uploadRepository}:*`, "--format", "{{.Tag}}",
    ]);
    if (uploads) {
      for (const uploadTag of uploads.stdout.split(/\r?\n/).filter((value) => /^[a-f0-9]{40}$/.test(value))) {
        if (superseded.has(uploadTag.slice(0, 12))) stale.add(`${uploadRepository}:${uploadTag}`);
      }
    }
    for (const imageName of stale) await bestEffort(`remove ${imageName}`, ["image", "rm", imageName]);
  } else if (removeCurrentUpload) {
    await bestEffort("remove current upload tag", ["image", "rm", uploadedImage(appId, commit)]);
  }
  await bestEffort("prune dangling images", ["image", "prune", "--force"], 60_000);
}

function metadataFromEnvironment(environment: string[]): DeployMetadata | undefined {
  const commit = environment.find((value) => value.startsWith("SHIBUMI_COMMIT="))?.slice("SHIBUMI_COMMIT=".length);
  const deployedAt = environment.find((value) => value.startsWith("SHIBUMI_DEPLOYED_AT="))?.slice("SHIBUMI_DEPLOYED_AT=".length);
  if (!commit || !/^[a-f0-9]{40}$/.test(commit) || !deployedAt) return undefined;
  const timestamp = new Date(deployedAt);
  if (Number.isNaN(timestamp.valueOf()) || timestamp.toISOString() !== deployedAt) return undefined;
  return { commit, deployedAt };
}

export async function runningRelease(
  app: AppConfig,
  composeExecutable: string,
  compose: string[],
  options: CommandOptions,
  dependencies: DeployDependencies,
): Promise<RunningRelease | undefined> {
  const container = await dependencies.runner.run(
    composeExecutable,
    [...compose, "ps", "--quiet", app.service],
    { ...options, capture: true },
  );
  let containerId = container.exitCode === 0 ? container.stdout.trim().split(/\s+/)[0] : undefined;
  if (!containerId) {
    const labeled = await dependencies.runner.run("podman", [
      "container", "list",
      "--filter", `label=io.podman.compose.project=${app.composeProject}`,
      "--filter", `label=com.docker.compose.service=${app.service}`,
      "--format", "{{.ID}}",
    ], { capture: true });
    containerId = labeled.exitCode === 0 ? labeled.stdout.trim().split(/\s+/)[0] : undefined;
  }
  if (!containerId) return undefined;
  const [imageId, config] = await Promise.all([
    dependencies.runner.run("podman", ["container", "inspect", "--format", "{{.Image}}", containerId], { capture: true }),
    dependencies.runner.run(
      "podman",
      ["container", "inspect", "--format", "{{.Config.Image}}\n{{range .Config.Env}}{{println .}}{{end}}", containerId],
      { capture: true },
    ),
  ]);
  const [imageName, ...environment] = config.stdout.trim().split(/\r?\n/);
  if (imageId.exitCode !== 0 || config.exitCode !== 0 || !imageId.stdout.trim() || !imageName) return undefined;
  return { imageId: imageId.stdout.trim(), imageName, metadata: metadataFromEnvironment(environment) };
}

export async function restoreRelease(
  app: AppConfig,
  release: RunningRelease | undefined,
  composeExecutable: string,
  compose: string[],
  options: CommandOptions,
  appEnv: Record<string, string>,
  dependencies: DeployDependencies,
): Promise<void> {
  try {
    if (!release) {
      await runChecked(dependencies, "restore", composeExecutable, [...compose, "down"], options);
      return;
    }
    await runChecked(dependencies, "restore", "podman", ["image", "tag", release.imageId, release.imageName], { capture: true });
    await runChecked(
      dependencies,
      "restore",
      composeExecutable,
      [...compose, "up", "-d", "--no-build", "--force-recreate", "--no-deps", app.service],
      { ...options, input: composeOverride(app.service, release.imageName, release.metadata, appEnv) },
    );
    await waitForHealth(app, dependencies);
  } catch (error) {
    throw new DeploymentError("restore", `previous release could not be restored: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function rollbackToPreviousImage(
  appId: string,
  app: AppConfig,
  dependencies: DeployDependencies,
  onTarget?: (commit: string) => void | Promise<void>,
): Promise<string> {
  const startedAt = Date.now();
  const appEnv = loadAppEnv(appId);
  let invocation = composeInvocation(appId, app, app.deploymentMode === "prebuilt" ? runtimeImage(appId) : undefined, undefined, appEnv);
  let { executable: composeExecutable, compose, options } = invocation;
  await verifyCompose(app, dependencies.runner);
  // podman-compose does not support `config --quiet`; capture stdout instead.
  await runChecked(dependencies, "config", composeExecutable, [...compose, "config"], { ...options, capture: true });
  const current = await runningRelease(app, composeExecutable, compose, options, dependencies);
  if (!current) throw new DeploymentError("rollback", "cannot find the running application image");

  const repository = `localhost/shibumi-server/${appId}`;
  const listed = await runChecked(
    dependencies,
    "rollback",
    "podman",
    ["image", "list", "--filter", `reference=${repository}:*`, "--format", "{{.Tag}}"],
    { capture: true },
  );
  const tags = listed.stdout.split(/\r?\n/)
    .filter((tag) => /^(?:rollback|release)-\d{13}-[a-f0-9]{12}$/.test(tag))
    .sort((left, right) => Number(right.split("-")[1]) - Number(left.split("-")[1]));
  let previous: { imageId: string; commitPrefix: string } | undefined;
  for (const tag of tags) {
    const inspected = await runChecked(
      dependencies,
      "rollback",
      "podman",
      ["image", "inspect", "--format", "{{.Id}}", `${repository}:${tag}`],
      { capture: true },
    );
    const imageId = inspected.stdout.trim();
    if (imageId && imageId !== current.imageId) {
      previous = { imageId, commitPrefix: tag.slice(-12) };
      break;
    }
  }
  if (!previous) throw new DeploymentError("rollback", "no previous application image is retained");

  const resolved = await runChecked(
    dependencies,
    "rollback",
    "git",
    ["-C", app.checkout, "rev-parse", "--verify", `${previous.commitPrefix}^{commit}`],
    { capture: true },
  );
  const commit = resolved.stdout.trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new DeploymentError("rollback", "retained image commit cannot be resolved");

  await onTarget?.(commit);
  invocation = composeInvocation(
    appId,
    app,
    app.deploymentMode === "prebuilt" ? runtimeImage(appId) : undefined,
    { commit, deployedAt: new Date(startedAt).toISOString() },
    appEnv,
  );
  ({ executable: composeExecutable, compose, options } = invocation);
  await dependencies.onStage?.("rollback");
  const replacementStartedAt = Date.now();
  try {
    await runChecked(dependencies, "rollback", "podman", ["image", "tag", previous.imageId, current.imageName], { capture: true });
    await runChecked(
      dependencies,
      "rollback",
      composeExecutable,
      [...compose, "up", "-d", "--no-build", "--force-recreate", "--no-deps", app.service],
      options,
    );
    await dependencies.onStage?.("health");
    await waitForHealth(app, dependencies);
    await dependencies.onOutput?.("health", retryBudgetSummary("Rollback healthy", Date.now() - replacementStartedAt));
  } catch (error) {
    await restoreRelease(app, current, composeExecutable, compose, options, appEnv, dependencies);
    await dependencies.onOutput?.("restore", retryBudgetSummary("Previous release restored", Date.now() - replacementStartedAt));
    throw error;
  }
  await retainRollbackImage(appId, app, current, commit, startedAt, false, dependencies);
  return commit;
}
