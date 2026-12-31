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
  "3. If a disk has data, the screen lists the disks. Pick the empty one for t3os, and press Enter twice.",
  "4. After about 5 minutes the screen goes black: then take the USB drive out.",
].join("\n");

function script(): Beat[] {
  return [
    { wait: 0, event: { type: "step", step: "source", state: "start", message: "getting t3os from alexevladgabriel/t3os (feat/choose-disk)" } },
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
