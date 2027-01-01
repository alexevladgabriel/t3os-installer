import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { bootArgs, dnsmasqConfig, grubConfig, maskFromPrefix, networkAddress, normalMac, parseDnsmasqLine, prepareBootFiles, reportLine, servedRule, serveIso } from "../src/pxe";

describe("network", () => {
  test("network address, netmask and MAC", () => {
    expect(networkAddress("192.168.1.57", "255.255.255.0")).toBe("192.168.1.0");
    expect(networkAddress("10.20.30.40", "255.255.240.0")).toBe("10.20.16.0");
    expect(maskFromPrefix(24)).toBe("255.255.255.0");
    expect(maskFromPrefix(20)).toBe("255.255.240.0");
    expect(normalMac("a:b:c:0:1:ff")).toBe("0a:0b:0c:00:01:ff"); // macOS's arp leaves out zeros
    expect(normalMac("52:54:00:12:34:56")).toBe("52:54:00:12:34:56");
  });
});

describe("the netboot menu", () => {
  // stick/grub.cfg of t3os, as build.sh fills it in
  const t3os = `menuentry "Install t3os, asks before erasing (Alpha Release 0.0.9, 1f430a3)" {
    set gfxpayload=keep
    starting
    linux  /casper/vmlinuz autoinstall t3os.auto quiet console=tty9  --- quiet
    initrd /casper/initrd
}
menuentry "Install t3os and ERASE the internal disk, even if it has data" {
    linux  /casper/vmlinuz autoinstall t3os.erase quiet console=tty9  --- quiet
}`;
  const url = "http://192.0.2.10:8080/t3os.iso";
  test("takes the ISO's first entry, never the ERASE one", () => {
    expect(bootArgs(t3os)).toBe("autoinstall t3os.auto quiet console=tty9  --- quiet");
  });
  test("adds the network before ---, which is for the installed system", () => {
    const cfg = grubConfig(bootArgs(t3os), url);
    expect(cfg).toContain(`linux /vmlinuz autoinstall t3os.auto quiet console=tty9 ip=dhcp url=${url} cloud-config-url=/dev/null initramfs_options=size=90% hostname=t3os-installer --- quiet`);
    expect(cfg).toContain("initrd /initrd");
    expect(cfg).not.toContain("t3os.erase");
    // Ubuntu's own ISO starts with ---
    expect(grubConfig("---", url)).toContain(`linux /vmlinuz ip=dhcp url=${url} cloud-config-url=/dev/null initramfs_options=size=90% hostname=t3os-installer ---`);
  });
});

