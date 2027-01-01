import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cpio, downloadScreen, initrdFile, issueScript, screenInitrd } from "../src/netscreen";
import { grubConfig } from "../src/pxe";

const enc = new TextEncoder();
const ORDER = '/scripts/casper-premount/10driver_updates "$@"\n[ -e /conf/param.conf ] && . /conf/param.conf\n';
const BOTTOM = '/scripts/casper-bottom/18hostname "$@"\n[ -e /conf/param.conf ] && . /conf/param.conf\n';

/** Like Ubuntu's: an uncompressed microcode archive, then the main one in zstd. */
function fakeInitrd(): Uint8Array {
  const early = cpio([{ path: "kernel/x86/microcode/GenuineIntel.bin", mode: 0o100644, data: new Uint8Array(1000) }]);
  const main = Bun.zstdCompressSync(cpio([
    { path: "scripts", mode: 0o040755 },
    { path: "scripts/casper-premount", mode: 0o040755 },
    { path: "scripts/casper-premount/ORDER", mode: 0o100644, data: enc.encode(ORDER) },
    { path: "scripts/casper-bottom", mode: 0o040755 },
    { path: "scripts/casper-bottom/ORDER", mode: 0o100644, data: enc.encode(BOTTOM) },
  ]));
  const out = new Uint8Array(early.length + 512 + main.length); // zeros between them, as in Ubuntu's
  out.set(early);
  out.set(main, early.length + 512);
  return out;
}

describe("the download screen of a network install", () => {
  test("reads casper's list from the initrd and adds the screen at the end", () => {
    const initrd = fakeInitrd();
    expect(new TextDecoder().decode(initrdFile(initrd, "scripts/casper-premount/ORDER"))).toBe(ORDER);
    const extra = screenInitrd(initrd, 4_124_246_016, "192.0.2.10")!;
    const order = new TextDecoder().decode(initrdFile(extra, "scripts/casper-premount/ORDER"));
    expect(order.startsWith(ORDER)).toBe(true); // Ubuntu's scripts still run, first
    expect(order).toEndWith('/scripts/casper-premount/90t3os_screen "$@"\n[ -e /conf/param.conf ] && . /conf/param.conf\n');
    const script = new TextDecoder().decode(initrdFile(extra, "scripts/casper-premount/90t3os_screen"));
    expect(script).toContain("total=4124246016");
    expect(script).toContain("server='192.0.2.10'");
    // the live system's login screen names t3os, after Ubuntu's own casper-bottom scripts
    const bottom = new TextDecoder().decode(initrdFile(extra, "scripts/casper-bottom/ORDER"));
    expect(bottom.startsWith(BOTTOM)).toBe(true);
    expect(bottom).toEndWith('/scripts/casper-bottom/90t3os_issue "$@"\n[ -e /conf/param.conf ] && . /conf/param.conf\n');
    expect(new TextDecoder().decode(initrdFile(extra, "scripts/casper-bottom/90t3os_issue"))).toContain(">/root/etc/issue");
  });

  test("no casper list in the initrd: no extra initrd, and grub loads Ubuntu's alone", () => {
    expect(screenInitrd(cpio([{ path: "init", mode: 0o100755, data: enc.encode("#!/bin/sh\n") }]), 1, "192.0.2.10")).toBeUndefined();
    const url = "http://192.0.2.10:8080/t3os.iso";
    expect(grubConfig("autoinstall ---", url)).toContain("    initrd /initrd\n");
    expect(grubConfig("autoinstall ---", url, true)).toContain("    initrd /initrd /t3os.cpio\n");
    expect(grubConfig("autoinstall ---", url, true)).toContain('echo "t3os: loading the start files from 192.0.2.10');
  });

  test("the archive is one that cpio tools read, with the modes it says", () => {
    if (!Bun.which("bsdtar")) return;
    const tmp = mkdtempSync(join(tmpdir(), "t3os-cpio-"));
    writeFileSync(join(tmp, "x.cpio"), screenInitrd(fakeInitrd(), 100, "192.0.2.10")!);
    const list = Bun.spawnSync(["bsdtar", "-tvf", join(tmp, "x.cpio")]).stdout.toString();
    expect(list).toMatch(/^-rwxr-xr-x .* scripts\/casper-premount\/90t3os_screen$/m);
    expect(list).toMatch(/^-rw-r--r-- .* scripts\/casper-premount\/ORDER$/m);
    rmSync(tmp, { recursive: true, force: true });
  });

  test("the script is plain sh and keeps the server name harmless", () => {
    const script = downloadScreen(100, "192.0.2.10'; reboot; '");
    expect(script).toContain("server='192.0.2.10reboot'"); // quotes, spaces and ; are dropped
    if (!Bun.which("shellcheck")) return;
    for (const text of [downloadScreen(4_124_246_016, "192.0.2.10"), issueScript()]) {
      const check = Bun.spawnSync(["shellcheck", "-s", "sh", "-"], { stdin: enc.encode(text) });
      expect(check.exitCode, check.stdout.toString()).toBe(0);
    }
  });
});
