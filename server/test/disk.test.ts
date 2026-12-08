// The room left on a disk, one way everywhere: statfs, and df when statfs says nothing is free (Bun's always does on
// an Intel Mac).

import { expect, test } from "bun:test";
import { statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { freeBytes, parseDf } from "../src/disk.ts";

test("df's Available column, from macOS and Linux, also with spaces in the disk's name", () => {
  const mac = [
    "Filesystem    1024-blocks      Used Available Capacity  Mounted on",
    "/dev/disk3s5    239362496 180240036  36652012    84%    /System/Volumes/Data",
  ].join("\n");
  expect(parseDf(mac)).toBe(36652012 * 1024);
  const linux = ["Filesystem     1024-blocks      Used Available Capacity Mounted on", "/dev/nvme0n1p2   959786032 412345678 498765432      46% /"].join("\n");
  expect(parseDf(linux)).toBe(498765432 * 1024);
  expect(parseDf("Filesystem 1024-blocks Used Available Capacity Mounted on\nmap auto home 0 0 0 100% /System/Volumes/Data/home\n")).toBe(0);
  expect(parseDf("Filesystem 1024-blocks Used Available Capacity Mounted on\n//ana@nas/My Files 100 40 60 40% /Volumes/My Files\n")).toBe(60 * 1024);
  for (const bad of ["", "df: /nowhere: No such file or directory", "Filesystem 1024-blocks Used Available Capacity Mounted on\n"]) expect(parseDf(bad)).toBeNull();
});

test("what it says agrees with statfs where statfs works, and a folder that isn't there can't be told", () => {
  const free = freeBytes(tmpdir());
  const fs = statfsSync(tmpdir());
  expect(free).toBeGreaterThan(0);
  // Other processes write meanwhile: close, not equal
  expect(Math.abs(free! - fs.bavail * fs.bsize)).toBeLessThan(fs.bavail * fs.bsize * 0.05 + 64 * 1024 * 1024);
  expect(freeBytes("/nowhere/at/all")).toBeNull();
});
