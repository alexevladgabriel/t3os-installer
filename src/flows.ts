// The flows for people. Bootstrapped reads this computer and asks for a name, a drive and a
// yes. Custom asks for every setting, with the same answers as defaults. Both end in the
// same plan, the same "go", and the same steps with progress bars and a boot checklist.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { type Drive, type Machine, T3OS_KEY, detect, proposeSettings, usbDrives } from "./detect";
import { knownPcs, readPc, settingsFrom } from "./copy";
import { DEMO_DRIVE, playDemo } from "./demo";
import { InstallerError } from "./events";
import { capture, interactive } from "./proc";
import { type Settings, FORK, UPSTREAM, paths, saveSettings, validate } from "./settings";
import { build, finish, finishAll, flash, monitor, monitorFleet, status } from "./steps";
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
export function describePlan(settings: Settings, machine: Machine, drive?: Drive): { lines: string[]; copied: string[] } {
  const lines = [
    drive ? `USB drive: erase ${drive.label} (${drive.id}) and write the installer` : "USB drive: not chosen yet",
    `t3os: ${settings.source.kind} ${settings.source.repo} at ${settings.source.ref}`,
    settings.source.kind === "fork"
      ? "PC: when a disk has data, its screen lists the disks. You pick the one for t3os; a disk with data needs the word ERASE. The others stay as they are"
      : "PC: the installer erases the one internal disk. Disconnect every disk that you want to keep",
    `Name: ${settings.hostname ?? `${settings.hostnamePrefix ?? "t3os"}-<last 4 of the MAC>`}${(settings.pcs ?? 1) > 1 ? ` (${settings.pcs} PCs, followed in one table)` : ""}, login ${settings.user}, time zone ${settings.timezone}`,
    ...((settings.pcs ?? 1) > 1 && (settings.tailscale || settings.netbird)
      ? [`Keys: ${settings.pcs} PCs join with the same ${[settings.tailscale && "Tailscale", settings.netbird && "NetBird"].filter(Boolean).join(" and ")} key, so it must be reusable. Revoke it when all are in`]
      : []),
    `Network: ${settings.wifi ? `Wi-Fi "${settings.wifi.ssid}", or a cable` : "a cable (Ethernet)"}`,
    settings.tailscale ? "Tailscale: joins your tailnet with the key on the stick" : "Tailscale: not now",
    ...(settings.netbird ? [`NetBird: joins ${settings.netbird.managementUrl ?? "NetBird's own service"} with the setup key on the stick`] : []),
    `SSH: ${settings.sshIdentity === T3OS_KEY ? "a login key just for t3os PCs (~/.ssh/t3os)" : settings.sshKeysFile ? `the keys in ${settings.sshKeysFile}` : `the GitHub keys of ${settings.githubUser}`}`,
    `T3 Code: ${settings.t3codeChannel}`,
    machine.claude.proxyIsLocal
      ? "Claude Code: your proxy here runs on this computer only, so the PC gets its own login (claude setup-token) after the install"
      : machine.claude.proxy
        ? "Claude Code: the PC can use your proxy from here"
        : "Claude Code: sign in on the PC after the install",
    "Codex: signs in on the PC itself",
    settings.installPing ? 'The PC sends one anonymous "install completed" ping' : "No install ping",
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
        { value: "fork", label: `Fork ${FORK.repo}`, hint: "asks which disk (Windows can stay on another one), NetBird, network installs" },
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

/** A new PC with the settings of one that already runs t3os. */
async function copiedSettings(machine: Machine): Promise<Settings> {
  const known = knownPcs();
  let host = known.length
    ? bail(
        await p.select({
          message: "Which t3os PC should the new one be like?",
          options: [...known.map((name) => ({ value: name, label: name })), { value: "", label: "Another one: type its name or address" }],
        }),
      )
    : "";
  if (!host)
    host = bail(await p.text({ message: "Name or address of the t3os PC (as for ssh)", placeholder: "t3os-1", validate: (value) => (value ? undefined : "a name or address") }));
  const reading = p.spinner();
  reading.start(`Reading ${host}`);
  let pc;
  try {
    pc = await readPc(host);
  } catch (error) {
    reading.error(`${host} could not be read`);
    throw error;
  }
  reading.stop(`${host} is ${pc.hostname}, t3os ${pc.version ?? "(unknown version)"}`);
  const { settings, copied, missing } = await settingsFrom(pc, machine.sshHosts, await identityFor(host));
  p.note([...copied.map((line) => `• ${line}`), ...(missing.length ? ["", ...missing.map((line) => `• ${line}`)] : [])].join("\n"), `Copied from ${host}`);
  if (settings.hostname)
    settings.hostname = bail(
      await p.text({
        message: "Name of the new PC",
        defaultValue: settings.hostname,
        placeholder: settings.hostname,
        validate: (value) => (value && !/^[a-z0-9-]+$/.test(value) ? "lowercase letters, digits and dashes" : undefined),
      }),
    );
  if (pc.tailscale && bail(await p.confirm({ message: "That PC is on Tailscale. Give the new one a key too?", initialValue: true })))
    settings.tailscale = { authKeyFile: saveSecret("tailscale", bail(await p.password({ message: "Tailscale auth key (tskey-...)" }))) };
  if (pc.netbird && settings.source.kind === "fork" && bail(await p.confirm({ message: "That PC is on NetBird. Give the new one a setup key too?", initialValue: true })))
    settings.netbird = {
      setupKeyFile: saveSecret("netbird", bail(await p.password({ message: "NetBird setup key (from the dashboard: Setup Keys)" }))),
      ...(pc.netbird.url ? { managementUrl: pc.netbird.url } : {}),
    };
  return settings;
}

async function bootstrappedSettings(machine: Machine): Promise<Settings> {
  const settings = proposeSettings(machine, await chooseSource());
  settings.hostname = bail(
    await p.text({
      message: "Name of the PC",
      defaultValue: settings.hostname,
      placeholder: settings.hostname,
      validate: (value) => (value && !/^[a-z0-9-]+$/.test(value) ? "lowercase letters, digits and dashes" : undefined),
    }),
  );
  settings.wifi = await chooseNetwork(machine);
  return settings;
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
      ? "3. If a disk has data, the screen lists the disks. Pick the empty one for t3os with the arrows, and press Enter twice. A disk with data needs the word ERASE."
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

async function runFleet(settings: Settings, machine: Machine, reporter: TuiReporter, drives: Drive[]): Promise<void> {
  const count = settings.pcs ?? 2;
  await build(settings, reporter);
  p.log.step(`Writing ${drives.length} USB drive${drives.length > 1 ? "s" : ""}. It asks for the password of this computer.`);
  for (const drive of drives) await flash(drive, reporter, { inline: true });
  p.note(
    `${physicalSteps(settings).replace("This window follows the PC from here. Leave it open.", "")}` +
      `Do this on each of the ${count} PCs. A drive can go to the next PC when the screen of the last one goes black.\n\nThis window follows all of them from here, in one table. Leave it open.`,
    `Your turn: start ${count} PCs`,
  );
  const pcs = await monitorFleet(reporter, count);
  const named = pcs.filter((pc) => pc.name !== "t3os" && (pc.state === "ready" || pc.state === "incomplete"));
  const connect = bail(await p.confirm({ message: `Connect all ${named.length} PCs now: ssh config, agent screens${machine.gh ? ", GitHub logins" : ""}?` }));
  if (connect) await finishAll(settings, reporter, { github: !!machine.gh, inline: true });
  p.outro([pc.green(`${named.length} PCs are ready.`), ...named.map((pc) => `  ssh ${pc.name}`), "  T3 Code: Settings → Environments, add each PC"].join("\n"));
}

async function runInstall(settings: Settings, machine: Machine, reporter: TuiReporter, dryRun = false): Promise<void> {
  const problems = validate(settings, willExist);
  if (problems.length) throw new InstallerError("BAD-SETTINGS", problems.join("; "));
  const fleet = (settings.pcs ?? 1) > 1;
  const drives = fleet ? await chooseDrives(dryRun) : [await chooseDrive(dryRun)];
  const drive = drives[0]!;
  const plan = describePlan(settings, machine, drive);
  p.note(`${plan.lines.map((line) => `• ${line}`).join("\n")}\n\n${pc.bold("Copied to the USB drive and the PC:")}\n${plan.copied.map((line) => `  ${line}`).join("\n")}`, "The plan");
  if (fleet) p.log.info(`${settings.pcs} PCs from ${drives.length} USB drive${drives.length > 1 ? "s" : ""}: ${drives.map((d) => d.label).join(", ")}`);
  const go = bail(await p.confirm({ message: `Go? This erases ${drives.map((d) => d.label).join(", ")} and builds the installer`, initialValue: false }));
  if (dryRun) {
    if (!go) return p.cancel("Dry run: nothing was saved, built or erased.");
    p.log.warn("Dry run: from here on nothing is real. No download, no build, no drive, no PC.");
    await playDemo(reporter);
    p.outro(`Dry run done. Run it without --dry-run to set up ${settings.hostname ?? "the PC"} for real.`);
    return;
  }
  saveSettings(settings);
  if (!go) {
    p.cancel("Nothing was erased. Your settings are saved; run it again any time.");
    return;
  }
  if (fleet) return runFleet(settings, machine, reporter, drives);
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
      `  Check it later: t3os-installer status ${name}`,
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

export async function interactiveSetup(options: { verbose?: boolean; dryRun?: boolean } = {}): Promise<void> {
  p.intro(pc.bgMagenta(pc.white(options.dryRun ? " t3os installer · dry run " : " t3os installer ")));
  const reporter = new TuiReporter(options.verbose);
  const reading = p.spinner();
  reading.start("Reading this computer");
  const machine = await detect();
  reading.stop(`${machine.os} ${machine.arch}, ${machine.user}, ${machine.timezone ?? "no time zone"}${machine.gh ? `, GitHub ${machine.gh}` : ""}`);
  const mode = bail(
    await p.select({
      message: "What do you want to do?",
      options: [
        { value: "copy", label: "Copy from another t3os PC", hint: "the same settings as a PC you already have; asks for a name and a drive" },
        { value: "bootstrap", label: "Bootstrapped setup", hint: "reads this computer, asks for a name and a yes" },
        { value: "custom", label: "Custom installation", hint: "choose every setting" },
        { value: "monitor", label: "Follow a PC that is installing" },
        { value: "status", label: "Check a t3os PC" },
      ],
    }),
  );
  try {
    if (mode === "monitor") {
      await monitor(reporter);
      p.outro("Done.");
      return;
    }
    if (mode === "status") {
      const host = bail(await p.text({ message: "Name or address of the PC", placeholder: "t3os-1", defaultValue: "t3os-1" }));
      p.note(await status(host, reporter), host);
      p.outro("Done.");
      return;
    }
    if (!options.dryRun) await installTools(machine);
    const settings = mode === "copy" ? await copiedSettings(machine) : mode === "custom" ? await customSettings(machine) : await bootstrappedSettings(machine);
    await runInstall(settings, machine, reporter, options.dryRun);
  } catch (error) {
    if (error instanceof InstallerError) reporter.emit({ type: "error", code: error.code, message: error.message, hint: error.hint });
    else reporter.emit({ type: "error", code: "UNEXPECTED", message: (error as Error).stack ?? String(error) });
    p.outro(pc.red("Stopped."));
    process.exitCode = 1;
  }
}
