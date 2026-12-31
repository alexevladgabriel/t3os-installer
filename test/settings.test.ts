import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonReporter } from "../src/events";
import { type Settings, buildEnv, shellQuote, validate } from "../src/settings";
import { sshConfigWith } from "../src/steps";

const settings: Settings = {
  source: { kind: "fork", repo: "alexevladgabriel/t3os", ref: "feat/netbird" },
  hostname: "t3os-1",
  user: "scai",
  fullName: "Alexandru Vlad (Scai)",
  timezone: "Europe/Bucharest",
  sshKeysFile: "/tmp/keys",
  wifi: { ssid: "Café’s \"home\" #1", passwordFile: "/tmp/wifi" },
  t3codeChannel: "nightly",
  installPing: false,
  layer: "auto",
};

/** How stick/build.sh reads build.env: Python's shlex, one KEY=value per line. */
function readLikeBuildSh(env: string): Record<string, string> {
  const script = `import json, shlex, sys
out = {}
for line in sys.stdin.read().splitlines():
    for word in shlex.split(line, comments=True):
        key, _, value = word.partition("=")
        out[key] = value
print(json.dumps(out))`;
  const proc = Bun.spawnSync(["python3", "-I", "-c", script], { stdin: new Blob([env]) });
  return JSON.parse(proc.stdout.toString());
}

describe("build.env", () => {
  test("stick/build.sh reads back the exact values, also quotes, # and curly apostrophes", () => {
    const read = readLikeBuildSh(buildEnv(settings));
    expect(read).toEqual({
      SSH_KEYS_FILE: "/tmp/keys",
      T3OS_USER: "scai",
      T3OS_NAME: "Alexandru Vlad (Scai)",
      T3OS_HOSTNAME: "t3os-1",
      T3OS_TIMEZONE: "Europe/Bucharest",
      T3CODE_CHANNEL: "nightly",
      WIFI_SSID: "Café’s \"home\" #1",
      WIFI_PASS_FILE: "/tmp/wifi",
      T3OS_INSTALL_PING: "0",
    });
  });
  test("leaves out what is not set, and never holds a secret", () => {
    const env = buildEnv({ ...settings, wifi: undefined, installPing: true });
    expect(env).not.toContain("WIFI");
    expect(env).not.toContain("T3OS_INSTALL_PING");
    expect(env).not.toContain("T3OS_LAYER"); // auto: the release's own layer
    expect(buildEnv({ ...settings, layer: "none" })).toContain("T3OS_LAYER=none\n");
  });
  test("NetBird goes to the build next to Tailscale", () => {
    const read = readLikeBuildSh(
      buildEnv({ ...settings, tailscale: { authKeyFile: "/tmp/ts" }, netbird: { setupKeyFile: "/tmp/nb", managementUrl: "https://netbird.example.com" } }),
    );
    expect(read).toMatchObject({ TS_AUTHKEY_FILE: "/tmp/ts", NB_SETUP_KEY_FILE: "/tmp/nb", NB_MANAGEMENT_URL: "https://netbird.example.com" });
    expect(buildEnv({ ...settings, netbird: { setupKeyFile: "/tmp/nb" } })).not.toContain("NB_MANAGEMENT_URL");
  });
  test("a VPS: T3OS_PRIVATE_ONLY goes to the build", () => {
    expect(readLikeBuildSh(buildEnv({ ...settings, privateOnly: true, netbird: { setupKeyFile: "/tmp/nb" } }))).toMatchObject({ T3OS_PRIVATE_ONLY: "1", NB_SETUP_KEY_FILE: "/tmp/nb" });
    expect(buildEnv(settings)).not.toContain("T3OS_PRIVATE_ONLY");
  });
  test("quotes like shlex.quote", () => {
    expect(shellQuote("plain-value_1.2/x")).toBe("plain-value_1.2/x");
    expect(shellQuote("it's")).toBe(`'it'"'"'s'`);
    expect(shellQuote("")).toBe("''");
  });
});

describe("validate", () => {
  const exists = () => true;
  test("a good plan has no problems", () => expect(validate(settings, exists)).toEqual([]));
  test("names what is wrong in words", () => {
    expect(validate({ ...settings, hostname: "t3os" }, exists)[0]).toContain("several of these PCs");
    expect(validate({ ...settings, hostname: "My PC" }, exists)[0]).toContain("lowercase");
    expect(validate({ ...settings, sshKeysFile: undefined }, exists)[0]).toContain("nobody can log in");
    expect(validate(settings, () => false).join()).toContain("there is no file /tmp/wifi");
    const nb = { setupKeyFile: "/tmp/nb" };
    expect(validate({ ...settings, privateOnly: true }, exists)[0]).toContain("needs a Tailscale or NetBird key");
    expect(validate({ ...settings, privateOnly: true, tailscale: { authKeyFile: "/tmp/ts" } }, exists)).toEqual([]);
    expect(validate({ ...settings, privateOnly: true, netbird: nb, source: { kind: "upstream", repo: "pingdotgg/t3os", ref: "latest" } }, exists).join()).toContain("a VPS needs the fork");
    expect(validate({ ...settings, netbird: nb }, exists)).toEqual([]);
    expect(validate({ ...settings, netbird: nb, source: { kind: "upstream", repo: "pingdotgg/t3os", ref: "latest" } }, exists)[0]).toContain("use the fork");
    expect(validate({ ...settings, netbird: { ...nb, managementUrl: "netbird.example.com" } }, exists)[0]).toContain("https://");
  });
});

