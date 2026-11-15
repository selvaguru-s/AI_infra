"use client";

import { Toast } from "@heroui/react";

/** App-wide client providers. HeroUI is client-only, so the (server) root layout renders this instead of using it directly. */
export function Providers({ children }: { children: React.ReactNode }) {
  return (<>{children}<Toast.Provider placement="bottom end" /></>);
}
