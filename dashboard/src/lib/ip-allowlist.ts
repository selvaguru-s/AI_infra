// IP allowlist of an API key (Phase 4 P2). Parses what a person types (one per line, or separated by commas or spaces) into the
// list the database stores (api_keys.ip_allowlist, checked again by private.valid_ip_list) and the gateway enforces
// (server/limits.go ipAllowed: an address or a CIDR range; a request from anywhere else gets 403 ip_not_allowed).
// Stricter than Postgres inet on purpose, to match Go's netip: no leading zeros in IPv4, no IPv6 zones, no shorthand.

export const IP_ALLOWLIST_MAX = 100;

export type IpParse = { ok: true; entries: string[] } | { ok: false; error: string };

const V4_PART = /^(0|[1-9][0-9]{0,2})$/;

function ipv4(s: string): string | null {
  const parts = s.split(".");
  if (parts.length !== 4 || !parts.every((p) => V4_PART.test(p) && Number(p) <= 255)) return null;
  return parts.map(Number).join(".");
}

function ipv6(s: string): string | null {
  if (!s.includes(":") || s.includes("%") || s.includes("[") || s.includes("]")) return null;
  try {
    const host = new URL(`http://[${s}]/`).hostname; // the URL parser validates and compresses IPv6
    return host.slice(1, -1);
  } catch {
    return null;
  }
}

/** One entry, normalised ("2001:DB8::1" → "2001:db8::1"), or an error in plain words. */
export function parseIpEntry(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const e = raw.trim();
  const [addr, prefix, extra] = e.split("/");
  if (extra !== undefined) return { ok: false, error: `"${e}" is not an IP address or range.` };
  const v4 = ipv4(addr);
  const v6 = v4 ? null : ipv6(addr);
  if (!v4 && !v6) return { ok: false, error: `"${e}" is not an IP address or range. Use an address like 203.0.113.7 or a range like 10.0.0.0/8.` };
  if (prefix === undefined) return { ok: true, value: (v4 ?? v6)! };
  const max = v4 ? 32 : 128;
  if (!/^(0|[1-9][0-9]{0,2})$/.test(prefix) || Number(prefix) > max) return { ok: false, error: `"${e}": the number after / must be between 1 and ${max}.` };
  if (Number(prefix) === 0) return { ok: false, error: `"${e}" allows every address. Leave the list empty instead.` };
  return { ok: true, value: `${v4 ?? v6}/${Number(prefix)}` };
}

/** The whole field: empty means no restriction (any address). Duplicates are dropped; at most 100 entries. */
export function parseIpAllowlist(text: string): IpParse {
  const raw = text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  const out: string[] = [];
  for (const r of raw) {
    const p = parseIpEntry(r);
    if (!p.ok) return p;
    if (!out.includes(p.value)) out.push(p.value);
  }
  if (out.length > IP_ALLOWLIST_MAX) return { ok: false, error: `At most ${IP_ALLOWLIST_MAX} addresses or ranges (got ${out.length}).` };
  return { ok: true, entries: out };
}

/** Short summary for the key list. */
export function ipSummary(list: string[] | null | undefined): string | null {
  if (!list?.length) return null;
  return list.length === 1 ? `Only from ${list[0]}` : `Only from ${list.length} IP ranges`;
}
