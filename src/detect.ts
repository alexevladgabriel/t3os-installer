// Reads this computer, like section 3 of t3os's setup/PLAYBOOK.md, so the bootstrapped flow
// can propose everything and ask only for a name and a yes. Reads, never writes. It never
// opens a private key and never reads the value of a token or password.

import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { capture, which } from "./proc";
import { driveLabel } from "./parse";
import { type Settings, type Source, UPSTREAM, paths } from "./settings";

export interface Drive {
  /** disk11 on macOS, sdb on Linux: what stick/flash.sh takes */
  id: string;
  /** what flash.sh compares before it erases, such as "USB Flash Disk 16.0 GB" */
  label: string;
  bytes: number;
}

export interface Machine {
  os: NodeJS.Platform;
  arch: string;
  user: string;
  timezone?: string;
  git: { name?: string; email?: string; sign: boolean };
  gh?: string;
  tailscale: { installed: boolean; running: boolean };
  /** this computer is on NetBird (it has a NetBird address) */
  netbird: boolean;
  sshPublicKeys: string[];
  wifi: string[];
  drives: Drive[];
  claude: { proxy?: string; proxyIsLocal: boolean; apiKey: boolean };
  codex: { signedIn: boolean; customProvider: boolean };
  t3codeChannel?: "stable" | "nightly";
  sshHosts: string[];
  /** a ~/t3os from the setup prompt, whose 4 GB of downloads can be reused */
  earlierDownloads?: string;
  missingTools: string[];
}

const home = paths.home;

async function git(key: string): Promise<string | undefined> {
  const { code, out } = await capture(["git", "config", "--global", key]);
  return code === 0 && out ? out : undefined;
}

