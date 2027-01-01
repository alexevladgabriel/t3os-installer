#!/usr/bin/env bun
// t3os-installer: makes a t3os USB stick and follows the PC until it is ready.
// People: run it with no command, and pick Bootstrapped or Custom.
// Agents: run each command with --agent, read one JSON event per line. See AGENTS.md.

import { parseArgs } from "node:util";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { detect, proposeSettings, usbDrives } from "./detect";
import { InstallerError, JsonReporter, type Reporter } from "./events";
import { readPc, settingsFrom } from "./copy";
import { playDemo, playFleetDemo } from "./demo";
import { serve } from "./pxe";
import { describePlan, interactiveSetup, physicalSteps, willExist } from "./flows";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Settings, FORK, UPSTREAM, applyT3osHome, loadSettings, loadState, paths, saveSettings, validate } from "./settings";
import { build, finish, finishAll, finishTarget, flash, monitor, monitorFleet, status } from "./steps";
import { TuiReporter, bytes } from "./ui";
import pkg from "../package.json";

const HELP = `t3os-installer ${pkg.version}: make a t3os USB stick and follow the PC until it is ready

People:
  t3os-installer                     set up a new PC: a few simple questions
  t3os-installer --custom            the same, with every setting (Tailscale, NetBird, ...)
  t3os-installer --dry-run           the same prompts; then a pretend install, nothing real
  t3os-installer demo [--fast]       watch a whole install with made-up steps
                [--count N] [--serve]  several PCs, or a network install, with made-up steps

Steps (people and agents; add --agent for one JSON event per line):
  plan    [--from HOST]              copy the settings of a t3os PC you already have
          [--vps]                    a VPS: reachable only over Tailscale or NetBird (add a key)
          [--source upstream|fork] [--repo owner/name] [--ref REF] [--name NAME] [--out FILE]
          read this computer and write the settings (default ${paths.settings.replace(paths.home, "~")})
  drives  list the USB drives that can take the installer
  build   [--config FILE]            download Ubuntu and the package layer, build the ISO
  flash   --drive ID --expect LABEL  erase that USB drive and write the ISO
          [--open-terminal]          agents: open the command in Terminal.app (macOS)
          (several drives: repeat --drive and --expect, in the same order)
  monitor [--build ID] [--user U] [--name N]   follow first boot until the PC is ready
          [--count N]                follow N PCs from one stick at once, in one table
  finish  [--config FILE] [--no-github]        ssh config, agent screens, GitHub login
          [--all]                    every PC that monitor --count found
  serve   [--count N] [--port 8080] [--interface en0] [--mac 00-00-5E-00-53-01] [--open] [--no-monitor] [--open-terminal]
          network install (PXE): PCs boot the installer from this computer, no USB drive.
          Needs dnsmasq and a cable. Then follows the N PCs like monitor --count
  status  HOST                       what a t3os PC says about itself
  secret  wifi|tailscale|netbird|claude  people: type a secret with hidden input; saved with mode 600
          in ~/.config/t3os/secrets/, never in a chat or a command line

Options:
  --agent      no prompts; JSON events on stdout (see AGENTS.md)
  --verbose    show every line of the t3os scripts
  --dry-run    prompts only: nothing is saved, built, written or erased
  --help, --version
`;

function sourceFrom(values: Record<string, unknown>): Settings["source"] {
  const kind = (values.source as string | undefined) ?? "upstream";
  if (kind !== "fork" && kind !== "upstream") throw new InstallerError("USAGE", "--source is fork or upstream");
  const base = kind === "fork" ? FORK : UPSTREAM;
  return { kind, repo: (values.repo as string | undefined) ?? base.repo, ref: (values.ref as string | undefined) ?? base.ref };
}

