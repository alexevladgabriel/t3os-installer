// Network installs (PXE): PCs boot the t3os installer from this computer, without a USB drive.
//
//   PC firmware --PXE--> dnsmasq (proxy DHCP + TFTP): bootx64.efi (Ubuntu's signed shim)
//     -> grubx64.efi (Ubuntu's signed netboot grub) -> grub/grub.cfg -> vmlinuz + initrd
//     -> the kernel downloads t3os.iso over HTTP from here (casper's url=), and the normal
//        t3os install runs: the disk menu, Ubuntu, first boot.
//
// The router keeps handing out addresses: dnsmasq only answers PXE requests (proxy DHCP).
// The ISO holds the SSH host key, the Wi-Fi password and the Tailscale/NetBird keys, so the
// HTTP server gives it only to PCs whose network card just booted from this server (by MAC,
// from dnsmasq's log and this computer's ARP table), unless `open` is set. The TFTP files
// (shim, grub, kernel, initrd, menu) hold no secrets.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { appendFileSync, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InstallerError, type Reporter } from "./events";
import { screenInitrd } from "./netscreen";
import { capture } from "./proc";
import { paths } from "./settings";

export interface Network {
  iface: string;
  ip: string;
  netmask: string;
  /** the network address, such as 192.168.1.0 */
  network: string;
}

export function networkAddress(ip: string, netmask: string): string {
  const a = ip.split(".").map(Number);
  const m = netmask.split(".").map(Number);
  return a.map((part, i) => part & (m[i] ?? 0)).join(".");
}

export function maskFromPrefix(prefix: number): string {
  const bits = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return [24, 16, 8, 0].map((shift) => (bits >>> shift) & 255).join(".");
}

/** The interface of the default route, with its IPv4 address and netmask. */
export async function network(iface?: string): Promise<Network> {
  if (process.platform === "darwin") {
    const dev = iface ?? /interface: (\S+)/.exec((await capture(["route", "-n", "get", "default"])).out)?.[1];
    if (!dev) throw new InstallerError("NO-NETWORK", "this computer has no default route", "connect it to the network of the PCs, with a cable");
    const ip = (await capture(["ipconfig", "getifaddr", dev])).out;
    const netmask = (await capture(["ipconfig", "getoption", dev, "subnet_mask"])).out;
    if (!ip || !netmask) throw new InstallerError("NO-NETWORK", `${dev} has no IPv4 address`);
    return { iface: dev, ip, netmask, network: networkAddress(ip, netmask) };
  }
  const dev = iface ?? /\bdev (\S+)/.exec((await capture(["ip", "-4", "route", "show", "default"])).out)?.[1];
  if (!dev) throw new InstallerError("NO-NETWORK", "this computer has no default route", "connect it to the network of the PCs, with a cable");
  const cidr = /inet (\d+\.\d+\.\d+\.\d+)\/(\d+)/.exec((await capture(["ip", "-4", "-o", "addr", "show", "dev", dev])).out);
  if (!cidr) throw new InstallerError("NO-NETWORK", `${dev} has no IPv4 address`);
  const netmask = maskFromPrefix(Number(cidr[2]));
  return { iface: dev, ip: cidr[1]!, netmask, network: networkAddress(cidr[1]!, netmask) };
}

/** "a:b:c:0:1:ff" (macOS's arp) or "0A:0B:..." -> "0a:0b:0c:00:01:ff" */
export function normalMac(mac: string): string {
  return mac
    .toLowerCase()
    .split(/[:-]/)
    .map((part) => part.padStart(2, "0"))
    .join(":");
}

/** The MAC of an address on this network, from the ARP table. */
export async function macOf(ip: string): Promise<string | undefined> {
  const out = process.platform === "darwin" ? (await capture(["arp", "-n", ip])).out : (await capture(["ip", "neigh", "show", ip])).out;
  const mac = /(?:\bat|lladdr) ([0-9a-f]{1,2}(?::[0-9a-f]{1,2}){5})/i.exec(out)?.[1];
  return mac ? normalMac(mac) : undefined;
}

// ---------------------------------------------------------------------------------------------
// Boot files

