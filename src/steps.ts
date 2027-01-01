// The steps of an install. Each wraps one t3os script and reports through events, so the
// prompts (flows.ts) and the agent commands (cli.ts) share the same code. The scripts do
// everything that can erase something; this file never writes to a disk by itself.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { usbDrives, T3OS_KEY } from "./detect";
import { InstallerError, type Reporter } from "./events";
import { parseBuilt, parseFlashStatus, parseWaitLine } from "./parse";
import { capture, interactive, stream } from "./proc";
import { type Settings, type State, buildEnv, expandHome, loadState, paths, saveState, shellQuote, validate } from "./settings";
import { type Pc, findScript, followFleet, forThisComputer, sshProbe } from "./fleet";
import { prepareSource } from "./source";

/** Makes ~/.ssh/t3os when it is the chosen key, and puts its public half in authorized_keys. */
export async function ensureLoginKey(settings: Settings, reporter: Reporter): Promise<void> {
  const identity = settings.sshIdentity && expandHome(settings.sshIdentity);
  if (identity === T3OS_KEY && !existsSync(identity)) {
    mkdirSync(dirname(identity), { recursive: true, mode: 0o700 });
    const made = await capture(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "t3os", "-f", identity]);
    if (made.code !== 0) throw new InstallerError("KEYGEN-FAILED", made.err);
    reporter.emit({ type: "info", step: "build", message: `made a login key for t3os PCs: ${identity}` });
  }
  const keysFile = settings.sshKeysFile && expandHome(settings.sshKeysFile);
  if (!identity || !keysFile || keysFile !== join(paths.t3osHome, "authorized_keys")) return; // the user's own file
  const pub = readFileSync(`${identity}.pub`, "utf8").trim();
  const present = existsSync(keysFile) ? readFileSync(keysFile, "utf8") : "";
  if (!present.split("\n").some((line) => line.trim() === pub)) {
    mkdirSync(dirname(keysFile), { recursive: true, mode: 0o700 });
    writeFileSync(keysFile, `${present.trim() ? `${present.trim()}\n` : ""}${pub}\n`, { mode: 0o600 });
  }
}

/** Login key, downloads, then stick/build.sh. Leaves the build ID and the ISO in state.json. */
export async function build(settings: Settings, reporter: Reporter): Promise<State> {
  await ensureLoginKey(settings, reporter);
  const problems = validate(settings);
  if (problems.length) throw new InstallerError("BAD-SETTINGS", problems.join("; "), "fix t3os.json, or run the custom setup");
  const prepared = await prepareSource(settings, reporter);
  reporter.emit({ type: "step", step: "build", state: "start", message: "building the installer" });
  mkdirSync(paths.config, { recursive: true, mode: 0o700 });
  writeFileSync(paths.buildEnv, buildEnv(settings), { mode: 0o600 });
  const env: Record<string, string | undefined> = { T3OS_CONFIG: paths.buildEnv };
  if (settings.layer === "auto" && prepared.layer) env.T3OS_LAYER = prepared.layer;
  let built: ReturnType<typeof parseBuilt>;
  const tail: string[] = [];
  const code = await stream(
    ["bash", join(prepared.stickDir, "build.sh")],
    (line) => {
      built = parseBuilt(line) ?? built;
      tail.push(line);
      if (tail.length > 30) tail.shift();
      if (line.startsWith("build: ")) reporter.emit({ type: "progress", step: "build", percent: -1, message: line.slice(7) });
      else reporter.emit({ type: "log", step: "build", line });
    },
    { cwd: dirname(prepared.stickDir), env },
  );
  if (code !== 0 || !built) {
    reporter.emit({ type: "step", step: "build", state: "fail", message: "build.sh failed" });
    throw new InstallerError("BUILD-FAILED", tail.slice(-4).join(" / ") || `build.sh exited ${code}`);
  }
  const from = tail.findIndex((line) => line.startsWith("Copied from this computer"));
  if (from >= 0) for (const line of tail.slice(from, -1)) reporter.emit({ type: "info", step: "build", message: line.trim() });
  const state = saveState({
    buildId: built.buildId,
    iso: built.iso,
    release: built.release,
    stickDir: prepared.stickDir,
    hostname: settings.hostname,
    user: settings.user,
    sshIdentity: settings.sshIdentity,
    address: undefined,
    pcs: undefined, // the PCs of an earlier build
  });
  reporter.emit({ type: "step", step: "build", state: "done", message: `built t3os ${built.release} (build ${built.buildId})` });
  return state;
}

