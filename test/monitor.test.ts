import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observe, sample } from "../src/monitor";

const minute = 60_000;
const web = { id: "abc", name: "custom", project: "example", service: "web", running: true, health: "healthy", restarts: 0 };

test("four automatic restarts in a rolling ten minutes, not lifetime counts or replacements", () => {
  let state = observe(undefined, web, 12000, 0);
  state = observe(state, web, 12003, minute);
  expect(state.incident).toBeUndefined();
  state = observe(state, web, 12003, 8 * minute);
  state = observe(state, web, 12004, 11 * minute);
  expect(state.restarts).toHaveLength(1);
  state = observe(state, web, 0, 12 * minute);
  state = observe(state, { ...web, id: "new" }, 20, 13 * minute);
  expect(state.restarts).toEqual([]);
  expect(state.incident).toBeUndefined();
  state = observe(state, { ...web, id: "new", restarts: 4 }, undefined, 14 * minute);
  expect(state.incident).toBe("restart-loop");
});

test("unhealthy without restarts requires sustained failure and confirmed recovery", () => {
  const bad = { ...web, health: "unhealthy" };
  let state = observe(undefined, bad, undefined, 0);
  state = observe(state, web, undefined, minute);
  state = observe(state, bad, undefined, 2 * minute);
  expect(state.incident).toBeUndefined();
  state = observe(state, bad, undefined, 4 * minute);
  expect(state.pending).toBe("unhealthy");
  state.pending = undefined;
  state = observe(state, { ...web, running: false }, undefined, 7 * minute);
  state = observe(state, { ...web, health: "starting" }, undefined, 10 * minute);
  state = observe(state, web, undefined, 11 * minute);
  expect(state.pending).toBeUndefined();
  state = observe(state, web, undefined, 13 * minute);
  expect(state.pending).toBe("recovered");
  expect(state.incident).toBeUndefined();
});

test("host mode watches unlabeled containers without duplicating registered apps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shis-host-"));
  const path = join(dir, "state.json");
  let count = 0;
  const runner = { async run(command: string) {
    const stdout = command === "systemctl" ? "" :
      `abc|custom|${count}|running|healthy|example|web\ndef|example|${count}|running|||`;
    return { exitCode: 0, stdout, stderr: "" };
  } };
  const sent: string[] = [];
  const send = async (events: { app: string }[]) => { sent.push(...events.map(e => e.app)); return true; };
  const config = { apps: { example: { composeProject: "example", service: "web" } }, monitorAllContainers: true };
  try {
    await sample(config, path, runner, 0, send);
    count = 4;
    await sample(config, path, runner, minute, send);
    expect(sent).toEqual(["example", "container:example"]);
    await sample({ ...config, apps: {} }, path, runner, 2 * minute, send);
    expect(Object.keys(await Bun.file(path).json()).sort()).toEqual(["container:custom", "container:example"]);
    count = 8;
    await sample({ ...config, apps: {} }, path, runner, 3 * minute, send);
    expect(sent).toEqual(["example", "container:example", "container:custom"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("systemd-only loop persists across polls, retries a failed batch and sends one recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shis-monitor-"));
  const path = join(dir, "state.json");
  const sent: string[] = [];
  let count = 500;
  const runner = { async run(command: string, args: string[]) {
    const systemd = command === "systemctl";
    expect(args[0]).toBe(systemd ? "--user" : "ps");
    const stdout = systemd ? `Id=app@custom.service\nNRestarts=${count}\n` :
      "other|unmanaged|200|running|unhealthy|other|web\nabc|custom|0|running|healthy|example|web";
    return { exitCode: 0, stdout, stderr: "" };
  } };
  const poll = (time: number) => sample({ apps: { example: { composeProject: "example", service: "web" } } }, path, runner, time * minute, async events => {
    expect(events).toHaveLength(1);
    expect(events[0].app).toBe("example");
    sent.push(events[0].event);
    return sent.length !== 1;
  });
  try {
    await poll(0);
    count += 4;
    await poll(1);
    await poll(2);
    expect(sent).toEqual(["restart-loop"]);
    await poll(6);
    await poll(7);
    await poll(11);
    await poll(13);
    await poll(14);
    expect(sent).toEqual(["restart-loop", "restart-loop", "recovered"]);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
