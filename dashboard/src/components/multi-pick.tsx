"use client";

import { Check, ChevronsUpDown } from "lucide-react";
import { Button } from "@gateway/ui/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Label } from "@gateway/ui/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/** Pick any number of items (button + searchable checklist). `max` caps the selection. */
export function MultiPick({ label, value, onChange, items, none, empty = "Nothing to choose.", max }: {
  label: string; value: string[]; onChange: (v: string[]) => void; items: readonly (readonly [string, string])[]; none: string; empty?: string; max?: number;
}) {
  const toggle = (id: string) => {
    if (value.includes(id)) onChange(value.filter((x) => x !== id));
    else if (!max || value.length < max) onChange([...value, id]);
  };
  const names = items.filter(([id]) => value.includes(id)).map(([, n]) => n);
  return (
    <div className="flex flex-col gap-1.5">
      <Label>{label}</Label>
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" className="w-full justify-between font-normal" aria-label={`${label}: ${names.length ? names.join(", ") : none}`}>
            <span className="truncate">{names.length ? names.join(", ") : none}</span>
            <ChevronsUpDown className="size-4 opacity-50" aria-hidden />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-(--radix-popover-trigger-width) p-0" align="start">
          <Command>
            {items.length > 8 && <CommandInput placeholder="Search…" />}
            <CommandList>
              <CommandEmpty>{empty}</CommandEmpty>
              <CommandGroup>
                {items.map(([id, name]) => (
                  <CommandItem key={id} value={`${name} ${id}`} onSelect={() => toggle(id)}>
                    <Check className={`size-4 ${value.includes(id) ? "opacity-100" : "opacity-0"}`} aria-hidden />
                    {name}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
}
