// A whole install with made-up events and nothing real behind them: no download, no build,
// no drive, no PC. `t3os-installer demo` shows people the loaders, and `demo --agent` shows
// agents the events they will get. `--dry-run` plays it after the real prompts.

import type { Drive } from "./detect";
import type { Event, Reporter } from "./events";

export const DEMO_DRIVE: Drive = { id: "disk99", label: "Example USB Drive 16.0 GB", bytes: 16e9 };

type Beat = { wait: number; event: Event };

/** 0 to 100 % in `seconds`, such as "Ubuntu 26.04 ISO: 1.2G of 2.8G". */
function bar(step: "download" | "flash", item: string, total: number, unit: "G" | " GB", seconds: number): Beat[] {
  const beats: Beat[] = [];
  for (let percent = 0; percent <= 100; percent += 4) {
    const done = ((total * percent) / 100).toFixed(1);
    beats.push({ wait: (seconds * 1000) / 26, event: { type: "progress", step, percent, message: `${item}: ${done}${unit} of ${total}${unit}` } });
  }
  return beats;
}

const BOOT = [
  "waiting for the PC (no network while Ubuntu installs)",
  "found PC at 192.168.1.50",
  "setting up swap, T3 Code and /home",
  "setting the hostname",
  "installing packages (do not turn the PC off)",
  "installing Claude Code, Codex and T3 Code",
  "installing dev tools (slow)",
  "setting up the agent screens",
  "restarting",
];

const PHYSICAL = [
  "1. Plug the USB drive into the PC. Connect a network cable if you can.",
  "2. Turn the PC on and open its boot menu (often F8, F11, F12 or Esc). Pick the USB drive.",
  "3. t3os goes onto the empty disk by itself; Windows stays. With no empty disk, the screen asks which one.",
  "4. After about 5 minutes the screen goes black: then take the USB drive out.",
].join("\n");

function script(): Beat[] {
  return [
    { wait: 0, event: { type: "step", step: "source", state: "start", message: "getting t3os from alexevladgabriel/t3os (installer)" } },
    { wait: 700, event: { type: "info", step: "source", message: "t3os v0.0.9: checksum matches" } },
    { wait: 300, event: { type: "step", step: "source", state: "done", message: "t3os 0.0.9 (b0fd5ac) from alexevladgabriel/t3os" } },
    { wait: 200, event: { type: "step", step: "download", state: "start", message: "Ubuntu 26.04 and the package layer (about 4 GB)" } },
    ...bar("download", "Ubuntu 26.04 ISO", 2.8, "G", 4),
    ...bar("download", "package layer", 1.2, "G", 2),
    { wait: 200, event: { type: "step", step: "download", state: "done", message: "Ubuntu ISO and package layer are ready" } },
    { wait: 200, event: { type: "step", step: "build", state: "start", message: "building the installer" } },
    { wait: 900, event: { type: "progress", step: "build", percent: -1, message: "t3os Alpha Release 0.0.9 (b0fd5ac)" } },
    { wait: 900, event: { type: "progress", step: "build", percent: -1, message: "package layer: t3os-packages.squashfs" } },
    { wait: 1200, event: { type: "info", step: "build", message: "Copied to the USB drive and the PC: login name, 1 SSH public key, the SSH host key" } },
    { wait: 200, event: { type: "step", step: "build", state: "done", message: "built t3os Alpha Release 0.0.9 (b0fd5ac) (build 20261231-190102)" } },
    { wait: 300, event: { type: "step", step: "flash", state: "start", message: `writing the installer to ${DEMO_DRIVE.label} (${DEMO_DRIVE.id})` } },
    ...bar("flash", "writing", 4.1, " GB", 3),
    ...bar("flash", "checking", 4.1, " GB", 2),
    { wait: 200, event: { type: "step", step: "flash", state: "done", message: `wrote and verified the installer on ${DEMO_DRIVE.id}` } },
    { wait: 300, event: { type: "need", need: "physical", message: PHYSICAL } },
    { wait: 300, event: { type: "step", step: "boot", state: "start", message: "waiting for the PC: start it from the USB drive" } },
    ...BOOT.map((text, i): Beat => ({ wait: 1300, event: { type: "progress", step: "boot", percent: -1, message: `${String(i * 2).padStart(2)} min  ${text}` } })),
    { wait: 1300, event: { type: "step", step: "boot", state: "done", message: "the PC is ready at 192.168.1.50" } },
    { wait: 300, event: { type: "step", step: "finish", state: "start", message: "connecting t3os-1" } },
    { wait: 600, event: { type: "info", step: "finish", message: "~/.ssh/config: t3os-1 -> 192.168.1.50" } },
    { wait: 300, event: { type: "progress", step: "finish", percent: -1, message: "agent screens (desktop.sh)" } },
    { wait: 1500, event: { type: "progress", step: "finish", percent: -1, message: "GitHub login for the PC (github.sh)" } },
    { wait: 600, event: { type: "need", need: "browser", message: "Open the page and enter the code ABCD-1234", url: "https://github.com/login/device" } },
    { wait: 1500, event: { type: "step", step: "finish", state: "done", message: "t3os-1 is ready: ssh t3os-1" } },
  ];
}

