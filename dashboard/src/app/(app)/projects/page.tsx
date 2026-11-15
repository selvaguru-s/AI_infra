import { ProjectsView } from "@/components/projects-view";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";

export default async function ProjectsPage() {
  const ctx = await requireCap("projects.view");
  return <ProjectsView orgId={ctx.org.id} projects={ctx.projects} currentId={ctx.project?.id ?? null} canManage={can(ctx.role, "projects.manage")} />;
}
