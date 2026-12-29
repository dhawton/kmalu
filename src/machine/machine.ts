// Machine stats for the web page: CPU, memory and disk of the daemon's computer, sampled each minute and kept in memory
// for 24 hours as 5-minute averages. See docs/daemon.md, "Machine stats".
import { readdirSync, readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { arch, cpus, loadavg, platform, release, totalmem } from "node:os";
import type { MachineReport, MachineSample } from "../daemon/protocol";

export const SAMPLE_MS = 60_000;
/** The first sample comes this soon after the start: CPU use is the change between two readings. */
const FIRST_MS = 2000;
const BUCKET_MS = 5 * 60_000;
const KEEP_MS = 24 * 3_600_000;

/** One reading of the system. */
export interface MachineReading {
  /** CPU time of all cores since boot, in any unit. */
  cpu: { idle: number; total: number };
  memPercent: number;
  diskPercent: number;
  diskBytes: number;
  load1?: number;
  watts?: number;
  celsius?: number;
}

/** Reads the system. It may throw: then there is no sample. */
export type MachineReader = () => Promise<MachineReading>;

const round = (n: number) => Math.round(n * 10) / 10;
const percent = (n: number) => round(Math.min(100, Math.max(0, n)));

/** Used memory from `/proc/meminfo`: all that is not available to programs. */
export function linuxMemory(meminfo: string): number {
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(meminfo)?.[1] ?? NaN);
  return 100 * (1 - kb("MemAvailable") / kb("MemTotal"));
}

/** Used memory from `vm_stat`: programs, wired and compressed. The file cache does not count. */
export function macMemory(vmStat: string, totalBytes: number): number {
  const page = Number(/page size of (\d+) bytes/.exec(vmStat)?.[1] ?? NaN);
  const pages = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)\\.`, "m").exec(vmStat)?.[1] ?? NaN);
  const used = pages("Anonymous pages") - pages("Pages purgeable") + pages("Pages wired down") + pages("Pages occupied by compressor");
  return (100 * used * page) / totalBytes;
}

/** What the whole computer draws, from the battery controller of a Mac laptop. Desktops have none. */
export function macWatts(ioreg: string): number | undefined {
  const mw = Number(/"SystemLoad"=(\d+)/.exec(ioreg)?.[1] ?? 0);
  return mw > 0 ? round(mw / 1000) : undefined;
}

/** The CPU's thermal zone in `/sys/class/thermal`. */
export function linuxCelsius(dir = "/sys/class/thermal"): number | undefined {
  try {
    for (const zone of readdirSync(dir).filter((z) => z.startsWith("thermal_zone"))) {
      if (!/pkg_temp|cpu|k10temp|coretemp/i.test(readFileSync(`${dir}/${zone}/type`, "utf8"))) continue;
      const c = Number(readFileSync(`${dir}/${zone}/temp`, "utf8")) / 1000;
      if (c > 0 && c < 150) return round(c);
    }
  } catch {
    // Many systems (virtual machines, containers) have no such file.
  }
  return undefined;
}

async function run(...cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5000 });
  const text = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) throw new Error(`${cmd[0]} failed`);
  return text;
}

/** Reads this computer. `dir`: a folder on the disk to measure. */
export const systemReader = (dir: string): MachineReader => async () => {
  const cpu = { idle: 0, total: 0 };
  for (const { times } of cpus()) {
    cpu.idle += times.idle;
    cpu.total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  const mac = platform() === "darwin";
  const [disk, memPercent, watts] = await Promise.all([
    statfs(dir),
    mac ? run("/usr/bin/vm_stat").then((t) => macMemory(t, totalmem())) : linuxMemory(readFileSync("/proc/meminfo", "utf8")),
    mac ? run("/usr/sbin/ioreg", "-rn", "AppleSmartBattery", "-d1").then(macWatts, () => undefined) : undefined,
  ]);
  const used = disk.blocks - disk.bfree;
  const celsius = mac ? undefined : linuxCelsius();
  return {
    // As `df` counts: the blocks that only root may use are not free.
    cpu, memPercent, diskPercent: (100 * used) / (used + disk.bavail), diskBytes: disk.blocks * disk.bsize, load1: loadavg()[0]!,
    ...(watts !== undefined ? { watts } : {}), ...(celsius !== undefined ? { celsius } : {}),
  };
};

const FIELDS = ["cpuPercent", "memPercent", "diskPercent", "load1", "watts", "celsius"] as const;

export class Machine {
  private last?: MachineReading["cpu"];
  private current?: MachineSample;
  private diskBytes = 0;
  /** Bucket start in ms -> per field, the sum and the number of its samples. */
  private buckets = new Map<number, Partial<Record<(typeof FIELDS)[number], { sum: number; n: number }>>>();
  private timers: ReturnType<typeof setTimeout>[] = [];
  private busy = false;
  private stopped = false;

  constructor(private read: MachineReader, private now: () => number = Date.now) {}

  start(): void {
    void this.sample();
    this.timers = [setTimeout(() => void this.sample(), FIRST_MS), setInterval(() => void this.sample(), SAMPLE_MS)];
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
  }

  /** Takes one sample. A system that gives no good numbers gives no sample. */
  async sample(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      const r = await this.read();
      const before = this.last;
      this.last = r.cpu;
      this.diskBytes = r.diskBytes;
      const total = before ? r.cpu.total - before.total : 0;
      if (!before || total <= 0 || !Number.isFinite(r.memPercent) || !Number.isFinite(r.diskPercent)) return;
      const t = this.now();
      this.current = {
        t: new Date(t).toISOString(), cpuPercent: percent(100 * (1 - (r.cpu.idle - before.idle) / total)),
        memPercent: percent(r.memPercent), diskPercent: percent(r.diskPercent),
        ...(r.load1 !== undefined ? { load1: Math.round(r.load1 * 100) / 100 } : {}),
        ...(r.watts !== undefined ? { watts: r.watts } : {}), ...(r.celsius !== undefined ? { celsius: r.celsius } : {}),
      };
      const start = Math.floor(t / BUCKET_MS) * BUCKET_MS;
      const bucket = this.buckets.get(start) ?? {};
      this.buckets.set(start, bucket);
      for (const f of FIELDS) {
        const v = this.current[f];
        if (v === undefined) continue;
        const b = (bucket[f] ??= { sum: 0, n: 0 });
        b.sum += v;
        b.n++;
      }
      for (const at of this.buckets.keys()) if (at <= t - KEEP_MS) this.buckets.delete(at);
    } catch {
      // No sample this time.
    } finally {
      this.busy = false;
    }
  }

  report(): MachineReport {
    const mean = (b?: { sum: number; n: number }) => (b ? round(b.sum / b.n) : undefined);
    const now = this.now();
    // A sample that is some minutes old (the computer slept, or reading fails now) is not "now".
    const fresh = this.current && now - Date.parse(this.current.t) < 3 * SAMPLE_MS;
    return {
      host: { os: `${platform() === "darwin" ? "macOS" : platform() === "linux" ? "Linux" : platform()} (${release()}, ${arch()})`,
        cores: cpus().length, memBytes: totalmem(), diskBytes: this.diskBytes },
      ...(fresh ? { now: this.current } : {}),
      history: [...this.buckets].filter(([at]) => at > now - KEEP_MS).sort((a, b) => a[0] - b[0]).map(([at, b]) => {
        const s = { t: new Date(at).toISOString() } as MachineSample;
        for (const f of FIELDS) {
          const v = mean(b[f]);
          if (v !== undefined) s[f] = v;
        }
        return s;
      }),
    };
  }
}
