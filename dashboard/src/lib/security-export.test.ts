import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/clickhouse", () => ({ chQuery: vi.fn() }));
import { SECURITY_CSV_COLUMNS, securityCsv } from "./security-export";

const ev = (o: Record<string, unknown>) => ({ time_utc: "2026-12-01 10:00:00.000", request_id: "r1", project_id: "p1", key_id: "k1", end_user_id: "", api: "chat", model: "gpt-x", guardrail: "pii", label: "email", source: "rules", action: "mask", stage: "in", count: 2, score: 1, chunk_hash: "", ...o });

describe("security events CSV (M7)", () => {
  it("writes the header and the kinds and counts, in column order", () => {
    const [h, l] = securityCsv([ev({})]).split("\r\n");
    expect(h).toBe(SECURITY_CSV_COLUMNS.join(","));
    expect(l).toBe("2026-12-01 10:00:00.000,r1,p1,k1,,chat,gpt-x,pii,email,rules,mask,in,2,1,");
  });
  it("defuses a formula in an end user id or a rule's name, which a customer controls", () => {
    const csv = securityCsv([ev({ end_user_id: "=cmd|' /C calc'!A0" }), ev({ label: "-2+3" })]);
    expect(csv).toContain("'=cmd");
    expect(csv).toContain("'-2+3");
    expect(csv.split("\r\n").slice(1, 3).every((l) => !/(^|,)[=+@-]/.test(l))).toBe(true);
  });
  it("an empty export is just the header", () => {
    expect(securityCsv([])).toBe(SECURITY_CSV_COLUMNS.join(",") + "\r\n");
  });
});
