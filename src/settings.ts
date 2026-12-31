// The settings of one install, saved as t3os.json. People fill them in with the prompts;
// agents write the file from `plan --agent` and pass it to each command. buildEnv() turns
// them into the build.env that stick/build.sh reads. Secrets are never in here: only the
// paths of files that hold them (mode 600).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { InstallerError } from "./events";

export type SourceKind = "fork" | "upstream";

export interface Source {
  kind: SourceKind;
  /** owner/name on GitHub */
  repo: string;
  /** fork: a branch, tag or commit. upstream: "latest" or a tag such as "v0.0.9". */
  ref: string;
}

export interface Settings {
  source: Source;
  hostname?: string;
  hostnamePrefix?: string;
  user: string;
  fullName?: string;
  timezone: string;
  /** authorized_keys file with the public keys that may log in. Or githubUser. */
  sshKeysFile?: string;
  githubUser?: string;
  /** The private key that matches, for wait.sh and the ssh config. No passphrase. */
  sshIdentity?: string;
  wifi?: { ssid: string; passwordFile: string };
  tailscale?: { authKeyFile: string; tags?: string };
  /** NetBird, next to or instead of Tailscale. Only the fork can join it. */
  netbird?: { setupKeyFile: string; managementUrl?: string };
  t3codeChannel: "stable" | "nightly" | "preview";
  installPing: boolean;
  /** crypt(3) SHA-512 hash for the PC's own keyboard. Locked without it. */
  passwordHash?: string;
  /** A VPS: reachable only over Tailscale or NetBird (T3OS_PRIVATE_ONLY). Needs a key for one. */
  privateOnly?: boolean;
  /** Its own SSH host key and known_hosts, such as ~/.config/t3os/vps-1 (T3OS_HOME). */
  t3osHome?: string;
  /** how many PCs this stick sets up, for monitor and finish (Several PCs) */
  pcs?: number;
  /** "auto": the release's package layer. "none", or the path of a layer file. */
  layer: string;
}

export const UPSTREAM: Source = { kind: "upstream", repo: "pingdotgg/t3os", ref: "latest" };
/** "installer" follows the newest of feat/choose-disk (disk menu), feat/netbird, feat/netboot. */
export const FORK: Source = { kind: "fork", repo: "alexevladgabriel/t3os", ref: "installer" };

const home = homedir();
export const paths = {
  home,
  /** stick/*.sh read T3OS_HOME (default ~/.config/t3os): host key, known_hosts, secrets. */
  get t3osHome() {
    return process.env.T3OS_HOME ?? join(home, ".config", "t3os");
  },
  config: join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "t3os-installer"),
  cache: join(process.env.XDG_CACHE_HOME ?? join(home, ".cache"), "t3os-installer"),
  get secrets() {
    return join(this.t3osHome, "secrets");
  },
  get settings() {
    return join(this.config, "t3os.json");
  },
  get state() {
    return join(this.config, "state.json");
  },
  get buildEnv() {
    return join(this.config, "build.env");
  },
};

