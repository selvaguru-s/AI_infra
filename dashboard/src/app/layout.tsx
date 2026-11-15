import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = { title: "AI Gateway", description: "One API for every model: keys, budgets, logs." };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-background text-foreground antialiased">{children}</body>
    </html>
  );
}
