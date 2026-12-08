import { describe, expect, test } from "bun:test";
import { formatHelp, parseCliArgs, shouldOfferCheckoutReplacement } from "../src/cli-args";

describe("CLI arguments", () => {
  test("formats branded help with optional terminal color", () => {
    expect(formatHelp()).toContain("渋み  shis (shibumi-server)");
    expect(formatHelp()).not.toContain("\x1b[");
    expect(formatHelp(true)).toContain("\x1b[38;5;208m渋み");
    expect(formatHelp()).toContain("shis list");
    expect(formatHelp()).toContain("shis remove <domain|app-id>");
    expect(formatHelp()).toContain("shis set-repository <domain|app-id> <repository>");
    expect(formatHelp()).toContain("shis caddy-refresh <app-id>");
  });

  test("parses help, version, and interactive setup", () => {
    expect(parseCliArgs(["--help"])).toEqual({ name: "help" });
    expect(parseCliArgs(["help"])).toEqual({ name: "help" });
    expect(parseCliArgs(["--version"])).toEqual({ name: "version" });
    expect(parseCliArgs(["-v"])).toEqual({ name: "version" });
    expect(parseCliArgs(["version"])).toEqual({ name: "version" });
    expect(parseCliArgs([])).toEqual({ name: "setup" });
    expect(parseCliArgs(["setup"])).toEqual({ name: "setup" });
    expect(parseCliArgs(["update"])).toEqual({ name: "update" });
    expect(parseCliArgs(["list"])).toEqual({ name: "list" });
  });

  test("parses app removal", () => {
    expect(parseCliArgs(["remove", "example.com"])).toEqual({ name: "remove", app: "example.com", yes: false });
    expect(parseCliArgs(["remove", "example-com", "--yes"])).toEqual({ name: "remove", app: "example-com", yes: true });
  });

  test("parses repository repointing", () => {
    expect(parseCliArgs(["set-repository", "example.com", "github:owner/repo"])).toEqual({
      name: "set-repository", app: "example.com", repository: "owner/repo", ref: undefined, yes: false,
    });
    expect(parseCliArgs(["set-repository", "example-com", "https://github.com/owner/repo", "--yes"])).toEqual({
      name: "set-repository", app: "example-com", repository: "owner/repo", ref: undefined, yes: true,
    });
    expect(parseCliArgs(["set-repository", "example-com", "https://github.com/owner/repo/tree/shibumi"])).toEqual({
      name: "set-repository", app: "example-com", repository: "owner/repo", ref: "refs/heads/shibumi", yes: false,
    });
  });

  test("parses uninstall modes", () => {
    expect(parseCliArgs(["uninstall"])).toEqual({ name: "uninstall", purge: false, yes: false });
    expect(parseCliArgs(["uninstall", "--yes"])).toEqual({ name: "uninstall", purge: false, yes: true });
    expect(parseCliArgs(["uninstall", "--purge"])).toEqual({ name: "uninstall", purge: true, yes: false });
    expect(parseCliArgs(["uninstall", "--purge", "--yes"])).toEqual({ name: "uninstall", purge: true, yes: true });
  });

  test("parses client config, secret handoff, and deployment status", () => {
    expect(parseCliArgs(["client-config", "example-com", "--server-hostname", "server.example.com"])).toEqual({
      name: "client-config",
      appId: "example-com",
      serverHostname: "server.example.com",
    });
    expect(parseCliArgs(["webhook-secret", "example-com"])).toEqual({ name: "webhook-secret", appId: "example-com" });
    expect(parseCliArgs(["caddy-cutover", "example-com"])).toEqual({ name: "caddy-cutover", appId: "example-com" });
    expect(parseCliArgs(["caddy-refresh", "example-com"])).toEqual({ name: "caddy-refresh", appId: "example-com" });
    expect(parseCliArgs(["status", "example-com", "--commit", "a".repeat(40), "--json"])).toEqual({
      name: "status",
      appId: "example-com",
      commit: "a".repeat(40),
      json: true,
    });
    expect(parseCliArgs(["history", "example-com", "--json"])).toEqual({
      name: "history", appId: "example-com", json: true,
    });
    expect(parseCliArgs(["logs", "example-com"])).toEqual({ name: "logs", appId: "example-com", runtime: false, follow: false, tail: 100 });
    expect(parseCliArgs(["rollback", "example-com", "--yes"])).toEqual({
      name: "rollback", appId: "example-com", yes: true,
    });
    expect(parseCliArgs(["redeploy", "example-com", "a".repeat(40)])).toEqual({
      name: "redeploy", appId: "example-com", commit: "a".repeat(40),
    });
    expect(parseCliArgs(["image-load", "example-com", "a".repeat(40), "1024"])).toEqual({
      name: "image-load", appId: "example-com", commit: "a".repeat(40), archiveBytes: 1024,
    });
    expect(parseCliArgs(["enable-prebuilt", "example-com"])).toEqual({ name: "enable-prebuilt", appId: "example-com" });
    expect(parseCliArgs(["deployment-mode", "example-com", "build"])).toEqual({ name: "deployment-mode", appId: "example-com", mode: "build" });
    expect(parseCliArgs(["deployment-mode", "example-com", "prebuilt"])).toEqual({ name: "deployment-mode", appId: "example-com", mode: "prebuilt" });
  });

  test("parses check and serve config paths", () => {
    expect(parseCliArgs(["check", "--config", "/tmp/config.json"])).toEqual({
      name: "check",
      config: "/tmp/config.json",
    });
    expect(parseCliArgs(["serve", "--config", "/tmp/config.json"])).toEqual({
      name: "serve",
      config: "/tmp/config.json",
    });
  });

  test("parses explicit app registration", () => {
    expect(parseCliArgs([
      "add",
      "example.com",
      "--repository", "github:owner/repo",
      "--checkout", "/srv/apps/example",
      "--port", "9100",
      "--compose-command", "podman-compose",
      "--service", "app",
      "--health-path", "/ready",
      "--deployment-mode", "prebuilt",
    ])).toEqual({
      name: "add",
      domain: "example.com",
      dryRun: false,
      yes: false,
      repository: "owner/repo",
      checkout: "/srv/apps/example",
      hostPort: 9100,
      ref: undefined,
      composeFile: undefined,
      composeCommand: ["podman-compose"],
      service: "app",
      healthPath: "/ready",
      deploymentMode: "prebuilt",
    });
  });

  test("accepts GitHub repository URLs", () => {
    expect(parseCliArgs([
      "add", "example.com",
      "--repository", "https://github.com/owner/repo.git",
      "--checkout", "/srv/apps/example",
      "--port", "9100",
    ])).toMatchObject({ repository: "owner/repo" });
    expect(parseCliArgs([
      "add", "staging.example.com",
      "--repository", "https://github.com/owner/repo/tree/shibumi",
      "--checkout", "/srv/apps/staging",
      "--port", "9101",
    ])).toMatchObject({ repository: "owner/repo", ref: "refs/heads/shibumi" });
    expect(() => parseCliArgs([
      "add", "example.com",
      "--repository", "https://example.com/owner/repo",
      "--checkout", "/srv/apps/example",
      "--port", "9100",
    ])).toThrow("GitHub");
  });

  test("allows interactive app registration and dry-run previews", () => {
    expect(parseCliArgs(["add", "sub.example.com", "--dry-run", "--yes"])).toMatchObject({
      name: "add",
      domain: "sub.example.com",
      dryRun: true,
      yes: true,
      repository: undefined,
      checkout: undefined,
      hostPort: undefined,
    });
  });

  test("rejects trailing arguments after add options", () => {
    expect(parseCliArgs([
      "add", "example.com",
      "--repository", "owner/repo",
      "--checkout", "/srv/apps/example",
      "--port", "9100",
    ])).toMatchObject({ name: "add", composeCommand: undefined });
    expect(() => parseCliArgs([
      "add", "example.com",
      "--repository", "owner/repo",
      "--checkout", "/srv/apps/example",
      "--port", "9100",
      "--", "bun", "test",
    ])).toThrow("unknown option: --");
    expect(() => parseCliArgs([
      "add", "example.com",
      "--repository", "owner/repo",
      "--checkout", "/srv/apps/example",
      "--port", "9100",
      "bun", "test",
    ])).toThrow("unknown option");
  });

  test("rejects missing, duplicate, and unknown values", () => {
    expect(() => parseCliArgs(["setup", "extra"])).toThrow("does not accept");
    expect(() => parseCliArgs(["version", "extra"])).toThrow("does not accept");
    expect(() => parseCliArgs(["init", "extra"])).toThrow("does not accept");
    expect(() => parseCliArgs(["update", "extra"])).toThrow("does not accept");
    expect(() => parseCliArgs(["list", "extra"])).toThrow("does not accept");
    expect(() => parseCliArgs(["remove"])).toThrow("domain or app id");
    expect(() => parseCliArgs(["remove", "example.com", "--purge"])).toThrow("unknown option");
    expect(() => parseCliArgs(["set-repository"])).toThrow("domain or app id");
    expect(() => parseCliArgs(["set-repository", "example.com"])).toThrow("requires a repository");
    expect(() => parseCliArgs(["set-repository", "example.com", "not-a-repository"])).toThrow("github:owner/repo");
    expect(() => parseCliArgs(["set-repository", "example.com", "github:owner/repo", "--purge"])).toThrow("unknown option");
    expect(() => parseCliArgs(["uninstall", "--purge", "--purge"])).toThrow("only be used once");
    expect(() => parseCliArgs(["check"])).toThrow("--config");
    expect(() => parseCliArgs(["client-config"])).toThrow("app id");
    expect(() => parseCliArgs(["deployment-mode", "example-com", "remote"])).toThrow("build or prebuilt");
    expect(() => parseCliArgs(["status", "example-com", "--json", "--json"])).toThrow("only be used once");
    expect(() => parseCliArgs(["check", "--config", "a", "--config", "b"])).toThrow("only be used once");
    expect(() => parseCliArgs(["add", "example.com", "--dry-run", "--dry-run"])).toThrow("only be used once");
    expect(() => parseCliArgs(["add", "example.com", "--deployment-mode", "remote"])).toThrow("build or prebuilt");
    expect(() => parseCliArgs([
      "add", "example.com",
      "--repository", "owner/repo",
      "--checkout", "/srv/app",
      "--port", "not-a-port",
    ])).toThrow("integer");
    expect(() => parseCliArgs([
      "add", "example.com",
      "--repository", "owner/repo",
      "--checkout", "/srv/app",
      "--port", "9100",
      "--",
    ])).toThrow("unknown option: --");
  });

  test("only offers the checkout-replacement confirm with --yes or a real TTY", () => {
    // A scripted `ssh host shis add ...` has no TTY and no --yes: offering an
    // interactive confirm there would hang forever waiting on an answer that
    // can never arrive, so it must resolve to false (fall back to the plain
    // mismatch error) instead.
    expect(shouldOfferCheckoutReplacement(false, false)).toBe(false);
    expect(shouldOfferCheckoutReplacement(false, undefined)).toBe(false);
    expect(shouldOfferCheckoutReplacement(false, true)).toBe(true);
    expect(shouldOfferCheckoutReplacement(true, false)).toBe(true);
    expect(shouldOfferCheckoutReplacement(true, undefined)).toBe(true);
  });
});
