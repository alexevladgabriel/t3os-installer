// The flows for people. Bootstrapped reads this computer and asks for a name, a drive and a
// yes. Custom asks for every setting, with the same answers as defaults. Both end in the
// same plan, the same "go", and the same steps with progress bars and a boot checklist.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { type Drive, type Machine, T3OS_KEY, detect, proposeSettings, suggestName, usbDrives } from "./detect";
import { knownPcs, readPc, settingsFrom } from "./copy";
import { DEMO_DRIVE, playDemo, playFleetDemo } from "./demo";
import { InstallerError } from "./events";
import { capture, interactive } from "./proc";
import { type Settings, FORK, UPSTREAM, applyT3osHome, loadSettings, loadState, paths, saveSettings, validate } from "./settings";
import { build, finish, finishAll, flash, monitor, monitorFleet, status } from "./steps";
import { serve } from "./pxe";
import { TuiReporter, bytes } from "./ui";

function bail<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) {
    p.cancel("Stopped. Nothing was erased.");
    process.exit(130);
  }
  return value as Exclude<T, symbol>;
}

function saveSecret(name: string, value: string): string {
  mkdirSync(paths.secrets, { recursive: true, mode: 0o700 });
  const file = join(paths.secrets, name);
  writeFileSync(file, `${value}\n`, { mode: 0o600 });
  return file;
}

/** Files that the build makes itself, so a plan may name them before they exist. */
export function willExist(path: string): boolean {
  return path === T3OS_KEY || path === join(paths.t3osHome, "authorized_keys") || existsSync(path);
}

/** The plan in plain words: what happens, and what leaves this computer. */
export function describePlan(settings: Settings, machine: Machine, drive?: Drive, network = false): { lines: string[]; copied: string[] } {
  const count = settings.pcs ?? 1;
  const keys = [settings.tailscale && "Tailscale", settings.netbird && "NetBird"].filter(Boolean).join(" and ");
  if (settings.privateOnly) {
    return {
      lines: [
        "Installer: an ISO file that you upload to your VPS provider and boot from",
        `Reachable: only over ${keys || "Tailscale or NetBird"}. SSH from the internet closes once it joined`,
        count > 1 ? `Names: ${settings.hostnamePrefix ?? "t3os"}-<last 4 of the MAC>, ${count} VPSes, login ${settings.user}` : `Name: ${settings.hostname}, login ${settings.user}`,
        `Its own SSH host key, in ${(settings.t3osHome ?? paths.t3osHome).replace(paths.home, "~")}`,
        `Agents: Claude Code, Codex and T3 Code (${settings.t3codeChannel}); sign in after the install`,
      ],
      copied: ["SSH public key", ...(keys ? [`${keys} key`] : []), "the VPS's own SSH host key"],
    };
  }
  const lines = [
    network
      ? "Installer: over your network from this computer. The PCs need a cable and network boot"
      : drive
        ? `USB drive: ${drive.label} is erased, then gets the installer`
        : "USB drive: not chosen yet",
    settings.source.kind === "fork"
      ? "Disks: t3os goes onto the empty disk by itself, and Windows stays. With no empty disk, the PC asks"
      : "Disks: the PC's only disk is erased. Disconnect every disk that you want to keep",
    count > 1
      ? `Names: ${settings.hostnamePrefix ?? "t3os"}-<last 4 of the MAC>, ${count} PCs, login ${settings.user}`
      : `Name: ${settings.hostname}, login ${settings.user}`,
    `Network: ${settings.wifi ? `Wi-Fi "${settings.wifi.ssid}", or a cable` : "a cable"}`,
    ...(keys ? [`${keys}: joins with the key${count > 1 ? " (it must be reusable for several PCs)" : ""}`] : []),
    `Agents: Claude Code, Codex and T3 Code (${settings.t3codeChannel}); ${machine.claude.proxyIsLocal || !machine.claude.proxy ? "sign in after the install" : "Claude Code uses your proxy"}`,
  ];
  const copied = [
    settings.wifi && `Wi-Fi password (${settings.wifi.passwordFile.replace(paths.home, "~")})`,
    "SSH public key",
    settings.tailscale && "Tailscale key",
    settings.netbird && "NetBird setup key",
    settings.passwordHash && "console password hash",
  ].filter((line): line is string => !!line);
  return { lines, copied };
}