async function plan(values: Record<string, unknown>, reporter: Reporter): Promise<void> {
  reporter.emit({ type: "step", step: "detect", state: "start", message: "reading this computer" });
  const machine = await detect();
  reporter.emit({ type: "step", step: "detect", state: "done", message: `${machine.os} ${machine.arch}, ${machine.user}` });
  let settings = proposeSettings(machine, sourceFrom(values));
  let fromPc: { copied: string[]; missing: string[] } | undefined;
  if (values.from) {
    const host = values.from as string;
    reporter.emit({ type: "step", step: "detect", state: "start", message: `reading ${host}` });
    const pc = await readPc(host);
    const from = await settingsFrom(pc, machine.sshHosts, undefined, values.source ? sourceFrom(values) : undefined);
    settings = from.settings;
    fromPc = { copied: from.copied, missing: from.missing };
    reporter.emit({ type: "step", step: "detect", state: "done", message: `${host} is ${pc.hostname}, t3os ${pc.version ?? "(unknown version)"}` });
  }
  if (values.name) settings.hostname = values.name as string;
  if (values.vps) {
    // A VPS: reachable only over Tailscale or NetBird, with its own SSH host key.
    settings.privateOnly = true;
    settings.source = { ...FORK, ...(values.ref ? { ref: values.ref as string } : {}) };
    settings.wifi = undefined;
    settings.t3osHome = `${paths.home}/.config/t3os/vps/${settings.hostname ?? settings.hostnamePrefix ?? "1"}`;
  }
  const problems = validate(settings, willExist);
  const file = saveSettings(settings, (values.out as string | undefined) ?? paths.settings);
  const { lines, copied } = describePlan(settings, machine);
  if (!reporter.agent) {
    p.note(`${lines.map((line) => `• ${line}`).join("\n")}\n\n${pc.bold("Copied:")} ${copied.join(", ")}\n${pc.dim(`settings: ${file}`)}`, "The plan");
    for (const problem of problems) p.log.warn(problem);
  }
  reporter.emit({
    type: "result",
    command: "plan",
    ok: problems.length === 0,
    data: {
      settingsFile: file,
      settings,
      ...(fromPc ? { copiedFrom: values.from, copiedSettings: fromPc.copied, stillNeeded: fromPc.missing } : {}),
      plan: lines,
      copied,
      problems,
      drives: machine.drives,
      wifiNetworks: machine.wifi,
      machine: {
        os: machine.os,
        arch: machine.arch,
        user: machine.user,
        timezone: machine.timezone,
        github: machine.gh,
        tailscale: machine.tailscale,
        claude: { proxyIsLocal: machine.claude.proxyIsLocal, hasProxy: !!machine.claude.proxy, apiKey: machine.claude.apiKey },
        codex: machine.codex,
        missingTools: machine.missingTools,
        earlierDownloads: !!machine.earlierDownloads,
      },
      next: "Show the plan to the user. Ask only for the PC's name and a yes for the USB drive, then run build.",
    },
  });
}