describe("ssh config", () => {
  const entry = { name: "t3os-1", address: "192.168.1.50", user: "scai" };
  test("adds the block from the playbook", () => {
    const out = sshConfigWith("Host *\n  AddKeysToAgent yes\n", entry);
    expect(out).toContain("Host *\n  AddKeysToAgent yes\n\nHost t3os-1\n  HostName 192.168.1.50\n  User scai\n  UserKnownHostsFile ~/.config/t3os/known_hosts\n");
  });
  test("changes only the HostName of an existing entry", () => {
    const before = "Host t3os-1\n  HostName 10.0.0.2\n  User scai\n\nHost other\n  HostName 10.0.0.9\n";
    const out = sshConfigWith(before, entry);
    expect(out).toBe(before.replace("10.0.0.2", "192.168.1.50"));
    expect(sshConfigWith(out, entry)).toBe(out); // twice changes nothing
  });
  test("does not take a longer name for this one", () => {
    expect(sshConfigWith("Host t3os-10\n  HostName 10.0.0.2\n", entry)).toContain("Host t3os-1\n  HostName 192.168.1.50");
  });
});

describe("agent mode", () => {
  const run = (...args: string[]) => {
    const home = mkdtempSync(join(tmpdir(), "t3os-installer-"));
    const proc = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli.ts"), ...args], {
      env: { ...process.env, XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), T3OS_HOME: join(home, "t3os") },
    });
    const lines = proc.stdout.toString().trim().split("\n").filter(Boolean);
    return { code: proc.exitCode, events: lines.map((line) => JSON.parse(line)) };
  };
  test("stdout is only JSON events, and a failure says what to do", () => {
    const build = run("build", "--agent");
    expect(build.code).toBe(1);
    expect(build.events.map((e) => e.type)).toEqual(["error", "result"]);
    expect(build.events[0]).toMatchObject({ code: "NO-SETTINGS", hint: expect.stringContaining("plan") });
    expect(build.events[1]).toMatchObject({ command: "build", ok: false });
    for (const event of build.events) expect(Date.parse(event.time)).not.toBeNaN();
  });
  test("flashing needs the label that the user said yes to", () => {
    const flash = run("flash", "--agent", "--drive", "disk99");
    expect(flash.events[0]).toMatchObject({ type: "error", code: "NEEDS-CONFIRMATION" });
  });
  test("plan --vps: only over Tailscale or NetBird, its own host key, and it says that a key is missing", () => {
    const plan = run("plan", "--agent", "--vps", "--name", "vps-test");
    const result = plan.events.at(-1);
    expect(result.data.settings).toMatchObject({ privateOnly: true, hostname: "vps-test", source: { kind: "fork" } });
    expect(result.data.settings.t3osHome).toEndWith("/.config/t3os/vps/vps-test");
    expect(result.data.settings.wifi).toBeUndefined();
    expect(result.data.problems.join()).toContain("needs a Tailscale or NetBird key");
    expect(result.data.plan[0]).toContain("upload to your VPS provider");
  });
  test("no prompts: an agent must name a command", () => {
    const none = run("--agent");
    expect(none.code).toBe(2);
    expect(none.events[0]).toMatchObject({ type: "error", code: "USAGE" });
  });
  test("the demo has every kind of event, and ends with a result", () => {
    const demo = run("demo", "--agent", "--fast");
    expect(demo.code).toBe(0);
    const types = new Set(demo.events.map((e) => e.type));
    for (const type of ["step", "progress", "info", "need", "result"]) expect(types).toContain(type);
    const steps = demo.events.filter((e) => e.type === "step" && e.state === "done").map((e) => e.step);
    expect(steps).toEqual(["source", "download", "build", "flash", "boot", "finish"]);
    expect(demo.events.at(-1)).toMatchObject({ type: "result", command: "demo", ok: true });
  });
  test("JsonReporter writes one line per event", () => {
    const lines: string[] = [];
    const reporter = new JsonReporter((line) => lines.push(line));
    reporter.emit({ type: "progress", step: "download", percent: 34, message: "Ubuntu 26.04 ISO: 946M of 2783M" });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith("\n")).toBe(true);
    expect(JSON.parse(lines[0]!)).toMatchObject({ type: "progress", step: "download", percent: 34 });
  });
});
