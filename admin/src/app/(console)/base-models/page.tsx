import { BaseModelsView } from "@/components/admin/base-models-view";
import type { BaseModel, BaseModelChange } from "@/lib/base-models";
import { TeacherModelsView } from "@/components/admin/teacher-models-view";
import type { TeacherRow } from "@/lib/teacher-models";
import { requireOperator } from "@/lib/operator";

/** The open-source models customers may ask us to fine-tune (Phase 5). Nothing is offered until the operator switches it on. */
export default async function BaseModelsPage() {
  const { supabase } = await requireOperator();
  const { data, error } = await supabase.rpc("platform_list_base_models");
  if (error || !data) throw new Error(`base models: ${error?.message ?? "no data"}`);
  const r = data as { models: BaseModel[]; changes: BaseModelChange[] };
  const teachers = await supabase.rpc("platform_list_teacher_models");
  if (teachers.error) throw new Error(`teacher models: ${teachers.error.message}`);
  return (
    <>
      <BaseModelsView models={r.models} changes={r.changes} />
      <TeacherModelsView rows={(teachers.data ?? []) as TeacherRow[]} />
    </>
  );
}
