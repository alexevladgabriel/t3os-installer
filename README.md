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
│  ◇ t3os-aa01        192.168.1.51      14 min  ready: ssh t3os-aa01 works after finish
│  ▲ t3os-bb02        192.168.1.52      16 min  ready: ssh t3os-bb02 works after finish (NetBird not joined: ...)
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
4. When the PCs have the installer, dnsmasq stops. The HTTP server stays up while they
   install: with a fork ISO, each PC reports the step that its screen shows, and the table
   shows it (`2 of 4 · Copying files: 1.2 of about 5.0 GB`). It stops when the PCs are ready.

`--mac 00-00-5E-00-53-01` (the MAC as Windows shows it, repeatable) answers only those PCs;
every other PC on the network boots as it always does.

Needs `dnsmasq` (`brew install dnsmasq`, or `apt install dnsmasq`), `sudo` for it, a cable,
network boot turned on in each PC's firmware, and 8 GB of RAM in each PC: it holds the 4 GB
installer in memory while Ubuntu installs. A PC that has the installer is ignored from then on,
so after the install it starts from its disk, also while the server still serves other PCs.

**What the PC shows.** The screen is never black. GRUB's menu counts down by itself, then
says what it loads:

![The network boot menu: Install t3os over the network, asks before erasing a disk](docs/images/network-1-menu.png)

![GRUB: loading the start files from this computer](docs/images/network-2-loading.png)

The download of the installer, then the t3os screen by itself:

![Downloading the installer: 1.4 of 3.1 GB (43%), with a bar](docs/images/network-3-download.png)

![The installer is here. Starting the t3os installer](docs/images/network-4-installer-here.png)

![t3os installer: starting, the t3os screen comes next by itself](docs/images/network-4b-starting.png)

![The t3os screen: Install t3os on the empty disk, leave the network cable in](docs/images/network-5-t3os-screen.png)

When the download breaks (the server stopped, the cable came out), the PC says where and what
to do, and nothing was written to a disk:

![The download stopped at 1.0 of 4.1 GB, restart the PC and network-boot it again](docs/images/network-6-download-stopped.png)

These screens come from a small second initrd that `serve` adds next to Ubuntu's: a casper
script draws the download on the first screen, and another one names t3os on the live system's
login screen (it said "Ubuntu 26.04 LTS ubuntu-server"), with `hostname=t3os-installer` on the
kernel line. Ubuntu's signed shim, grub and kernel are unchanged. After the install, the PC's
boot menu lists "t3os", not "ubuntu" (fork ISOs). The screenshots are from a virtual PC.

Checked on a real PC: network boot over real dnsmasq proxy DHCP on a home network, the 4 GB
ISO over HTTP, and t3os installed onto the empty NVMe next to Windows, which stayed unchanged.
Checked in a virtual PC (QEMU, UEFI): everything above, the disk menu with an empty disk and
one with data, and the PC's step reports. Not checked yet: many PCs at once. **The ISO holds
your keys and travels unencrypted over your network:** it goes only to PCs that network-booted
from this server (by MAC), and only while it runs. Use it on your own network, with keys that
work once.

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
