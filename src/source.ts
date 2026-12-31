// Gets the t3os code that builds the stick, and the 4 GB that it needs.
//
// upstream: a release of pingdotgg/t3os, checked against its .sha256 (and GitHub's
//   attestation when gh is there). Its build.sh downloads the Ubuntu ISO and the package
//   layer and checks both.
// fork: a Git checkout of another repo (default: the fork with the disk menu). A checkout
//   has no package layer, so the downloads come from the upstream release of the same
//   version, and the build gets that layer through T3OS_LAYER.
//
// All downloads stay in the upstream release folder and are hard-linked where needed, so
// switching sources never downloads 4 GB again.

import { copyFileSync, constants, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { InstallerError, type Reporter } from "./events";
import { parseCurlMeter, parseDownloadName } from "./parse";
import { capture, stream } from "./proc";
import { type Settings, paths } from "./settings";

export const ISO_NAME = "ubuntu-26.04-live-server-amd64.iso";
export const LAYER_NAME = "t3os-packages.squashfs";
const UPSTREAM_REPO = "pingdotgg/t3os";

export interface Prepared {
  /** the stick/ folder whose build.sh makes the ISO */
  stickDir: string;
  version: string;
  commit: string;
  /** a package layer file for T3OS_LAYER, when the source has none of its own */
  layer?: string;
}

function readVersion(root: string): { version: string; commit: string } {
  const text = readFileSync(join(root, "VERSION"), "utf8");
  return { version: /^version=(.+)$/m.exec(text)?.[1] ?? "unknown", commit: /^commit=(.+)$/m.exec(text)?.[1] ?? "" };
}

/** "latest" or "v0.0.9" -> "0.0.9" */
export async function upstreamVersion(ref: string): Promise<string> {
  if (ref !== "latest") return ref.replace(/^v/, "");
  const response = await fetch(`https://github.com/${UPSTREAM_REPO}/releases/latest/download/VERSION`);
  if (!response.ok) throw new InstallerError("NO-RELEASE", `cannot read the newest t3os release (HTTP ${response.status})`);
  const version = /^version=(.+)$/m.exec(await response.text())?.[1];
  if (!version) throw new InstallerError("NO-RELEASE", "the newest t3os release has no version");
  return version;
}

async function download(url: string, file: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok) throw new InstallerError("DOWNLOAD-FAILED", `${url}: HTTP ${response.status}`);
  await Bun.write(file, response);
}

