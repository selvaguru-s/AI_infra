import { describe, expect, it } from "vitest";
import { ipSummary, parseIpAllowlist, parseIpEntry } from "./ip-allowlist";

describe("parseIpEntry", () => {
  it("accepts IPv4 and IPv6 addresses and ranges, normalised", () => {
    expect(parseIpEntry("203.0.113.7")).toEqual({ ok: true, value: "203.0.113.7" });
    expect(parseIpEntry(" 10.0.0.0/8 ")).toEqual({ ok: true, value: "10.0.0.0/8" });
    expect(parseIpEntry("2001:DB8:0:0::1")).toEqual({ ok: true, value: "2001:db8::1" });
    expect(parseIpEntry("2001:db8::/32")).toEqual({ ok: true, value: "2001:db8::/32" });
    expect(parseIpEntry("::1")).toEqual({ ok: true, value: "::1" });
    expect(parseIpEntry("127.0.0.1/32")).toEqual({ ok: true, value: "127.0.0.1/32" });
  });
  it("refuses what the gateway would not understand", () => {
    for (const bad of ["not-an-ip", "256.1.1.1", "10.1", "010.0.0.1", "1.2.3.4.5", "10.0.0.0/33", "2001:db8::/129", "fe80::1%eth0", "[::1]", "1.2.3.4/8/9", "1.2.3.4/x", "10.0.0.0/08", "example.com"]) {
      expect(parseIpEntry(bad).ok, bad).toBe(false);
    }
  });
  it("refuses a /0 range, which would allow everyone", () => {
    const r = parseIpEntry("0.0.0.0/0");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/every address/);
    expect(parseIpEntry("::/0").ok).toBe(false);
  });
  it("names the wrong entry in the message", () => {
    const r = parseIpEntry("300.1.1.1");
    expect(!r.ok && r.error).toContain('"300.1.1.1"');
  });
});

describe("parseIpAllowlist", () => {
  it("splits on new lines, commas, spaces and semicolons, and drops duplicates", () => {
    expect(parseIpAllowlist("203.0.113.7\n10.0.0.0/8, ::1; 203.0.113.7")).toEqual({ ok: true, entries: ["203.0.113.7", "10.0.0.0/8", "::1"] });
  });
  it("empty means no restriction", () => {
    expect(parseIpAllowlist("  \n ")).toEqual({ ok: true, entries: [] });
  });
  it("stops at the first wrong entry", () => {
    const r = parseIpAllowlist("1.1.1.1, nope, 2.2.2.2");
    expect(!r.ok && r.error).toContain('"nope"');
  });
  it("allows at most 100 entries", () => {
    const many = Array.from({ length: 101 }, (_, i) => `10.0.${Math.floor(i / 250)}.${i % 250}`).join("\n");
    expect(parseIpAllowlist(many).ok).toBe(false);
    expect(parseIpAllowlist(many.split("\n").slice(0, 100).join("\n")).ok).toBe(true);
  });
});

describe("ipSummary", () => {
  it("describes the restriction", () => {
    expect(ipSummary(null)).toBeNull();
    expect(ipSummary(["203.0.113.7"])).toBe("Only from 203.0.113.7");
    expect(ipSummary(["1.1.1.1", "2.2.2.2"])).toBe("Only from 2 IP ranges");
  });
});