async function chooseSource(): Promise<Settings["source"]> {
  const kind = bail(
    await p.select({
      message: "Which t3os?",
      options: [
        { value: "upstream", label: `Upstream ${UPSTREAM.repo}`, hint: "the official release; erases the only internal disk" },
        { value: "fork", label: `Fork ${FORK.repo}`, hint: "uses the empty disk and keeps Windows on its own, NetBird, network installs" },
      ],
    }),
  );
  return kind === "fork" ? { ...FORK } : { ...UPSTREAM };
}

async function chooseNetwork(machine: Machine): Promise<Settings["wifi"]> {
  if (!machine.wifi.length) return undefined;
  const choice = bail(
    await p.select({
      message: "Network for the PC",
      options: [
        ...machine.wifi.slice(0, 5).map((ssid, i) => ({ value: ssid, label: `Wi-Fi "${ssid}"`, hint: i === 0 ? "or a cable, both work" : undefined })),
        { value: "", label: "Only a cable (Ethernet)" },
      ],
    }),
  );
  if (!choice) return undefined;
  const existing = join(paths.secrets, "wifi");
  if (existsSync(existing) && bail(await p.confirm({ message: "Use the Wi-Fi password that is already saved for t3os?" })))
    return { ssid: choice, passwordFile: existing };
  const password = bail(await p.password({ message: `Password of "${choice}" (stays in a private file, never in a command)` }));
  return { ssid: choice, passwordFile: saveSecret("wifi", password) };
}

async function chooseDrive(dryRun = false): Promise<Drive> {
  for (;;) {
    const drives = await usbDrives();
    if (dryRun && !drives.length) drives.push(DEMO_DRIVE); // nothing gets written in a dry run
    if (!drives.length) {
      bail(await p.text({ message: "Plug in a USB drive of 8 GB or more, then press Enter", defaultValue: "" }));
      continue;
    }
    const id = bail(
      await p.select({
        message: "USB drive for the installer (it gets erased)",
        options: [
          ...drives.map((drive) => ({
            value: drive.id,
            label: `${drive.label} (${drive.id})`,
            hint: drive.bytes > 256e9 ? "larger than 256 GB: is this a backup disk?" : bytes(drive.bytes),
          })),
          { value: "", label: "Look again" },
        ],
      }),
    );
    const drive = drives.find((candidate) => candidate.id === id);
    if (drive) return drive;
  }
}

