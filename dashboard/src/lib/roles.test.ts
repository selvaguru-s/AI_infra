import { describe, expect, it } from "vitest";
import { assignableRoles, can, canManageMember, isRole, navFor, navSections, ROLES } from "./roles";

describe("roles", () => {
  it("billing sees neither projects nor keys; analyst is read-only", () => {
    expect(can("billing", "projects.view")).toBe(false);
    expect(can("billing", "keys.manage")).toBe(false);
    expect(can("billing", "billing.view")).toBe(true);
    expect(can("analyst", "keys.manage")).toBe(false);
    expect(can("analyst", "logs.view")).toBe(true);
    expect(can("developer", "members.manage")).toBe(false);
  });
  it("only owners manage owners; admins cannot invite or touch owners", () => {
    expect(assignableRoles("owner")).toEqual([...ROLES]);
    expect(assignableRoles("admin")).not.toContain("owner");
    expect(assignableRoles("developer")).toEqual([]);
    expect(canManageMember("admin", "owner")).toBe(false);
    expect(canManageMember("admin", "developer")).toBe(true);
    expect(canManageMember("owner", "owner")).toBe(true);
    expect(canManageMember("analyst", "billing")).toBe(false);
  });
  it("navigation is filtered by role", () => {
    const labels = (r: Parameters<typeof navFor>[0]) => navFor(r).map((n) => n.label);
    expect(labels("owner")).toContain("Settings");
    expect(labels("developer")).toEqual(["Home", "Projects", "API keys", "Playground", "Provider keys", "Models", "Agents", "Prompts", "Training data", "Own models", "Datasets", "Evaluations", "Quality", "Model rules", "Auto routing", "Savings", "Recommendations", "Usage", "Logs", "Alerts", "Members"]);
    expect(labels("billing")).toEqual(["Home", "Billing", "Members"]);
    expect(labels(null)).toEqual([]);
  });
  it("unknown roles are rejected", () => {
    expect(isRole("owner")).toBe(true);
    expect(isRole("superuser")).toBe(false);
    expect(isRole(undefined)).toBe(false);
    expect(can("superuser" as never, "projects.view")).toBe(false);
  });

  it("the menu is grouped, and a group with nothing to show disappears", () => {
    const titles = (r: Parameters<typeof navSections>[0]) => navSections(r).map((x) => x.title);
    expect(titles("owner")).toEqual([null, "Build", "Intelligence", "Monitor", "Account"]);
    expect(titles("analyst")).toEqual([null, "Build", "Intelligence", "Monitor", "Account"]);
    expect(titles("billing")).toEqual([null, "Account"]); // no Build, Intelligence or Monitor heading with nothing under it
    expect(navSections("billing").flatMap((x) => x.items.map((n) => n.label))).toEqual(["Home", "Billing", "Members"]);
  });
});
