import { constants as fsConstants } from "node:fs";
import { access, appendFile, lstat, readFile, readlink, rm, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { BunCommandRunner, type CommandRunner } from "./deploy";
import type { InstallationPaths } from "./install";

type PathIntegrationPaths = InstallationPaths;

const DEFAULT_SYSTEM_BIN_DIRECTORY = "/usr/local/bin";
const PROFILE_PATH_MARK = "# shibumi-server: keep shis on PATH for non-interactive SSH sessions";

export interface PathIntegrationResult {
  method: "symlink" | "profile-appended" | "profile-existing" | "skipped";
  detail: string;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function canWrite(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// True only for a symlink shibumi-server itself created (its target lives
// inside our own ~/.local/bin). Anything else at that path — a real binary,
// or someone else's symlink — is left alone rather than clobbered.
async function isManagedLink(link: string, binDirectory: string): Promise<boolean> {
  try {
    const stats = await lstat(link);
    if (!stats.isSymbolicLink()) return false;
    const target = await readlink(link);
    const resolvedTarget = isAbsolute(target) ? target : resolve(dirname(link), target);
    return resolvedTarget === binDirectory || resolvedTarget.startsWith(`${binDirectory}/`);
  } catch {
    return false;
  }
}

interface CreatedLink {
  link: string;
  // Set when this link previously pointed at one of our own launchers, so a
  // failed second link can restore it instead of just deleting it — a rolled
  // back attempt must never leave the host worse off than before it started.
  priorTarget?: string;
}

async function rollbackLinks(created: CreatedLink[], restore: (link: string, priorTarget?: string) => Promise<void>): Promise<void> {
  for (const { link, priorTarget } of created) await restore(link, priorTarget).catch(() => {});
}

interface SymlinkOutcome {
  ok: boolean;
  reason?: string;
}

// Shared by both the writable and sudo branches: neither may touch a path
// that already exists and isn't one of our own symlinks, whether or not the
// caller has root. Throws so the caller's try/catch handles rollback of
// whatever it already changed in earlier loop iterations.
async function checkReplaceable(link: string, binDirectory: string): Promise<{ priorTarget?: string }> {
  const managed = await isManagedLink(link, binDirectory);
  if (await pathExists(link) && !managed) {
    throw new Error(`${link} already exists and is not a shibumi-server symlink`);
  }
  return { priorTarget: managed ? await readlink(link).catch(() => undefined) : undefined };
}

async function symlinkLaunchers(
  paths: PathIntegrationPaths,
  systemBinDirectory: string,
  runner: CommandRunner,
  tryPasswordlessSudo: boolean,
): Promise<SymlinkOutcome> {
  const links: Array<[string, string]> = [
    [paths.shortLauncher, join(systemBinDirectory, "shis")],
    [paths.launcher, join(systemBinDirectory, "shibumi-server")],
  ];
  if (await canWrite(systemBinDirectory)) {
    const created: CreatedLink[] = [];
    const restoreLocally = async (link: string, priorTarget?: string) => {
      await rm(link, { force: true });
      if (priorTarget) await symlink(priorTarget, link);
    };
    try {
      for (const [target, link] of links) {
        const { priorTarget } = await checkReplaceable(link, paths.binDirectory);
        // Recorded before touching the filesystem: if symlink() below throws,
        // the catch's rollback still needs this entry to restore a link that
        // rm() already removed, not just the ones that fully succeeded.
        created.push({ link, priorTarget });
        await rm(link, { force: true }).catch(() => {});
        await symlink(target, link);
      }
      return { ok: true };
    } catch (error) {
      await rollbackLinks(created, restoreLocally);
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  if (!tryPasswordlessSudo) return { ok: false };
  const created: CreatedLink[] = [];
  const restoreViaSudo = async (link: string, priorTarget?: string) => {
    if (priorTarget) await runner.run("sudo", ["-n", "ln", "-sf", priorTarget, link], { capture: true, timeoutMs: 10_000 });
    else await runner.run("sudo", ["-n", "rm", "-f", link], { capture: true, timeoutMs: 10_000 });
  };
  try {
    for (const [target, link] of links) {
      const { priorTarget } = await checkReplaceable(link, paths.binDirectory);
      // Recorded before the attempt, matching the writable branch: `ln -sf`
      // over an existing target isn't guaranteed atomic either (it can
      // unlink the old target before failing to create the new one, e.g. on
      // ENOSPC or a read-only remount), so rollback needs this entry even
      // for the link that's about to fail. Restoring a link that was never
      // touched is a harmless no-op either way. The guard above already
      // rules out touching a link this process didn't create, so this can
      // never roll back something that was never ours.
      created.push({ link, priorTarget });
      const result = await runner.run("sudo", ["-n", "ln", "-sf", target, link], { capture: true, timeoutMs: 10_000 });
      if (result.exitCode !== 0) {
        await rollbackLinks(created, restoreViaSudo);
        return { ok: false, reason: result.stderr.trim() || `sudo could not link ${link}` };
      }
    }
    return { ok: true };
  } catch (error) {
    // sudo may not exist at all on a minimal host or a hardened deploy user's
    // PATH: Bun.spawn rejects rather than returning a non-zero exit code, so
    // this needs its own catch to degrade to the ~/.profile fallback instead
    // of crashing shis init/shis setup outright.
    await rollbackLinks(created, restoreViaSudo);
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function profileDetail(outcome: "appended" | "existing", paths: PathIntegrationPaths, systemBinDirectory: string, reason?: string): string {
  const lead = outcome === "existing" ? `${paths.binDirectory} is already on PATH via ~/.profile` : `${paths.binDirectory} added to ~/.profile`;
  const why = reason ? ` (symlink skipped: ${reason})` : "";
  return `${lead}${why}, and only takes effect for login shells, so some "ssh host shis ..." sessions still won't see it. For a fix that always works, run: sudo ln -sf ${paths.shortLauncher} ${systemBinDirectory}/shis`;
}

async function appendProfilePath(home: string, binDirectory: string): Promise<"appended" | "existing"> {
  const profilePath = join(home, ".profile");
  let content = "";
  try {
    content = await readFile(profilePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const exportLine = `export PATH="${binDirectory}:$PATH"`;
  // Distros commonly ship ~/.profile with the $HOME-relative spelling; treat
  // it as equivalent so an already-correct profile doesn't get a duplicate.
  const homeRelative = binDirectory.startsWith(`${home}/`) ? binDirectory.slice(home.length) : undefined;
  const homeExportLine = homeRelative !== undefined ? `export PATH="$HOME${homeRelative}:$PATH"` : undefined;
  if (content.includes(PROFILE_PATH_MARK) || content.includes(exportLine) || (homeExportLine !== undefined && content.includes(homeExportLine))) {
    return "existing";
  }
  let addition = "";
  if (content.length > 0) {
    if (!content.endsWith("\n")) addition += "\n";
    addition += "\n";
  }
  addition += `${PROFILE_PATH_MARK}\n${exportLine}\n`;
  // Append-only, never replace: a temp-file-then-rename would swap out a
  // ~/.profile that's a symlink into a dotfile manager's repo for a plain
  // file, and would force a mode instead of preserving whatever the file
  // already had (0600, say). appendFile does neither: it writes through an
  // existing symlink and only sets a mode when the file doesn't exist yet.
  await appendFile(profilePath, addition, { mode: 0o644 });
  return "appended";
}

// Writes only the ~/.profile fallback, without retrying any symlink attempt.
// Callers that already know the user declined sudo (or that it failed) must
// use this directly rather than ensurePathIntegration, which would otherwise
// retry a passwordless `sudo -n` symlink regardless of that decision — and
// succeed anyway if sudo credentials happen to be cached.
export async function applyProfileFallback(
  home: string,
  paths: PathIntegrationPaths,
  systemBinDirectory: string = DEFAULT_SYSTEM_BIN_DIRECTORY,
  reason?: string,
): Promise<PathIntegrationResult> {
  const outcome = await appendProfilePath(home, paths.binDirectory);
  return { method: outcome === "existing" ? "profile-existing" : "profile-appended", detail: profileDetail(outcome, paths, systemBinDirectory, reason) };
}

// Tries the part of PATH integration that never prompts or mutates ~/.profile:
// a direct write, or a passwordless (`sudo -n`) symlink, into systemBinDirectory.
// Callers decide separately whether to ask for a real sudo password afterward.
export async function trySymlinkPath(
  paths: PathIntegrationPaths,
  options: { allowSudoPrompt?: boolean; systemBinDirectory?: string } = {},
  runner: CommandRunner = new BunCommandRunner(),
): Promise<{ symlinked: boolean; systemBinDirectory: string; reason?: string }> {
  const systemBinDirectory = options.systemBinDirectory ?? DEFAULT_SYSTEM_BIN_DIRECTORY;
  // symlinkLaunchers already catches its own risky calls (sudo may not be on
  // PATH at all), but this stays defensive so a future change there can't
  // turn a degraded PATH fix back into a crashed `shis init`/`shis setup`.
  let outcome: SymlinkOutcome;
  try {
    outcome = await symlinkLaunchers(paths, systemBinDirectory, runner, true);
  } catch (error) {
    outcome = { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (!outcome.ok && options.allowSudoPrompt) {
    try {
      const authorization = await runner.run("sudo", ["-v"], { capture: false, stdin: "inherit", timeoutMs: 120_000 });
      if (authorization.exitCode === 0) outcome = await symlinkLaunchers(paths, systemBinDirectory, runner, true);
    } catch (error) {
      outcome = { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  return { symlinked: outcome.ok, systemBinDirectory, reason: outcome.ok ? undefined : outcome.reason };
}

// Non-interactive `ssh host shis ...` sessions often skip ~/.local/bin: many
// shells only read ~/.profile for login shells, and some skip it entirely for
// a single remote command. A real symlink in /usr/local/bin is the only fix
// that works everywhere, so it is tried first; ~/.profile is a best-effort
// fallback that only helps when the remote shell treats the session as login.
export async function ensurePathIntegration(
  home: string,
  paths: PathIntegrationPaths,
  options: { allowSudoPrompt?: boolean; systemBinDirectory?: string; profileFallback?: boolean } = {},
  runner: CommandRunner = new BunCommandRunner(),
): Promise<PathIntegrationResult> {
  const { symlinked, systemBinDirectory, reason } = await trySymlinkPath(paths, options, runner);
  if (symlinked) {
    return { method: "symlink", detail: `${systemBinDirectory}/shis -> ${paths.shortLauncher}` };
  }
  if (options.profileFallback === false) {
    return {
      method: "skipped",
      detail: `${paths.binDirectory} may not be reachable from non-interactive SSH sessions${reason ? ` (${reason})` : ""}. Rerun shis setup for a prompt, or symlink manually: sudo ln -sf ${paths.shortLauncher} ${systemBinDirectory}/shis`,
    };
  }
  return applyProfileFallback(home, paths, systemBinDirectory, reason);
}