async function customSettings(machine: Machine): Promise<Settings> {
  const source = await chooseSource();
  if (source.kind === "fork") source.ref = bail(await p.text({ message: "Fork: branch, tag or commit", defaultValue: source.ref, placeholder: source.ref }));
  else source.ref = bail(await p.text({ message: "Release (latest or a tag such as v0.0.9)", defaultValue: "latest", placeholder: "latest" }));
  const base = proposeSettings(machine, source);
  const several = bail(
    await p.select({ message: "How many PCs from this stick?", options: [{ value: false, label: "One PC" }, { value: true, label: "Several PCs", hint: "each gets <prefix>-<last 4 of its MAC>" }] }),
  );
  const hostname = several ? undefined : bail(await p.text({ message: "Name of the PC", defaultValue: base.hostname, placeholder: base.hostname }));
  const hostnamePrefix = several ? bail(await p.text({ message: "Name prefix", defaultValue: "t3os", placeholder: "t3os" })) : undefined;
  const pcs = several
    ? Number(
        bail(
          await p.text({
            message: "How many PCs?",
            defaultValue: "2",
            placeholder: "2",
            validate: (value) => (value && !/^[1-9]\d{0,2}$/.test(value) ? "a number, such as 10" : undefined),
          }),
        ) || "2",
      )
    : undefined;
  const user = bail(await p.text({ message: "Login name on the PC", defaultValue: base.user, placeholder: base.user }));
  const timezone = bail(await p.text({ message: "Time zone", defaultValue: base.timezone, placeholder: base.timezone }));
  const keyChoice = bail(
    await p.select({
      message: "Who can log in over SSH",
      options: [
        { value: "t3os", label: "A new key just for t3os PCs", hint: "recommended: ~/.ssh/t3os, no passphrase, so the installer can follow the PC" },
        ...machine.sshPublicKeys.map((pub) => ({ value: pub, label: pub.replace(paths.home, "~"), hint: "must work without a passphrase" })),
        ...(machine.gh ? [{ value: "github", label: `The public keys of github.com/${machine.gh}` }] : []),
      ],
    }),
  );
  const ssh: Partial<Settings> =
    keyChoice === "t3os"
      ? { sshKeysFile: join(paths.t3osHome, "authorized_keys"), sshIdentity: T3OS_KEY }
      : keyChoice === "github"
        ? { githubUser: machine.gh, sshKeysFile: undefined, sshIdentity: undefined }
        : { sshKeysFile: join(paths.t3osHome, "authorized_keys"), sshIdentity: keyChoice.replace(/\.pub$/, "") };
  const wifi = await chooseNetwork(machine);
  const networks = bail(
    await p.multiselect({
      message: "Private networks (space picks, Enter goes on; none is fine)",
      required: false,
      options: [
        { value: "tailscale", label: "Tailscale", hint: "an auth key; use one that works once" },
        ...(source.kind === "fork" ? [{ value: "netbird", label: "NetBird", hint: "a setup key; NetBird's service or your own" }] : []),
      ],
    }),
  ) as string[];
  const tailscale = networks.includes("tailscale")
    ? { authKeyFile: saveSecret("tailscale", bail(await p.password({ message: "Tailscale auth key (tskey-...)" }))) }
    : undefined;
  let netbird: Settings["netbird"];
  if (networks.includes("netbird")) {
    const setupKeyFile = saveSecret("netbird", bail(await p.password({ message: "NetBird setup key (from the dashboard: Setup Keys)" })));
    const managementUrl = bail(
      await p.text({
        message: "NetBird management address (Enter for NetBird's own service)",
        placeholder: "https://api.netbird.io",
        defaultValue: "",
        validate: (value) => (value && !/^https?:\/\/\S+$/.test(value) ? "an address such as https://netbird.example.com" : undefined),
      }),
    );
    netbird = { setupKeyFile, ...(managementUrl ? { managementUrl } : {}) };
  }
  const t3codeChannel = bail(
    await p.select({
      message: "T3 Code channel",
      initialValue: base.t3codeChannel,
      options: [{ value: "stable", label: "stable" }, { value: "nightly", label: "nightly", hint: "no way back until stable catches up" }],
    }),
  ) as Settings["t3codeChannel"];
  const installPing = bail(await p.confirm({ message: 'Send the one anonymous "install completed" ping?', initialValue: base.installPing }));
  const layer = bail(
    await p.select({
      message: "Package layer",
      options: [{ value: "auto", label: "From the release", hint: "recommended: first boot downloads much less" }, { value: "none", label: "None", hint: "the PC downloads all packages" }],
    }),
  );
  return { ...base, source, hostname, hostnamePrefix, pcs, user, timezone, ...ssh, wifi, tailscale, netbird, t3codeChannel, installPing, layer };
}

/** The key that ssh uses for this host (its ~/.ssh/config entry), if that file exists. */
async function identityFor(host: string): Promise<string | undefined> {
  const out = await capture(["ssh", "-G", host]);
  for (const line of out.out.split("\n")) {
    const file = /^identityfile (.+)$/.exec(line)?.[1]?.replace(/^~(?=\/)/, paths.home);
    if (file && existsSync(file)) return file;
  }
  return undefined;
}

/** Reads a t3os PC and makes settings like it: login, keys, Wi-Fi, T3 Code, which t3os. */
async function copyFrom(host: string, machine: Machine): Promise<Settings> {
  const reading = p.spinner();
  reading.start(`Reading ${host}`);
  let pc;
  try {
    pc = await readPc(host);
  } catch (error) {
    reading.error(`${host} could not be read`);
    throw error;
  }
  reading.stop(`Like ${host}: ${pc.user}, ${pc.timezone ?? "UTC"}, ${pc.keys.length} SSH key${pc.keys.length > 1 ? "s" : ""}${pc.wifi ? `, Wi-Fi "${pc.wifi.ssid}"` : ""}`);
  const { settings } = await settingsFrom(pc, machine.sshHosts, await identityFor(host));
  // Keys cannot be copied: each PC deletes its key after it joined.
  if (pc.tailscale && bail(await p.confirm({ message: `${host} is on Tailscale. Give the new PC a key too?`, initialValue: true })))
    settings.tailscale = { authKeyFile: saveSecret("tailscale", bail(await p.password({ message: "Tailscale auth key (tskey-...)" }))) };
  if (pc.netbird && bail(await p.confirm({ message: `${host} is on NetBird. Give the new PC a setup key too?`, initialValue: true })))
    settings.netbird = {
      setupKeyFile: saveSecret("netbird", bail(await p.password({ message: "NetBird setup key (from the dashboard: Setup Keys)" }))),
      ...(pc.netbird.url ? { managementUrl: pc.netbird.url } : {}),
    };
  return settings;
}

