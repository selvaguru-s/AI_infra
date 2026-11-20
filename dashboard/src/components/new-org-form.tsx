"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createOrg } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { TextInput } from "@gateway/ui/components/form";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";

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
        <CardHeader>
          <CardTitle className="text-xl">Create an organization</CardTitle>
          <CardDescription>Organizations hold projects, members and billing. You become its owner.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="flex flex-col gap-4">
            <FlashAlert flash={flash} />
            <TextInput label="Organization name" required maxLength={120} value={name} onChange={setName} placeholder="Acme Inc." />
            <Button type="submit" disabled={pending || name.trim() === ""}>Create organization</Button>
            <Button type="button" variant="ghost" onClick={() => router.push("/")}>Cancel</Button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
