import { hostname } from "node:os";
import type { AppConfig, ServerConfig } from "./config";
import { atomicWrite } from "./install";
import { BunCommandRunner, containers, type CommandRunner } from "./runtime";

const minute = 60_000;
const windowMs = 10 * minute;
const persistence = 2 * minute;
const probe = { capture: true, timeoutMs: 10_000 };

type Container = Awaited<ReturnType<typeof containers>>[number];
type Incident = "restart-loop" | "unhealthy";
interface State {
  id: string;
  podman: number;
  systemd?: number;
  sampled: number;
  restarts: number[];
  unhealthySince?: number;
  healthySince?: number;
  incident?: Incident;
  pending?: Incident | "recovered";
  retryAt?: number;
}

export function observe(previous: State | undefined, container: Container, systemd: number | undefined, now: number): State {
  // Replacements and manual restarts are not automatic restart events. Never
  // attribute a lifetime count (or a long gap in observation) to this window.
  const same = previous?.id === container.id && now - previous.sampled < windowMs;
  const state: State = { ...previous, id: container.id, sampled: now, podman: container.restarts, systemd,
    restarts: same ? previous.restarts.filter(t => t > now - windowMs) : [] };
  if (same) {
    const delta = Math.max(0, container.restarts - previous.podman,
      systemd !== undefined && previous.systemd !== undefined ? systemd - previous.systemd : 0);
    for (let i = 0; i < Math.min(4, delta); i++) state.restarts.push(now);
    state.restarts = state.restarts.slice(-4);
  }
  state.unhealthySince = container.running && container.health === "unhealthy" ? (same ? previous.unhealthySince ?? now : now) : undefined;
  const healthy = container.running && ["", "healthy"].includes(container.health);
  state.healthySince = healthy && !state.restarts.length ? (same ? previous.healthySince ?? now : now) : undefined;
  const reason = state.restarts.length >= 4 ? "restart-loop" :
    state.unhealthySince !== undefined && now - state.unhealthySince >= persistence ? "unhealthy" : undefined;
  if (!state.incident && reason) {
    state.incident = state.pending = reason;
    state.retryAt = now;
  } else if (state.incident && state.healthySince !== undefined && now - state.healthySince >= persistence) {
    state.incident = undefined;
    state.pending = "recovered";
    state.retryAt = now;
  }
  return state;
}

async function unitRestarts(runner: CommandRunner) {
  const result = await runner.run("systemctl", ["--user", "show", "*.service", "-p", "Id", "-p", "NRestarts"], probe);
  if (result.exitCode || result.timedOut) throw new Error("systemd snapshot failed");
  const counts = new Map<string, number>();
  for (const block of result.stdout.split("\n\n")) {
    const unit = /^Id=(.+)$/m.exec(block)?.[1];
    const count = /^NRestarts=(\d+)$/m.exec(block)?.[1];
    if (unit && count) counts.set(unit, Number(count));
  }
  return counts;
}

type Alert = { app: string; event: Incident | "recovered" };

async function notify(events: Alert[]) {
  const url = process.env.SHIS_ALERT_WEBHOOK;
  if (!url) return true;
  if (!url.startsWith("https://")) return false;
  try {
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
      headers: { "content-type": "application/json" }, body: JSON.stringify({ host: hostname(), events }),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

export async function sample(
  config: { apps: Record<string, Pick<AppConfig, "composeProject" | "service">>; monitorAllContainers?: boolean }, path: string,
  runner: CommandRunner, now: number, send = notify,
) {
  const file = Bun.file(path);
  const saved: Record<string, State> = await file.exists() ? await file.json() : {};
  const states: Record<string, State> = Object.create(null);
  const units = await unitRestarts(runner).catch(() => undefined);
  const list = await containers(runner);
  const events: Alert[] = [];
  const targets = new Map<string, Container | undefined>();
  const managed = new Set<string>();
  for (const [app, registration] of Object.entries(config.apps)) {
    const matches = list.filter(c => c.project === registration.composeProject && c.service === registration.service);
    const container = matches.find(c => c.running) ?? matches[0];
    targets.set(app, container);
    if (container) managed.add(container.id);
  }
  if (config.monitorAllContainers) {
    for (const container of list) {
      // A colon cannot occur in an app ID. Keep counts separate even when names match.
      if (!managed.has(container.id)) targets.set(`container:${container.name}`, container);
    }
  }
  for (const [app, container] of targets) {
    const previous = Object.hasOwn(saved, app) ? saved[app] : undefined;
    if (!container) {
      if (previous) states[app] = { ...previous, healthySince: undefined, unhealthySince: undefined };
      continue;
    }
    const count = units?.get(`app@${container.name}.service`) ?? units?.get(`container-${container.name}.service`);
    const state = states[app] = observe(previous, container, count, now);
    if (state.incident !== previous?.incident) console.warn("shis monitor", app, state.pending);
    if (state.pending && now >= (state.retryAt ?? 0)) {
      events.push({ app, event: state.pending });
      state.retryAt = now + 5 * minute;
    }
  }
  // Persist the backoff before sending so a restart or full disk cannot cause a storm.
  await atomicWrite(path, JSON.stringify(states), 0o600);
  if (events.length && await send(events)) {
    for (const { app } of events) {
      states[app].pending = undefined;
      states[app].retryAt = undefined;
    }
    await atomicWrite(path, JSON.stringify(states), 0o600);
  } else if (events.length) {
    console.error("shis monitor: webhook failed; retrying in five minutes");
  }
  if (!units) throw new Error("systemd unavailable");
}

export function startMonitor(config: ServerConfig, path: string) {
  const runner = new BunCommandRunner();
  let failed = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  async function poll() {
    try {
      await sample(config, path, runner, Date.now());
      failed = false;
    } catch {
      if (!failed) console.error("shis monitor: incomplete sample; check user systemd, Podman and status storage");
      failed = true;
    } finally {
      if (!stopped) timer = setTimeout(poll, 30_000);
    }
  }
  void poll();
  return () => { stopped = true; clearTimeout(timer); };
}
