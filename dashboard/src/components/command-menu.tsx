"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Search } from "lucide-react";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { navFor, type Role } from "@/lib/roles";
import { listModelsForSearch } from "@/app/(app)/actions";

/** ⌘K / Ctrl+K: jump to any page the role can open, or to any model. */
export function CommandMenu({ role }: { role: Role }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<{ id: string; name: string; vendor: string | null }[] | null>(null);
  useEffect(() => {
    if (open && models === null) listModelsForSearch().then(setModels, () => setModels([]));
  }, [open, models]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const go = (href: string) => { setOpen(false); router.push(href); };
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="hidden h-9 w-64 items-center gap-2 rounded-md border bg-background px-3 text-sm text-muted-foreground hover:bg-secondary md:flex"
      >
        <Search className="size-4" aria-hidden />
        <span className="flex-1 text-left">Search…</span>
        <kbd className="rounded border bg-secondary px-1.5 font-mono text-[10px]">⌘K</kbd>
      </button>
      <CommandDialog open={open} onOpenChange={setOpen} title="Search" description="Jump to a page or a model">
        <CommandInput placeholder="Search pages and models…" />
        <CommandList>
          <CommandEmpty>Nothing found.</CommandEmpty>
          <CommandGroup heading="Pages">
            {navFor(role).map((n) => (<CommandItem key={n.href} value={n.label} onSelect={() => go(n.href)}>{n.label}</CommandItem>))}
            <CommandItem value="Help" onSelect={() => go("/help")}>Help</CommandItem>
          </CommandGroup>
          <CommandGroup heading="Models">
            {(models ?? []).map((m) => (
              <CommandItem key={m.id} value={`${m.name} ${m.id} ${m.vendor ?? ""}`} onSelect={() => go(`/models/${m.id.split("/").map(encodeURIComponent).join("/")}`)}>
                <span>{m.name}</span><span className="ml-auto font-mono text-xs text-muted-foreground">{m.id}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </CommandDialog>
    </>
  );
}
