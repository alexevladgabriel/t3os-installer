# t3os-installer

Makes a [t3os](https://github.com/pingdotgg/t3os) USB stick and follows the PC until it is
ready. Guided prompts with progress bars for people; one JSON event per line for agents.

It wraps the t3os scripts (`build.sh`, `flash.sh`, `wait.sh`, `desktop.sh`, `github.sh`) and
does not replace them. Everything that erases a disk stays in t3os's own, tested code.

> [!WARNING]
> t3os is alpha, and so is this. The USB drive is erased, and the t3os installer erases the
> disk that you choose on the PC.

## Start

Needs [Bun](https://bun.sh) 1.2 or newer, on macOS or Linux, and `xorriso` (on macOS:
`brew install xorriso`; the installer offers to do it). Nothing else to install or build:

```sh
bunx t3os-installer             # the guided setup
bunx t3os-installer demo        # watch a whole install with made-up steps
bunx t3os-installer --dry-run   # the real prompts, then a pretend install: nothing is built or erased
```

The npm package is one bundled file (about 45 kB) with no dependencies. Or run it from a
checkout: `git clone https://github.com/alexevladgabriel/t3os-installer && cd t3os-installer && bun install && bun src/cli.ts`.

## For people

`bunx t3os-installer` asks a few plain questions; everything else has a good default:

```
◆ What do you want to do?                ● Set up a new PC   ○ My PCs
◆ Make it like a PC you already have?    (only when you have one: same login, keys, Wi-Fi)
◆ How many PCs?                          1
◆ Name of the PC                         t3os-1      (for several: <prefix>-<last 4 of the MAC>)
◆ Does the PC have a disk to keep, like Windows?    No / Yes
◆ Network for the PC                     Wi-Fi "Home" / Only a cable
◆ How does the PC get the installer?     On a USB drive / Over the network
◆ USB drive for the installer            (it gets erased)
```

Then a short plan and one "go". A disk to keep picks the fork, which installs onto the empty
disk by itself and leaves Windows alone (it asks on the PC only when no disk is empty); without
one, the official release is used. **My PCs** follows an install that runs, or
asks a PC how it is.

`t3os-installer --custom` asks for every setting instead: the t3os source and its branch or
release, login, time zone, SSH key, Tailscale and/or NetBird (NetBird's own service or a
self-hosted one), the T3 Code channel, the install ping and the package layer.

After the "go" it shows each step as it happens. An example:

```
◇  t3os 0.0.9 (b0fd5ac) from alexevladgabriel/t3os
■■■■■■■■■■■■■■■■■■■■□□□□□□□□  Ubuntu 26.04 ISO: 1.9G of 2.7G
◇  Ubuntu ISO and package layer are ready
◇  built t3os Alpha Release 0.0.9 (b0fd5ac) (build 20261231-165614)
◇  wrote and verified ... on disk11
│  Your turn: start the PC from the USB drive
◇  2 min  found PC at 192.168.1.50
◇  6 min  installing packages (do not turn the PC off)
◒  11 min  installing dev tools (slow)            [04:12]
```

Downloads are shared: a second build, or a switch between fork and upstream, does not
download the 4 GB again. A `~/t3os` from the t3os setup prompt is reused too.

Secrets never go into the settings or a command line. The prompts save them in
`~/.config/t3os/secrets/` with mode 600, and `t3os-installer secret wifi` does the same on
its own.

### Many PCs at once

Pick "Several PCs" in Custom and say how many. Every PC from that stick names itself
`<prefix>-<last 4 of its MAC>`. You can pick several USB drives: more drives, more PCs
installing at the same time (a drive can go to the next PC when the screen of the last one
goes black). Then one table follows all PCs, and one step connects them all:

```
◇  waiting for 3 PCs: start them from the USB drives
│  2 of 3 PCs done, 1 with something missing
│  ◇ t3os-aa01        192.168.1.51      14 min  ready: ssh sam@t3os-aa01
│  ▲ t3os-bb02        192.168.1.52      16 min  ready: ssh sam@t3os-bb02 (NetBird not joined: ...)
│  ◒ t3os-cc03        192.168.1.53       9 min  installing dev tools (slow)
```

The same as commands: `flash --drive disk11 --drive disk12`, `monitor --count 10`,
`finish --all` (agent screens on 4 PCs at a time, then the GitHub logins one by one).

### Network install (PXE), no USB drive

`t3os-installer serve --count 10` lets the PCs boot the installer from this computer:

1. It takes Ubuntu's signed shim and netboot grub from the ISO's own packages (Secure Boot
   can stay on), and the ISO's kernel and boot menu.
2. dnsmasq answers only network-boot requests (proxy DHCP: your router keeps handing out
   addresses) and serves those files over TFTP.
3. The PC's kernel downloads the ISO over HTTP from here, and t3os installs as from a USB
   drive: the disk menu, then Ubuntu.
4. When the PCs have the installer, the server stops, and the table follows them.

Needs `dnsmasq` (`brew install dnsmasq`, or `apt install dnsmasq`), `sudo` for it, a cable,
network boot turned on in each PC's firmware, and 8 GB of RAM in each PC: it holds the 4 GB
installer in memory while Ubuntu installs. A PC that has the installer is ignored from then on,
so after the install it starts from its disk, also while the server still serves other PCs.

Checked in a virtual PC (QEMU, UEFI): network boot of Ubuntu's signed shim and grub, the ISO
over HTTP, the disk menu with an empty disk and one with data, and Ubuntu copying onto the
empty one while the other stayed unchanged. Not checked yet: dnsmasq's proxy DHCP on a real
network (QEMU has its own DHCP), Secure Boot over the network, and real PCs. **The ISO holds your keys and travels
unencrypted over your network:** it goes only to PCs that network-booted from this server
(by MAC), and only while it runs. Use it on your own network, with keys that work once.

### A VPS, reachable only over Tailscale or NetBird

Answer "It's a VPS" to "How does the PC get the installer?". It asks for Tailscale or NetBird
and a key, gives the VPS its own SSH host key (`~/.config/t3os/vps/<name>`: the ISO goes to
your provider, so it must not open your other PCs), and builds the ISO. You upload it as a
custom ISO and boot the VPS from it, and the installer follows it over the mesh.

On the VPS, the firewall trusts no private network (on a VPS that can be the provider's, with
other customers), mDNS stays off, and SSH from the internet closes as soon as it joined. Until
then SSH stays open with your key only, so a failed join cannot lock you out.

Needs a provider that boots your own ISO and hands out addresses by DHCP, and this computer on
the same Tailscale or NetBird network. Not tried on a real VPS yet.

### Which t3os

| Source | What | When |
|---|---|---|
| `upstream` (default) | The newest [pingdotgg/t3os](https://github.com/pingdotgg/t3os) release, checked against its checksum and GitHub's attestation | The installer takes the only internal disk. Disconnect the others |
| `fork` | [alexevladgabriel/t3os](https://github.com/alexevladgabriel/t3os), branch `installer` (disk menu, NetBird, network installs) | The installer takes the empty disk by itself and keeps Windows on its own; with no empty disk it asks, and a disk with data needs the word ERASE. Can also join NetBird |

A fork checkout has no package layer of its own, so it uses the upstream release's layer of
the same version (checked by the upstream `build.sh`).

## For agents

Read [AGENTS.md](AGENTS.md). In short: the same steps as commands with `--agent`, no prompts,
one JSON event per line on stdout, and the user says yes to the plan and to the USB drive.

```sh
bunx t3os-installer plan --agent --name t3os-1   # writes ~/.config/t3os-installer/t3os.json
bunx t3os-installer build --agent
bunx t3os-installer flash --agent --drive disk11 --expect "USB Flash Disk 16.0 GB" --open-terminal
bunx t3os-installer monitor --agent
bunx t3os-installer finish --agent
```

`bunx t3os-installer demo --agent --fast` prints the events of a whole install, to see their shape.

## Files

| Where | What |
|---|---|
| `~/.config/t3os-installer/t3os.json` | The settings. Paths of secrets, never their values |
| `~/.config/t3os-installer/state.json` | The last build ID, ISO and the PC's address, for flash, monitor and finish |
| `~/.config/t3os-installer/build.env` | What `stick/build.sh` reads |
| `~/.config/t3os/` | t3os's own folder: SSH host key, known_hosts, `secrets/` (mode 600) |
| `~/.cache/t3os-installer/sources/` | The t3os releases and fork checkouts, with the downloads |
| `~/.ssh/t3os` | The login key for t3os PCs, made at the first build if you choose it |

## Check a change

```sh
bun test
bunx tsc --noEmit
bun run build        # dist/cli.js, what the npm package runs
```

`bun publish` runs the typecheck, the tests and the build first (`prepublishOnly`).

## License

[MIT](LICENSE). t3os, Ubuntu and the tools on the PC have their own licenses and terms.
