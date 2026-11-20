import { Card, CardDescription, CardHeader, CardTitle, CardContent } from "@gateway/ui/components/ui/card";

export function ComingSoon({ title, when, children }: { title: string; when: string; children?: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="mb-4 text-2xl font-semibold tracking-tight">{title}</h1>
      <Card>
        <CardHeader>
          <CardTitle>Coming in {when}</CardTitle>
          <CardDescription>This page is part of the roadmap. Access is already limited to the roles that will use it.</CardDescription>
        </CardHeader>
        {children && <CardContent>{children}</CardContent>}
      </Card>
    </div>
  );
}
