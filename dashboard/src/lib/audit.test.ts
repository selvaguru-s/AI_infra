import { describe, expect, it } from "vitest";
import { actorLabel, AUDIT_AREAS, describeAction, describeDetails, HIDE_AUTO_FILTER, parseAuditFilters, parseBefore } from "./audit";

describe("parseAuditFilters", () => {
  it("defaults to every area, everyone, 30 days", () => {
    expect(parseAuditFilters({})).toEqual({ area: "", who: "", days: 30, auto: false });
  });
  it("keeps known values", () => {
    expect(parseAuditFilters({ area: "keys", who: "system", days: "7", auto: "1" })).toEqual({ area: "keys", who: "system", days: 7, auto: true });
    expect(parseAuditFilters({ who: "11111111-2222-4333-8444-555555555555" }).who).toBe("11111111-2222-4333-8444-555555555555");
  });
  it("drops unknown or unsafe values", () => {
    expect(parseAuditFilters({ area: "toString", who: "x' or 1=1", days: "3", auto: "yes" })).toEqual({ area: "", who: "", days: 30, auto: false });
    expect(parseAuditFilters({ area: ["keys", "billing"] }).area).toBe("");
  });
});

describe("parseBefore", () => {
  it("accepts positive whole numbers only", () => {
    expect(parseBefore("42")).toBe(42);
    for (const bad of [undefined, "", "0", "-1", "1.5", "abc", "99999999999999999999"]) expect(parseBefore(bad)).toBeNull();
  });
});

describe("describeAction", () => {
  it("names the special actions", () => {
    expect(describeAction({ action: "api_key.revoke", target_type: "api_key" })).toBe("Revoked an API key");
    expect(describeAction({ action: "member.invited", target_type: "org_invite" })).toBe("Invited a member");
    expect(describeAction({ action: "org_members.update", target_type: "org_members" })).toBe("Changed a member's role");
    expect(describeAction({ action: "org.mfa_required", target_type: "orgs" })).toBe("Required two-factor login");
    expect(describeAction({ action: "member.mfa_reset", target_type: "org_members" })).toBe("Two-factor login was reset by support");
  });
  it("builds a sentence for the generic table triggers", () => {
    expect(describeAction({ action: "projects.insert", target_type: "projects" })).toBe("Created a project");
    expect(describeAction({ action: "provider_credentials.delete", target_type: "provider_credentials" })).toBe("Deleted a provider key");
    expect(describeAction({ action: "quality_monitors.update", target_type: "quality_monitors" })).toBe("Changed a quality monitor");
    expect(describeAction({ action: "eval_runs.delete", target_type: "eval_runs" })).toBe("Deleted an evaluation run");
    expect(describeAction({ action: "model_profiles.insert", target_type: "model_profiles" })).toBe("Created an agent");
  });
  it("shows an unknown action as it is", () => {
    expect(describeAction({ action: "something.new", target_type: "x" })).toBe("something.new");
  });
  it("covers every target type listed in the area filter", () => {
    for (const a of Object.values(AUDIT_AREAS)) for (const t of a.types) {
      const action = t === "api_key" ? "api_key.create" : t === "org_invite" ? "member.invited" : t === "org_billing" ? "billing.pricing_changed" : t === "org_balances" ? "billing.credit_adjusted" : t === "own_model_requests" ? "own_model.gate_overridden" : `${t}.insert`;
      expect(describeAction({ action, target_type: t })).not.toBe(action);
    }
  });
});

describe("describeDetails", () => {
  it("lists safe facts", () => {
    expect(describeDetails({ action: "api_key.update", metadata: { name: "prod", prefix: "gw_live_ab12", columns_changed: ["rpm", "name"] } })).toBe('"prod" · gw_live_ab12 · changed: rpm, name');
    expect(describeDetails({ action: "billing.credit_adjusted", metadata: { usd: -5, note: "refund" } })).toBe("-$5.00 · note: refund");
    expect(describeDetails({ action: "x", metadata: null })).toBe("");
  });
  it("shortens long notes", () => {
    expect(describeDetails({ action: "x", metadata: { note: "a".repeat(300) } }).length).toBeLessThan(140);
  });
});

describe("actorLabel", () => {
  const emails = new Map([["u1", "ann@example.com"]]);
  it("labels members, the system, the operator and former members", () => {
    expect(actorLabel("u1", "projects.insert", emails)).toBe("ann@example.com");
    expect(actorLabel(null, "projects.insert", emails)).toBe("System");
    expect(actorLabel("op", "billing.credit_adjusted", emails)).toBe("Platform operator");
    expect(actorLabel("gone", "projects.delete", emails)).toBe("Former member");
  });
});

describe("HIDE_AUTO_FILTER", () => {
  it("keeps people's changes and drops only system updates on the bookkeeping tables", () => {
    expect(HIDE_AUTO_FILTER).toBe("actor.not.is.null,target_type.not.in.(quality_monitors,eval_runs,datasets),action.not.like.*.update");
  });
});