function appleScriptString(text: string): string {
  return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/**
 * Writes the ISO with stick/flash.sh. The drive must still have the label that the user
 * said yes to. People run it right here (sudo asks for the password). Agents cannot: macOS
 * allows raw disk writes only from a terminal app. They get a `need terminal` event, and
 * with openTerminal the command opens in Terminal.app; then this follows flash.status.
 */
export async function flash(
  drive: { id: string; label: string },
  reporter: Reporter,
  options: { inline: boolean; openTerminal?: boolean; timeoutMinutes?: number } = { inline: true },
): Promise<void> {
  const state = loadState();
  if (!state.iso || !state.stickDir || !existsSync(state.iso)) throw new InstallerError("NO-BUILD", "nothing to flash", "run the build first");
  const now = (await usbDrives()).find((candidate) => candidate.id === drive.id);
  if (!now) throw new InstallerError("NO-DRIVE", `${drive.id} is not plugged in, or not a USB drive`);
  if (now.label !== drive.label)
    throw new InstallerError("DRIVE-CHANGED", `${drive.id} is now "${now.label}", not "${drive.label}"`, "ask the user again which drive to erase");
  const root = dirname(state.stickDir);
  const status = join(state.stickDir, ".cache", "flash.status");
  const command = `cd ${shellQuote(root)} && bash stick/flash.sh ${shellQuote(drive.id)} ${shellQuote(drive.label)}`;
  reporter.emit({ type: "step", step: "flash", state: "start", message: `writing the installer to ${drive.label} (${drive.id})` });
  writeFileSync(status, "waiting\n");
  if (options.inline) {
    const code = await interactive(["bash", "stick/flash.sh", drive.id, drive.label], { cwd: root });
    const result = parseFlashStatus(readFileSync(status, "utf8"));
    if (code !== 0 || result?.state !== "done") {
      reporter.emit({ type: "step", step: "flash", state: "fail", message: result?.message ?? `flash.sh exited ${code}` });
      throw new InstallerError("FLASH-FAILED", result?.message ?? `flash.sh exited ${code}`);
    }
    reporter.emit({ type: "step", step: "flash", state: "done", message: result.message });
    return;
  }
  reporter.emit({ type: "need", need: "terminal", message: "Run this in Terminal. It asks for the password of this computer, then writes and checks the drive.", command });
  if (options.openTerminal && process.platform === "darwin") {
    await capture(["osascript", "-e", `tell application "Terminal" to do script ${appleScriptString(command)}`, "-e", 'tell application "Terminal" to activate']);
  }
  const deadline = Date.now() + (options.timeoutMinutes ?? 60) * 60_000;
  let last = "";
  while (Date.now() < deadline) {
    await Bun.sleep(1000);
    const text = existsSync(status) ? readFileSync(status, "utf8") : "";
    if (text === last) continue;
    last = text;
    const result = parseFlashStatus(text);
    if (!result) continue;
    if (result.state === "writing" || result.state === "checking")
      reporter.emit({ type: "progress", step: "flash", percent: result.percent, message: result.message });
    if (result.state === "done") {
      reporter.emit({ type: "step", step: "flash", state: "done", message: result.message });
      return;
    }
    if (result.state === "failed") {
      reporter.emit({ type: "step", step: "flash", state: "fail", message: result.message });
      throw new InstallerError("FLASH-FAILED", result.message);
    }
  }
  throw new InstallerError("FLASH-TIMEOUT", "the drive was not written within the time limit", "check the Terminal window");
}

/** Follows the PC with stick/wait.sh until first boot is done. Returns its address. */
export async function monitor(reporter: Reporter, override: Partial<State> = {}): Promise<{ address: string; complete: boolean }> {
  const state = { ...loadState(), ...override };
  if (!state.buildId || !state.user || !state.stickDir) throw new InstallerError("NO-BUILD", "no build to wait for", "run the build first, or pass --build and --user");
  // wait.sh <user> <build-id> [<name>] [<ssh option>...]
  const args = ["bash", join(state.stickDir, "wait.sh"), state.user, state.buildId];
  if (state.hostname) args.push(state.hostname);
  const identity = state.sshIdentity && expandHome(state.sshIdentity);
  if (identity && existsSync(identity)) args.push("-i", identity);
  reporter.emit({ type: "step", step: "boot", state: "start", message: "waiting for the PC: start it from the USB drive" });
  let address = "";
  let incomplete = "";
  const code = await stream(args, (line, from) => {
    const parsed = parseWaitLine(line);
    if (!parsed) return reporter.emit({ type: "log", step: "boot", line: from === "err" ? `! ${line}` : line });
    if (parsed.kind === "ready") address = parsed.address;
    else if (parsed.kind === "incomplete") incomplete = parsed.text;
    else reporter.emit({ type: "progress", step: "boot", percent: -1, message: `${parsed.minutes} min  ${forThisComputer(parsed.text)}` });
  });
  if (!address) {
    reporter.emit({ type: "step", step: "boot", state: "fail", message: "the PC was not ready in time" });
    throw new InstallerError("NOT-READY", `wait.sh exited ${code} without an address`, "look at the PC's screen; Known catches in the t3os README has the fixes");
  }
  saveState({ address });
  if (incomplete) reporter.emit({ type: "warn", step: "boot", message: `ready, but: ${incomplete}` });
  reporter.emit({ type: "step", step: "boot", state: "done", message: `the PC is ready at ${address}` });
  return { address, complete: code === 0 && !incomplete };
}

/** The Host block that the playbook writes. Adds it, or changes the HostName of an existing one. */
export function sshConfigWith(config: string, entry: { name: string; address: string; user: string; identity?: string }): string {
  const lines = config.split("\n");
  const escaped = entry.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = lines.findIndex((line) => new RegExp(`^\\s*Host\\s+(.*\\s)?${escaped}(\\s|$)`, "i").test(line));
  if (start >= 0) {
    let end = lines.findIndex((line, i) => i > start && /^\s*(Host|Match)\s/i.test(line));
    if (end < 0) end = lines.length;
    const at = lines.slice(start, end).findIndex((line) => /^\s*HostName\s/i.test(line));
    if (at >= 0) lines[start + at] = `  HostName ${entry.address}`;
    else lines.splice(start + 1, 0, `  HostName ${entry.address}`);
    return lines.join("\n");
  }
  const block = [
    `Host ${entry.name}`,
    `  HostName ${entry.address}`,
    `  User ${entry.user}`,
    `  UserKnownHostsFile ${join(paths.t3osHome, "known_hosts").replace(paths.home, "~")}`,
    ...(entry.identity ? [`  IdentityFile ${entry.identity.replace(paths.home, "~")}`] : []),
  ];
  return `${config.trimEnd()}${config.trim() ? "\n\n" : ""}${block.join("\n")}\n`;
}

/** Adds or updates the Host blocks of these PCs in ~/.ssh/config, with one backup. */
function addToSshConfig(settings: Settings, reporter: Reporter, pcs: { name: string; address: string }[]): void {
  const sshConfig = join(paths.home, ".ssh", "config");
  const before = existsSync(sshConfig) ? readFileSync(sshConfig, "utf8") : "";
  const identity = settings.sshIdentity && expandHome(settings.sshIdentity);
  let after = before;
  for (const pc of pcs) after = sshConfigWith(after, { name: pc.name, address: pc.address, user: settings.user, identity });
  if (after === before) return;
  mkdirSync(dirname(sshConfig), { recursive: true, mode: 0o700 });
  if (before) writeFileSync(`${sshConfig}.t3os-installer.bak`, before, { mode: 0o600 });
  writeFileSync(sshConfig, after, { mode: 0o600 });
  for (const pc of pcs) reporter.emit({ type: "info", step: "finish", message: `~/.ssh/config: ${pc.name} -> ${pc.address}` });
}

/** Never send logins to a PC that is not ours: its host name and build ID must match. */
async function checkPc(name: string, buildId: string, reporter: Reporter): Promise<void> {
  const check = await capture(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", name, "hostname; cat /etc/t3os/build-id"]);
  const [host, id] = check.out.split("\n").map((line) => line.trim());
  if (check.code !== 0 || id !== buildId || host !== name)
    throw new InstallerError("WRONG-PC", `${name} answered "${host ?? ""}" with build "${id ?? check.err}", not ${name} with ${buildId}`, "do not send logins to it; check the address");
  reporter.emit({ type: "info", step: "finish", message: `${host} has build ${id}` });
}

async function desktopPc(name: string, stickDir: string, reporter: Reporter): Promise<void> {
  const tail: string[] = [];
  const code = await stream(["bash", join(stickDir, "desktop.sh"), name], (line) => {
    tail.push(line);
    if (tail.length > 5) tail.shift();
    reporter.emit({ type: "log", step: "finish", line: `${name}: ${line}` });
  });
  if (code !== 0) throw new InstallerError("DESKTOP-FAILED", `${name}: desktop.sh exited ${code}: ${tail.join(" / ")}`);
}

async function githubPc(settings: Settings, name: string, stickDir: string, reporter: Reporter, inline: boolean): Promise<void> {
  const sign = (await capture(["git", "config", "--global", "commit.gpgsign"])).out === "true";
  const env = { GIT_NAME: settings.fullName, SIGN: sign ? "1" : undefined };
  reporter.emit({ type: "progress", step: "finish", percent: -1, message: `${name}: GitHub login (github.sh)` });
  const cmd = ["bash", join(stickDir, "github.sh"), name];
  const code = inline
    ? await interactive(cmd, { env })
    : await stream(cmd, (line) => {
        const url = /https:\/\/github\.com\/login\/device\S*/.exec(line)?.[0];
        if (url || /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/.test(line)) reporter.emit({ type: "need", need: "browser", message: `${name}: ${line.trim()}`, url });
        else reporter.emit({ type: "log", step: "finish", line: `${name}: ${line}` });
      }, { env });
  if (code !== 0) reporter.emit({ type: "warn", step: "finish", message: `${name}: github.sh exited ${code}; run it again later: it skips what works` });
}

/**
 * The PC that finish connects. monitor saves its address; monitor --count and a network install
 * (serve) save the PCs by name, so one PC from those counts too.
 */
export function finishTarget(hostname: string | undefined, state: State): { name: string; address: string } | undefined {
  const pcs = Object.entries(state.pcs ?? {});
  const name = hostname ?? state.hostname ?? (pcs.length === 1 ? pcs[0]![0] : undefined);
  const address = state.address ?? (name ? state.pcs?.[name] : undefined);
  return name && address ? { name, address } : undefined;
}

/** After first boot: ssh config, a check that it is the right PC, agent screens, GitHub. */
export async function finish(settings: Settings, reporter: Reporter, options: { github: boolean; inline: boolean }): Promise<void> {
  const state = loadState();
  const target = finishTarget(settings.hostname, state);
  if (!target || !state.stickDir || !state.buildId) {
    const several = Object.keys(state.pcs ?? {}).length > 1;
    throw new InstallerError("NOT-READY", several ? "this build has several PCs" : "the PC is not ready yet", several ? "run finish --all" : "run monitor first");
  }
  const { name } = target;
  reporter.emit({ type: "step", step: "finish", state: "start", message: `connecting ${name}` });
  addToSshConfig(settings, reporter, [target]);
  await checkPc(name, state.buildId, reporter);
  reporter.emit({ type: "progress", step: "finish", percent: -1, message: "agent screens (desktop.sh)" });
  await desktopPc(name, state.stickDir, reporter);
  if (options.github) await githubPc(settings, name, state.stickDir, reporter, options.inline);
  reporter.emit({ type: "step", step: "finish", state: "done", message: `${name} is ready: ssh ${name}` });
}

/**
 * Every PC that monitor --count found: one ssh config entry each, the right-PC check, the
 * agent screens on 4 PCs at a time, then the GitHub logins one by one (each one is a code in
 * the browser). A PC that fails does not stop the others; the result names it.
 */
export async function finishAll(settings: Settings, reporter: Reporter, options: { github: boolean; inline: boolean }): Promise<{ ready: string[]; failed: string[] }> {
  const state = loadState();
  const pcs = Object.entries(state.pcs ?? {}).map(([name, address]) => ({ name, address }));
  if (!pcs.length || !state.stickDir || !state.buildId) throw new InstallerError("NOT-READY", "no PCs to connect", "run monitor --count N first");
  const { stickDir, buildId } = state;
  reporter.emit({ type: "step", step: "finish", state: "start", message: `connecting ${pcs.length} PCs` });
  addToSshConfig(settings, reporter, pcs);
  const failed: string[] = [];
  const ready: string[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, pcs.length) }, async () => {
      while (next < pcs.length) {
        const pc = pcs[next++]!;
        try {
          reporter.emit({ type: "pc", pc: pc.name, address: pc.address, state: "installing", step: "agent screens", minutes: 0 });
          await checkPc(pc.name, buildId, reporter);
          await desktopPc(pc.name, stickDir, reporter);
          ready.push(pc.name);
          reporter.emit({ type: "pc", pc: pc.name, address: pc.address, state: "ready", step: "connected", minutes: 0 });
        } catch (error) {
          failed.push(pc.name);
          const message = error instanceof InstallerError ? error.message : String(error);
          reporter.emit({ type: "pc", pc: pc.name, address: pc.address, state: "incomplete", step: message.slice(0, 120), minutes: 0 });
        }
      }
    }),
  );
  if (options.github) for (const name of ready) await githubPc(settings, name, stickDir, reporter, options.inline);
  reporter.emit({
    type: "step",
    step: "finish",
    state: failed.length ? "fail" : "done",
    message: failed.length ? `${ready.length} connected, ${failed.length} not: ${failed.join(", ")}` : `${ready.length} PCs are ready: ssh ${ready[0]} and the others`,
  });
  return { ready, failed };
}

