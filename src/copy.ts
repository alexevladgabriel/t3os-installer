// "Copy from another t3os PC": a new PC with the same settings as one that already runs t3os.
// It reads that PC over SSH: /etc/t3os/settings, the time zone, the SSH keys that can log in,
// which t3os it was installed from, its Wi-Fi (as root: agents have sudo there) and whether it
// joined Tailscale or NetBird. Their keys cannot be copied: each PC deletes its key after it
// joined, so a new PC needs a new key.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { T3OS_KEY } from "./detect";
import { InstallerError } from "./events";
import { capture } from "./proc";
import { type Settings, FORK, UPSTREAM, loadState, paths } from "./settings";

export interface CopiedPc {
  host: string;
  hostname: string;
  user: string;
  fullName?: string;
  timezone?: string;
  /** T3OS_HOSTNAME of its stick, or empty when the stick was for several PCs */
  fixedName?: string;
  prefix?: string;
  channel?: Settings["t3codeChannel"];
  installPing: boolean;
  keys: string[];
  version?: string;
  commit?: string;
  tailscale: boolean;
  netbird?: { url?: string };
  wifi?: { ssid: string; password: string };
}

/** The SSH command: one section per fact, so a missing one never moves the others. */
export const READ_PC = `
echo --settings; cat /etc/t3os/settings 2>/dev/null
echo --timezone; timedatectl show -p Timezone --value 2>/dev/null || readlink /etc/localtime
echo --name; getent passwd "$(id -un)" | cut -d: -f5 | cut -d, -f1
echo --hostname; hostname
echo --keys; cat ~/.ssh/authorized_keys 2>/dev/null
echo --history; head -n 1 /var/lib/t3os/history.jsonl 2>/dev/null
echo --tailscale; tailscale ip -4 2>/dev/null | head -n 1
echo --netbird; [ -e /etc/t3os/netbird-management-url ] && { echo yes; cat /etc/t3os/netbird-management-url; }
echo --wifi; sudo -n cat /etc/t3os/wifi.yaml 2>/dev/null
echo --end`;

function sections(text: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let current = "";
  for (const line of text.replace(/\r/g, "").split("\n")) {
    const head = /^--(\w+)$/.exec(line.trim());
    if (head) current = head[1]!;
    else if (current) (out[current] ??= []).push(line);
  }
  return out;
}

