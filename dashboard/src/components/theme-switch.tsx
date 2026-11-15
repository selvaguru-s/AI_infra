"use client";

import { useEffect, useState } from "react";
import { Dropdown } from "@heroui/react";
import { Monitor, Moon, Sun } from "lucide-react";
import { applyTheme, getThemePref, type ThemePref } from "@/lib/theme";

const ICON = { system: Monitor, light: Sun, dark: Moon } as const;
const LABEL: Record<ThemePref, string> = { system: "Match my device", light: "Light", dark: "Dark" };

/** Light / dark / system. The choice is remembered in this browser and applied before first paint (see layout.tsx). */
export function ThemeSwitch() {
  const [pref, setPref] = useState<ThemePref>("system");
  useEffect(() => {
    setPref(getThemePref());
    // follow the device while the choice is "system"
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const on = () => getThemePref() === "system" && applyTheme("system");
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const Icon = ICON[pref];
  return (
    <Dropdown>
      <Dropdown.Trigger aria-label="Color theme" className="flex size-9 items-center justify-center rounded-full hover:bg-default"><Icon size={18} aria-hidden /></Dropdown.Trigger>
      <Dropdown.Popover>
        <Dropdown.Menu onAction={(k) => { const p = String(k) as ThemePref; setPref(p); applyTheme(p); }}>
          {(Object.keys(LABEL) as ThemePref[]).map((p) => (<Dropdown.Item key={p} id={p} textValue={LABEL[p]}>{LABEL[p]}</Dropdown.Item>))}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}
