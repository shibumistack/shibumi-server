import { cancel, confirm, intro, isCancel, log, note, outro, select, spinner, text } from "@clack/prompts";
import { homedir } from "node:os";
import { basename, isAbsolute } from "node:path";
import { detectCaddySite, type CaddySiteOptions, type Compression, type HeaderProfile, type Indexing } from "./caddy";
import type { CaddyApplyRequest } from "./caddy-sudo";
import { defaultCheckout } from "./host-probe";
import {
  appIdForDomain,
  applyProfileFallback,
  trySymlinkPath,
  type AddAppOptions,
  type CheckoutMismatch,
  type ConfirmCheckoutReplacement,
  type InstallationPaths,
  type PathIntegrationResult,
} from "./install";
import { parseGitHubRepositoryTarget } from "./repository";
import { command, next, SHIP_INSTALL_COMMAND } from "./terminal-ui";

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type SetupAnswers = Omit<AddAppOptions, "home">;

export function mergeSetupAnswers(
  existing: Partial<SetupAnswers>,
  provided: Partial<SetupAnswers>,
): Partial<SetupAnswers> {
  return { ...existing, ...Object.fromEntries(Object.entries(provided).filter(([, value]) => value !== undefined)) };
}

export function registrationOutcome(
  fromShipSetup = process.env.SHIBUMI_SHIP_SETUP === "1",
  color?: boolean,
): string {
  return fromShipSetup
    ? "Registration is current."
    : `${next("from your local project root, run:", color)}\n   ${command(SHIP_INSTALL_COMMAND, color)}`;
}

export function formatReadySummary(options: {
  domain: string;
  appId: string;
  hostPort: number;
  caddy: "already configured" | "configured and reloaded" | "existing upstream preserved";
}): string {
  return [
    `Domain    ${options.domain}`,
    `Webhook   https://${options.domain}/hooks/github/${options.appId}`,
    `Upstream  127.0.0.1:${options.hostPort}`,
    `Caddy     ${options.caddy}`,
    "Secret    stored on server",
  ].join("\n");
}

function cancelled(value: unknown): value is symbol {
  return isCancel(value);
}

function stopSetup(): undefined {
  cancel("Setup cancelled.");
  return undefined;
}

export async function promptForApp(initial: Partial<SetupAnswers> = {}, home = homedir()): Promise<SetupAnswers | undefined> {
  if (initial.domain !== undefined && !DOMAIN.test(initial.domain)) {
    throw new Error("domain must be a lowercase public hostname such as example.com");
  }
  const initialTarget = initial.repository === undefined ? undefined : parseGitHubRepositoryTarget(initial.repository);
  if (initial.repository !== undefined && !initialTarget) {
    throw new Error("repository must use github:owner/repo or a GitHub repository URL");
  }
  if (initialTarget?.ref && initial.ref && initialTarget.ref !== initial.ref) {
    throw new Error("GitHub tree URL branch conflicts with ref");
  }
  const initialRepository = initialTarget?.repository;
  if (initial.checkout !== undefined && !isAbsolute(initial.checkout)) {
    throw new Error("checkout must be an absolute path");
  }
  if (initial.hostPort !== undefined && (!Number.isInteger(initial.hostPort) || initial.hostPort < 1024 || initial.hostPort > 65_535)) {
    throw new Error("port must be an integer between 1024 and 65535");
  }

  const domain = initial.domain ?? await text({
    message: "Which domain will this app use?",
    placeholder: "example.com",
    validate: (value) => DOMAIN.test(value ?? "") ? undefined : "Use a lowercase public hostname such as example.com",
  });
  if (cancelled(domain)) return stopSetup();

  let repository = initialRepository;
  if (repository === undefined) {
    const answer = await text({
      message: "Where's the repository?",
      placeholder: "github:owner/repo or https://github.com/owner/repo",
      validate: (value) => parseGitHubRepositoryTarget(value ?? "") ? undefined : "Use github:owner/repo or a GitHub URL",
    });
    if (cancelled(answer)) return stopSetup();
    const target = parseGitHubRepositoryTarget(answer)!;
    repository = target.repository;
    if (!initial.ref && target.ref) initial.ref = target.ref;
  }

  const suggestedCheckout = defaultCheckout(domain, home);
  const checkoutAnswer = initial.checkout ?? await text({
    message: "Where should deployments live?",
    placeholder: suggestedCheckout,
    validate: (value) => isAbsolute(value || suggestedCheckout) ? undefined : "Use an absolute path",
  });
  if (cancelled(checkoutAnswer)) return stopSetup();
  const checkout = checkoutAnswer || suggestedCheckout;

  const portAnswer = initial.hostPort === undefined
    ? await text({
        message: "Which local port should Caddy use?",
        placeholder: "9001",
        validate: (value) => {
          const parsed = Number(value || "9001");
          return Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65_535
            ? undefined
            : "Use an integer between 1024 and 65535";
        },
      })
    : String(initial.hostPort);
  if (cancelled(portAnswer)) return stopSetup();
  const port = portAnswer || "9001";

  return {
    ...initial,
    domain,
    repository,
    ref: initial.ref ?? initialTarget?.ref,
    checkout,
    hostPort: Number(port),
  };
}