const NAME = (value: string | undefined) => (value && !/^[a-z0-9-]+$/.test(value) ? "lowercase letters, digits and dashes" : undefined);

/** For a VPS: Tailscale or NetBird, with a key. Without one, nobody could reach it. */
async function choosePrivateNetwork(machine: Machine, settings: Settings): Promise<void> {
  const mesh = bail(
    await p.select({
      message: "How do you reach the VPS? (only that way: SSH from the internet closes once it joined)",
      initialValue: machine.netbird && !machine.tailscale.running ? "netbird" : "tailscale",
      options: [
        { value: "tailscale", label: "Tailscale", hint: machine.tailscale.running ? "this computer is on it" : "this computer must join it too" },
        { value: "netbird", label: "NetBird", hint: machine.netbird ? "this computer is on it" : "this computer must join it too" },
      ],
    }),
  );
  if (mesh === "tailscale") {
    settings.tailscale = { authKeyFile: saveSecret("tailscale", bail(await p.password({ message: "Tailscale auth key (tskey-...), one that works once" }))) };
    settings.netbird = undefined;
  } else {
    const setupKeyFile = saveSecret("netbird", bail(await p.password({ message: "NetBird setup key (from the dashboard: Setup Keys)" })));
    const url = bail(
      await p.text({
        message: "NetBird management address (Enter for NetBird's own service)",
        placeholder: "https://api.netbird.io",
        defaultValue: "",
        validate: (value) => (value && !/^https?:\/\/\S+$/.test(value) ? "an address such as https://netbird.example.com" : undefined),
      }),
    );
    settings.netbird = { setupKeyFile, ...(url ? { managementUrl: url } : {}) };
    settings.tailscale = undefined;
  }
}

export type Delivery = "usb" | "network" | "vps";

/**
 * The simple setup: a few plain questions. Everything else has a good default, and
 * `t3os-installer --custom` asks for all of it.
 */
async function simpleSettings(machine: Machine): Promise<{ settings: Settings; delivery: Delivery }> {
  const known = knownPcs();
  let settings: Settings | undefined;
  if (known.length) {
    const like = bail(
      await p.select({
        message: "Make it like a PC you already have?",
        options: [...known.slice(0, 6).map((name) => ({ value: name, label: `Like ${name}`, hint: "same login, keys and Wi-Fi" })), { value: "", label: "No, start fresh" }],
      }),
    );
    if (like) settings = await copyFrom(like, machine);
  }
  settings ??= proposeSettings(machine, { ...UPSTREAM });

  const count = Number(bail(await p.text({ message: "How many PCs?", defaultValue: "1", placeholder: "1", validate: (value) => (value && !/^[1-9]\d{0,2}$/.test(value) ? "a number, such as 1 or 10" : undefined) })) || "1");
  if (count > 1) {
    settings.pcs = count;
    settings.hostnamePrefix ??= settings.hostname?.replace(/-?\d+$/, "") || "t3os";
    settings.hostname = undefined;
    p.log.info(`Each PC names itself ${settings.hostnamePrefix}-<last 4 of its network card's address>.`);
  } else {
    settings.pcs = undefined;
    const name = settings.hostname ?? suggestName(machine.sshHosts);
    settings.hostname = bail(await p.text({ message: "Name of the PC", defaultValue: name, placeholder: name, validate: NAME }));
    settings.hostnamePrefix = undefined;
  }

  const delivery = bail(
    await p.select({
      message: count > 1 ? "How do the PCs get the installer?" : "How does the PC get the installer?",
      options: [
        { value: "usb", label: "On a USB drive" },
        { value: "network", label: "Over the network", hint: "no USB drive: a cable, and network boot in the PC's firmware" },
        { value: "vps", label: "It's a VPS (a rented server)", hint: "you upload the installer; reachable only over Tailscale or NetBird" },
      ],
    }),
  ) as Delivery;

  if (delivery === "vps") {
    // The ISO goes to the provider: its own host key, so it cannot stand in for your other PCs.
    settings.privateOnly = true;
    settings.source = { ...FORK };
    settings.wifi = undefined;
    settings.t3osHome = join(paths.home, ".config", "t3os", "vps", settings.hostname ?? settings.hostnamePrefix ?? "1");
    await choosePrivateNetwork(machine, settings);
    return { settings, delivery };
  }

  // Only the fork installs next to another disk with data (it takes the empty one), so Windows needs it.
  const keep = bail(
    await p.confirm({ message: count > 1 ? "Do the PCs have a disk to keep, like Windows?" : "Does the PC have a disk to keep, like Windows?", initialValue: settings.source.kind === "fork" }),
  );
  if (keep || settings.netbird) settings.source = { ...FORK };
  settings.wifi ??= await chooseNetwork(machine);
  return { settings, delivery };
}

