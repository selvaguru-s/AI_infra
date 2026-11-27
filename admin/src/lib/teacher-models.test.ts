import { describe, expect, it } from "vitest";
import { confirmedText, enableProblem, filterTeachers, TERMS_SENTENCE, type TeacherRow } from "./teacher-models";

const row = (o: Partial<TeacherRow>): TeacherRow => ({ model: "m", display_name: "M", enabled: false, terms_confirmed_at: null, terms_confirmed_by_email: null, note: null, ...o });

describe("teacher models", () => {
  it("switching on needs the confirmation", () => {
    expect(enableProblem(false)).toMatch(/checked the provider's terms/);
    expect(enableProblem(true)).toBeNull();
    expect(TERMS_SENTENCE).toMatch(/train other models/);
  });
  it("searches the name and the display name, switched-on models first", () => {
    const rows = [row({ model: "zeta" }), row({ model: "alpha-big", display_name: "Alpha Big" }), row({ model: "gamma", enabled: true }), row({ model: "beta", display_name: "Big Beta" })];
    expect(filterTeachers(rows, "").map((r) => r.model)).toEqual(["gamma", "alpha-big", "beta", "zeta"]);
    expect(filterTeachers(rows, " BIG ").map((r) => r.model)).toEqual(["alpha-big", "beta"]);
    expect(filterTeachers(rows, "nothing")).toEqual([]);
  });
  it("says who confirmed and when", () => {
    expect(confirmedText(row({}))).toBe("Not confirmed");
    expect(confirmedText(row({ terms_confirmed_at: "2026-11-27T10:00:00Z" }))).toBe("Terms checked on 2026-11-27");
    expect(confirmedText(row({ terms_confirmed_at: "2026-11-27T10:00:00Z", terms_confirmed_by_email: "op@x.test" }))).toBe("Terms checked by op@x.test on 2026-11-27");
  });
});