function timezone(): string | undefined {
  try {
    return readlinkSync("/etc/localtime").split("zoneinfo/")[1];
  } catch {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
}

async function wifiNetworks(os: NodeJS.Platform): Promise<string[]> {
  if (os === "darwin") {
    const ports = await capture(["networksetup", "-listallhardwareports"]);
    const device = /Hardware Port: Wi-Fi\nDevice: (\S+)/.exec(ports.out)?.[1];
    if (!device) return [];
    const list = await capture(["networksetup", "-listpreferredwirelessnetworks", device]);
    // Keep the exact bytes: one network had a curly apostrophe. Remove only the tab.
    return list.out.split("\n").slice(1).map((line) => line.replace(/^\t/, "")).filter(Boolean);
  }
  const nmcli = await capture(["nmcli", "-t", "-e", "no", "-f", "NAME,TYPE", "connection", "show"]);
  const names = nmcli.out.split("\n").filter((line) => line.endsWith(":802-11-wireless")).map((line) => line.slice(0, -16));
  const ssids: string[] = [];
  for (const name of names) {
    const ssid = await capture(["nmcli", "-e", "no", "-g", "802-11-wireless.ssid", "connection", "show", name]);
    if (ssid.out) ssids.push(ssid.out);
  }
  return ssids;
}

/** USB drives that stick/flash.sh accepts, with the words it checks. */
export async function usbDrives(os: NodeJS.Platform = process.platform): Promise<Drive[]> {
  const drives: Drive[] = [];
  if (os === "darwin") {
    const list = await capture(["diskutil", "list", "external", "physical"]);
    for (const id of list.out.match(/^\/dev\/(disk\d+)/gm)?.map((line) => line.slice(5)) ?? []) {
      const info = (await capture(["diskutil", "info", id])).out;
      if (!/Protocol:\s+USB/.test(info) || !/Device Location:\s+External/.test(info)) continue;
      drives.push({ id, label: driveLabel(info), bytes: Number(/Disk Size:.*\((\d+) Bytes\)/.exec(info)?.[1] ?? 0) });
    }
  } else if (os === "linux") {
    const list = await capture(["lsblk", "-J", "-b", "-d", "-o", "NAME,TRAN,TYPE,SIZE"]);
    try {
      for (const disk of JSON.parse(list.out).blockdevices as { name: string; tran: string; type: string; size: number }[]) {
        if (disk.tran !== "usb" || disk.type !== "disk") continue;
        const words = await capture(["lsblk", "-dno", "MODEL,SIZE", `/dev/${disk.name}`]);
        drives.push({ id: disk.name, label: words.out.split(/\s+/).filter(Boolean).join(" "), bytes: Number(disk.size) });
      }
    } catch {
      // no lsblk JSON: no drives
    }
  }
  return drives;
}

function claude(): Machine["claude"] {
  let settingsEnv: Record<string, string> = {};
  try {
    settingsEnv = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")).env ?? {};
  } catch {
    // no settings
  }
  const proxy = process.env.ANTHROPIC_BASE_URL ?? settingsEnv.ANTHROPIC_BASE_URL;
  return {
    proxy,
    proxyIsLocal: !!proxy && /\/\/(127\.|localhost|\[::1\])/.test(proxy),
    apiKey: !!(process.env.ANTHROPIC_API_KEY ?? settingsEnv.ANTHROPIC_API_KEY),
  };
}

function codex(): Machine["codex"] {
  let config = "";
  try {
    config = readFileSync(join(home, ".codex", "config.toml"), "utf8");
  } catch {
    // no config
  }
  return {
    signedIn: existsSync(join(home, ".codex", "auth.json")),
    customProvider: /^\s*(model_provider\s*=|\[model_providers\.)/m.test(config),
  };
}

function t3codeChannel(os: NodeJS.Platform): Machine["t3codeChannel"] {
  if (os !== "darwin") return undefined;
  try {
    const apps = readdirSync("/Applications").filter((name) => name.startsWith("T3 Code"));
    if (apps.some((name) => /nightly/i.test(name))) return "nightly";
    return apps.length ? "stable" : undefined;
  } catch {
    return undefined;
  }
}

function sshHosts(): string[] {
  try {
    return readFileSync(join(home, ".ssh", "config"), "utf8")
      .split("\n")
      .flatMap((line) => /^\s*Host\s+(.+)/i.exec(line)?.[1]?.split(/\s+/) ?? [])
      .filter((name) => !name.includes("*"));
  } catch {
    return [];
  }
}

function publicKeys(): string[] {
  try {
    return readdirSync(join(home, ".ssh"))
      .filter((name) => name.endsWith(".pub"))
      .map((name) => join(home, ".ssh", name));
  } catch {
    return [];
  }
}

export async function detect(): Promise<Machine> {
  const os = process.platform;
  const tailscaleBin =
    (await which("tailscale")) ??
    (existsSync("/Applications/Tailscale.app/Contents/MacOS/Tailscale") ? "/Applications/Tailscale.app/Contents/MacOS/Tailscale" : undefined);
  const [name, email, sign, gh, tailscale, wifi, drives, netbirdStatus] = await Promise.all([
    git("user.name"),
    git("user.email"),
    git("commit.gpgsign"),
    capture(["gh", "api", "user", "--jq", ".login"]),
    tailscaleBin ? capture([tailscaleBin, "status", "--json"]) : Promise.resolve({ code: 1, out: "", err: "" }),
    wifiNetworks(os),
    usbDrives(os),
    Bun.which("netbird") ? capture(["netbird", "status", "--json"]) : Promise.resolve({ code: 1, out: "", err: "" }),
  ]);
  let netbird = false;
  try {
    netbird = !!JSON.parse(netbirdStatus.out).netbirdIp;
  } catch {
    // not on NetBird
  }
  let running = false;
  try {
    running = JSON.parse(tailscale.out).BackendState === "Running";
  } catch {
    // not running
  }
  const tools = ["bash", "curl", "git", "tar", "xorriso", "ssh", "ssh-keygen"];
  const missingTools = (await Promise.all(tools.map(async (tool) => ((await which(tool)) ? undefined : tool)))).filter(
    (tool): tool is string => !!tool,
  );
  const earlier = join(home, "t3os", "stick", ".cache");
  return {
    os,
    arch: process.arch,
    user: process.env.USER ?? (await capture(["whoami"])).out,
    timezone: timezone(),
    git: { name, email, sign: sign === "true" },
    gh: gh.code === 0 && gh.out ? gh.out : undefined,
    tailscale: { installed: !!tailscaleBin, running },
    netbird,
    sshPublicKeys: publicKeys(),
    wifi,
    drives,
    claude: claude(),
    codex: codex(),
    t3codeChannel: t3codeChannel(os),
    sshHosts: sshHosts(),
    earlierDownloads: existsSync(join(earlier, "ubuntu-26.04-live-server-amd64.iso")) ? earlier : undefined,
    missingTools,
  };
}

/** A name that is not in use yet: t3os-1, t3os-2, ... */
export function suggestName(taken: string[]): string {
  for (let n = 1; ; n++) if (!taken.includes(`t3os-${n}`)) return `t3os-${n}`;
}

/** The dedicated login key for t3os PCs. It has no passphrase, so wait.sh can log in alone. */
export const T3OS_KEY = join(home, ".ssh", "t3os");

/** Everything the bootstrapped flow proposes. Only the name and the drive stay open. */
export function proposeSettings(machine: Machine, source: Source = UPSTREAM): Settings {
  return {
    source,
    hostname: suggestName(machine.sshHosts),
    user: machine.user.toLowerCase(),
    fullName: machine.git.name,
    timezone: machine.timezone ?? "UTC",
    sshKeysFile: join(paths.t3osHome, "authorized_keys"),
    sshIdentity: T3OS_KEY,
    t3codeChannel: machine.t3codeChannel ?? "stable",
    installPing: !process.env.DO_NOT_TRACK,
    layer: "auto",
  };
}