/** The first network of /etc/t3os/wifi.yaml, as build.sh writes it: "name": then password: "...". */
export function parseWifi(lines: string[]): { ssid: string; password: string } | undefined {
  for (let i = 0; i < lines.length - 1; i++) {
    const name = /^\s+(".*"):\s*$/.exec(lines[i]!);
    const pass = /^\s+password:\s*(".*")\s*$/.exec(lines[i + 1]!);
    if (name && pass) {
      try {
        return { ssid: JSON.parse(name[1]!), password: JSON.parse(pass[1]!) };
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function parsePc(host: string, text: string): CopiedPc {
  const s = sections(text);
  const settings: Record<string, string> = {};
  for (const line of s.settings ?? []) {
    const match = /^(\w+)=(.*)$/.exec(line.trim());
    if (match) settings[match[1]!] = match[2]!;
  }
  const one = (key: string) => (s[key] ?? []).map((line) => line.trim()).find(Boolean);
  const hostname = one("hostname");
  if (!settings.T3OS_USER || !hostname) throw new InstallerError("NOT-T3OS", `${host} does not look like a t3os PC (no /etc/t3os/settings)`);
  let history: { version?: string | null; commit?: string | null } = {};
  try {
    history = JSON.parse(one("history") ?? "{}");
  } catch {
    history = {};
  }
  const channel = settings.T3CODE_CHANNEL;
  const netbird = s.netbird?.[0]?.trim() === "yes" ? { url: s.netbird[1]?.trim() || undefined } : undefined;
  return {
    host,
    hostname,
    user: settings.T3OS_USER,
    fullName: one("name") || undefined,
    timezone: one("timezone")?.replace(/^.*zoneinfo\//, ""),
    fixedName: settings.T3OS_HOSTNAME || undefined,
    prefix: settings.T3OS_HOSTNAME_PREFIX || undefined,
    channel: channel === "stable" || channel === "nightly" || channel === "preview" ? channel : undefined,
    installPing: settings.T3OS_INSTALL_PING !== "0",
    keys: (s.keys ?? []).map((line) => line.trim()).filter((line) => /^(ssh-|ecdsa-|sk-)/.test(line)),
    version: history.version ?? undefined,
    commit: history.commit ?? undefined,
    tailscale: !!one("tailscale"),
    netbird,
    wifi: parseWifi(s.wifi ?? []),
  };
}

/** Reads a t3os PC over SSH. Its ~/.ssh/config entry (from finish) says how to reach it. */
export async function readPc(host: string): Promise<CopiedPc> {
  const out = await capture(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, READ_PC]);
  if (!out.out.includes("--end"))
    throw new InstallerError("NO-ANSWER", `${host} does not answer over SSH: ${out.err.split("\n").pop()}`, "is it on, and in ~/.ssh/config?");
  return parsePc(host, out.out);
}

/** The PCs that this computer set up: from state.json and the ssh config entries of finish. */
export function knownPcs(): string[] {
  const state = loadState();
  const names = new Set<string>([...Object.keys(state.pcs ?? {}), ...(state.hostname && state.address ? [state.hostname] : [])]);
  try {
    const config = readFileSync(join(paths.home, ".ssh", "config"), "utf8");
    for (const block of config.split(/^(?=\s*Host\s)/im)) {
      const host = /^\s*Host\s+(\S+)/i.exec(block)?.[1];
      if (host && !host.includes("*") && /UserKnownHostsFile\s+\S*t3os\/known_hosts/i.test(block)) names.add(host);
    }
  } catch {
    // no ssh config
  }
  return [...names];
}

/** t3os-1 -> t3os-2 (the next free number); a name without a number gets -2. */
export function nextName(name: string, taken: string[]): string {
  const match = /^(.*?)(\d+)$/.exec(name);
  const base = match ? match[1]! : `${name}-`;
  for (let n = match ? Number(match[2]) + 1 : 2; ; n++) if (!taken.includes(`${base}${n}`)) return `${base}${n}`;
}

/** Was it installed from an upstream release? Then upstream; else the fork. */
async function sourceOf(pc: CopiedPc): Promise<Settings["source"]> {
  if (!pc.version || !pc.commit) return { ...UPSTREAM };
  try {
    const response = await fetch(`https://github.com/pingdotgg/t3os/releases/download/v${pc.version}/VERSION`);
    const commit = response.ok ? /^commit=(.+)$/m.exec(await response.text())?.[1] : undefined;
    return commit === pc.commit ? { ...UPSTREAM } : { ...FORK };
  } catch {
    return { ...FORK };
  }
}

/** The settings for a new PC like this one. Secrets go to files (mode 600), never into t3os.json. */
export async function settingsFrom(
  pc: CopiedPc,
  taken: string[],
  identity?: string,
  source?: Settings["source"],
): Promise<{ settings: Settings; copied: string[]; missing: string[] }> {
  if (!pc.keys.length) throw new InstallerError("NO-KEYS", `${pc.host} has no SSH keys to copy`);
  mkdirSync(paths.config, { recursive: true, mode: 0o700 });
  const keysFile = join(paths.config, `keys-from-${pc.host.replace(/[^\w.-]/g, "_")}`);
  writeFileSync(keysFile, `${pc.keys.join("\n")}\n`, { mode: 0o600 });
  let wifi: Settings["wifi"];
  if (pc.wifi) {
    mkdirSync(paths.secrets, { recursive: true, mode: 0o700 });
    const passwordFile = join(paths.secrets, "wifi");
    writeFileSync(passwordFile, `${pc.wifi.password}\n`, { mode: 0o600 });
    wifi = { ssid: pc.wifi.ssid, passwordFile };
  }
  const from = source ?? (await sourceOf(pc));
  const several = !pc.fixedName && !!pc.prefix;
  const settings: Settings = {
    source: from,
    hostname: several ? undefined : nextName(pc.fixedName ?? pc.hostname, [...taken, pc.hostname]),
    hostnamePrefix: several ? pc.prefix : undefined,
    user: pc.user,
    fullName: pc.fullName,
    timezone: pc.timezone ?? "UTC",
    sshKeysFile: keysFile,
    sshIdentity: identity ?? (existsSync(T3OS_KEY) ? T3OS_KEY : undefined),
    wifi,
    t3codeChannel: pc.channel ?? "stable",
    installPing: pc.installPing,
    layer: "auto",
  };
  const copied = [
    `login ${pc.user}${pc.fullName ? ` (${pc.fullName})` : ""}`,
    `time zone ${settings.timezone}`,
    `${pc.keys.length} SSH key${pc.keys.length > 1 ? "s" : ""} that can log in`,
    `T3 Code ${settings.t3codeChannel}`,
    `t3os from ${from.kind === "upstream" ? "the upstream release" : `the fork (${from.ref})`}${pc.version ? `, like its ${pc.version}` : ""}`,
    ...(wifi ? [`Wi-Fi "${wifi.ssid}" with its password`] : []),
    several ? `names ${pc.prefix}-<last 4 of the MAC>` : `name ${settings.hostname} (that one is ${pc.hostname})`,
  ];
  const missing = [
    ...(pc.tailscale ? ["Tailscale: the PC deleted its key after it joined, so a new PC needs a new key"] : []),
    ...(pc.netbird ? [`NetBird${pc.netbird.url ? ` (${pc.netbird.url})` : ""}: the PC deleted its setup key after it joined, so a new PC needs a new key`] : []),
  ];
  return { settings, copied, missing };
}
