import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linuxCelsius, linuxMemory, Machine, macMemory, macWatts, systemReader, type MachineReading } from "./machine";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const MIN = 60_000;

/** A fake computer: each reading adds 100 units of CPU time, `busy` of them used. */
function fake() {
  const clock = { now: NOW };
  const cpu = { idle: 0, total: 0 };
  const next: Partial<MachineReading> & { busy: number; fail?: boolean } = { busy: 0 };
  const m = new Machine(async () => {
    if (next.fail) throw new Error("no");
    const { busy, fail: _f, ...more } = next;
    cpu.total += 100;
    cpu.idle += 100 - busy;
    return { cpu: { ...cpu }, memPercent: 40, diskPercent: 60, diskBytes: 1000, ...more };
  }, () => clock.now);
  const sample = async (busy: number, more: Partial<MachineReading> & { fail?: boolean } = {}, wait = MIN) => {
    for (const k of Object.keys(next)) delete (next as Record<string, unknown>)[k];
    Object.assign(next, { busy }, more);
    clock.now += wait;
    await m.sample();
  };
  return { m, sample, clock };
}

test("CPU use is the change between two readings; optional fields are there only when the system gives them", async () => {
  const { m, sample } = fake();
  await sample(90, {}, 0);
  expect(m.report().now).toBeUndefined();
  await sample(25);
  expect(m.report().now).toEqual({ t: new Date(NOW + MIN).toISOString(), cpuPercent: 25, memPercent: 40, diskPercent: 60 });
  await sample(30, { load1: 1.234, watts: 12, celsius: 50 });
  expect(m.report().now).toMatchObject({ cpuPercent: 30, load1: 1.23, watts: 12, celsius: 50 });
  expect(m.report().host.diskBytes).toBe(1000);
});

test("history has 5-minute averages, an average only over the samples with the field, and 24 hours", async () => {
  const { m, sample, clock } = fake();
  await sample(0, {}, 0);
  for (const busy of [10, 20]) await sample(busy);
  await sample(60, { watts: 8 });
  await sample(50, {}, 5 * MIN);
  expect(m.report().history).toEqual([
    { t: new Date(NOW).toISOString(), cpuPercent: 30, memPercent: 40, diskPercent: 60, watts: 8 },
    { t: new Date(NOW + 5 * MIN).toISOString(), cpuPercent: 50, memPercent: 40, diskPercent: 60 },
  ]);
  for (let i = 0; i < 26 * 12; i++) await sample(10, {}, 5 * MIN);
  const { history } = m.report();
  expect(history).toHaveLength(288);
  expect(Date.parse(history[0]!.t)).toBeGreaterThan(clock.now - 24 * 60 * MIN);
});

test("a failed or bad reading gives no sample and no error; an old sample is not now", async () => {
  const { m, sample } = fake();
  await sample(0, {}, 0);
  await sample(10, { fail: true });
  await sample(10, { memPercent: NaN });
  expect(m.report()).toMatchObject({ history: [] });
  await sample(10);
  expect(m.report().now).toBeDefined();
  for (let i = 0; i < 3; i++) await sample(10, { fail: true });
  expect(m.report().now).toBeUndefined();
  expect(m.report().history).toHaveLength(1);
  m.stop();
  await sample(10);
  expect(m.report().now).toBeUndefined();
});

test("reads the system's own texts", () => {
  expect(linuxMemory("MemTotal:       1000 kB\nMemFree:         100 kB\nMemAvailable:    250 kB\n")).toBe(75);
  expect(linuxMemory("nothing")).toBeNaN();
  const vm = "Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 10.\nPages wired down:      20.\nPages purgeable:   5.\nAnonymous pages:   30.\nPages occupied by compressor:   5.\n";
  expect(macMemory(vm, 100 * 4096)).toBe(50);
  expect(macMemory("nothing", 1)).toBeNaN();
  expect(macWatts('"PowerTelemetryData" = {"SystemLoad"=16112,"BatteryPower"=0}')).toBe(16.1);
  expect(macWatts('{"SystemLoad"=0}')).toBeUndefined();
  expect(macWatts("")).toBeUndefined();
});

test("the CPU's thermal zone, when there is one", () => {
  const dir = mkdtempSync(join(tmpdir(), "thermal-"));
  try {
    expect(linuxCelsius(dir)).toBeUndefined();
    for (const [i, type, temp] of [[0, "acpitz", "27800"], [1, "x86_pkg_temp", "51250"]] as const) {
      mkdirSync(join(dir, `thermal_zone${i}`));
      writeFileSync(join(dir, `thermal_zone${i}`, "type"), type + "\n");
      writeFileSync(join(dir, `thermal_zone${i}`, "temp"), temp + "\n");
    }
    expect(linuxCelsius(dir)).toBe(51.3);
    expect(linuxCelsius(join(dir, "none"))).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("this computer gives a reading", async () => {
  const r = await systemReader(tmpdir())();
  expect(r.cpu.total).toBeGreaterThan(0);
  for (const p of [r.memPercent, r.diskPercent]) {
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThanOrEqual(100);
  }
});
