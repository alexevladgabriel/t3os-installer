import { describe, expect, test } from "bun:test";
import { finishTarget } from "../src/steps";

describe("finishTarget", () => {
  test("the PC that monitor followed", () => {
    expect(finishTarget("t3os-aa01", { address: "192.0.2.51" })).toEqual({ name: "t3os-aa01", address: "192.0.2.51" });
  });

  test("the one PC of a network install, which saves PCs by name", () => {
    const state = { hostname: "t3os-aa01", pcs: { "t3os-aa01": "192.0.2.53" } };
    expect(finishTarget("t3os-aa01", state)).toEqual({ name: "t3os-aa01", address: "192.0.2.53" });
    // without a name in the settings (several names from a prefix): the only PC
    expect(finishTarget(undefined, { pcs: { "t3os-5301": "192.0.2.53" } })).toEqual({ name: "t3os-5301", address: "192.0.2.53" });
  });

  test("nothing to connect: no PC yet, or several (finish --all)", () => {
    expect(finishTarget("t3os-aa01", {})).toBeUndefined();
    expect(finishTarget(undefined, { pcs: { a: "192.0.2.51", b: "192.0.2.52" } })).toBeUndefined();
    expect(finishTarget("t3os-aa01", { pcs: { "t3os-bb02": "192.0.2.52" } })).toBeUndefined(); // not this PC
  });
});
