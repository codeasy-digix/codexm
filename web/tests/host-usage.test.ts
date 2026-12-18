import assert from "node:assert/strict";
import test from "node:test";
import { cpuPercent, vmStatMemory } from "../server/host-usage";

test("CPU percentage uses only the busy and idle tick deltas", () => {
  const previous = { busy: 20000, idle: 1000 };
  assert.equal(cpuPercent(previous, { busy: 20025, idle: 1075 }), 25);
  assert.equal(cpuPercent(previous, { busy: 20000, idle: 1100 }), 0);
  assert.equal(cpuPercent(previous, { busy: 20100, idle: 1000 }), 100);
  assert.equal(cpuPercent(previous, previous), null);
  assert.equal(cpuPercent(previous, { busy: 0, idle: 0 }), null);
});

test("vm_stat memory counts resident anonymous, wired and compressor pages in physical RAM", () => {
  const parse = vmStatMemory(1000 * 16384);
  assert.equal(parse("Mach Virtual Memory Statistics: (page size of 16384 bytes)"), null);
  assert.equal(parse("free wired prgable file-backed anonymous cmprssed cmprssor"), null);
  assert.equal(parse("100 200 50 350 250 490 100"), 50);
  assert.equal(parse("100 210 0 350 260 500 110"), 58);
  assert.equal(parse("100 0 0 0 0 0 0"), 0);
  assert.equal(parse("100 210 0 350 260 500"), null);
  assert.equal(parse("Mach Virtual Memory Statistics: (page size of 4096 bytes)"), null);
  assert.equal(parse("100 210 0 350 260 500 110"), null);
  assert.equal(parse("free wired prgable file-backed anonymous cmprssed cmprssor"), null);
  assert.equal(parse("100 400 0 350 1K 500 600"), 50);
});
