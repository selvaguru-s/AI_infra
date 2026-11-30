"""Settings, read from the environment (GUARD_*). Nothing here touches the network or the disk."""
from __future__ import annotations

import os
from dataclasses import dataclass

DEFAULT_MODELS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "models")


class SettingsError(Exception):
    """A setting that makes the service unable to start. The message says what to change."""


@dataclass(frozen=True)
class Settings:
    mode: str = "mock"          # mock | onnx (the real models, G7)
    models_dir: str = DEFAULT_MODELS_DIR  # where fetch_model.py puts them
    threads: int = 2            # CPU threads one model call may use (onnx mode)
    host: str = "127.0.0.1"     # the sidecar is for the gateway on the same machine: it listens on the loopback by default
    port: int = 8095
    max_items: int = 64         # texts per call
    max_chars: int = 8192       # characters per text (the judge view cuts at about 2,000)
    max_sleep_ms: int = 5000    # the longest [[mock:sleep=N]] the mock obeys

    def validate(self) -> "Settings":
        if self.mode not in ("mock", "onnx"):
            raise SettingsError(f"GUARD_MODE must be 'mock' or 'onnx' (got {self.mode!r}).")
        if self.mode == "onnx":
            from .onnx_backend import any_model_available

            if not any_model_available(self.models_dir):
                raise SettingsError(f"GUARD_MODE=onnx needs model files in {self.models_dir}. Fetch them with: python3 fetch_model.py injection (about 750 MB) and/or "
                                    "python3 fetch_model.py pii (about 125 MB) and/or python3 fetch_model.py harm (about 24 MB), or use GUARD_MODE=mock.")
            if self.threads < 1:
                raise SettingsError("GUARD_THREADS must be at least 1.")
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
        models_dir=os.environ.get("GUARD_MODELS_DIR", d.models_dir),
        threads=_int("GUARD_THREADS", d.threads),
        port=_int("GUARD_PORT", d.port),
        max_items=_int("GUARD_MAX_ITEMS", d.max_items),
        max_chars=_int("GUARD_MAX_CHARS", d.max_chars),
    ).validate()
