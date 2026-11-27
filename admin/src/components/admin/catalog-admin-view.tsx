"use client";

import Link from "next/link";
import { useMemo } from "react";
import { AliasesTab } from "@/components/admin/aliases-tab";
import { HistoryTab } from "@/components/admin/history-tab";
import { ModelsTab } from "@/components/admin/models-tab";
import { OffersTab } from "@/components/admin/offers-tab";
import { ProvidersTab } from "@/components/admin/providers-tab";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Button } from "@gateway/ui/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@gateway/ui/components/ui/tabs";
import { offerCounts, type AdminCatalog, type Change } from "@/lib/catalog-admin";

/** Platform admin: which providers exist and which provider serves which model, at what price and in what order. Changes go live within about a minute. */
export function CatalogAdminView({ catalog, changes }: { catalog: AdminCatalog; changes: Change[] }) {
  const counts = useMemo(() => offerCounts(catalog.routes), [catalog.routes]);
  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-6">
      <PageHeader
        title="Catalog"
        description="Providers and the offers each one makes. A change goes live on every gateway within about a minute; nothing is ever deleted, only switched off."
        actions={<Button asChild variant="outline" size="sm"><Link href="/pricing">Platform pricing</Link></Button>}
      />
      <Tabs defaultValue="offers">
        <TabsList className="h-auto w-full flex-wrap justify-start">
          <TabsTrigger className="flex-none" value="offers">Offers ({catalog.routes.length})</TabsTrigger>
          <TabsTrigger className="flex-none" value="providers">Providers ({catalog.providers.length})</TabsTrigger>
          <TabsTrigger className="flex-none" value="models">Models ({catalog.models.length})</TabsTrigger>
          <TabsTrigger className="flex-none" value="aliases">Aliases ({catalog.aliases.length})</TabsTrigger>
          <TabsTrigger className="flex-none" value="history">History</TabsTrigger>
        </TabsList>
        <TabsContent value="offers"><OffersTab routes={catalog.routes} models={catalog.models} providers={catalog.providers.filter((p) => p.adapter !== "selfhost")} /></TabsContent>
        <TabsContent value="providers"><ProvidersTab providers={catalog.providers} counts={counts} /></TabsContent>
        <TabsContent value="models"><ModelsTab models={catalog.models} routes={catalog.routes} /></TabsContent>
        <TabsContent value="aliases"><AliasesTab aliases={catalog.aliases} models={catalog.models} /></TabsContent>
        <TabsContent value="history"><HistoryTab initial={changes} /></TabsContent>
      </Tabs>
    </div>
  );
}
