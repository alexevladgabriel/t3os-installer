// The PC's screen during a network install, before t3os draws its own (screen.sh, from the
// early-commands on). The ISO boots with `quiet console=tty9`, so the screen stays black while
// the initramfs downloads 4 GB. A small second initrd, loaded by grub after Ubuntu's, adds a
// casper-premount script: casper runs it once the network is up, right before the download.
// Ubuntu's own files stay as they are (the signed shim, grub and kernel; the initrd is not signed).

/** casper's list of premount scripts, taken from the initrd (it is a shell file that runs each). */
const ORDER = "scripts/casper-premount/ORDER";
const SCRIPT = "scripts/casper-premount/90t3os_screen";
/** casper-bottom runs once the live system is at /root, before it starts. */
const BOTTOM_ORDER = "scripts/casper-bottom/ORDER";
const ISSUE = "scripts/casper-bottom/90t3os_issue";

/**
 * For the minute between the download and the t3os screen, the live system shows its login
 * screen on the first screen. It said "Ubuntu 26.04 LTS ubuntu-server tty1". Now it names t3os
 * (the host name comes from hostname= on the kernel line, see grubConfig).
 */
export function issueScript(): string {
  return `#!/bin/sh
# t3os, made by t3os-installer: the live system's login screen names t3os, not Ubuntu.
[ "$1" = prereqs ] && exit 0
printf '%s\\n\\n%s\\n\\n' "t3os installer" "Starting. The t3os screen comes next by itself. Nothing to press." >/root/etc/issue
`;
}

/**
 * The script that draws the download on the first screen (tty1) and switches to it. It stops
 * when the ISO is all there, or when the download stops, with what to do.
 * busybox sh: stat, pidof, chvt, awk and sleep are in Ubuntu's initrd.
 */
export function downloadScreen(isoBytes: number, server: string): string {
  return `#!/bin/sh
# t3os, made by t3os-installer: shows the network download, so the screen is not black.
[ "$1" = prereqs ] && exit 0
tty=/dev/tty1
total=${isoBytes}
server='${server.replace(/[^0-9A-Za-z.:-]/g, "")}'
file=/$(basename "\${URL:-t3os.iso}")
esc=$(printf '\\033')
off="\${esc}[0m" bold="\${esc}[1m" gray="\${esc}[90m" pink="\${esc}[95m" green="\${esc}[92m" red="\${esc}[97;41m"
gb() { awk -v b="$1" 'BEGIN { printf "%.1f", b / 1e9 }'; }
bar() { awk -v n="$1" 'BEGIN { s = ""; for (i = 0; i < 50; i++) s = s (i < n ? "#" : "."); print s }'; }
draw() { # each argument is a line; home, not clear, so that it does not flicker
  {
    printf '%s\\n  %s\\n\\n' "\${esc}[H\${esc}[?25l" "\${pink}\${bold}t3os\${off}  \${gray}network install from \${server}\${off}\${esc}[K"
    for line in "$@"; do printf '  %s\\n' "$line\${esc}[K"; done
    printf '%s' "\${esc}[J"
  } >"$tty" 2>/dev/null
}
printf '%s' "\${esc}[H\${esc}[2J" >"$tty" 2>/dev/null
chvt 1 2>/dev/null
(
  waited=0
  while :; do
    size=$(stat -c %s "$file" 2>/dev/null || echo 0)
    if [ "$size" -ge "$total" ]; then
      draw "\${green}The installer is here ($(gb "$total") GB).\${off}" "" \\
        "Starting the t3os installer: about a minute." \\
        "The t3os screen comes next by itself. Nothing to press."
      exit 0
    fi
    if pidof wget >/dev/null 2>&1; then
      draw "Downloading the installer: $(gb "$size") of $(gb "$total") GB ($((size * 100 / total))%)" \\
        "[$(bar $((size * 50 / total)))]" "" \\
        "About a minute on a cable. Nothing to press." \\
        "The t3os screen comes next by itself."
    elif [ "$size" -gt 0 ] || [ "$waited" -ge 30 ]; then
      draw "\${red} The download stopped at $(gb "$size") of $(gb "$total") GB \${off}" "" \\
        "Is the installer still running on \${server}? Is the cable in?" \\
        "Restart this PC (hold the power button) and network-boot it again." \\
        "Nothing was written to a disk."
      exit 0
    else
      draw "Asking \${server} for the installer..."
    fi
    waited=$((waited + 1))
    sleep 1
  done
) &
`;
}

// ---------------------------------------------------------------------------------------------
// cpio (newc), the format of an initrd

export interface CpioFile {
  path: string;
  /** with the type bits: 0o100755 a file, 0o040755 a folder */
  mode: number;
  data?: Uint8Array;
}