async function isoFiles(iso: string, pattern: string): Promise<string[]> {
  const out = await capture(["xorriso", "-indev", iso, "-find", "/pool", "-name", pattern, "--"]);
  return out.out.split("\n").flatMap((line) => /^'(.+)'$/.exec(line.trim())?.[1] ?? []);
}

async function extractFromIso(iso: string, path: string, to: string): Promise<void> {
  const out = await capture(["xorriso", "-osirrox", "on", "-indev", iso, "-extract", path, to]);
  if (out.code !== 0 || !existsSync(to)) throw new InstallerError("BAD-ISO", `cannot take ${path} from ${iso}: ${out.err.split("\n").pop()}`);
}

/** Unpacks the files of a .deb into `to`: dpkg-deb on Ubuntu, else ar and tar (xz or zstd). */
async function extractDeb(deb: string, to: string): Promise<void> {
  mkdirSync(to, { recursive: true });
  if (Bun.which("dpkg-deb") && (await capture(["dpkg-deb", "-x", deb, to])).code === 0) return;
  const work = mkdtempSync(join(to, ".deb-"));
  try {
    const ar = await capture(["ar", "x", deb], { cwd: work });
    const data = readdirSync(work).find((name) => name.startsWith("data.tar"));
    if (ar.code !== 0 || !data) throw new InstallerError("BAD-DEB", `cannot unpack ${deb}: ${ar.err}`);
    let tarball = join(work, data);
    if (data.endsWith(".zst")) {
      const z = await capture(["zstd", "-q", "-d", tarball, "-o", join(work, "data.tar")]);
      if (z.code !== 0) throw new InstallerError("BAD-DEB", `cannot unpack ${deb}: zstd: ${z.err || "not installed"}`, "install zstd");
      tarball = join(work, "data.tar");
    }
    const tar = await capture(["tar", "-xf", tarball, "-C", to]);
    if (tar.code !== 0) throw new InstallerError("BAD-DEB", `cannot unpack ${deb}: ${tar.err}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The arguments of the first entry of the ISO's own boot menu, after the kernel. */
export function bootArgs(grubCfg: string): string {
  const args = /^\s*linux\s+\/casper\/vmlinuz\s+(.*)$/m.exec(grubCfg)?.[1]?.trim();
  if (!args) throw new InstallerError("BAD-ISO", "the ISO's boot menu has no kernel line");
  return args;
}

/**
 * The netboot menu: the ISO's own first entry (autoinstall t3os.auto ...), plus the network:
 * ip=dhcp, url= for casper to download the ISO, and cloud-config-url=/dev/null so that
 * cloud-init does not download the whole ISO a second time. casper saves the ISO in the
 * initramfs, a RAM disk of half the memory by default: on 8 GB, the 4 GB ISO does not fit.
 * initramfs_options (Linux 6.18 and later) lets it use 90%.
 */
export function grubConfig(isoArgs: string, isoUrl: string, screen = false): string {
  // hostname=: casper names the live system t3os-installer (its login screen), not ubuntu-server.
  const net = `ip=dhcp url=${isoUrl} cloud-config-url=/dev/null initramfs_options=size=90% hostname=t3os-installer`;
  // Before "---": what comes after it is for the installed system, not the installer.
  const at = isoArgs.search(/(^|\s)---(\s|$)/);
  const args = at < 0 ? `${isoArgs} ${net}` : `${isoArgs.slice(0, at).trim()} ${net} ${isoArgs.slice(at).trim()}`.trim();
  const server = new URL(isoUrl).hostname;
  // grub prints these while it loads the kernel and the initrd over TFTP (100 MB, slow).
  // t3os.cpio: the download screen (netscreen.ts), loaded after Ubuntu's initrd.
  return `# t3os network install, made by t3os-installer. The arguments come from the ISO's own menu.
set default=0
set timeout=5
menuentry "Install t3os over the network, asks before erasing a disk" {
    echo "t3os: loading the start files from ${server} (about 100 MB, up to a minute)..."
    linux /vmlinuz ${args}
    initrd /initrd${screen ? " /t3os.cpio" : ""}
    echo "t3os: starting. The next screen shows the download of the installer."
}
`;
}

export interface BootFiles {
  tftp: string;
  shim: string;
}

/** Fills the TFTP folder from the ISO: signed shim and netboot grub, kernel, initrd, menu. */
export async function prepareBootFiles(iso: string, dir: string, isoUrl: string): Promise<BootFiles> {
  const tftp = join(dir, "tftp");
  const debs = join(dir, "debs");
  for (const folder of [tftp, debs]) rmSync(folder, { recursive: true, force: true });
  mkdirSync(join(tftp, "grub"), { recursive: true });
  const [shimDeb] = await isoFiles(iso, "shim-signed_*.deb");
  const [grubDeb] = await isoFiles(iso, "grub-efi-amd64-signed_*.deb");
  if (!shimDeb || !grubDeb) throw new InstallerError("BAD-ISO", "the ISO has no signed shim or grub package", "build the ISO again with t3os-installer build");
  await extractFromIso(iso, shimDeb, join(dir, "shim.deb"));
  await extractFromIso(iso, grubDeb, join(dir, "grub.deb"));
  await extractDeb(join(dir, "shim.deb"), debs);
  await extractDeb(join(dir, "grub.deb"), debs);
  // dualsigned: signed with Microsoft's 2011 and 2023 keys, so it boots on old and new firmware.
  const shim = ["shimx64.efi.dualsigned", "shimx64.efi.signed.latest", "shimx64.efi.signed"].find((name) => existsSync(join(debs, "usr/lib/shim", name)));
  const grub = join(debs, "usr/lib/grub/x86_64-efi-signed/grubnetx64.efi.signed");
  if (!shim || !existsSync(grub)) throw new InstallerError("BAD-ISO", "the shim or grub package has no signed netboot file");
  copyFileSync(join(debs, "usr/lib/shim", shim), join(tftp, "bootx64.efi"));
  copyFileSync(grub, join(tftp, "grubx64.efi"));
  if (existsSync(join(debs, "usr/lib/shim/mmx64.efi"))) copyFileSync(join(debs, "usr/lib/shim/mmx64.efi"), join(tftp, "mmx64.efi"));
  await extractFromIso(iso, "/casper/vmlinuz", join(tftp, "vmlinuz"));
  await extractFromIso(iso, "/casper/initrd", join(tftp, "initrd"));
  await extractFromIso(iso, "/boot/grub/grub.cfg", join(dir, "iso-grub.cfg"));
  const screen = screenInitrd(new Uint8Array(await Bun.file(join(tftp, "initrd")).arrayBuffer()), statSync(iso).size, new URL(isoUrl).hostname);
  if (screen) writeFileSync(join(tftp, "t3os.cpio"), screen);
  writeFileSync(join(tftp, "grub", "grub.cfg"), grubConfig(bootArgs(await Bun.file(join(dir, "iso-grub.cfg")).text()), isoUrl, !!screen));
  rmSync(debs, { recursive: true, force: true });
  for (const name of ["shim.deb", "grub.deb"]) rmSync(join(dir, name), { force: true });
  return { tftp, shim };
}

// ---------------------------------------------------------------------------------------------
// dnsmasq

export interface DnsmasqFiles {
  tftp: string;
  /** one line per PC that has the installer: dnsmasq ignores it, so it boots from its disk */
  served: string;
  log: string;
  pidFile: string;
  /** dnsmasq starts as root and then runs as this user, so it can read the files here */
  user: string;
  group: string;
}

/** Proxy DHCP and TFTP only: no DNS, and the router keeps handing out addresses. */
export function dnsmasqConfig(net: Network, files: DnsmasqFiles, only: string[] = []): string {
  const limit = only.length
    ? `# Only these PCs get an answer; every other PC on the network boots as it always does.
${only.map((mac) => `dhcp-mac=set:t3os,${normalMac(mac)}`).join("\n")}
dhcp-ignore=tag:!t3os
`
    : "";
  return `# t3os network install, made by t3os-installer. Proxy DHCP: the router keeps giving out
# addresses; this only tells PCs that network-boot where the t3os installer is.
port=0
user=${files.user}
group=${files.group}
interface=${net.iface}
bind-interfaces
dhcp-range=${net.network},proxy,${net.netmask}
log-dhcp
log-facility=${files.log}
pid-file=${files.pidFile}
pxe-service=x86-64_EFI,"Install t3os",bootx64.efi
pxe-service=BC_EFI,"Install t3os",bootx64.efi
enable-tftp
tftp-root=${files.tftp}
# PCs that have the installer: ignored, so that after the install they start from their disk.
# A file, not dhcp-hostsdir: macOS's dnsmasq has no hostsdir. It rereads the file on SIGHUP.
dhcp-hostsfile=${files.served}
${limit}`;
}

export type DnsmasqLine =
  | { kind: "pxe"; mac: string; ip?: string }
  | { kind: "tftp"; file: string; ip: string }
  /** UEFI firmware asks for a file's size, then stops the transfer and asks again: not a problem */
  | { kind: "probe"; ip: string }
  | { kind: "failed"; file: string; ip: string; text: string }
  | { kind: "error"; text: string };

/** The rule that makes dnsmasq ignore a PC that has the installer, and its file name. */
export function servedRule(mac: string): { file: string; line: string } {
  const normal = normalMac(mac);
  return { file: normal.replaceAll(":", "-"), line: `${normal},ignore\n` };
}

/** What dnsmasq's log says about a PC: a PXE request (with its MAC) or a file it got. */
export function parseDnsmasqLine(line: string): DnsmasqLine | undefined {
  const pxe = /PXE\([^)]*\)\s+(?:(\d+\.\d+\.\d+\.\d+)\s+)?([0-9a-f]{2}(?::[0-9a-f]{2}){5})/i.exec(line);
  if (pxe) return { kind: "pxe", mac: normalMac(pxe[2]!), ip: pxe[1] };
  const sent = /\bsent (\S+) to (\d+\.\d+\.\d+\.\d+)/.exec(line);
  if (sent) return { kind: "tftp", file: sent[1]!.split("/").pop()!, ip: sent[2]! };
  const probe = /\berror 8 User aborted the transfer received from (\d+\.\d+\.\d+\.\d+)/.exec(line);
  if (probe) return { kind: "probe", ip: probe[1]! };
  const failed = /\bfailed sending (\S+) to (\d+\.\d+\.\d+\.\d+)/.exec(line);
  if (failed) return { kind: "failed", file: failed[1]!.split("/").pop()!, ip: failed[2]!, text: line.trim() };
  if (/dnsmasq/i.test(line) && /failed|cannot|error|permission denied|address already in use/i.test(line)) return { kind: "error", text: line.trim() };
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// HTTP

/** What a PC says, for a terminal: no control characters, one short line. */
export function plainWords(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, 160);
}

export interface IsoServer {
  url: string;
  port: number;
  /** answers at /t3os-installer, so serve can tell that it is this server that answers */
  token: string;
  stop(): void;
}

/**
 * Serves the ISO at /t3os.iso. allow(ip) decides who may have it. onProgress reports the bytes
 * that went out to each address, and onRefused each address that was refused.
 *
 * node:http with a piped file, not Bun.serve with a ReadableStream: Bun pulls the whole stream
 * into memory as fast as the disk reads (4 GB in a minute), so the count ran far ahead of the
 * PC and serve stopped while the PC was at 224 MB. pipe() waits for the socket, and only
 * "finish" (the last byte went out) counts as the whole ISO.
 */
export async function serveIso(
  iso: string,
  options: {
    host: string;
    port: number;
    allow: (ip: string) => Promise<boolean>;
    onProgress: (ip: string, sent: number, total: number) => void;
    onRefused: (ip: string) => void;
    /** a PC that installs says how far it is (the fork's screen.sh): 1-4, choose, stop, failed */
    onReport?: (ip: string, step: string, words: string) => void;
  },
): Promise<IsoServer> {
  const size = statSync(iso).size;
  const token = crypto.randomUUID();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://t3os");
    if (url.pathname === "/t3os-installer") return response.end(token);
    if (url.pathname === "/t3os-progress" && request.method === "POST") {
      const ip = (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
      const step = url.searchParams.get("step") ?? "";
      let body = "";
      request.setEncoding("utf8");
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 1000) break; // a few words, never more
      }
      if (/^([1-4]|choose|stop|failed)$/.test(step) && (await options.allow(ip))) options.onReport?.(ip, step, plainWords(body));
      response.writeHead(204);
      return response.end();
    }
    if (url.pathname !== "/t3os.iso") {
      response.writeHead(404);
      return response.end("not found\n");
    }
    const ip = (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    if (!(await options.allow(ip))) {
      options.onRefused(ip);
      response.writeHead(403);
      return response.end("this PC did not boot from this server\n");
    }
    if (request.method === "HEAD") {
      response.writeHead(200, { "content-length": String(size), "accept-ranges": "bytes" });
      return response.end();
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
    const start = range ? Number(range[1]) : 0;
    const end = range && range[2] ? Math.min(Number(range[2]) + 1, size) : size;
    if (start >= size || start >= end) {
      response.writeHead(416, { "content-range": `bytes */${size}` });
      return response.end();
    }
    const headers: Record<string, string> = { "content-type": "application/octet-stream", "content-length": String(end - start), "accept-ranges": "bytes" };
    if (range) headers["content-range"] = `bytes ${start}-${end - 1}/${size}`;
    response.writeHead(range ? 206 : 200, headers);
    let sent = start;
    let last = 0;
    const file = createReadStream(iso, { start, end: end - 1, highWaterMark: 1 << 20 });
    file.on("data", (chunk) => {
      sent += chunk.length;
      // never the whole size here: that is only for "finish", when it really went out
      if (sent - last > size / 200) {
        last = sent;
        options.onProgress(ip, Math.min(sent, size - 1), size);
      }
    });
    response.on("finish", () => options.onProgress(ip, end, size));
    response.on("close", () => file.destroy());
    file.on("error", () => response.destroy());
    file.pipe(response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "0.0.0.0", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://${options.host}:${port}/t3os.iso`,
    port,
    token,
    // stops taking new PCs; a download that is still going ends by itself
    stop: () => {
      server.close();
      server.closeIdleConnections();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The whole server

export interface ServeOptions {
  iso: string;
  count: number;
  port: number;
  iface?: string;
  /** serve the ISO to anyone on the network, not only to PCs that booted from here */
  open: boolean;
  /** answer only these PCs (MAC addresses); empty: any PC that network-boots */
  only?: string[];
  /** run dnsmasq here (sudo asks for the password), or have the user start it in a terminal */
  inline: boolean;
  openTerminal?: boolean;
}

/** Serves until `count` PCs have the whole installer, then stops dnsmasq and the HTTP server. */
export interface Served {
  /** the PCs that have the whole installer */
  pcs: string[];
  /** the HTTP server stays up for the PCs' reports while they install; this ends it */
  stop(): void;
}

/** What a report from a PC means for its row, and whether the user has to do something. */
export function reportLine(step: string, words: string): { state: "installing" | "incomplete"; step: string; need?: string } {
  if (/^[1-4]$/.test(step)) return { state: "installing", step: step === "4" ? `4 of 4 · ${words || "installed"}; it restarts into t3os` : `${step} of 4 · ${words}` };
  if (step === "choose") return { state: "installing", step: "waits for you: choose the disk on the PC's screen", need: "The PC waits for you: choose the disk for t3os on its screen." };
  return { state: "incomplete", step: `${step === "failed" ? "the install failed" : "stopped"}: ${words}`, need: `The PC ${step === "failed" ? "says the install failed" : "stopped and says what to do"} on its screen: ${words}` };
}

export async function serve(reporter: Reporter, options: ServeOptions): Promise<Served> {
  if (!Bun.which("dnsmasq"))
    throw new InstallerError("NO-DNSMASQ", "dnsmasq is not installed", process.platform === "darwin" ? "brew install dnsmasq" : "sudo apt install dnsmasq");
  if (!existsSync(options.iso)) throw new InstallerError("NO-BUILD", "nothing to serve", "run the build first");
  const net = await network(options.iface);
  const dir = join(paths.cache, "pxe");
  mkdirSync(dir, { recursive: true });
  reporter.emit({ type: "step", step: "serve", state: "start", message: `preparing the network boot files on ${net.iface} (${net.ip})` });
  const boot = await prepareBootFiles(options.iso, dir, `http://${net.ip}:${options.port}/t3os.iso`);
  rmSync(join(dir, "served"), { recursive: true, force: true }); // the old folder, from hostsdir
  const served = join(dir, "served.hosts");
  writeFileSync(served, "");
  const files: DnsmasqFiles = {
    tftp: boot.tftp,
    served,
    log: join(dir, "dnsmasq.log"),
    pidFile: join(dir, "dnsmasq.pid"),
    user: (await capture(["id", "-un"])).out,
    group: (await capture(["id", "-gn"])).out,
  };
  const conf = join(dir, "dnsmasq.conf");
  writeFileSync(files.log, "");
  const only = (options.only ?? []).map(normalMac);
  writeFileSync(conf, dnsmasqConfig(net, files, only));
  const test = await capture(["dnsmasq", "--test", `--conf-file=${conf}`]);
  if (test.code !== 0) throw new InstallerError("BAD-DNSMASQ", `dnsmasq refuses its settings: ${test.err || test.out}`);
  if (only.length) reporter.emit({ type: "info", step: "serve", message: `answers only ${only.join(", ")}; other PCs on the network are left alone` });
  reporter.emit({ type: "info", step: "serve", message: `boot files: Ubuntu's signed ${boot.shim} and netboot grub, and the kernel of the ISO` });

  const booted = new Set<string>(); // MACs that asked for a network boot here
  const macByIp = new Map<string, string>();
  const probed = new Set<string>(); // PCs whose firmware stopped a transfer after asking its size
  const done = new Set<string>();
  const start = Date.now();
  const minutes = () => Math.floor((Date.now() - start) / 60_000);
  const say = (ip: string, state: "booted" | "downloading" | "installing" | "incomplete", step: string) =>
    reporter.emit({ type: "pc", pc: macByIp.get(ip) ?? ip, address: ip, state, step, minutes: minutes() });

  const server = await serveIso(options.iso, {
    host: net.ip,
    port: options.port,
    allow: async (ip) => {
      if (options.open) return true;
      const mac = macByIp.get(ip) ?? (await macOf(ip));
      if (mac) macByIp.set(ip, mac);
      return !!mac && booted.has(mac);
    },
    onProgress: (ip, sent, total) => {
      if (done.has(ip)) return;
      if (sent >= total) {
        done.add(ip);
        say(ip, "installing", "has the whole installer; the t3os installer starts (about a minute)");
        void ignoreFromNowOn(ip);
      } else say(ip, "downloading", `downloading the installer: ${Math.floor((sent / total) * 100)}% of ${(total / 1e9).toFixed(1)} GB`);
    },
    onRefused: (ip) => reporter.emit({ type: "warn", step: "serve", message: `refused the installer to ${ip}: it did not boot from this server` }),
    onReport: (ip, step, words) => {
      const line = reportLine(step, words);
      say(ip, line.state, line.step);
      if (line.need) reporter.emit({ type: "need", need: "physical", message: line.need });
    },
  });
  // Another program can hold the same port on one address (an SSH tunnel on 127.0.0.1, say),
  // and then some PCs reach it instead. Ask our own address on the network who answers.
  const answer = await fetch(`http://${net.ip}:${server.port}/t3os-installer`, { signal: AbortSignal.timeout(5000) }).then((r) => r.text()).catch(() => "");
  if (answer !== server.token) {
    server.stop();
    throw new InstallerError("PORT-IN-USE", `another program answers on ${net.ip}:${server.port}`, "pick another port with --port");
  }

  // A PC that has the installer must start from its disk after the install, also while the
  // server still runs for other PCs: dnsmasq ignores it from now on. dnsmasq rereads the file
  // on a SIGHUP (only when dnsmasq runs here, with sudo still unlocked).
  async function ignoreFromNowOn(ip: string) {
    const mac = macByIp.get(ip) ?? (await macOf(ip));
    if (!mac) return;
    appendFileSync(served, servedRule(mac).line);
    if (dnsmasq && existsSync(files.pidFile)) {
      const pid = (await Bun.file(files.pidFile).text()).trim();
      if (/^\d+$/.test(pid)) await capture(["sudo", "-n", "kill", "-HUP", pid]);
    }
  }

  // dnsmasq starts as root. People: here, after sudo asks for the password. Agents: in a terminal.
  const command = ["sudo", "dnsmasq", "--keep-in-foreground", `--conf-file=${conf}`];
  let dnsmasq: Bun.Subprocess<"ignore", "ignore", "pipe"> | undefined;
  if (options.inline) {
    const ok = Bun.spawnSync(["sudo", "-v"], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    if (ok.exitCode !== 0) {
      server.stop();
      throw new InstallerError("NO-SUDO", "dnsmasq needs sudo: the password was not accepted");
    }
    dnsmasq = Bun.spawn(["sudo", "-n", ...command.slice(1)], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  } else {
    reporter.emit({
      type: "need",
      need: "terminal",
      message: "Start the boot server in Terminal. It asks for the password of this computer. Leave it running until this says that all PCs have the installer.",
      command: command.join(" "),
    });
    if (options.openTerminal && process.platform === "darwin")
      await capture(["osascript", "-e", `tell application "Terminal" to do script "${command.join(" ").replaceAll('"', '\\"')}"`, "-e", 'tell application "Terminal" to activate']);
  }
  reporter.emit({ type: "step", step: "serve", state: "done", message: `serving the installer on ${net.iface} (${net.ip}), for ${options.count} PCs` });
  reporter.emit({
    type: "need",
    need: "physical",
    message: [
      `On each of the ${options.count} PCs:`,
      "1. Connect it to this network with a cable.",
      '2. Turn it on and open its boot menu (often F12, F11, F8 or Esc). Pick the network: "PXE", "IPv4" or "Network". If it is not there, turn on network boot in the firmware setup.',
      '3. It shows "Install t3os over the network", downloads the installer, and installs as from a USB drive: the disk menu, then Ubuntu.',
    ].join("\n"),
  });

  // Follow dnsmasq's log until enough PCs have the whole ISO.
  let read = 0;
  let allHaveIt = false;
  try {
    while (done.size < options.count) {
      if (dnsmasq && dnsmasq.exitCode !== null) {
        const err = await new Response(dnsmasq.stderr).text();
        throw new InstallerError("DNSMASQ-STOPPED", `dnsmasq stopped: ${err.trim() || `exit ${dnsmasq.exitCode}`}`, `another DHCP or TFTP server on this computer? See ${files.log}`);
      }
      const text = await Bun.file(files.log).text();
      for (const line of text.slice(read).split("\n").filter(Boolean)) {
        const parsed = parseDnsmasqLine(line);
        if (!parsed) continue;
        if (parsed.kind === "pxe") {
          if (only.length && !only.includes(parsed.mac)) continue; // dnsmasq ignored it
          if (!booted.has(parsed.mac)) reporter.emit({ type: "pc", pc: parsed.mac, address: parsed.ip ?? "?", state: "booted", step: "asked for a network boot", minutes: minutes() });
          booted.add(parsed.mac);
          if (parsed.ip) macByIp.set(parsed.ip, parsed.mac);
        } else if (parsed.kind === "tftp") {
          // the first request has no address in the log: find the MAC, so it stays one row
          if (!macByIp.has(parsed.ip)) {
            const mac = await macOf(parsed.ip);
            if (mac) macByIp.set(parsed.ip, mac);
          }
          say(parsed.ip, "booted", `got ${parsed.file}`);
        } else if (parsed.kind === "probe") probed.add(parsed.ip);
        else if (parsed.kind === "failed") {
          if (!probed.delete(parsed.ip)) reporter.emit({ type: "warn", step: "serve", message: parsed.text });
        } else reporter.emit({ type: "warn", step: "serve", message: parsed.text });
      }
      read = text.length;
      await Bun.sleep(1000);
    }
    allHaveIt = true;
  } finally {
    if (!allHaveIt) server.stop(); // else it stays up for the PCs' reports, until stop()
    if (dnsmasq) dnsmasq.kill();
    else reporter.emit({ type: "need", need: "terminal", message: "Stop the boot server: press Ctrl+C in its Terminal window." });
  }
  return { pcs: [...done], stop: () => server.stop() };
}
