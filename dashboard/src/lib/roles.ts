// Roles and what they may do. This mirrors the database policies (supabase/migrations/*) and is used ONLY
// to show/hide UI. The database (RLS + the SECURITY DEFINER functions) is what actually enforces access.
export const ROLES = ["owner", "admin", "developer", "analyst", "billing"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABEL: Record<Role, string> = {
  owner: "Owner",
  admin: "Admin",
  developer: "Developer",
  analyst: "Analyst",
  billing: "Billing",
};

export const ROLE_BLURB: Record<Role, string> = {
  owner: "Everything, including deleting the organization and managing owners.",
  admin: "Manage projects, members (except owners), keys and settings.",
  developer: "Create and manage API keys and provider credentials; view usage.",
  analyst: "Read-only access to usage and logs.",
  billing: "Invoices and plan only; cannot see projects or keys.",
};

export type Capability =
  | "projects.view"
  | "projects.manage"
  | "members.view"
  | "members.manage"
  | "members.manageOwners"
  | "keys.manage"
  | "logs.view"
  | "feedback.give"
  | "billing.view"
  | "org.settings";

const CAPS: Record<Role, readonly Capability[]> = {
  owner: ["projects.view", "projects.manage", "members.view", "members.manage", "members.manageOwners", "keys.manage", "logs.view", "feedback.give", "billing.view", "org.settings"],
  admin: ["projects.view", "projects.manage", "members.view", "members.manage", "keys.manage", "logs.view", "feedback.give", "billing.view", "org.settings"],
  developer: ["projects.view", "members.view", "keys.manage", "logs.view", "feedback.give"],
  analyst: ["projects.view", "members.view", "logs.view"],
  billing: ["members.view", "billing.view"],
};

export function can(role: Role | null | undefined, cap: Capability): boolean {
  return !!role && (CAPS[role]?.includes(cap) ?? false);
}

export function isRole(v: unknown): v is Role {
  return typeof v === "string" && (ROLES as readonly string[]).includes(v);
}

/** Roles the given role may assign or invite (admins can never create owners). */
export function assignableRoles(role: Role | null | undefined): Role[] {
  if (!can(role, "members.manage")) return [];
  return can(role, "members.manageOwners") ? [...ROLES] : ROLES.filter((r) => r !== "owner");
}

/** May `actor` change or remove a member who currently has `target` role? (admins cannot touch owners) */
export function canManageMember(actor: Role | null | undefined, target: Role): boolean {
  if (!can(actor, "members.manage")) return false;
  return target !== "owner" || can(actor, "members.manageOwners");
}

export type NavGroup = "Build" | "Intelligence" | "Own models" | "Monitor" | "Account";
export type NavItem = { href: string; label: string; cap: Capability; group?: NavGroup };

/** Sidebar entries, in order. Items without a group sit at the top; a group with no visible item is not shown at all. */
export const NAV: NavItem[] = [
  { href: "/", label: "Home", cap: "members.view" },
  { href: "/projects", label: "Projects", cap: "projects.view", group: "Build" },
  { href: "/keys", label: "API keys", cap: "keys.manage", group: "Build" },
  { href: "/playground", label: "Playground", cap: "keys.manage", group: "Build" },
  { href: "/credentials", label: "Provider keys", cap: "keys.manage", group: "Build" },
  { href: "/models", label: "Models", cap: "projects.view", group: "Build" },
  { href: "/intelligence", label: "Start here", cap: "logs.view", group: "Intelligence" },
  { href: "/agents", label: "Agents", cap: "logs.view", group: "Intelligence" },
  { href: "/prompts", label: "Prompts", cap: "logs.view", group: "Intelligence" },
  { href: "/datasets", label: "Datasets", cap: "logs.view", group: "Intelligence" },
  { href: "/evals", label: "Evaluations", cap: "logs.view", group: "Intelligence" },
  { href: "/quality", label: "Quality", cap: "logs.view", group: "Intelligence" },
  { href: "/rules", label: "Model rules", cap: "logs.view", group: "Intelligence" },
  { href: "/routing", label: "Auto routing", cap: "logs.view", group: "Intelligence" },
  { href: "/savings", label: "Savings", cap: "logs.view", group: "Intelligence" },
  { href: "/advisor", label: "Recommendations", cap: "logs.view", group: "Intelligence" },
  // the own-model feature has its own section; it shares the Datasets page with Evaluations, so that page is listed under both (navFor lists each page once)
  { href: "/training", label: "Training data", cap: "logs.view", group: "Own models" },
  { href: "/datasets", label: "Datasets", cap: "logs.view", group: "Own models" },
  { href: "/own-models", label: "Own models", cap: "logs.view", group: "Own models" },
  { href: "/usage", label: "Usage", cap: "logs.view", group: "Monitor" },
  { href: "/logs", label: "Logs", cap: "logs.view", group: "Monitor" },
  { href: "/alerts", label: "Alerts", cap: "logs.view", group: "Monitor" },
  { href: "/billing", label: "Billing", cap: "billing.view", group: "Account" },
  { href: "/members", label: "Members", cap: "members.view", group: "Account" },
  { href: "/settings", label: "Settings", cap: "org.settings", group: "Account" },
  { href: "/security", label: "Security", cap: "org.settings", group: "Account" },
  { href: "/security/events", label: "Security events", cap: "org.settings", group: "Account" },
  { href: "/security/review", label: "Review findings", cap: "org.settings", group: "Account" },
  { href: "/audit", label: "Audit log", cap: "org.settings", group: "Account" },
];

/** Visible entries grouped for the sidebar: [undefined, top items], then each group that has something to show. */
export function navSections(role: Role | null | undefined): { title: NavGroup | null; items: NavItem[] }[] {
  const items = NAV.filter((n) => can(role, n.cap));   // every entry: a page may sit under two sections
  const out: { title: NavGroup | null; items: NavItem[] }[] = [{ title: null, items: items.filter((n) => !n.group) }];
  for (const g of ["Build", "Intelligence", "Own models", "Monitor", "Account"] as const) {
    const list = items.filter((n) => n.group === g);
    if (list.length) out.push({ title: g, items: list });
  }
  return out.filter((s) => s.items.length > 0);
}

/** Every page the role may open, each once (a page listed under two sections, like Datasets, appears once here: the command menu and Help use this). */
export function navFor(role: Role | null | undefined): NavItem[] {
  const seen = new Set<string>();
  return NAV.filter((n) => can(role, n.cap) && !seen.has(n.href) && !!seen.add(n.href));
}