async function installTools(machine: Machine): Promise<void> {
  if (!machine.missingTools.length) return;
  p.log.warn(`Missing: ${machine.missingTools.join(", ")}`);
  if (machine.os === "darwin" && Bun.which("brew") && bail(await p.confirm({ message: `Install them with Homebrew (brew install ${machine.missingTools.join(" ")})?` }))) {
    if ((await interactive(["brew", "install", ...machine.missingTools])) === 0) return;
  }
  throw new InstallerError("MISSING-TOOLS", `install ${machine.missingTools.join(", ")} first`, machine.os === "linux" ? `sudo apt install ${machine.missingTools.join(" ")}` : undefined);
}

export function physicalSteps(settings: Settings): string {
  return [
    "1. Plug the USB drive into the PC. Connect a network cable if you can.",
    "2. Turn the PC on and open its boot menu (often F8, F11, F12 or Esc). Pick the USB drive.",
    settings.source.kind === "fork"
      ? "3. t3os goes onto the empty disk by itself; Windows stays. Only with no empty disk does the screen list the disks: pick one, and a disk with data needs the word ERASE."
      : "3. If the disk has data, press a key during the 5-second countdown and pick ERASE.",
    "4. After about 5 minutes the screen goes black: then take the USB drive out.",
    "",
    "This window follows the PC from here. Leave it open.",
  ].join("\n");
}

/** For several PCs: one or more USB drives. More drives, more PCs installing at once. */
async function chooseDrives(dryRun: boolean): Promise<Drive[]> {
  const drives = await usbDrives();
  if (dryRun && !drives.length) drives.push(DEMO_DRIVE);
  if (drives.length <= 1) return [await chooseDrive(dryRun)];
  const ids = bail(
    await p.multiselect({
      message: "USB drives for the installer (all get erased; space picks, Enter goes on)",
      options: drives.map((drive) => ({ value: drive.id, label: `${drive.label} (${drive.id})`, hint: drive.bytes > 256e9 ? "larger than 256 GB: is this a backup disk?" : bytes(drive.bytes) })),
      required: true,
    }),
  ) as string[];
  return drives.filter((drive) => ids.includes(drive.id));
}

async function runFleet(settings: Settings, machine: Machine, reporter: TuiReporter, drives: Drive[], network: boolean, only: string[] = []): Promise<void> {
  const count = settings.pcs ?? 1;
  await build(settings, reporter);
  let stopServer = () => {};
  if (network) {
    const iso = loadState().iso!;
    // the server stays up while monitorFleet runs: the PCs report their install steps to it
    stopServer = (await serve(reporter, { iso, count, port: 8080, open: false, inline: true, only })).stop;
  } else {
    p.log.step(`Writing ${drives.length} USB drive${drives.length > 1 ? "s" : ""}. It asks for the password of this computer.`);
    for (const drive of drives) await flash(drive, reporter, { inline: true });
    p.note(
      `${physicalSteps(settings).replace("This window follows the PC from here. Leave it open.", "")}` +
        `Do this on each of the ${count} PCs. A drive can go to the next PC when the screen of the last one goes black.\n\nThis window follows all of them from here, in one table. Leave it open.`,
      `Your turn: start ${count} PCs`,
    );
  }
  const pcs = await monitorFleet(reporter, count, {}, network).finally(stopServer);
  const named = pcs.filter((pc) => pc.name !== "t3os" && (pc.state === "ready" || pc.state === "incomplete"));
  const connect = bail(await p.confirm({ message: `Connect ${named.length > 1 ? `all ${named.length} PCs` : named[0]?.name ?? "the PC"} now: ssh config, agent screens${machine.gh ? ", GitHub" : ""}?` }));
  if (connect) await finishAll(settings, reporter, { github: !!machine.gh, inline: true });
  p.outro([pc.green(`${named.length > 1 ? `${named.length} PCs are` : `${named[0]?.name ?? "The PC"} is`} ready.`), ...named.map((pc) => `  ssh ${pc.name}`), "  T3 Code: Settings → Environments, add the PC"].join("\n"));
}

