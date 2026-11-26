// Tunable base models (Phase 5, F7): the form, its checks and the plain-words licence state. Pure logic (no server-only import), shared by
// the page, the server action and the tests. The database checks everything again (platform_save_base_model).

export type BaseModel = {
  id: string; hf_repo: string; display_name: string; family: string | null; params_b: number | string | null; context_length: number | null; good_for: string[];
  min_examples: number; max_examples: number; license: string | null; license_url: string | null; license_checked_at: string | null;
  train_price_usd_per_1k: number | string; input_price_per_1m: number | string; output_price_per_1m: number | string; notes: string | null; enabled: boolean;
};
export type BaseModelChange = { id: number; at: string; actor_email: string | null; label: string; action: "insert" | "update" | "enable" | "disable" | "delete" };

export type BaseModelForm = {
  hfRepo: string; displayName: string; family: string; paramsB: string; contextLength: string; goodFor: string; minExamples: string; maxExamples: string;
  license: string; licenseUrl: string; licenseCheckedAt: string; trainPrice: string; inputPrice: string; outputPrice: string; notes: string;
};

export const emptyBaseModelForm: BaseModelForm = {
  hfRepo: "", displayName: "", family: "", paramsB: "", contextLength: "", goodFor: "", minExamples: "100", maxExamples: "20000",
  license: "", licenseUrl: "", licenseCheckedAt: "", trainPrice: "0", inputPrice: "0", outputPrice: "0", notes: "",
};

const s = (v: unknown) => (v === null || v === undefined ? "" : String(v));
export function baseModelToForm(m: BaseModel): BaseModelForm {
  return {
    hfRepo: m.hf_repo, displayName: m.display_name, family: s(m.family), paramsB: s(m.params_b), contextLength: s(m.context_length), goodFor: m.good_for.join(", "),
    minExamples: s(m.min_examples), maxExamples: s(m.max_examples), license: s(m.license), licenseUrl: s(m.license_url), licenseCheckedAt: s(m.license_checked_at),
    trainPrice: s(m.train_price_usd_per_1k), inputPrice: s(m.input_price_per_1m), outputPrice: s(m.output_price_per_1m), notes: s(m.notes),
  };
}

const HF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const num = (t: string) => (t.trim() === "" ? null : Number(t));

/** What is wrong with the form, in plain words; null when it can be saved. */
export function validateBaseModelForm(f: BaseModelForm): string | null {
  if (!HF.test(f.hfRepo.trim())) return "The Hugging Face name looks like Qwen/Qwen2.5-7B-Instruct: an owner, a slash and a model name, no spaces.";
  const name = f.displayName.trim();
  if (name.length < 1 || name.length > 100) return "Give the model a display name (1 to 100 characters).";
  const params = num(f.paramsB);
  if (params !== null && (!Number.isFinite(params) || params <= 0 || params > 100_000)) return "Parameters (in billions) must be a number above 0, or empty.";
  const ctx = num(f.contextLength);
  if (ctx !== null && (!Number.isInteger(ctx) || ctx < 256 || ctx > 10_000_000)) return "The context length must be a whole number of tokens from 256 up, or empty.";
  const lo = Number(f.minExamples), hi = Number(f.maxExamples);
  if (!Number.isInteger(lo) || lo < 1) return "The fewest examples must be a whole number from 1.";
  if (!Number.isInteger(hi) || hi < lo) return "The most examples must be a whole number and not fewer than the fewest.";
  for (const [label, v] of [["The training price", f.trainPrice], ["The input price", f.inputPrice], ["The output price", f.outputPrice]] as const) {
    const n = Number(v);
    if (v.trim() === "" || !Number.isFinite(n) || n < 0) return `${label} must be a number, 0 or more.`;
  }
  if (f.licenseUrl.trim() !== "" && !/^https:\/\/\S+$/.test(f.licenseUrl.trim())) return "The licence link must start with https://.";
  if (f.licenseCheckedAt.trim() !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(f.licenseCheckedAt.trim())) return "The licence check date must look like 2026-11-26.";
  if (f.notes.length > 1000) return "Notes can be up to 1,000 characters.";
  return null;
}

/** The fields sent to platform_save_base_model (every key present: the form always shows the whole model). */
export function baseModelPatch(f: BaseModelForm): Record<string, unknown> {
  const text = (t: string) => (t.trim() === "" ? null : t.trim());
  return {
    hf_repo: f.hfRepo.trim(), display_name: f.displayName.trim(), family: text(f.family), params_b: num(f.paramsB), context_length: num(f.contextLength),
    good_for: f.goodFor.split(",").map((x) => x.trim()).filter(Boolean), min_examples: Number(f.minExamples), max_examples: Number(f.maxExamples),
    license: text(f.license), license_url: text(f.licenseUrl), license_checked_at: text(f.licenseCheckedAt),
    train_price_usd_per_1k: Number(f.trainPrice), input_price_per_1m: Number(f.inputPrice), output_price_per_1m: Number(f.outputPrice), notes: text(f.notes),
  };
}

export type LicenseState = { confirmed: boolean; text: string };
/** "Licence not confirmed" until the name, the link and the check date are all filled in. */
export function licenseState(m: Pick<BaseModel, "license" | "license_url" | "license_checked_at">): LicenseState {
  if (m.license && m.license_url && m.license_checked_at) return { confirmed: true, text: `${m.license}, checked ${m.license_checked_at}` };
  const missing = [!m.license && "name", !m.license_url && "link", !m.license_checked_at && "check date"].filter(Boolean).join(", ");
  return { confirmed: false, text: `Licence not confirmed (missing: ${missing})` };
}

export const ACTION_WORD: Record<BaseModelChange["action"], string> = { insert: "added", update: "changed", enable: "switched on", disable: "switched off", delete: "deleted" };
/** Size in words: 7.61 -> "7.6B". */
export const sizeText = (p: number | string | null) => (p === null || p === "" ? "—" : `${Number(p).toLocaleString("en-US", { maximumFractionDigits: 1 })}B`);