export function expandHome(path: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

/** Python's shlex.quote, which is how stick/build.sh reads build.env. */
export function shellQuote(value: string): string {
  if (value === "") return "''";
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** The build.env lines for stick/build.sh (see the list at the top of that script). */
export function buildEnv(settings: Settings): string {
  const lines: [string, string | undefined][] = [
    ["SSH_KEYS_FILE", settings.sshKeysFile && resolve(expandHome(settings.sshKeysFile))],
    ["GITHUB_USER", settings.sshKeysFile ? undefined : settings.githubUser],
    ["T3OS_USER", settings.user],
    ["T3OS_NAME", settings.fullName],
    ["T3OS_HOSTNAME", settings.hostname],
    ["T3OS_HOSTNAME_PREFIX", settings.hostname ? undefined : settings.hostnamePrefix],
    ["T3OS_TIMEZONE", settings.timezone],
    ["T3OS_PASSWORD_HASH", settings.passwordHash],
    ["T3CODE_CHANNEL", settings.t3codeChannel],
    ["WIFI_SSID", settings.wifi?.ssid],
    ["WIFI_PASS_FILE", settings.wifi && resolve(expandHome(settings.wifi.passwordFile))],
    ["TS_AUTHKEY_FILE", settings.tailscale && resolve(expandHome(settings.tailscale.authKeyFile))],
    ["TS_TAGS", settings.tailscale?.tags],
    ["NB_SETUP_KEY_FILE", settings.netbird && resolve(expandHome(settings.netbird.setupKeyFile))],
    ["NB_MANAGEMENT_URL", settings.netbird?.managementUrl],
    ["T3OS_INSTALL_PING", settings.installPing ? undefined : "0"],
    ["T3OS_PRIVATE_ONLY", settings.privateOnly ? "1" : undefined],
    ["T3OS_LAYER", settings.layer === "auto" ? undefined : settings.layer === "none" ? "none" : resolve(expandHome(settings.layer))],
  ];
  return `${lines
    .filter((line): line is [string, string] => line[1] !== undefined && line[1] !== "")
    .map(([key, value]) => `${key}=${shellQuote(value)}`)
    .join("\n")}\n`;
}

const HOSTNAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const USER = /^[a-z_][a-z0-9_-]{0,31}$/;

/** Problems that stop a build, in words for the user. Empty when the settings are fine. */
export function validate(settings: Settings, exists: (path: string) => boolean = existsSync): string[] {
  const problems: string[] = [];
  if (!["fork", "upstream"].includes(settings.source?.kind)) problems.push("source.kind must be fork or upstream");
  if (!/^[\w.-]+\/[\w.-]+$/.test(settings.source?.repo ?? "")) problems.push("source.repo must be owner/name");
  if (!settings.source?.ref) problems.push("source.ref is empty");
  if (settings.hostname && !HOSTNAME.test(settings.hostname))
    problems.push(`hostname "${settings.hostname}": use lowercase letters, digits and dashes`);
  if (settings.hostname === "t3os") problems.push('hostname: people have several of these PCs, so pick more than "t3os"');
  if (!USER.test(settings.user ?? "")) problems.push(`user "${settings.user}": use a lowercase login name`);
  if (!settings.timezone) problems.push("timezone is empty");
  if (!settings.sshKeysFile && !settings.githubUser) problems.push("set sshKeysFile or githubUser, or nobody can log in");
  const files: [string, string | undefined][] = [
    ["sshKeysFile", settings.sshKeysFile],
    ["sshIdentity", settings.sshIdentity],
    ["wifi.passwordFile", settings.wifi?.passwordFile],
    ["tailscale.authKeyFile", settings.tailscale?.authKeyFile],
    ["netbird.setupKeyFile", settings.netbird?.setupKeyFile],
    ["layer", ["auto", "none"].includes(settings.layer) ? undefined : settings.layer],
  ];
  for (const [name, path] of files) if (path && !exists(expandHome(path))) problems.push(`${name}: there is no file ${path}`);
  if (settings.netbird && settings.source?.kind === "upstream") problems.push("netbird: upstream t3os cannot join NetBird; use the fork");
  if (settings.privateOnly && !settings.tailscale && !settings.netbird) problems.push("a VPS needs a Tailscale or NetBird key, or nobody can reach it");
  if (settings.privateOnly && settings.source?.kind === "upstream") problems.push("a VPS needs the fork (T3OS_PRIVATE_ONLY)");
  if (settings.netbird?.managementUrl && !/^https?:\/\/\S+$/.test(settings.netbird.managementUrl))
    problems.push("netbird.managementUrl: an address such as https://netbird.example.com");
  if (!["stable", "nightly", "preview"].includes(settings.t3codeChannel)) problems.push("t3codeChannel: stable, nightly or preview");
  return problems;
}

/** The t3os scripts read T3OS_HOME from the environment: a VPS has its own host key there. */
export function applyT3osHome(settings: Settings | undefined): void {
  if (settings?.t3osHome) process.env.T3OS_HOME = expandHome(settings.t3osHome);
}

export function loadSettings(file = paths.settings): Settings {
  if (!existsSync(file)) throw new InstallerError("NO-SETTINGS", `no settings at ${file}`, "run `t3os-installer plan` first");
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Settings;
  } catch (error) {
    throw new InstallerError("BAD-SETTINGS", `${file} is not valid JSON: ${(error as Error).message}`);
  }
}

export function saveSettings(settings: Settings, file = paths.settings): string {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** What the last build left for flash, monitor and finish. */
export interface State {
  buildId?: string;
  iso?: string;
  release?: string;
  stickDir?: string;
  hostname?: string;
  user?: string;
  sshIdentity?: string;
  address?: string;
  /** the PCs of a fleet: host name -> address (monitor --count) */
  pcs?: Record<string, string>;
}

export function loadState(file = paths.state): State {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as State;
  } catch {
    return {};
  }
}

export function saveState(update: State, file = paths.state): State {
  const state = { ...loadState(file), ...update };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  return state;
}