export interface InteractiveUi {
  intro: typeof intro;
  outro: typeof outro;
  cancel: typeof cancel;
  confirm: typeof confirm;
  spinner: typeof spinner;
  log: typeof log;
}

const defaultUi: InteractiveUi = { intro, outro, cancel, confirm, spinner, log };

export async function confirmCheckoutReplacement(
  mismatch: CheckoutMismatch,
  yes = false,
  ui: { log: Pick<InteractiveUi["log"], "warn">; confirm: InteractiveUi["confirm"] } = defaultUi,
): Promise<boolean> {
  ui.log.warn(`Checkout ${mismatch.checkout} has origin that does not match ${mismatch.repository}`);
  if (yes) return true;
  const accepted = await ui.confirm({
    message: `Move it to ${basename(mismatch.backup)} and clone ${mismatch.repository}?`,
    initialValue: false,
  });
  return !cancelled(accepted) && accepted;
}

interface ProgressLike {
  start(message: string): void;
  stop(message?: string): void;
  error(message?: string): void;
}

// The spinner and an interactive confirm cannot render at once. This wraps a
// confirmReplacement callback so it pauses the given spinner before asking,
// and resumes it only if the answer was yes — independent of @clack/prompts,
// so it can be exercised with a fake spinner in tests.
export function withSpinnerPause(
  progress: ProgressLike,
  resumeMessage: () => string,
  confirmReplacement: ConfirmCheckoutReplacement,
): { confirm: ConfirmCheckoutReplacement; active(): boolean; start(): void } {
  let active = false;
  const start = () => {
    progress.start(resumeMessage());
    active = true;
  };
  const confirmWithPause: ConfirmCheckoutReplacement = async (mismatch) => {
    if (active) {
      progress.stop(`Checkout ${basename(mismatch.checkout)} needs attention`);
      active = false;
    }
    const proceed = await confirmReplacement(mismatch);
    if (proceed) start();
    return proceed;
  };
  return { confirm: confirmWithPause, active: () => active, start };
}

export async function confirmUninstall(purge: boolean): Promise<boolean> {
  const accepted = await confirm({
    message: purge
      ? "Uninstall shibumi-server and permanently delete config and webhook secrets?"
      : "Uninstall shibumi-server? Config and webhook secrets will be preserved.",
    initialValue: false,
  });
  if (cancelled(accepted) || !accepted) {
    cancel("Uninstall cancelled.");
    return false;
  }
  return true;
}

