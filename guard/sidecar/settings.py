"""Settings, read from the environment (GUARD_*). Nothing here touches the network or the disk."""
from __future__ import annotations

import os
from dataclasses import dataclass


class SettingsError(Exception):
    """A setting that makes the service unable to start. The message says what to change."""


@dataclass(frozen=True)
class Settings:
    mode: str = "mock"          # mock | onnx (onnx arrives with G7)
    host: str = "127.0.0.1"     # the sidecar is for the gateway on the same machine: it listens on the loopback by default
    port: int = 8095
    max_items: int = 64         # texts per call
    max_chars: int = 8192       # characters per text (the judge view cuts at about 2,000)
    max_sleep_ms: int = 5000    # the longest [[mock:sleep=N]] the mock obeys

    def validate(self) -> "Settings":
        if self.mode == "onnx":
            raise SettingsError("GUARD_MODE=onnx needs the real models, which arrive with module G7. Use GUARD_MODE=mock for now.")
        if self.mode != "mock":
            raise SettingsError(f"GUARD_MODE must be 'mock' (got {self.mode!r}).")
        if not (1 <= self.port <= 65535):
            raise SettingsError("GUARD_PORT must be a port number.")
        if self.max_items < 1 or self.max_chars < 1:
            raise SettingsError("GUARD_MAX_ITEMS and GUARD_MAX_CHARS must be at least 1.")
        return self


def _int(name: str, default: int) -> int:
    raw = os.environ.get(name, "")
    if raw == "":
        return default
    try:
        return int(raw)
    except ValueError:
        raise SettingsError(f"{name} must be a whole number (got {raw!r}).") from None


def from_env() -> Settings:
    d = Settings()
    return Settings(
        mode=os.environ.get("GUARD_MODE", d.mode).strip().lower(),
        host=os.environ.get("GUARD_HOST", d.host),
        port=_int("GUARD_PORT", d.port),
        max_items=_int("GUARD_MAX_ITEMS", d.max_items),
        max_chars=_int("GUARD_MAX_CHARS", d.max_chars),
    ).validate()