describe("dnsmasq", () => {
  const net = { iface: "en0", ip: "192.0.2.10", netmask: "255.255.255.0", network: "192.0.2.0" };
  test("proxy DHCP and TFTP, no DNS, and dnsmasq accepts it", () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3os-pxe-"));
    const user = Bun.spawnSync(["id", "-un"]).stdout.toString().trim();
    const group = Bun.spawnSync(["id", "-gn"]).stdout.toString().trim();
    const conf = dnsmasqConfig(net, { tftp: tmp, served: tmp, log: join(tmp, "log"), pidFile: join(tmp, "pid"), user, group });
    for (const line of ["port=0", "dhcp-range=192.0.2.0,proxy,255.255.255.0", "enable-tftp", `tftp-root=${tmp}`, 'pxe-service=x86-64_EFI,"Install t3os",bootx64.efi'])
      expect(conf).toContain(`${line}\n`);
    expect(conf).not.toMatch(/^dhcp-range=.*,\d+h$/m); // never hands out addresses itself
    expect(conf).toContain(`dhcp-hostsfile=${tmp}\n`);
    expect(conf).not.toMatch(/^dhcp-hostsdir/m); // macOS dnsmasq refuses it at start, not in --test
    expect(servedRule("A:B:C:0:1:FF")).toEqual({ file: "0a-0b-0c-00-01-ff", line: "0a:0b:0c:00:01:ff,ignore\n" });
    if (Bun.which("dnsmasq")) {
      writeFileSync(join(tmp, "dnsmasq.conf"), conf);
      const check = Bun.spawnSync(["dnsmasq", "--test", `--conf-file=${join(tmp, "dnsmasq.conf")}`]);
      expect(check.exitCode, check.stderr.toString()).toBe(0);
    }
    const limited = dnsmasqConfig(net, { tftp: tmp, served: tmp, log: join(tmp, "log"), pidFile: join(tmp, "pid"), user, group }, ["00:00:5E:00:53:01"]);
    expect(limited).toContain("dhcp-mac=set:t3os,00:00:5e:00:53:01\ndhcp-ignore=tag:!t3os\n");
    if (Bun.which("dnsmasq")) {
      writeFileSync(join(tmp, "limited.conf"), limited);
      const check = Bun.spawnSync(["dnsmasq", "--test", `--conf-file=${join(tmp, "limited.conf")}`]);
      expect(check.exitCode, check.stderr.toString()).toBe(0);
    }
    rmSync(tmp, { recursive: true, force: true });
  });
  test("reads PXE requests and TFTP files from its log", () => {
    expect(parseDnsmasqLine("Dec 31 18:00:01 dnsmasq-dhcp[812]: 3253 PXE(en0) 52:54:00:12:34:56 proxy")).toEqual({ kind: "pxe", mac: "52:54:00:12:34:56", ip: undefined });
    expect(parseDnsmasqLine("Dec 31 18:00:02 dnsmasq-dhcp[812]: 3253 PXE(en0) 192.0.2.51 52:54:00:12:34:56 bootx64.efi")).toEqual({ kind: "pxe", mac: "52:54:00:12:34:56", ip: "192.0.2.51" });
    expect(parseDnsmasqLine("Dec 31 18:00:03 dnsmasq-tftp[812]: sent /Users/x/.cache/t3os-installer/pxe/tftp/grubx64.efi to 192.0.2.51")).toEqual({ kind: "tftp", file: "grubx64.efi", ip: "192.0.2.51" });
    // real lines from a PC's UEFI firmware: it asks the size, stops, then downloads
    expect(parseDnsmasqLine("Jan  1 17:58:22 dnsmasq-tftp[60456]: error 8 User aborted the transfer received from 192.0.2.53")).toEqual({ kind: "probe", ip: "192.0.2.53" });
    expect(parseDnsmasqLine("Jan  1 17:58:22 dnsmasq-tftp[60456]: failed sending /Users/x/.cache/t3os-installer/pxe/tftp/bootx64.efi to 192.0.2.53")).toMatchObject({ kind: "failed", file: "bootx64.efi", ip: "192.0.2.53" });
    expect(parseDnsmasqLine("Dec 31 18:00:00 dnsmasq[812]: failed to bind DHCP server socket: Address already in use")?.kind).toBe("error");
    expect(parseDnsmasqLine("Dec 31 18:00:00 dnsmasq-dhcp[812]: 3253 vendor class: PXEClient:Arch:00007")).toBeUndefined();
  });
});