const hex = (n: number) => n.toString(16).padStart(8, "0");
const pad4 = (n: number) => (4 - (n % 4)) % 4;

/** An uncompressed newc archive. Linux unpacks it after the initrd before it, over its files. */
export function cpio(files: CpioFile[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const enc = new TextEncoder();
  let ino = 1;
  for (const file of [...files, { path: "TRAILER!!!", mode: 0 } as CpioFile]) {
    const name = enc.encode(`${file.path}\0`);
    const data = file.data ?? new Uint8Array();
    const trailer = file.path === "TRAILER!!!";
    const links = trailer ? 1 : (file.mode & 0o170000) === 0o040000 ? 2 : 1;
    // ino mode uid gid nlink mtime filesize devmajor devminor rdevmajor rdevminor namesize check
    const fields = [trailer ? 0 : ino++, file.mode, 0, 0, links, 0, data.length, 0, 0, 0, 0, name.length, 0];
    parts.push(enc.encode(`070701${fields.map(hex).join("")}`), name, new Uint8Array(pad4(110 + name.length)), data, new Uint8Array(pad4(data.length)));
  }
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const text = new TextDecoder();

/** Walks one newc archive from `start`; the data of `path` if it is in it, and where it ends. */
function walkArchive(data: Uint8Array, start: number, path: string): { found?: Uint8Array; end: number } {
  let at = start;
  let found: Uint8Array | undefined;
  while (text.decode(data.subarray(at, at + 6)) === "070701") {
    const field = (i: number) => Number.parseInt(text.decode(data.subarray(at + 6 + i * 8, at + 14 + i * 8)), 16);
    const size = field(6);
    const nameSize = field(11);
    const name = text.decode(data.subarray(at + 110, at + 110 + nameSize - 1));
    const dataAt = at + 110 + nameSize + pad4(110 + nameSize);
    if (name === path) found = data.subarray(dataAt, dataAt + size);
    at = dataAt + size + pad4(size);
    if (name === "TRAILER!!!") break;
  }
  return { found, end: at };
}

/** Archives one after another, with zeros between them; the last copy of `path` wins. */
function walkArchives(data: Uint8Array, path: string, onCompressed?: (rest: Uint8Array) => Uint8Array | undefined): Uint8Array | undefined {
  let pos = 0;
  let found: Uint8Array | undefined;
  while (pos < data.length) {
    while (pos < data.length && data[pos] === 0) pos++;
    if (pos >= data.length) break;
    if (text.decode(data.subarray(pos, pos + 6)) === "070701") {
      const archive = walkArchive(data, pos, path);
      if (archive.end === pos) break;
      found = archive.found ?? found;
      pos = archive.end;
    } else {
      return onCompressed?.(data.subarray(pos)) ?? found;
    }
  }
  return found;
}

/** A file of Ubuntu's initrd: microcode archives, uncompressed, then the main one in zstd. */
export function initrdFile(initrd: Uint8Array, path: string): Uint8Array | undefined {
  return walkArchives(initrd, path, (rest) => {
    if (!(rest[0] === 0x28 && rest[1] === 0xb5 && rest[2] === 0x2f && rest[3] === 0xfd)) return undefined;
    return walkArchives(Bun.zstdDecompressSync(rest), path);
  });
}

/**
 * The second initrd: casper's ORDER with our script added at the end, and the script.
 * Undefined when the initrd has no casper-premount ORDER (then the screen stays as it was).
 */
export function screenInitrd(initrd: Uint8Array, isoBytes: number, server: string): Uint8Array | undefined {
  const order = initrdFile(initrd, ORDER);
  if (!order) return undefined;
  const enc = new TextEncoder();
  const append = (list: Uint8Array, script: string) => {
    const before = text.decode(list);
    const line = `/${script} "$@"\n[ -e /conf/param.conf ] && . /conf/param.conf\n`;
    return enc.encode(!before || before.endsWith("\n") ? before + line : `${before}\n${line}`);
  };
  const files: CpioFile[] = [
    { path: "scripts", mode: 0o040755 },
    { path: "scripts/casper-premount", mode: 0o040755 },
    { path: ORDER, mode: 0o100644, data: append(order, SCRIPT) },
    { path: SCRIPT, mode: 0o100755, data: enc.encode(downloadScreen(isoBytes, server)) },
  ];
  const bottom = initrdFile(initrd, BOTTOM_ORDER);
  if (bottom)
    files.push(
      { path: "scripts/casper-bottom", mode: 0o040755 },
      { path: BOTTOM_ORDER, mode: 0o100644, data: append(bottom, ISSUE) },
      { path: ISSUE, mode: 0o100755, data: enc.encode(issueScript()) },
    );
  return cpio(files);
}
