import { describe, expect, test } from "bun:test";
import { MemoryReporter } from "../src/events";
import { type Reply, finalState, followFleet, forThisComputer, parseReply } from "../src/fleet";

const reply = (build: string, name: string, step: string, end = ""): Reply => parseReply(`${build}\n${name}\n${step}${end}`)!;

/** A pretend network: each round, each address answers the next reply of its script. */
function network(scripts: Record<string, (Reply | undefined)[]>) {
  const round: Record<string, number> = {};
  let clock = 0;
  return {
    discover: async () => Object.keys(scripts).filter((address) => (round[address] ?? 0) < scripts[address]!.length || scripts[address]!.at(-1)),
    probe: async (address: string) => {
      const script = scripts[address] ?? [];
      const i = Math.min(round[address] ?? 0, script.length - 1);
      round[address] = (round[address] ?? 0) + 1;
      return script[i];
    },
    now: () => (clock += 60_000), // a minute per call
  };
}

describe("the probe of wait.sh", () => {
  test("reads build, name, step, and the last restart", () => {
    expect(parseReply("b1\nt3os-a1b2\ninstalling packages\n")).toEqual({ build: "b1", name: "t3os-a1b2", step: "installing packages", restarted: false, earlier: false });
    expect(parseReply("b1\nbox\nready: ssh sam@box\nearlier\nrestarted")).toMatchObject({ restarted: true, earlier: true });
    expect(parseReply("")).toBeUndefined();
  });
  test("ready, or ready with something missing, like wait.sh", () => {
    expect(finalState(reply("b", "x", "ready: ssh a@x", "\nrestarted"))).toBe("ready");
    expect(finalState(reply("b", "x", "ready: ssh a@x (NetBird not joined: setup key is invalid)", "\nrestarted"))).toBe("incomplete");
    expect(finalState(reply("b", "x", "ready: ssh a@x (Tailscale not joined: invalid key)", "\nrestarted"))).toBe("incomplete");
    expect(finalState(reply("b", "x", "ready: ssh a@x"))).toBe("installing"); // the last restart is still to come
  });
});

describe("forThisComputer", () => {
  test("the PC's ssh line says that its name works here after finish", () => {
    expect(forThisComputer("ready: ssh sam@t3os-aa01 (only over Tailscale or NetBird)")).toBe("ready: ssh t3os-aa01 works after finish (only over Tailscale or NetBird)");
    expect(forThisComputer("incomplete, docker failed (see /var/lib/t3os/docker.log): ssh sam@box")).toBe("incomplete, docker failed (see /var/lib/t3os/docker.log): ssh box works after finish");
    expect(forThisComputer("installing packages")).toBe("installing packages");
  });
});

describe("followFleet", () => {
  test("follows three PCs at once: named late, one missing NetBird, one with a new address", async () => {
    const r = (name: string, step: string, end = "") => reply("build-1", name, step, end);
    const net = network({
      "192.0.2.51": [r("t3os", "first boot pending"), r("t3os-aa01", "installing packages"), r("t3os-aa01", "ready: ssh sam@t3os-aa01", "\nrestarted")],
      "192.0.2.52": [r("t3os", "first boot pending"), r("t3os-bb02", "installing dev tools (slow)"), r("t3os-bb02", "ready: ssh sam@t3os-bb02 (NetBird not joined: setup key is invalid)", "\nrestarted")],
      // after its restart this one answers at .63 instead of .53
      "192.0.2.53": [r("t3os-cc03", "installing packages"), undefined, undefined, undefined, undefined],
      "192.0.2.63": [undefined, undefined, undefined, r("t3os-cc03", "ready: ssh sam@t3os-cc03", "\nrestarted")],
      "192.0.2.99": [reply("other-build", "someone-else", "ready: ssh x@y", "\nrestarted")],
    });
    const reporter = new MemoryReporter();
    const pcs = await followFleet(reporter, { buildId: "build-1", count: 3, interval: 0, ...net });
    const final = Object.fromEntries(pcs.map((pc) => [pc.name, [pc.address, pc.state]]));
    expect(final).toEqual({
      "t3os-aa01": ["192.0.2.51", "ready"],
      "t3os-bb02": ["192.0.2.52", "incomplete"],
      "t3os-cc03": ["192.0.2.63", "ready"],
    });
    const events = reporter.events.filter((e) => e.type === "pc");
    expect(events.some((e) => e.type === "pc" && e.pc === "someone-else")).toBe(false);
    expect(events.some((e) => e.type === "pc" && e.pc === "t3os-cc03" && e.state === "lost")).toBe(true);
    expect(events.filter((e) => e.type === "pc" && e.pc === "t3os").length).toBe(2); // before their names
    const last = events.findLast((e) => e.type === "pc" && e.pc === "t3os-aa01");
    expect(last?.type === "pc" && last.step).toBe("ready: ssh t3os-aa01 works after finish");
  });

  test("a PC that was ready before counts, and the time limit ends it", async () => {
    const net = network({ "192.0.2.51": [reply("b", "t3os-aa01", "ready: ssh sam@t3os-aa01", "\nearlier\nrestarted")] });
    const pcs = await followFleet(new MemoryReporter(), { buildId: "b", count: 1, interval: 0, ...net });
    expect(pcs.map((pc) => pc.state)).toEqual(["ready"]);
    const slow = network({ "192.0.2.51": [reply("b", "t3os-aa01", "installing packages")] });
    const partial = await followFleet(new MemoryReporter(), { buildId: "b", count: 2, interval: 0, timeoutMinutes: 10, ...slow });
    expect(partial.map((pc) => pc.state)).toEqual(["installing"]);
  });
});
