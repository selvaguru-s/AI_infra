"use client";

import { Card } from "@heroui/react";

export function ComingSoon({ title, when, children }: { title: string; when: string; children?: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="mb-4 text-2xl font-semibold">{title}</h1>
      <Card>
        <Card.Header>
          <Card.Title>Coming in {when}</Card.Title>
          <Card.Description>This page is part of the roadmap. Access is already limited to the roles that will use it.</Card.Description>
        </Card.Header>
        {children && <Card.Content>{children}</Card.Content>}
      </Card>
    </div>
  );
}