/** monitor --count N: follows every PC of the last build until N are ready. */
export async function monitorFleet(reporter: Reporter, count: number, override: Partial<State> = {}, network = false): Promise<Pc[]> {
  const state = { ...loadState(), ...override };
  if (!state.buildId || !state.user || !state.stickDir) throw new InstallerError("NO-BUILD", "no build to wait for", "run the build first, or pass --build and --user");
  reporter.emit({ type: "step", step: "boot", state: "start", message: network ? `waiting for ${count} PC${count > 1 ? "s" : ""} to install and start from ${count > 1 ? "their disks" : "its disk"}` : `waiting for ${count} PCs: start them from the USB drives` });
  const pcs = await followFleet(reporter, {
    buildId: state.buildId,
    count,
    probe: sshProbe(state.user, state.sshIdentity, Date.now()),
    discover: findScript(state.stickDir),
  });
  const done = pcs.filter((pc) => pc.state === "ready" || pc.state === "incomplete");
  saveState({ pcs: Object.fromEntries(done.filter((pc) => pc.name !== "t3os").map((pc) => [pc.name, pc.address])) });
  const incomplete = done.filter((pc) => pc.state === "incomplete");
  for (const pc of incomplete) reporter.emit({ type: "warn", step: "boot", message: `${pc.name}: ready, but ${pc.step}` });
  if (done.length < count) {
    reporter.emit({ type: "step", step: "boot", state: "fail", message: `${done.length} of ${count} PCs are ready` });
    throw new InstallerError("NOT-READY", `only ${done.length} of ${count} PCs were ready in time`, "look at the screens of the others; Known catches in the t3os README has the fixes");
  }
  reporter.emit({ type: "step", step: "boot", state: "done", message: `${done.length} PCs are ready${incomplete.length ? ` (${incomplete.length} with something missing)` : ""}` });
  return pcs;
}

/** What the PC says about itself: version, updates, hardware, failed checks. */
export async function status(host: string, reporter: Reporter): Promise<string> {
  reporter.emit({ type: "step", step: "status", state: "start", message: `asking ${host}` });
  const info = await capture(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, "t3os info"]);
  if (info.code !== 0) {
    reporter.emit({ type: "step", step: "status", state: "fail", message: info.err || `ssh ${host} failed` });
    throw new InstallerError("NO-ANSWER", `${host} does not answer: ${info.err}`);
  }
  reporter.emit({ type: "step", step: "status", state: "done", message: `${host} answered` });
  return info.out;
}
