"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Card, Input, Label, TextField } from "@heroui/react";
import { createOrg } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@/components/notice";

export function NewOrgForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    start(async () => {
      const r = await createOrg(name);
      if (r.ok) router.replace("/projects");
      else setFlash({ kind: "danger", text: r.error });
    });
  }

  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <Card.Header>
          <Card.Title>Create an organization</Card.Title>
          <Card.Description>Organizations hold projects, members and billing. You become its owner.</Card.Description>
        </Card.Header>
        <Card.Content>
          <form onSubmit={submit} className="flex flex-col gap-4">
            <FlashAlert flash={flash} />
            <TextField isRequired maxLength={120} value={name} onChange={setName}>
              <Label>Organization name</Label>
              <Input placeholder="Acme Inc." />
            </TextField>
            <Button type="submit" isDisabled={pending || name.trim() === ""}>Create organization</Button>
            <Button variant="ghost" onPress={() => router.push("/")}>Cancel</Button>
          </form>
        </Card.Content>
      </Card>
    </main>
  );
}
