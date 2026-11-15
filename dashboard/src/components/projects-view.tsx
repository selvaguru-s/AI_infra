"use client";

import { useState, useTransition } from "react";
import { Button, Card, Chip, Input, Label, ListBox, Select, Table, TextField } from "@heroui/react";
import { createProject, switchProject } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@/components/notice";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { FolderKanban } from "lucide-react";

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
          <Card.Header>
            <Card.Title>New project</Card.Title>
            <Card.Description>Keys, budgets, cache settings and logs are scoped to a project.</Card.Description>
          </Card.Header>
          <Card.Content>
            <form onSubmit={submit} className="flex flex-col gap-4 sm:flex-row sm:items-end">
              <TextField isRequired maxLength={120} value={name} onChange={setName} className="flex-1">
                <Label>Name</Label>
                <Input placeholder="e.g. Production app" />
              </TextField>
              <Select aria-label="Environment" selectedKey={env} onSelectionChange={(k) => setEnv(String(k))} className="sm:w-40">
                <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
                <Select.Popover>
                  <ListBox>
                    {["prod", "staging", "dev"].map((e) => (
                      <ListBox.Item key={e} id={e} textValue={e}>{e}<ListBox.ItemIndicator /></ListBox.Item>
                    ))}
                  </ListBox>
                </Select.Popover>
              </Select>
              <Button type="submit" isDisabled={pending || name.trim() === ""}>Create project</Button>
            </form>
          </Card.Content>
        </Card>
      ) : (
        <p className="text-sm text-muted">Only owners and admins can create projects.</p>
      )}
      <Table.Root>
        <Table.ScrollContainer>
          <Table.Content aria-label="Projects">
            <Table.Header>
              <Table.Column id="name" isRowHeader>Name</Table.Column>
              <Table.Column id="env">Environment</Table.Column>
              <Table.Column id="created">Created</Table.Column>
              <Table.Column id="actions"> </Table.Column>
            </Table.Header>
            <Table.Body renderEmptyState={() => <EmptyState icon={FolderKanban} title="No projects yet" hint="Create your first project above. Your API keys and logs will live inside it." />}>
              {projects.map((p) => (
                <Table.Row key={p.id} id={p.id}>
                  <Table.Cell>{p.name}</Table.Cell>
                  <Table.Cell><Chip size="sm">{p.environment}</Chip></Table.Cell>
                  <Table.Cell>{new Date(p.created_at).toLocaleDateString()}</Table.Cell>
                  <Table.Cell>
                    {p.id === currentId ? <Chip size="sm" color="success">Selected</Chip> : <Button size="sm" variant="outline" onPress={() => start(() => switchProject(p.id))}>Select</Button>}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table.Root>
    </div>
  );
}