async function sha256(file: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

/** The release tarball of pingdotgg/t3os, checked and unpacked. Returns its root folder. */
async function upstreamRelease(version: string, reporter: Reporter): Promise<string | undefined> {
  const folder = join(paths.cache, "sources", `upstream-v${version}`);
  const root = join(folder, "t3os");
  if (existsSync(join(root, "VERSION"))) return root;
  const base = `https://github.com/${UPSTREAM_REPO}/releases/download/v${version}`;
  mkdirSync(join(paths.cache, "sources"), { recursive: true });
  const work = mkdtempSync(join(paths.cache, "sources", ".download-"));
  try {
    const tarball = join(work, "t3os.tar.gz");
    try {
      await download(`${base}/t3os.tar.gz`, tarball);
    } catch {
      return undefined; // no such release
    }
    await download(`${base}/t3os.tar.gz.sha256`, join(work, "sum"));
    const want = readFileSync(join(work, "sum"), "utf8").split(/\s+/)[0];
    const got = await sha256(tarball);
    if (want !== got) throw new InstallerError("BAD-CHECKSUM", `t3os v${version}: the tarball does not match its checksum`);
    reporter.emit({ type: "info", step: "source", message: `t3os v${version}: checksum matches` });
    if (Bun.which("gh")) {
      const attest = await capture(["gh", "release", "verify-asset", `v${version}`, tarball, "--repo", UPSTREAM_REPO]);
      reporter.emit(
        attest.code === 0
          ? { type: "info", step: "source", message: `t3os v${version}: GitHub attestation verified` }
          : { type: "warn", step: "source", message: `t3os v${version}: no GitHub attestation check (${attest.err.split("\n")[0]})` },
      );
    }
    const unpack = join(work, "unpack");
    mkdirSync(unpack);
    const tar = await capture(["tar", "xzf", tarball, "-C", unpack]);
    if (tar.code !== 0 || !existsSync(join(unpack, "t3os", "VERSION")))
      throw new InstallerError("BAD-TARBALL", `cannot unpack t3os v${version}: ${tar.err}`);
    mkdirSync(folder, { recursive: true });
    renameSync(join(unpack, "t3os"), root);
    return root;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** A Git checkout of repo at ref, with no local changes. Returns its root folder. */
async function forkCheckout(repo: string, ref: string): Promise<string> {
  const root = join(paths.cache, "sources", `fork-${repo.replace("/", "-")}`);
  const url = `https://github.com/${repo}.git`;
  const git = (...args: string[]) => capture(["git", "-C", root, ...args]);
  if (!existsSync(join(root, ".git"))) {
    mkdirSync(join(paths.cache, "sources"), { recursive: true });
    const clone = await capture(["git", "clone", "--quiet", "--filter=blob:none", "--no-checkout", url, root]);
    if (clone.code !== 0) throw new InstallerError("CLONE-FAILED", `cannot clone ${repo}: ${clone.err}`);
  }
  const fetched = await git("fetch", "--quiet", "--filter=blob:none", url, ref);
  if (fetched.code !== 0) throw new InstallerError("NO-REF", `${repo} has no branch, tag or commit "${ref}": ${fetched.err}`);
  const checkout = await git("checkout", "--quiet", "--force", "--detach", "FETCH_HEAD");
  if (checkout.code !== 0) throw new InstallerError("CHECKOUT-FAILED", checkout.err);
  await git("clean", "-fdq"); // keeps ignored files, such as stick/.cache with the downloads
  const status = await git("status", "--porcelain");
  if (status.out) throw new InstallerError("DIRTY-CHECKOUT", `${root} has local changes`, "delete that folder and try again");
  return root;
}

/** Hard link, or else a copy-on-write clone, or else a copy. Never replaces a file. */
function share(from: string, to: string): boolean {
  if (!existsSync(from) || existsSync(to)) return false;
  mkdirSync(join(to, ".."), { recursive: true });
  try {
    linkSync(from, to);
  } catch {
    copyFileSync(from, to, constants.COPYFILE_FICLONE);
  }
  return true;
}

/**
 * Runs `build.sh fetch` in an upstream release: the Ubuntu ISO and the package layer, with
 * a progress event for each. Reuses what an earlier `~/t3os` setup already downloaded.
 */
async function fetchDownloads(upstreamRoot: string, reporter: Reporter): Promise<void> {
  const cache = join(upstreamRoot, "stick", ".cache");
  const earlier = join(paths.home, "t3os");
  if (existsSync(join(earlier, "VERSION"))) {
    if (share(join(earlier, "stick", ".cache", ISO_NAME), join(cache, ISO_NAME)))
      reporter.emit({ type: "info", step: "download", message: `reusing the Ubuntu ISO from ${earlier}` });
    if (readVersion(earlier).version === readVersion(upstreamRoot).version &&
        share(join(earlier, "stick", ".cache", LAYER_NAME), join(cache, LAYER_NAME)))
      reporter.emit({ type: "info", step: "download", message: `reusing the package layer from ${earlier}` });
  }
  let item = "downloads";
  const tail: string[] = [];
  const code = await stream(["bash", join(upstreamRoot, "stick", "build.sh"), "fetch"], (line) => {
    const name = parseDownloadName(line);
    if (name) {
      item = name.startsWith("ubuntu") ? "Ubuntu 26.04 ISO" : name.includes("layer") ? "package layer" : name;
      reporter.emit({ type: "progress", step: "download", percent: 0, message: item });
      return;
    }
    const meter = parseCurlMeter(line);
    if (meter) {
      reporter.emit({ type: "progress", step: "download", percent: meter.percent, message: `${item}: ${meter.received} of ${meter.total}` });
      return;
    }
    if (/^\s*%\s+Total|^\s+Dload/.test(line)) return; // curl's header
    tail.push(line);
    reporter.emit({ type: "log", step: "download", line });
  });
  if (code !== 0) {
    throw new InstallerError("FETCH-FAILED", tail.slice(-3).join(" / ") || `build.sh fetch failed (exit ${code})`,
      tail.some((line) => /install these first/.test(line)) ? "install the missing tool, then run it again" : "run it again: downloads resume");
  }
}

export async function prepareSource(settings: Settings, reporter: Reporter): Promise<Prepared> {
  const { source } = settings;
  reporter.emit({ type: "step", step: "source", state: "start", message: `getting t3os from ${source.repo} (${source.ref})` });
  let root: string;
  let upstreamRoot: string | undefined;
  if (source.kind === "upstream") {
    const version = await upstreamVersion(source.ref);
    const release = await upstreamRelease(version, reporter);
    if (!release) throw new InstallerError("NO-RELEASE", `pingdotgg/t3os has no release v${version}`);
    root = upstreamRoot = release;
  } else {
    root = await forkCheckout(source.repo, source.ref);
    // The downloads come from the upstream release of the same version, if there is one.
    upstreamRoot = await upstreamRelease(readVersion(root).version, reporter);
    if (!upstreamRoot) {
      upstreamRoot = await upstreamRelease(await upstreamVersion("latest"), reporter);
      reporter.emit({ type: "warn", step: "source", message: `no upstream release v${readVersion(root).version}: the stick gets no package layer, so first boot takes longer` });
    }
  }
  const { version, commit } = readVersion(root);
  const head = source.kind === "fork" ? (await capture(["git", "-C", root, "rev-parse", "HEAD"])).out : commit;
  reporter.emit({ type: "step", step: "source", state: "done", message: `t3os ${version} (${head.slice(0, 7)}) from ${source.repo}` });

  reporter.emit({ type: "step", step: "download", state: "start", message: "Ubuntu 26.04 and the package layer (about 4 GB)" });
  if (!upstreamRoot) throw new InstallerError("NO-RELEASE", "no upstream release to download Ubuntu with");
  await fetchDownloads(upstreamRoot, reporter);
  const upstreamCache = join(upstreamRoot, "stick", ".cache");
  let layer: string | undefined;
  if (root !== upstreamRoot) {
    share(join(upstreamCache, ISO_NAME), join(root, "stick", ".cache", ISO_NAME));
    const sameVersion = readVersion(upstreamRoot).version === version;
    if (sameVersion && existsSync(join(upstreamCache, LAYER_NAME))) layer = join(upstreamCache, LAYER_NAME);
  }
  reporter.emit({ type: "step", step: "download", state: "done", message: layer || root === upstreamRoot ? "Ubuntu ISO and package layer are ready" : "Ubuntu ISO is ready (no package layer)" });
  return { stickDir: join(root, "stick"), version, commit: head, layer };
}
