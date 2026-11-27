// Teacher models (Phase 5, F6): the public models customers may pick to rewrite weak answers while building a training dataset. Training a model on another
// model's answers can be restricted by the provider's terms, so a model is offered only after the operator confirms they checked. Pure logic, shared by the
// page, the server action and the tests. The database checks everything again (platform_set_teacher_model).

export type TeacherRow = {
  model: string; display_name: string; enabled: boolean; terms_confirmed_at: string | null; terms_confirmed_by_email: string | null; note: string | null;
};

/** The sentence the operator confirms before a model is switched on. */
export const TERMS_SENTENCE = "I have checked that this model's provider allows using its answers to train other models.";

export function enableProblem(termsChecked: boolean): string | null {
  return termsChecked ? null : "Confirm that you checked the provider's terms before you switch this model on.";
}

/** The list for the search box: matches the model name or its display name, switched-on models first, then by name. */
export function filterTeachers(rows: TeacherRow[], query: string): TeacherRow[] {
  const q = query.trim().toLowerCase();
  return rows
    .filter((r) => q === "" || r.model.toLowerCase().includes(q) || r.display_name.toLowerCase().includes(q))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.model.localeCompare(b.model));
}

/** "Checked by x on 2026-11-27" for a model that is on. */
export function confirmedText(r: TeacherRow): string {
  if (!r.terms_confirmed_at) return "Not confirmed";
  return `Terms checked${r.terms_confirmed_by_email ? ` by ${r.terms_confirmed_by_email}` : ""} on ${r.terms_confirmed_at.slice(0, 10)}`;
}
