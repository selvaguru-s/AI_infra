"use client";

import { ThemeProvider } from "next-themes";
import { Toaster } from "@gateway/ui/components/ui/sonner";
import { TooltipProvider } from "@gateway/ui/components/ui/tooltip";

/**
 * App-wide client providers. next-themes applies the saved theme before first paint (no flash) and sets both the `dark`
 * class (shadcn) and `data-theme` (HeroUI, until it is removed). The choice is stored under `gw-theme`.
 */
export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <ThemeProvider attribute={["class", "data-theme"]} storageKey="gw-admin-theme" defaultTheme="system" enableSystem disableTransitionOnChange>
      <TooltipProvider delayDuration={200}>
        {children}
        <Toaster position="bottom-right" />
      </TooltipProvider>
    </ThemeProvider>
  );
}
