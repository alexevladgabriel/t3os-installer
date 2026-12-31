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

Run it with no command and pick one:

- **Bootstrapped setup.** Reads this computer like the t3os setup playbook does: your login,
  time zone, Wi-Fi, T3 Code channel, Claude and Codex. It asks only which t3os, the PC's name,
  the network, and the USB drive. Then it shows one plan and waits for your "go".
- **Custom installation.** Every setting, with the same answers as defaults: the source and
  its branch or release, one PC or several, login, time zone, SSH key, Wi-Fi, Tailscale and/or
  NetBird (NetBird's own service or a self-hosted one),
  T3 Code channel, the install ping, and the package layer.
- **Follow a PC that is installing**, and **Check a t3os PC**.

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

### Which t3os

| Source | What | When |
|---|---|---|
| `fork` (default) | [alexevladgabriel/t3os](https://github.com/alexevladgabriel/t3os), branch `feat/netbird` | The installer lists the disks and asks which one. A disk with data needs the word ERASE; the others stay as they are. For a PC that keeps Windows on another disk. Can also join NetBird |
| `upstream` | The newest [pingdotgg/t3os](https://github.com/pingdotgg/t3os) release, checked against its checksum and GitHub's attestation | The installer takes the only internal disk. Disconnect the others |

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