async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        agent: { type: "boolean" },
        verbose: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean" },
        config: { type: "string" },
        out: { type: "string" },
        source: { type: "string" },
        repo: { type: "string" },
        ref: { type: "string" },
        name: { type: "string" },
        drive: { type: "string", multiple: true },
        expect: { type: "string", multiple: true },
        count: { type: "string" },
        all: { type: "boolean" },
        port: { type: "string" },
        interface: { type: "string" },
        mac: { type: "string", multiple: true },
        open: { type: "boolean" },
        serve: { type: "boolean" },
        "no-monitor": { type: "boolean" },
        from: { type: "string" },
        vps: { type: "boolean" },
        "open-terminal": { type: "boolean" },
        build: { type: "string" },
        user: { type: "string" },
        "no-github": { type: "boolean" },
        "dry-run": { type: "boolean" },
        custom: { type: "boolean" },
        fast: { type: "boolean" },
      },
    });
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${HELP}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) return process.stdout.write(HELP), 0;
  if (values.version) return process.stdout.write(`${pkg.version}\n`), 0;
  const [command, ...rest] = positionals;
  const agent = !!values.agent;
  const reporter: Reporter = agent ? new JsonReporter() : new TuiReporter(values.verbose);

  if (!command) {
    if (agent) {
      reporter.emit({ type: "error", code: "USAGE", message: "agents run one command at a time: plan, build, flash, monitor, finish", hint: "see AGENTS.md" });
      return 2;
    }
    if (!process.stdin.isTTY) return process.stdout.write(HELP), 2;
    await interactiveSetup({ verbose: values.verbose, dryRun: values["dry-run"], custom: values.custom, only: macs(values.mac) });
    return Number(process.exitCode ?? 0);
  }

  try {
    if (["build", "flash", "monitor", "finish", "serve"].includes(command)) {
      try {
        applyT3osHome(loadSettings(values.config));
      } catch {
        // no settings yet: the commands say so themselves
      }
    }
    switch (command) {
      case "plan":
        await plan(values, reporter);
        break;
      case "drives": {
        const drives = await usbDrives();
        if (!agent) for (const drive of drives) p.log.info(`${drive.id}  ${drive.label}  (${bytes(drive.bytes)})`);
        if (!agent && !drives.length) p.log.warn("no USB drive is plugged in");
        reporter.emit({ type: "result", command, ok: true, data: { drives } });
        break;
      }
      case "build": {
        const state = await build(loadSettings(values.config), reporter);
        reporter.emit({ type: "result", command, ok: true, data: state });
        break;
      }
      case "flash": {
        const ids = values.drive ?? [];
        if (!ids.length) throw new InstallerError("USAGE", "--drive is missing", "t3os-installer drives lists them");
        const labels = [...(values.expect ?? [])];
        if (labels.length && labels.length !== ids.length)
          throw new InstallerError("USAGE", "give one --expect for each --drive, in the same order");
        if (!labels.length) {
          if (agent) throw new InstallerError("NEEDS-CONFIRMATION", "--expect is missing: the label of the drive that the user said yes to", "run drives, show the user the drives, then pass one --expect LABEL for each --drive");
          const drives = await usbDrives();
          for (const id of ids) {
            const drive = drives.find((candidate) => candidate.id === id);
            if (!drive) throw new InstallerError("NO-DRIVE", `${id} is not a USB drive`);
            const yes = await p.confirm({ message: `Erase ${drive.label} (${drive.id})?`, initialValue: false });
            if (yes !== true) return 1;
            labels.push(drive.label);
          }
        }
        // One drive after the other: writing two at once only shares the USB bus.
        for (const [i, id] of ids.entries()) await flash({ id, label: labels[i]! }, reporter, { inline: !agent, openTerminal: values["open-terminal"] });
        if (agent) {
          let settings: Settings | undefined;
          try {
            settings = loadSettings(values.config);
          } catch {
            settings = undefined;
          }
          reporter.emit({ type: "need", need: "physical", message: settings ? physicalSteps(settings) : "Start the PC from the USB drive." });
        }
        reporter.emit({ type: "result", command, ok: true });
        break;
      }
      case "monitor": {
        const override = Object.fromEntries(
          Object.entries({ buildId: values.build, user: values.user, hostname: values.name }).filter(([, value]) => value !== undefined),
        );
        const count = values.count ? Number(values.count) : undefined;
        if (count !== undefined && !(Number.isInteger(count) && count > 0)) throw new InstallerError("USAGE", "--count is a number of PCs, such as 10");
        if (count) {
          const pcs = await monitorFleet(reporter, count, override);
          reporter.emit({ type: "result", command, ok: true, data: { pcs: pcs.map(({ name, address, state, step }) => ({ name, address, state, step })) } });
          break;
        }
        const ready = await monitor(reporter, override);
        reporter.emit({ type: "result", command, ok: true, data: ready });
        break;
      }
      case "finish": {
        const settings = loadSettings(values.config);
        const github = !values["no-github"] && !!Bun.which("gh");
        if (values.all) {
          const result = await finishAll(settings, reporter, { github, inline: !agent });
          reporter.emit({ type: "result", command, ok: result.failed.length === 0, data: result });
          if (result.failed.length) return 1;
          break;
        }
        await finish(settings, reporter, { github, inline: !agent });
        reporter.emit({ type: "result", command, ok: true, data: { host: finishTarget(settings.hostname, loadState())?.name } });
        break;
      }
      case "serve": {
        const state = loadState();
        if (!state.iso) throw new InstallerError("NO-BUILD", "nothing to serve", "run the build first");
        let settings: Settings | undefined;
        try {
          settings = loadSettings(values.config);
        } catch {
          settings = undefined;
        }
        const count = Number(values.count ?? settings?.pcs ?? 1);
        const port = Number(values.port ?? 8080);
        if (!Number.isInteger(count) || count < 1) throw new InstallerError("USAGE", "--count is a number of PCs, such as 10");
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new InstallerError("USAGE", "--port is a port number, such as 8080");
        if (!agent) {
          p.note(
            [
              `Network install for ${count} PC${count > 1 ? "s" : ""}, from this computer.`,
              "",
              `The installer holds the SSH host key${settings?.wifi ? ", the Wi-Fi password" : ""}${settings?.tailscale ? ", the Tailscale key" : ""}${settings?.netbird ? ", the NetBird key" : ""}.`,
              values.open
                ? "With --open, anyone on this network who asks gets it while the server runs."
                : "It goes only to PCs that network-booted from this server, but it travels unencrypted over the network.",
              "Use it on your own network, with a cable. It stops by itself when the PCs have the installer.",
              "",
              "dnsmasq needs the password of this computer (sudo).",
            ].join("\n"),
            "Before it starts",
          );
          const yes = await p.confirm({ message: "Start the network install?", initialValue: false });
          if (yes !== true) return 1;
        }
        const { pcs, stop } = await serve(reporter, { iso: state.iso, count, port, iface: values.interface, only: macs(values.mac), open: !!values.open, inline: !agent, openTerminal: values["open-terminal"] });
        reporter.emit({ type: "info", step: "serve", message: `${pcs.length} PCs have the installer: ${pcs.join(", ")}` });
        if (!values["no-monitor"]) {
          // the server stays up meanwhile: the PCs report their install steps to it
          const fleet = await monitorFleet(reporter, count, {}, true).finally(stop);
          reporter.emit({ type: "result", command, ok: true, data: { served: pcs, pcs: fleet.map(({ name, address, state, step }) => ({ name, address, state, step })) } });
        } else {
          stop();
          reporter.emit({ type: "result", command, ok: true, data: { served: pcs } });
        }
        break;
      }
      case "status": {
        const host = rest[0] ?? loadState().hostname;
        if (!host) throw new InstallerError("USAGE", "status needs the name or address of a PC");
        const text = await status(host, reporter);
        if (!agent) p.note(text, host);
        reporter.emit({ type: "result", command, ok: true, data: { host, info: text } });
        break;
      }
      case "demo": {
        if (!agent) p.intro(pc.bgMagenta(pc.white(" t3os installer · demo ")));
        if (!agent) p.log.warn("A demo: made-up steps, nothing real happens.");
        if (values.count || values.serve) await playFleetDemo(reporter, { count: Number(values.count ?? 3), serve: !!values.serve, fast: values.fast });
        else await playDemo(reporter, { fast: values.fast });
        if (!agent) p.outro("That was a demo. Run t3os-installer to set up a PC.");
        reporter.emit({ type: "result", command, ok: true, data: { demo: true } });
        break;
      }
      case "secret": {
        const name = rest[0];
        if (!name || !/^(wifi|tailscale|netbird|claude)$/.test(name)) throw new InstallerError("USAGE", "secret wifi, tailscale, netbird or claude");
        if (agent || !process.stdin.isTTY)
          throw new InstallerError("NEEDS-USER", "a secret is typed by the user, in their own terminal", `ask the user to run: t3os-installer secret ${name}`);
        const value = await p.password({ message: `${name} (hidden; saved in ${join(paths.secrets, name).replace(paths.home, "~")})` });
        if (p.isCancel(value) || !value) return 1;
        mkdirSync(paths.secrets, { recursive: true, mode: 0o700 });
        writeFileSync(join(paths.secrets, name), `${value}\n`, { mode: 0o600 });
        p.log.success(`saved. Put "${join(paths.secrets, name)}" in t3os.json, not the value.`);
        break;
      }
      default:
        throw new InstallerError("USAGE", `unknown command "${command}"`, "t3os-installer --help");
    }
    return 0;
  } catch (error) {
    const known = error instanceof InstallerError;
    reporter.emit({
      type: "error",
      code: known ? error.code : "UNEXPECTED",
      message: known ? error.message : ((error as Error).stack ?? String(error)),
      hint: known ? error.hint : undefined,
    });
    if (agent) reporter.emit({ type: "result", command, ok: false });
    return known && error.code === "USAGE" ? 2 : 1;
  }
}

process.exit(await main(Bun.argv.slice(2)));

/** --mac 00-00-5E-00-53-01 (Windows) or 00:00:5e:00:53:01: the PCs a network install answers. */
function macs(list: string[] | undefined): string[] {
  return (list ?? []).map((mac) => {
    const normal = mac.trim().toLowerCase().replaceAll("-", ":");
    if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(normal)) throw new InstallerError("USAGE", `--mac ${mac} is not a MAC address`, "like 00-00-5E-00-53-01, as Windows shows it");
    return normal;
  });
}
