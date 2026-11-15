import type { Metadata, Viewport } from "next";
import "./globals.css";
import { Providers } from "@/components/providers";

export const metadata: Metadata = { title: "AI Gateway", description: "One API for every model: keys, budgets, logs." };
export const viewport: Viewport = { themeColor: [{ media: "(prefers-color-scheme: light)", color: "#fff8f4" }, { media: "(prefers-color-scheme: dark)", color: "#12112a" }] };

// Runs before first paint so there is no flash of the wrong theme. An inline script (not cookies()) keeps /login and /status static.
const THEME_BOOT = `(function(){try{var d=document.documentElement,t=localStorage.getItem("gw-theme")||"system";
var dark=t==="dark"||(t==="system"&&matchMedia("(prefers-color-scheme: dark)").matches);
d.classList.toggle("dark",dark);d.classList.toggle("light",!dark);d.dataset.theme=dark?"dark":"light";d.style.colorScheme=dark?"dark":"light";}catch(e){}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: THEME_BOOT }} /></head>
      <body className="min-h-screen bg-background text-foreground antialiased"><Providers>{children}</Providers></body>
    </html>
  );
}
