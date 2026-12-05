import { lstat, mkdir, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { BunCommandRunner, type CommandRunner } from "./deploy";
import { SHIP_INSTALL_COMMAND } from "./terminal-ui";

export interface CheckoutPrepareOptions {
  repository: string;
  ref?: string;
  checkout: string;
  composeFile?: string;
}

export interface CheckoutManager {
  prepare(options: CheckoutPrepareOptions): Promise<string>;
}

export interface CheckoutMismatch {
  checkout: string;
  backup: string;
  repository: string;
}

export type ConfirmCheckoutReplacement = (mismatch: CheckoutMismatch) => Promise<boolean>;

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export class GitCheckoutManager implements CheckoutManager {
  constructor(
    private readonly runner: CommandRunner = new BunCommandRunner(),
    private readonly confirmReplacement?: ConfirmCheckoutReplacement,
  ) {}

  async prepare(options: CheckoutPrepareOptions): Promise<string> {
    const existingCheckout = await pathExists(options.checkout);
    if (!existingCheckout) {
      await mkdir(dirname(options.checkout), { recursive: true, mode: 0o700 });
      const branch = (options.ref ?? "refs/heads/main").slice("refs/heads/".length);
      const clone = await this.runner.run("git", [
        "clone", "--branch", branch, "--single-branch", `https://github.com/${options.repository}.git`, options.checkout,
      ], { capture: true, timeoutMs: 120_000 });
      if (clone.exitCode !== 0) {
        throw new Error(`cannot clone ${options.repository}.\n\nNext: verify repository access, then rerun add. Private repositories need a read-only deploy key or Git credential on this server.`);
      }
    }
    const origin = await this.runner.run("git", ["-C", options.checkout, "remote", "get-url", "origin"], { capture: true });
    if (origin.exitCode !== 0) throw new Error(`checkout ${options.checkout} is not a Git repository with an origin.\n\nNext: move it aside or choose another deployment path, then rerun add.`);
    const expected = options.repository.toLowerCase();
    const actual = origin.stdout.trim().toLowerCase().replace(/\.git$/, "");
    if (!actual.endsWith(`/${expected}`) && !actual.endsWith(`:${expected}`)) {
      const backup = `${options.checkout}.bak`;
      if (await pathExists(backup)) {
        throw new Error(`checkout origin does not match ${options.repository}, and ${backup} already exists.\n\nNext: remove or rename ${backup}, then rerun add.`);
      }
      const proceed = this.confirmReplacement
        ? await this.confirmReplacement({ checkout: options.checkout, backup, repository: options.repository })
        : false;
      if (!proceed) {
        throw new Error(`checkout origin does not match ${options.repository}.\n\nNext: choose the checkout for ${options.repository}, fix its origin, or rerun add --yes to move it to ${backup} and clone fresh.`);
      }
      await rename(options.checkout, backup);
      return this.prepare(options);
    }
    const access = await this.runner.run("git", [
      "-C", options.checkout, "ls-remote", "--exit-code", "origin", options.ref ?? "refs/heads/main",
    ], { capture: true, timeoutMs: 30_000 });
    if (access.exitCode !== 0) {
      throw new Error(`server cannot fetch ${options.repository}.\n\nNext: configure a read-only deploy key or Git credential, then rerun add.`);
    }
    const remoteCommit = access.stdout.trim().split(/\s+/)[0];
    if (!/^[a-f0-9]{40}$/.test(remoteCommit)) throw new Error(`cannot resolve ${options.ref ?? "refs/heads/main"} on origin.\n\nNext: push that branch, then rerun add.`);

    if (existingCheckout) {
      const status = await this.runner.run("git", ["-C", options.checkout, "status", "--porcelain"], { capture: true });
      if (status.exitCode !== 0 || status.stdout.trim()) {
        throw new Error(`checkout has uncommitted changes.\n\nNext: commit and push them, or clean the checkout, then rerun add.`);
      }
      const fetch = await this.runner.run("git", ["-C", options.checkout, "fetch", "--quiet", "origin", options.ref ?? "refs/heads/main"], { capture: true, timeoutMs: 120_000 });
      if (fetch.exitCode !== 0) throw new Error(`cannot update checkout from origin.\n\nNext: verify Git access and branch name, then rerun add.`);
      const fetched = await this.runner.run("git", ["-C", options.checkout, "rev-parse", "FETCH_HEAD"], { capture: true });
      if (fetched.exitCode !== 0 || !/^[a-f0-9]{40}$/.test(fetched.stdout.trim())) throw new Error(`cannot resolve fetched branch.\n\nNext: verify the branch on origin, then rerun add.`);
      const merge = await this.runner.run("git", ["-C", options.checkout, "merge", "--ff-only", "FETCH_HEAD"], { capture: true, timeoutMs: 30_000 });
      if (merge.exitCode !== 0) throw new Error(`checkout cannot fast-forward to origin.\n\nNext: push local commits or reset the checkout to origin, then rerun add.`);
      const head = await this.runner.run("git", ["-C", options.checkout, "rev-parse", "HEAD"], { capture: true });
      if (head.exitCode !== 0 || head.stdout.trim() !== fetched.stdout.trim()) {
        throw new Error(`checkout does not match ${options.ref ?? "refs/heads/main"} on origin.\n\nNext: push local commits or reset the checkout to origin, then rerun add.`);
      }
    }

    const composeFile = options.composeFile ?? "compose.yaml";
    if (await pathExists(resolve(options.checkout, composeFile))) return composeFile;
    const tracked = await this.runner.run("git", ["-C", options.checkout, "ls-files"], { capture: true });
    const candidates = tracked.stdout.split(/\r?\n/).filter((file) => /(^|\/)(?:compose\.ya?ml|docker-compose\.ya?ml)$/.test(file));
    if (options.composeFile === undefined && candidates.length === 1) return candidates[0];
    const found = candidates.length === 1 ? `\n\nFound ${candidates[0]}. Rerun add with --compose-file ${candidates[0]}.` : "";
    throw new Error(`repository is missing ${composeFile}.${found}\n\nNext: from the local project root, run:\n${SHIP_INSTALL_COMMAND}\n\nThe installer adds ship scripts and uses one detected Compose file without overwriting owned files.`);
  }
}
