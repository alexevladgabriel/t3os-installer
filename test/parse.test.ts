import { describe, expect, test } from "bun:test";
import { driveLabel, parseBuilt, parseCurlMeter, parseDownloadName, parseFlashStatus, parseWaitLine, splitLines } from "../src/parse";

describe("curl's meter from build.sh fetch", () => {
  // Lines from a real `stick/build.sh fetch` run on macOS (t3os 0.0.9).
  test("reads the percent, the size and what came", () => {
    expect(parseCurlMeter(" 34 2783M   34  946M    0     0  65.9M      0  0:00:42  0:00:14  0:00:28 68.9M")).toEqual({ percent: 34, total: "2783M", received: "946M" });
    expect(parseCurlMeter("100 1149M  100 1149M    0     0  50.6M      0  0:00:22  0:00:22 --:--:-- 49.4M")?.percent).toBe(100);
    expect(parseCurlMeter("  0     0    0     0    0     0      0      0 --:--:-- --:--:-- --:--:--     0")?.percent).toBe(0);
  });
  test("ignores the header and other lines", () => {
    expect(parseCurlMeter("  % Total    % Received % Xferd  Average Speed   Time    Time     Time  Current")).toBeUndefined();
    expect(parseCurlMeter("build: /Users/x/t3os/stick/.cache/t3os-packages.squashfs is ready")).toBeUndefined();
  });
  test("splits the \\r redraws into lines and keeps the unfinished one", () => {
    expect(splitLines(" 1 2783M\r 2 2783M\r 3 27")).toEqual({ lines: [" 1 2783M", " 2 2783M"], rest: " 3 27" });
  });
  test("names what it downloads", () => {
    expect(parseDownloadName("build: downloading ubuntu-26.04-live-server-amd64.iso (about 3 GB)")).toBe("ubuntu-26.04-live-server-amd64.iso");
    expect(parseDownloadName("build: downloading the package layer (about 1.2 GB)")).toBe("the package layer");
  });
});

test("build.sh's last line gives the ISO and the build ID", () => {
  expect(parseBuilt("built /x/stick/.cache/t3os-0.0.9-alpha-b0fd5ac.iso: t3os Alpha Release 0.0.9 (b0fd5ac) (build 20261231-190102)")).toEqual({
    iso: "/x/stick/.cache/t3os-0.0.9-alpha-b0fd5ac.iso",
    release: "Alpha Release 0.0.9 (b0fd5ac)",
    buildId: "20261231-190102",
  });
  expect(parseBuilt("build: t3os Alpha Release 0.0.9")).toBeUndefined();
});

describe("flash.status", () => {
  test("follows writing, checking and the end", () => {
    expect(parseFlashStatus("writing: 34% of 4.1 GB\n")).toEqual({ state: "writing", percent: 34, message: "writing: 34% of 4.1 GB" });
    expect(parseFlashStatus("checking: 90% of 4.1 GB")).toMatchObject({ state: "checking", percent: 90 });
    expect(parseFlashStatus("wrote and verified /x.iso on disk11")?.state).toBe("done");
    expect(parseFlashStatus("failed: disk11 is not USB")).toEqual({ state: "failed", message: "disk11 is not USB" });
    expect(parseFlashStatus("started disk11 18:00:00")?.state).toBe("started");
    expect(parseFlashStatus("")).toBeUndefined();
  });
});

describe("wait.sh", () => {
  // wait.sh: printf '%3d min  %s\n' $((SECONDS / 60)) "$*", then "ready: <address>".
  test("steps, a warning, and the address", () => {
    expect(parseWaitLine("  0 min  waiting for the PC (no network while Ubuntu installs)")).toEqual({ kind: "step", minutes: 0, text: "waiting for the PC (no network while Ubuntu installs)" });
    expect(parseWaitLine(" 12 min  installing packages (do not turn the PC off)")).toMatchObject({ kind: "step", minutes: 12 });
    expect(parseWaitLine(" 14 min  incomplete: Tailscale not joined")).toEqual({ kind: "incomplete", minutes: 14, text: "Tailscale not joined" });
    expect(parseWaitLine("ready: 192.168.1.50")).toEqual({ kind: "ready", address: "192.168.1.50" });
    expect(parseWaitLine("wait: not ready after 90 minutes")).toBeUndefined();
  });
});

test("the drive label is the words that flash.sh compares", () => {
  const info = `   Device Identifier:         disk11
   Device / Media Name:       USB Flash Disk
   Protocol:                  USB
   Disk Size:                 16.0 GB (16008609792 Bytes) (exactly 31266816 512-Byte-Units)
   Device Location:           External`;
  expect(driveLabel(info)).toBe("USB Flash Disk 16.0 GB");
});