async function runInstall(settings: Settings, machine: Machine, reporter: TuiReporter, options: { dryRun?: boolean; delivery?: Delivery; only?: string[] } = {}): Promise<void> {
  const { dryRun = false, delivery = "usb", only = [] } = options;
  const network = delivery === "network";
  const vps = delivery === "vps";
  const problems = validate(settings, willExist);
  if (problems.length) throw new InstallerError("BAD-SETTINGS", problems.join("; "));
  const count = settings.pcs ?? 1;
  const drives = network || vps ? [] : count > 1 ? await chooseDrives(dryRun) : [await chooseDrive(dryRun)];
  const plan = describePlan(settings, machine, drives[0], network);
  p.note(`${plan.lines.map((line) => `• ${line}`).join("\n")}\n\n${pc.bold(vps ? "Copied to the installer, which you upload to your provider:" : network ? "Copied to the installer, which goes over your network:" : "Copied to the USB drive and the PC:")}\n${plan.copied.map((line) => `  ${line}`).join("\n")}`, "The plan");
  const go = bail(
    await p.confirm({
      message: vps
        ? "Go? This builds the installer for the VPS"
        : network
          ? "Go? This builds the installer and serves it on your network until the PCs have it"
          : `Go? This erases ${drives.map((d) => d.label).join(", ")} and builds the installer`,
      initialValue: false,
    }),
  );
  if (dryRun) {
    if (!go) return p.cancel("Dry run: nothing was saved, built or erased.");
    p.log.warn("Dry run: from here on nothing is real. No download, no build, no drive, no PC.");
    if (network || count > 1) await playFleetDemo(reporter, { count, serve: network });
    else await playDemo(reporter);
    p.outro("Dry run done. Run it without --dry-run to set up the PCs for real.");
    return;
  }
  saveSettings(settings);
  if (!go) {
    p.cancel("Nothing was erased. Your settings are saved; run it again any time.");
    return;
  }
  applyT3osHome(settings);
  if (vps) return runVps(settings, machine, reporter);
  if (network || count > 1) return runFleet(settings, machine, reporter, drives, network, only);
  const drive = drives[0]!;
  await build(settings, reporter);
  p.log.step("Writing the USB drive. It asks for the password of this computer.");
  await flash(drive, reporter, { inline: true });
  p.note(physicalSteps(settings), "Your turn: start the PC");
  const ready = await monitor(reporter);
  if (!ready.complete) p.log.warn("The PC is up, but something is missing. `t3os doctor` on the PC says what.");
  const connect = bail(await p.confirm({ message: `Connect ${settings.hostname ?? "the PC"} now: ssh config, agent screens${machine.gh ? ", GitHub login" : ""}?` }));
  if (connect) await finish(settings, reporter, { github: !!machine.gh, inline: true });
  const name = settings.hostname ?? "<name>";
  p.outro(
    [
      pc.green(`${name} is ready.`),
      `  ssh ${name}`,
      "  T3 Code: Settings → Environments, add the PC",
      machine.claude.proxyIsLocal || !machine.claude.proxy ? "  Claude Code: run `claude setup-token` here, then give the token to the PC" : "",
      `  Codex: ssh -t ${name} codex login`,
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

/** A VPS: build, then the user uploads and boots the ISO, then follow it over the mesh. */
async function runVps(settings: Settings, machine: Machine, reporter: TuiReporter): Promise<void> {
  const mesh = settings.netbird ? "NetBird" : "Tailscale";
  if (!(settings.netbird ? machine.netbird : machine.tailscale.running))
    p.log.warn(`This computer is not on ${mesh}. Join the same ${mesh} network as the VPS, or the installer cannot follow it.`);
  const state = await build(settings, reporter);
  const count = settings.pcs ?? 1;
  p.note(
    [
      `The installer: ${state.iso}`,
      "",
      "1. Upload this file to your provider as a custom ISO. Only providers that boot your own ISO can do this.",
      "2. Boot the VPS from it. Its network must hand out addresses (DHCP).",
      `3. It installs onto the VPS's empty disk, joins ${mesh}, and then closes SSH from the internet.`,
      "4. Delete the ISO at your provider afterwards: it holds the VPS's SSH host key and the key for " + mesh + ".",
      "",
      `This window follows the VPS over ${mesh} from here. Leave it open.`,
    ].join("\n"),
    "Your turn: upload and boot",
  );
  if (count > 1) {
    await monitorFleet(reporter, count);
    if (bail(await p.confirm({ message: `Connect all ${count} now: ssh config, agent screens${machine.gh ? ", GitHub" : ""}?` }))) await finishAll(settings, reporter, { github: !!machine.gh, inline: true });
  } else {
    const ready = await monitor(reporter);
    if (!ready.complete) p.log.warn("The VPS is up, but something is missing. `t3os doctor` on it says what.");
    if (bail(await p.confirm({ message: `Connect ${settings.hostname} now: ssh config, agent screens${machine.gh ? ", GitHub login" : ""}?` }))) await finish(settings, reporter, { github: !!machine.gh, inline: true });
  }
  p.outro([pc.green("Ready."), `  ssh ${settings.hostname ?? "<name>"}   (over ${mesh} only)`, "  T3 Code: Settings → Environments, add it over " + mesh].join("\n"));
}

/** My PCs: follow the ones that are installing, or ask one how it is. */
async function myPcs(reporter: TuiReporter): Promise<void> {
  const state = loadState();
  const known = knownPcs();
  let settings: Settings | undefined;
  try {
    settings = loadSettings();
  } catch {
    settings = undefined;
  }
  const options = [
    ...(state.buildId ? [{ value: "@follow", label: "Follow the PCs that are installing" }] : []),
    ...known.map((name) => ({ value: name, label: name, hint: "how it is" })),
  ];
  if (!options.length) {
    p.log.info("No t3os PCs yet. Pick \"Set up a new PC\".");
    return;
  }
  const choice = bail(await p.select({ message: "My PCs", options }));
  if (choice === "@follow") {
    if ((settings?.pcs ?? 1) > 1) await monitorFleet(reporter, settings!.pcs!);
    else await monitor(reporter);
  } else p.note(await status(choice, reporter), choice);
}

export async function interactiveSetup(options: { verbose?: boolean; dryRun?: boolean; custom?: boolean; only?: string[] } = {}): Promise<void> {
  p.intro(pc.bgMagenta(pc.white(options.dryRun ? " t3os installer · dry run " : " t3os installer ")));
  // A dry run saves nothing: keys and passwords typed into it go to a folder that is deleted.
  if (options.dryRun) {
    const scratch = mkdtempSync(join(tmpdir(), "t3os-dry-run-"));
    process.env.T3OS_HOME = scratch;
    process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
  }
  const reporter = new TuiReporter(options.verbose);
  const reading = p.spinner();
  reading.start("Reading this computer");
  const machine = await detect();
  reading.stop(`${machine.user} on ${machine.os === "darwin" ? "macOS" : machine.os}, ${machine.timezone ?? "no time zone"}`);
  try {
    const mode = options.custom
      ? "custom"
      : bail(
          await p.select({
            message: "What do you want to do?",
            options: [
              { value: "setup", label: "Set up a new PC" },
              { value: "mine", label: "My PCs", hint: "follow an install, or see how one is" },
            ],
          }),
        );
    if (mode === "mine") {
      await myPcs(reporter);
      p.outro("Done.");
      return;
    }
    if (!options.dryRun) await installTools(machine);
    if (mode === "custom") {
      await runInstall(await customSettings(machine), machine, reporter, { dryRun: options.dryRun });
      return;
    }
    const { settings, delivery } = await simpleSettings(machine);
    await runInstall(settings, machine, reporter, { dryRun: options.dryRun, delivery, only: options.only });
  } catch (error) {
    if (error instanceof InstallerError) reporter.emit({ type: "error", code: error.code, message: error.message, hint: error.hint });
    else reporter.emit({ type: "error", code: "UNEXPECTED", message: (error as Error).stack ?? String(error) });
    p.outro(pc.red("Stopped."));
    process.exitCode = 1;
  }
}
