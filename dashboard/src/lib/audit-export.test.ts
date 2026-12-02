import { describe, expect, it } from "vitest";
import { AUDIT_CSV_COLUMNS, auditCsv } from "./audit-export";
import { describeAction, describeDetails, type AuditRow } from "./audit";

const row = (o: Partial<AuditRow>): AuditRow => ({ id: 1, actor: null, action: "api_key.create", target_type: "api_key", target_id: "k1", metadata: {}, ts: "2026-12-01T10:00:00Z", ...o });

describe("audit CSV (M7)", () => {
  it("has a header, one line per entry and CRLF line ends", () => {
    const csv = auditCsv([row({}), row({ id: 2, action: "api_key.revoke" })], new Map());
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe(AUDIT_CSV_COLUMNS.join(","));
    expect(lines).toHaveLength(4); // header, 2 rows, trailing empty
    expect(lines[1]).toContain("Created an API key");
    expect(lines[2]).toContain("Revoked an API key");
  });
  it("shows who by email and 'System' when nobody did it", () => {
    const csv = auditCsv([row({ actor: "u1" }), row({ actor: null })], new Map([["u1", "ana@example.com"]]));
    expect(csv).toContain("ana@example.com");
    expect(csv).toContain("System");
  });
  it("defuses spreadsheet formulas in what people typed (a key name, a note)", () => {
    const csv = auditCsv([row({ metadata: { name: "=HYPERLINK(\"http://evil\",\"x\")" } }), row({ metadata: { note: "+1+1" } }), row({ metadata: { name: "@SUM(A1)" } })], new Map());
    for (const line of csv.split("\r\n").slice(1, 4)) {
      const cells = line.match(/(?:"(?:[^"]|"")*"|[^,]*)(?:,|$)/g) ?? [];
      expect(cells.some((c) => /^"?[=+@-]/.test(c.replace(/,$/, "")))).toBe(false);
    }
    expect(auditCsv([row({ target_id: "=1+1" })], new Map())).toContain(",'=1+1");  // a raw field is prefixed
  });
  it("quotes commas and quotes and keeps a retention purge readable", () => {
    const purge = row({ action: "audit_log.purge", target_type: "audit_log", metadata: { deleted: 3, retention_days: 120 } });
    expect(describeAction(purge)).toBe("Deleted old audit entries (retention)");
    expect(describeDetails(purge)).toBe("3 entries older than 120 days");
    expect(auditCsv([row({ metadata: { name: 'a,"b"' } })], new Map())).toContain('"""a,""b"""');
  });
});