/** Plays the made-up install. fast: no pauses, for tests and agents that only want the shape. */
export async function playDemo(reporter: Reporter, options: { fast?: boolean } = {}): Promise<void> {
  for (const beat of script()) {
    if (!options.fast && beat.wait) await Bun.sleep(beat.wait);
    reporter.emit(beat.event);
  }
}

/** Several PCs from one stick, or from the network with serve: the table that follows them. */
export async function playFleetDemo(reporter: Reporter, options: { count?: number; serve?: boolean; fast?: boolean } = {}): Promise<void> {
  const count = Math.max(2, Math.min(options.count ?? 3, 12));
  const wait = (ms: number) => (options.fast ? Promise.resolve() : Bun.sleep(ms));
  const pcs = Array.from({ length: count }, (_, i) => ({
    mac: `52:54:00:00:00:${String(i + 1).padStart(2, "0")}`,
    ip: `192.168.1.${51 + i}`,
    name: `t3os-${["a1f0", "b7c2", "c3d9", "d4e1", "e5a7", "f6b3", "a7c8", "b8d4", "c9e5", "d0f6", "e1a2", "f2b9"][i]}`,
  }));
  if (options.serve) {
    reporter.emit({ type: "step", step: "serve", state: "start", message: "preparing the network boot files on en0 (192.168.1.10)" });
    await wait(900);
    reporter.emit({ type: "info", step: "serve", message: "boot files: Ubuntu's signed shimx64.efi.dualsigned and netboot grub, and the kernel of the ISO" });
    reporter.emit({ type: "step", step: "serve", state: "done", message: `serving the installer on en0 (192.168.1.10), for ${count} PCs` });
    reporter.emit({ type: "need", need: "physical", message: `On each of the ${count} PCs:\n1. Connect it to this network with a cable.\n2. Turn it on and open its boot menu (often F12, F11, F8 or Esc). Pick the network: "PXE", "IPv4" or "Network".\n3. It shows "Install t3os over the network", downloads the installer, and installs: the disk menu, then Ubuntu.` });
    for (const [i, pc] of pcs.entries()) {
      await wait(500);
      reporter.emit({ type: "pc", pc: pc.mac, address: pc.ip, state: "booted", step: "got grubx64.efi", minutes: i });
    }
    for (let percent = 0; percent <= 100; percent += 20) {
      await wait(500);
      for (const pc of pcs) reporter.emit({ type: "pc", pc: pc.mac, address: pc.ip, state: percent < 100 ? "downloading" : "installing", step: percent < 100 ? `downloading the installer: ${percent}% of 4.1 GB` : "has the whole installer; the t3os installer starts (about a minute)", minutes: 2 });
    }
    reporter.emit({ type: "info", step: "serve", message: `${count} PCs have the installer` });
  }
  reporter.emit({ type: "step", step: "boot", state: "start", message: `waiting for ${count} PCs` });
  const steps = ["installing packages (do not turn the PC off)", "installing Claude Code, Codex and T3 Code", "installing dev tools (slow)", "setting up the agent screens"];
  for (const pc of pcs) reporter.emit({ type: "pc", pc: "t3os", address: pc.ip, state: "installing", step: "first boot pending", minutes: 0 });
  for (const [round, step] of steps.entries()) {
    await wait(900);
    for (const [i, pc] of pcs.entries()) reporter.emit({ type: "pc", pc: pc.name, address: pc.ip, state: "installing", step: steps[Math.min(steps.length - 1, round + (i % 2))]!, minutes: 4 + round * 3 + i });
  }
  for (const [i, pc] of pcs.entries()) {
    await wait(600);
    const missing = i === 1;
    reporter.emit({ type: "pc", pc: pc.name, address: pc.ip, state: missing ? "incomplete" : "ready", step: `ready: ssh ${pc.name} works after finish${missing ? " (NetBird not joined: setup key is invalid)" : ""}`, minutes: 16 + i });
  }
  reporter.emit({ type: "warn", step: "boot", message: `${pcs[1]!.name}: ready, but NetBird not joined: setup key is invalid` });
  reporter.emit({ type: "step", step: "boot", state: "done", message: `${count} PCs are ready (1 with something missing)` });
}
