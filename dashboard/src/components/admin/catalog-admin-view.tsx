"use client";

import Link from "next/link";
import { useMemo } from "react";
import { OffersTab } from "@/components/admin/offers-tab";
import { ProvidersTab } from "@/components/admin/providers-tab";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { offerCounts, type AdminCatalog } from "@/lib/catalog-admin";

/** Platform admin: which providers exist and which provider serves which model, at what price and in what order. Changes go live within about a minute. */
export function CatalogAdminView({ catalog }: { catalog: AdminCatalog }) {
  const counts = useMemo(() => offerCounts(catalog.routes), [catalog.routes]);
  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-6">
      <PageHeader
        title="Catalog"
        description="Providers and the offers each one makes. A change goes live on every gateway within about a minute; nothing is ever deleted, only switched off."
        actions={<Button asChild variant="outline" size="sm"><Link href="/admin/billing">Platform pricing</Link></Button>}
      />
      <Tabs defaultValue="offers">
        <TabsList>
          <TabsTrigger value="offers">Offers ({catalog.routes.length})</TabsTrigger>
          <TabsTrigger value="providers">Providers ({catalog.providers.length})</TabsTrigger>
        </TabsList>
        <TabsContent value="offers"><OffersTab routes={catalog.routes} models={catalog.models} providers={catalog.providers} /></TabsContent>
        <TabsContent value="providers"><ProvidersTab providers={catalog.providers} counts={counts} /></TabsContent>
      </Tabs>
    </div>
  );
}
