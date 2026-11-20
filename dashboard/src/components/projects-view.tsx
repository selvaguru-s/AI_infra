"use client";

import { useState, useTransition } from "react";
import { FolderKanban } from "lucide-react";
import { createProject, switchProject } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { SimpleSelect, TableFrame, TextInput, Tone } from "@gateway/ui/components/form";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";

type Project = { id: string; name: string; environment: string; created_at: string };

export function ProjectsView({ orgId, projects, currentId, canManage }: { orgId: string; projects: Project[]; currentId: string | null; canManage: boolean }) {
  const [name, setName] = useState("");
  const [env, setEnv] = useState("prod");
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    start(async () => {
      const r = await createProject(orgId, name, env);
      if (r.ok) {
        setName("");
        setFlash({ kind: "success", text: "Project created and selected." });
      } else setFlash({ kind: "danger", text: r.error });
    });
  }

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6">
      <PageHeader title="Projects" />
      <FlashAlert flash={flash} />
      {canManage ? (
        <Card>
          <CardHeader>
            <CardTitle>New project</CardTitle>
            <CardDescription>Keys, budgets, cache settings and logs are scoped to a project.</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={submit} className="flex flex-col gap-4 sm:flex-row sm:items-end">
              <TextInput label="Name" required maxLength={120} value={name} onChange={setName} placeholder="e.g. Production app" className="flex-1" />
              <SimpleSelect label="Environment" value={env} onChange={setEnv} items={[["prod", "prod"], ["staging", "staging"], ["dev", "dev"]]} className="sm:w-40" />
              <Button type="submit" disabled={pending || name.trim() === ""}>Create project</Button>
            </form>
          </CardContent>
        </Card>
      ) : (
        <p className="text-sm text-muted-foreground">Only owners and admins can create projects.</p>
      )}
      <TableFrame>
        <Table aria-label="Projects">
          <TableHeader>
            <TableRow><TableHead>Name</TableHead><TableHead>Environment</TableHead><TableHead>Created</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {projects.length === 0 && (
              <TableRow><TableCell colSpan={4}><EmptyState icon={FolderKanban} title="No projects yet" hint="Create your first project above. Your API keys and logs will live inside it." /></TableCell></TableRow>
            )}
            {projects.map((p) => (
              <TableRow key={p.id}>
                <TableCell className="font-medium">{p.name}</TableCell>
                <TableCell><Tone>{p.environment}</Tone></TableCell>
                <TableCell>{new Date(p.created_at).toLocaleDateString()}</TableCell>
                <TableCell className="text-right">
                  {p.id === currentId ? <Tone tone="good">Selected</Tone> : <Button size="sm" variant="outline" onClick={() => start(() => switchProject(p.id))}>Select</Button>}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>
    </div>
  );
}
