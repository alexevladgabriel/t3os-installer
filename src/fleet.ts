// Follows many PCs from one stick at once. stick/wait.sh follows one PC by design: it takes
// the first new PC that it finds. Here, every PC with our build ID counts.
//
// Discovery is t3os's own stick/find.sh (by the build's SSH host key, on the tailnet and the
// LAN). The probe is the same SSH command as `ask` in stick/wait.sh: build ID, host name,
// the step on the PC's screen, and "restarted" after first boot's last restart. Keep the two
// in step when wait.sh changes.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Reporter } from "./events";
import { capture } from "./proc";
import { expandHome, paths } from "./settings";

export interface Reply {
  build: string;
  name: string;
  step: string;
  restarted: boolean;
  /** ready before this follow started */
  earlier: boolean;
}

export type PcState = "installing" | "ready" | "incomplete" | "lost";

export interface Pc {
  /** host name once first boot gave it one; until then "t3os" */
  name: string;
  address: string;
  step: string;
  state: PcState;
  firstSeen: number;
  misses: number;
}

/** The reply of the probe: build ID, host name, step, then maybe "earlier" and "restarted". */
export function parseReply(text: string): Reply | undefined {
  const lines = text.replace(/\r/g, "").split("\n");
  const [build, name, step = ""] = lines;
  if (!build?.trim() || !name?.trim()) return undefined;
  const rest = lines.slice(3).map((line) => line.trim());
  return { build: build.trim(), name: name.trim(), step: step.trim(), restarted: rest.includes("restarted"), earlier: rest.includes("earlier") };
}

/** Ready, or ready with something missing: the same rule as wait.sh. */
export function finalState(reply: Reply): PcState {
  if (!reply.restarted) return "installing";
  return reply.step.startsWith("ready: ") && !/(Tailscale|NetBird) not joined/.test(reply.step) ? "ready" : "incomplete";
}

/**
 * The PC's screen ends with "ssh <user>@<name>", which works on the PC's own network name.
 * This computer knows that name only after finish writes ~/.ssh/config, so say that.
 */
export function forThisComputer(step: string): string {
  return step.replace(/\bssh \S+@(\S+)/, "ssh $1 works after finish");
}

const REMOTE = (since: number) => `
cat /etc/t3os/build-id; hostname; echo "$(sed -n "s/^  t3os: //p" /etc/issue /etc/issue.d/t3os.issue)"
if [ -e /var/lib/t3os/done ] && [ "$(systemctl show -p ConditionResult --value t3os-firstboot)" = no ]; then
  [ "$(cut -d. -f1 /proc/uptime)" -le ${since} ] || echo earlier
  echo restarted
fi`;

export type Probe = (address: string) => Promise<Reply | undefined>;
export type Discover = () => Promise<string[]>;

export function sshProbe(user: string, identity: string | undefined, started: number): Probe {
  const known = join(paths.t3osHome, "known_hosts");
  return async (address) => {
    const since = Math.round((Date.now() - started) / 1000) + 30;
    const args = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=5", "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${known}`];
    const key = identity && expandHome(identity);
    if (key && existsSync(key)) args.push("-i", key);
    // A PC with a busy disk can take the connection and then say nothing: stop after 30 s.
    const run = capture([...args, `${user}@${address}`, REMOTE(since)]);
    const reply = await Promise.race([run, Bun.sleep(30_000).then(() => undefined)]);
    return reply && reply.code === 0 ? parseReply(reply.out) : undefined;
  };
}

export function findScript(stickDir: string): Discover {
  return async () => {
    const found = await capture(["bash", join(stickDir, "find.sh")]);
    return found.out.split("\n").map((line) => line.split(" ")[0] ?? "").filter((address) => /^[\d.:a-f]+$/i.test(address));
  };
}

async function limited<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await work(items[i]!);
      }
    }),
  );
  return results;
}

export interface FleetOptions {
  buildId: string;
  count: number;
  probe: Probe;
  discover: Discover;
  /** seconds between rounds (10 like wait.sh); 0 for tests */
  interval?: number;
  timeoutMinutes?: number;
  now?: () => number;
}

/**
 * Follows until `count` PCs of this build are ready (or ready with something missing).
 * Emits a `pc` event when a PC appears or its step changes. Returns all PCs.
 */
export async function followFleet(reporter: Reporter, options: FleetOptions): Promise<Pc[]> {
  const now = options.now ?? Date.now;
  const start = now();
  const deadline = start + (options.timeoutMinutes ?? 120) * 60_000;
  const pcs = new Map<string, Pc>(); // key: host name, or "@address" while it is still "t3os"
  const say = (pc: Pc) =>
    reporter.emit({ type: "pc", pc: pc.name, address: pc.address, state: pc.state, step: pc.step, minutes: Math.floor((now() - pc.firstSeen) / 60_000) });
  const done = () => [...pcs.values()].filter((pc) => pc.state === "ready" || pc.state === "incomplete").length;
  let lastFind = 0;
  while (now() < deadline) {
    // Look for PCs while some are missing, and every minute for one that got a new address.
    const named = [...pcs.values()].filter((pc) => pc.name !== "t3os").length;
    const lost = [...pcs.values()].some((pc) => pc.state === "lost");
    let addresses = [...pcs.values()].filter((pc) => pc.state !== "lost").map((pc) => pc.address);
    if (named < options.count || lost || now() - lastFind > 60_000) {
      addresses = [...new Set([...addresses, ...(await options.discover())])];
      lastFind = now();
    }
    const replies = await limited(addresses, 16, async (address) => ({ address, reply: await options.probe(address) }));
    for (const { address, reply } of replies) {
      const known = [...pcs.entries()].find(([, pc]) => pc.address === address);
      if (!reply || reply.build !== options.buildId) {
        if (known && known[1].state === "installing" && ++known[1].misses >= 3) {
          known[1].state = "lost";
          known[1].step = "no answer (restarting or new address); searching again";
          say(known[1]);
        }
        continue;
      }
      const key = reply.name === "t3os" ? `@${address}` : reply.name;
      // A PC keeps its entry when it gets its name, or a new address.
      let pc = pcs.get(key) ?? (known && (known[0].startsWith("@") || known[0] === key) ? known[1] : undefined);
      if (pc && known && known[1] === pc && known[0] !== key) pcs.delete(known[0]);
      const state = finalState(reply);
      const step = forThisComputer(reply.step || "first boot");
      if (!pc) {
        pc = { name: reply.name, address, step, state, firstSeen: now(), misses: 0 };
        pcs.set(key, pc);
        say(pc);
        continue;
      }
      pcs.set(key, pc);
      const changed = pc.step !== step || pc.state !== state || pc.address !== address || pc.name !== reply.name;
      Object.assign(pc, { name: reply.name, address, step, state, misses: 0 });
      if (changed) say(pc);
    }
    if (done() >= options.count) break;
    if (options.interval !== 0) await Bun.sleep((options.interval ?? 10) * 1000);
  }
  return [...pcs.values()];
}
