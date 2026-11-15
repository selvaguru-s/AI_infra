"use client";

import { Alert } from "@heroui/react";

export type Flash = { kind: "success" | "danger"; text: string } | null;

export function FlashAlert({ flash }: { flash: Flash }) {
  if (!flash) return null;
  return (
    <Alert status={flash.kind} role={flash.kind === "danger" ? "alert" : "status"}>
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>{flash.text}</Alert.Title>
      </Alert.Content>
    </Alert>
  );
}
