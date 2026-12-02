// Audit log (Phase 4 P1): plain-word descriptions and filters for the rows of public.audit_log.
// Pure functions only (unit tested in audit.test.ts); the page reads the rows as the signed-in user, so RLS decides
// what is visible (owners and admins of the organization).

export type AuditRow = {
  id: number;
  actor: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  metadata: Record<string, unknown> | null;
  ts: string;
};

/** Areas shown in the filter, each with the target types (table names) it covers. */
export const AUDIT_AREAS = {
  keys: { label: "API keys", types: ["api_key"] },
  members: { label: "Members and invites", types: ["org_members", "org_invite"] },
  organization: { label: "Organization and sign-in", types: ["orgs"] },
  projects: { label: "Projects", types: ["projects"] },
  credentials: { label: "Provider keys", types: ["provider_credentials"] },
  billing: { label: "Billing", types: ["org_billing", "org_balances"] },
  prompts: { label: "Prompts", types: ["prompts", "prompt_versions", "prompt_labels"] },
  quality: { label: "Datasets, evaluations and monitors", types: ["datasets", "eval_rubrics", "eval_runs", "quality_monitors"] },
  routing: { label: "Model rules and trials", types: ["model_profiles", "model_rules", "canary_trials"] },
  own_models: { label: "Own models", types: ["own_model_requests"] },
  security: { label: "Security settings", types: ["org_security_policies", "project_security_policies", "security_rules"] },
} as const satisfies Record<string, { label: string; types: readonly string[] }>;
export type AuditArea = keyof typeof AUDIT_AREAS;

export function isAuditArea(v: unknown): v is AuditArea {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(AUDIT_AREAS, v);
}

export const AUDIT_DAYS = [7, 30, 90, 365] as const;
export const AUDIT_PAGE_SIZE = 50;

export type AuditFilters = { area: AuditArea | ""; who: string; days: number; auto: boolean };

/** Tables whose worker bookkeeping updates were audited before migration 20261129000001 (rows by "System"). Hidden unless asked for. */
export const AUTO_UPDATE_TABLES = ["quality_monitors", "eval_runs", "datasets"] as const;

/** PostgREST `or` filter that keeps everything EXCEPT system updates on those tables. */
export const HIDE_AUTO_FILTER = `actor.not.is.null,target_type.not.in.(${AUTO_UPDATE_TABLES.join(",")}),action.not.like.*.update`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reads the filters from the URL; anything unknown falls back to the default (all areas, everyone, 30 days, automatic changes hidden). */
export function parseAuditFilters(sp: Record<string, string | string[] | undefined>): AuditFilters {
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "");
  const area = one("area");
  const who = one("who");
  const days = Number(one("days"));
  return {
    area: isAuditArea(area) ? area : "",
    who: who === "system" || UUID.test(who) ? who.toLowerCase() : "",
    days: (AUDIT_DAYS as readonly number[]).includes(days) ? days : 30,
    auto: one("auto") === "1",
  };
}

/** The keyset cursor for the next page: only a positive whole number is accepted. */
export function parseBefore(v: unknown): number | null {
  if (typeof v !== "string" || !/^[1-9][0-9]{0,18}$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

const THING: Record<string, string> = {
  projects: "project",
  provider_credentials: "provider key",
  prompts: "prompt",
  prompt_versions: "prompt version",
  prompt_labels: "prompt label",
  datasets: "dataset",
  eval_rubrics: "evaluation rubric",
  eval_runs: "evaluation run",
  quality_monitors: "quality monitor",
  model_profiles: "agent",
  model_rules: "model rule",
  canary_trials: "model trial",
  org_members: "member",
  orgs: "organization",
};

const VERB: Record<string, string> = { insert: "Created", update: "Changed", delete: "Deleted" };

const SPECIAL: Record<string, string> = {
  "audit_log.purge": "Deleted old audit entries (retention)",
  "api_key.create": "Created an API key",
  "api_key.update": "Changed an API key",
  "api_key.revoke": "Revoked an API key",
  "api_key.rotate": "Rotated an API key",
  "member.invited": "Invited a member",
  "member.invite_revoked": "Cancelled an invite",
  "member.joined": "Joined the organization",
  "member.mfa_reset": "Two-factor login was reset by support",
  "org_security_policies.insert": "Set the organization's security baseline",
  "org_security_policies.update": "Changed the organization's security baseline",
  "project_security_policies.insert": "Set a project's security rules",
  "project_security_policies.update": "Changed a project's security rules",
  "security_rules.insert": "Added a security rule (topic words or answer format)",
  "security_rules.update": "Changed a security rule (topic words or answer format)",
  "security_rules.delete": "Deleted a security rule (topic words or answer format)",
  "org.mfa_required": "Required two-factor login",
  "org.mfa_not_required": "Stopped requiring two-factor login",
  "org_members.insert": "Added a member",
  "org_members.update": "Changed a member's role",
  "org_members.delete": "Removed a member",
  "billing.pricing_changed": "Changed the pricing",
  "billing.credit_adjusted": "Adjusted the credit",
  "own_model.rollout_stopped": "Stopped an own-model rollout",
  "own_model.gate_overridden": "Overrode an own-model quality gate",
};

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** One plain sentence for what happened, for example "Revoked an API key". */
export function describeAction(row: Pick<AuditRow, "action" | "target_type">): string {
  if (SPECIAL[row.action]) return SPECIAL[row.action];
  const [table, op] = row.action.split(".");
  const thing = THING[table] ?? THING[row.target_type];
  if (thing && VERB[op]) return `${VERB[op]} ${/^[aeiou]/.test(thing) ? "an" : "a"} ${thing}`;
  return row.action; // unknown action: show the raw name rather than guess
}

/** Short extra facts that are safe to show (names, roles, emails of invitees, amounts). Never secrets: the triggers do not store any. */
export function describeDetails(row: Pick<AuditRow, "action" | "metadata">): string {
  const m = row.metadata ?? {};
  const parts: string[] = [];
  const name = str(m.name);
  const prefix = str(m.prefix);
  if (name) parts.push(`"${name}"`);
  if (prefix) parts.push(prefix);
  const email = str(m.email);
  if (email) parts.push(email);
  const role = str(m.role);
  if (role) parts.push(`role ${role}`);
  if (Array.isArray(m.columns_changed) && m.columns_changed.length) parts.push(`changed: ${m.columns_changed.filter((c) => typeof c === "string").join(", ")}`);
  if (typeof m.usd === "number") parts.push(`${m.usd >= 0 ? "+" : "-"}$${Math.abs(m.usd).toFixed(2)}`);
  if (typeof m.markup_pct === "number") parts.push(`markup ${m.markup_pct}%`);
  const model = str(m.model);
  if (model) parts.push(`model ${model}`);
  if (typeof m.deleted === "number" && typeof m.retention_days === "number") parts.push(`${m.deleted} ${m.deleted === 1 ? "entry" : "entries"} older than ${m.retention_days} days`);
  const note = str(m.note) ?? str(m.reason);
  if (note) parts.push(`note: ${note.length > 120 ? `${note.slice(0, 119)}…` : note}`);
  return parts.join(" · ");
}

/** Who did it: a member's email, "System" (no user, e.g. a worker), the platform operator for billing changes, or a former member. */
export function actorLabel(actor: string | null, action: string, emails: Map<string, string>): string {
  if (!actor) return "System";
  const email = emails.get(actor);
  if (email) return email;
  if (action.startsWith("billing.") || action.startsWith("own_model.")) return "Platform operator";
  return "Former member";
}
