import { describe, expect, test } from "bun:test";
import type { Event } from "../src/events";
import { placePc } from "../src/ui";

type PcEvent = Extract<Event, { type: "pc" }>;
const row = (pc: string, address: string, state: PcEvent["state"], step: string): PcEvent => ({ type: "pc", pc, address, state, step, minutes: 0 });
const table = (events: PcEvent[]) => [...events.reduce((rows, event) => placePc(rows, event), new Map<string, PcEvent>()).values()].map((r) => `${r.pc} ${r.address} ${r.state}`);

describe("placePc", () => {
  test("a network install is one row: MAC, then t3os, then its name", () => {
    expect(
      table([
        row("00-00-5e-00-53-01", "?", "booted", "asked for a network boot"),
        row("00-00-5e-00-53-01", "192.0.2.53", "booted", "got grubx64.efi"),
        row("00-00-5e-00-53-01", "192.0.2.53", "installing", "4 of 4 · Installed, it restarts now"),
        row("t3os", "192.0.2.53", "installing", "first boot"),
        row("t3os-winbox", "192.0.2.53", "ready", "ready: ssh t3os-winbox works after finish"),
      ]),
    ).toEqual(["t3os-winbox 192.0.2.53 ready"]);
  });

  test("the MAC row becomes the name row directly, in its place", () => {
    expect(
      table([
        row("00-00-5e-00-53-01", "192.0.2.51", "installing", "2 of 4"),
        row("00-00-5e-00-53-02", "192.0.2.52", "installing", "2 of 4"),
        row("t3os-bb02", "192.0.2.52", "ready", "ready"),
      ]),
    ).toEqual(["00-00-5e-00-53-01 192.0.2.51 installing", "t3os-bb02 192.0.2.52 ready"]);
  });

  test("PCs without an address yet stay apart, and a named PC keeps its row at a new address", () => {
    expect(
      table([
        row("00-00-5e-00-53-01", "?", "booted", "asked for a network boot"),
        row("00-00-5e-00-53-02", "?", "booted", "asked for a network boot"),
        row("t3os-cc03", "192.0.2.53", "installing", "installing packages"),
        row("t3os-cc03", "192.0.2.63", "ready", "ready"),
      ]),
    ).toEqual(["00-00-5e-00-53-01 ? booted", "00-00-5e-00-53-02 ? booted", "t3os-cc03 192.0.2.63 ready"]);
  });
});
