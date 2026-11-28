"use server";
import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";
import type { ActionResult } from "./actions";

/** Turn "suggest public datasets from my traffic" on or off for the current project. The database function checks owner or admin. */
export async function setPublicDatasetSuggestions(on: boolean): Promise<ActionResult> {
  const ctx = await requireCap("org.settings");
  if (!ctx.project || !can(ctx.role, "projects.manage")) return { ok: false, error: "Select a project first (owners and admins only)." };
  if (typeof on !== "boolean") return { ok: false, error: "Choose on or off." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_public_dataset_suggestions", { p_project: ctx.project.id, p_on: on });
  if (error) return { ok: false, error: error.code === "42501" ? "Only owners and admins can change this." : "Could not save this. Try again." };
  revalidatePath("/own-models/public-datasets");
  return { ok: true, message: on ? "Suggestions are on. We look up public datasets for your most used use cases." : "Suggestions are off." };
}
