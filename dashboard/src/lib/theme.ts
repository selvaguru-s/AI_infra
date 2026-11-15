"use client";

export type ThemePref = "system" | "light" | "dark";

const read = (k: string, fallback: string) => { try { return localStorage.getItem(k) ?? fallback; } catch { return fallback; } };
const write = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode: applies for this page only */ } };

export const getThemePref = (): ThemePref => (read("gw-theme", "system") as ThemePref);

export function applyTheme(pref: ThemePref) {
  write("gw-theme", pref);
  const dark = pref === "dark" || (pref === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  const d = document.documentElement;
  d.classList.toggle("dark", dark);
  d.classList.toggle("light", !dark);
  d.dataset.theme = dark ? "dark" : "light";
  d.style.colorScheme = dark ? "dark" : "light";
}
