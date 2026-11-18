import { describe, expect, it } from "vitest";
import { LoopGuard, numberKey } from "../src/calls/loopGuard.js";
import { countHops, extractNumber, headerValues, parseDiversions } from "../src/calls/sip.js";

describe("extractNumber", () => {
  it.each([
    ['"Asha" <sip:+919876543210@trunk.example;user=phone>;tag=1', "+919876543210"],
    ["sip:+14155550123@sip.example.com", "+14155550123"],
    ["<tel:+919876543210>", "+919876543210"],
    ["<sip:09876543210@10.0.0.1>", "09876543210"],
    ["<sip:%2B919876543210@trunk.example>", "+919876543210"],
    ["<sip:anonymous@anonymous.invalid>", null],
    ['"<sip:+911111111111@evil>" <sip:+919876543210@trunk>', "+919876543210"],
    ["", null],
  ])("%s -> %s", (input, expected) => {
    expect(extractNumber(input)).toBe(expected);
  });
});

describe("SIP headers", () => {
  it("matches header names case-insensitively and by compact form", () => {
    const headers = [
      { name: "f", value: "<sip:+911@x>" },
      { name: "FROM", value: "<sip:+912@x>" },
    ];
    expect(headerValues(headers, "From")).toEqual(["<sip:+911@x>", "<sip:+912@x>"]);
  });

  it("parses comma-separated and repeated Diversion headers", () => {
    const headers = [
      { name: "Diversion", value: '<sip:+919800000001@carrier>;reason=user-busy;counter=1, <tel:+919800000002>;reason="no-answer"' },
      { name: "Diversion", value: "<sip:+919800000003@carrier>" },
    ];
    expect(parseDiversions(headers)).toEqual([
      { number: "+919800000001", reason: "user-busy" },
      { number: "+919800000002", reason: "no-answer" },
      { number: "+919800000003", reason: null },
    ]);
  });

  it("counts hops from Diversion or History-Info without double counting", () => {
    expect(countHops([])).toBe(0);
    expect(countHops([{ name: "Diversion", value: "<sip:+911@x>;reason=user-busy" }])).toBe(1);
    expect(
      countHops([
        { name: "Diversion", value: "<sip:+911@x>;reason=user-busy" },
        { name: "History-Info", value: "<sip:+911@x>;index=1, <sip:+918@aiva>;index=1.1" },
      ]),
    ).toBe(1);
    expect(
      countHops([{ name: "History-Info", value: "<sip:+911@x>;index=1, <sip:+912@x>;index=1.1, <sip:+918@a>;index=1.1.1" }]),
    ).toBe(2);
  });
});

describe("LoopGuard", () => {
  const guard = () => new LoopGuard(180_000, 2);

  it("compares Indian numbers on their last 10 digits", () => {
    expect(numberKey("+919876543210")).toBe(numberKey("09876543210"));
    expect(numberKey("9876543210")).toBe("9876543210");
  });

  it("lets a normal forwarded call through", () => {
    expect(guard().check({ from: "+919876543210", to: "+918000000000", hops: 1 })).toEqual({
      bounced: false,
      reason: null,
    });
  });

  it("flags a caller who comes back within the window after a takeover", () => {
    const g = guard();
    g.recordReferral("+919876543210", 1_000);
    expect(g.check({ from: "09876543210", to: "+918000000000", hops: 1 }, 60_000).bounced).toBe(true);
    expect(g.check({ from: "09876543210", to: "+918000000000", hops: 1 }, 1_000 + 180_001).bounced).toBe(false);
  });

  it("flags a call that arrives from the AIVA number itself", () => {
    expect(guard().check({ from: "+918000000000", to: "08000000000", hops: 1 }).bounced).toBe(true);
  });

  it("flags calls diverted too many times", () => {
    const verdict = guard().check({ from: null, to: null, hops: 2 });
    expect(verdict.bounced).toBe(true);
    expect(verdict.reason).toMatch(/diverted this call 2 times/);
  });
});
