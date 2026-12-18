import { spawn, type ChildProcess } from "node:child_process";
import { cpus, totalmem } from "node:os";
import { createInterface } from "node:readline";
import type { HostUsage } from "../imports/contracts/host-usage";

const sampleInterval = 1000;
const unavailable: HostUsage = { cpu: null, memory: null };
type CpuTicks = { busy: number; idle: number };

function readCpuTicks(): CpuTicks {
  let busy = 0, idle = 0;
  for (const { times } of cpus()) {
    busy += times.user + times.nice + times.sys + times.irq;
    idle += times.idle;
  }
  return { busy, idle };
}

export function cpuPercent(previous: CpuTicks, current: CpuTicks): number | null {
  const busy = current.busy - previous.busy;
  const idle = current.idle - previous.idle;
  return busy >= 0 && idle >= 0 && busy + idle > 0 ? Math.round(100 * busy / (busy + idle)) : null;
}

export function vmStatMemory(physicalBytes: number) {
  let pageSize = 0;
  let columns: string[] = [];
  return (line: string): number | null => {
    const banner = /page size of (\d+) bytes/.exec(line);
    if (banner) {
      pageSize = Number(banner[1]);
      columns = [];
      return null;
    }
    const fields = line.trim().split(/\s+/);
    if (fields[0] === "free") columns = fields;
    if (!pageSize || !physicalBytes || columns.length !== fields.length || !/^\d/.test(fields[0])) return null;

    const pages = (column: string) => {
      const value = fields[columns.indexOf(column)] ?? "";
      const count = /^(\d+)([KM]?)$/.exec(value);
      return count ? Number(count[1]) * (count[2] === "K" ? 1e3 : count[2] === "M" ? 1e6 : 1) : NaN;
    };
    // The population columns in vm_stat's interval output are current page counts.
    // Count resident app pages, wired pages and physical compressor pages, excluding reclaimable data.
    const used = Math.max(0, pages("anonymous") - pages("prgable")) + pages("wired") + pages("cmprssor");
    return Number.isFinite(used) ? Math.min(100, Math.round(100 * used * pageSize / physicalBytes)) : null;
  };
}

export class HostUsageSampler {
  private listeners = new Set<(usage: HostUsage) => void>();
  private timer?: ReturnType<typeof setInterval>;
  private vmStat?: ChildProcess;
  private retryMemoryAt = 0;
  private memory?: { percent: number; sampledAt: number };
  private previousCpu: CpuTicks = { busy: 0, idle: 0 };
  snapshot: HostUsage = unavailable;

  subscribe(listener: (usage: HostUsage) => void) {
    this.listeners.add(listener);
    if (!this.timer) {
      this.previousCpu = readCpuTicks();
      this.startMemorySampling();
      this.timer = setInterval(() => this.sample(), sampleInterval);
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size) return;
      clearInterval(this.timer);
      this.timer = undefined;
      const child = this.vmStat;
      this.vmStat = undefined;
      child?.kill();
      this.memory = undefined;
      this.snapshot = unavailable;
    };
  }

  private startMemorySampling() {
    const child = spawn("/usr/bin/vm_stat", ["1"], { stdio: ["ignore", "pipe", "ignore"], env: { LC_ALL: "C" } });
    this.vmStat = child;
    const parse = vmStatMemory(totalmem());
    const lines = createInterface({ input: child.stdout });
    lines.on("line", line => {
      if (this.vmStat !== child) return;
      const percent = parse(line);
      if (percent !== null) this.memory = { percent, sampledAt: performance.now() };
    });
    const stopped = () => {
      lines.close();
      if (this.vmStat !== child) return;
      this.vmStat = undefined;
      this.retryMemoryAt = performance.now() + 10 * sampleInterval;
    };
    child.once("error", stopped);
    child.once("close", stopped);
  }

  private sample() {
    const now = performance.now();
    if (!this.vmStat && now >= this.retryMemoryAt) this.startMemorySampling();
    const current = readCpuTicks();
    const cpu = cpuPercent(this.previousCpu, current);
    this.previousCpu = current;
    const memory = this.memory && now - this.memory.sampledAt < 3 * sampleInterval ? this.memory.percent : null;
    if (cpu === this.snapshot.cpu && memory === this.snapshot.memory) return;
    this.snapshot = { cpu, memory };
    for (const listener of this.listeners) listener(this.snapshot);
  }
}
