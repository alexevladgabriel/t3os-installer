import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextName, parsePc, parseWifi } from "../src/copy";

// What READ_PC prints on a t3os PC (made-up values).
const REPORT = `--settings
T3OS_USER=sam
T3OS_HOSTNAME=t3os-1
T3OS_HOSTNAME_PREFIX=t3os
T3CODE_CHANNEL=nightly
T3OS_INSTALL_PING=0
T3OS_LOCK_PASSWORD=1
--timezone
Europe/Bucharest
--name
Sam Example
--hostname
t3os-1
--keys
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyOne sam@mac
# a comment
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyTwo t3os
--history
{"time":"2026-12-31T16:56:14Z","kind":"install","version":"0.0.9","stage":"alpha","commit":"${"b".repeat(40)}","modified":false,"build":"20261231-165614","by":"installer"}
--tailscale
100.101.102.103
--netbird
yes
https://netbird.example.com
--wifi
        "Sam\u2019s \\"Home\\"":
          password: "pa$$ word"
        "Sam's \\"Home\\"":
          password: "pa$$ word"
--end
`;

describe("reading a t3os PC", () => {
  test("settings, time zone, keys, version, networks and Wi-Fi", () => {
    const pc = parsePc("t3os-1", REPORT);
    expect(pc).toMatchObject({
      hostname: "t3os-1",
      user: "sam",
      fullName: "Sam Example",
      timezone: "Europe/Bucharest",
      fixedName: "t3os-1",
      channel: "nightly",
      installPing: false,
      version: "0.0.9",
      tailscale: true,
      netbird: { url: "https://netbird.example.com" },
      wifi: { ssid: 'Sam’s "Home"', password: "pa$$ word" },
    });
    expect(pc.keys).toHaveLength(2); // not the comment
  });
  test("a PC that is not t3os is refused", () => {
    expect(() => parsePc("box", "--settings\n--hostname\nbox\n--end\n")).toThrow("does not look like a t3os PC");
  });
  test("no Wi-Fi, no NetBird", () => {
    const pc = parsePc("x", REPORT.replace(/--netbird[\s\S]*--end/, "--netbird\n--wifi\n--end"));
    expect(pc.netbird).toBeUndefined();
    expect(pc.wifi).toBeUndefined();
    expect(parseWifi(["nonsense"])).toBeUndefined();
  });
  test("the next free name", () => {
    expect(nextName("t3os-1", [])).toBe("t3os-2");
    expect(nextName("t3os-1", ["t3os-2", "t3os-3"])).toBe("t3os-4");
    expect(nextName("lab", [])).toBe("lab-2");
    expect(nextName("pc9", [])).toBe("pc10");
  });
});

describe("plan --from", () => {
  test("copies the settings, keeps secrets in files, and names what is still needed", () => {
    const home = mkdtempSync(join(tmpdir(), "t3os-copy-"));
    try {
      // A fake ssh that answers like a t3os PC.
      const bin = join(home, "bin");
      mkdirSync(bin);
      writeFileSync(join(home, "report"), REPORT);
      writeFileSync(join(bin, "ssh"), `#!/bin/sh\ncat "${join(home, "report")}"\n`);
      chmodSync(join(bin, "ssh"), 0o755);
      const proc = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli.ts"), "plan", "--agent", "--from", "t3os-1"], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), T3OS_HOME: join(home, "t3os") },
      });
      const events = proc.stdout.toString().trim().split("\n").map((line) => JSON.parse(line));
      const result = events.at(-1);
      expect(result.type, proc.stderr.toString()).toBe("result");
      const { settings, copiedSettings, stillNeeded } = result.data;
      expect(settings).toMatchObject({ hostname: "t3os-2", user: "sam", timezone: "Europe/Bucharest", t3codeChannel: "nightly", installPing: false });
      expect(settings.wifi.ssid).toBe('Sam’s "Home"');
      // the password is in a private file, not in the settings or the events
      expect(proc.stdout.toString()).not.toContain("pa$$ word");
      expect(readFileSync(settings.wifi.passwordFile, "utf8")).toBe("pa$$ word\n");
      expect(statSync(settings.wifi.passwordFile).mode & 0o777).toBe(0o600);
      expect(readFileSync(settings.sshKeysFile, "utf8").trim().split("\n")).toHaveLength(2);
      expect(copiedSettings.join(" ")).toContain("name t3os-2 (that one is t3os-1)");
      expect(stillNeeded.join(" ")).toContain("Tailscale");
      expect(stillNeeded.join(" ")).toContain("NetBird (https://netbird.example.com)");
      expect(existsSync(join(home, "config", "t3os-installer", "t3os.json"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