describe("the ISO server", () => {
  test("serves the whole ISO or a range to PCs that booted here, and refuses others", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3os-iso-"));
    const iso = join(tmp, "t3os.iso");
    const data = new Uint8Array(3_000_000).map((_, i) => (i * 7) % 251);
    writeFileSync(iso, data);
    let allowed = true;
    const progress: number[] = [];
    const refused: string[] = [];
    const server = await serveIso(iso, {
      host: "127.0.0.1",
      port: 0,
      allow: async () => allowed,
      onProgress: (_ip, sent) => progress.push(sent),
      onRefused: (ip) => refused.push(ip),
    });
    const url = `http://127.0.0.1:${server.port}/t3os.iso`;
    try {
      const whole = new Uint8Array(await (await fetch(url)).arrayBuffer());
      expect(whole.length).toBe(data.length);
      expect(Buffer.compare(whole, data)).toBe(0);
      for (let i = 0; i < 50 && progress.at(-1) !== data.length; i++) await Bun.sleep(10); // "finish" comes a moment later
      expect(progress.at(-1)).toBe(data.length);
      const part = await fetch(url, { headers: { range: "bytes=1000-1999" } });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toBe(`bytes 1000-1999/${data.length}`);
      expect(Buffer.compare(new Uint8Array(await part.arrayBuffer()), data.slice(1000, 2000))).toBe(0);
      expect((await fetch(`http://127.0.0.1:${server.port}/other`)).status).toBe(404);
      expect(await (await fetch(`http://127.0.0.1:${server.port}/t3os-installer`)).text()).toBe(server.token);
      allowed = false;
      expect((await fetch(url)).status).toBe(403);
      expect(refused.length).toBe(1);
    } finally {
      server.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("takes the install steps of PCs that booted here, as plain words", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3os-iso-"));
    writeFileSync(join(tmp, "t3os.iso"), new Uint8Array(10));
    let allowed = true;
    const reports: string[] = [];
    const server = await serveIso(join(tmp, "t3os.iso"), {
      host: "127.0.0.1",
      port: 0,
      allow: async () => allowed,
      onProgress: () => {},
      onRefused: () => {},
      onReport: (_ip, step, words) => reports.push(`${step}|${words}`),
    });
    const post = (step: string, body: string) => fetch(`http://127.0.0.1:${server.port}/t3os-progress?step=${step}`, { method: "POST", body });
    try {
      expect((await post("2", "Copying files: 1.2 of about 5.0 GB")).status).toBe(204);
      await post("failed", "UBUNTU-FAILED: no space\u001b[2J left\n");
      await post("rm -rf", "not a step");
      await post("3", "x".repeat(5000));
      allowed = false;
      await post("4", "from a PC that did not boot here");
      expect(reports).toEqual(["2|Copying files: 1.2 of about 5.0 GB", "failed|UBUNTU-FAILED: no space[2J left", `3|${"x".repeat(160)}`]);
    } finally {
      server.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("a report becomes a row, and asks the user when the PC waits for them", () => {
    expect(reportLine("2", "Install Ubuntu on /dev/nvme1n1 (931.5G)")).toEqual({ state: "installing", step: "2 of 4 · Install Ubuntu on /dev/nvme1n1 (931.5G)" });
    expect(reportLine("4", "Installed, it restarts now").step).toContain("restarts into t3os");
    expect(reportLine("choose", "waits").need).toContain("choose the disk");
    expect(reportLine("failed", "UBUNTU-FAILED: no space")).toMatchObject({ state: "incomplete", step: "the install failed: UBUNTU-FAILED: no space" });
  });

  // The first real network install: the count ran ahead of the PC, serve stopped at 224 MB.
  test("counts the whole ISO only when the last byte went out to a slow PC", async () => {
    if (!Bun.which("curl")) return;
    const tmp = mkdtempSync(join(tmpdir(), "t3os-iso-"));
    const iso = join(tmp, "t3os.iso");
    writeFileSync(iso, new Uint8Array(40_000_000));
    let whole = 0;
    const started = Date.now();
    const server = await serveIso(iso, {
      host: "127.0.0.1",
      port: 0,
      allow: async () => true,
      onProgress: (_ip, sent, total) => {
        if (sent >= total) whole = Date.now() - started;
      },
      onRefused: () => {},
    });
    try {
      // not spawnSync: the server runs in this process and must keep answering
      const curl = Bun.spawn(["curl", "-s", "--limit-rate", "20M", "-o", "/dev/null", "-w", "%{size_download}", `http://127.0.0.1:${server.port}/t3os.iso`]);
      expect(await new Response(curl.stdout).text()).toBe("40000000");
      for (let i = 0; i < 50 && !whole; i++) await Bun.sleep(10);
      expect(whole).toBeGreaterThan(1200); // 40 MB at 20 MB/s: about 2 s, not the moment the disk read it
    } finally {
      server.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// The real thing, with the Ubuntu ISO that an earlier setup downloaded (skipped without it).
const ubuntu = join(homedir(), "t3os", "stick", ".cache", "ubuntu-26.04-live-server-amd64.iso");
describe.skipIf(!existsSync(ubuntu) || !Bun.which("xorriso"))("boot files from a real ISO", () => {
  test("signed shim and netboot grub from the ISO's own packages, kernel, initrd, menu", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3os-boot-"));
    try {
      const boot = await prepareBootFiles(ubuntu, tmp, "http://192.0.2.10:8080/t3os.iso");
      expect(boot.shim).toBe("shimx64.efi.dualsigned");
      for (const name of ["bootx64.efi", "grubx64.efi", "mmx64.efi", "vmlinuz", "initrd", "grub/grub.cfg"]) expect(statSync(join(boot.tftp, name)).size).toBeGreaterThan(0);
      // PE files: "MZ"
      for (const name of ["bootx64.efi", "grubx64.efi"]) expect(new TextDecoder().decode((await Bun.file(join(boot.tftp, name)).bytes()).slice(0, 2))).toBe("MZ");
      expect(await Bun.file(join(boot.tftp, "grub/grub.cfg")).text()).toContain("url=http://192.0.2.10:8080/t3os.iso cloud-config-url=/dev/null initramfs_options=size=90% hostname=t3os-installer ---");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);
});