export async function promptForCaddy(answers: SetupAnswers, yes = false): Promise<CaddyApplyRequest | undefined> {
  const detected = await detectCaddySite(answers.domain);
  const choice = yes ? (detected.exists ? "preserve" : "new") : await select({
    message: detected.exists ? `Existing Caddy site detected (${detected.upstreams.join(", ") || "custom upstream"})` : "Domain configuration",
    options: detected.exists ? [
      { value: "preserve", label: "Keep current config", hint: "recommended; add Shibumi webhook route only" },
      { value: "rewrite", label: "Rewrite with recommended defaults" },
      { value: "custom", label: "Customize replacement…" },
    ] : [
      { value: "new", label: "Recommended defaults", hint: "zstd + gzip, indexing allowed, safe headers, rotated logs" },
      { value: "custom", label: "Customize…" },
    ],
  });
  if (cancelled(choice)) return stopSetup();
  if (detected.exists && choice !== "preserve") {
    note([
      `Current upstreams: ${detected.upstreams.join(", ") || "custom"}`,
      `Current compression: ${detected.compression ? "enabled" : "not detected"}`,
      `Current headers: ${detected.headers ? "custom" : "not detected"}`,
      `Current logs: ${detected.logs ? "enabled" : "disabled"}`,
      "Replacement removes directives outside the selected Shibumi settings. A backup is created before validation and reload.",
    ].join("\n"), "Existing Caddy settings");
  }

  let compression: Compression = "zstd-gzip";
  let indexing: Indexing = "allow";
  let headers: HeaderProfile = "safe";
  let logs = true;
  let aliases = detected.aliases;
  let aliasMode: "redirect" | "serve" = "redirect";
  if (choice === "custom") {
    const compressionChoice = await select({
      message: "Compression",
      options: [
        { value: "zstd-gzip", label: "Zstd + gzip", hint: "recommended" },
        { value: "zstd", label: "Zstd only" },
        { value: "gzip", label: "Gzip only" },
        { value: "off", label: "Disabled" },
      ],
    });
    if (cancelled(compressionChoice)) return stopSetup();
    compression = compressionChoice as Compression;
    const indexingChoice = await select({
      message: "Search indexing",
      options: [
        { value: "allow", label: "Allow indexing" },
        { value: "private", label: "Private from search", hint: "not access control" },
      ],
    });
    if (cancelled(indexingChoice)) return stopSetup();
    indexing = indexingChoice as Indexing;
    const headerChoice = await select({
      message: "Safe headers",
      options: [
        { value: "safe", label: "Enabled", hint: "recommended" },
        { value: "off", label: "Disabled" },
      ],
    });
    if (cancelled(headerChoice)) return stopSetup();
    headers = headerChoice as HeaderProfile;
    const logChoice = await select({
      message: "Rotated JSON access logs",
      options: [
        { value: true, label: "Enabled", hint: "10MB × 5" },
        { value: false, label: "Disabled" },
      ],
    });
    if (cancelled(logChoice)) return stopSetup();
    logs = logChoice as boolean;
    const suggestedAliases = aliases.join(", ");
    const aliasAnswer = await text({
      message: "Domain aliases (comma-separated, optional)",
      placeholder: suggestedAliases,
      validate: (value) => {
        const values = (value ?? "").split(",").map((alias) => alias.trim()).filter(Boolean);
        return values.every((alias) => DOMAIN.test(alias) && alias !== answers.domain) ? undefined : "Use public hostnames separated by commas";
      },
    });
    if (cancelled(aliasAnswer)) return stopSetup();
    aliases = (aliasAnswer || suggestedAliases).split(",").map((alias) => alias.trim()).filter(Boolean);
    if (aliases.length > 0) {
      const aliasModeChoice = await select({
        message: "Alias behavior",
        options: [
          { value: "redirect", label: "Redirect aliases to primary", hint: "recommended" },
          { value: "serve", label: "Serve the app on every hostname" },
        ],
      });
      if (cancelled(aliasModeChoice)) return stopSetup();
      aliasMode = aliasModeChoice as "redirect" | "serve";
    }
  }

  const site: CaddySiteOptions = {
    domain: answers.domain,
    appId: appIdForDomain(answers.domain),
    appPort: answers.hostPort,
    webhookPort: 8787,
    compression,
    indexing,
    headers,
    logs,
    aliases,
    aliasMode,
  };
  const mode = choice === "custom" ? (detected.exists ? "rewrite" : "new") : choice;
  const request = { version: 1, action: "apply", mode: mode as CaddyApplyRequest["mode"], site } as const;
  if (answers.dryRun || yes) return request;
  const accepted = await confirm({
    message: `Add ${answers.domain} and apply ${mode} Caddy config? sudo will ask before Caddy changes.`,
    initialValue: true,
  });
  if (cancelled(accepted) || !accepted) return stopSetup();
  return request;
}

// Detection first, mutation second: a passwordless symlink attempt touches
// nothing on disk, so it's safe to try before asking. If the user declines
// sudo (or it fails), this goes straight to the ~/.profile fallback — it
// must never retry trySymlink with allowSudoPrompt after a decline, since a
// cached sudo credential could then create the symlink despite the "no".
// trySymlink/profileFallback are injectable so this ordering is testable
// without a real TTY or sudo.
export async function resolvePathIntegration(
  home: string,
  paths: InstallationPaths,
  confirmSudo: () => Promise<boolean | symbol>,
  trySymlink: typeof trySymlinkPath = trySymlinkPath,
  profileFallback: typeof applyProfileFallback = applyProfileFallback,
): Promise<PathIntegrationResult> {
  const initialAttempt = await trySymlink(paths);
  if (initialAttempt.symlinked) {
    return { method: "symlink", detail: `${initialAttempt.systemBinDirectory}/shis -> ${paths.shortLauncher}` };
  }
  const trySudo = await confirmSudo();
  const sudoAttempt = !cancelled(trySudo) && trySudo
    ? await trySymlink(paths, { allowSudoPrompt: true })
    : { symlinked: false, systemBinDirectory: initialAttempt.systemBinDirectory, reason: initialAttempt.reason };
  return sudoAttempt.symlinked
    ? { method: "symlink", detail: `${sudoAttempt.systemBinDirectory}/shis -> ${paths.shortLauncher}` }
    : profileFallback(home, paths, sudoAttempt.systemBinDirectory, sudoAttempt.reason);
}
